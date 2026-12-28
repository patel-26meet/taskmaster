import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LessonError, scopeOf } from '../../src/learn/learner';
import { repoNames } from '../../src/learn/repos';
import { useTempDirs } from '../helpers/temp';
import { DAY, T0, learnRig } from './rig';

const tempDir = useTempDirs('taskmaster-learn-');
const WORDING = 'Never add a Co-Authored-By trailer to a commit.';
const rule = { slug: 'commit-style', kind: 'rule' as const, term: 'commit style', aliases: [], names: [], meaning: 'Commit messages are short.', not: null, examples: [], detail: null, scope: ['*'], priority: 0, related: [], sources: [], status: 'active' as const, createdAt: 0, updatedAt: 0, updatedBy: '' };

const proposalFiles = (root: string): string[] => readdirSync(join(root, 'glossary', 'proposals'));

describe('the pass', () => {
  it('proposes a lesson seen in 2 sessions, not one seen in a single session', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['stop adding trailers', 'rename it']);
    rig.session('b', ['again no trailers']);
    rig.script.says.set('stop adding trailers', { match: 'new', wording: WORDING });
    rig.script.says.set('again no trailers', { match: 'new', wording: WORDING });
    rig.script.says.set('rename it', { match: 'new', wording: 'Rename things with care.' });
    const ran = await rig.learner.run();
    expect(ran).toMatchObject({ ok: true, candidates: 3, observed: 3, proposed: 1 });
    const [lesson] = rig.store.list().filter((item) => item.text === WORDING);
    expect(lesson).toMatchObject({ status: 'proposed', observations: expect.any(Array) });
    expect(lesson?.observations).toHaveLength(2);
    expect(rig.store.list().find((item) => item.text.startsWith('Rename'))?.status).toBe('watching');
    expect(rig.glossary.proposals()).toHaveLength(1);
    expect(rig.glossary.proposals()[0]).toMatchObject({ kind: 'rule', meaning: WORDING, lesson: lesson?.id, proposedBy: { agentType: 'learner' } });
  });

  it('does not count two observations from one session as a repeat', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['no trailers', 'no trailers please']);
    rig.script.says.set('no trailers', { match: 'new', wording: WORDING });
    rig.script.says.set('no trailers please', { match: 'lesson', ref: '' });
    await rig.learner.run();
    expect(rig.glossary.proposals()).toHaveLength(0);
    expect(rig.store.list()[0]?.observations).toHaveLength(1);
  });

  it('proposes at once a lesson Meet stated as a standing rule', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['from now on no trailers']);
    rig.script.says.set('from now on no trailers', { match: 'new', wording: WORDING, standing: true });
    expect((await rig.learner.run())?.proposed).toBe(1);
  });

  it('counts a memory file as one observation for its project, and not as a standing statement', async () => {
    const rig = learnRig(tempDir());
    rig.memory('proj-a', 'm.md', '---\nname: m\nmetadata:\n  type: feedback\n---\n\nNo trailers.\n', T0 - 1000);
    rig.script.says.set('No trailers.', { match: 'new', wording: WORDING, standing: true });
    expect((await rig.learner.run())?.proposed).toBe(0);
    rig.session('b', ['no trailers in commits'], 'Backend/x', T0 + DAY / 2);
    rig.script.says.set('no trailers in commits', { match: 'lesson', ref: rig.store.list()[0]?.id });
    rig.clock.t += DAY;
    expect((await rig.learner.run())?.proposed).toBe(1);
  });

  it('scopes to the repos it was seen in, and to * from 2 repos', async () => {
    const rig = learnRig(tempDir());
    const names = repoNames(join(rig.root, 'ws'));
    rig.session('a', ['one'], 'Backend/x/.claude/worktrees/w');
    rig.session('b', ['two'], 'Backend/x');
    rig.script.says.set('one', { match: 'new', wording: WORDING });
    rig.script.says.set('two', { match: 'lesson', ref: '' });
    await rig.learner.run();
    // the second answer names no lesson id, so it was dropped: look at the scope function on stored data
    const lesson = rig.store.list()[0];
    expect(lesson && scopeOf(lesson, names)).toEqual(['Backend/x']);
    const two = { ...lesson!, observations: [...lesson!.observations, { ...lesson!.observations[0]!, repo: 'Frontend/y', ref: 'r2', sessionId: 'z' }] };
    expect(scopeOf(two, names)).toEqual(['*']);
  });

  it('proposes with a scope of the repo and counts and dates in the evidence, never the words', async () => {
    const root = tempDir();
    const rig = learnRig(root);
    rig.session('a', ['stop adding SECRETWORD trailers']);
    rig.session('b', ['again SECRETWORD trailers']);
    rig.script.says.set('stop adding SECRETWORD trailers', { match: 'new', wording: WORDING });
    rig.script.says.set('again SECRETWORD trailers', { match: 'new', wording: WORDING });
    await rig.learner.run();
    const [proposal] = rig.glossary.proposals();
    expect(proposal?.scope).toEqual(['Backend/x']);
    expect(proposal?.evidence).toMatch(/^Seen 2 times in 2 places across 1 repos, from \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}\.$/);
    const written = readFileSync(join(root, 'glossary', 'proposals', proposalFiles(root)[0] as string), 'utf8');
    expect(written).not.toContain('SECRETWORD');
    const rows = JSON.stringify(rig.ledger.query({ limit: 1000 }).filter((row) => row.event.startsWith('learn.') || row.event.startsWith('glossary.')));
    expect(rows).not.toContain('SECRETWORD');
    expect(rows).not.toContain('trailers');
  });

  it('writes ledger rows with ids and counts', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.session('b', ['two']);
    rig.script.says.set('one', { match: 'new', wording: WORDING });
    rig.script.says.set('two', { match: 'new', wording: WORDING });
    await rig.learner.run();
    const rows = rig.ledger.query({ limit: 100 }).filter((row) => row.event.startsWith('learn.'));
    expect(rows.map((row) => row.event).sort()).toEqual(['learn.observed', 'learn.observed', 'learn.proposed', 'learn.ran']);
    const observed = rows.find((row) => row.event === 'learn.observed');
    expect(Object.keys(observed?.payload ?? {}).sort()).toEqual(['lessonId', 'ref', 'repo', 'sessionId', 'slug', 'source']);
    expect(rows.find((row) => row.event === 'learn.ran')?.payload).toMatchObject({ ok: true, candidates: 2, observed: 2, proposed: 1, inputTokens: 100, outputTokens: 10 });
  });

  it('keeps at most 3 learned proposals open and lets the others wait, most observations first', async () => {
    const rig = learnRig(tempDir());
    for (const [index, name] of ['alpha', 'beta', 'gamma', 'delta'].entries()) {
      rig.script.says.set(`say ${name}`, { match: 'new', wording: `Rule ${name}.`, standing: true });
      rig.session(`s${String(index)}`, [`say ${name}`]);
    }
    rig.session('extra', ['more delta']);
    rig.script.says.set('more delta', { match: 'new', wording: 'Rule delta.' });
    const ran = await rig.learner.run();
    expect(ran?.proposed).toBe(3);
    const waiting = rig.store.list().filter((lesson) => lesson.status === 'watching');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.text).not.toBe('Rule delta.');
    rig.clock.t += DAY;
    expect((await rig.learner.run())?.proposed).toBe(0);
  });

  it('proposes a waiting lesson once an open proposal is decided', async () => {
    const rig = learnRig(tempDir(), { maxOpenProposals: 1 });
    for (const name of ['alpha', 'beta']) {
      rig.script.says.set(`say ${name}`, { match: 'new', wording: `Rule ${name}.`, standing: true });
      rig.session(name, [`say ${name}`]);
    }
    await rig.learner.run();
    const [open] = rig.glossary.proposals();
    rig.glossary.reject(open?.file as string, 'meet', null);
    rig.clock.t += DAY;
    expect((await rig.learner.run())?.proposed).toBe(1);
    expect(rig.glossary.proposals()).toHaveLength(1);
  });

  it('remembers a rejection: later matches are counted and never proposed again', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.says.set('one', { match: 'new', wording: WORDING, standing: true });
    await rig.learner.run();
    const [proposal] = rig.glossary.proposals();
    rig.glossary.reject(proposal?.file as string, 'meet', null);
    const lesson = rig.store.list()[0];
    expect(lesson).toMatchObject({ status: 'rejected', proposal: null });
    rig.clock.t += DAY;
    rig.session('b', ['two'], 'Backend/x', T0 + DAY / 2);
    rig.session('c', ['three'], 'Backend/x', T0 + DAY / 2);
    rig.script.says.set('two', { match: 'lesson', ref: lesson?.id, standing: true });
    rig.script.says.set('three', { match: 'lesson', ref: lesson?.id });
    const ran = await rig.learner.run();
    expect(ran?.proposed).toBe(0);
    expect(rig.store.get(lesson?.id as string)).toMatchObject({ status: 'rejected' });
    expect(rig.store.get(lesson?.id as string)?.observations).toHaveLength(3);
    expect(rig.glossary.proposals()).toHaveLength(0);
    expect(rig.script.inputs.at(-1)?.lessons).toEqual([{ id: lesson?.id, text: WORDING, rejected: true }]);
  });

  it('turns an approved proposal into an approved lesson with the slug', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.says.set('one', { match: 'new', wording: WORDING, standing: true });
    await rig.learner.run();
    const [proposal] = rig.glossary.proposals();
    rig.clock.t += 1000;
    rig.glossary.approve(proposal?.file as string, null, 'meet');
    expect(rig.store.list()[0]).toMatchObject({ status: 'approved', slug: proposal?.slug, proposal: null });
  });

  it('counts an observation that matches an existing rule against its slug', async () => {
    const rig = learnRig(tempDir());
    rig.glossary.put(rule, 'meet');
    rig.session('a', ['commit messages shorter']);
    rig.script.says.set('commit messages shorter', { match: 'rule', ref: 'commit-style', contradicts: true });
    const ran = await rig.learner.run();
    expect(ran?.proposed).toBe(0);
    const [lesson] = rig.store.list();
    expect(lesson).toMatchObject({ status: 'covered', slug: 'commit-style', text: 'Commit messages are short.' });
    expect(lesson?.observations[0]).toMatchObject({ contradicts: true });
    expect(rig.script.inputs[0]?.rules).toEqual([{ slug: 'commit-style', meaning: 'Commit messages are short.' }]);
    expect(rig.learner.summary(T0 - 2 * DAY).saidAgain).toBe(1);
  });

  it('drops answers that do not fit: an unknown slug, a missing wording, a long wording, a repeated n', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one', 'two', 'three']);
    rig.script.says.set('one', { match: 'rule', ref: 'nope' });
    rig.script.says.set('two', { match: 'new', wording: '' });
    rig.script.says.set('three', { match: 'new', wording: 'w'.repeat(241) });
    const ran = await rig.learner.run();
    expect(ran).toMatchObject({ ok: true, candidates: 3, observed: 0 });
    expect(rig.store.list()).toEqual([]);
  });

  it('batches the candidates and records the tokens', async () => {
    const rig = learnRig(tempDir(), { batchSize: 2 });
    rig.session('a', ['one', 'two', 'three']);
    const ran = await rig.learner.run();
    expect(rig.script.inputs.map((input) => input.candidates.length)).toEqual([2, 1]);
    expect(ran).toMatchObject({ inputTokens: 200, outputTokens: 20, costUsd: 0.02 });
  });

  it('a failed call does not move the watermark and the next run reads the same prompts', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.fail = 'usage limit';
    const failed = await rig.learner.run();
    expect(failed).toMatchObject({ ok: false, reason: 'usage limit' });
    expect(rig.store.watermark).toBe(0);
    expect(rig.ledger.query({ event: 'learn.ran' })[0]?.payload).toMatchObject({ ok: false, reason: 'usage limit' });
    rig.script.fail = null;
    rig.clock.t += DAY;
    const again = await rig.learner.run();
    expect(again).toMatchObject({ ok: true, candidates: 1 });
    expect(rig.store.watermark).toBe(T0 + DAY);
    rig.clock.t += DAY;
    expect((await rig.learner.run())?.candidates).toBe(0);
  });

  it('does not send a candidate twice after a half-failed run', async () => {
    const rig = learnRig(tempDir(), { batchSize: 1 });
    rig.session('a', ['one', 'two']);
    rig.script.says.set('one', { match: 'new', wording: 'Rule one.' });
    rig.script.fail = 'timeout';
    rig.script.failOnCall = 2;
    expect((await rig.learner.run())?.ok).toBe(false);
    expect(rig.store.list()).toHaveLength(1);
    rig.script.fail = null;
    rig.clock.t += DAY;
    await rig.learner.run();
    expect(rig.script.inputs.at(-1)?.candidates.map((candidate) => candidate.text)).toEqual(['two']);
    expect(rig.store.list()).toHaveLength(1);
  });

  it('drops a watching lesson with one observation that is over 30 days old', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one'], 'Backend/x', T0 - 40 * DAY);
    rig.script.says.set('one', { match: 'new', wording: 'Rule one.' });
    rig.clock.t = T0 - 35 * DAY;
    await rig.learner.run();
    expect(rig.store.list()).toHaveLength(1);
    rig.clock.t = T0;
    await rig.learner.run();
    expect(rig.store.list()).toEqual([]);
  });

  it('keeps 60 watching lessons by removing the oldest single-observation ones, and sends every rejected lesson besides', async () => {
    const rig = learnRig(tempDir());
    const seen = (text: string) => { const lesson = rig.store.create(text, 'watching', null); rig.clock.t += 1; rig.store.observe(lesson.id, { at: T0, sessionId: 's', repo: null, source: 'prompt', ref: text, quote: '', standing: false, contradicts: false }); return lesson; };
    const kept = seen('Old but seen twice.');
    rig.store.observe(kept.id, { at: T0, sessionId: 's', repo: null, source: 'prompt', ref: 'again', quote: '', standing: false, contradicts: false });
    for (let n = 0; n < 64; n += 1) seen(`Lesson ${String(n)}.`);
    for (let n = 0; n < 5; n += 1) rig.store.create(`Rejected ${String(n)}.`, 'rejected', null);
    rig.session('a', ['one']);
    await rig.learner.run();
    const sent = rig.script.inputs[0]?.lessons ?? [];
    expect(sent.filter((lesson) => lesson.rejected)).toHaveLength(5);
    expect(sent.filter((lesson) => !lesson.rejected)).toHaveLength(60);
    expect(rig.store.list().filter((lesson) => lesson.status === 'watching')).toHaveLength(60);
    expect(rig.store.get(kept.id)).not.toBeNull();
    expect(rig.store.list().some((lesson) => lesson.text === 'Lesson 0.')).toBe(false);
  });

  it('never runs twice at once', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    const first = rig.learner.run();
    expect(rig.learner.running).toBe(true);
    expect(await rig.learner.run()).toBeNull();
    expect(rig.learner.trigger()).toBe(false);
    await first;
    expect(rig.learner.running).toBe(false);
  });

  it('survives a restart: the store keeps the lessons and the watermark', async () => {
    const root = tempDir();
    const rig = learnRig(root);
    rig.session('a', ['one']);
    rig.script.says.set('one', { match: 'new', wording: 'Rule one.' });
    await rig.learner.run();
    const again = learnRig(root);
    expect(again.store.list()).toHaveLength(1);
    expect(again.store.watermark).toBe(T0);
    expect(again.store.lastRun?.ok).toBe(true);
  });
});

describe('the schedule', () => {
  const at = (hour: number, day = 0): number => new Date(2026, 10, 24 + day, hour, 30).getTime();

  it('never starts the first run: that is by hand', async () => {
    const rig = learnRig(tempDir());
    rig.clock.t = at(7);
    expect(await rig.learner.tick()).toBe(false);
    expect(rig.store.lastRun).toBeNull();
    expect(rig.script.inputs).toEqual([]);
  });

  it('runs after the hour of the day, and not again within 20 hours', async () => {
    const rig = learnRig(tempDir());
    rig.clock.t = at(0, -1);
    await rig.learner.run();
    rig.clock.t = at(5);
    expect(await rig.learner.tick()).toBe(false);
    rig.clock.t = at(7);
    expect(await rig.learner.tick()).toBe(true);
    rig.clock.t = at(23);
    expect(await rig.learner.tick()).toBe(false);
    rig.clock.t = at(5, 1);
    expect(await rig.learner.tick()).toBe(false);
    rig.clock.t = at(7, 1);
    expect(await rig.learner.tick()).toBe(true);
  });

  it('tries again the next day after a failure', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.fail = 'timeout';
    rig.clock.t = at(7);
    await rig.learner.run();
    rig.clock.t = at(12);
    expect(await rig.learner.tick()).toBe(false);
    rig.clock.t = at(7, 1);
    expect(await rig.learner.tick()).toBe(true);
  });
});

describe('not a rule and merge into', () => {
  async function proposed() {
    const rig = learnRig(tempDir());
    rig.glossary.put({ ...rule, scope: ['Backend/x'] }, 'meet');
    rig.session('a', ['one']);
    rig.script.says.set('one', { match: 'new', wording: WORDING, standing: true });
    await rig.learner.run();
    return { rig, lesson: rig.store.list().find((item) => item.text === WORDING)! };
  }

  it('rejects a lesson that has no proposal yet', async () => {
    const rig = learnRig(tempDir());
    const lesson = rig.store.create('Rule.', 'watching', null);
    expect(rig.learner.reject(lesson.id).status).toBe('rejected');
    expect(rig.ledger.query({ event: 'learn.rejected' })).toHaveLength(1);
    expect(() => rig.learner.reject(lesson.id)).toThrow(LessonError);
    expect(() => rig.learner.reject('nope')).toThrow('not found');
  });

  it('restores a rejected lesson to watching, and refuses one that is not rejected', async () => {
    const rig = learnRig(tempDir());
    const lesson = rig.store.create('Rule.', 'watching', null);
    expect(() => rig.learner.restore(lesson.id)).toThrow(LessonError);
    rig.learner.reject(lesson.id);
    expect(rig.learner.restore(lesson.id)).toMatchObject({ status: 'watching', slug: null, proposal: null });
    expect(rig.ledger.query({ event: 'learn.restored' })).toHaveLength(1);
    expect(() => rig.learner.restore('nope')).toThrow('not found');
  });

  it('rejects a lesson and drops its open proposal', async () => {
    const { rig, lesson } = await proposed();
    rig.learner.reject(lesson.id);
    expect(rig.glossary.proposals()).toEqual([]);
    expect(rig.store.get(lesson.id)).toMatchObject({ status: 'rejected', proposal: null });
  });

  it('turns the proposal into one on an existing rule, and approving it updates that rule', async () => {
    const { rig, lesson } = await proposed();
    const merged = rig.learner.merge(lesson.id, 'commit-style');
    expect(rig.glossary.proposals()).toHaveLength(1);
    expect(merged).toMatchObject({ slug: 'commit-style', lesson: lesson.id, meaning: `Commit messages are short. ${WORDING}` });
    expect(merged.scope).toEqual(['Backend/x']);
    expect(rig.store.get(lesson.id)).toMatchObject({ status: 'proposed', slug: 'commit-style', proposal: merged.file });
    rig.clock.t += 1000;
    rig.glossary.approve(merged.file, null, 'meet');
    expect(rig.store.get(lesson.id)).toMatchObject({ status: 'approved', slug: 'commit-style' });
    expect(rig.glossary.get('commit-style')?.meaning).toContain('Never add a Co-Authored-By');
  });

  it('refuses to merge into a rule that does not exist', async () => {
    const { rig, lesson } = await proposed();
    expect(() => rig.learner.merge(lesson.id, 'nope')).toThrow('no glossary entry');
    expect(rig.store.get(lesson.id)?.status).toBe('proposed');
  });
});

describe('secrets in what is stored', () => {
  it('stores no quote that holds a key cut free of the dotted name it sat in', async () => {
    const rig = learnRig(tempDir());
    const key = 'Abc123Abc123Abc123Abc123';
    const text = `${'w '.repeat(87)}${key}.example`;
    rig.session('a', [text]);
    rig.script.says.set(text, { match: 'new', wording: WORDING });
    await rig.learner.run();
    expect(rig.store.list()[0]?.observations[0]?.quote).toBe('');
  });
});

describe('expiry', () => {
  it('keeps an old lesson that is ready to propose, or was stated as standing, while it waits for a free slot', async () => {
    const rig = learnRig(tempDir(), { maxOpenProposals: 0 });
    const old = (text: string, standing: boolean) => {
      const lesson = rig.store.create(text, 'watching', null);
      rig.store.observe(lesson.id, { at: T0 - 40 * DAY, sessionId: 's', repo: null, source: 'prompt', ref: text, quote: '', standing, contradicts: false });
      return lesson;
    };
    const standing = old('Always x.', true);
    const plain = old('Maybe y.', false);
    await rig.learner.run();
    expect(rig.store.get(standing.id)).not.toBeNull();
    expect(rig.store.get(plain.id)).toBeNull();
  });
});

describe('scope', () => {
  function workspace() {
    const root = tempDir();
    mkdirSync(join(root, 'ws', 'meet-taskmaster', '.git'), { recursive: true });
    mkdirSync(join(root, 'ws', 'Backend', 'x', '.git'), { recursive: true });
    symlinkSync(join(root, 'ws', 'meet-taskmaster'), join(root, 'ws', 'meet-workbus'));
    return { ws: join(root, 'ws'), names: repoNames(join(root, 'ws')) };
  }
  const lessonWith = (observations: { repo: string | null; source?: 'prompt' | 'memory'; ref?: string; sessionId?: string | null }[]) => ({
    id: 'L', text: 't', kind: 'rule' as const, status: 'watching' as const, slug: null, proposal: null, proposedAt: null, createdAt: 0, updatedAt: 0,
    observations: observations.map((o, i) => ({ at: 0, sessionId: o.sessionId === undefined ? `s${String(i)}` : o.sessionId, repo: o.repo, source: o.source ?? 'prompt', ref: o.ref ?? `r${String(i)}`, quote: '', standing: false, contradicts: false })),
  });

  it('counts the two names of one repo as one, and keeps the workspace root as it is', () => {
    const { names } = workspace();
    expect(scopeOf(lessonWith([{ repo: 'meet-workbus' }, { repo: 'meet-taskmaster' }]), names)).toEqual(['meet-taskmaster']);
    expect(scopeOf(lessonWith([{ repo: 'meet-workbus/.claude/worktrees/w' }, { repo: '.' }]), names)).toEqual(['.', 'meet-taskmaster']);
    expect(scopeOf(lessonWith([{ repo: '.' }]), names)).toEqual(['.']);
    expect(scopeOf(lessonWith([{ repo: 'meet-workbus' }, { repo: 'Backend/x' }]), names)).toEqual(['*']);
  });

  it('maps a memory project folder to its repo, and scopes what maps nowhere to the root, never wider', () => {
    const { ws, names } = workspace();
    const folder = (path: string) => join('/home/u/.claude/projects', path.replace(/[^A-Za-z0-9]/g, '-'), 'memory', 'm.md');
    const mapped = lessonWith([{ repo: null, source: 'memory', ref: folder(join(ws, 'meet-taskmaster')), sessionId: null }, { repo: 'Backend/x' }]);
    expect(scopeOf(mapped, names)).toEqual(['*']);
    const worktree = lessonWith([{ repo: null, source: 'memory', ref: folder(join(ws, 'meet-taskmaster', '.claude', 'worktrees', 'w')), sessionId: null }]);
    expect(scopeOf(worktree, names)).toEqual(['meet-taskmaster']);
    const nowhere = lessonWith([{ repo: null, source: 'memory', ref: folder('/tmp/a'), sessionId: null }, { repo: null, source: 'memory', ref: folder('/tmp/b'), sessionId: null }]);
    expect(scopeOf(nowhere, names)).toEqual(['.']);
    expect(scopeOf(lessonWith([{ repo: '/elsewhere/repo' }]), names)).toEqual(['.']);
  });

  it('merges into one scope that holds * alone', async () => {
    const rig = learnRig(tempDir());
    rig.glossary.put({ ...rule, scope: ['Backend/x'] }, 'meet');
    rig.session('a', ['one'], 'Frontend/y');
    rig.session('b', ['two'], 'Backend/x');
    rig.script.says.set('one', { match: 'new', wording: WORDING });
    rig.script.says.set('two', { match: 'new', wording: WORDING });
    await rig.learner.run();
    const lesson = rig.store.list().find((item) => item.text === WORDING)!;
    expect(rig.learner.merge(lesson.id, 'commit-style').scope).toEqual(['*']);
  });
});

describe('progress and stopping', () => {
  it('keeps the watermark of the batches that were done, so judged task prompts are not sent again', async () => {
    const rig = learnRig(tempDir(), { batchSize: 1 });
    const [one] = rig.session('a', ['one', 'two']);
    rig.script.fail = 'timeout';
    rig.script.failOnCall = 2;
    expect((await rig.learner.run())?.ok).toBe(false);
    expect(rig.store.watermark).toBe(one?.at);
    rig.script.fail = null;
    rig.clock.t += DAY;
    await rig.learner.run();
    expect(rig.script.inputs.at(-1)?.candidates.map((candidate) => candidate.text)).toEqual(['two']);
  });

  it('reads the candidates in time order, whatever order the ledger has them', async () => {
    const rig = learnRig(tempDir(), { batchSize: 1 });
    rig.session('late', ['later'], 'Backend/x', T0 - DAY / 2);
    rig.session('early', ['earlier'], 'Backend/x', T0 - DAY);
    await rig.learner.run();
    expect(rig.script.inputs.map((input) => input.candidates[0]?.text)).toEqual(['earlier', 'later']);
  });

  it('stop() ends a running call with a fixed reason and lets the next run start', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.hang = true;
    const running = rig.learner.run();
    await vi.waitFor(() => expect(rig.script.inputs).toHaveLength(1));
    rig.learner.stop();
    expect(await running).toMatchObject({ ok: false, reason: 'stopped' });
    expect(rig.learner.running).toBe(false);
  });
});

describe('a run that cannot finish', () => {
  it('gives ok false with a fixed reason when proposing throws, and is not stuck', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.says.set('one', { match: 'new', wording: WORDING, standing: true });
    vi.spyOn(rig.glossary, 'propose').mockImplementation(() => { throw new Error('disk said sk-secret'); });
    const ran = await rig.learner.run();
    expect(ran).toMatchObject({ ok: false, reason: 'failed' });
    expect(JSON.stringify(rig.ledger.query({ event: 'learn.ran' }))).not.toContain('sk-secret');
    expect(rig.learner.running).toBe(false);
    expect(await rig.learner.run()).not.toBeNull();
  });

  it('is not stuck when saving the run throws', async () => {
    const rig = learnRig(tempDir());
    vi.spyOn(rig.store, 'finish').mockImplementation(() => { throw new Error('read-only'); });
    expect(await rig.learner.run()).toMatchObject({ ok: false, reason: 'failed' });
    expect(rig.learner.running).toBe(false);
  });

  it('shows "failed" for an error whose text is not one of the fixed reasons', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.fail = 'spawn claude ENOENT sk-secret';
    expect(await rig.learner.run()).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('logs a rejected timer call instead of leaving it unhandled', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const rig = learnRig(tempDir());
      vi.spyOn(rig.learner, 'tick').mockRejectedValue(new Error('boom sk-secret'));
      rig.learner.start();
      await vi.advanceTimersByTimeAsync(61_000);
      rig.learner.stop();
      expect(log).toHaveBeenCalledWith('taskmaster: the learner failed: failed');
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });
});

describe('the lock', () => {
  it('holds run.lock for the pass, and does not run beside a live holder', async () => {
    const rig = learnRig(tempDir(), { lock: true });
    const file = join(rig.root, 'learn', 'run.lock');
    rig.session('a', ['one']);
    const running = rig.learner.run();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ pid: process.pid, started: expect.any(Number) });
    await running;
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, JSON.stringify({ pid: process.ppid, started: 1 }));
    expect(await rig.learner.run()).toBeNull();
    expect(rig.script.inputs).toHaveLength(1);
    writeFileSync(file, JSON.stringify({ pid: 2_000_000_000, started: 1 }));
    expect(await rig.learner.run()).not.toBeNull();
    rmSync(file, { force: true });
  });
});

describe('what Meet decided', () => {
  it('sets the lesson back to watching when its proposal file was removed and nothing was decided', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.says.set('one', { match: 'new', wording: WORDING, standing: true });
    await rig.learner.run();
    const [proposal] = rig.glossary.proposals();
    rmSync(join(rig.root, 'glossary', 'proposals', proposal?.file as string));
    rig.glossary.reload();
    expect(rig.store.list()[0]).toMatchObject({ status: 'watching', proposal: null });
  });

  it('reads a rejection from the ledger, not from the time an entry of that slug was written', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.says.set('one', { match: 'new', wording: WORDING, standing: true });
    await rig.learner.run();
    const [proposal] = rig.glossary.proposals();
    rig.clock.t += 1000;
    rig.glossary.put({ ...rule, slug: proposal?.slug as string }, 'meet');
    rig.glossary.reject(proposal?.file as string, 'meet', null);
    expect(rig.store.list()[0]).toMatchObject({ status: 'rejected', proposal: null });
  });

  it('finds an approval made while the server was off in the ledger', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['one']);
    rig.script.says.set('one', { match: 'new', wording: WORDING, standing: true });
    await rig.learner.run();
    const [proposal] = rig.glossary.proposals();
    const lesson = rig.store.list()[0]!;
    rig.store.patch(lesson.id, { status: 'watching' });
    rig.glossary.approve(proposal?.file as string, null, 'meet');
    rig.store.patch(lesson.id, { status: 'proposed' });
    rig.glossary.reload();
    rig.glossary.put({ ...rule, slug: 'other' }, 'meet');
    expect(rig.store.get(lesson.id)).toMatchObject({ status: 'approved', slug: proposal?.slug });
  });
});
