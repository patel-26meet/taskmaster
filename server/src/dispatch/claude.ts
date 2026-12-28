import type { Dispatch } from '@taskmaster/shared';
import type { AgentsEntry } from '../sources/agents';
import type { Exec } from './exec';

const START_MS = 30_000;
const STOP_MS = 15_000;
const WAIT_MS = 10_000;
const FINISHED: ReadonlySet<string> = new Set(['done', 'failed', 'stopped']);

export function claudeStartArgs(d: Dispatch): string[] {
  return [
    '--bg', ...(d.title ? ['--name', d.title] : []), '--permission-mode', d.permissionMode,
    ...(d.model ? ['--model', d.model] : []),
    ...(d.effort ? ['--effort', d.effort] : []),
    ...d.extraRepos.flatMap((e) => ['--add-dir', e.worktree ?? e.repoDir]),
    ...(d.brief === '' ? [] : ['--', d.brief]),
  ];
}

export function claudeResumeArgs(sessionId: string, text: string): string[] {
  return ['--bg', '--resume', sessionId, '--', text];
}

export function claudePlainResumeArgs(sessionId: string): string[] {
  return ['--bg', '--resume', sessionId];
}

export function parseCopy(stdout: string): string | null {
  return /started a copy (?:of that conversation )?as ([0-9a-f]{8})/.exec(stdout)?.[1] ?? null;
}

export function parseBgId(stdout: string): string | null {
  return /backgrounded · ([0-9a-f]{8})/.exec(stdout)?.[1] ?? null;
}

export interface ClaudeRunnerDeps {
  exec: Exec;
  agents: () => Promise<AgentsEntry[]>;
  alive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  settleMs: number;
  now?: () => number;
}

export class ClaudeRunner {
  constructor(private readonly deps: ClaudeRunnerDeps) {}

  private async run(args: string[], cwd: string, timeoutMs: number): Promise<string> {
    const r = await this.deps.exec('claude', args, { cwd, timeoutMs });
    if (r.code !== 0) {
      const text = `${r.stderr}\n${r.stdout}`;
      const trust = text.split('\n').find((l) => l.includes('Workspace not trusted'));
      throw new Error(trust?.trim() ?? (r.stderr.trim() || r.stdout.trim() || `claude exited ${r.code}`));
    }
    return r.stdout;
  }

  async start(d: Dispatch): Promise<{ agentsId: string; sessionId: string | null }> {
    const stdout = await this.run(claudeStartArgs(d), d.worktree ?? d.repoDir, START_MS);
    if (stdout.includes('Workspace not trusted')) throw new Error(stdout.split('\n').find((l) => l.includes('Workspace not trusted'))!.trim());
    const agentsId = parseBgId(stdout);
    if (agentsId === null) throw new Error('claude did not report a session id');
    const now = this.deps.now ?? Date.now;
    const deadline = now() + WAIT_MS;
    for (;;) {
      const hit = (await this.deps.agents()).find((r) => r.id === agentsId);
      if (hit) return { agentsId, sessionId: hit.sessionId };
      if (now() >= deadline) break;
      await this.deps.sleep(1000);
    }
    return { agentsId, sessionId: null };
  }

  async reply(target: { agentsId: string; sessionId: string; cwd: string }, text: string): Promise<{ agentsId: string; resumedAt: number }> {
    if (this.#live(await this.deps.agents(), target.sessionId, target.agentsId) !== undefined) throw new Error('still running');
    await this.deps.sleep(this.deps.settleMs);
    const resumedAt = (this.deps.now ?? Date.now)();
    const stdout = await this.run(claudeResumeArgs(target.sessionId, text), target.cwd, START_MS);
    await this.refuseCopy(stdout, 'reply');
    return { agentsId: parseBgId(stdout) ?? target.agentsId, resumedAt };
  }

  async resume(sessionId: string, cwd: string, agentsId: string | null = null): Promise<{ agentsId: string; sessionId: string }> {
    if (this.#live(await this.deps.agents(), sessionId, agentsId) !== undefined) throw new Error('still running');
    const stdout = await this.run(claudePlainResumeArgs(sessionId), cwd, START_MS);
    await this.refuseCopy(stdout, 'resume');
    const now = this.deps.now ?? Date.now;
    const deadline = now() + WAIT_MS;
    let hit = this.#live(await this.deps.agents(), sessionId, null);
    while (hit === undefined && now() < deadline) {
      await this.deps.sleep(1000);
      hit = this.#live(await this.deps.agents(), sessionId, null);
    }
    const id = hit?.id ?? parseBgId(stdout);
    if (id === null) throw new Error('claude did not report a session id');
    return { agentsId: id, sessionId };
  }

  /**
   * A row under the run's agents id or session id: a live pid is live whatever its state; with no pid the state decides.
   * Blocked with no pid is a worker Claude retired while it waited: the list keeps saying blocked for ever.
   */
  #live(rows: AgentsEntry[], sessionId: string, agentsId: string | null): AgentsEntry | undefined {
    return rows.find((r) => (r.sessionId === sessionId || (agentsId !== null && r.id === agentsId))
      && (r.pid !== null ? this.deps.alive(r.pid) : !FINISHED.has(r.state ?? '') && r.state !== 'blocked'));
  }

  private async refuseCopy(stdout: string, what: string): Promise<void> {
    const copy = parseCopy(stdout);
    if (copy === null) return;
    let detail = '';
    try {
      await this.stop(copy);
    } catch (e) {
      detail = `; could not stop copy ${copy}: ${e instanceof Error ? e.message : String(e)}`;
    }
    throw new Error(`${what} made a copy${detail}`);
  }

  async stop(agentsId: string): Promise<void> {
    await this.run(['stop', agentsId], process.cwd(), STOP_MS);
  }
}
