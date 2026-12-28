import { EventEmitter } from 'node:events';
import type { ActivityEvent, Dispatch, InboxItem, NotificationKind } from '@taskmaster/shared';

/** A notification the server sent (or would have: Task 11 emits it), for the board's toast. */
export interface NotifyEvent { kind: NotificationKind; text: string; at: number; url: string | null; }

interface BusEvents {
  activity: [ActivityEvent];
  notify: [NotifyEvent];
  inbox: [InboxItem[]];
  dispatch: [Dispatch[]];
}

/**
 * The in-process bus between the places that learn something and the places that show it. The hook route emits `activity`
 * for every ledger row that projects to an activity line; the SSE endpoint subscribes and forwards them to the browser.
 */
export class Bus extends EventEmitter<BusEvents> {
  notifyStreams = 0;
}
