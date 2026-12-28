import type { FastifyInstance } from 'fastify';
import type { Ledger } from '../store/ledger';
import { ACTIVITY_KINDS, toActivity } from '../store/ledger';
import { queryInteger, queryNumber, queryText, queryTexts } from './query';

// What the ledger holds, for the activity feed and for whoever wants the raw rows:
//   GET /api/activity?limit=200&repo=&kind=                    the feed: the ledger rows that project to an activity line, newest event first
//   GET /api/ledger?since=&until=&session=&event=&repo=&id=&limit=   the rows themselves, in the ledger's own order (the last row written
//                                                              first; 500 without a limit)
// Times are milliseconds since the epoch. A parameter that is empty or does not read is not applied. A limit is a whole number of at least
// 1, and one above 1000 counts as 1000. A limit that is 0, is not a whole number, or is too large for a JavaScript number to hold exactly
// (above 2^53 - 1) is not a limit at all: the route applies its own default (200 for the feed, 500 for the raw rows). `kind` may be given
// more than once. The ledger is asked for what is wanted and no more (the repo, the kinds, the limit), and stops reading when it has it, so
// that a request costs the rows it returns and not the size of the ledger; a request for one `id` should say when the row was written
// (`since` and `until`, a day on each side of it), so that only the files of those days are opened. A row's time is the time of its event,
// and rows are written in the order they are found, so the ledger's order is not always the order of the times: the feed puts the rows
// it has read in the order of their times, and the raw rows are given as they are stored.

const DEFAULT_ACTIVITY_LIMIT = 200;
// The most rows either route gives, whatever limit is asked for (ruling R31): a limit of 1,000,000,000 would have the ledger read every
// day file for a billion rows.
const MAX_LIMIT = 1000;

/** The limit asked for: a positive whole number, at most MAX_LIMIT; undefined when none was asked for (0, and what is not a number, are none). */
function limitOf(value: unknown): number | undefined {
  const asked = queryInteger(value);
  return asked === undefined || asked < 1 ? undefined : Math.min(asked, MAX_LIMIT);
}

export interface LedgerRouteDeps {
  ledger: Ledger;
}

interface ActivityQuery {
  limit?: unknown;
  repo?: unknown;
  kind?: unknown;
}

interface LedgerQuery {
  since?: unknown;
  until?: unknown;
  session?: unknown;
  event?: unknown;
  repo?: unknown;
  id?: unknown;
  limit?: unknown;
}

export function registerLedgerRoutes(app: FastifyInstance, deps: LedgerRouteDeps): void {
  const { ledger } = deps;

  app.get('/api/activity', (request) => {
    const query = request.query as ActivityQuery;
    const limit = limitOf(query.limit) ?? DEFAULT_ACTIVITY_LIMIT;
    const repo = queryText(query.repo);
    const kinds = queryTexts(query.kind);
    // Rows that have a line on the feed, of the repo and the kinds asked for, as many as the limit and no more: the ledger stops reading there.
    const rows = ledger.query({ limit, kind: kinds.length === 0 ? ACTIVITY_KINDS : kinds, ...(repo === undefined ? {} : { repo }) });
    // Newest event first. The sort is stable, so events of the same time keep the order the ledger gave them.
    return rows.flatMap((row) => toActivity(row) ?? []).toSorted((a, b) => b.at - a.at);
  });

  app.get('/api/ledger', (request) => {
    const query = request.query as LedgerQuery;
    return ledger.query({
      since: queryNumber(query.since),
      until: queryNumber(query.until),
      sessionId: queryText(query.session),
      event: queryText(query.event),
      repo: queryText(query.repo),
      id: queryText(query.id),
      limit: limitOf(query.limit),
    });
  });
}
