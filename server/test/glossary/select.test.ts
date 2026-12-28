import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { GlossaryEntry, LedgerRow } from '@taskmaster/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Judge } from '../../src/glossary/jev';
import type { SelectInput } from '../../src/glossary/select';
import { GlossarySelector } from '../../src/glossary/select';
import { GlossaryStore } from '../../src/store/glossary';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-select-');
const WORKSPACE = '/Users/meet/workspace';
const CONFIG = { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 };
const T0 = Date.UTC(2026, 9, 30, 10, 0, 0);

afterEach(() => {
  vi.useRealTimers();
});

function entry(slug: string, over: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    slug, kind: 'term', term: slug, aliases: [], names: [], meaning: `meaning of ${slug}`, not: null, examples: [], detail: null,
    scope: ['workspace'], priority: 0, related: [], sources: [], status: 'active', createdAt: 0, updatedAt: 0, updatedBy: '', ...over,
  };
}

interface Rig {
  selector: GlossarySelector;
  ledger: Ledger;
  glossary: GlossaryStore;
  judge: { noul: ReturnType<typeof vi.fn> };
  clock: { now: number };
  dir: string;
}

function rig(probs: Record<string, number> | Error = {}, config = CONFIG, withJudge = true): Rig {
  const dir = tempDir();
  const ledger = new Ledger(join(dir, 'ledger'));
  const glossary = new GlossaryStore({ dir: join(dir, 'glossary'), ledger, workspaceRoot: WORKSPACE });
  glossary.load();
  glossary.put(entry('find', { aliases: ['find task'] }), 't');
  glossary.put(entry('replica', { names: [{ repo: 'Frontend/app', name: 'copy' }] }), 't');
  glossary.put(entry('stage'), 't');
  glossary.put(entry('club-together'), 't');
  glossary.put(entry('rule-one', { kind: 'rule' }), 't');
  glossary.put(entry('elsewhere', { scope: ['Frontend/app'] }), 't');
  const judge = {
    noul: vi.fn((_state: unknown, questions: Record<string, string>) => {
      if (probs instanceof Error) return Promise.reject(probs);
      return Promise.resolve({ probs: Object.fromEntries(Object.keys(questions).map((slug) => [slug, probs[slug] ?? 0])), inputTokens: 100, model: 'jev-1.14.0' });
    }),
  };
  const clock = { now: T0 };
  const selector = new GlossarySelector({
    glossary, judge: withJudge ? (judge as unknown as Judge) : null, ledger, config, workspaceRoot: WORKSPACE, now: () => clock.now,
  });
  return { selector, ledger, glossary, judge, clock, dir };
}

const input = (prompt: string | null, over: Partial<SelectInput> = {}): SelectInput => ({
  sessionId: 's1', agentId: null, agentType: null, cwd: `${WORKSPACE}/Backend/x`, prompt, mode: 'prompt', ...over,
});

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('GlossarySelector.select', () => {
  it('with scopesOf, a term scoped only to an extra repo can be picked', async () => {
    const r = rig({ pipe: 0.9 });
    r.glossary.put(entry('pipe', { scope: ['Backend/background-job-runner'] }), 't');
    const wide = new GlossarySelector({
      glossary: r.glossary, judge: r.judge as unknown as Judge, ledger: r.ledger, config: CONFIG, workspaceRoot: WORKSPACE,
      scopesOf: (id) => (id === 's1' ? ['Backend/background-job-runner'] : []),
    });
    expect((await wide.select(input('anything'))).picked).toEqual(['pipe']);
    expect((await r.selector.select(input('anything'))).picked).toEqual([]);
  });

  it('scopesOf gets the session id and the hook cwd; an extra-repo start term is not offered again', async () => {
    const r = rig({ pipe: 0.9, late: 0.9 });
    r.glossary.put(entry('pipe', { scope: ['Backend/pipe'], priority: 2 }), 't');
    r.glossary.put(entry('late', { scope: ['Backend/pipe'] }), 't');
    const scopesOf = vi.fn(() => ['Backend/pipe']);
    const wide = new GlossarySelector({ glossary: r.glossary, judge: r.judge as unknown as Judge, ledger: r.ledger, config: CONFIG, workspaceRoot: WORKSPACE, scopesOf });
    expect((await wide.select(input('anything'))).picked).toEqual(['late']);
    expect(scopesOf).toHaveBeenCalledWith('s1', `${WORKSPACE}/Backend/x`);
  });

  describe('extra-repo start terms by epoch', () => {
    const wideRig = (sessionId = 's1') => {
      const r = rig({ pipe: 0.9 });
      r.glossary.put(entry('pipe', { scope: ['Backend/pipe'], priority: 2 }), 't');
      const wide = new GlossarySelector({
        glossary: r.glossary, judge: r.judge as unknown as Judge, ledger: r.ledger, config: CONFIG, workspaceRoot: WORKSPACE, scopesOf: () => ['Backend/pipe'],
      });
      return { r, wide, sessionId };
    };
    const injectedRow = (source: string): LedgerRow => ({
      v: 1, id: `i-${source}`, at: T0, event: 'glossary.injected', sessionId: 's1', repo: 'Backend/x', agentId: null, agentType: null, cliVersion: null,
      payload: { slugs: [], mode: 'SessionStart', source },
    });

    it('drops it in the first epoch and after a resume, offers it after a compact or clear', async () => {
      const { wide } = wideRig();
      wide.startEpoch('s1', null, [], 'startup');
      expect((await wide.select(input('a'))).picked).toEqual([]);
      wide.startEpoch('s1', null, [], 'resume');
      expect((await wide.select(input('b'))).picked).toEqual([]);
      wide.startEpoch('s1', null, [], 'compact');
      expect((await wide.select(input('c'))).picked).toEqual(['pipe']);
      wide.startEpoch('s1', null, [], 'clear');
      expect((await wide.select(input('d'))).picked).toEqual(['pipe']);
    });

    it('drops it when no epoch is recorded, offers it in a subagent', async () => {
      const { wide } = wideRig();
      expect((await wide.select(input('a'))).picked).toEqual([]);
      wide.startEpoch('s2', 'ag1', [], 'startup');
      expect((await wide.select(input('b', { sessionId: 's2', agentId: 'ag1' }))).picked).toEqual(['pipe']);
    });

    it('always drops it for a dispatch: key, even after a compact', async () => {
      const { wide } = wideRig();
      wide.startEpoch('dispatch:d1', null, [], 'compact');
      expect((await wide.select(input('a', { sessionId: 'dispatch:d1' }))).picked).toEqual([]);
    });

    it('keeps the gate after a rebuild', async () => {
      const first = wideRig();
      const startup = new GlossarySelector({
        glossary: first.r.glossary, judge: first.r.judge as unknown as Judge, ledger: first.r.ledger, config: CONFIG, workspaceRoot: WORKSPACE, scopesOf: () => ['Backend/pipe'],
      });
      startup.rebuild([injectedRow('startup')]);
      expect((await startup.select(input('a'))).picked).toEqual([]);
      const compact = new GlossarySelector({
        glossary: first.r.glossary, judge: first.r.judge as unknown as Judge, ledger: first.r.ledger, config: CONFIG, workspaceRoot: WORKSPACE, scopesOf: () => ['Backend/pipe'],
      });
      compact.rebuild([injectedRow('compact')]);
      expect((await compact.select(input('b'))).picked).toEqual(['pipe']);
    });
  });

  it('picks at the threshold and not below it, and asks only about candidates of the repo', async () => {
    const r = rig({ stage: 0.4, replica: 0.39 });
    const out = await r.selector.select(input('something about stages and replicas'));
    expect(out.picked).toEqual(['stage']);
    expect(out.source).toBe('jev');
    expect(out.text).toBe('## Terms for this prompt\n- **stage**: meaning of stage');
    const questions = r.judge.noul.mock.calls[0]?.[1] as Record<string, string>;
    expect(Object.keys(questions).sort()).toEqual(['club-together', 'find', 'replica', 'stage']);
  });

  it('adds a literal word match even at probability 0.1, whole words only, aliases and names included', async () => {
    const r = rig({ find: 0.1, replica: 0.1, stage: 0.1 });
    const out = await r.selector.select(input('Find the thing; no stagecoach, but a find task'));
    expect(out.picked).toEqual(['find']);
    const again = rig({ replica: 0.1 });
    again.glossary.put(entry('replica', { names: [{ repo: 'Backend/x', name: 'copy' }] }), 't');
    expect((await again.selector.select(input('make a Copy of it'))).picked).toEqual(['replica']);
  });

  it('does not offer a term given earlier in the epoch, and offers it again after a clear', async () => {
    const r = rig({ find: 0.9 });
    expect((await r.selector.select(input('anything'))).picked).toEqual(['find']);
    const second = await r.selector.select(input('anything again'));
    expect(second.picked).toEqual([]);
    expect(Object.keys(r.judge.noul.mock.calls[1]?.[1] as object)).not.toContain('find');
    r.selector.startEpoch('s1', null, ['stage'], 'clear');
    expect((await r.selector.select(input('third'))).picked).toEqual(['find']);
  });

  it('keeps the epoch on resume and counts a start without a source as startup', async () => {
    const r = rig({ find: 0.9 });
    r.selector.startEpoch('s1', null, ['find'], 'startup');
    r.selector.startEpoch('s1', null, ['stage'], 'resume');
    const out = await r.selector.select(input('x'));
    expect(Object.keys(r.judge.noul.mock.calls[0]?.[1] as object).sort()).toEqual(['club-together', 'replica']);
    expect(out.picked).toEqual([]);
    r.selector.startEpoch('s1', null, []);
    expect((await r.selector.select(input('y'))).picked).toEqual(['find']);
  });

  it('does not offer a start-block term of a main session whose epoch is unknown', async () => {
    const r = rig({ stage: 0.9, qc: 0.9 });
    r.glossary.put(entry('qc', { priority: 2 }), 't');
    const out = await r.selector.select(input('anything about qc and stage'));
    expect(out.picked).toEqual(['stage']);
    expect(r.judge.noul.mock.calls[0]?.[1]).not.toHaveProperty('qc');
  });

  it('keeps epochs apart per agent', async () => {
    const r = rig({ find: 0.9 });
    await r.selector.select(input('x'));
    expect((await r.selector.select(input('x', { agentId: 'a1' }))).picked).toEqual(['find']);
  });

  it.each([
    ['throws', new Error('boom')],
    ['answers 1.7', { find: 1.7 }],
  ])('falls back to literal when the judge %s', async (_name, probs) => {
    const r = rig(probs as Record<string, number> | Error);
    if (!(probs instanceof Error)) r.judge.noul.mockResolvedValue({ probs, inputTokens: null, model: 'm' });
    const out = await r.selector.select(input('why can he not find it'));
    expect(out).toMatchObject({ picked: ['find'], source: 'literal' });
  });

  it('falls back to literal when the judge leaves out a slug', async () => {
    const r = rig();
    r.judge.noul.mockResolvedValue({ probs: { find: 0.9 }, inputTokens: null, model: 'm' });
    expect(await r.selector.select(input('stage please'))).toMatchObject({ picked: ['stage'], source: 'literal' });
  });

  it('falls back to literal when the judge never answers', async () => {
    vi.useFakeTimers({ now: T0 });
    const r = rig();
    r.judge.noul.mockReturnValue(new Promise(() => undefined));
    const pending = r.selector.select(input('find it'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ picked: ['find'], source: 'literal' });
  });

  it('clamps the judge timeout to 750 ms', async () => {
    const r = rig({}, { ...CONFIG, jevTimeoutMs: 5000 });
    await r.selector.select(input('x'));
    expect(r.judge.noul.mock.calls[0]?.[2]).toBe(750);
    const low = rig({}, { ...CONFIG, jevTimeoutMs: 400 });
    await low.selector.select(input('x'));
    expect(low.judge.noul.mock.calls[0]?.[2]).toBe(400);
  });

  it('uses the literal match alone without a judge or with the feature off', async () => {
    const none = rig({}, CONFIG, false);
    expect(await none.selector.select(input('find it'))).toMatchObject({ picked: ['find'], source: 'literal' });
    expect(await none.selector.select(input('nothing here'))).toMatchObject({ picked: [], source: 'literal', text: '' });
    const off = rig({ stage: 0.9 }, { ...CONFIG, enabled: false });
    expect(await off.selector.select(input('stage'))).toMatchObject({ picked: ['stage'], source: 'literal' });
    expect(await off.selector.select(input('nothing here'))).toMatchObject({ picked: [], source: 'skipped' });
    expect(off.judge.noul).not.toHaveBeenCalled();
  });

  it.each([null, '', '<task-notification> done'])('skips %j without asking the judge', async (prompt) => {
    const r = rig({ find: 0.9 });
    const out = await r.selector.select(input(prompt));
    expect(out).toMatchObject({ picked: [], source: 'skipped', text: '' });
    expect(r.judge.noul).not.toHaveBeenCalled();
  });

  it('never sends a secret-like prompt to the judge, and still matches literally', async () => {
    const r = rig({ stage: 0.9 });
    const out = await r.selector.select(input('find why npm_abcdef123456 fails'));
    expect(r.judge.noul).not.toHaveBeenCalled();
    expect(out).toMatchObject({ picked: ['find'], source: 'literal' });
  });

  it('ledgers glossary.selected with the sha256 of the prompt and never its text', async () => {
    const r = rig({ find: 0.1, stage: 0.45 });
    const prompt = 'a distinctive prompt about the stage';
    const out = await r.selector.select(input(prompt));
    const rows = r.ledger.query({ event: 'glossary.selected' });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain('distinctive');
    expect(rows[0]).toMatchObject({ sessionId: 's1', repo: 'Backend/x' });
    expect(rows[0]?.payload).toMatchObject({
      promptSha256: sha(prompt), source: 'jev', picked: out.picked, inputTokens: 100, scores: { find: 0.1, stage: 0.45, replica: 0, 'club-together': 0 },
    });
    expect(typeof rows[0]?.payload.ms).toBe('number');
    const [listed] = r.selector.selections(10);
    expect(listed).toMatchObject({ id: rows[0]?.id, promptSha256: sha(prompt), missed: [] });
  });
});

describe('a late answer: the hook fell back to its own picks', () => {
  const PROMPT = 'stage and find';
  const fallback = (over: Partial<LedgerRow> & { picked?: string[]; sha?: string } = {}): LedgerRow => ({
    v: 1, id: 'fb1', at: over.at ?? T0 + 1100, event: 'glossary.selected', sessionId: over.sessionId ?? 's1', repo: 'Backend/x', agentId: over.agentId ?? null, agentType: null, cliVersion: null,
    payload: { promptSha256: over.sha ?? sha(PROMPT), source: 'fallback', picked: over.picked ?? ['find'], scores: {}, ms: 1100, inputTokens: null, mode: 'prompt' },
  });

  it('marks the server row undelivered and lets its other picks be offered again', async () => {
    const r = rig({ stage: 0.9 });
    const out = await r.selector.select(input(PROMPT));
    expect(out.picked).toEqual(['find', 'stage']);
    r.selector.observe(fallback());
    const rows = r.selector.selections(10);
    expect(rows.find((row) => row.source === 'jev')?.delivered).toBe(false);
    expect(rows.find((row) => row.source === 'fallback')?.delivered).not.toBe(false);
    const next = await r.selector.select(input('stage again'));
    expect(next.picked).toEqual(['stage']);
  });

  it('a fallback row with picked [] un-delivers the late jev selection', async () => {
    const r = rig({ stage: 0.9 });
    const out = await r.selector.select(input(PROMPT));
    expect(out.picked).toEqual(['find', 'stage']);
    r.selector.observe(fallback({ picked: [] }));
    expect(r.selector.selections(10).find((row) => row.source === 'jev')?.delivered).toBe(false);
    expect((await r.selector.select(input('stage again'))).picked).toEqual(['stage']);
  });

  it('leaves a row of another prompt, another session or an older time alone', async () => {
    const r = rig({ stage: 0.9 });
    await r.selector.select(input(PROMPT));
    r.selector.observe(fallback({ id: 'a', sha: sha('other') }));
    r.selector.observe(fallback({ id: 'b', sessionId: 's2' }));
    r.selector.observe(fallback({ id: 'c', at: T0 + 2500 }));
    expect(r.selector.selections(10).filter((row) => row.delivered === false)).toEqual([]);
  });

  it('applies the same way when the rows are replayed after a restart', async () => {
    const first = rig({ stage: 0.9 });
    await first.selector.select(input(PROMPT));
    const second = rig({ stage: 0.9 });
    second.selector.rebuild([...first.ledger.query({ limit: 100 }), fallback()]);
    expect(second.selector.selections(10).find((row) => row.source === 'jev')?.delivered).toBe(false);
    expect((await second.selector.select(input('again'))).picked).toEqual(['stage']);
  });
});

describe('the band a selection was made with', () => {
  it('is stamped on the selection and read back from the ledger', async () => {
    const r = rig({ stage: 0.5 }, { ...CONFIG, threshold: 0.5, nearMiss: 0.3 });
    await r.selector.select(input('stage'));
    expect(r.selector.selections(1)[0]).toMatchObject({ threshold: 0.5, nearMiss: 0.3 });
    const later = rig({}, { ...CONFIG, threshold: 0.6, nearMiss: 0.2 });
    later.selector.rebuild(r.ledger.query({ limit: 10 }));
    expect(later.selector.selections(1)[0]).toMatchObject({ threshold: 0.5, nearMiss: 0.3 });
  });

  it('falls back to the current config for a row without them', () => {
    const r = rig({}, { ...CONFIG, threshold: 0.45, nearMiss: 0.2 });
    r.selector.observe({
      v: 1, id: 'old', at: T0, event: 'glossary.selected', sessionId: 's1', repo: null, agentId: null, agentType: null, cliVersion: null,
      payload: { promptSha256: 'x', source: 'jev', picked: [], scores: {}, ms: 1, inputTokens: null, mode: 'prompt' },
    });
    expect(r.selector.selections(1)[0]).toMatchObject({ threshold: 0.45, nearMiss: 0.2 });
  });
});

const agentRow = (over: { id?: string; at?: number; sessionId?: string; type?: string | null; prompt?: string; tool?: string } = {}): LedgerRow => ({
  v: 1, id: over.id ?? 'r1', at: over.at ?? T0, event: 'hook.PreToolUse', sessionId: over.sessionId ?? 's1', repo: 'Backend/x', agentId: null, agentType: null, cliVersion: null,
  payload: {
    tool_name: over.tool ?? 'Agent',
    tool_input: { prompt: over.prompt ?? 'brief about find', ...(over.type === null ? {} : { subagent_type: over.type ?? 'Explore' }) },
  },
});

describe('GlossarySelector subagent mode', () => {
  const sub = (over: Partial<SelectInput> = {}): SelectInput => input(null, { mode: 'subagent', agentId: 'a1', agentType: 'Explore', ...over });

  it('selects on the newest unclaimed matching Agent brief, once', async () => {
    const r = rig({ stage: 0.9 });
    r.selector.observe(agentRow({ id: 'r1', prompt: 'old brief' }));
    r.clock.now += 5000;
    r.selector.observe(agentRow({ id: 'r2', at: r.clock.now, prompt: 'new brief about find' }));
    r.selector.observe(agentRow({ id: 'r3', at: r.clock.now, type: 'general-purpose', prompt: 'other kind' }));
    r.selector.observe(agentRow({ id: 'r4', at: r.clock.now, tool: 'Bash', prompt: 'not an agent' }));
    const first = await r.selector.select(sub());
    expect(first).toMatchObject({ picked: ['find', 'stage'], source: 'jev' });
    expect(r.ledger.query({ event: 'glossary.selected' })[0]?.payload.promptSha256).toBe(sha('new brief about find'));
    const second = await r.selector.select(sub({ agentId: 'a2' }));
    expect(r.ledger.query({ event: 'glossary.selected' })[0]?.payload.promptSha256).toBe(sha('old brief'));
    expect(second.source).toBe('jev');
    expect(await r.selector.select(sub({ agentId: 'a3' }))).toEqual({ text: '', picked: [], source: 'skipped', ms: expect.any(Number) });
  });

  it('does not offer a term the subagent start block already carries, even before its injected row arrives', async () => {
    const r = rig({ stage: 0.9, find: 0.9 });
    r.glossary.put(entry('qc', { priority: 2 }), 't');
    r.glossary.put(entry('star', { scope: ['*'] }), 't');
    r.selector.observe(agentRow({ prompt: 'brief about qc and star and find' }));
    const out = await r.selector.select(sub());
    expect(out.picked).toEqual(['find', 'stage']);
    expect(r.judge.noul.mock.calls[0]?.[1]).not.toHaveProperty('qc');
  });

  it('reads a brief from the full payload when the ledger copy was cut', () => {
    const r = rig();
    const full = agentRow({ prompt: `find ${'x'.repeat(40_000)}` });
    const cut = { ...full, payload: { tool_name: 'Agent', tool_input: { _cut: true } } };
    r.selector.observe(cut, full.payload);
    return r.selector.select(sub()).then((out) => expect(out.picked).toEqual(['find']));
  });

  it('does not offer a brief again after a restart when a subagent selection used it', async () => {
    const first = rig();
    const brief = agentRow({ id: '0', at: T0, prompt: 'find' });
    first.selector.observe(brief);
    await first.selector.select(sub());
    const second = rig();
    second.selector.rebuild([brief, ...first.ledger.query({ limit: 100 })]);
    expect(await second.selector.select(sub({ agentId: 'a9' }))).toMatchObject({ picked: [], source: 'skipped' });
  });

  it('counts an absent subagent_type as general-purpose', async () => {
    const r = rig();
    r.selector.observe(agentRow({ type: null, prompt: 'find' }));
    expect((await r.selector.select(sub({ agentType: 'general-purpose' }))).picked).toEqual(['find']);
  });

  it('does not take a brief over a minute old, nor one of another session', async () => {
    const r = rig();
    r.selector.observe(agentRow({ at: T0 - 120_000, prompt: 'find' }));
    r.selector.observe(agentRow({ sessionId: 's2', prompt: 'find' }));
    expect(await r.selector.select(sub())).toMatchObject({ picked: [], source: 'skipped', text: '' });
    expect(r.judge.noul).not.toHaveBeenCalled();
  });
});

describe('GlossarySelector.rebuild and markMissed', () => {
  const injected = (id: string, source: string | undefined, slugs: string[]): LedgerRow => ({
    v: 1, id, at: T0, event: 'glossary.injected', sessionId: 's1', repo: 'Backend/x', agentId: null, agentType: null, cliVersion: null,
    payload: { slugs, mode: 'SessionStart', ...(source === undefined ? {} : { source }) },
  });

  it('restores the epoch from injected and selected rows, a clear starting a new one', async () => {
    const first = rig({ stage: 0.9 });
    await first.selector.select(input('x'));
    const rows = first.ledger.query({ limit: 100 });
    const second = rig({ replica: 0.9 });
    second.selector.rebuild([
      ...rows,
      { ...injected('0000a', 'startup', ['find']), at: T0 - 10 },
      { ...injected('0000b', 'clear', ['club-together']), at: T0 - 5 },
    ]);
    await second.selector.select(input('y'));
    const asked = Object.keys(second.judge.noul.mock.calls[0]?.[1] as object).sort();
    expect(asked).toEqual(['find', 'replica']);
  });

  it('restores selections and what was marked missed', async () => {
    const first = rig({ stage: 0.9 });
    await first.selector.select(input('x'));
    const [selection] = first.selector.selections(1);
    expect(first.selector.markMissed(selection?.id ?? '', 'replica')).toBe(true);
    const second = rig();
    second.selector.rebuild(first.ledger.query({ limit: 100 }));
    expect(second.selector.selections(10)).toEqual([{ ...selection, missed: ['replica'] }]);
  });

  it('ledgers glossary.missed once per slug and says false for an unknown selection', async () => {
    const r = rig({ stage: 0.9 });
    await r.selector.select(input('x'));
    const id = r.selector.selections(1)[0]?.id ?? '';
    expect(r.selector.markMissed('nope', 'find')).toBe(false);
    expect(r.selector.markMissed(id, 'find')).toBe(true);
    expect(r.selector.markMissed(id, 'find')).toBe(true);
    expect(r.selector.selections(1)[0]?.missed).toEqual(['find']);
    const rows = r.ledger.query({ event: 'glossary.missed' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ selectionId: id, slug: 'find' });
  });

  it('drops rebuilt scores that are not probabilities', () => {
    const r = rig();
    r.selector.rebuild([{
      v: 1, id: 'z1', at: T0, event: 'glossary.selected', sessionId: 's1', repo: null, agentId: null, agentType: null, cliVersion: null,
      payload: { promptSha256: 'h', source: 'jev', picked: [], scores: { a: 0.5, b: 1.7, c: 'x', d: -1 }, ms: 1, inputTokens: null },
    }]);
    expect(r.selector.selections(1)[0]?.scores).toEqual({ a: 0.5 });
  });

  it('lists selections newest first up to the limit', async () => {
    const r = rig();
    for (const word of ['a', 'b', 'c']) {
      r.clock.now += 10;
      await r.selector.select(input(word));
    }
    const listed = r.selector.selections(2);
    expect(listed.map((s) => s.promptSha256)).toEqual([sha('c'), sha('b')]);
  });
});
