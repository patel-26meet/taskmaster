import { join } from 'node:path';
import { NOTIFICATION_DEFAULTS } from '@taskmaster/shared';
import type { NotifyEvent } from '../src/bus';
import { describe, expect, it } from 'vitest';
import { Bus } from '../src/bus';
import { Notifier, osascriptFor } from '../src/notify';
import { Ledger } from '../src/store/ledger';
import { useTempDirs } from './helpers/temp';

const tempDir = useTempDirs('taskmaster-notify-');

function setup(enabled = { ...NOTIFICATION_DEFAULTS }) {
  const ledger = new Ledger(join(tempDir(), 'ledger'));
  const bus = new Bus();
  const scripts: string[] = [];
  const events: NotifyEvent[] = [];
  bus.on('notify', (event) => events.push(event));
  const clock = { t: 1_800_000_000_000 };
  const notifier = new Notifier({ enabled, ledger, bus, now: () => clock.t, run: async (script) => void scripts.push(script) });
  return { ledger, scripts, events, clock, notifier, bus };
}

describe('the click url on the frame', () => {
  const urlFor = (n: Parameters<Notifier['send']>[0]): string | null => {
    const { notifier, events } = setup();
    notifier.send(n);
    return events[0]?.url ?? null;
  };
  const base = { title: 't', text: 'x' };

  it('is the explicit url when the rule gives one', () => {
    expect(urlFor({ ...base, kind: 'decision', sessionId: 's1', url: 'http://localhost:5173/inbox?item=dec_1' })).toBe('http://localhost:5173/inbox?item=dec_1');
  });
  it('opens the finished card of the session for finished', () => {
    expect(urlFor({ ...base, kind: 'finished', sessionId: 's1' })).toBe('http://localhost:5173/inbox?item=fin:s1');
  });
  it('opens the session for any other kind with one, else the board', () => {
    expect(urlFor({ ...base, kind: 'waiting', sessionId: 's1' })).toBe('http://localhost:5173/terminals/s1');
    expect(urlFor({ ...base, kind: 'usageLimit', sessionId: null })).toBe('http://localhost:5173');
  });
  it('uses the configured board url', () => {
    const ledger = new Ledger(join(tempDir(), 'ledger'));
    const bus = new Bus();
    const events: NotifyEvent[] = [];
    bus.on('notify', (event) => events.push(event));
    new Notifier({ enabled: { ...NOTIFICATION_DEFAULTS }, ledger, bus, boardUrl: 'http://board:9', run: async () => undefined }).send({ ...base, kind: 'usageLimit', sessionId: null });
    expect(events[0]?.url).toBe('http://board:9');
  });
});

describe('the banner while a browser stream is connected', () => {
  it('is skipped for decision, finished and proposal, kept for the rest; the frame and ledger row stay', () => {
    const { ledger, scripts, events, notifier, bus } = setup();
    bus.notifyStreams = 1;
    for (const kind of ['decision', 'finished', 'proposal', 'waiting'] as const) notifier.send({ kind, title: 't', text: kind, sessionId: 's1' });
    expect(scripts).toEqual(['display notification "waiting" with title "taskmaster" subtitle "t"']);
    expect(events.map((event) => event.kind)).toEqual(['decision', 'finished', 'proposal', 'waiting']);
    expect(ledger.query({ event: 'notify.sent' })).toHaveLength(4);
    bus.notifyStreams = 0;
    notifier.send({ kind: 'decision', title: 't', text: 'again', sessionId: 's1' });
    expect(scripts).toHaveLength(2);
  });
});

describe('Notifier.send', () => {
  it('runs the script, writes a notify.sent row and emits notify', () => {
    const { ledger, scripts, events, notifier, clock } = setup();
    expect(notifier.send({ kind: 'proposal', title: 'Glossary', text: 'Foo proposed', sessionId: 's1' })).toBe(true);
    expect(scripts).toEqual(['display notification "Foo proposed" with title "taskmaster" subtitle "Glossary"']);
    const rows = ledger.query({ event: 'notify.sent' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 's1', at: clock.t, payload: { kind: 'proposal', title: 'Glossary', text: 'Foo proposed' } });
    expect(events).toEqual([{ kind: 'proposal', text: 'Foo proposed', at: clock.t, url: 'http://localhost:5173/terminals/s1' }]);
  });

  it('does nothing for a kind that is off', () => {
    const { ledger, scripts, events, notifier } = setup({ ...NOTIFICATION_DEFAULTS, kbWritten: false });
    expect(notifier.send({ kind: 'kbWritten', title: 'KB', text: 'x', sessionId: null })).toBe(false);
    expect(scripts).toEqual([]);
    expect(events).toEqual([]);
    expect(ledger.query({})).toEqual([]);
  });

  it('copies the enabled map and leaves the one it was given alone', () => {
    const enabled = { ...NOTIFICATION_DEFAULTS };
    const { notifier } = setup(enabled);
    const frozen = JSON.stringify(enabled);
    notifier.send({ kind: 'proposal', title: 't', text: 'x', sessionId: null });
    enabled.proposal = false;
    expect(notifier.send({ kind: 'proposal', title: 't', text: 'y', sessionId: null })).toBe(true);
    expect(frozen).toBe(JSON.stringify(NOTIFICATION_DEFAULTS));
  });

  it('survives a run that throws or rejects', () => {
    const ledger = new Ledger(join(tempDir(), 'ledger'));
    for (const run of [() => { throw new Error('no osascript'); }, () => Promise.reject(new Error('no osascript'))]) {
      const notifier = new Notifier({ enabled: { ...NOTIFICATION_DEFAULTS }, ledger, bus: new Bus(), run });
      expect(notifier.send({ kind: 'proposal', title: 't', text: 'x', sessionId: null })).toBe(true);
    }
  });
});

describe('osascriptFor', () => {
  it('escapes a double quote and a backslash, and keeps the text on one line', () => {
    const script = osascriptFor({ kind: 'waiting', title: 'say "hi"', text: 'a\\b "c"\nd', sessionId: null, at: 0, url: null });
    expect(script).toBe('display notification "a\\\\b \\"c\\" d" with title "taskmaster" subtitle "say \\"hi\\""');
  });
});

describe('suppression', () => {
  it('holds a key until its time and then lets it go', () => {
    const { notifier, clock } = setup();
    expect(notifier.isSuppressed('k')).toBe(false);
    notifier.suppress('k', clock.t + 1000);
    expect(notifier.isSuppressed('k')).toBe(true);
    clock.t += 999;
    expect(notifier.isSuppressed('k')).toBe(true);
    clock.t += 1;
    expect(notifier.isSuppressed('k')).toBe(false);
  });
});
