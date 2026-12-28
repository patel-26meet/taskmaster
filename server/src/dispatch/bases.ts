import type { Ledger } from '../store/ledger';
import { readJsonMap, writeJsonAtomic } from '../util/json-file';

export class RepoBases {
  readonly #file: string;
  readonly #ledger: Ledger;
  readonly #map = new Map<string, string>();

  constructor(deps: { file: string; ledger: Ledger }) {
    this.#file = deps.file;
    this.#ledger = deps.ledger;
    for (const [repo, branch] of readJsonMap(deps.file, (v): v is string => typeof v === 'string' && v !== '')) this.#map.set(repo, branch);
  }

  get(repo: string): string | null {
    return this.#map.get(repo) ?? null;
  }

  set(repo: string, branch: string): void {
    this.#map.set(repo, branch);
    writeJsonAtomic(this.#file, this.all());
    try {
      this.#ledger.append({ event: 'repoBase.saved', sessionId: null, repo, agentId: null, agentType: null, cliVersion: null, payload: { repo, branch } });
    } catch (error) {
      console.error(`taskmaster: writing repoBase.saved failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  all(): Record<string, string> {
    return Object.fromEntries([...this.#map].sort(([a], [b]) => (a < b ? -1 : 1)));
  }
}
