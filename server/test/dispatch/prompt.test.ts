import { describe, expect, it } from 'vitest';
import { branchRule, claudeStartBrief, extraRepoPrefix, claudeAfterCursorNote, cursorTurnPrompt, handoffPrompt } from '../../src/dispatch/prompt';

describe('prompts', () => {
  it('handoff text for usageLimit with a long last message', () => {
    const out = handoffPrompt({ block: 'BLOCK', terms: 'TERMS', reason: 'usageLimit', brief: 'fix it', lastMessage: 'x'.repeat(2500) });
    expect(out).toBe(
      `BLOCK\n\nTERMS\n\nAnother agent (Claude) started this task in this git worktree and stopped: it hit its usage limit. Check git status and git log first, then finish the task.\n\nTask:\nfix it\n\nIts last message:\n${'x'.repeat(1999)}…`,
    );
  });
  it('skips empty terms and a missing last message; picked wording', () => {
    const out = handoffPrompt({ block: 'B', terms: '', reason: 'picked', brief: 'b', lastMessage: null });
    expect(out).toBe('B\n\nAnother agent (Claude) started this task in this git worktree and stopped: Meet moved the task to you. Check git status and git log first, then finish the task.\n\nTask:\nb');
  });
  it('reason words', () => {
    const w = (r: 'usageLimit' | 'earlyFailure') => handoffPrompt({ block: 'B', terms: '', reason: r, brief: 'b', lastMessage: null });
    expect(w('usageLimit')).toContain('stopped: it hit its usage limit.');
    expect(w('earlyFailure')).toContain('stopped: it failed to start.');
  });
  it('turn prompt joins the present parts', () => {
    expect(cursorTurnPrompt({ block: 'B', terms: 'T', text: 'go', note: 'N' })).toBe('B\n\nT\n\nN\n\ngo');
    expect(cursorTurnPrompt({ block: null, terms: '', text: 'go', note: null })).toBe('go');
  });
  it('claude note cuts the message', () => {
    expect(claudeAfterCursorNote('hi')).toBe('Cursor worked on this after you. Its last message: hi. Check git log for its changes.');
    expect(claudeAfterCursorNote('y'.repeat(2500))).toContain(`${'y'.repeat(1999)}…. Check`);
  });
  it('branch rule names the branch and every worktree', () => {
    expect(branchRule('feat/x', ['/w/a/.claude/worktrees/feat-x', '/w/b/.claude/worktrees/feat-x'])).toBe(
      'Stay on branch feat/x in every worktree listed: /w/a/.claude/worktrees/feat-x, /w/b/.claude/worktrees/feat-x. Never switch or create branches there.',
    );
  });
  it('extra repo prefix joins each block and its rules-file line; the start brief adds the rule and the brief', () => {
    const repos = [
      { block: 'BY\n', worktree: '/w/y', rulesFile: 'CLAUDE.md' as const },
      { block: '', worktree: '/w/z', rulesFile: 'AGENTS.md' as const },
      { block: 'BQ', worktree: '/w/q', rulesFile: null },
    ];
    const prefix = extraRepoPrefix(repos);
    expect(prefix).toBe(
      "BY\n\nBefore changing /w/y, read its CLAUDE.md: it holds that repo's rules.\n\nBefore changing /w/z, read its AGENTS.md: it holds that repo's rules.\n\nBQ",
    );
    expect(claudeStartBrief({ rule: 'RULE', prefix, brief: 'go' })).toBe(`RULE\n\n${prefix}\n\ngo`);
    expect(claudeStartBrief({ rule: null, prefix: '', brief: 'go' })).toBe('go');
    expect(claudeStartBrief({ rule: 'RULE', prefix: 'P', brief: '' })).toBe('');
    expect(extraRepoPrefix([])).toBe('');
  });
});
