---
name: as-planning
description: Plan an AS ticket that is in To Do or In Development: research, brainstorm with Meet, write a spec with checkable success criteria, split into Subtasks when large, move To Do to Analysed (In Development stays put). Use when the brief says "Use the as-planning skill on AS-n" or Meet asks to plan or spec an AS ticket.
---

# Planning an AS ticket

First load `as-workflow` (statuses, commands, reporting, Meet's rules). Work in the current worktree; do not create a branch or worktree. Standing rules apply: commit format, no trailers, comments at most three lines, no assignee change, no Bitbucket comments, do not ask about tooling.

## Steps

1. **Research first.** Dispatch one research subagent (model haiku). Give it the ticket key and the repos in this worktree. It reads the ticket (`acli jira workitem view AS-n --json`) and the code, and returns a short summary: ticket status and type, where the change lives, sibling code to reuse, constraints, risks. It writes nothing.
   **Then check yourself, on that result:** if the ticket is not in To Do or In Development, or is an Epic or Subtask, stop and report to Meet. On In Development make no status move and send no `--kind status` event; everything else is the same.
2. **Brainstorm with Meet** using `superpowers:brainstorming`, yourself, interactively, never in a subagent. Start from the research so the talk is about decisions. Settle scope and success criteria.
3. **Small ticket** (under half a day, no design choice): skip the spec file. Keep the existing description: read its ADF from `view --json`, append the plan and success criteria as ADF nodes, write the whole ADF to a file, and `edit --description-file` that file, then re-read to check (see `as-workflow`). That edit is the event: move to Analysed (not on In Development). Go to step 7.
4. **Write the spec** at `docs/superpowers/specs/YYYY-MM-DD-<key lower>-<slug>-design.md` in the repo. Short, plain English. It ends with `## Success Criteria`: individually checkable items.
5. **Large ticket** (3 or more slices, or more than 2 days): add `## Implementation slices`, one slice per reviewable piece, and create one Subtask per slice:
   `acli jira workitem create --project "AS" --type Subtask --parent AS-n --summary "<slice>"`
6. **Copy the success criteria into the ticket description** (same ADF read-append-write method, so the existing content stays: a "Success criteria" heading and a bullet list). **Commit** the spec and **push** the branch. With no git remote, commit only and say "no remote, branch not pushed". Move to Analysed once the commit exists, pushed or not (To Do only).
7. **Report:** `ticket event` for the spec (`--kind spec`, only if a spec file exists), each Subtask (`--kind subtask`) and, from To Do only, the move (`--kind status --value "Analysed"`). Tell Meet the spec path and that the ticket is Analysed; on In Development say instead "still In Development; next: Resume build".

Stop there. Do not start building.
