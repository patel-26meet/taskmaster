import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, isAbsolute, normalize, relative, sep } from 'node:path';
import type { SessionFile, SessionFileText } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import type { DispatchStore } from '../dispatch/store';
import { findTranscript, scanFamilies, transcriptFamily } from '../sources/session-files';
import type { SessionStore } from '../store/sessions';
import { isFileId, resolveInside } from '../util/paths';
import { queryText } from './query';

// The Markdown files a terminal's sessions wrote (:id is a dispatch id or a session id):
//   GET /api/terminals/:id/files            the files, newest write first ([] for an unknown id)
//   GET /api/terminals/:id/file?path=<abs>  the text of a listed file, at most 2 MB (404 for a path that is not listed or is gone)

export const FILE_MAX = 2 * 1024 * 1024;

export interface FileRouteDeps {
  dispatches: Pick<DispatchStore, 'get' | 'bySession' | 'list'>;
  sessions: Pick<SessionStore, 'get' | 'list'>;
  projectsDir: string;
  workspaceRoot: string;
  homeDir: string;
}

export function registerFileRoutes(app: FastifyInstance, deps: FileRouteDeps): void {
  const { dispatches, sessions, projectsDir } = deps;

  const sessionIds = (id: string): string[] => {
    const direct = dispatches.get(id);
    const ids = new Set<string>(direct === undefined ? [id] : []);
    const agents = new Set<string>();
    const owner = direct ?? dispatches.bySession(id);
    // Plan in one session, build in another: a ticket's dispatches share their files.
    const family = owner === undefined ? [] : owner.ticket === null ? [owner] : dispatches.list().filter((d) => d.id === owner.id || d.ticket === owner.ticket);
    for (const run of family.flatMap((d) => d.runs)) {
      if (run.sessionId !== null) ids.add(run.sessionId);
      if (run.agentsId !== null) agents.add(run.agentsId);
    }
    if (agents.size > 0) for (const s of sessions.list({ all: true })) if (s.agentsId !== null && agents.has(s.agentsId)) ids.add(s.sessionId);
    return [...ids].filter(isFileId);
  };

  const transcripts = (id: string): string[] => {
    const paths = new Set<string>();
    for (const sid of sessionIds(id)) {
      const known = sessions.get(sid)?.transcriptPath;
      const path = (known === null || known === undefined ? null : resolveInside(projectsDir, known)) ?? findTranscript(projectsDir, sid);
      if (path !== null) paths.add(path);
    }
    return [...paths];
  };

  const shown = (path: string): string => {
    for (const [root, prefix] of [[deps.workspaceRoot, ''], [deps.homeDir, '~/']] as const) {
      const rel = relative(root, path);
      if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return prefix + rel;
    }
    return path;
  };

  const list = async (id: string): Promise<SessionFile[]> => {
    const families = await Promise.all(transcripts(id).map(transcriptFamily));
    const found = await scanFamilies(families.flat());
    return [...found]
      .map(([path, { writes, lastAt }]) => ({ path, name: basename(path), shown: shown(path), writes, lastAt, exists: existsSync(path) }))
      .sort((a, b) => Number(b.exists) - Number(a.exists) || b.lastAt - a.lastAt);
  };

  app.get<{ Params: { id: string } }>('/api/terminals/:id/files', (request) => list(request.params.id));

  app.get<{ Params: { id: string }; Querystring: { path?: unknown } }>('/api/terminals/:id/file', async (request, reply) => {
    const asked = queryText(request.query.path);
    const path = asked === undefined ? undefined : normalize(asked);
    if (path === undefined || !(await list(request.params.id)).some((f) => f.path === path)) return reply.code(404).send({ error: 'not found' });
    try {
      const handle = await open(path, 'r');
      try {
        const info = await handle.stat();
        const buffer = Buffer.alloc(Math.min(info.size, FILE_MAX));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const body: SessionFileText = { path, text: buffer.subarray(0, bytesRead).toString('utf8'), mtime: info.mtimeMs, truncated: info.size > FILE_MAX };
        return body;
      } finally { await handle.close(); }
    } catch { return reply.code(404).send({ error: 'not found' }); }
  });
}
