import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderEntryLine } from '@taskmaster/shared';
import { CAP } from '../src/glossary/render';
import { GlossaryStore } from '../src/store/glossary';
import { Ledger } from '../src/store/ledger';
import { useTempDirs } from './helpers/temp';

const tempDir = useTempDirs('taskmaster-seed-');
const exampleGlossary = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'glossary');

const P2 = ['order'];
const P1 = ['hold', 'branches'];

function load(): GlossaryStore {
  const store = new GlossaryStore({ dir: exampleGlossary, ledger: new Ledger(join(tempDir(), 'ledger')), workspaceRoot: tempDir() });
  store.load();
  return store;
}

describe('the example glossary', () => {
  it('loads with no invalid file and the expected counts', () => {
    const store = load();
    expect(store.invalid).toEqual([]);
    expect(store.list()).toHaveLength(7);
    expect(store.list({ kind: 'term' })).toHaveLength(3);
    expect(store.list({ kind: 'rule' })).toHaveLength(4);
  });

  it('gives every term an example and a not', () => {
    for (const term of load().list({ kind: 'term' })) {
      expect(term.examples, term.slug).toHaveLength(1);
      expect(term.examples[0]?.say, term.slug).toBeTruthy();
      expect(term.examples[0]?.infer, term.slug).toBeTruthy();
      expect(term.not, term.slug).toBeTruthy();
    }
  });

  it('sets the priorities as listed', () => {
    const store = load();
    for (const entry of store.list()) {
      const want = P2.includes(entry.slug) ? 2 : P1.includes(entry.slug) ? 1 : 0;
      expect(entry.priority, entry.slug).toBe(want);
    }
  });

  it('renders every repo within the cap, with every rule and an honest omission marker', () => {
    const store = load();
    for (const render of store.renderAll(() => null)) {
      const asked = render.repo === '' ? null : render.repo;
      const label = String(asked);
      expect(render.block.length, label).toBeLessThanOrEqual(CAP);
      for (const rule of store.list({ kind: 'rule', repo: asked })) {
        expect(render.block, `${label} ${rule.slug}`).toContain(renderEntryLine(rule, asked));
        expect(render.included, label).toContain(rule.slug);
      }
      if (render.omitted.length > 0) {
        expect(render.block, label).toContain(`[taskmaster: ${render.omitted.length} entries omitted; the board shows which]`);
        expect(render.overCap, label).toBe(true);
      } else {
        expect(render.overCap, label).toBe(false);
      }
    }
  });
});
