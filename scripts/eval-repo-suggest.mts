// Scores the repo suggester against older AS tickets: `npx tsx ../scripts/eval-repo-suggest.mts <dataDir> <workspaceRoot> [cacheDir]`
// (run from server/). Truth = the repos whose branches or commit subjects name the ticket. Reads Jira through acli, writes nothing there.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Dispatch, GlossaryEntry, KbIndex, LedgerRow } from '@taskmaster/shared';
import { realExec } from '../server/src/dispatch/exec';
import { listRepos } from '../server/src/dispatch/repos';
import { WEIGHTS, codeTerms, pastModel, suggestRepos, type SuggestInput, type Weights } from '../server/src/dispatch/suggest';
import { candidates, codeEvidence, pastWork, repoHistory, repoPairs, ticketKeys } from '../server/src/dispatch/suggest-evidence';

const [dataDir, workspaceRoot, cacheDir = join(tmpdir(), 'taskmaster-suggest-eval')] = process.argv.slice(2);
if (!dataDir || !workspaceRoot) { console.error('usage: eval-repo-suggest.mts <dataDir> <workspaceRoot> [cacheDir]'); process.exit(2); }
mkdirSync(cacheDir, { recursive: true });
const json = <T,>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const git = (dir: string, args: string[]): string => { try { return execFileSync('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };

const repos = candidates(listRepos(workspaceRoot));
const main = repos.filter((r) => !r.linked);

const truthFile = join(cacheDir, 'truth.json');
const truth: Record<string, string[]> = existsSync(truthFile) ? json(truthFile) : {};
if (!existsSync(truthFile)) {
  for (const r of main) {
    const names = git(r.dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes']) + git(r.dir, ['log', '--all', '--format=%s']);
    for (const key of ticketKeys(names)) (truth[key] ??= []).push(r.repo);
  }
  writeFileSync(truthFile, JSON.stringify(truth));
}

interface Issue { key: string; fields: { summary?: string; description?: unknown } }
const ticketsFile = join(cacheDir, 'tickets.json');
if (!existsSync(ticketsFile)) {
  const keys = Object.keys(truth);
  const all: Issue[] = [];
  for (let i = 0; i < keys.length; i += 20) {
    const jql = `key in (${keys.slice(i, i + 20).join(',')})`;
    try { all.push(...(JSON.parse(execFileSync('acli', ['jira', 'workitem', 'search', '--jql', jql, '--fields', 'key,summary,description', '--json', '--paginate'], { encoding: 'utf8', maxBuffer: 1e8 })) as Issue[])); } catch { /* a chunk Jira refuses is skipped */ }
  }
  writeFileSync(ticketsFile, JSON.stringify(all));
}
const flatten = (node: unknown): string => (typeof node === 'string' ? node : node === null || typeof node !== 'object' ? '' : `${(node as { text?: string }).text ?? ''} ${((node as { content?: unknown[] }).content ?? []).map(flatten).join(' ')}`);
const tickets = json<Issue[]>(ticketsFile).map((i) => ({ key: i.key, summary: i.fields.summary ?? '', description: flatten(i.fields.description).replace(/\s+/g, ' ').trim() }));

interface Family { key: string; summary: string; description: string; parent: string | null; subtasks: string[] }
const familyFile = join(cacheDir, 'family.json');
if (!existsSync(familyFile)) {
  const out: Record<string, Family | null> = {};
  const queue = tickets.map((t) => t.key);
  for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
    if (key in out) continue;
    try {
      const f = (JSON.parse(execFileSync('acli', ['jira', 'workitem', 'view', key, '--fields', 'key,summary,description,parent,subtasks', '--json'], { encoding: 'utf8', maxBuffer: 1e8 })) as { fields: { summary?: string; description?: unknown; parent?: { key?: string }; subtasks?: { key: string }[] } }).fields;
      out[key] = { key, summary: f.summary ?? '', description: flatten(f.description).replace(/\s+/g, ' ').trim(), parent: f.parent?.key ?? null, subtasks: (f.subtasks ?? []).map((s) => s.key) };
      if (f.parent?.key !== undefined) queue.push(f.parent.key);
    } catch { out[key] = null; }
  }
  writeFileSync(familyFile, JSON.stringify(out));
}
const family = json<Record<string, Family | null>>(familyFile);
const numberOf = (key: string): number => Number(key.slice(3));

const readDir = <T,>(dir: string): T[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => { try { return [json<T>(join(dir, f))]; } catch { return []; } }) : []);
const glossary = readDir<GlossaryEntry>(join(dataDir, 'glossary')).filter((e) => typeof e.term === 'string' && Array.isArray(e.scope));
const notes = existsSync(join(dataDir, 'kb', 'index.json')) ? json<KbIndex>(join(dataDir, 'kb', 'index.json')).notes : [];
const dispatches = readDir<Dispatch>(join(dataDir, 'dispatch')).filter((d) => typeof d.repo === 'string' && Array.isArray(d.runs)).map((d) => ({ ...d, extraRepos: d.extraRepos ?? [] }));
const prompts: LedgerRow[] = [];
for (const file of existsSync(join(dataDir, 'ledger')) ? readdirSync(join(dataDir, 'ledger')) : []) {
  for (const line of readFileSync(join(dataDir, 'ledger', file), 'utf8').split('\n')) {
    if (!line.includes('"event":"prompt"')) continue;
    try { prompts.push(JSON.parse(line) as LedgerRow); } catch { /* a torn line */ }
  }
}
const names = repos.map((r) => r.repo);
const corpus = process.env.CORPUS ?? 'git+dispatch';
const allPast = [...(corpus.includes('git') ? await repoHistory(realExec, main) : []), ...pastWork(corpus.includes('dispatch') ? dispatches : [], corpus.includes('prompt') ? prompts : [], names)];

const ZERO: Weights = { ticket: 0, family: 0, named: 0, namedParent: 0, code: 0, codeMax: 0, term: 0, termMax: 0, note: 0, noteMax: 0, past: 0 };
const ARM_WEIGHTS = {
  all: WEIGHTS,
  'no-family': { ...WEIGHTS, family: 0, namedParent: 0 },
  'only-family': { ...ZERO, family: WEIGHTS.family, namedParent: WEIGHTS.namedParent },
  'only-named': { ...ZERO, named: WEIGHTS.named },
  'only-code': { ...ZERO, code: WEIGHTS.code, codeMax: WEIGHTS.codeMax },
  'only-past': { ...ZERO, past: WEIGHTS.past * 2 },
  'only-words': { ...ZERO, term: WEIGHTS.term * 3, termMax: 12, note: 3, noteMax: 6 },
} satisfies Record<string, Weights>;
type Arm = keyof typeof ARM_WEIGHTS;
const ARMS = Object.keys(ARM_WEIGHTS) as Arm[];
const tally = Object.fromEntries(ARMS.map((a) => [a, { n: 0, rank1: 0, top1: 0, exact: 0, covered: 0, wrong: 0, none: 0, ms: 0 }])) as Record<Arm, { n: number; rank1: number; top1: number; exact: number; covered: number; wrong: number; none: number; ms: number }>;
const misses: string[] = [];

for (const t of tickets) {
  const want = (truth[t.key] ?? []).slice().sort();
  if (want.length === 0) continue;
  const text = `${t.key} ${t.summary}\n${t.description}`;
  const began = Date.now();
  const parent = family[family[t.key]?.parent ?? ''] ?? null;
  const kin = parent === null ? [] : [parent.key, ...parent.subtasks.filter((k) => numberOf(k) < numberOf(t.key))];
  const parentText = parent === null ? '' : `${parent.summary}\n${parent.description}`;
  const input: SuggestInput = {
    text, repos, glossary, notes, ticketRepos: [], parentText,
    familyRepos: new Map(main.map((r) => [r.repo, kin.filter((k) => (truth[k] ?? []).includes(r.repo)).length / Math.max(1, kin.filter((k) => truth[k] !== undefined).length)])),
    past: pastModel(allPast.filter((p) => !ticketKeys(p.text).includes(t.key)), names),
    code: await codeEvidence(realExec, main, codeTerms(`${text}\n${parentText}`, t.summary)),
    pairs: repoPairs(new Map(Object.entries(truth).filter(([key]) => key !== t.key))),
  };
  const evidenceMs = Date.now() - began;
  if (evidenceMs > 1500) console.log(`slow evidence: ${t.key} ${String(evidenceMs)} ms`);
  for (const arm of ARMS) {
    const scoring = Date.now();
    const { picks, ranked } = suggestRepos(input, ARM_WEIGHTS[arm]);
    const s = tally[arm];
    s.n += 1;
    s.ms += evidenceMs + Date.now() - scoring;
    if (picks.length === 0) s.none += 1;
    if (ranked[0] !== undefined && want.includes(ranked[0].repo)) s.rank1 += 1;
    if (picks[0] !== undefined && want.includes(picks[0])) s.top1 += 1;
    if (picks.slice().sort().join() === want.join()) s.exact += 1;
    if (want.every((r) => picks.includes(r))) s.covered += 1;
    if (picks.some((r) => !want.includes(r))) s.wrong += 1;
    if (arm === 'all' && picks.slice().sort().join() !== want.join()) {
      misses.push(`${t.key} ${t.summary.slice(0, 60)}\n   want ${want.join(' + ')}\n   got  ${picks.join(' + ') || '(nothing)'}\n   ${ranked.slice(0, 4).map((r) => `${r.repo} ${String(r.score)} [${r.why.join('; ')}]`).join('\n   ')}`);
    }
  }
}

console.log(`${String(tickets.length)} tickets, ${String(main.length)} repos (${String(repos.length - main.length)} linked worktrees left out), ${String(allPast.length)} past briefs and prompts\n`);
console.log('arm            n rank1  top1  exact  covered  wrong-pick  no-pick  ms/ticket');
for (const arm of ARMS) {
  const s = tally[arm];
  const pct = (v: number): string => `${String(Math.round((100 * v) / Math.max(1, s.n)))}%`.padStart(5);
  console.log(`${arm.padEnd(13)} ${String(s.n).padStart(2)} ${pct(s.rank1)} ${pct(s.top1)} ${pct(s.exact)}  ${pct(s.covered)}     ${pct(s.wrong)}     ${pct(s.none)}   ${String(Math.round(s.ms / Math.max(1, s.n))).padStart(5)}`);
}
if (process.env.MISSES !== '0') console.log(`\nnot exact (arm all):\n${misses.join('\n')}`);
