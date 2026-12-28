import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerLearnRoutes } from '../src/api/learn';
import { LessonStore } from '../src/learn/store';
import { run, useDeadServer, viaServer } from './helpers/cli-run';
import { useTempDirs } from './helpers/temp';
import { learnRig } from './learn/rig';

const tempDir = useTempDirs('taskmaster-cli-learn-');
const server = useDeadServer();
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

describe('learn', () => {
  it('lists the lessons from the files when no server answers', async () => {
    const data = tempDir();
    expect((await run('learn', 'list', '--data', data)).out).toBe('no lessons\n');
    const store = new LessonStore({ dir: join(data, 'learn') });
    store.load();
    const lesson = store.create('Never add a trailer.', 'watching', null);
    store.observe(lesson.id, { at: 1, sessionId: 's', repo: null, source: 'prompt', ref: 'r', quote: 'q', standing: false, contradicts: false });
    const text = (await run('learn', 'list', '--data', data)).out;
    expect(text).toBe(`${lesson.id}  watching  1  Never add a trailer.\n`);
    expect(JSON.parse((await run('learn', 'list', '--data', data, '--json')).out)).toHaveLength(1);
  });

  it('shows its usage, and complains about an unknown command', async () => {
    expect((await run('learn', '--help')).out).toContain('taskmaster learn <command>');
    const bad = await run('learn', 'dance');
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('unknown learn command "dance"');
  });

  it('starts a run on the server, waits for its end and prints the counts', async () => {
    const r = learnRig(tempDir());
    r.session('a', ['one']);
    const app = Fastify({ logger: false });
    registerLearnRoutes(app, { learner: r.learner, store: r.store });
    await app.listen({ port: 0, host: '127.0.0.1' });
    apps.push(app);
    server.use((app.server.address() as { port: number }).port);
    const data = tempDir();
    const out = await run('learn', 'run', ...viaServer(data));
    expect(out.code).toBe(0);
    expect(out.out).toMatch(/^candidates 1, observed 0, proposed 0, tokens 110, \d+s\n$/);
    expect((await run('learn', 'list', ...viaServer(data))).out).toBe('no lessons\n');
  });
});
