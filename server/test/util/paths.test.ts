import { describe, expect, it } from 'vitest';
import { isFileId, resolveInside } from '../../src/util/paths';

// Whether a path is where Claude Code keeps transcripts: what a hook reports, and what the transcript routes serve, is checked with this.

const DIR = '/home/meet/.claude/projects';

describe('resolveInside', () => {
  it('gives the path back when it is inside the directory, at any depth', () => {
    for (const path of [
      `${DIR}/-Users-meet-workspace-x/3f0c8a52.jsonl`,
      `${DIR}/a.jsonl`,
      `${DIR}/-x/3f0c8a52/subagents/agent-a1.jsonl`,
      `${DIR}/-x/a/b/c/d/e/f.jsonl`,
    ]) {
      expect(resolveInside(DIR, path), path).toBe(path);
    }
  });

  it('gives the normal form of a path that is inside: its dots worked out, its doubled separators single, nothing at the end', () => {
    expect(resolveInside(DIR, `${DIR}/-x/./a.jsonl`)).toBe(`${DIR}/-x/a.jsonl`);
    expect(resolveInside(DIR, `${DIR}//-x///a.jsonl`)).toBe(`${DIR}/-x/a.jsonl`);
    expect(resolveInside(DIR, `${DIR}/-x/../-y/a.jsonl`)).toBe(`${DIR}/-y/a.jsonl`);
    expect(resolveInside(DIR, `${DIR}/-x/a.jsonl/`)).toBe(`${DIR}/-x/a.jsonl`);
  });

  it('gives null for a path that gets out of the directory by `..`, however deep it starts', () => {
    for (const path of [
      `${DIR}/../settings.json`,
      `${DIR}/-x/../../settings.json`,
      `${DIR}/-x/../../../../etc/passwd`,
      `${DIR}/../projects-old/a.jsonl`,
      '/etc/passwd',
      '/tmp/t.jsonl',
      '/',
    ]) {
      expect(resolveInside(DIR, path), path).toBeNull();
    }
  });

  it('gives null for a sibling whose name only begins like the directory', () => {
    for (const path of [`${DIR}-old/a.jsonl`, `${DIR}-evil/-x/a.jsonl`, `${DIR}.bak/a.jsonl`, `${DIR}2/a.jsonl`]) {
      expect(resolveInside(DIR, path), path).toBeNull();
    }
  });

  it('gives null for the directory itself, and for its parents', () => {
    for (const path of [DIR, `${DIR}/`, `${DIR}/.`, `${DIR}/-x/..`, '/home/meet/.claude', '/home/meet']) {
      expect(resolveInside(DIR, path), path).toBeNull();
    }
  });

  it('gives null for a path that is not absolute, whatever it says: it would be a path from wherever the server happens to run', () => {
    for (const path of ['', '-x/a.jsonl', 'projects/-x/a.jsonl', './a.jsonl', '../projects/a.jsonl', '.claude/projects/-x/a.jsonl', '~/.claude/projects/-x/a.jsonl']) {
      expect(resolveInside(DIR, path), JSON.stringify(path)).toBeNull();
    }
  });

  it('takes a name that begins with two dots for a name, not for a way out', () => {
    expect(resolveInside(DIR, `${DIR}/..hidden/a.jsonl`)).toBe(`${DIR}/..hidden/a.jsonl`);
    expect(resolveInside(DIR, `${DIR}/-x/..a.jsonl`)).toBe(`${DIR}/-x/..a.jsonl`);
  });

  it('does not mind a separator at the end of the directory', () => {
    expect(resolveInside(`${DIR}/`, `${DIR}/-x/a.jsonl`)).toBe(`${DIR}/-x/a.jsonl`);
    expect(resolveInside(`${DIR}/`, `${DIR}-old/a.jsonl`)).toBeNull();
  });
});

// Whether an id can name a file of ours: the saved summary of a session, the transcript of a subagent.

describe('isFileId', () => {
  it('takes the ids Claude Code gives: a session id, an agent id', () => {
    for (const id of ['3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44', 'a2475dbdd3792ab45', 's1', 'fuzz-7', 'a.b_c-d']) {
      expect(isFileId(id), id).toBe(true);
    }
  });

  it('refuses what has a separator, whatever else it has: it would name a file in another directory', () => {
    for (const id of ['a/b', '../x', 'x/../../passwd', 'a\\b', '/etc/passwd', 'x/']) {
      expect(isFileId(id), id).toBe(false);
    }
  });

  it('refuses what does not begin with a letter or a digit, and what has a character outside the set, and the empty id', () => {
    for (const id of ['', '.', '..', '.hidden', '-x', '_x', ' a', 'a b', 'a\nb', 'a\0b', 'é']) {
      expect(isFileId(id), JSON.stringify(id)).toBe(false);
    }
  });
});
