import { EventEmitter } from 'node:events';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AutopilotRun } from '@taskmaster/shared';
import { writeJsonAtomic } from '../util/json-file';
import { isRecord } from '../util/values';

const KEY = /^[A-Za-z0-9_-]+$/;

export class AutopilotStore extends EventEmitter<{ changed: [] }> {
  readonly #dir: string;
  readonly #now: () => number;
  readonly #all = new Map<string, AutopilotRun>();

  constructor(deps: { dir: string; now?: () => number }) {
    super();
    this.#dir = deps.dir;
    this.#now = deps.now ?? Date.now;
    mkdirSync(deps.dir, { recursive: true });
    for (const name of readdirSync(deps.dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(deps.dir, name), 'utf8'));
        if (!isRecord(parsed) || typeof parsed.key !== 'string' || typeof parsed.stage !== 'string' || !KEY.test(parsed.key)) throw new Error('not an autopilot run');
        this.#all.set(parsed.key, parsed as unknown as AutopilotRun);
      } catch (error) {
        console.error(`taskmaster: skipping autopilot file ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  get(key: string): AutopilotRun | undefined {
    return this.#all.get(key);
  }

  list(): AutopilotRun[] {
    return [...this.#all.values()].sort((a, b) => b.startedAt - a.startedAt || (a.key < b.key ? 1 : -1));
  }

  save(run: AutopilotRun): AutopilotRun {
    if (!KEY.test(run.key)) throw new Error(`bad autopilot key ${run.key}`);
    const next = { ...run, updatedAt: this.#now() };
    writeJsonAtomic(join(this.#dir, `${run.key}.json`), next);
    this.#all.set(run.key, next);
    this.emit('changed');
    return next;
  }
}
