import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { kebab, type RepoGroup } from '@taskmaster/shared';
import type { Ledger } from '../store/ledger';
import { writeJsonAtomic } from '../util/json-file';
import { isRecord } from '../util/values';

export const GROUP_NAME_MAX = 40;
export const GROUP_REPOS_MAX = 6;

export class RepoGroupStore {
  readonly #dir: string;
  readonly #ledger: Ledger;
  readonly #all = new Map<string, RepoGroup>();

  constructor(deps: { dir: string; ledger: Ledger }) {
    this.#dir = deps.dir;
    this.#ledger = deps.ledger;
    let names: string[] = [];
    try { names = readdirSync(deps.dir); } catch { /* the directory appears on the first save */ }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const g: unknown = JSON.parse(readFileSync(join(deps.dir, name), 'utf8'));
        if (!isRecord(g) || typeof g.slug !== 'string' || typeof g.name !== 'string' || !Array.isArray(g.repos) || !g.repos.every((r) => typeof r === 'string')) throw new Error('not a repo group');
        if (`${g.slug}.json` !== name) throw new Error(`slug ${g.slug} does not match the file name`);
        this.#all.set(g.slug, { slug: g.slug, name: g.name, repos: g.repos as string[] });
      } catch (error) {
        console.error(`taskmaster: skipping repo group file ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  list(): RepoGroup[] {
    return [...this.#all.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  save(input: { name: string; repos: string[] }): RepoGroup {
    const name = input.name.trim();
    if (name.length < 1 || name.length > GROUP_NAME_MAX) throw new Error(`name must be 1 to ${String(GROUP_NAME_MAX)} characters`);
    const slug = kebab(name);
    if (slug === '') throw new Error('name needs a letter or digit');
    if (input.repos.length < 1 || input.repos.length > GROUP_REPOS_MAX) throw new Error(`a group has 1 to ${String(GROUP_REPOS_MAX)} repos`);
    if (new Set(input.repos).size !== input.repos.length) throw new Error('repos must be distinct');
    const group: RepoGroup = { slug, name, repos: [...input.repos] };
    writeJsonAtomic(join(this.#dir, `${slug}.json`), group);
    this.#all.set(slug, group);
    this.#log('repoGroup.saved', group);
    return group;
  }

  delete(slug: string): boolean {
    const group = this.#all.get(slug);
    const file = join(this.#dir, `${slug}.json`);
    if (group === undefined || resolve(dirname(file)) !== resolve(this.#dir)) return false;
    rmSync(file, { force: true });
    this.#all.delete(slug);
    this.#log('repoGroup.deleted', group);
    return true;
  }

  #log(event: string, group: RepoGroup): void {
    try {
      this.#ledger.append({ event, sessionId: null, repo: group.repos[0] ?? null, agentId: null, agentType: null, cliVersion: null, payload: { ...group } });
    } catch (error) {
      console.error(`taskmaster: writing ${event} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
