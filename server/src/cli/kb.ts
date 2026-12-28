import { parseArgs } from 'node:util';
import type { KbKind, KbNote, KbSearchHit } from '@taskmaster/shared';
import { KB_KINDS } from '../kb/validate';
import { COMMON, UsageError, cwdRepo, emit, openStores, parsing, repoOption, repoParam, resolveEnv, sessionOption, withServer, type Io } from './client';

export const KB_USAGE = `Usage: taskmaster kb <command> [options]

Commands:
  add --title <t> --body <b> [--why <w>] [--verify <v>] [--repo <r>]... [--tag <t>]... [--kind gotcha|fact|decision|temp]
      [--moment <m>] [--session <id>] [--agent-type <t>] [--model <m>]
                                              Write a note for later sessions; a gotcha needs --why. No --repo: this directory's repo
  search <words>... [--repo <r>] [--limit <n>]
                                              Notes that answer, best first: id  score  title
  get <id>                                    The note in full
  confirm <id> [--session <id>]               Say the note still holds
  retire <id>                                 Take the note out of use
  list [--repo <r>] [--since <iso or ms>] [--kind <k>]
                                              The active notes, newest first

Every command takes --data <dir> (default: the repo's dataDir), --config <file> (default: the repo's taskmaster.config.json) and --json. The repo is a path under the workspace or "workspace".
Writes go through the server when it is running, and to the files when it is not. --session defaults to $CLAUDE_CODE_SESSION_ID.
`;

function kindOption(value: string | undefined): KbKind | undefined {
  if (value === undefined) return undefined;
  if (!(KB_KINDS as readonly string[]).includes(value)) throw new UsageError(`--kind must be one of ${KB_KINDS.join(', ')}, got "${value}"`, KB_USAGE);
  return value as KbKind;
}

function oneArgument(positionals: string[], what: string): string {
  if (positionals.length !== 1) throw new UsageError(`needs ${what}`, KB_USAGE);
  return positionals[0] as string;
}

function when(at: number): string {
  return new Date(at).toISOString();
}

function noteText(note: KbNote): string {
  const out = [
    `${note.title}  [${note.id}]`,
    `kind: ${note.kind}   status: ${note.status}`,
    `repos: ${note.when.repos.join(', ')}`,
  ];
  if (note.when.moment !== null) out.push(`moment: ${note.when.moment}`);
  if (note.tags.length > 0) out.push(`tags: ${note.tags.join(', ')}`);
  out.push('', note.body);
  if (note.why !== null) out.push('', `why: ${note.why}`);
  if (note.verify !== null) out.push(`verify: ${note.verify}`);
  const by = note.createdBy;
  const origin = [by.repo, by.agentType, by.model, by.sessionId === null ? 'no session id' : `session ${by.sessionId}`].filter((part) => part !== null);
  out.push('', `written ${when(note.createdAt)} by ${origin.join(', ')}`);
  out.push(`confirmed ${String(note.confirmations.length)} time${note.confirmations.length === 1 ? '' : 's'}, last ${when(note.lastConfirmedAt)}`);
  for (const item of note.history) out.push(`  ${when(item.at)}  ${item.by}  ${item.change}`);
  return `${out.join('\n')}\n`;
}

function sinceOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const at = /^\d+$/.test(value.trim()) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(at)) throw new UsageError(`--since must be milliseconds since the epoch or an ISO date or time, got "${value}"`, KB_USAGE);
  return at;
}

async function add(args: readonly string[], io: Io): Promise<number> {
  const { values } = parsing(KB_USAGE, () =>
    parseArgs({
      args: [...args],
      options: {
        ...COMMON,
        title: { type: 'string' }, body: { type: 'string' }, why: { type: 'string' }, verify: { type: 'string' }, repo: { type: 'string', multiple: true },
        tag: { type: 'string', multiple: true }, kind: { type: 'string' }, moment: { type: 'string' }, session: { type: 'string' },
        'agent-type': { type: 'string' }, model: { type: 'string' },
      },
      allowPositionals: false,
    }),
  );
  if (values.title === undefined || values.title.trim() === '') throw new UsageError('add needs --title', KB_USAGE);
  if (values.body === undefined || values.body.trim() === '') throw new UsageError('add needs --body', KB_USAGE);
  const kind = kindOption(values.kind) ?? 'fact';
  const why = values.why?.trim() ?? '';
  if (kind === 'gotcha' && why === '') throw new Error('a gotcha needs --why: the incident that proved it');
  const env = resolveEnv(values.data, values.config);
  const here = cwdRepo(env);
  const given = (values.repo ?? []).map(repoOption);
  if (given.includes(null)) throw new UsageError('--repo outside is not a repo a note can be for', KB_USAGE);
  const repos = given.length > 0 ? (given as string[]) : here === null ? [] : [here];
  if (repos.length === 0) throw new Error('this directory is outside the workspace, so say which repo the note is for with --repo');
  const input = {
    title: values.title, kind, when: { repos, moment: values.moment ?? null }, body: values.body, why: why === '' ? null : why,
    verify: values.verify ?? null, tags: values.tag ?? [],
    createdBy: { sessionId: sessionOption(values.session), repo: here, agentType: values['agent-type'] ?? null, model: values.model ?? null },
  };
  const note = await withServer(
    env.port,
    (api) => api<KbNote>('POST', '/api/kb', { body: input }),
    () => openStores(env).kb.add(input),
  );
  emit(io, values.json === true, note, () => `added ${note.id}\n`);
  return 0;
}

async function search(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parsing(KB_USAGE, () =>
    parseArgs({ args: [...args], options: { ...COMMON, repo: { type: 'string' }, limit: { type: 'string' } }, allowPositionals: true }),
  );
  if (positionals.length === 0) throw new UsageError('search needs words to look for', KB_USAGE);
  if (values.limit !== undefined && !/^[1-9]\d*$/.test(values.limit)) throw new UsageError(`--limit must be a whole number of at least 1, got "${values.limit}"`, KB_USAGE);
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  const repo = values.repo === undefined ? undefined : repoOption(values.repo);
  const query = positionals.join(' ');
  const env = resolveEnv(values.data, values.config);
  const hits = await withServer(
    env.port,
    (api) => {
      const params = new URLSearchParams({ q: query });
      if (repo !== undefined) params.set('repo', repoParam(repo));
      if (limit !== undefined) params.set('limit', String(limit));
      return api<KbSearchHit[]>('GET', `/api/kb/search?${params.toString()}`);
    },
    () => openStores(env).kb.search(query, { ...(repo === undefined ? {} : { repo }), ...(limit === undefined ? {} : { limit }) }),
  );
  emit(io, values.json === true, hits, () => hits.map((hit) => `${hit.note.id}  ${String(hit.score)}  ${hit.note.title}\n`).join(''));
  return 0;
}

async function get(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parsing(KB_USAGE, () => parseArgs({ args: [...args], options: { ...COMMON }, allowPositionals: true }));
  const id = oneArgument(positionals, 'a note id');
  const env = resolveEnv(values.data, values.config);
  const missing = `no note ${id}`;
  const note = await withServer(
    env.port,
    (api) => api<KbNote>('GET', `/api/kb/${encodeURIComponent(id)}`, { notFound: missing }),
    () => {
      const found = openStores(env).kb.get(id);
      if (found === null) throw new Error(missing);
      return found;
    },
  );
  emit(io, values.json === true, note, () => noteText(note));
  return 0;
}

async function confirm(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parsing(KB_USAGE, () =>
    parseArgs({ args: [...args], options: { ...COMMON, session: { type: 'string' } }, allowPositionals: true }),
  );
  const id = oneArgument(positionals, 'a note id');
  const sessionId = sessionOption(values.session);
  const env = resolveEnv(values.data, values.config);
  const missing = `no note ${id}`;
  const note = await withServer(
    env.port,
    (api) => api<KbNote>('POST', `/api/kb/${encodeURIComponent(id)}/confirm`, { body: { sessionId }, notFound: missing }),
    () => {
      const { kb } = openStores(env);
      if (kb.get(id) === null) throw new Error(missing);
      return kb.confirm(id, sessionId);
    },
  );
  emit(io, values.json === true, note, () => `confirmed ${note.id}\n`);
  return 0;
}

async function retire(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parsing(KB_USAGE, () => parseArgs({ args: [...args], options: { ...COMMON }, allowPositionals: true }));
  const id = oneArgument(positionals, 'a note id');
  const env = resolveEnv(values.data, values.config);
  const missing = `no note ${id}`;
  const note = await withServer(
    env.port,
    (api) => api<KbNote>('POST', `/api/kb/${encodeURIComponent(id)}/retire`, { body: {}, notFound: missing }),
    () => {
      const { kb } = openStores(env);
      if (kb.get(id) === null) throw new Error(missing);
      return kb.retire(id, 'cli');
    },
  );
  emit(io, values.json === true, note, () => `retired ${note.id}\n`);
  return 0;
}

async function list(args: readonly string[], io: Io): Promise<number> {
  const { values } = parsing(KB_USAGE, () =>
    parseArgs({ args: [...args], options: { ...COMMON, repo: { type: 'string' }, since: { type: 'string' }, kind: { type: 'string' } }, allowPositionals: false }),
  );
  const kind = kindOption(values.kind);
  const since = sinceOption(values.since);
  const repo = values.repo === undefined ? undefined : repoOption(values.repo);
  const env = resolveEnv(values.data, values.config);
  const notes = await withServer(
    env.port,
    async (api) => {
      const params = new URLSearchParams({ status: 'active' });
      if (repo !== undefined) params.set('repo', repoParam(repo));
      if (kind !== undefined) params.set('kind', kind);
      if (since !== undefined) params.set('since', String(since));
      return (await api<{ notes: KbNote[] }>('GET', `/api/kb?${params.toString()}`)).notes;
    },
    () => openStores(env).kb.list({ status: 'active', ...(repo === undefined ? {} : { repo }), ...(kind === undefined ? {} : { kind }), ...(since === undefined ? {} : { since }) }),
  );
  emit(io, values.json === true, notes, () => notes.map((note) => `${note.id}  ${note.kind}  ${note.title}  (${note.when.repos.join(', ')})\n`).join(''));
  return 0;
}

export async function kbCommand(args: readonly string[], io: Io): Promise<number> {
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h' || command === 'help' || rest.includes('--help') || rest.includes('-h')) {
    io.out(KB_USAGE);
    return 0;
  }
  switch (command) {
    case 'add': return add(rest, io);
    case 'search': return search(rest, io);
    case 'get': return get(rest, io);
    case 'confirm': return confirm(rest, io);
    case 'retire': return retire(rest, io);
    case 'list': return list(rest, io);
    default:
      throw new UsageError(command === undefined ? 'kb needs a command' : `unknown kb command "${command}"`, KB_USAGE);
  }
}
