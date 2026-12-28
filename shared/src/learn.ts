// The learner: lessons Meet taught his sessions, kept in data/learn (not in git), and the API that shows them.
export type LessonStatus = 'watching' | 'proposed' | 'approved' | 'rejected' | 'covered';
export type ObservationSource = 'prompt' | 'deny' | 'plan' | 'memory';

export interface Observation {
  at: number; sessionId: string | null; repo: string | null; source: ObservationSource;
  ref: string;                // the ledger row id, or the path of the memory file
  quote: string;              // 200 characters at most
  standing: boolean;          // the model judged that Meet himself stated it as a standing rule
  contradicts: boolean;       // it contradicts the rule it matched
}

export interface Lesson {
  id: string; text: string;   // one line, fixed once created
  kind: 'rule';
  status: LessonStatus;
  slug: string | null;        // the rule it became or matches
  proposal: string | null;    // the proposal file, while one is open
  proposedAt: number | null;
  createdAt: number; updatedAt: number;
  observations: Observation[];
}

export interface LearnRun {
  at: number; ok: boolean; reason: string | null;
  candidates: number; observed: number; proposed: number;
  inputTokens: number; outputTokens: number; costUsd: number; ms: number;
}

/** GET /api/learn */
export interface LearnState { lessons: Lesson[]; lastRun: LearnRun | null; watermark: number; running: boolean; enabled: boolean; }

/** GET /api/learn/summary: for the morning brief. */
export interface LearnSummary { since: number; newProposals: number; saidAgain: number; open: number; lastRun: LearnRun | null; }
