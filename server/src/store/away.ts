import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AwayState } from '@taskmaster/shared';
import { writeJsonAtomic } from '../util/json-file';
import { isRecord } from '../util/values';
import type { Ledger } from './ledger';

// Whether Meet is away from the desk: a manual switch, saved in `file` so that a restart keeps it. Each flip is one
// `away.changed` ledger row.

export interface AwayStoreDeps { file: string; ledger: Ledger; now?: () => number }

interface Events { changed: [AwayState] }

const OFF: AwayState = { on: false, changedAt: null, by: null };

function read(file: string): AwayState {
  try {
    const saved: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(saved) || typeof saved.on !== 'boolean') return OFF;
    return {
      on: saved.on,
      changedAt: typeof saved.changedAt === 'number' ? saved.changedAt : null,
      by: saved.by === 'board' || saved.by === 'slack' ? saved.by : null,
    };
  } catch {
    return OFF;
  }
}

export class AwayStore extends EventEmitter<Events> {
  readonly #deps: AwayStoreDeps;
  #state: AwayState;

  constructor(deps: AwayStoreDeps) {
    super();
    this.#deps = deps;
    this.#state = read(deps.file);
  }

  get(): AwayState {
    return this.#state;
  }

  /** Flips the switch; setting it to what it already is changes nothing and writes no row. */
  set(on: boolean, by: NonNullable<AwayState['by']>): AwayState {
    if (on === this.#state.on) return this.#state;
    this.#state = { on, changedAt: (this.#deps.now ?? Date.now)(), by };
    try {
      writeJsonAtomic(this.#deps.file, this.#state);
      this.#deps.ledger.append({ event: 'away.changed', sessionId: null, repo: null, agentId: null, agentType: null, cliVersion: null, payload: { on, by } });
    } catch (error) {
      console.error(`taskmaster: saving the away switch failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.emit('changed', this.#state);
    return this.#state;
  }
}
