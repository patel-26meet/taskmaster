import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, repoFromCwd, resolveConfigPath, type Config } from '../config';
import { GlossaryStore } from '../store/glossary';
import { KbStore } from '../store/kb';
import { Ledger } from '../store/ledger';

/** Where `main` writes. The process's own stdout and stderr by default; the tests pass their own. */
export interface Io {
  out(text: string): void;
  err(text: string): void;
}

/** The command line is wrong. `usage` is what goes under the message. */
export class UsageError extends Error {
  readonly usage: string;

  constructor(message: string, usage: string) {
    super(message);
    this.usage = usage;
  }
}

/** Runs the parser, and turns its complaints about the command line into a UsageError that shows `usage`. */
export function parsing<T>(usage: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_')) {
      throw new UsageError(error.message.replace(/\. To specify a positional argument[\s\S]*$/, ''), usage);
    }
    throw error;
  }
}

/** The options every vocab and kb command takes. */
export const COMMON = { data: { type: 'string' }, config: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SERVER_TIMEOUT_MS = 500;

/** What a command needs to know about where things are: the repo's config, or `--data` over it. */
export interface Env {
  config: Config;
  /** The server's port; null when --data names another directory than the repo's, which only the files can serve. */
  port: number | null;
  glossaryDir: string;
  kbDir: string;
  learnDir: string;
  ledgerDir: string;
}

export function resolveEnv(data: string | undefined, configPath?: string): Env {
  const config = loadConfig(configPath === undefined ? resolveConfigPath(REPO_ROOT) : resolve(configPath));
  const port = Number(process.env.TASKMASTER_PORT || process.env.WORKBUS_PORT);
  const base = { config, port: Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : config.port };
  if (data === undefined || resolve(data) === resolve(config.dataDir)) {
    return { ...base, glossaryDir: config.glossaryDir, kbDir: config.kbDir, learnDir: join(config.dataDir, 'learn'), ledgerDir: join(config.dataDir, 'ledger') };
  }
  const dir = resolve(data);
  return { ...base, port: null, glossaryDir: join(dir, 'glossary'), kbDir: join(dir, 'kb'), learnDir: join(dir, 'learn'), ledgerDir: join(dir, 'ledger') };
}

/** The repo of the working directory as the stores name it, or null outside the workspace. */
export function cwdRepo(env: Env): string | null {
  const repo = repoFromCwd(process.cwd(), env.config.workspaceRoot);
  return isAbsolute(repo) ? null : repo;
}

/** The stores on the files, loaded in the order the kb needs (the glossary first), with a ledger on the same data dir. */
export function openStores(env: Env): { glossary: GlossaryStore; kb: KbStore } {
  const ledger = new Ledger(env.ledgerDir);
  const glossary = new GlossaryStore({ dir: env.glossaryDir, ledger, workspaceRoot: env.config.workspaceRoot });
  const kb = new KbStore({ dir: env.kbDir, ledger, glossary });
  glossary.load();
  kb.load();
  return { glossary, kb };
}

class Unreachable extends Error {}

const NOT_CONNECTED = ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ECONNRESET'];

export interface ApiOptions {
  body?: unknown;
  /** The message for a 404, in place of the server's "not found". */
  notFound?: string;
}

/** One call to the server's API: the parsed JSON of the answer (null for none). A refusal (4xx, 5xx) throws with the server's message. */
export type Api = <R>(method: 'GET' | 'POST', path: string, options?: ApiOptions) => Promise<R>;

function serverApi(port: number): Api {
  return async <R>(method: 'GET' | 'POST', path: string, options: ApiOptions = {}): Promise<R> => {
    // A write that was sent and not answered in time may have been applied: it must not be written again from the files.
    const unanswered = (error: unknown): Error => {
      const code = error instanceof Error && error.cause instanceof Error && 'code' in error.cause ? String(error.cause.code) : '';
      if (method === 'GET' || NOT_CONNECTED.includes(code)) return new Unreachable();
      const list = path.startsWith('/api/kb') ? 'kb' : path.startsWith('/api/learn') ? 'learn' : 'vocab';
      return new Error(`the server did not answer in time; it may have written it, check with "taskmaster ${list} list"`);
    };
    let response: Response;
    let text: string;
    try {
      response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
        method,
        signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
        ...(options.body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(options.body) }),
      });
      text = await response.text();
    } catch (error) {
      throw unanswered(error);
    }
    let parsed: unknown = null;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch { /* not JSON: the status says enough */ }
    if (response.status >= 400) {
      if (response.status === 404 && options.notFound !== undefined) throw new Error(options.notFound);
      const message = typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string' ? parsed.error : '';
      throw new Error(message === '' ? `the server answered ${String(response.status)}` : message);
    }
    return parsed as R;
  };
}

/**
 * Runs `server` against the API on `port`, or `fallback` on the files when nothing answers there (refused, or a read with no
 * answer in 500 ms) or the port is null. A refusal from a server that is up is not a reason to fall back: it throws.
 */
export async function withServer<T>(port: number | null, server: (api: Api) => Promise<T> | T, fallback: () => Promise<T> | T): Promise<T> {
  if (port === null) return fallback();
  try {
    return await server(serverApi(port));
  } catch (error) {
    if (error instanceof Unreachable) return fallback();
    throw error;
  }
}

/** Prints a JSON document, or the text. */
export function emit(io: Io, json: boolean, value: unknown, text: () => string): void {
  io.out(json ? `${JSON.stringify(value, null, 2)}\n` : text());
}

export function repoOption(value: string): string | null {
  return value === 'outside' ? null : value === 'workspace' ? '.' : value;
}

/** A repo as the API's query string takes it. */
export function repoParam(repo: string | null): string {
  return repo === null ? 'outside' : repo;
}

/** --session, or the environment's CLAUDE_CODE_SESSION_ID (older: CLAUDE_SESSION_ID) when it is not given. */
export function sessionOption(value: string | undefined): string | null {
  const given = [value, process.env.CLAUDE_CODE_SESSION_ID, process.env.CLAUDE_SESSION_ID].find((v) => v !== undefined && v.trim() !== '');
  return given === undefined ? null : given.trim();
}
