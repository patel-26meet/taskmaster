import type { AutopilotCard, AutopilotRun } from '@taskmaster/shared'
import { NOW } from './fixtures'

/** A run for tests: pass the card's fields, or null for a run with no open card. */
export function autopilotRun(card: Partial<AutopilotCard> | null, over: Partial<AutopilotRun> = {}): AutopilotRun {
  return {
    key: 'AS-657', summary: 'taskmaster test ticket', hold: true, released: false, stage: 'held', resumeStage: null,
    buildDispatchId: 'dsp-build', reviewDispatchId: null, brief: 'build it', specPath: null, branch: 'AS-657-x', repos: ['Backend/x'],
    stageAt: NOW, nudgedAt: null, idleSince: null, reviewHeads: null,
    card: card === null ? null : { kind: 'held', at: NOW - 60_000, dispatchId: 'dsp-build', reason: null, text: null, criteria: null, findings: [], findingsText: null, ...card },
    startedAt: NOW, updatedAt: NOW, endedAt: null, ...over,
  }
}
