import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findTranscript, scanFamilies, scanTranscript, transcriptFamily } from '../../src/sources/session-files';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-session-files-');

const call = (name: string, file_path: unknown, id: string, timestamp = '2026-11-12T06:18:17.935Z') =>
  JSON.stringify({ type: 'assistant', timestamp, message: { content: [{ type: 'tool_use', id, name, input: { file_path } }] } });

describe('scanTranscript', () => {
  it('counts Write, Edit and MultiEdit on Markdown files only', async () => {
    const file = join(tempDir(), 't.jsonl');
    writeFileSync(file, [
      call('Write', '/w/a.md', '1'), call('Edit', '/w/a.md', '2', '2026-11-12T07:00:00.000Z'), call('MultiEdit', '/w/b.MDX', '3'),
      call('Write', '/w/c.markdown', '4'), call('Write', '/w/d.ts', '5'), call('Read', '/w/e.md', '6'), call('Write', 'rel.md', '7'),
      call('Write', 42, '8'), 'not json {"tool_use" .md', '{"type":"assistant","message":null} "tool_use" .md', call('Write', '/w/f.md', '9', 'nope'),
    ].join('\n'));
    const files = await scanTranscript(file);
    expect([...files.keys()].sort()).toEqual(['/w/a.md', '/w/b.MDX', '/w/c.markdown', '/w/f.md']);
    expect(files.get('/w/a.md')).toHaveLength(2);
    expect(files.get('/w/f.md')?.[0]?.at).toBe(0);
  });

  it('gives nothing for a missing file', async () => {
    expect((await scanTranscript(join(tempDir(), 'none.jsonl'))).size).toBe(0);
  });

  it('re-reads only when the size or mtime changed', async () => {
    const file = join(tempDir(), 't.jsonl');
    writeFileSync(file, call('Write', '/w/a.md', '1'));
    utimesSync(file, 1_800_000_000, 1_800_000_000);
    expect([...(await scanTranscript(file)).keys()]).toEqual(['/w/a.md']);
    writeFileSync(file, call('Write', '/w/b.md', '1'));
    utimesSync(file, 1_800_000_000, 1_800_000_000);
    expect([...(await scanTranscript(file)).keys()]).toEqual(['/w/a.md']);
    writeFileSync(file, call('Write', '/w/b.md', '1') + '\n');
    expect([...(await scanTranscript(file)).keys()]).toEqual(['/w/b.md']);
  });
});

describe('transcripts on disk', () => {
  it('finds a session transcript under any project directory', () => {
    const projects = tempDir();
    mkdirSync(join(projects, 'p1'));
    mkdirSync(join(projects, 'p2'));
    writeFileSync(join(projects, 'p2', 's1.jsonl'), '');
    expect(findTranscript(projects, 's1')).toBe(join(projects, 'p2', 's1.jsonl'));
    expect(findTranscript(projects, 'nope')).toBeNull();
    expect(findTranscript(projects, '../p2/s1')).toBeNull();
  });

  it('includes the subagent transcripts and counts a repeated call once', async () => {
    const dir = tempDir();
    const main = join(dir, 's1.jsonl');
    mkdirSync(join(dir, 's1', 'subagents'), { recursive: true });
    writeFileSync(main, call('Write', '/w/a.md', '1'));
    writeFileSync(join(dir, 's1', 'subagents', 'agent-x.jsonl'), [call('Edit', '/w/a.md', '2', '2026-11-13T00:00:00.000Z'), call('Write', '/w/a.md', '1')].join('\n'));
    writeFileSync(join(dir, 's1', 'subagents', 'agent-x.meta.json'), '{}');
    const family = await transcriptFamily(main);
    expect(family).toHaveLength(2);
    const found = await scanFamilies(family);
    expect(found.get('/w/a.md')).toEqual({ writes: 2, lastAt: Date.parse('2026-11-13T00:00:00.000Z') });
  });
});
