import { mkdirSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SubagentSummary } from '@taskmaster/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { SubagentMeta } from '../../src/sources/subagents';
import { listSubagentMeta, mergeSubagents } from '../../src/sources/subagents';
import { useTempDirs } from '../helpers/temp';

// Mirrors ~/.claude/projects/<slug>/: the session transcript is sess-1.jsonl and its subagents sit in sess-1/subagents/,
// each as agent-<agentId>.meta.json beside agent-<agentId>.jsonl. The fixture holds only the sess-1/ directory
// (agent-a1.jsonl is empty, agent-a1.meta.json carries the keys real files have): listSubagentMeta works the paths out
// from the transcript path and never opens the transcript itself.
const projectDir = fileURLToPath(new URL('../fixtures/projects/-x', import.meta.url));
const fixtureTranscript = join(projectDir, 'sess-1.jsonl');
const fixtureSubagentsDir = join(projectDir, 'sess-1', 'subagents');


const tempDir = useTempDirs('taskmaster-subagents-');

afterEach(() => {
});

/** Builds <tmp>/sess-9/subagents/ holding `files` (name to content); also returns the transcript path beside it, which is never created. */
function sessionWith(files: Record<string, string>): { transcriptPath: string; subagentsDir: string } {
  const root = tempDir();
  const subagentsDir = join(root, 'sess-9', 'subagents');
  mkdirSync(subagentsDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(subagentsDir, name), content);
  return { transcriptPath: join(root, 'sess-9.jsonl'), subagentsDir };
}

describe('listSubagentMeta', () => {
  it('returns the fixture subagent: agentId from the file name, the sibling .jsonl as transcriptPath, unknown keys dropped', () => {
    // The fixture file also carries spawnDepth, requestShape, requestNonInteractive and model; none of them may leak through.
    expect(listSubagentMeta(fixtureTranscript)).toEqual([
      {
        agentId: 'a1',
        agentType: 'Explore',
        description: 'Find X',
        toolUseId: 'toolu_1',
        transcriptPath: join(fixtureSubagentsDir, 'agent-a1.jsonl'),
      },
    ]);
  });

  it('returns [] when the subagents directory is missing or empty', () => {
    expect(listSubagentMeta(join(tempDir(), 'sess-9.jsonl'))).toEqual([]);
    expect(listSubagentMeta(sessionWith({}).transcriptPath)).toEqual([]);
  });

  it('returns one entry per meta file, taking each agentId from its file name and not from the content', () => {
    // No agent-*.jsonl is written: transcriptPath is derived and the viewer copes with a file that is not there.
    const { transcriptPath, subagentsDir } = sessionWith({
      'agent-a7f3c2.meta.json': JSON.stringify({ agentType: 'reviewer', description: 'Review the diff', toolUseId: 'toolu_7' }),
      'agent-b0d4e9.meta.json': JSON.stringify({ agentType: 'builder', description: 'Build it', toolUseId: 'toolu_8', agentId: 'not-this-one' }),
    });

    // Directory order is up to the file system, so sort before comparing.
    expect(listSubagentMeta(transcriptPath).toSorted((a, b) => a.agentId.localeCompare(b.agentId))).toEqual([
      {
        agentId: 'a7f3c2',
        agentType: 'reviewer',
        description: 'Review the diff',
        toolUseId: 'toolu_7',
        transcriptPath: join(subagentsDir, 'agent-a7f3c2.jsonl'),
      },
      {
        agentId: 'b0d4e9',
        agentType: 'builder',
        description: 'Build it',
        toolUseId: 'toolu_8',
        transcriptPath: join(subagentsDir, 'agent-b0d4e9.jsonl'),
      },
    ]);
  });

  it('defaults agentType and description to an empty string when they are absent or not text', () => {
    const { transcriptPath, subagentsDir } = sessionWith({
      'agent-a1.meta.json': JSON.stringify({ toolUseId: 'toolu_1' }),
      'agent-a2.meta.json': JSON.stringify({ toolUseId: 'toolu_2', agentType: 7, description: null }),
    });

    expect(listSubagentMeta(transcriptPath).toSorted((a, b) => a.agentId.localeCompare(b.agentId))).toEqual([
      { agentId: 'a1', agentType: '', description: '', toolUseId: 'toolu_1', transcriptPath: join(subagentsDir, 'agent-a1.jsonl') },
      { agentId: 'a2', agentType: '', description: '', toolUseId: 'toolu_2', transcriptPath: join(subagentsDir, 'agent-a2.jsonl') },
    ]);
  });

  it('skips meta files that do not parse, are not objects, or lack a text toolUseId, and still returns the good one', () => {
    const { transcriptPath, subagentsDir } = sessionWith({
      'agent-bad1.meta.json': '{ not json',
      'agent-bad2.meta.json': '',
      'agent-bad3.meta.json': '[]',
      'agent-bad4.meta.json': 'null',
      // Real files of this shape exist: a name instead of a toolUseId.
      'agent-bad5.meta.json': JSON.stringify({ agentType: 'general-purpose', description: 'Named helper', name: 'helper', spawnDepth: 1 }),
      'agent-bad6.meta.json': JSON.stringify({ toolUseId: 12 }),
      'agent-bad7.meta.json': JSON.stringify({ toolUseId: '' }),
      'agent-good.meta.json': JSON.stringify({ agentType: 'Explore', description: 'Find X', toolUseId: 'toolu_good' }),
    });
    // A directory named like a meta file cannot be read as one.
    mkdirSync(join(subagentsDir, 'agent-bad8.meta.json'));

    expect(listSubagentMeta(transcriptPath).map((entry) => entry.agentId)).toEqual(['good']);
  });

  it('reads only agent-<id>.meta.json files', () => {
    const content = JSON.stringify({ agentType: 'Explore', description: 'Find X', toolUseId: 'toolu_1' });
    // Every other name is given the same valid content, so each one would show up as an entry if it were read. The
    // transcript and the two forked-skill files are what real subagents/ directories hold next to the meta files.
    const { transcriptPath } = sessionWith({
      'agent-a1.meta.json': content,
      'agent-a1.jsonl': content,
      'agent-a1.forked-skill.json': content,
      'agent-a1.forked-skill.marker.json': content,
      'agent-a1.meta.json.tmp': content,
      'notes.meta.json': content,
      'old-agent-a1.meta.json': content,
      'agent-.meta.json': content,
    });

    expect(listSubagentMeta(transcriptPath).map((entry) => entry.agentId)).toEqual(['a1']);
  });
});

function summary(toolUseId: string, overrides: Partial<SubagentSummary> = {}): SubagentSummary {
  return {
    toolUseId,
    agentId: null,
    type: 'Explore',
    description: `Task ${toolUseId}`,
    model: null,
    effort: null,
    tokens: null,
    status: 'running',
    activity: null,
    startedAt: 1_790_000_000_000,
    finishedAt: null,
    transcriptPath: null,
    transcriptBytes: null,
    ...overrides,
  };
}

function metaFor(toolUseId: string, agentId: string): SubagentMeta {
  return {
    agentId,
    agentType: 'Explore',
    description: `Meta ${toolUseId}`,
    toolUseId,
    transcriptPath: `/projects/-x/sess-1/subagents/agent-${agentId}.jsonl`,
  };
}

/** Freezes the value and everything inside it, so that any write to it throws (modules run in strict mode). */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe('mergeSubagents', () => {
  it('fills agentId and transcriptPath on the summary whose toolUseId matches the fixture meta, and leaves the others untouched', () => {
    const finished = { status: 'done', model: 'haiku', finishedAt: 1_790_000_005_000 } as const;
    const known = { agentId: 'z9', transcriptPath: '/elsewhere/agent-z9.jsonl' };

    const merged = mergeSubagents(
      [summary('toolu_0'), summary('toolu_1', finished), summary('toolu_2', known)],
      listSubagentMeta(fixtureTranscript),
    );

    // Only the two fields change: the summary keeps its own description, type, model, status and times, not the meta's.
    expect(merged).toEqual([
      summary('toolu_0'),
      summary('toolu_1', { ...finished, agentId: 'a1', transcriptPath: join(fixtureSubagentsDir, 'agent-a1.jsonl') }),
      summary('toolu_2', known),
    ]);
  });

  it('matches on toolUseId, not on position', () => {
    const merged = mergeSubagents(
      [summary('toolu_a'), summary('toolu_b'), summary('toolu_c')],
      [metaFor('toolu_c', 'c1'), metaFor('toolu_a', 'a1')],
    );

    expect(merged).toEqual([
      summary('toolu_a', { agentId: 'a1', transcriptPath: '/projects/-x/sess-1/subagents/agent-a1.jsonl' }),
      summary('toolu_b'),
      summary('toolu_c', { agentId: 'c1', transcriptPath: '/projects/-x/sess-1/subagents/agent-c1.jsonl' }),
    ]);
  });

  it('keeps an agentId the transcript already has, but always takes the meta transcriptPath', () => {
    // Ids that disagree do not happen in practice; the test only pins which side wins for each field.
    const merged = mergeSubagents(
      [summary('toolu_1', { agentId: 'from-result', transcriptPath: '/stale/agent-old.jsonl' })],
      [metaFor('toolu_1', 'from-meta')],
    );

    expect(merged).toEqual([
      summary('toolu_1', { agentId: 'from-result', transcriptPath: '/projects/-x/sess-1/subagents/agent-from-meta.jsonl' }),
    ]);
  });

  it('ignores meta entries that match no summary, and returns a new array even when nothing matches', () => {
    const fromTranscript = [summary('toolu_a'), summary('toolu_b')];

    // A caller may append to what it gets back, so it must never be the array that went in.
    const noMatch = mergeSubagents(fromTranscript, [metaFor('toolu_unknown', 'u1')]);
    expect(noMatch).toEqual(fromTranscript);
    expect(noMatch).not.toBe(fromTranscript);
    const noMeta = mergeSubagents(fromTranscript, []);
    expect(noMeta).toEqual(fromTranscript);
    expect(noMeta).not.toBe(fromTranscript);
    expect(mergeSubagents([], [metaFor('toolu_a', 'a1')])).toEqual([]);
  });

  it('returns a new array and modifies neither input', () => {
    const fromTranscript = deepFreeze([summary('toolu_a'), summary('toolu_b')]);
    const metas = deepFreeze([metaFor('toolu_b', 'b1')]);

    const merged = mergeSubagents(fromTranscript, metas);   // a write to a frozen input would throw here

    expect(merged).not.toBe(fromTranscript);
    expect(merged[1]).toEqual(summary('toolu_b', { agentId: 'b1', transcriptPath: '/projects/-x/sess-1/subagents/agent-b1.jsonl' }));
    expect(fromTranscript).toEqual([summary('toolu_a'), summary('toolu_b')]);
    expect(metas).toEqual([metaFor('toolu_b', 'b1')]);
  });
});
