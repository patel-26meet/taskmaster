import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Dispatch, KbIndex, LedgerRow, TicketDetail } from '@taskmaster/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Exec } from '../../src/dispatch/exec';
import { candidates, codeEvidence, pastWork, repoHistory, repoOfPath, repoPairs, ticketKeys, ticketRepoMap } from '../../src/dispatch/suggest-evidence';
import { RepoSuggester } from '../../src/dispatch/suggester';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-suggest-');
const REPOS = ['Backend/apisvc', 'Frontend/webapp', 'Backend/charts', 'Backend/jobs'].map((repo) => ({ repo, dir: `/w/${repo}` }));
const ok = (stdout: string) => ({ stdout, stderr: '', code: 0 });

// A fake git: per repo, its log subjects, branch names and the words its files hold.
function fakeGit(world: Record<string, { log?: string[]; refs?: string[]; words?: string[]; files?: string[] }>): ReturnType<typeof vi.fn<Exec>> {
  return vi.fn<Exec>(async (_file, args, opts) => {
    const repo = world[opts.cwd.replace('/w/', '')] ?? {};
    if (args[0] === 'log') return ok((repo.log ?? []).join('\n'));
    if (args[0] === 'for-each-ref') return ok((repo.refs ?? []).join('\n'));
    if (args[0] === 'ls-files') return ok((repo.files ?? []).filter((f) => args.some((a) => a.endsWith(`/${f.slice(f.lastIndexOf('/') + 1)}`))).join('\n'));
    if (args[0] === 'grep') {
      const wanted = args.flatMap((a, i) => (args[i - 1] === '-e' ? [a] : []));
      const fold = args.includes('-i');
      return ok((repo.words ?? []).filter((w) => wanted.some((x) => (fold ? x.toLowerCase() === w.toLowerCase() : x === w))).join('\n'));
    }
    return { stdout: '', stderr: 'unexpected', code: 1 };
  });
}

const detail = (key: string, over: Partial<TicketDetail> = {}): TicketDetail => ({
  key, type: 'Task', summary: '', status: 'To Do', assignee: null, mine: true, epic: null, subtasks: [], description: '', descriptionDoc: null, parent: null, url: '', ...over,
});

function rig(world: Parameters<typeof fakeGit>[0], tickets: Record<string, TicketDetail> = {}, dispatches: Partial<Dispatch>[] = []) {
  const exec = fakeGit(world);
  const clock = { t: 1_000_000 };
  const detailOf = vi.fn(async (key: string) => tickets[key] ?? Promise.reject(new Error('no such ticket')));
  const suggester = new RepoSuggester({
    exec, repos: () => REPOS, glossary: { list: () => [] }, kb: { index: (): KbIndex => ({ v: 1, builtAt: 0, notes: [] }) },
    dispatches: { list: () => dispatches.map((d) => ({ title: null, brief: '', extraRepos: [], ticket: null, ...d }) as Dispatch) },
    tickets: { detail: detailOf }, now: () => clock.t,
  });
  return { suggester, exec, clock, detailOf, calls: (sub: string) => exec.mock.calls.filter(([, args]) => args[0] === sub).length };
}

describe('evidence', () => {
  it('marks a repo whose .git is a file as a linked worktree', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'main', '.git'), { recursive: true });
    mkdirSync(join(dir, 'linked'));
    writeFileSync(join(dir, 'linked', '.git'), 'gitdir: elsewhere');
    expect(candidates(['main', 'linked', 'gone'].map((repo) => ({ repo, dir: join(dir, repo) }))).map((r) => r.linked)).toEqual([false, true, false]);
  });

  it('maps a worktree path to the repo it was cut from, and a folder that is no repo to nothing', () => {
    const names = REPOS.map((r) => r.repo);
    expect(repoOfPath('Frontend/webapp/.claude/worktrees/feat-x', names)).toBe('Frontend/webapp');
    expect(repoOfPath('Backend', names)).toBeNull();
    expect(repoOfPath(null, names)).toBeNull();
  });

  it('reads ticket keys whole: AS-6570 is never AS-657', () => {
    expect(ticketKeys('feat/as-657-x, AS-6570 and XAS-12')).toEqual(['AS-657', 'AS-6570']);
  });

  it('turns dispatches and typed prompts into past work, skipping harness text and unknown repos', () => {
    const d = { title: 'Fix it', brief: 'do the thing', repo: 'Backend/apisvc', extraRepos: [{ repo: 'Frontend/webapp' }] } as Dispatch;
    const row = (repo: string, text: string): LedgerRow => ({ repo, payload: { text } }) as unknown as LedgerRow;
    expect(pastWork([d], [row('Backend/jobs/.claude/worktrees/w', 'retry the job'), row('Backend/jobs', '<task-notification>x'), row('elsewhere', 'hi')], REPOS.map((r) => r.repo))).toEqual([
      { repos: ['Backend/apisvc', 'Frontend/webapp'], text: 'Fix it\ndo the thing' },
      { repos: ['Backend/jobs'], text: 'retry the job' },
    ]);
  });

  it('reads commit subjects and branch names as past work, without merges, and maps tickets and repo pairs from them', async () => {
    const history = await repoHistory(fakeGit({
      'Backend/apisvc': { log: ['AS-1 add find task', 'Merged in feat/x (pull request #3)'], refs: ['origin/feat/as-2-outbox'] },
      'Frontend/webapp': { log: ['AS-1 find task button'] },
    }), REPOS);
    expect(history.map((h) => `${h.repos.join()}: ${h.text}`).sort()).toEqual(['Backend/apisvc: AS-1 add find task', 'Backend/apisvc: feat/as-2-outbox', 'Frontend/webapp: AS-1 find task button']);
    const tickets = ticketRepoMap(history);
    expect(tickets.get('AS-1')?.sort()).toEqual(['Backend/apisvc', 'Frontend/webapp']);
    expect(tickets.get('AS-2')).toEqual(['Backend/apisvc']);
    expect(repoPairs(tickets).get('Backend/apisvc')?.get('Frontend/webapp')).toBe(0.5);
    expect(repoPairs(tickets).get('Frontend/webapp')?.get('Backend/apisvc')).toBe(1);
  });

  it('finds identifiers by exact case, plain words in any case, files by name; a term most repos have says nothing', async () => {
    const exec = fakeGit({
      'Backend/apisvc': { words: ['find_task', 'common_id'], files: ['src/outbox.go'] },
      'Frontend/webapp': { words: ['FIND_TASK', 'Shipmentmap', 'common_id'] },
      'Backend/charts': { words: ['common_id'] },
    });
    const found = await codeEvidence(exec, REPOS, ['find_task', 'shipmentmap', 'common_id', 'outbox.go', 'ab_cd']);
    expect([...found].sort()).toEqual([['find_task', ['Backend/apisvc']], ['outbox.go', ['Backend/apisvc']], ['shipmentmap', ['Frontend/webapp']]]);
  });
});

describe('RepoSuggester', () => {
  it('suggests the repo whose code has the identifiers of the brief', async () => {
    const { suggester } = rig({ 'Backend/apisvc': { words: ['find_task_v2', 'claim_replica'] } });
    const out = await suggester.suggest({ title: '', brief: 'find_task_v2 should call claim_replica once' });
    expect(out.picks).toEqual(['Backend/apisvc']);
    expect(out.ranked[0]?.why).toEqual(['code has find_task_v2, claim_replica']);
  });

  it('reads the ticket named in the title: its text, where it ran, and its parent and siblings', async () => {
    const world = { 'Backend/jobs': { log: ['AS-10 admission groundwork', 'AS-11 slice one', 'AS-20 a', 'AS-21 b', 'AS-22 c'] }, 'Backend/charts': { log: ['AS-11 beat singleton'] } };
    const tickets = {
      'AS-12': detail('AS-12', { summary: 'Slice 2: waiters', parent: { key: 'AS-10', type: 'Task' } }),
      'AS-10': detail('AS-10', { summary: 'Admission semaphore', description: 'all of it in jobs', subtasks: ['AS-11', 'AS-12'].map((key) => ({ key, summary: '', status: '' })) }),
    };
    const { suggester } = rig(world, tickets);
    const out = await suggester.suggest({ title: 'AS-12 Slice 2: waiters', brief: 'Use the as-planning skill on AS-12.' });
    expect(out.picks).toEqual(['Backend/jobs']);
    expect(out.ranked.map((r) => [r.repo, r.why])).toEqual([
      ['Backend/jobs', ['its parent or sibling tickets ran here', 'named in the parent ticket']],
      ['Backend/charts', ['its parent or sibling tickets ran here']],
    ]);
  });

  it('puts the repos a ticket was dispatched to before first, worktree paths included', async () => {
    const { suggester } = rig({}, { 'AS-7': detail('AS-7') }, [{ ticket: 'AS-7', repo: 'Frontend/webapp', extraRepos: [{ repo: 'Backend/apisvc' }] as Dispatch['extraRepos'] }]);
    expect((await suggester.suggest({ ticket: 'AS-7' })).picks).toEqual(['Backend/apisvc', 'Frontend/webapp']);
  });

  it('still answers when Jira fails, from the text alone', async () => {
    const { suggester, detailOf } = rig({});
    expect((await suggester.suggest({ title: 'AS-99 fix the webapp login', brief: '' })).picks).toEqual(['Frontend/webapp']);
    expect(detailOf).toHaveBeenCalledWith('AS-99');
  });

  it('reads git history once in ten minutes, a ticket once in five, and the same request once in thirty seconds', async () => {
    const { suggester, clock, calls, detailOf } = rig({}, { 'AS-7': detail('AS-7') });
    await suggester.suggest({ ticket: 'AS-7', brief: 'a' });
    await suggester.suggest({ ticket: 'AS-7', brief: 'a' });
    await suggester.suggest({ ticket: 'AS-7', brief: 'b' });
    expect([calls('log'), detailOf.mock.calls.length]).toEqual([REPOS.length, 1]);
    clock.t += 5 * 60_000;
    await suggester.suggest({ ticket: 'AS-7', brief: 'a' });
    expect([calls('log'), detailOf.mock.calls.length]).toEqual([REPOS.length, 2]);
    clock.t += 5 * 60_000;
    await suggester.suggest({ ticket: 'AS-7', brief: 'c' });
    expect(calls('log')).toBe(REPOS.length * 2);
  });
});
