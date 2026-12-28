import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GlossaryEntry } from '@taskmaster/shared';
import { isRecord } from '../util/values';

const ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

export interface Judge {
  noul(state: unknown, questions: Record<string, string>, timeoutMs: number): Promise<{ probs: Record<string, number>; inputTokens: number | null; model: string }>;
}

// Errors name the step, never the request: the key is in the headers and must not reach a log.
export function jevJudge(key: string, model: string, fetchImpl: typeof fetch = fetch): Judge {
  return {
    async noul(state, questions, timeoutMs) {
      const wrapped = Object.fromEntries(Object.entries(questions).map(([slug, instructions]) => [slug, { type: 'noul', instructions }]));
      let response: Response;
      try {
        response = await fetchImpl(ENDPOINT, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'TypeSafe-Danger-Zone-Long-Context': 'true' },
          body: JSON.stringify({ model, state, questions: wrapped }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new Error('jev request failed');
      }
      if (!response.ok) throw new Error(`jev answered ${String(response.status)}`);
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new Error('jev answer is not JSON');
      }
      if (!isRecord(body) || !isRecord(body.answers)) throw new Error('jev answer has no answers');
      const probs: Record<string, number> = {};
      for (const slug of Object.keys(questions)) {
        const answer = body.answers[slug];
        const value = isRecord(answer) ? answer.noul : undefined;
        if (typeof value !== 'number' || !(value >= 0 && value <= 1)) throw new Error(`jev answer for ${slug} is not a probability`);
        probs[slug] = value;
      }
      const usage = isRecord(body.usage) ? body.usage.input_tokens : undefined;
      return { probs, inputTokens: typeof usage === 'number' ? usage : null, model: typeof body.model === 'string' ? body.model : model };
    },
  };
}

/** The environment variable first, else the key file under the home directory; null when neither gives a key. */
export function readTypesafeKey(env: NodeJS.ProcessEnv, home: string, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): string | null {
  const fromEnv = env.TYPESAFE_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  for (const dir of ['taskmaster', 'workbus']) {
    try {
      const key = read(join(home, '.config', dir, 'typesafe.key')).trim();
      if (key) return key;
    } catch {
      // not there: try the next name
    }
  }
  return null;
}

const QUESTION = (slug: string): string =>
  `Would an assistant answering \`prompt\` need Meet's definition of the glossary term \`glossary.${slug}\` to understand or act on the prompt correctly (the prompt uses the word, an alias, or refers to the concept without naming it)?`;

export function selectionState(repo: string | null, prompt: string, terms: GlossaryEntry[]): { state: unknown; questions: Record<string, string> } {
  const glossary: Record<string, unknown> = {};
  const questions: Record<string, string> = {};
  for (const term of terms) {
    const example = term.examples[0];
    glossary[term.slug] = {
      term: term.term, aliases: term.aliases, meaning: term.meaning,
      ...(term.not === null ? {} : { not: term.not }), ...(example === undefined ? {} : { example }),
    };
    questions[term.slug] = QUESTION(term.slug);
  }
  return { state: { repo, prompt, glossary }, questions };
}
