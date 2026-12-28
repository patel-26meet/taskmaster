import type { AutopilotAnswer } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import type { Autopilot } from '../autopilot/engine';
import type { Config } from '../config';
import { boundedText, originHook, TEXT_MAX } from './dispatch';

// Autopilot routes under /api/autopilot, behind the same Origin check as the dispatch routes.

const KEY = /^AS-\d+$/;

export interface AutopilotRouteDeps {
  autopilot: Pick<Autopilot, 'view' | 'start' | 'answer'>;
  config: Pick<Config, 'boardUrl'>;
}

const record = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);

const BARE = ['release', 'takeOver', 'fixNone', 'rerunCriteria', 'takeOff', 'dismiss'] as const;

/** A well-formed answer, or null. A note or text of more than TEXT_MAX characters, or one that is empty, is malformed. */
export function parseAnswer(body: unknown): AutopilotAnswer | null {
  const b = record(body);
  if (b === null || typeof b.action !== 'string') return null;
  const { action } = b;
  if ((BARE as readonly string[]).includes(action)) return { action } as AutopilotAnswer;
  if (action === 'sendBack') {
    const note = boundedText(b.note);
    return note === null ? null : { action, note };
  }
  if (action === 'reply') {
    const text = boundedText(b.text);
    return text === null ? null : { action, text };
  }
  if (action === 'fix') {
    const { picked } = b;
    const ok = Array.isArray(picked) && picked.length > 0 && picked.every((p) => typeof p === 'string' && p !== '' && p.length <= TEXT_MAX);
    return ok ? { action, picked: picked as string[] } : null;
  }
  return null;
}

export function registerAutopilotRoutes(root: FastifyInstance, deps: AutopilotRouteDeps): void {
  void root.register(async (app) => {
    app.addHook('onRequest', originHook(deps.config.boardUrl));
    const { autopilot } = deps;
    const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

    app.get<{ Params: { key: string }; Querystring: { hold?: string } }>('/api/autopilot/:key', async (request, reply) => {
      const { key } = request.params;
      if (!KEY.test(key)) return reply.code(400).send({ error: 'key must be AS-<n>' });
      const { hold } = request.query;
      return autopilot.view(key, hold === undefined ? undefined : hold === '1');
    });

    app.post<{ Params: { key: string } }>('/api/autopilot/:key/start', async (request, reply) => {
      const { key } = request.params;
      if (!KEY.test(key)) return reply.code(400).send({ error: 'key must be AS-<n>' });
      const hold = record(request.body)?.hold;
      if (typeof hold !== 'boolean') return reply.code(400).send({ error: 'hold must be a boolean' });
      try {
        const result = await autopilot.start(key, hold);
        if ('checks' in result) return await reply.code(409).send({ error: 'checks failed', checks: result.checks });
        return await reply.code(201).send(result.run);
      } catch (error) {
        return reply.code(409).send({ error: message(error) });
      }
    });

    app.post<{ Params: { key: string } }>('/api/autopilot/:key/answer', async (request, reply) => {
      const { key } = request.params;
      if (!KEY.test(key)) return reply.code(400).send({ error: 'key must be AS-<n>' });
      const answer = parseAnswer(request.body);
      if (answer === null) return reply.code(400).send({ error: 'malformed answer' });
      if (autopilot.view(key).run === null) return reply.code(404).send({ error: 'not found' });
      try {
        return await autopilot.answer(key, answer);
      } catch (error) {
        return reply.code(409).send({ error: message(error) });
      }
    });
  });
}
