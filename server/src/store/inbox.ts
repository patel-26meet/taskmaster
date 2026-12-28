import type { AutopilotRun, DecisionRequest, GlossaryProposal, InboxItem, SessionSummary, TurnFacts } from '@taskmaster/shared';
import type { Bus } from '../bus';
import { branchAt, outcomeOf } from '../sources/turn';
import { readJsonMap, writeJsonAtomic } from '../util/json-file';
import { askLineOf } from './ask';
import type { DecisionStore } from './decisions';
import type { GlossaryStore } from './glossary';
import type { Ledger } from './ledger';
import type { SessionStore } from './sessions';

// Everything that waits for Meet in one list: pending decisions, glossary proposals, sessions that finished a turn or ask for a reply. It is
// recomputed whenever a store changes and announced on the bus only when the list itself changed, so a session ticking does not flood the page.

export interface InboxDeps {
  sessions: SessionStore;
  decisions: DecisionStore;
  glossary: GlossaryStore;
  seenFile: string;
  bus: Bus;
  ledger: Ledger;
  now?: () => number;
  dispatchOf?: (sessionId: string) => string | null;
  sessionOfDispatch?: (dispatchId: string) => string | null;
  /** Late-bound: the Autopilot is made after the Inbox, so `cards` may answer nothing at first. */
  autopilot?: { cards(): AutopilotRun[]; on(event: 'changed', fn: () => void): unknown };
}

const BLANK = { agentId: null, agentType: null, decision: null, turn: null, outcome: null, ask: null, proposal: null, dispatchId: null, askText: null } as const;

const BRANCH_TTL_MS = 5000;
const STOP_LOOKBACK_MS = 7 * 86_400_000;

export class Inbox {
  readonly #deps: InboxDeps;
  readonly #now: () => number;
  readonly #seen: Map<string, number>;
  readonly #bootStops: Map<string, number>;
  readonly #branches = new Map<string, { at: number; branch: string | null }>();
  #signature: string;

  constructor(deps: InboxDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#seen = readJsonMap(deps.seenFile, (at): at is number => typeof at === 'number' && Number.isFinite(at));
    this.#bootStops = readStops(deps.ledger, this.#now() - STOP_LOOKBACK_MS);
    this.#signature = signatureOf(this.list());
    const recompute = (): void => this.#announce(this.list());
    deps.sessions.on('session', recompute);
    deps.sessions.on('removed', recompute);
    deps.decisions.on('changed', recompute);
    deps.glossary.on('changed', recompute);
    deps.autopilot?.on('changed', recompute);
  }

  /** The items, newest first. */
  list(): InboxItem[] {
    const { sessions, decisions, glossary } = this.#deps;
    const items: InboxItem[] = [];
    for (const request of decisions.pending()) items.push(this.#decisionItem(request));
    for (const proposal of glossary.proposals()) items.push(proposalItem(proposal));
    for (const summary of sessions.list({ all: true })) {
      const item = this.#sessionItem(summary);
      if (item !== null) items.push(item);
    }
    const dispatchOf = this.#deps.dispatchOf ?? (() => null);
    const mapped = items.map((item) => (item.sessionId === null ? item : { ...item, dispatchId: dispatchOf(item.sessionId) }));
    for (const run of this.#deps.autopilot?.cards() ?? []) if (run.card !== null) mapped.push(this.#gateItem(run, run.card));
    return mapped.toSorted((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
  }

  /** Marks a finished or asks card seen; false for any other id or one that is not listed. */
  markSeen(id: string): boolean {
    const items = this.list();
    const item = id.startsWith('fin:') || id.startsWith('ask:') ? items.find((candidate) => candidate.id === id) : undefined;
    if (item === undefined) return false;
    this.#seen.set(id, Math.max(this.#now(), item.at));
    this.#writeSeen();
    try {
      this.#deps.ledger.append({
        event: 'inbox.seen', sessionId: item.sessionId, repo: item.repo, agentId: null, agentType: null, cliVersion: null, payload: { id },
      });
    } catch (error) {
      console.error(`taskmaster: writing inbox.seen failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#announce(items.filter((candidate) => candidate.id !== id));
    return true;
  }

  #writeSeen(): void {
    const { seenFile } = this.#deps;
    for (const id of [...this.#seen.keys()]) if (!this.#stillHides(id)) this.#seen.delete(id);
    try {
      writeJsonAtomic(seenFile, Object.fromEntries(this.#seen));
    } catch (error) {
      console.error(`taskmaster: writing ${seenFile} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Whether a seen entry still hides its card: its session is known and the card it was seen on is the newest one. */
  #stillHides(id: string): boolean {
    const summary = this.#deps.sessions.get(id.slice(id.indexOf(':') + 1));
    const item = summary === undefined ? null : this.#sessionItem(summary, true);
    return item !== null && item.id === id && (this.#seen.get(id) ?? 0) >= item.at;
  }

  #announce(items: InboxItem[]): void {
    const signature = signatureOf(items);
    if (signature === this.#signature) return;
    this.#signature = signature;
    this.#deps.bus.emit('inbox', items);
  }

  #branchOf(cwd: string): string | null {
    const now = this.#now();
    const cached = this.#branches.get(cwd);
    if (cached !== undefined && now - cached.at < BRANCH_TTL_MS) return cached.branch;
    const branch = branchAt(cwd);
    this.#branches.set(cwd, { at: now, branch });
    return branch;
  }

  #gateItem(run: AutopilotRun, card: NonNullable<AutopilotRun['card']>): InboxItem {
    return {
      ...BLANK, id: `gate:${run.key}`, kind: 'gate', at: card.at, sessionId: this.#deps.sessionOfDispatch?.(card.dispatchId) ?? null, dispatchId: card.dispatchId,
      repo: run.repos[0] ?? null, name: `${run.key} ${run.summary}`, model: null, branch: run.branch, autopilot: run,
    };
  }

  #decisionItem(request: DecisionRequest): InboxItem {
    const summary = this.#deps.sessions.get(request.sessionId);
    return {
      ...BLANK, id: request.id, kind: request.kind, at: request.askedAt, sessionId: request.sessionId, agentId: request.agentId, agentType: request.agentType,
      repo: request.repo ?? summary?.repo ?? null, name: request.sessionName ?? summary?.name ?? null, model: summary?.model ?? null,
      branch: summary === undefined ? null : this.#branchOf(summary.cwd), decision: request,
    };
  }

  /** When the turn ended, and whether a Stop ended it (else the session ending did); the last Stop is the newer of the live one and the ledger's. */
  #endOf(turn: TurnFacts, summary: SessionSummary, stoppedAt: number | null): { at: number; byStop: boolean } | null {
    const stop = Math.max(stoppedAt ?? 0, this.#bootStops.get(summary.sessionId) ?? 0);
    if (stop > 0 && stop >= turn.startedAt) return { at: stop, byStop: true };
    return summary.state === 'done' && summary.endedAt !== null ? { at: summary.endedAt, byStop: false } : null;
  }

  /** One card per session: `ask:` when it waits for a reply or its ended turn closes asking, else `fin:` for an ended turn with work in it. */
  #sessionItem(summary: SessionSummary, ignoreSeen = false): InboxItem | null {
    const view = this.#deps.sessions.inboxView(summary.sessionId);
    const turn = view?.turn ?? null;
    const ended = view === undefined || turn === null || summary.state === 'working' ? null : this.#endOf(turn, summary, view.stoppedAt);
    const asked = summary.waitingFor === 'reply' ? summary.askLine : ended !== null && turn?.lastMessage != null ? askLineOf(turn.lastMessage) : null;
    if (asked !== null && (summary.waitingFor === 'reply' || ended !== null)) {
      // A done interactive session lost its terminal, so nothing can answer; a done background one is still answered by a resume.
      if (summary.state === 'done' && summary.kind === 'interactive') return null;
      const at = view?.closingAt || ended?.at || summary.updatedAt;
      if (!ignoreSeen && (this.#seen.get(`ask:${summary.sessionId}`) ?? 0) >= at) return null;
      return {
        ...BLANK, id: `ask:${summary.sessionId}`, kind: 'asks', at, sessionId: summary.sessionId,
        repo: summary.repo, name: summary.name, model: summary.model, branch: this.#branchOf(summary.cwd), ask: asked, askText: turn?.lastText ?? asked,
      };
    }
    if (turn === null || ended === null || turn.toolCalls < 1) return null;
    const id = `fin:${summary.sessionId}`;
    if (!ignoreSeen && (this.#seen.get(id) ?? 0) >= ended.at) return null;
    const done = { ...turn, endedAt: ended.at, lastText: null };
    return {
      ...BLANK, id, kind: 'finished', at: ended.at, sessionId: summary.sessionId, repo: summary.repo, name: summary.name, model: summary.model,
      branch: this.#branchOf(summary.cwd), turn: done, outcome: outcomeOf(done, ended.byStop ? null : summary.endReason, summary.lastApiError),
    };
  }
}

function proposalItem(proposal: GlossaryProposal): InboxItem {
  const { proposedBy } = proposal;
  return {
    ...BLANK, id: `prop:${proposal.file}`, kind: 'proposal', at: proposal.proposedAt, sessionId: proposedBy.sessionId, agentType: proposedBy.agentType,
    repo: proposedBy.repo, name: null, model: proposedBy.model, branch: null, proposal,
  };
}

function signatureOf(items: InboxItem[]): string {
  return items.map((item) => `${item.id}@${String(item.at)}@${item.outcome ?? ''}@${item.ask ?? ''}@${item.autopilot?.card?.kind ?? ''}`).join('|');
}

/** The newest Stop of each session's main agent in the ledger since `since`: what the live hook state has not got after a restart. */
function readStops(ledger: Ledger, since: number): Map<string, number> {
  const stops = new Map<string, number>();
  try {
    for (const row of ledger.scan({ event: 'hook.Stop', since })) {
      if (row.sessionId !== null && row.agentId === null) stops.set(row.sessionId, Math.max(stops.get(row.sessionId) ?? 0, row.at));
    }
  } catch {
    // no readable ledger: no stops
  }
  return stops;
}
