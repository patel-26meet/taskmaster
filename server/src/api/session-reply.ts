import type { FastifyInstance } from 'fastify';
import type { Config } from '../config';
import type { ClaudeRunner } from '../dispatch/claude';
import { readyForReply } from '../dispatch/router';
import type { Ledger } from '../store/ledger';
import type { SessionStore } from '../store/sessions';
import type { DispatchStore } from '../dispatch/store';
import type { TerminalHub } from '../term/hub';
import { resolveTarget, termKey } from '../term/targets';
import { boundedText, originHook, TEXT_MAX } from './dispatch';

// POST /api/sessions/:id/reply { text }: types into a live background session that taskmaster did not start, resumes an ended one (202).
// 409 for a dispatched session, one mid-turn, or one already being replied to; 502 when the runner fails.

export interface SessionReplyDeps {
  sessions: Pick<SessionStore, 'get' | 'list' | 'hookTimes' | 'on' | 'off'>;
  dispatches: Pick<DispatchStore, 'get' | 'list' | 'bySession'>;
  claude: Pick<ClaudeRunner, 'reply'>;
  hub: Pick<TerminalHub, 'type'>;
  dispatchOf: (sessionId: string, agentsId: string | null) => string | null;
  ledger: Pick<Ledger, 'append'>;
  config: Pick<Config, 'boardUrl'>;
  now?: () => number;
}

const HOLD_MS = 30_000;
const POLL_MS = 1000;

export function registerSessionReplyRoute(root: FastifyInstance, deps: SessionReplyDeps): void {
  void root.register(async (app) => {
    app.addHook('onRequest', originHook(deps.config.boardUrl));
    replyRoute(app, deps);
  });
}

function replyRoute(app: FastifyInstance, deps: SessionReplyDeps): void {
  const running = new Set<string>();
  const now = deps.now ?? (() => Date.now());
  // Holds the session until the resumed turn shows a prompt or Stop hook, so a second reply cannot land in the gap.
  const hold = (sessionId: string, resumedAt: number): void => {
    const startedAt = now();
    const release = (): void => {
      clearInterval(timer);
      deps.sessions.off('session', check);
      running.delete(sessionId);
    };
    const check = (): void => {
      const times = deps.sessions.hookTimes(sessionId);
      const seen = Math.max(times?.promptAt ?? 0, times?.stopAt ?? 0);
      if (seen >= resumedAt || now() - startedAt >= HOLD_MS) release();
    };
    const timer = setInterval(check, POLL_MS);
    timer.unref();
    deps.sessions.on('session', check);
    check();
  };
  app.post<{ Params: { id: string } }>('/api/sessions/:id/reply', async (request, reply) => {
    const asked = deps.sessions.get(request.params.id);
    if (asked === undefined) return reply.code(404).send({ error: 'not found' });
    // /clear gives the live session a new id under the same agents id.
    const session = asked.alive || asked.agentsId === null ? asked : deps.sessions.list({ all: true }).find((s) => s.alive && s.agentsId === asked.agentsId) ?? asked;
    if (session.kind !== 'background' || session.agentsId === null) return reply.code(400).send({ error: 'only a background session can be replied to' });
    if (deps.dispatchOf(session.sessionId, session.agentsId) !== null) return reply.code(409).send({ error: 'reply through /api/dispatch/:id/reply' });
    const body = typeof request.body === 'object' && request.body !== null ? request.body as Record<string, unknown> : {};
    const text = boundedText(body.text);
    if (text === null) return reply.code(400).send({ error: `text must be 1 to ${String(TEXT_MAX)} characters` });
    if (!readyForReply(session)) return reply.code(409).send({ error: 'session is working' });
    if (running.has(session.sessionId)) return reply.code(409).send({ error: 'reply in progress' });
    const resolved = session.alive ? resolveTarget(session.sessionId, { dispatches: deps.dispatches, sessions: deps.sessions }) : null;
    if (resolved !== null && 'error' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    running.add(session.sessionId);
    let outcome = 'sent';
    try {
      const target = { agentsId: session.agentsId, sessionId: session.sessionId, cwd: session.cwd };
      if (resolved !== null) {
        const typedAt = now();
        await deps.hub.type(termKey(resolved.row), resolved.target, text);
        hold(session.sessionId, typedAt);
      } else {
        hold(session.sessionId, (await deps.claude.reply(target, text)).resumedAt);
      }
    } catch (error) {
      outcome = error instanceof Error ? error.message : String(error);
      running.delete(session.sessionId);
    }
    try {
      deps.ledger.append({
        event: 'session.replied', sessionId: session.sessionId, repo: session.repo, agentId: null, agentType: null, cliVersion: null,
        payload: { session: session.sessionId, text, outcome },
      });
    } catch (error) {
      console.error(`taskmaster: writing session.replied failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return outcome === 'sent' ? reply.code(202).send({ ok: true }) : reply.code(502).send({ error: outcome });
  });
}
