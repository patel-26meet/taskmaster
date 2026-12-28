import { EventEmitter } from 'node:events';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dispatchTitle, type Dispatch, type DispatchStart, type ExtraRepo } from '@taskmaster/shared';
import { ulid } from 'ulid';
import type { Ledger } from '../store/ledger';
import { truncateLarge } from '../store/ledger';
import { writeJsonAtomic } from '../util/json-file';
import { isRecord } from '../util/values';

export interface DispatchStoreDeps { dir: string; ledger: Ledger; now?: () => number; }

export class DispatchStore extends EventEmitter<{ changed: [Dispatch[]] }> {
  readonly #deps: DispatchStoreDeps;
  readonly #now: () => number;
  readonly #all = new Map<string, Dispatch>();

  constructor(deps: DispatchStoreDeps) {
    super();
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    mkdirSync(deps.dir, { recursive: true });
    for (const name of readdirSync(deps.dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(deps.dir, name), 'utf8'));
        if (!isRecord(parsed) || typeof parsed.id !== 'string' || !Array.isArray(parsed.runs) || typeof parsed.createdAt !== 'number') throw new Error('not a dispatch');
        this.#all.set(parsed.id, { ...(parsed as unknown as Dispatch), extraRepos: Array.isArray(parsed.extraRepos) ? (parsed.extraRepos as ExtraRepo[]) : [], extraPrefix: typeof parsed.extraPrefix === 'string' ? parsed.extraPrefix : '', branchMade: Array.isArray(parsed.branchMade) ? (parsed.branchMade as string[]) : [], worktreesReused: Array.isArray(parsed.worktreesReused) ? (parsed.worktreesReused as string[]) : [], ticket: typeof parsed.ticket === 'string' ? parsed.ticket : null, resumedFrom: typeof parsed.resumedFrom === 'string' ? parsed.resumedFrom : null, drift: Array.isArray(parsed.drift) ? (parsed.drift as Dispatch['drift']) : [] });
      } catch (error) {
        console.error(`taskmaster: skipping dispatch file ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  create(start: Required<Omit<DispatchStart, 'title' | 'extraRepos' | 'branch' | 'reuseBranch' | 'ticket'>> & { title: string | null; repoDir: string; extraRepos?: ExtraRepo[]; branch?: string | null; ticket?: string | null; resumedFrom?: string | null }): Dispatch {
    const at = this.#now();
    const d: Dispatch = {
      id: ulid(at), title: start.title, repo: start.repo, repoDir: start.repoDir, cwd: null, worktree: null, branch: start.branch ?? null,
      extraRepos: start.extraRepos ?? [], extraPrefix: '', branchMade: [], worktreesReused: [], ticket: start.ticket ?? null, resumedFrom: start.resumedFrom ?? null, drift: [],
      brief: start.brief, route: start.route, model: start.model, effort: start.effort,
      permissionMode: start.permissionMode, useWorktree: start.useWorktree,
      status: 'starting', runs: [], queue: [], fellBack: false, error: null, notified: [], createdAt: at, updatedAt: at,
    };
    this.#save(d);
    this.log('dispatch.created', d, { ...d, displayTitle: dispatchTitle(d).text });
    this.#changed();
    return d;
  }

  get(id: string): Dispatch | undefined {
    return this.#all.get(id);
  }

  list(): Dispatch[] {
    return [...this.#all.values()].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  }

  update(id: string, patch: Partial<Dispatch>): Dispatch {
    const current = this.#all.get(id);
    if (current === undefined) throw new Error(`no dispatch ${id}`);
    const next: Dispatch = { ...current, ...patch, id, updatedAt: Math.max(this.#now(), current.updatedAt + 1) };
    this.#save(next);
    this.#changed();
    return next;
  }

  /** The agents id of a background session is the first 8 characters of its session id, so a run seen only by it still matches. */
  bySession(sessionId: string, agentsId: string | null = null): Dispatch | undefined {
    const short = sessionId.slice(0, 8);
    const owns = (r: Dispatch['runs'][number]): boolean => r.sessionId === sessionId || (r.agentsId !== null && (r.agentsId === short || r.agentsId === agentsId));
    for (const d of this.#all.values()) if (d.runs.some(owns)) return d;
    return undefined;
  }

  extraReposOf(sessionId: string, cwd: string | null): string[] {
    const own = sessionId.startsWith('dispatch:') ? this.#all.get(sessionId.slice('dispatch:'.length)) : this.bySession(sessionId);
    const inside = (d: Dispatch): boolean => d.status !== 'stopped' && d.status !== 'failed' && d.worktree !== null && cwd !== null && (cwd === d.worktree || cwd.startsWith(`${d.worktree}/`));
    const d = own ?? this.list().find(inside);
    return d?.extraRepos.map((e) => e.repo) ?? [];
  }

  log(event: string, d: Dispatch, payload: Record<string, unknown>): void {
    try {
      this.#deps.ledger.append({
        event, sessionId: d.runs.at(-1)?.sessionId ?? null, repo: d.repo, agentId: null, agentType: null,
        cliVersion: null, payload: truncateLarge(payload),
      });
    } catch (error) {
      console.error(`taskmaster: writing ${event} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A ledger row for something that belongs to no dispatch yet. */
  note(event: string, sessionId: string | null, payload: Record<string, unknown>): void {
    try {
      this.#deps.ledger.append({ event, sessionId, repo: null, agentId: null, agentType: null, cliVersion: null, payload: truncateLarge(payload) });
    } catch (error) {
      console.error(`taskmaster: writing ${event} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #save(d: Dispatch): void {
    this.#all.set(d.id, d);
    writeJsonAtomic(join(this.#deps.dir, `${d.id}.json`), d);
  }

  #changed(): void {
    this.emit('changed', this.list());
  }
}
