import { spawn } from 'node:child_process';
import type { NotificationKind } from '@taskmaster/shared';
import type { Bus } from './bus';
import { DEFAULT_BOARD_URL } from './config';
import type { Ledger } from './store/ledger';

export interface Notification { kind: NotificationKind; title: string; text: string; sessionId: string | null; at: number; url: string | null; }

export interface NotifierDeps {
  enabled: Record<NotificationKind, boolean>;
  ledger: Ledger;
  bus: Bus;
  boardUrl?: string;
  now?: () => number;
  /** Shows the notification; the default hands the script to `osascript` and does not wait for it. */
  run?: (script: string) => Promise<void>;
}

const BROWSER_SHOWN: ReadonlySet<NotificationKind> = new Set(['decision', 'finished', 'proposal']);

function osascriptString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s*[\r\n]+\s*/g, ' ')}"`;
}

/** The AppleScript that shows a notification: the text, "taskmaster" as the title and the notification's own title as the subtitle. */
export function osascriptFor(n: Notification): string {
  return `display notification ${osascriptString(n.text)} with title "taskmaster" subtitle ${osascriptString(n.title)}`;
}

function runOsascript(script: string): Promise<void> {
  const child = spawn('osascript', ['-e', script], { stdio: 'ignore', detached: true });
  child.on('error', () => undefined);
  child.unref();
  return Promise.resolve();
}

export class Notifier {
  readonly #enabled: Record<NotificationKind, boolean>;
  readonly #ledger: Ledger;
  readonly #bus: Bus;
  readonly #now: () => number;
  readonly #boardUrl: string;
  readonly #run: (script: string) => Promise<void>;
  readonly #suppressed = new Map<string, number>();
  #ledgerFailureLogged = false;

  constructor(deps: NotifierDeps) {
    this.#enabled = { ...deps.enabled };
    this.#ledger = deps.ledger;
    this.#bus = deps.bus;
    this.#now = deps.now ?? Date.now;
    this.#boardUrl = deps.boardUrl ?? DEFAULT_BOARD_URL;
    this.#run = deps.run ?? runOsascript;
  }

  /** False when the kind is off; otherwise the notification is shown, written to the ledger as `notify.sent` and put on the bus. */
  send(n: Omit<Notification, 'at' | 'url'> & { url?: string }): boolean {
    if (!this.#enabled[n.kind]) return false;
    const notification: Notification = { ...n, at: this.#now(), url: n.url ?? this.#urlFor(n) };
    try {
      this.#ledger.append({
        event: 'notify.sent',
        at: notification.at,
        sessionId: n.sessionId,
        repo: null,
        agentId: null,
        agentType: null,
        cliVersion: null,
        payload: { kind: n.kind, title: n.title, text: n.text },
      });
    } catch (error) {
      if (!this.#ledgerFailureLogged) {
        this.#ledgerFailureLogged = true;
        console.error(`taskmaster: writing a notify.sent row failed: ${error instanceof Error ? error.message : String(error)} (further failures are not logged)`);
      }
    }
    this.#bus.emit('notify', { kind: n.kind, text: n.text, at: notification.at, url: notification.url });
    if (this.#bus.notifyStreams > 0 && BROWSER_SHOWN.has(n.kind)) return true;
    try {
      this.#run(osascriptFor(notification)).catch(() => undefined);
    } catch {
      // a notification that cannot be shown is still in the ledger
    }
    return true;
  }

  #urlFor(n: { kind: NotificationKind; sessionId: string | null }): string {
    if (n.sessionId === null) return this.#boardUrl;
    return n.kind === 'finished' ? `${this.#boardUrl}/inbox?item=fin:${n.sessionId}` : `${this.#boardUrl}/terminals/${n.sessionId}`;
  }

  /** Holds `key` back until `untilMs` (a time, ms since epoch; Infinity for good). */
  suppress(key: string, untilMs: number): void {
    const now = this.#now();
    for (const [other, until] of this.#suppressed) if (until <= now) this.#suppressed.delete(other);
    this.#suppressed.set(key, untilMs);
  }

  isSuppressed(key: string): boolean {
    return (this.#suppressed.get(key) ?? 0) > this.#now();
  }
}
