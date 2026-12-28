import { isAbsolute, join, relative } from 'node:path';
import type { AutopilotCheck, Dispatch, SessionSummary, TicketDetail, TicketLinks } from '@taskmaster/shared';
import type { Exec } from '../dispatch/exec';
import { hasCriteriaHeading, successCriteria } from './gatefile';

export interface CheckDeps {
  detail: (key: string) => Promise<TicketDetail>;
  links: (key: string) => TicketLinks;
  dispatches: { get(id: string): Dispatch | undefined };
  sessions: { get(id: string): SessionSummary | undefined };
  bases: { get(repo: string): string | null };
  exec: Exec;
  workspaceRoot: string;
}

export interface CheckResult {
  checks: AutopilotCheck[]; ok: boolean; summary: string; title: string;
  specPath: string | null; criteria: number; branch: string | null; repos: string[];
}

const STATUSES = ['Analysed', 'In Development'];
const TYPES = ['Story', 'Task', 'Bug'];
const GIT_TIMEOUT_MS = 15_000;

const check = (name: AutopilotCheck['name'], ok: boolean, detail: string): AutopilotCheck => ({ name, ok, detail });

function jiraCheck(detail: TicketDetail | null, error: string): AutopilotCheck {
  if (detail === null) return check('jira', false, `Jira did not answer: ${error}`);
  const bad: string[] = [];
  if (!STATUSES.includes(detail.status)) bad.push(`status is ${detail.status}, not Analysed or In Development`);
  if (!TYPES.includes(detail.type)) bad.push(`type is ${detail.type}, not Story, Task or Bug`);
  if (!detail.mine) bad.push('the ticket is not assigned to Meet');
  return bad.length > 0 ? check('jira', false, bad.join('; ')) : check('jira', true, `${detail.type}, ${detail.status}, assigned to Meet`);
}

function dispatchesOf(links: TicketLinks, deps: CheckDeps): Dispatch[] {
  return links.dispatches.flatMap((id) => deps.dispatches.get(id) ?? []);
}

function specCandidates(value: string, cwd: string, mine: Dispatch[]): string[] {
  const prefixes = [...new Set([cwd, ...mine.flatMap((d) => [d.worktree, d.repoDir, ...d.extraRepos.flatMap((e) => [e.worktree, e.repoDir])])]
    .filter((p): p is string => typeof p === 'string' && p !== '')
    .map((p) => p.replace(/\/+$/, '')))];
  const out: string[] = [];
  if (isAbsolute(value)) {
    const hits = prefixes.filter((p) => value.startsWith(`${p}/`)).sort((x, y) => y.length - x.length);
    out.push(...hits.map((p) => value.slice(p.length + 1)));
  } else {
    out.push(value);
    for (const p of prefixes) if (cwd.startsWith(`${p}/`)) out.push(relative(p, join(cwd, value)));
  }
  return [...new Set(out)];
}

async function specCheck(detail: TicketDetail | null, links: TicketLinks, mine: Dispatch[], deps: CheckDeps): Promise<{ check: AutopilotCheck; specPath: string | null; criteria: number }> {
  const event = links.events.filter((e) => e.kind === 'spec').sort((a, b) => b.at - a.at)[0];
  if (event === undefined) {
    const ok = detail !== null && hasCriteriaHeading(detail.description);
    return { check: check('spec', ok, ok ? 'no spec file; the Jira description has a Success criteria heading' : 'no spec file and no Success criteria heading in the Jira description'), specPath: null, criteria: 0 };
  }
  const fail = (why: string) => ({ check: check('spec', false, why), specPath: null, criteria: 0 });
  const candidates = specCandidates(event.value, event.cwd, mine);
  if (candidates.length === 0) return fail(`the spec ${event.value} is outside the ticket's worktrees and repos`);
  if (links.branch === null) return fail('no branch to read the spec from');
  for (const repo of links.lastRepos) {
    for (const rel of candidates) {
      const r = await deps.exec('git', ['-C', join(deps.workspaceRoot, repo), 'show', `${links.branch}:${rel}`], { cwd: deps.workspaceRoot, timeoutMs: GIT_TIMEOUT_MS });
      if (r.code !== 0) continue;
      const criteria = successCriteria(r.stdout).length;
      if (criteria < 1) return fail(`${rel} has no items under "## Success Criteria"`);
      return { check: check('spec', true, `${rel} is committed on ${links.branch} with ${criteria} success criteria`), specPath: rel, criteria };
    }
  }
  return fail(`${candidates[0]!} is not committed on ${links.branch}`);
}

function reposCheck(links: TicketLinks, deps: CheckDeps): AutopilotCheck {
  if (links.lastRepos.length === 0) return check('repos', false, 'no repos are known for the ticket');
  const missing = links.lastRepos.filter((r) => deps.bases.get(r) === null);
  return missing.length > 0 ? check('repos', false, `no prod base for ${missing.join(', ')}`) : check('repos', true, links.lastRepos.join(', '));
}

function asking(s: SessionSummary | undefined): boolean {
  return s?.waitingFor === 'permission' || s?.waitingFor === 'question';
}

function liveCheck(links: TicketLinks, mine: Dispatch[], deps: CheckDeps): AutopilotCheck {
  const busy = links.sessions.flatMap((id) => deps.sessions.get(id) ?? []).find((s) => s.alive && (s.state === 'working' || asking(s)));
  if (busy !== undefined) return check('live', false, `session ${busy.name} is ${busy.state === 'working' ? 'working' : 'waiting on a permission or question'}`);
  const running = mine.find((d) => {
    const id = d.runs.at(-1)?.sessionId;
    return d.status === 'starting' || d.status === 'running' || (d.status === 'waiting' && id !== null && id !== undefined && asking(deps.sessions.get(id)));
  });
  return running === undefined ? check('live', true, 'no session is working or waiting on a permission or question') : check('live', false, `dispatch ${running.id} is ${running.status}`);
}

export async function preChecks(key: string, deps: CheckDeps): Promise<CheckResult> {
  let detail: TicketDetail | null = null;
  let error = '';
  try { detail = await deps.detail(key); } catch (e) { error = e instanceof Error ? e.message : String(e); }
  const links = deps.links(key);
  const mine = dispatchesOf(links, deps);
  const spec = await specCheck(detail, links, mine, deps);
  const checks = [
    jiraCheck(detail, error),
    spec.check,
    check('branch', links.branch !== null, links.branch ?? 'no branch is known for the ticket'),
    reposCheck(links, deps),
    liveCheck(links, mine, deps),
  ];
  const failed = checks.filter((c) => !c.ok);
  return {
    checks, ok: failed.length === 0, title: detail?.summary ?? '',
    summary: failed.length === 0 ? 'all checks passed' : failed.map((c) => `${c.name}: ${c.detail}`).join('; '),
    specPath: spec.specPath, criteria: spec.criteria, branch: links.branch, repos: links.lastRepos,
  };
}
