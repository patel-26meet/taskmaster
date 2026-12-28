import { describe, expect, it } from 'vitest';
import { collect } from '../../src/learn/collect';
import { useTempDirs } from '../helpers/temp';
import { DAY, T0, learnRig } from './rig';

const tempDir = useTempDirs('taskmaster-learn-collect-');

const feedback = (body: string) => `---\nname: x\ndescription: "short description"\nmetadata:\n  type: feedback\n---\n\n${body}\n`;

async function candidates(rig: ReturnType<typeof learnRig>, since = 0) {
  return collect({ ledger: rig.ledger, claudeHome: rig.claudeHome, since });
}

describe('collect', () => {
  it('leaves out the first prompt of a session, long prompts, harness text and secret-like text', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['use rebase', 'x'.repeat(601), '<command-name>/clear</command-name>', 'the token = abc123', '  ']);
    const out = await candidates(rig);
    expect(out.map((candidate) => candidate.text)).toEqual(['use rebase']);
    expect(out[0]).toMatchObject({ source: 'prompt', sessionId: 'a', repo: 'Backend/x', tail: null });
  });

  it('keeps a prompt of exactly 600 characters and cuts a worktree off the repo', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['y'.repeat(600)], 'Backend/x/.claude/worktrees/feat-1');
    const out = await candidates(rig);
    expect(out).toHaveLength(1);
    expect(out[0]?.repo).toBe('Backend/x');
  });

  it('adds the last 600 characters of what the assistant said just before, and only from the same session', async () => {
    const rig = learnRig(tempDir());
    const [prompt] = rig.session('a', ['no, squash them']);
    rig.row('hook.Stop', 'a', T0 - DAY + 30_000, { last_assistant_message: 'old' });
    rig.row('hook.Stop', 'a', T0 - DAY + 50_000, { last_assistant_message: `${'z'.repeat(700)}END` });
    rig.row('hook.Stop', 'a', T0 - DAY + 90_000, { last_assistant_message: 'after the prompt' });
    rig.row('hook.Stop', 'b', T0 - DAY + 55_000, { last_assistant_message: 'other session' });
    const out = await candidates(rig);
    expect(out).toHaveLength(1);
    expect(out[0]?.ref).toBe(prompt?.id);
    expect(out[0]?.tail).toHaveLength(600);
    expect(out[0]?.tail?.endsWith('END')).toBe(true);
  });

  it('does not send an assistant tail that looks like a secret', async () => {
    const rig = learnRig(tempDir());
    rig.session('a', ['use rebase']);
    rig.row('hook.Stop', 'a', T0 - DAY + 50_000, { last_assistant_message: 'key sk-abc' });
    expect((await candidates(rig))[0]?.tail).toBeNull();
  });

  it('takes a deny message and the feedback of a rejected plan, not an approval or a secret', async () => {
    const rig = learnRig(tempDir());
    rig.row('decision.answered', 'a', T0, { id: '1', answer: { kind: 'permission', behavior: 'deny', message: 'do not push' }, by: 'inbox', waitedMs: 1 });
    rig.row('decision.answered', 'a', T0 + 1, { id: '2', answer: { kind: 'permission', behavior: 'allow' }, by: 'inbox', waitedMs: 1 });
    rig.row('decision.answered', 'a', T0 + 2, { id: '3', answer: { kind: 'plan', approve: false, feedback: 'split it in two' }, by: 'inbox', waitedMs: 1 });
    rig.row('decision.answered', 'a', T0 + 3, { id: '4', answer: { kind: 'plan', approve: true }, by: 'inbox', waitedMs: 1 });
    rig.row('decision.answered', 'a', T0 + 4, { id: '5', answer: { kind: 'permission', behavior: 'deny', message: 'ghp_abc' }, by: 'inbox', waitedMs: 1 });
    const out = await candidates(rig);
    expect(out.map((candidate) => [candidate.source, candidate.text])).toEqual([['deny', 'do not push'], ['plan', 'split it in two']]);
  });

  it('takes only feedback memory files that changed since the watermark, and not secret ones', async () => {
    const rig = learnRig(tempDir());
    rig.memory('proj-a', 'new.md', feedback('Never add trailers.'), T0);
    rig.memory('proj-a', 'old.md', feedback('Old one.'), T0 - 10 * DAY);
    rig.memory('proj-a', 'user.md', '---\nname: u\nmetadata:\n  type: user\n---\n\nHe likes tea.\n', T0);
    rig.memory('proj-b', 'secret.md', feedback('key sk-abc'), T0);
    const out = await candidates(rig, T0 - DAY);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ source: 'memory', sessionId: null, text: 'short description Never add trailers.' });
  });

  it('reads only what is newer than the watermark and skips refs that are already observed', async () => {
    const rig = learnRig(tempDir());
    const [one, two] = rig.session('a', ['first follow-up', 'second follow-up'], 'Backend/x', T0 - 3 * DAY);
    const since = (one?.at ?? 0) + 1;
    expect((await candidates(rig, since)).map((candidate) => candidate.ref)).toEqual([two?.id]);
    const out = await collect({ ledger: rig.ledger, claudeHome: rig.claudeHome, since: 0, skip: (ref) => ref === one?.id });
    expect(out.map((candidate) => candidate.ref)).toEqual([two?.id]);
  });

  it('drops a bare key in a prompt, a tail, a deny message, plan feedback and a memory file', async () => {
    const key = 'aB3dEfGh1jKlMnOpQrStUvWxYz4567AbCdEfGh89';
    const rig = learnRig(tempDir());
    rig.session('a', [`use ${key} here`, 'use rebase']);
    rig.row('hook.Stop', 'a', T0 - DAY + 50_000, { last_assistant_message: `I set ${key}` });
    rig.row('decision.answered', 'a', T0, { id: '1', answer: { kind: 'permission', behavior: 'deny', message: `no ${key}` }, by: 'inbox', waitedMs: 1 });
    rig.row('decision.answered', 'a', T0 + 1, { id: '2', answer: { kind: 'plan', approve: false, feedback: `Bearer ${key}` }, by: 'inbox', waitedMs: 1 });
    rig.memory('proj-a', 'k.md', feedback(`Use ${key}.`), T0);
    const out = await candidates(rig);
    expect(out.map((candidate) => candidate.text)).toEqual(['use rebase']);
    expect(out[0]?.tail).toBeNull();
  });
});
