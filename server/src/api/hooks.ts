import type { LedgerRow } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import type { Bus } from '../bus';
import type { GlossarySelector } from '../glossary/select';
import { repoFromCwd } from '../config';
import type { DecisionStore } from '../store/decisions';
import type { Ledger } from '../store/ledger';
import { toActivity, truncateLarge } from '../store/ledger';
import type { SessionStore } from '../store/sessions';
import { isRecord, textOrNull } from '../util/values';

// POST /api/hook: where the relay hook (hooks/taskmaster_hook.py) delivers every Claude Code hook event. The order is fixed:
//   1. the event goes into the ledger, in full (what is over 32 KB is cut to its size and hash, see truncateLarge), before anything else happens to it;
//   2. the session store applies it (the store reads the event itself, not the ledger copy, so a cut field cannot hide anything);
//   3. the decision store is told, so that a terminal answer clears a pending decision, and the glossary selector, which reads Agent briefs and injections;
//   4. the bus announces the activity line the ledger row projects to, if it has one.
// The answer is 204 with no body whatever arrives and whatever fails, so the relay (which ignores answers anyway) and Claude Code
// are never affected by this server: a step that fails is logged to stderr once and the next step still runs.

// Fastify's own limit is 1 MB, which a 2 MB tool_response is well over. A hook payload is whatever a tool produced, so this route
// takes up to 64 MB; the ledger keeps 32 KB of it per field.
const BODY_LIMIT = 64 * 1024 * 1024;

export interface HookRouteDeps {
  store: SessionStore;
  ledger: Ledger;
  bus: Bus;
  cliVersion: string | null;   // `claude --version`, read once at boot: the version of a row whose session has none of its own
  workspaceRoot: string;
  decisions?: DecisionStore;
  selector?: GlossarySelector;
}

/** A body sent as JSON: the value it holds, `{ _unparsed: <the text> }` when it does not parse, undefined when it is empty. */
function readJson(body: string): unknown {
  if (body.trim() === '') return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return { _unparsed: body };
  }
}

/** A body sent as anything but JSON: kept as text, whatever it looks like, and never taken for an event. */
function readText(body: string): unknown {
  return body.trim() === '' ? undefined : { _unparsed: body };
}

/**
 * The event name and payload in whatever arrived. The relay sends `{ event, payload }`; anything else is still logged: the event
 * is "Unknown" unless the body names one, and the payload is what arrived under `payload` (the whole body when there is no such
 * key), wrapped as `{ _raw: ... }` when that is not an object, so that nothing that was sent is lost.
 */
function envelopeOf(body: unknown): { event: string; payload: Record<string, unknown> } {
  const event = isRecord(body) && typeof body.event === 'string' && body.event !== '' ? body.event : 'Unknown';
  const arrived = isRecord(body) && 'payload' in body ? body.payload : body;
  return { event, payload: isRecord(arrived) ? arrived : { _raw: arrived ?? null } };
}

// The context hook (hooks/taskmaster_context.py) reports what it injected and surfaced under these names; they are ledgered as they are.
export const OWN_EVENTS: ReadonlySet<string> = new Set(['glossary.injected', 'glossary.selected', 'kb.surfaced']);

export function registerHookRoutes(app: FastifyInstance, deps: HookRouteDeps): void {
  const { store, ledger, bus, cliVersion, workspaceRoot, decisions, selector } = deps;
  const failed = new Set<string>();

  /** Runs one step. A failure is logged to stderr the first time that step fails, and the step gives null. */
  function attempt<T>(step: string, run: () => T): T | null {
    try {
      return run();
    } catch (error) {
      if (!failed.has(step)) {
        failed.add(step);
        console.error(`taskmaster: ${step} failed: ${error instanceof Error ? error.message : String(error)} (further failures of this step are not logged)`);
      }
      return null;
    }
  }

  // The route lives in its own scope so that the lenient body reading below applies to it alone: every other route of the app
  // keeps Fastify's own parsing (a body that is not JSON is a 400 there).
  void app.register(async (scope) => {
    // The relay's body is whatever Claude Code printed, and it is logged however it reads, so nothing may reject it: not a body
    // that is not JSON, not a content type nobody planned for, not a key called __proto__. Only a body sent as application/json
    // is read as JSON, as the relay sends it. A web page can send a form or plain text to this server without asking first (a
    // browser lets a page POST those across origins, but not JSON), so those are only logged as text, never taken for an event.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: BODY_LIMIT }, (_request, body, done) => {
      done(null, readJson(String(body)));
    });
    scope.addContentTypeParser('*', { parseAs: 'string', bodyLimit: BODY_LIMIT }, (_request, body, done) => {
      done(null, readText(String(body)));
    });

    scope.post('/api/hook', { bodyLimit: BODY_LIMIT }, (request, reply) => {
      const receivedAt = Date.now();
      const { event, payload } = envelopeOf(request.body);

      const cwd = textOrNull(payload.cwd);
      const sessionId = textOrNull(payload.session_id);
      const row: LedgerRow | null = attempt('writing the ledger', () =>
        ledger.append({
          event: OWN_EVENTS.has(event) ? event : `hook.${event}`,
          sessionId,
          repo: cwd !== null ? repoFromCwd(cwd, workspaceRoot) : OWN_EVENTS.has(event) ? textOrNull(payload.repo) : null,
          agentId: textOrNull(payload.agent_id),
          agentType: textOrNull(payload.agent_type),
          // The Claude Code that runs the session (its registry file); the one the server read at boot when the session has none yet.
          cliVersion: (sessionId === null ? null : store.cliVersionOf(sessionId)) ?? cliVersion,
          payload: truncateLarge(payload),
        }),
      );
      attempt('applying a hook event to the session store', () => {
        store.applyHook({ event, receivedAt, payload });
      });
      if (row !== null && decisions !== undefined) {
        attempt('telling the decision store', () => {
          decisions.observe(row.event, payload);
        });
      }
      if (row !== null && selector !== undefined) {
        attempt('telling the glossary selector', () => {
          selector.observe(row, payload);
        });
      }
      if (row !== null) {
        attempt('announcing an activity event', () => {
          const activity = toActivity(row);
          if (activity !== null) bus.emit('activity', activity);
        });
      }
      return reply.code(204).send();
    });
  });
}
