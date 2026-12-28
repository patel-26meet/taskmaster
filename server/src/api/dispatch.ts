import { readFileSync } from 'node:fs';
import { defaultBranch, EFFORTS, PERMISSION_MODES, TITLE_MAX, type DispatchEngine, type DispatchRoute, type DispatchStart, type RepoSuggestRequest, type RepoSuggestions } from '@taskmaster/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config';
import { readCursorLog } from '../dispatch/cursor';
import { stampRows, type Dispatcher } from '../dispatch/dispatcher';
import type { RepoBases } from '../dispatch/bases';
import type { Exec } from '../dispatch/exec';
import type { RepoGroupStore } from '../dispatch/groups';
import { listRepos } from '../dispatch/repos';
import type { DispatchStore } from '../dispatch/store';

// Dispatch routes under /api/dispatch. A request with an Origin other than the board's is a 403 before its body is read.

export const TEXT_MAX = 20_000;
const REPOS_TTL_MS = 30_000;
const ROUTES: readonly DispatchRoute[] = ['auto', 'claude', 'cursor'];
const ENGINES: readonly DispatchEngine[] = ['claude', 'cursor'];
export const EXTRA_REPOS_MAX = 5;
const GIT_MS = 15_000;
const MODEL = /^[\w.\-[\]]{1,64}$/;

export interface DispatchRouteDeps {
  dispatcher: Pick<Dispatcher, 'start' | 'reply' | 'stop'>;
  store: Pick<DispatchStore, 'get' | 'list'>;
  config: Pick<Config, 'boardUrl' | 'workspaceRoot' | 'dispatch'>;
  groups: Pick<RepoGroupStore, 'list' | 'save' | 'delete'>;
  bases: Pick<RepoBases, 'get' | 'set'>;
  exec: Exec;
  repos?: () => { repo: string; dir: string }[];
  /** Which repos a title and brief are about; without it the route answers with no picks. */
  suggest?: (request: RepoSuggestRequest) => Promise<RepoSuggestions>;
  now?: () => number;
}

const originOf = (url: string): string | null => {
  try { return new URL(url).origin; } catch { return null; }
};

export function originHook(boardUrl: string): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (request, reply) => {
    const { origin } = request.headers;
    if (origin !== undefined && origin !== originOf(boardUrl)) await reply.code(403).send({ error: 'forbidden origin' });
  };
}

export function boundedText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length >= 1 && text.length <= TEXT_MAX ? text : null;
}

const record = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);

export function registerDispatchRoutes(root: FastifyInstance, deps: DispatchRouteDeps): void {
  void root.register(async (app) => {
    app.addHook('onRequest', originHook(deps.config.boardUrl));
    dispatchRoutes(app, deps);
  });
}

function dispatchRoutes(app: FastifyInstance, deps: DispatchRouteDeps): void {
  const { dispatcher, store, config, groups, bases, exec } = deps;
  const now = deps.now ?? Date.now;
  const findRepos = deps.repos ?? (() => listRepos(config.workspaceRoot));
  let cached: { at: number; repos: { repo: string; dir: string }[] } | null = null;
  const repos = (): { repo: string; dir: string }[] => {
    if (cached === null || now() - cached.at >= REPOS_TTL_MS) cached = { at: now(), repos: findRepos() };
    return cached.repos;
  };
  const notFound = (reply: FastifyReply): FastifyReply => reply.code(404).send({ error: 'not found' });
  const bad = (reply: FastifyReply, error: string): FastifyReply => reply.code(400).send({ error });

  app.get('/api/dispatch', () => store.list());
  app.get('/api/dispatch/repos', () => repos().map((r) => ({ ...r, base: bases.get(r.repo) })));

  // A repo with no origin remote has only local branches to pick from.
  const branchesOf = async (dir: string): Promise<string[]> => {
    const git = (args: string[]) => exec('git', ['-C', dir, ...args], { cwd: dir, timeoutMs: GIT_MS });
    const lines = (out: string): string[] => out.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    const remotes = await git(['remote']);
    if (remotes.code === 0 && lines(remotes.stdout).includes('origin')) {
      const r = await git(['branch', '-r', '--format=%(refname:short)']);
      return lines(r.stdout).filter((b) => b.startsWith('origin/') && b !== 'origin/HEAD').map((b) => b.slice('origin/'.length));
    }
    return lines((await git(['branch', '--format=%(refname:short)'])).stdout);
  };
  app.get<{ Params: { '*': string } }>('/api/dispatch/repos/*', async (request, reply) => {
    const m = /^(.+)\/branches$/.exec(request.params['*']);
    const found = m === null ? undefined : repos().find((r) => r.repo === m[1]);
    return found === undefined ? notFound(reply) : branchesOf(found.dir);
  });
  app.put<{ Params: { '*': string } }>('/api/dispatch/bases/*', async (request, reply) => {
    const name = request.params['*'];
    const found = repos().find((r) => r.repo === name);
    if (found === undefined) return notFound(reply);
    const branch = record(request.body)?.branch;
    if (typeof branch !== 'string' || !(await branchesOf(found.dir)).includes(branch)) return bad(reply, 'branch must be one of the repo\'s branches (origin, or local when it has no origin)');
    bases.set(found.repo, branch);
    return reply.code(204).send();
  });

  app.get('/api/dispatch/groups', () => groups.list());
  app.post('/api/dispatch/groups', (request, reply) => {
    const body = record(request.body);
    if (body === null || typeof body.name !== 'string' || !Array.isArray(body.repos) || !body.repos.every((r) => typeof r === 'string')) return bad(reply, 'name and repos are required');
    const known = repos();
    const unknown = (body.repos as string[]).find((r) => !known.some((k) => k.repo === r));
    if (unknown !== undefined) return bad(reply, `unknown repo ${unknown}`);
    try {
      return reply.code(201).send(groups.save({ name: body.name, repos: body.repos as string[] }));
    } catch (error) {
      return bad(reply, error instanceof Error ? error.message : String(error));
    }
  });
  app.delete<{ Params: { slug: string } }>('/api/dispatch/groups/:slug', (request, reply) => {
    return groups.delete(request.params.slug) ? reply.code(204).send() : notFound(reply);
  });
  app.get<{ Params: { id: string } }>('/api/dispatch/:id', (request, reply) => {
    return store.get(request.params.id) ?? notFound(reply);
  });

  app.post('/api/dispatch/suggest', async (request, reply) => {
    const body = record(request.body);
    if (body === null) return bad(reply, 'body must be an object');
    const text = (value: unknown): string | null => (value === undefined || value === null ? '' : typeof value === 'string' && value.length <= TEXT_MAX ? value : null);
    const title = text(body.title);
    const brief = text(body.brief);
    if (title === null || brief === null) return bad(reply, `title and brief must be strings of at most ${String(TEXT_MAX)} characters`);
    if (body.ticket !== undefined && (typeof body.ticket !== 'string' || !/^AS-\d+$/.test(body.ticket))) return bad(reply, 'ticket must look like AS-<number>');
    const none: RepoSuggestions = { picks: [], ranked: [] };
    if (deps.suggest === undefined || (title.trim() === '' && brief.trim() === '' && body.ticket === undefined)) return none;
    return deps.suggest({ title, brief, ...(typeof body.ticket === 'string' ? { ticket: body.ticket } : {}) });
  });

  app.post('/api/dispatch', async (request, reply) => {
    const body = record(request.body);
    if (body === null) return bad(reply, 'body must be an object');
    if (body.title !== undefined && body.title !== null && typeof body.title !== 'string') return bad(reply, 'title must be a string');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (title.length > TITLE_MAX) return bad(reply, `title must be at most ${String(TITLE_MAX)} characters`);
    if (title.startsWith('-')) return bad(reply, 'title must not start with -');
    const brief = typeof body.brief === 'string' ? body.brief.trim() : null;
    if (brief === null || brief.length > TEXT_MAX) return bad(reply, `brief must be at most ${String(TEXT_MAX)} characters`);
    if (typeof body.repo !== 'string' || !repos().some((r) => r.repo === body.repo)) return bad(reply, 'unknown repo');
    const route = ROUTES.find((r) => r === body.route);
    if (route === undefined) return bad(reply, 'route must be auto, claude or cursor');
    const permissionMode = body.permissionMode === undefined ? config.dispatch.permissionMode : PERMISSION_MODES.find((m) => m === body.permissionMode);
    if (permissionMode === undefined) return bad(reply, 'unknown permissionMode');
    const effort = body.effort === undefined || body.effort === null ? null : EFFORTS.find((e) => e === body.effort);
    if (effort === undefined) return bad(reply, 'unknown effort');
    const model = body.model === undefined || body.model === null ? null : body.model;
    if (model !== null && (typeof model !== 'string' || !MODEL.test(model) || model.startsWith('-'))) return bad(reply, 'invalid model');
    if (body.useWorktree !== undefined && typeof body.useWorktree !== 'boolean') return bad(reply, 'useWorktree must be true or false');
    if (body.reuseBranch !== undefined && typeof body.reuseBranch !== 'boolean') return bad(reply, 'reuseBranch must be true or false');
    const extraRepos = body.extraRepos ?? [];
    if (!Array.isArray(extraRepos) || !extraRepos.every((r) => typeof r === 'string')) return bad(reply, 'extraRepos must be a list of repo names');
    if (extraRepos.length > EXTRA_REPOS_MAX) return bad(reply, `at most ${String(EXTRA_REPOS_MAX)} extra repos`);
    if (new Set(extraRepos).size !== extraRepos.length) return bad(reply, 'extraRepos must be distinct');
    if (extraRepos.includes(body.repo)) return bad(reply, 'extraRepos must not include the main repo');
    const known = repos();
    const unknown = extraRepos.find((r) => !known.some((k) => k.repo === r));
    if (unknown !== undefined) return bad(reply, `unknown repo ${unknown}`);
    if (body.ticket !== undefined && (typeof body.ticket !== 'string' || !/^AS-\d+$/.test(body.ticket))) return bad(reply, 'ticket must look like AS-<number>');
    if (body.branch !== undefined && typeof body.branch !== 'string') return bad(reply, 'branch must be a string');
    const branch = body.branch === undefined || body.branch.trim() === '' ? defaultBranch(title, brief) : body.branch.trim();
    if (branch.startsWith('-') || branch.includes('@{') || (await exec('git', ['check-ref-format', '--branch', branch], { cwd: config.workspaceRoot, timeoutMs: GIT_MS })).code !== 0) return bad(reply, 'invalid branch name');
    const noBase = [body.repo, ...extraRepos].find((r) => bases.get(r) === null);
    if (noBase !== undefined) return bad(reply, `no prod branch known for ${noBase}`);
    const input: DispatchStart = {
      title: title === '' ? null : title, repo: body.repo, brief, route, model, effort, permissionMode, useWorktree: body.useWorktree ?? config.dispatch.useWorktree,
      branch, extraRepos, reuseBranch: body.reuseBranch ?? false,
      ...(typeof body.ticket === 'string' ? { ticket: body.ticket } : {}),
    };
    return reply.code(201).send(await dispatcher.start(input));
  });

  app.post<{ Params: { id: string } }>('/api/dispatch/:id/reply', async (request, reply) => {
    const body = record(request.body) ?? {};
    const text = boundedText(body.text);
    if (text === null) return bad(reply, `text must be 1 to ${String(TEXT_MAX)} characters`);
    const engine = body.engine === undefined ? undefined : ENGINES.find((e) => e === body.engine);
    if (body.engine !== undefined && engine === undefined) return bad(reply, 'unknown engine');
    const source = body.source === undefined ? 'reply' : (['reply', 'inbox'] as const).find((s) => s === body.source);
    if (source === undefined) return bad(reply, 'unknown source');
    if (body.interrupt !== undefined && typeof body.interrupt !== 'boolean') return bad(reply, 'interrupt must be true or false');
    if (store.get(request.params.id) === undefined) return notFound(reply);
    try {
      const out = await dispatcher.reply(request.params.id, text, { engine, interrupt: body.interrupt ?? false, source });
      return out.failed === null ? reply.code(202).send(out.dispatch) : reply.code(502).send({ error: out.failed });
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string } }>('/api/dispatch/:id/stop', async (request, reply) => {
    if (store.get(request.params.id) === undefined) return notFound(reply);
    return dispatcher.stop(request.params.id);
  });

  app.get<{ Params: { id: string; n: string } }>('/api/dispatch/:id/runs/:n/rows', (request, reply) => {
    const run = store.get(request.params.id)?.runs.find((r) => String(r.n) === request.params.n);
    if (run === undefined || run.engine !== 'cursor') return notFound(reply);
    let text = '';
    try { text = run.logFile === null ? '' : readFileSync(run.logFile, 'utf8'); } catch { /* the log is not written yet */ }
    return stampRows(readCursorLog(text === '' || text.endsWith('\n') ? text : `${text}\n`).rows, run.startedAt);
  });
}
