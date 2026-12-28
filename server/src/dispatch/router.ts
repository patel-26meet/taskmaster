import type { DispatchRun, FallbackReason, SessionSummary } from '@taskmaster/shared';
import { detectUsageLimit } from '../notify/usage-limit';

// A 529 or other 5xx is retried by Claude Code: it never moves a run to Cursor.
const OVERLOADED = /overloaded|\b529\b|\b5\d\d\b/i;

export function turnOver(summary: SessionSummary): boolean {
  return (summary.state === 'idle' || summary.state === 'done' || summary.state === 'stale')
    && summary.waitingFor !== 'permission' && summary.waitingFor !== 'question';
}

export function readyForReply(summary: SessionSummary): boolean {
  return turnOver(summary) || (summary.state === 'waiting' && summary.waitingFor === 'reply');
}

export function classifyFailure(i: { run: DispatchRun; first: boolean; summary: SessionSummary | undefined; now: number; earlyFailureMs: number }): { reason: FallbackReason; evidence: string } | null {
  const { run, summary } = i;
  const error = summary?.lastApiError ?? null;
  if (summary !== undefined && error !== null && error.at >= Math.max(run.startedAt, run.turnAt ?? 0)
    && detectUsageLimit(error.text, i.now) !== null) return { reason: 'usageLimit', evidence: error.text };
  if (!i.first) return null;
  if (summary === undefined) {
    if (run.seenAt != null) return null;
    return i.now - run.startedAt >= i.earlyFailureMs ? { reason: 'earlyFailure', evidence: `no session after ${String(Math.round(i.earlyFailureMs / 1000))} s` } : null;
  }
  if (summary.job?.state === 'failed' && summary.tokens.context === 0 && !(error !== null && OVERLOADED.test(error.text))) {
    return { reason: 'earlyFailure', evidence: error?.text ?? summary.job.detail };
  }
  return null;
}
