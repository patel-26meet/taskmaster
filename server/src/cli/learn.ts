import { connect } from 'node:net';
import { parseArgs } from 'node:util';
import type { LearnState, Lesson } from '@taskmaster/shared';
import { Learner } from '../learn/learner';
import { lockHolder } from '../learn/lock';
import { claudeModel, type LearnModel } from '../learn/model';
import { LessonStore } from '../learn/store';
import { realExec } from '../dispatch/exec';
import { COMMON, UsageError, emit, openStores, parsing, resolveEnv, withServer, type Io } from './client';
import { Ledger } from '../store/ledger';

export const LEARN_USAGE = `Usage: taskmaster learn <command> [options]

Commands:
  run      Read what Meet told his sessions since the last run and keep the lessons (one Claude call per 40 prompts); waits for the end
  list     One line per lesson: id  status  observations  text

Every command takes --data <dir> (default: the repo's dataDir), --config <file> and --json.
They go through the server when it is running, and to the files when it is not.
`;

/** Whether anything accepts a connection on the port, however it answers. */
const portAnswers = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('timeout', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
  });

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function line(lesson: Lesson): string {
  return `${lesson.id}  ${lesson.status}${lesson.slug === null ? '' : `:${lesson.slug}`}  ${String(lesson.observations.length)}  ${lesson.text}\n`;
}

function runText(state: LearnState): string {
  const run = state.lastRun;
  if (run === null) return 'no run yet\n';
  return run.ok
    ? `candidates ${String(run.candidates)}, observed ${String(run.observed)}, proposed ${String(run.proposed)}, tokens ${String(run.inputTokens + run.outputTokens)}, ${String(Math.round(run.ms / 1000))}s\n`
    : `the run failed: ${run.reason ?? 'unknown'}\n`;
}

async function runNow(args: readonly string[], io: Io): Promise<number> {
  const { values } = parsing(LEARN_USAGE, () => parseArgs({ args: [...args], options: { ...COMMON }, allowPositionals: false }));
  const env = resolveEnv(values.data, values.config);
  const state = await withServer(
    env.port,
    async (api) => {
      try {
        await api('POST', '/api/learn/run');
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'a run is going') throw error;
      }
      // A busy server may miss one poll; the files are not read for it, a second run must not start beside the first.
      let missed = 0;
      for (;;) {
        await sleep(2000);
        try {
          const now = await api<LearnState>('GET', '/api/learn');
          if (!now.running) return now;
          missed = 0;
        } catch {
          if ((missed += 1) > 30) throw new Error('the server stopped answering; check with "taskmaster learn list"');
        }
      }
    },
    async () => {
      const dir = env.learnDir;
      if (env.port !== null && await portAnswers(env.port)) throw new Error(`a server answers on port ${String(env.port)}; a second run must not start beside it. Try again, or stop the server`);
      if (lockHolder(dir) !== null) throw new Error('a run is going in another process; try again when it is done');
      const store = new LessonStore({ dir });
      store.load();
      const { glossary } = openStores(env);
      const model: LearnModel = process.env.VITEST === undefined
        ? claudeModel({ exec: realExec, dir, model: env.config.learn.model })
        : { ask: () => Promise.reject(new Error('no learner model in tests')) };
      const learner = new Learner({
        ledger: new Ledger(env.ledgerDir), glossary, store, model, claudeHome: env.config.claudeHome, config: env.config.learn, workspaceRoot: env.config.workspaceRoot, lockDir: dir,
      });
      if ((await learner.run()) === null) throw new Error('a run is going in another process; try again when it is done');
      return { lessons: store.list(), lastRun: store.lastRun, watermark: store.watermark, running: false, enabled: true };
    },
  );
  emit(io, values.json === true, state.lastRun, () => runText(state));
  return state.lastRun !== null && !state.lastRun.ok ? 1 : 0;
}

async function list(args: readonly string[], io: Io): Promise<number> {
  const { values } = parsing(LEARN_USAGE, () => parseArgs({ args: [...args], options: { ...COMMON }, allowPositionals: false }));
  const env = resolveEnv(values.data, values.config);
  const lessons = await withServer(
    env.port,
    async (api) => (await api<LearnState>('GET', '/api/learn')).lessons,
    () => {
      const store = new LessonStore({ dir: env.learnDir });
      store.load();
      return store.list();
    },
  );
  emit(io, values.json === true, lessons, () => (lessons.length === 0 ? 'no lessons\n' : lessons.map(line).join('')));
  return 0;
}

export async function learnCommand(args: readonly string[], io: Io): Promise<number> {
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h' || command === 'help' || rest.includes('--help') || rest.includes('-h')) {
    io.out(LEARN_USAGE);
    return 0;
  }
  if (command === 'run') return runNow(rest, io);
  if (command === 'list') return list(rest, io);
  throw new UsageError(command === undefined ? 'learn needs a command' : `unknown learn command "${command}"`, LEARN_USAGE);
}
