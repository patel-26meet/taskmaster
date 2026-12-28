import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MemoryFile } from '@taskmaster/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { DataRig } from '../helpers/stores';
import { dataRig } from '../helpers/stores';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-api-memory-');
const rigs: DataRig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.app.close();
});

async function rig() {
  const claudeHome = tempDir();
  const made = await dataRig(tempDir(), claudeHome);
  rigs.push(made);
  return { ...made, claudeHome };
}

function memory(claudeHome: string, project: string, name: string, text: string): string {
  const dir = join(claudeHome, 'projects', project, 'memory');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text);
  return join(dir, name);
}

describe('/api/memory', () => {
  it('lists every memory .md, sorted by project and name, and nothing else', async () => {
    const r = await rig();
    memory(r.claudeHome, '-b', 'two.md', 'two');
    memory(r.claudeHome, '-a', 'one.md', 'one!');
    memory(r.claudeHome, '-a', 'notes.txt', 'not markdown');
    writeFileSync(join(r.claudeHome, 'projects', '-a', 'session.jsonl'), '{}');
    mkdirSync(join(r.claudeHome, 'projects', '-a', 'memory', 'sub'));
    writeFileSync(join(r.claudeHome, 'projects', '-a', 'memory', 'sub', 'deep.md'), 'deep');

    const listed = await r.call('GET', '/api/memory');
    expect(listed.body.map((file: MemoryFile) => [file.project, file.name, file.bytes])).toEqual([['-a', 'one.md', 4], ['-b', 'two.md', 3]]);
    expect(listed.body[0].path).toBe(join(r.claudeHome, 'projects', '-a', 'memory', 'one.md'));
  });

  it('lists nothing when there are no projects', async () => {
    expect((await (await rig()).call('GET', '/api/memory')).body).toEqual([]);
  });

  it('reads a memory file', async () => {
    const r = await rig();
    const path = memory(r.claudeHome, '-a', 'one.md', 'hello');
    expect((await r.call('GET', `/api/memory/file?path=${encodeURIComponent(path)}`)).body).toEqual({ path, text: 'hello' });
  });

  it('refuses a path outside the memory folders: a .., another file, a symlink out', async () => {
    const r = await rig();
    const inside = memory(r.claudeHome, '-a', 'one.md', 'hello');
    writeFileSync(join(r.claudeHome, 'settings.json'), '{"secret":1}');
    writeFileSync(join(r.claudeHome, 'projects', '-a', 'session.jsonl'), '{}');
    const outside = join(tempDir(), 'outside.md');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, join(r.claudeHome, 'projects', '-a', 'memory', 'link.md'));
    const refused = [
      join(r.claudeHome, 'projects', '-a', 'memory', '..', '..', '..', 'settings.json'),
      '../settings.json',
      join(r.claudeHome, 'settings.json'),
      join(r.claudeHome, 'projects', '-a', 'session.jsonl'),
      join(r.claudeHome, 'projects', '-a', 'memory', 'link.md'),
      '/etc/passwd',
      join(r.claudeHome, 'projects', '-a', 'memory', 'nothing-here.txt'),
    ];
    for (const path of refused) expect((await r.call('GET', `/api/memory/file?path=${encodeURIComponent(path)}`)).status, path).toBe(403);
    expect((await r.call('GET', `/api/memory/file?path=${encodeURIComponent(inside)}`)).status).toBe(200);
    expect((await r.call('GET', '/api/memory/file')).status).toBe(400);
    expect((await r.call('GET', `/api/memory/file?path=${encodeURIComponent(join(r.claudeHome, 'projects', '-a', 'memory', 'gone.md'))}`)).status).toBe(404);
    const listed = await r.call('GET', '/api/memory');
    expect(listed.body.map((file: MemoryFile) => file.name)).toEqual(['one.md']);
  });

  it('writes nothing: there is no write route', async () => {
    const r = await rig();
    expect((await r.call('PUT', '/api/memory/file?path=x', {})).status).toBe(404);
  });
});
