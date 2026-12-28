import { join } from 'node:path';
import { NOTIFICATION_DEFAULTS } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { registerGlossaryRoutes } from '../../src/api/glossary';
import { registerKbRoutes } from '../../src/api/kb';
import { registerMemoryRoutes } from '../../src/api/memory';
import type { Config } from '../../src/config';
import { KbScorecard } from '../../src/kb/scorecard';
import { GlossaryStore } from '../../src/store/glossary';
import { KbStore } from '../../src/store/kb';
import { Ledger } from '../../src/store/ledger';

// The glossary, the kb and the memory routes over real stores on temp directories. It is a helper, not a test.

export interface DataRig {
  app: FastifyInstance;
  glossary: GlossaryStore;
  kb: KbStore;
  scorecard: KbScorecard;
  ledger: Ledger;
  config: Config;
  call: (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown) => Promise<{ status: number; body: any }>;
}

export async function dataRig(dataDir: string, claudeHome: string): Promise<DataRig> {
  const config: Config = {
    workspaceRoot: '/Users/meet/workspace', port: 4242, staleAfterDays: 7, staleSkipsWeekends: false, retainEndedHours: 24, includeOutsideWorkspace: false,
    contextWindow: { default: 200_000 }, claudeHome, dataDir, glossaryDir: join(dataDir, 'glossary'), kbDir: join(dataDir, 'kb'), repoGroupsDir: join(dataDir, 'repo-groups'), repoBasesFile: join(dataDir, 'repo-bases.json'),
    notifications: NOTIFICATION_DEFAULTS,
    boardUrl: 'http://localhost:5173', decisions: { holdHours: 8 }, autopilot: { holdBeforePush: false }, finishedMinMinutes: 2,
    glossarySelect: { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 },
    dispatch: { settleMs: 5000, turnProofTimeoutMs: 120_000, permissionMode: 'acceptEdits', useWorktree: true },
    router: { cursorBin: 'cursor-agent', cursorModel: null, earlyFailureSeconds: 120 },
    learn: { enabled: true, hour: 6, model: 'claude-sonnet-5-5', maxOpenProposals: 3, batchSize: 40 },
  };
  const ledger = new Ledger(join(dataDir, 'ledger'));
  const glossary = new GlossaryStore({ dir: config.glossaryDir, ledger, workspaceRoot: config.workspaceRoot });
  const kb = new KbStore({ dir: config.kbDir, ledger, glossary });
  glossary.load();
  kb.load();
  const scorecard = new KbScorecard(ledger);
  ledger.onAppend = (row) => scorecard.observe(row);
  const app = Fastify({ logger: false });
  registerGlossaryRoutes(app, { glossary, kb });
  registerKbRoutes(app, { kb, glossary, scorecard });
  registerMemoryRoutes(app, { claudeHome });
  await app.ready();
  const call: DataRig['call'] = async (method, url, body) => {
    const response = await app.inject({ method, url, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: response.statusCode, body: response.body === '' ? null : response.json() };
  };
  return { app, glossary, kb, scorecard, ledger, config, call };
}
