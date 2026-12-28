import { repoLabel } from '@taskmaster/shared';
import type { DecisionRequest, InboxItem, NotificationKind, SessionSummary } from '@taskmaster/shared';
import type { Bus } from '../bus';
import { kbHintFor } from '../kb/hint';
import type { Learner } from '../learn/learner';
import type { Notifier } from '../notify';
import type { DecisionStore } from '../store/decisions';
import type { GlossaryStore } from '../store/glossary';
import type { Inbox } from '../store/inbox';
import type { KbStore } from '../store/kb';
import type { Ledger } from '../store/ledger';
import type { SessionStore } from '../store/sessions';
import { detectUsageLimit } from './usage-limit';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WAITING_QUIET = 5 * MINUTE;
const USAGE_QUIET = 30 * MINUTE;
const USAGE_BATCH = 60_000;   // sessions that hit the limit within a minute of the first are counted in one notification
const FRESH_ERROR = 5 * MINUTE;   // an error older than this is history that a fork or a resume copied
const DECISION_GRACE = 2000;   // the decision POST trails the session turning waiting by a moment
const PROCESS_GONE = 'process gone';

export interface TriggerDeps {
  store: SessionStore;
  glossary: GlossaryStore;
  kb: KbStore;
  notifier: Notifier;
  ledger: Ledger;
  decisions: DecisionStore;
  /** While Away is on, a new decision raises no banner at the desk. */
  away?: { get(): { on: boolean } };
  inbox: Inbox;
  bus: Bus;
  finishedMinMinutes: number;
  boardUrl: string;
  staleAfterDays: number;
  staleSkipsWeekends: boolean;
  learner?: Learner;
  now?: () => number;
}

interface Seen { state: SessionSummary['state']; endReason: string | null; staleAged: boolean; errorAt: number; errorText: string | null; }

const seenOf = (session: SessionSummary): Seen => ({
  state: session.state,
  endReason: session.endReason,
  staleAged: session.staleAged,
  errorAt: session.lastApiError?.at ?? 0,
  errorText: session.lastApiError?.text ?? null,
});

const where = (session: SessionSummary): string => (session.repo === '' ? session.name : `${session.name} (${session.repo})`);

/** Turns what the stores report into notifications, each kind with its own dedupe. Attach after the stores are loaded; the sessions, proposals and notes there now are not news. */
export function attachTriggers(deps: TriggerDeps): () => void {
  const { store, glossary, kb, notifier, ledger, decisions, inbox, bus, staleAfterDays, staleSkipsWeekends } = deps;
  const now = deps.now ?? Date.now;
  const attachedAt = now();
  const known = new Map<string, Seen>(store.list({ all: true }).map((session) => [session.sessionId, seenOf(session)]));
  const proposalsSeen = new Set(glossary.proposals().map((proposal) => proposal.file));
  const notesSeen = new Set(kb.index().notes.map((entry) => entry.id));

  // A key is held only for a notification that was sent: a kind that is off holds nothing.
  const fire = (key: string, quietMs: number, kind: NotificationKind, title: string, text: string, sessionId: string | null): boolean => {
    if (notifier.isSuppressed(key) || !notifier.send({ kind, title, text, sessionId })) return false;
    notifier.suppress(key, now() + quietMs);
    return true;
  };

  const usage = { sessions: new Set<string>(), resetAt: null as number | null, timer: null as ReturnType<typeof setTimeout> | null };
  const sendUsage = (): void => {
    usage.timer = null;
    const count = usage.sessions.size;
    if (count === 0) return;
    const resets = usage.resetAt === null ? '' : `; resets ${new Date(usage.resetAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
    const text = `${String(count)} session${count === 1 ? '' : 's'} hit the usage limit${resets}`;
    const until = usage.resetAt !== null && usage.resetAt > now() ? usage.resetAt : now() + USAGE_QUIET;
    if (notifier.send({ kind: 'usageLimit', title: 'Usage limit', text, sessionId: null })) notifier.suppress('usage-limit', until);
    usage.sessions.clear();
    usage.resetAt = null;
  };
  const noteUsageLimit = (session: SessionSummary, resetAt: number | null): void => {
    if (notifier.isSuppressed('usage-limit')) return;
    usage.sessions.add(session.sessionId);
    if (resetAt !== null && (usage.resetAt === null || resetAt < usage.resetAt)) usage.resetAt = resetAt;
    usage.timer ??= setTimeout(sendUsage, USAGE_BATCH);
    usage.timer.unref();
  };

  const holds = new Map<string, ReturnType<typeof setTimeout>>();
  const clearHold = (id: string): void => {
    const timer = holds.get(id);
    if (timer !== undefined) clearTimeout(timer);
    holds.delete(id);
  };

  const isFresh = (at: number): boolean => at >= attachedAt && at >= now() - FRESH_ERROR;

  const onSession = (session: SessionSummary): void => {
    const was = known.get(session.sessionId);
    const is = seenOf(session);
    known.set(session.sessionId, is);
    if (was === undefined) return;
    const id = session.sessionId;

    const decisionPending = (): boolean => decisions.routed(id) && decisions.pending().some((request) => request.sessionId === id);
    if (is.state !== 'waiting') clearHold(id);
    if (is.state === 'waiting' && was.state !== 'waiting' && !decisionPending()) {
      const cause = session.askLine ?? session.activity;
      const send = (): void => void fire(`waiting:${id}:${cause}`, WAITING_QUIET, 'waiting', 'Waiting for you', `${where(session)} waits: ${cause}`, id);
      if (decisions.routed(id) && session.waitingFor !== null && session.waitingFor !== 'reply') {
        clearHold(id);
        const timer = setTimeout(() => {
          holds.delete(id);
          if (!decisionPending()) send();
        }, DECISION_GRACE);
        timer.unref();
        holds.set(id, timer);
      } else send();
    }
    const gone = is.endReason === PROCESS_GONE && was.endReason !== PROCESS_GONE
      && fire(`gone:${id}`, DAY, 'processGone', 'Session gone', `${where(session)}: the process is gone`, id);
    if (!gone && session.kind === 'background' && is.state === 'done' && was.state !== 'done' && is.endReason !== 'clear') {
      fire(`done:${id}`, DAY, 'backgroundDone', 'Background session done', `${session.name} finished: ${session.endReason ?? 'done'}`, id);
    }
    if (is.staleAged && !was.staleAged) {
      fire(`stale:${id}`, DAY, 'stale', 'Session idle', `${where(session)} has been idle for ${String(staleAfterDays)} ${staleSkipsWeekends ? 'weekdays' : 'days'}`, id);
    }
    if (session.lastApiError !== null && isFresh(session.lastApiError.at) && (is.errorAt !== was.errorAt || is.errorText !== was.errorText)) {
      const found = detectUsageLimit(session.lastApiError.text, session.lastApiError.at > 0 ? session.lastApiError.at : now());
      if (found !== null) noteUsageLimit(session, found.resetAt);
    }
  };

  const overCapText = (repo: string): string => `The glossary block for ${repoLabel(repo)} was cut to fit the cap`;
  const checkOverCap = (): void => {
    for (const render of glossary.renderAll((repo) => kbHintFor(kb, repo))) {
      if (!render.overCap) continue;
      fire(`overcap:${render.repo}`, DAY, 'injectionOverCap', 'Glossary over the cap', overCapText(render.repo), null);
    }
  };

  // The held keys live in memory; a restart would send every repo again.
  const sentBefore = ledger.query({ event: 'notify.sent', since: attachedAt - DAY }).filter((row) => row.payload.kind === 'injectionOverCap');
  const repos = sentBefore.length === 0 ? [] : glossary.renderAll(() => null);
  for (const row of sentBefore) {
    for (const render of repos) {
      if (row.payload.text === overCapText(render.repo)) notifier.suppress(`overcap:${render.repo}`, row.at + DAY);
    }
  }

  const onGlossary = (): void => {
    for (const proposal of glossary.proposals()) {
      if (proposalsSeen.has(proposal.file)) continue;
      proposalsSeen.add(proposal.file);
      if (proposal.proposedBy.agentType === 'learner') continue;   // one notification for the run, below
      const by = proposal.proposedBy.agentType ?? 'an agent';
      const repo = proposal.proposedBy.repo ?? 'the workspace';
      notifier.send({ kind: 'proposal', title: 'Glossary proposal', text: `${proposal.term} proposed by ${by} in ${repo}`, sessionId: proposal.proposedBy.sessionId, url: `${deps.boardUrl}/inbox?item=prop:${proposal.file}` });
    }
    checkOverCap();
  };

  const onLearned = ({ proposed }: { proposed: number }): void => {
    if (proposed === 0) return;
    const text = proposed === 1 ? 'The learner proposed 1 rule' : `The learner proposed ${String(proposed)} rules`;
    notifier.send({ kind: 'proposal', title: 'Learned proposals', text, sessionId: null, url: `${deps.boardUrl}/inbox` });
  };

  const onKb = ({ notes }: { notes: { id: string; title: string; createdBy: { sessionId: string | null } }[] }): void => {
    checkOverCap();
    for (const note of notes) {
      if (notesSeen.has(note.id)) continue;
      notesSeen.add(note.id);
      notifier.send({ kind: 'kbWritten', title: 'Knowledge base', text: `Note written: ${note.title}`, sessionId: note.createdBy.sessionId });
    }
  };

  const decisionsSeen = new Set(decisions.pending().map((request) => request.id));
  const onDecisions = (pending: DecisionRequest[]): void => {
    const live = new Set(pending.map((request) => request.id));
    for (const id of [...decisionsSeen]) if (!live.has(id)) decisionsSeen.delete(id);
    for (const request of pending) {
      if (decisionsSeen.has(request.id)) continue;
      decisionsSeen.add(request.id);
      if (deps.away?.get().on === true) continue;
      const label = request.repo === null ? (request.sessionName ?? request.sessionId) : `${request.sessionName ?? request.sessionId} (${request.repo})`;
      notifier.send({
        kind: 'decision', title: 'Decision needed', text: `${label} asks: ${request.toolName}`, sessionId: request.sessionId,
        url: `${deps.boardUrl}/inbox?item=${request.id}`,
      });
    }
  };

  // A turn is keyed by its end: the same finished card is not news again after a restart or a refresh.
  const finKey = (item: InboxItem): string | null => (item.id.startsWith('fin:') && item.turn?.endedAt != null ? `${item.id}:${String(item.turn.endedAt)}` : null);
  const finishedSeen = new Set(inbox.list().map(finKey).filter((key) => key !== null));
  const onInbox = (items: InboxItem[]): void => {
    const listed = new Set(items.map((item) => item.id));
    for (const key of [...finishedSeen]) if (!listed.has(key.slice(0, key.lastIndexOf(':')))) finishedSeen.delete(key);
    for (const item of items) {
      const key = finKey(item);
      if (key === null || finishedSeen.has(key) || item.turn === null || item.turn.endedAt === null) continue;
      finishedSeen.add(key);
      const minutes = (item.turn.endedAt - item.turn.startedAt) / MINUTE;
      if (minutes < deps.finishedMinMinutes) continue;
      const label = item.repo === null || item.repo === '' ? (item.name ?? '') : `${item.name ?? ''} (${item.repo})`;
      notifier.send({ kind: 'finished', title: 'Turn finished', text: `${label} finished a ${String(Math.round(minutes))}-minute turn`, sessionId: item.sessionId });
    }
  };

  checkOverCap();
  decisions.on('changed', onDecisions);
  bus.on('inbox', onInbox);
  store.on('session', onSession);
  const onRemoved = (sessionId: string): void => void known.delete(sessionId);
  store.on('removed', onRemoved);
  glossary.on('changed', onGlossary);
  kb.on('changed', onKb);
  deps.learner?.on('ran', onLearned);
  return () => {
    store.off('session', onSession);
    store.off('removed', onRemoved);
    decisions.off('changed', onDecisions);
    bus.off('inbox', onInbox);
    glossary.off('changed', onGlossary);
    kb.off('changed', onKb);
    deps.learner?.off('ran', onLearned);
    for (const id of [...holds.keys()]) clearHold(id);
    if (usage.timer !== null) clearTimeout(usage.timer);
    usage.timer = null;
    usage.sessions.clear();
  };
}
