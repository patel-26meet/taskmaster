import type { TicketDetail, TicketList, TicketRow } from '@taskmaster/shared';
import type { Exec } from '../dispatch/exec';
import { listTickets, viewTicket } from './jira';

type Scope = TicketList['scope'];

/** The last good list per scope; a failed refresh keeps the rows and the time and records the error line. */
export class TicketStore {
  readonly #exec: Exec;
  readonly #now: () => number;
  readonly #lists: Record<Scope, TicketList> = {
    mine: { rows: [], fetchedAt: null, error: null, scope: 'mine' },
    all: { rows: [], fetchedAt: null, error: null, scope: 'all' },
  };
  readonly #inflight = new Map<Scope, Promise<TicketList>>();

  constructor(exec: Exec, opts: { now?: () => number } = {}) {
    this.#exec = exec;
    this.#now = opts.now ?? Date.now;
  }

  list(scope: Scope): TicketList {
    return this.#lists[scope];
  }

  /** The row of a key from either cached list, when a list has it. */
  cached(key: string): TicketRow | undefined {
    return [...this.#lists.mine.rows, ...this.#lists.all.rows].find((row) => row.key === key);
  }

  refresh(scope: Scope): Promise<TicketList> {
    const running = this.#inflight.get(scope);
    if (running !== undefined) return running;
    const started = (async () => {
      try {
        const rows = await listTickets(this.#exec, scope);
        this.#lists[scope] = { rows, fetchedAt: this.#now(), error: null, scope };
      } catch (error) {
        this.#lists[scope] = { ...this.#lists[scope], error: error instanceof Error ? error.message : String(error) };
      } finally {
        this.#inflight.delete(scope);
      }
      return this.#lists[scope];
    })();
    this.#inflight.set(scope, started);
    return started;
  }

  detail(key: string): Promise<TicketDetail> {
    return viewTicket(this.#exec, key);
  }
}
