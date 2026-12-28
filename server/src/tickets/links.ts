import { TICKET_EVENT_KINDS } from '@taskmaster/shared';
import type { Dispatch, SessionSummary, TicketEvent, TicketLinks } from '@taskmaster/shared';
import type { Ledger } from '../store/ledger';
import { isRecord } from '../util/values';

const IN_BRANCH = /(?<![A-Za-z0-9])AS-(\d+)(?!\d)/i;

export interface LinkDeps {
  dispatches: { list(): Dispatch[]; bySession(sessionId: string, agentsId?: string | null): Dispatch | undefined };
  sessions: { list(opts?: { all?: boolean }): SessionSummary[] };
  ledger: Pick<Ledger, 'scan'>;
  branchAt: (cwd: string) => string | null;
}

/** The first AS-<number> in a branch name; AS-6570 is that ticket, never AS-657. */
export function ticketOfBranch(branch: string | null): string | null {
  const m = branch === null ? null : IN_BRANCH.exec(branch);
  return m === null ? null : `AS-${m[1]!}`;
}

export function ticketOfSession(s: Pick<SessionSummary, 'sessionId' | 'agentsId' | 'cwd'>, deps: Pick<LinkDeps, 'dispatches' | 'branchAt'>): string | null {
  return deps.dispatches.bySession(s.sessionId, s.agentsId)?.ticket ?? ticketOfBranch(deps.branchAt(s.cwd));
}

export function ticketEvents(key: string, ledger: LinkDeps['ledger'], since?: number): TicketEvent[] {
  const out: TicketEvent[] = [];
  for (const kind of TICKET_EVENT_KINDS) {
    for (const row of ledger.scan(since === undefined ? { event: `ticket.${kind}` } : { event: `ticket.${kind}`, since })) {
      const p = row.payload;
      if (!isRecord(p) || p.key !== key) continue;
      const ev: TicketEvent = { at: row.at, kind, value: typeof p.value === 'string' ? p.value : '', sessionId: typeof p.sessionId === 'string' ? p.sessionId : row.sessionId, cwd: typeof p.cwd === 'string' ? p.cwd : '' };
      if (kind === 'gate') {
        if (typeof p.file === 'string') ev.file = p.file;
        if (typeof p.text === 'string') ev.text = p.text;
      }
      out.push(ev);
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

export function ticketLinks(key: string, deps: LinkDeps): TicketLinks {
  const mine = deps.dispatches.list().filter((d) => d.ticket === key);
  const newest = mine[0];
  const linked = deps.sessions.list({ all: true }).filter((s) => ticketOfSession(s, deps) === key);
  const sessionBranch = linked.map((s) => deps.branchAt(s.cwd)).find((b) => b !== null && ticketOfBranch(b) === key);
  return {
    dispatches: mine.map((d) => d.id),
    sessions: linked.map((s) => s.sessionId),
    branch: mine.find((d) => d.worktree !== null && d.branch !== null && ticketOfBranch(d.branch) === key)?.branch ?? sessionBranch ?? null,
    events: ticketEvents(key, deps.ledger),
    lastRepos: newest === undefined ? [] : [newest.repo, ...newest.extraRepos.map((e) => e.repo)],
  };
}
