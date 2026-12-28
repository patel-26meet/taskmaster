---
name: as-implementing
description: Build an Analysed AS ticket (or resume one In Development): code against the success criteria, commit, push, open one PR per repo, comment the links, move to Code Review in Progress, then run the code review and ask Meet which findings to fix. Use when the brief says "Use the as-implementing skill on AS-n" or Meet asks to build an AS ticket.
---

# Implementing an AS ticket

First load `as-workflow` (statuses, commands, reporting, Meet's rules). Work in the current worktree; never create a worktree or branch. Standing rules apply: never on main or master (taskmaster excepted), comments at most three lines, commit format with no trailers, commit only your own changes, no assignee change, no Bitbucket comments, nothing past Code Review in Progress.

## Steps

1. **Check first, yourself (not a subagent).** Read the ticket (`view --json`). If it is not Analysed or In Development, or is an Epic or Subtask, stop and report to Meet. Then read its spec (path from the ticket page or the description). The success criteria are your definition of done.
2. **Pick up:** move the ticket to In Development, and report it. Skip if it already is (resume). Move each Subtask to In Development as you start it, and report each (`ticket event <SUBTASK KEY> --kind status --value "In Development"`).
3. **Build against the success criteria.** With a spec or plan, use `superpowers:subagent-driven-development`. Without one, use `superpowers:test-driven-development`. Check each criterion with a real run, not only tests.
   - **Evidence (hard rule, every ticket):** use the `as-evidence` skill. One Artifact per ticket with the cases matrix (every case of the spec or ticket, how it was verified, its result) and the recording of every case that ran in a browser. Republish it to the same link after each full run while testing, so it always shows the latest cases. Its link goes in the Jira comment of step 6. No artifact link, no move in step 7.
4. **Commit** per Meet's rules, one commit per layer. **Push** the branch.
   - **Autopilot run with push held:** commit, make the evidence, then stop before the push. Write what is ready to a file, open the `ship` gate (`as-workflow`, "Gates") and end your turn. Go on from the push only after the release message.
5. **One PR per repo**, same branch name in each:
   `bkt pr create --title "<ticket key and summary>" --description "<what and why, criteria met>" --target <prod branch>`
   Look up the prod branch with `node ~/workspace/taskmaster/server/bin/taskmaster.js vocab get branches` (see `as-workflow`).
   - **No git remote:** say plainly "no remote, no PR". Report it to Meet. Do not invent a remote. Leave the ticket in In Development.
6. **One Jira comment** with every PR link and the evidence link (`comment create`). Report each PR (`--kind pr`) and the evidence link (`--kind evidence --value <Artifact link>`).
7. **Move to Code Review in Progress, only when every repo's PR is open and the evidence Artifact link is in the Jira comment.** Move the Subtasks with it. Report each move, the Subtasks' too (`ticket event <SUBTASK KEY> --kind status --value "Code Review in Progress"`).
8. **Code review, right after the move, without being asked.** Meet does not open the ticket and press Review.
   - In each repo that has a PR, run the `code-review` skill at `high` effort on the branch's diff against the prod branch. No `--comment` (nothing goes on Bitbucket) and no `--fix`.
   - Print the findings in the session, most severe first: one line each with the file and line, what breaks, and whether you think it is real. Say so when you think a finding is wrong.
   - No findings: say so and stop. (Autopilot run: open the `findings` gate with an empty list.)
   - **Autopilot run:** do not use `AskUserQuestion`. Write the findings to a list file, one item per finding: the short claim, file and line, what breaks, whether you think it is real. Put your fix-first ones on top. Open the `findings` gate and end your turn. Meet's answer comes as your next message: fix only what it lists, then push, republish the evidence and report. Do not open another gate.
   - When Meet pressed Build, the next bullet applies as written.
   - **Ask Meet which findings to work on** with `AskUserQuestion`, `multiSelect: true`: one option per finding, the label the short claim, the description the file and line plus what breaks, so each option reads on its own. Four options per question, up to four questions; with more than 16 findings ask about the 16 most severe and list the rest in text. Put the ones you would fix first.
   - Fix only what Meet picked, on the same branch. Run the tests, commit and push per the rules (the PR updates itself). When a fix changes behaviour, rerun the cases it touches and republish the evidence Artifact to the same link.
   - Report what was fixed and what was left. The status does not move.

Stop there. Merging and every later status are Meet's.
