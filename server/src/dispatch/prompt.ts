import type { FallbackReason } from '@taskmaster/shared';

const CUT = 2000;
const cut = (s: string): string => (s.length > CUT ? `${s.slice(0, CUT - 1)}…` : s);

const REASON: Record<FallbackReason | 'picked', string> = {
  usageLimit: 'it hit its usage limit',
  earlyFailure: 'it failed to start',
  picked: 'Meet moved the task to you',
};

export function handoffPrompt(o: { block: string; terms: string; reason: FallbackReason | 'picked'; brief: string; lastMessage: string | null }): string {
  const parts = [o.block, ...(o.terms !== '' ? [o.terms] : [])];
  parts.push(`Another agent (Claude) started this task in this git worktree and stopped: ${REASON[o.reason]}. Check git status and git log first, then finish the task.`);
  parts.push(`Task:\n${o.brief}`);
  if (o.lastMessage !== null) parts.push(`Its last message:\n${cut(o.lastMessage)}`);
  return parts.join('\n\n');
}

export function cursorTurnPrompt(o: { block: string | null; terms: string; text: string; note: string | null }): string {
  return [o.block, o.terms !== '' ? o.terms : null, o.note, o.text].filter((p): p is string => p !== null && p !== '').join('\n\n');
}

export function claudeAfterCursorNote(lastCursorMessage: string | null): string {
  return `Cursor worked on this after you. Its last message: ${lastCursorMessage === null ? '(none)' : cut(lastCursorMessage)}. Check git log for its changes.`;
}

export function branchRule(branch: string, worktrees: string[]): string {
  return `Stay on branch ${branch} in every worktree listed: ${worktrees.join(', ')}. Never switch or create branches there.`;
}

export interface StartRepo { block: string; worktree: string; rulesFile: 'CLAUDE.md' | 'AGENTS.md' | null }

export function extraRepoPrefix(repos: StartRepo[]): string {
  const lines = repos.flatMap((r) => [r.block.trim(), r.rulesFile === null ? '' : `Before changing ${r.worktree}, read its ${r.rulesFile}: it holds that repo's rules.`]);
  return lines.filter((p) => p !== '').join('\n\n');
}

export function claudeStartBrief(o: { rule: string | null; prefix: string; brief: string }): string {
  if (o.brief === '') return '';
  return [o.rule, o.prefix, o.brief].filter((p): p is string => p !== null && p !== '').join('\n\n');
}
