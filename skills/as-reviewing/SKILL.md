---
name: as-reviewing
description: Review the PRs of an AS ticket in Code Review in Progress against its success criteria and report met or not met per criterion. Use when the brief says "Use the as-reviewing skill on AS-n" or Meet asks to review an AS ticket.
---

# Reviewing an AS ticket

First load `as-workflow`. Work in the current worktree; never create a worktree or branch. Standing rules apply: commit format with no trailers, comments at most three lines, no assignee change, do not ask about tooling, short plain English.

## Steps

1. **Read the ticket** (`view --json`), its success criteria, and the PR links in the comment.
2. **Read every PR's diff** (all repos). Run the code or tests where a criterion needs it.
3. **Report in this session**, one line per criterion: met or not met, with evidence (file and line, command and result). Then anything else worth Meet's attention, short.
4. **Fix on the branch only when Meet says so.** Then commit and push per the rules.

**Autopilot run:** write the lines of step 3 to a file, one list item per criterion starting `met:` or `not met:`, then the evidence. Run `ticket gate <KEY> --kind criteria --file <path>` (`as-workflow`, "Gates") and end your turn. Change no code, commit nothing, push nothing, move nothing, ask nothing. Skip step 4.

The build session already runs the `code-review` skill and asks Meet which findings to fix, as its last step (`as-implementing` step 8). This skill is the separate check against the success criteria, for when Meet asks for it.

Do not post on Bitbucket. Do not change the ticket status: Review has no move.
