import { parseArgs } from 'node:util';
import { renderEntryLine, type GlossaryEntry, type GlossaryKind, type GlossaryProposal, type GlossaryRender } from '@taskmaster/shared';
import { kbHint } from '../kb/search';
import { COMMON, UsageError, cwdRepo, emit, openStores, parsing, repoOption, repoParam, resolveEnv, sessionOption, withServer, type Io } from './client';

export const VOCAB_USAGE = `Usage: taskmaster vocab <command> [options]

Commands:
  list [--repo <repo>] [--kind term|rule]     One line per entry: slug  kind  term  (scope)
  get <slug>                                  The entry's injected line, its detail, examples, aliases, names, scope, status
  propose --term <t> --meaning <m> [--not <n>] [--example "<say>|<infer>"]... [--alias <a>]... [--scope <s>]...
          [--kind term|rule] [--evidence <text>] [--session <id>] [--agent-type <t>] [--model <m>]
                                              Put a word to Meet; it is in use only once Meet approves it
  render [--repo <repo>]                      The block a session in that repo (default: this directory's) gets
  approve <file>                              Approve a proposal (Meet's call)
  reject <file> [--reason <r>]                Reject one

Every command takes --data <dir> (default: the repo's dataDir), --config <file> (default: the repo's taskmaster.config.json) and --json. The repo is a path under the workspace, "workspace" or "outside".
Writes go through the server when it is running, and to the files when it is not. --session defaults to $CLAUDE_CODE_SESSION_ID.
`;

function kindOption(value: string | undefined): GlossaryKind | undefined {
  if (value === undefined) return undefined;
  if (value !== 'term' && value !== 'rule') throw new UsageError(`--kind must be term or rule, got "${value}"`, VOCAB_USAGE);
  return value;
}

function oneArgument(positionals: string[], what: string): string {
  if (positionals.length !== 1) throw new UsageError(`needs ${what}`, VOCAB_USAGE);
  return positionals[0] as string;
}

function scopeText(entry: GlossaryEntry): string {
  return `(${entry.scope.join(', ')})`;
}

function entryText(entry: GlossaryEntry): string {
  const out = [renderEntryLine(entry, null)];
  if (entry.detail !== null) out.push('', entry.detail);
  out.push('');
  if (entry.examples.length > 0) out.push('examples:', ...entry.examples.map((example) => `  "${example.say}" → ${example.infer}`));
  if (entry.aliases.length > 0) out.push(`aliases: ${entry.aliases.join(', ')}`);
  if (entry.names.length > 0) out.push(`names: ${entry.names.map((name) => `${name.name} in ${name.repo}`).join(', ')}`);
  out.push(`scope: ${entry.scope.join(', ')}`, `status: ${entry.status}`);
  return `${out.join('\n')}\n`;
}

async function list(args: readonly string[], io: Io): Promise<number> {
  const { values } = parsing(VOCAB_USAGE, () => parseArgs({ args: [...args], options: { ...COMMON, repo: { type: 'string' }, kind: { type: 'string' } }, allowPositionals: false }));
  const kind = kindOption(values.kind);
  const repo = values.repo === undefined ? undefined : repoOption(values.repo);
  const env = resolveEnv(values.data, values.config);
  const entries = await withServer(
    env.port,
    async (api) => {
      const query = new URLSearchParams();
      if (repo !== undefined) query.set('repo', repoParam(repo));
      if (kind !== undefined) query.set('kind', kind);
      return (await api<{ entries: GlossaryEntry[] }>('GET', `/api/glossary?${query.toString()}`)).entries;
    },
    () => openStores(env).glossary.list({ ...(repo === undefined ? {} : { repo }), ...(kind === undefined ? {} : { kind }) }),
  );
  emit(io, values.json === true, entries, () => entries.map((entry) => `${entry.slug}  ${entry.kind}  ${entry.term}  ${scopeText(entry)}\n`).join(''));
  return 0;
}

async function get(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parsing(VOCAB_USAGE, () => parseArgs({ args: [...args], options: { ...COMMON }, allowPositionals: true }));
  const slug = oneArgument(positionals, 'a slug');
  const env = resolveEnv(values.data, values.config);
  const missing = `no glossary entry "${slug}"`;
  const entry = await withServer(
    env.port,
    (api) => api<GlossaryEntry>('GET', `/api/glossary/${encodeURIComponent(slug)}`, { notFound: missing }),
    () => {
      const found = openStores(env).glossary.get(slug);
      if (found === null) throw new Error(missing);
      return found;
    },
  );
  emit(io, values.json === true, entry, () => entryText(entry));
  return 0;
}

async function propose(args: readonly string[], io: Io): Promise<number> {
  const { values } = parsing(VOCAB_USAGE, () =>
    parseArgs({
      args: [...args],
      options: {
        ...COMMON,
        term: { type: 'string' }, meaning: { type: 'string' }, not: { type: 'string' }, example: { type: 'string', multiple: true },
        alias: { type: 'string', multiple: true }, scope: { type: 'string', multiple: true }, kind: { type: 'string' }, evidence: { type: 'string' },
        session: { type: 'string' }, 'agent-type': { type: 'string' }, model: { type: 'string' },
      },
      allowPositionals: false,
    }),
  );
  const term = values.term?.trim();
  const meaning = values.meaning?.trim();
  if (term === undefined || term === '') throw new UsageError('propose needs --term', VOCAB_USAGE);
  if (meaning === undefined || meaning === '') throw new UsageError('propose needs --meaning', VOCAB_USAGE);
  const examples = (values.example ?? []).map((text) => {
    const cut = text.indexOf('|');
    if (cut < 0) throw new UsageError(`--example must be "<say>|<infer>", got "${text}"`, VOCAB_USAGE);
    return { say: text.slice(0, cut).trim(), infer: text.slice(cut + 1).trim() };
  });
  const kind = kindOption(values.kind) ?? 'term';
  const slug = term.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '');
  if (slug === '') throw new Error(`the term "${term}" has no letters or digits to make a slug from`);
  const env = resolveEnv(values.data, values.config);
  const input = {
    slug, kind, term, aliases: values.alias ?? [], names: [], meaning, not: values.not ?? null,
    examples, detail: null, scope: values.scope ?? [], priority: 0, related: [], sources: [], createdAt: 0, updatedAt: 0, updatedBy: 'cli',
    proposedBy: {
      sessionId: sessionOption(values.session), repo: cwdRepo(env),
      agentType: values['agent-type'] ?? null, model: values.model ?? null,
    },
    evidence: values.evidence ?? null,
  };
  const proposal = await withServer(
    env.port,
    (api) => api<GlossaryProposal>('POST', '/api/glossary/proposals', { body: input }),
    () => openStores(env).glossary.propose(input),
  );
  emit(io, values.json === true, proposal, () => `proposed ${proposal.file}, pending Meet\n`);
  return 0;
}

async function render(args: readonly string[], io: Io): Promise<number> {
  const { values } = parsing(VOCAB_USAGE, () => parseArgs({ args: [...args], options: { ...COMMON, repo: { type: 'string' } }, allowPositionals: false }));
  const env = resolveEnv(values.data, values.config);
  const repo = values.repo === undefined ? cwdRepo(env) : repoOption(values.repo);
  const result = await withServer(
    env.port,
    (api) => api<GlossaryRender>('GET', `/api/glossary/render?repo=${encodeURIComponent(repoParam(repo))}`),
    () => {
      const { glossary, kb } = openStores(env);
      return glossary.render(repo, kb.index().notes.length > 0 ? kbHint(kb.index(), repo, Date.now()) : null);
    },
  );
  emit(io, values.json === true, result, () => result.block);
  if (values.json !== true) io.err(`-- ${String(result.bytes)} chars, ${String(result.included.length)} entries, ${String(result.omitted.length)} omitted\n`);
  return 0;
}

async function approve(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parsing(VOCAB_USAGE, () => parseArgs({ args: [...args], options: { ...COMMON }, allowPositionals: true }));
  const file = oneArgument(positionals, 'a proposal file');
  const env = resolveEnv(values.data, values.config);
  const entry = await withServer(
    env.port,
    (api) => api<GlossaryEntry>('POST', `/api/glossary/proposals/${encodeURIComponent(file)}/approve`, { body: {}, notFound: `no proposal ${file}` }),
    () => openStores(env).glossary.approve(file, null, 'cli'),
  );
  emit(io, values.json === true, entry, () => `approved ${entry.slug}\n`);
  return 0;
}

async function reject(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parsing(VOCAB_USAGE, () => parseArgs({ args: [...args], options: { ...COMMON, reason: { type: 'string' } }, allowPositionals: true }));
  const file = oneArgument(positionals, 'a proposal file');
  const reason = values.reason ?? null;
  const env = resolveEnv(values.data, values.config);
  await withServer(
    env.port,
    (api) => api<null>('POST', `/api/glossary/proposals/${encodeURIComponent(file)}/reject`, { body: { reason }, notFound: `no proposal ${file}` }),
    () => openStores(env).glossary.reject(file, 'cli', reason),
  );
  emit(io, values.json === true, { file, status: 'rejected' }, () => `rejected ${file}\n`);
  return 0;
}

export async function vocabCommand(args: readonly string[], io: Io): Promise<number> {
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h' || command === 'help') {
    io.out(VOCAB_USAGE);
    return 0;
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    io.out(VOCAB_USAGE);
    return 0;
  }
  switch (command) {
    case 'list': return list(rest, io);
    case 'get': return get(rest, io);
    case 'propose': return propose(rest, io);
    case 'render': return render(rest, io);
    case 'approve': return approve(rest, io);
    case 'reject': return reject(rest, io);
    default:
      throw new UsageError(command === undefined ? 'vocab needs a command' : `unknown vocab command "${command}"`, VOCAB_USAGE);
  }
}
