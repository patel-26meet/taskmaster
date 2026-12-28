import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SessionSummary, SubagentSummary } from '@taskmaster/shared';
import type { MockInstance } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { promoteStart } from '../../src/store/hooks';
import { blankSummary, newHookState } from '../../src/store/summary';
import type { Harness } from '../helpers/sessions';
import { HOUR, MINUTE, REPO_DIR, SID, T0, agent, agentCallRow, agentResultRow, harness, hook, iso, jsonl, promptRow, tempDir, transcriptPathFor } from '../helpers/sessions';

// ---------------------------------------------------------------------------------------------------------------------
// Ruling R57: a SubagentStop alone makes no subagent
// ---------------------------------------------------------------------------------------------------------------------

// Claude Code ends short agents of its own that never start in a way the board can see: the SubagentStop has an empty agent_type, names a
// transcript that is not on disk (it reports a line such as "Reading the retry code" as its last message), and nothing came before it: no
// SubagentStart, no Agent call in the parent transcript, no meta file. 339 of the 365 agents that have a SubagentStart or a SubagentStop row in
// the ledger of one machine were of this kind, and each was a row on the board of type "unknown", with no model, no effort and a start that is
// its finish, at the top of the panel. A subagent is there when a SubagentStart that tells a type or a tool event of its own says so, or when
// the parent transcript lists it; a SubagentStop finishes the one that is there and makes none. The ledger still holds every Stop in full (the
// route writes it before the store hears of it: api/hooks.test.ts).

const OTHER = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';

let errors: MockInstance<typeof console.error>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

/** Where Claude Code keeps the transcript of subagent `agentId` of the session SID: the directory is made, the file is not. */
function ownPath(h: Harness, agentId: string): string {
  const dir = join(dirname(transcriptPathFor(h.claudeHome, SID)), SID, 'subagents');
  mkdirSync(dir, { recursive: true });
  return join(dir, `agent-${agentId}.jsonl`);
}

/** A row of a subagent's own transcript: the exact model id and the effort of the subagent are read from the last one. */
const ownRow = (at: number): object => ({
  type: 'assistant',
  isSidechain: true,
  timestamp: iso(at),
  message: { id: `msg_${String(at)}`, model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'Reading the retry code' }], usage: { input_tokens: 10 } },
  effort: 'medium',
});

/** The parent transcript, with one Agent call, `toolu_A`, and the row of its result, which says that the agent `agentId` was launched: the call is done, and it names the agent. */
function listAgent(h: Harness, agentId = 'a1'): void {
  writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('go', T0), agentCallRow('toolu_A', T0 + 1000, 'u2'), agentResultRow('toolu_A', T0 + 2000, { status: 'async_launched', agentId })));
}

const subagentsOf = (h: Harness): SubagentSummary[] => h.store.get(SID)?.subagents ?? [];

/** A subagent as the transcript lists it, finished: the real one of these tests. */
const subagent = (over: Partial<SubagentSummary> = {}): SubagentSummary => ({
  toolUseId: 'toolu_1',
  agentId: 'a1',
  type: 'researcher',
  description: 'Survey',
  model: 'claude-sonnet-5-5',
  effort: 'high',
  tokens: null,
  status: 'done',
  activity: null,
  startedAt: T0 - 2 * HOUR,
  finishedAt: T0 - HOUR,
  transcriptPath: null,
  transcriptBytes: null,
  ...over,
});

/** What the store of an earlier version kept of an agent that only a SubagentStop had made: it began and ended when the Stop came, and its transcript was never there. */
const phantom = (agentId: string, at: number, over: Partial<SubagentSummary> = {}): SubagentSummary =>
  subagent({ toolUseId: `hook:${agentId}`, agentId, type: 'unknown', description: '', model: null, effort: null, startedAt: at, finishedAt: at, transcriptPath: `/not/on/disk/agent-${agentId}.jsonl`, transcriptBytes: 0, ...over });

/** A summary as the store writes it to data/sessions/, with these subagents. */
const savedWith = (subagents: SubagentSummary[], sessionId = SID): SessionSummary => ({
  ...blankSummary(sessionId),
  name: 'saved-name',
  cwd: REPO_DIR,
  repo: 'Backend/storefront-server',
  startedAt: T0 - 3 * HOUR,
  updatedAt: T0 - 2 * HOUR,
  subagents,
});

function writeSaved(dataDir: string, summary: SessionSummary): void {
  mkdirSync(join(dataDir, 'sessions'), { recursive: true });
  writeFileSync(join(dataDir, 'sessions', `${summary.sessionId}.json`), JSON.stringify(summary));
}

// ---------------------------------------------------------------------------------------------------------------------
// The SubagentStop
// ---------------------------------------------------------------------------------------------------------------------

describe('SessionStore: a SubagentStop for an agent that nothing else shows (ruling R57)', () => {
  it('makes no subagent: no type, a transcript that is not on disk, no start, no Agent call', () => {
    const h = harness();

    h.store.applyHook(hook('SubagentStop', { agent_id: 'a9', agent_type: '', agent_transcript_path: ownPath(h, 'a9'), last_assistant_message: 'Reading the retry code' }, T0 + 3000));

    expect(h.store.get(SID)).toBeDefined();   // the event was heard: the session is there
    expect(subagentsOf(h)).toEqual([]);
  });

  it.each([['no type', ''], ['a type', 'reviewer']])('makes none whether it names %s: a type is no proof that there was an agent', (_name, type) => {
    const h = harness();

    h.store.applyHook(hook('SubagentStop', { agent_id: 'a9', agent_type: type, agent_transcript_path: ownPath(h, 'a9') }, T0 + 3000));

    expect(subagentsOf(h)).toEqual([]);
  });

  it('makes none either when the transcript it names is on disk, if no start was remembered for the agent: a Stop alone does not show an agent', () => {
    const h = harness();
    const own = ownPath(h, 'a9');
    writeFileSync(own, jsonl(ownRow(T0)));

    h.store.applyHook(hook('SubagentStop', { agent_id: 'a9', agent_type: '', agent_transcript_path: own }, T0 + 3000));

    expect(subagentsOf(h)).toEqual([]);
  });

  it('leaves the subagents there are as they are', () => {
    const h = harness();
    h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }, T0));
    const before = subagentsOf(h);

    h.store.applyHook(hook('SubagentStop', { agent_id: 'a9', agent_type: '' }, T0 + 3000));

    expect(subagentsOf(h)).toEqual(before);
    expect(subagentsOf(h)).toMatchObject([{ agentId: 'a1', status: 'running' }]);
  });

  it('shows one subagent for the events of one real agent among a run of short agents of Claude Code\'s own (the shape of the real ledger)', () => {
    const h = harness();
    const real = 'a2475dbdd3792ab45';
    writeFileSync(ownPath(h, real), jsonl(ownRow(T0 + 1)));

    h.store.applyHook(hook('SubagentStart', { agent_id: real, agent_type: 'general-purpose' }, T0));
    ['a15ce47604c3d4008', 'aaad769c6d641055d', 'a4b918473f807950c'].forEach((id, index) => {
      h.store.applyHook(hook('SubagentStop', { agent_id: id, agent_type: '', agent_transcript_path: ownPath(h, id), last_assistant_message: 'Reading subagent tests' }, T0 + 1000 * (index + 1)));
    });
    h.store.applyHook(hook('SubagentStop', { agent_id: real, agent_type: 'general-purpose', agent_transcript_path: ownPath(h, real) }, T0 + 9000));

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: `hook:${real}`, agentId: real, type: 'general-purpose', status: 'done', startedAt: T0, finishedAt: T0 + 9000 }]);
  });

  describe('finishes the subagent that is there', () => {
    it('one that the parent transcript lists by the agent id its result row gives, when no start was seen', async () => {
      const h = harness({ agents: [agent(SID)] });
      listAgent(h);
      await h.store.refreshSessions();
      h.store.refreshTranscript(SID);
      expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', status: 'done', finishedAt: T0 + 2000, transcriptPath: null }]);
      const own = ownPath(h, 'a1');
      writeFileSync(own, jsonl(ownRow(T0 + 1000)));   // the agent's own transcript, which the Stop names

      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: '', agent_transcript_path: own }, T0 + 9000));

      expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', status: 'done', finishedAt: T0 + 9000, transcriptPath: own }]);   // one entry, not two
    });

    it('one that a summary saved by an earlier run lists, before the transcript has been read', () => {
      const dataDir = tempDir();
      writeSaved(dataDir, savedWith([subagent({ status: 'running', finishedAt: null })]));
      const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: '' }, T0 + 9000));

      expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_1', agentId: 'a1', status: 'done', finishedAt: T0 + 9000 }]);
    });

    it('one that a tool event of its own made: the agent ran something, whatever it was called', () => {
      const h = harness();
      h.store.applyHook(hook('PreToolUse', { agent_id: 'a1', tool_name: 'Bash', tool_input: { description: 'List files' } }, T0));

      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: '' }, T0 + 4000));

      expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', status: 'done', startedAt: T0, finishedAt: T0 + 4000, activity: null }]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The SubagentStart
// ---------------------------------------------------------------------------------------------------------------------

describe('SessionStore: a SubagentStart that tells no type (ruling R57)', () => {
  const START = { agent_id: 'a1', agent_type: '' };

  it('makes no subagent of an agent that no source shows, whether the type is empty or missing', () => {
    const h = harness();

    h.store.applyHook(hook('SubagentStart', START, T0));
    h.store.applyHook(hook('SubagentStart', { agent_id: 'a2' }, T0));

    expect(subagentsOf(h)).toEqual([]);
  });

  it('is remembered for 60 s: the Agent call that lists the agent after it is shown running until its stop', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.store.applyHook(hook('SubagentStart', START, T0));
    listAgent(h);   // its result row says "launched", which is done, as for every background agent: only the hooks know that it is running

    h.clock.now = T0 + 20_000;
    h.store.refreshTranscript(SID);
    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', status: 'running', finishedAt: null }]);

    h.store.applyHook(hook('SubagentStop', START, T0 + 30_000));
    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', status: 'done', finishedAt: T0 + 30_000 }]);

    // the start is spent when it made the subagent: the files read again later do not make it run again
    h.clock.now = T0 + 40_000;
    h.store.refreshTranscript(SID);
    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', status: 'done', finishedAt: T0 + 30_000 }]);
  });

  it('makes the subagent that the hooks have run again, as the type it was, when the agent is told to go on', () => {
    const h = harness();
    h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }, T0));
    h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'Explore' }, T0 + 5000));
    expect(subagentsOf(h)).toMatchObject([{ status: 'done', finishedAt: T0 + 5000 }]);

    h.store.applyHook(hook('SubagentStart', START, T0 + 9000));

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', type: 'Explore', status: 'running', startedAt: T0, finishedAt: null }]);
  });

  it('is a running subagent at once when the transcript lists the agent already', async () => {
    const h = harness({ agents: [agent(SID)] });
    listAgent(h);
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', status: 'done', finishedAt: T0 + 2000 }]);

    h.store.applyHook(hook('SubagentStart', START, T0 + 3000));

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', status: 'running', finishedAt: null }]);   // the same entry, no second one
  });

  it('is what tells that the agent is running: without it the transcript has the last word', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    listAgent(h);

    h.store.refreshTranscript(SID);

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', status: 'done', finishedAt: T0 + 2000 }]);
  });

  it.each<[string, number, 'running' | 'done', number | null]>([
    ['at 60 s', 60_000, 'running', null],
    ['after 60 s', 60_001, 'done', T0 + 2000],
  ])('is forgotten after 60 s, not before: the transcript read %s says %s', async (_when, later, status, finishedAt) => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.store.applyHook(hook('SubagentStart', START, T0));
    listAgent(h);

    h.clock.now = T0 + later;
    h.store.refreshTranscript(SID);

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', status, finishedAt }]);
  });

  it.each([
    ['the oldest', 'a1', 'done'],
    ['the oldest that is kept', 'b0', 'running'],
    ['the newest', 'b63', 'running'],
  ])('is remembered for 64 agents at most, the oldest forgotten first: when the transcript lists %s (%s) it says %s', async (_which, agentId, status) => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.store.applyHook(hook('SubagentStart', START, T0));
    for (let index = 0; index < 64; index += 1) h.store.applyHook(hook('SubagentStart', { agent_id: `b${String(index)}`, agent_type: '' }, T0 + 1 + index));
    listAgent(h, agentId);

    h.clock.now = T0 + 1000;
    h.store.refreshTranscript(SID);

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId, status }]);
  });

  it('is forgotten when the agent stops: a stop that was told is not undone by a start that is found again later', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.store.applyHook(hook('SubagentStart', START, T0));
    h.store.applyHook(hook('SubagentStop', START, T0 + 5000));
    expect(subagentsOf(h)).toEqual([]);
    listAgent(h);

    h.clock.now = T0 + 10_000;
    h.store.refreshTranscript(SID);

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', status: 'done', finishedAt: T0 + 2000 }]);   // not running, as a start left over would say
  });

  it('becomes a subagent of unknown type when a transcript of its own appears in that time: running, from the time of the start', async () => {
    const h = harness({ agents: [agent(SID)] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('go', T0)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    h.store.applyHook(hook('SubagentStart', START, T0 + 1000));
    expect(subagentsOf(h)).toEqual([]);

    const own = ownPath(h, 'a1');
    writeFileSync(own, jsonl(ownRow(T0 + 5000)));
    h.clock.now = T0 + 6000;
    h.store.refreshTranscript(SID);

    expect(subagentsOf(h)).toMatchObject([
      { toolUseId: 'hook:a1', agentId: 'a1', type: 'unknown', status: 'running', startedAt: T0 + 1000, finishedAt: null, transcriptPath: own, model: 'claude-opus-5-5', effort: 'medium' },
    ]);
  });

  it('is a subagent at once when its transcript is on disk already', () => {
    const h = harness();
    const parent = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(parent, jsonl(promptRow('go', T0)));
    const own = ownPath(h, 'a1');
    writeFileSync(own, jsonl(ownRow(T0 + 500)));

    h.store.applyHook(hook('SubagentStart', { ...START, transcript_path: parent }, T0 + 1000));

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', type: 'unknown', status: 'running', startedAt: T0 + 1000, transcriptPath: own }]);
  });

  it('does not look for the transcript of an agent whose id cannot be part of a file name', () => {
    const h = harness();
    const parent = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(parent, jsonl(promptRow('go', T0)));
    ownPath(h, 'x');   // the directory
    writeFileSync(join(dirname(parent), SID, 'passwd.jsonl'), jsonl(ownRow(T0)));   // what agent-x/../../passwd.jsonl is, read as a path

    h.store.applyHook(hook('SubagentStart', { agent_id: 'x/../../passwd', agent_type: '', transcript_path: parent }, T0 + 1000));

    expect(subagentsOf(h)).toEqual([]);
  });

  it('is a subagent, dated by its start, once a tool event of its own says that the agent ran something', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.store.applyHook(hook('SubagentStart', START, T0));

    h.store.applyHook(hook('PreToolUse', { agent_id: 'a1', tool_name: 'Bash', tool_input: { description: 'List files' } }, T0 + 1000));

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', type: 'unknown', status: 'running', startedAt: T0, activity: 'Running Bash: List files' }]);

    // what was remembered is spent: the transcript that lists the agent later does not make it start again, or take its line away
    listAgent(h);
    h.clock.now = T0 + 10_000;
    h.store.refreshTranscript(SID);
    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', status: 'running', activity: 'Running Bash: List files' }]);
  });
});

// The relay posts a hook at once, and the watcher waits 250 ms after the last change of a file before the store reads it: an agent can start, write its transcript and
// stop in that time, and then the Stop is the first thing the store hears after the start that told no type.
describe('SessionStore: a SubagentStop for an agent whose start told no type, before the files were read again (ruling R57)', () => {
  const START = { agent_id: 'a1', agent_type: '' };

  /** A session whose parent transcript was read, and the start that told no type, 100 ms in. */
  async function started(): Promise<Harness> {
    const h = harness({ agents: [agent(SID)] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('go', T0)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    h.store.applyHook(hook('SubagentStart', START, T0 + 100));
    expect(subagentsOf(h)).toEqual([]);
    return h;
  }

  it.each([
    ['names it', true],
    ['does not name it', false],
  ])('finishes the subagent that its transcript, written since, makes of it, whether the stop %s', async (_how, named) => {
    const h = await started();
    const own = ownPath(h, 'a1');
    writeFileSync(own, jsonl(ownRow(T0 + 200)));   // written at 200 ms; nothing has read the files since

    h.store.applyHook(hook('SubagentStop', named ? { ...START, agent_transcript_path: own } : START, T0 + 400));

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', agentId: 'a1', type: 'unknown', status: 'done', startedAt: T0 + 100, finishedAt: T0 + 400, transcriptPath: own }]);
    h.store.refreshTranscript(SID);   // the watcher's turn: the model, effort and context come from the transcript
    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', status: 'done', startedAt: T0 + 100, finishedAt: T0 + 400, model: 'claude-opus-5-5', effort: 'medium' }]);
    expect(subagentsOf(h)).toHaveLength(1);
  });

  it('takes the transcript that the stop names when it is not in the usual place', async () => {
    const h = await started();
    const odd = join(h.claudeHome, 'projects', '-y', 'run.jsonl');
    mkdirSync(dirname(odd), { recursive: true });
    writeFileSync(odd, jsonl(ownRow(T0 + 200)));

    h.store.applyHook(hook('SubagentStop', { ...START, agent_transcript_path: odd }, T0 + 400));

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', type: 'unknown', status: 'done', startedAt: T0 + 100, finishedAt: T0 + 400, transcriptPath: odd }]);
    h.store.refreshTranscript(SID);
    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', model: 'claude-opus-5-5' }]);
  });

  it('makes none when there is no transcript on disk, the one the stop names included: it is the end of an agent that nothing shows', async () => {
    const h = await started();

    h.store.applyHook(hook('SubagentStop', { ...START, agent_transcript_path: ownPath(h, 'a1') }, T0 + 400));
    expect(subagentsOf(h)).toEqual([]);
    writeFileSync(ownPath(h, 'a1'), jsonl(ownRow(T0 + 500)));   // a file that shows up after the stop does not bring the agent back
    h.store.refreshTranscript(SID);

    expect(subagentsOf(h)).toEqual([]);
  });

  it('does not take a transcript outside the projects directory for the transcript of the agent', async () => {
    const h = await started();
    const outside = join(tempDir(), 'run.jsonl');
    writeFileSync(outside, jsonl(ownRow(T0 + 200)));

    h.store.applyHook(hook('SubagentStop', { ...START, agent_transcript_path: outside }, T0 + 400));

    expect(subagentsOf(h)).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(1);   // the path that was left out is said once, as for any event
  });

  it('settles the starts of other agents too while it looks: one that shows itself becomes a subagent', async () => {
    const h = await started();
    h.store.applyHook(hook('SubagentStart', { agent_id: 'a2', agent_type: '' }, T0 + 150));
    writeFileSync(ownPath(h, 'a2'), jsonl(ownRow(T0 + 200)));

    h.store.applyHook(hook('SubagentStop', START, T0 + 400));   // a1 never showed itself: this ends it, and looks at a2 on the way

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a2', agentId: 'a2', status: 'running', startedAt: T0 + 150 }]);
  });
});

// The transcript that a SubagentStop names is the agent's when it is on disk; Claude Code names the usual place, but a Stop that named a file that is not there
// would hide the one that the files show (the parent transcript lists the agent, its meta file names its transcript), which is laid under what the hooks say.
describe('SessionStore: the transcript that a SubagentStop names', () => {
  it('is taken only when it is on disk: one that is not leaves the subagent without a transcript, and the files then show the real one', async () => {
    const h = harness({ agents: [agent(SID)] });
    const parent = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(parent, jsonl(promptRow('go', T0 - 1000)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'researcher' }, T0));
    const elsewhere = join(dirname(parent), SID, 'subagents', 'agent-a1-gone.jsonl');

    h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'researcher', agent_transcript_path: elsewhere }, T0 + 5000));
    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', agentId: 'a1', status: 'done', transcriptPath: null }]);

    // the files: the Agent call and its result in the parent transcript, the meta file, and the agent's own transcript where Claude Code keeps it
    const own = ownPath(h, 'a1');
    writeFileSync(own, jsonl(ownRow(T0 + 2000)));
    writeFileSync(join(dirname(own), 'agent-a1.meta.json'), JSON.stringify({ agentType: 'researcher', description: 'Survey', toolUseId: 'toolu_a' }));
    writeFileSync(parent, jsonl(promptRow('go', T0 - 1000), agentCallRow('toolu_a', T0 - 100, 'u-a'), agentResultRow('toolu_a', T0 + 5000, { agentId: 'a1', status: 'completed' })));
    h.store.refreshTranscript(SID);

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'toolu_a', agentId: 'a1', status: 'done', transcriptPath: own, model: 'claude-opus-5-5' }]);
    expect(subagentsOf(h)).toHaveLength(1);
  });

  it('is taken when it is on disk, wherever it is under the projects directory', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'researcher' }, T0));
    const odd = join(h.claudeHome, 'projects', '-y', 'run.jsonl');
    mkdirSync(dirname(odd), { recursive: true });
    writeFileSync(odd, jsonl(ownRow(T0 + 2000)));

    h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'researcher', agent_transcript_path: odd }, T0 + 5000));

    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:a1', status: 'done', transcriptPath: odd }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What an earlier version saved, and what this run made of the same
// ---------------------------------------------------------------------------------------------------------------------

describe('SessionStore: the subagents that only a SubagentStop had made, already there (ruling R57)', () => {
  it('loads a saved file with two of them and one real subagent with the one', () => {
    const dataDir = tempDir();
    writeSaved(dataDir, savedWith([phantom('p1', T0 - 5 * MINUTE), subagent(), phantom('p2', T0 - MINUTE)]));

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    expect(subagentsOf(h).map((each) => each.toolUseId)).toEqual(['toolu_1']);
  });

  it('says so once for the session, with how many, and writes the file again without them', () => {
    const dataDir = tempDir();
    writeSaved(dataDir, savedWith([phantom('p1', T0 - 5 * MINUTE), subagent(), phantom('p2', T0 - MINUTE)]));

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });
    h.store.flush();

    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toBe(`taskmaster: dropped 2 subagents of session "${SID}": no type, no transcript on disk, and a start that is the finish (the kind that a SubagentStop alone used to make)`);
    const written = JSON.parse(readFileSync(join(h.savedDir, `${SID}.json`), 'utf8')) as SessionSummary;
    expect(written.subagents.map((each) => each.toolUseId)).toEqual(['toolu_1']);
  });

  it('says it for each session that had some, and for none that had not', () => {
    const dataDir = tempDir();
    writeSaved(dataDir, savedWith([phantom('p1', T0)]));
    writeSaved(dataDir, savedWith([phantom('q1', T0), phantom('q2', T0 + 1), phantom('q3', T0 + 2)], OTHER));
    writeSaved(dataDir, savedWith([subagent()], 'c4a1d2e3-0000-4000-8000-000000000000'));

    harness({ dirs: { claudeHome: tempDir(), dataDir } });

    const said = errors.mock.calls.map((call) => /dropped (\d+) subagents? of session "([^"]+)"/.exec(String(call[0]))?.slice(1, 3));
    expect(said.toSorted()).toEqual([['1', SID], ['3', OTHER]].toSorted());
  });

  it('keeps every entry that is not one of them: a type, a transcript on disk, a duration, an agent still running, an entry of the transcript', () => {
    const claudeHome = tempDir();
    const onDisk = join(claudeHome, 'projects', '-x', 'agent-d1.jsonl');
    mkdirSync(dirname(onDisk), { recursive: true });
    writeFileSync(onDisk, jsonl(ownRow(T0)));
    const dataDir = tempDir();
    writeSaved(
      dataDir,
      savedWith([
        phantom('typed', T0, { type: 'Explore' }),
        phantom('onDisk', T0, { transcriptPath: onDisk }),
        phantom('lasted', T0, { finishedAt: T0 + 5 }),
        phantom('running', T0, { status: 'running', finishedAt: null }),
        phantom('listed', T0, { toolUseId: 'toolu_listed' }),
        phantom('gone', T0, { transcriptPath: null }),   // no path at all is no transcript on disk either
      ]),
    );

    const h = harness({ dirs: { claudeHome, dataDir } });

    expect(subagentsOf(h).map((each) => each.agentId)).toEqual(['typed', 'onDisk', 'lasted', 'running', 'listed']);
    expect(String(errors.mock.calls[0]?.[0])).toContain('dropped 1 subagent of session');
  });

  it('is quiet about a saved file without any of them', () => {
    const dataDir = tempDir();
    writeSaved(dataDir, savedWith([subagent()]));

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    expect(subagentsOf(h)).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
  });

  it('drops, when the transcript is read again, an entry that this run made of an agent that began and ended in the same instant with nothing on disk', async () => {
    const h = harness({ agents: [agent(SID)] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('go', T0)));
    await h.store.refreshSessions();
    // a tool event of an agent that tells no type makes an entry (it ran something); its stop, in the same millisecond, ends it
    h.store.applyHook(hook('PreToolUse', { agent_id: 'x1', tool_name: 'Bash', tool_input: { description: 'List files' } }, T0));
    h.store.applyHook(hook('SubagentStop', { agent_id: 'x1', agent_type: '', agent_transcript_path: ownPath(h, 'x1') }, T0));
    expect(subagentsOf(h)).toMatchObject([{ toolUseId: 'hook:x1', type: 'unknown', startedAt: T0, finishedAt: T0 }]);

    h.store.refreshTranscript(SID);

    expect(subagentsOf(h)).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toBe(`taskmaster: dropped 1 subagent of session "${SID}": no type, no transcript on disk, and a start that is the finish (the kind that a SubagentStop alone used to make)`);
  });

  it('keeps, when the transcript is read again, one that lasted, one with a transcript, and the overlay of one that the transcript lists', async () => {
    const h = harness({ agents: [agent(SID)] });
    listAgent(h);
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    h.store.applyHook(hook('PreToolUse', { agent_id: 'x1', tool_name: 'Bash', tool_input: { description: 'List files' } }, T0));
    h.store.applyHook(hook('SubagentStop', { agent_id: 'x1', agent_type: '', agent_transcript_path: ownPath(h, 'x1') }, T0 + 1));   // it lasted a millisecond
    h.store.applyHook(hook('PreToolUse', { agent_id: 'x2', tool_name: 'Bash', tool_input: { description: 'List files' } }, T0));
    writeFileSync(ownPath(h, 'x2'), jsonl(ownRow(T0)));
    h.store.applyHook(hook('SubagentStop', { agent_id: 'x2', agent_type: '', agent_transcript_path: ownPath(h, 'x2') }, T0));       // a transcript is on disk
    // the transcript lists a1, so this one only overlays it: no type, no path and a start that is its finish, like the ones that go
    h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: '' }, T0 + 5000));

    h.store.refreshTranscript(SID);

    expect(subagentsOf(h).map((each) => each.agentId)).toEqual(['a1', 'x1', 'x2']);
    expect(subagentsOf(h)[0]).toMatchObject({ toolUseId: 'toolu_A', status: 'done', finishedAt: T0 + 5000 });
    expect(errors).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// promoteStart
// ---------------------------------------------------------------------------------------------------------------------

describe('promoteStart', () => {
  it('makes a subagent of the start that was remembered for the agent: type unknown, running from the time of the start, with the transcript it was given', () => {
    const hook = newHookState();
    hook.pendingStarts.set('a1', 500);

    promoteStart(hook, 'a1', 500, '/p/agent-a1.jsonl');

    expect(hook.pendingStarts.size).toBe(0);
    expect(hook.subagents.get('a1')).toEqual({
      toolUseId: 'hook:a1',
      agentId: 'a1',
      type: 'unknown',
      description: '',
      model: null,
      effort: null,
      tokens: null,
      status: 'running',
      activity: null,
      startedAt: 500,
      finishedAt: null,
      transcriptPath: '/p/agent-a1.jsonl',
      transcriptBytes: null,
    });
  });

  it('leaves an entry that the hooks have as it is, and forgets the start', () => {
    const hook = newHookState();
    const there = subagent({ toolUseId: 'hook:a1', type: 'Explore', status: 'done', startedAt: 100, finishedAt: 200, activity: null });
    hook.subagents.set('a1', there);
    hook.pendingStarts.set('a1', 500);

    promoteStart(hook, 'a1', 500, '/p/agent-a1.jsonl');

    expect(hook.subagents.get('a1')).toBe(there);
    expect(hook.pendingStarts.size).toBe(0);
  });
});
