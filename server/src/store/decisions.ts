import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { AnsweredBy, DecisionAnswer, DecisionKind, DecisionRequest, WaitResult } from '@taskmaster/shared';
import { ulid } from 'ulid';
import type { Bus } from '../bus';
import { readJsonMap, writeJsonAtomic } from '../util/json-file';
import { isRecord, textOrNull } from '../util/values';
import type { Ledger } from './ledger';
import { truncateLarge } from './ledger';
import type { SessionStore } from './sessions';

// The decisions a sync hook asks the board about: long-polled by the hook, answered from the inbox, held for `holdSeconds`.
// The open ones are saved to `heldFile` and loaded at boot. Each id gets one `decision.answered` ledger row, whatever ended it.

const MAX_WAIT_MS = 25_000;
const SETTLED_KEPT = 200;
const ORPHAN_AFTER_MS = 3000;   // the hook polls back to back; a card nobody waits on for this long has lost its hook
const BOOT_GRACE_MS = 150_000;   // the hook retries a server that went away for 120 s
const KINDS: ReadonlySet<string> = new Set(['permission', 'question', 'plan']);
const TERMINAL_TOOL_EVENTS: ReadonlySet<string> = new Set(['PostToolUse', 'PostToolUseFailure', 'PermissionDenied']);
const TERMINAL_AGENT_EVENTS: ReadonlySet<string> = new Set(['Stop', 'SubagentStop']);

export interface DecisionStoreDeps {
  ledger: Ledger;
  bus: Bus;
  sessions: SessionStore;
  routesFile: string;
  holdSeconds: number;
  /** Where the open decisions are saved; none keeps them in memory only. */
  heldFile?: string;
  now?: () => number;
}

interface Waiter { resolve: (result: WaitResult) => void; timer: NodeJS.Timeout }
interface Open { request: DecisionRequest; waiters: Set<Waiter>; expiry: NodeJS.Timeout; orphan: NodeJS.Timeout | null }

interface Events { changed: [DecisionRequest[]] }

function isRequest(value: unknown): value is DecisionRequest {
  return isRecord(value) && typeof value.id === 'string' && typeof value.kind === 'string' && KINDS.has(value.kind)
    && typeof value.sessionId === 'string' && typeof value.toolName === 'string' && typeof value.askedAt === 'number' && typeof value.expiresAt === 'number';
}

/** A question answered in the terminal comes back with `answers` added, so only its questions are compared. */
function sameInput(request: DecisionRequest, input: unknown): boolean {
  if (request.kind !== 'question') return isDeepStrictEqual(request.input, input);
  const questions = (value: unknown): unknown => (isRecord(value) ? value.questions : value);
  return isDeepStrictEqual(questions(request.input), questions(input));
}

export class DecisionStore extends EventEmitter<Events> {
  readonly #deps: DecisionStoreDeps;
  readonly #now: () => number;
  readonly #open = new Map<string, Open>();
  readonly #settled = new Map<string, WaitResult>();
  readonly #routes: Map<string, boolean>;
  readonly #loaded: Open[] = [];
  #closed = false;

  constructor(deps: DecisionStoreDeps) {
    super();
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#routes = readJsonMap(deps.routesFile, (on): on is boolean => typeof on === 'boolean');
    deps.sessions.on('session', ({ sessionId }) => this.#settleInterrupted(sessionId));
    this.#load();
  }

  ask(input: { kind: DecisionKind; payload: Record<string, unknown> }): { id: string; routed: boolean; expiresAt: number } {
    const { kind, payload } = input;
    const askedAt = this.#now();
    const sessionId = textOrNull(payload.session_id) ?? 'unknown';
    const session = this.#deps.sessions.get(sessionId);
    const request: DecisionRequest = {
      id: ulid(), kind, sessionId,
      agentId: textOrNull(payload.agent_id), agentType: textOrNull(payload.agent_type),
      repo: session?.repo ?? null, sessionName: session?.name ?? null,
      toolName: textOrNull(payload.tool_name) ?? '', toolUseId: textOrNull(payload.tool_use_id),
      input: payload.tool_input ?? null, askedAt,
      expiresAt: askedAt + this.#deps.holdSeconds * 1000,
    };
    const routed = this.routed(sessionId);
    this.#log('decision.asked', request, { ...request, routed });
    if (!routed) return { id: request.id, routed, expiresAt: request.expiresAt };
    this.#armOrphan(this.#hold(request));
    this.#save();
    this.#changed();
    return { id: request.id, routed, expiresAt: request.expiresAt };
  }

  wait(id: string, timeoutMs: number): Promise<WaitResult> {
    const settled = this.#settled.get(id);
    if (settled !== undefined) return Promise.resolve(settled);
    const open = this.#open.get(id);
    if (open === undefined) return Promise.resolve({ status: 'gone', by: 'timeout' });
    if (this.#closed) return Promise.resolve({ status: 'pending' });
    if (this.#expire(open)) return Promise.resolve({ status: 'gone', by: 'timeout' });
    const ms = Math.min(Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : MAX_WAIT_MS), MAX_WAIT_MS);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          open.waiters.delete(waiter);
          resolve({ status: 'pending' });
          this.#armOrphan(open);
        }, ms),
      };
      waiter.timer.unref();
      open.waiters.add(waiter);
      if (open.orphan !== null) clearTimeout(open.orphan);
      open.orphan = null;
    });
  }

  answer(id: string, answer: DecisionAnswer): 'ok' | 'gone' | 'mismatch' {
    const open = this.#closed ? undefined : this.#open.get(id);
    if (open === undefined) return 'gone';
    if (open.request.kind !== answer.kind) return 'mismatch';
    this.#settle(id, { status: 'answered', answer }, 'inbox');
    return 'ok';
  }

  /** The server listens: from now a loaded decision's hook has BOOT_GRACE_MS to come back. */
  started(): void {
    for (const open of this.#loaded.splice(0)) if (this.#open.has(open.request.id)) this.#armOrphan(open, BOOT_GRACE_MS);
  }

  /** Shutdown: waiters get `pending` and nothing settles or saves again, so the cards stay on disk for the next start. */
  close(): void {
    this.#closed = true;
    for (const open of this.#open.values()) {
      clearTimeout(open.expiry);
      if (open.orphan !== null) clearTimeout(open.orphan);
      for (const waiter of open.waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve({ status: 'pending' });
      }
      open.waiters.clear();
    }
  }

  release(id: string): 'ok' | 'gone' {
    if (this.#closed || !this.#open.has(id)) return 'gone';
    this.#settle(id, { status: 'gone', by: 'released' }, 'released');
    return 'ok';
  }

  /** A tool event ends one decision, Stop and SubagentStop end the agent's, SessionEnd the session's. */
  observe(event: string, payload: Record<string, unknown>): void {
    const name = event.startsWith('hook.') ? event.slice(5) : event;
    const sessionId = textOrNull(payload.session_id);
    if (sessionId === null) return;
    const mine = [...this.#open.values()].map((open) => open.request).filter((request) => request.sessionId === sessionId);
    const agentId = textOrNull(payload.agent_id);
    if (name === 'SessionEnd' || TERMINAL_AGENT_EVENTS.has(name)) {
      for (const request of mine) {
        if (name === 'SessionEnd' || request.agentId === agentId) this.#settle(request.id, { status: 'gone', by: 'terminal' }, 'terminal');
      }
      return;
    }
    if (name === 'UserPromptSubmit') {
      for (const request of mine) if (request.agentId === null) this.#settle(request.id, { status: 'gone', by: 'terminal' }, 'terminal');
      return;
    }
    if (!TERMINAL_TOOL_EVENTS.has(name)) return;
    const toolUseId = textOrNull(payload.tool_use_id);
    const toolName = textOrNull(payload.tool_name);
    const hit = mine.find((request) =>
      request.toolUseId !== null
        ? request.toolUseId === toolUseId
        : request.agentId === agentId && request.toolName === toolName && sameInput(request, payload.tool_input ?? null));
    if (hit !== undefined) this.#settle(hit.id, { status: 'gone', by: 'terminal' }, 'terminal');
  }

  pending(): DecisionRequest[] {
    return [...this.#open.values()].map((open) => open.request);
  }

  routed(sessionId: string): boolean {
    return this.#routes.get(sessionId) ?? true;
  }

  setRouted(sessionId: string, on: boolean): void {
    this.#routes.set(sessionId, on);
    if (!on) for (const request of this.pending()) if (request.sessionId === sessionId) this.release(request.id);
    writeJsonAtomic(this.#deps.routesFile, Object.fromEntries(this.#routes));
  }

  #hold(request: DecisionRequest): Open {
    const expiry = setTimeout(() => this.#settle(request.id, { status: 'gone', by: 'timeout' }, null), Math.max(0, request.expiresAt - this.#now()));
    expiry.unref();
    const open: Open = { request, waiters: new Set(), expiry, orphan: null };
    this.#open.set(request.id, open);
    return open;
  }

  /** A timer can run late after the Mac slept, so the clock is asked too. */
  #expire(open: Open): boolean {
    if (this.#now() < open.request.expiresAt) return false;
    this.#settle(open.request.id, { status: 'gone', by: 'timeout' }, null);
    return true;
  }

  #armOrphan(open: Open, afterMs = ORPHAN_AFTER_MS): void {
    if (open.orphan !== null) clearTimeout(open.orphan);
    if (open.waiters.size > 0) return;
    const armedAt = this.#now();
    open.orphan = setTimeout(() => {
      open.orphan = null;
      if (this.#expire(open)) return;
      // Far more time passed than was asked for: the machine slept, and the hook gets one more round to come back.
      if (this.#now() - armedAt > afterMs * 3) this.#armOrphan(open, afterMs);
      else this.#settle(open.request.id, { status: 'gone', by: 'terminal' }, 'terminal');
    }, afterMs);
    open.orphan.unref();
  }

  #load(): void {
    const { heldFile } = this.#deps;
    if (heldFile === undefined) return;
    let saved: unknown;
    try {
      saved = JSON.parse(readFileSync(heldFile, 'utf8'));
    } catch {
      return;
    }
    const list = isRecord(saved) && Array.isArray(saved.decisions) ? saved.decisions : [];
    for (const request of list.filter(isRequest)) {
      const open = this.#hold(request);
      if (!this.#expire(open)) this.#loaded.push(open);
    }
    this.#save();
  }

  #save(): void {
    const { heldFile } = this.#deps;
    if (heldFile === undefined) return;
    try {
      writeJsonAtomic(heldFile, { v: 1, decisions: this.pending() });
    } catch (error) {
      console.error(`taskmaster: saving held decisions failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #settleInterrupted(sessionId: string): void {
    const mine = this.pending().filter((request) => request.sessionId === sessionId && request.agentId === null);
    if (mine.length === 0) return;
    const interruptedAt = this.#deps.sessions.inboxView(sessionId)?.interruptedAt ?? 0;
    for (const request of mine) if (interruptedAt > request.askedAt) this.#settle(request.id, { status: 'gone', by: 'terminal' }, 'terminal');
  }

  #settle(id: string, result: WaitResult, by: AnsweredBy | null): void {
    const open = this.#closed ? undefined : this.#open.get(id);
    if (open === undefined) return;
    this.#open.delete(id);
    clearTimeout(open.expiry);
    if (open.orphan !== null) clearTimeout(open.orphan);
    this.#settled.set(id, result);
    if (this.#settled.size > SETTLED_KEPT) this.#settled.delete(this.#settled.keys().next().value as string);
    const { request } = open;
    const how: AnsweredBy = by ?? (result.status === 'gone' ? result.by : 'inbox');
    this.#log('decision.answered', request, {
      id, answer: result.status === 'answered' ? result.answer : null, by: how, waitedMs: this.#now() - request.askedAt,
    });
    for (const waiter of open.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(result);
    }
    this.#save();
    this.#changed();
  }

  #changed(): void {
    this.emit('changed', this.pending());
  }

  #log(event: string, request: DecisionRequest, payload: Record<string, unknown>): void {
    try {
      this.#deps.ledger.append({
        event, sessionId: request.sessionId, repo: request.repo, agentId: request.agentId, agentType: request.agentType,
        cliVersion: null, payload: truncateLarge(payload),
      });
    } catch (error) {
      console.error(`taskmaster: writing ${event} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
