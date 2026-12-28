import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelInput, ModelOutput } from '../../src/learn/model';
import { Learner } from '../../src/learn/learner';
import { LessonStore } from '../../src/learn/store';
import { GlossaryStore } from '../../src/store/glossary';
import { Ledger } from '../../src/store/ledger';

// A learner over real stores on a temp directory, with a model the test scripts. A helper, not a test.

export const T0 = 1_800_000_000_000;
export const DAY = 86_400_000;

export interface Say { match?: 'rule' | 'lesson' | 'new'; ref?: string; wording?: string; standing?: boolean; contradicts?: boolean; verdict?: 'lesson' | 'task' | 'none'; }

export function learnRig(root: string, options: { maxOpenProposals?: number; batchSize?: number; lock?: boolean } = {}) {
  const ledger = new Ledger(join(root, 'ledger'));
  const clock = { t: T0 };
  const glossary = new GlossaryStore({ dir: join(root, 'glossary'), ledger, workspaceRoot: '/ws', now: () => clock.t });
  glossary.load();
  const store = new LessonStore({ dir: join(root, 'learn'), now: () => clock.t });
  store.load();
  const claudeHome = join(root, 'claude');
  const script = { says: new Map<string, Say>(), fail: null as string | null, failOnCall: 0, inputs: [] as ModelInput[], hang: false };
  const model = {
    async ask(input: ModelInput, signal?: AbortSignal): Promise<ModelOutput> {
      script.inputs.push(input);
      if (script.hang) await new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped'))));
      if (script.fail !== null && (script.failOnCall === 0 || script.failOnCall === script.inputs.length)) throw new Error(script.fail);
      const results = input.candidates.map((candidate, index) => {
        const say = script.says.get(candidate.text) ?? { verdict: 'task' as const };
        return { n: index + 1, verdict: say.verdict ?? 'lesson', match: say.match ?? 'none', ref: say.ref ?? '', wording: say.wording ?? '', standing: say.standing ?? false, contradicts: say.contradicts ?? false };
      });
      return { output: { results }, inputTokens: 100, outputTokens: 10, costUsd: 0.01 };
    },
  };
  const learner = new Learner({
    ledger, glossary, store, model, claudeHome, now: () => clock.t, workspaceRoot: join(root, 'ws'), ...(options.lock === true ? { lockDir: join(root, 'learn') } : {}),
    config: { enabled: true, hour: 6, model: 'claude-sonnet-5-5', maxOpenProposals: options.maxOpenProposals ?? 3, batchSize: options.batchSize ?? 40 },
  });
  let seq = 0;
  const row = (event: string, sessionId: string | null, at: number, payload: Record<string, unknown>, repo: string | null = 'Backend/x') =>
    ledger.append({ event, sessionId, repo, agentId: null, agentType: null, cliVersion: null, payload, at });
  /** A session with a brief, then each text as a follow-up one minute after the other. */
  const session = (id: string, texts: string[], repo = 'Backend/x', start = T0 - DAY) => {
    row('prompt', id, start, { text: `brief ${id}`, at: start }, repo);
    return texts.map((text, index) => row('prompt', id, start + (index + 1) * 60_000, { text, at: start + (index + 1) * 60_000 }, repo));
  };
  const memory = (project: string, name: string, text: string, mtime: number) => {
    const dir = join(claudeHome, 'projects', project, 'memory');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, text);
    utimesSync(path, mtime / 1000, mtime / 1000);
    seq += 1;
    return path;
  };
  return { ledger, glossary, store, learner, root, script, clock, row, session, memory, claudeHome, seq: () => seq };
}
