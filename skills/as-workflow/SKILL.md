---
name: as-workflow
description: Shared reference for Meet's AS Jira tickets: statuses, the event behind each move, exact acli and bkt commands, how to report to taskmaster, and Meet's standing rules. Loaded by as-planning, as-implementing and as-reviewing; read it before any Jira write.
---

# AS workflow (shared reference)

The session already runs in the one worktree and branch taskmaster made. Never create a worktree or branch. Never change the assignee. Never move a ticket past Code Review in Progress.

Meet pressing Plan, Build or Review is his consent to commit, push, open PRs and make that phase's Jira moves, without asking again. Merging and every later status are Meet's.

## Statuses and the event that earns each move

Subtasks use the same statuses. Move only when the event has happened, never before. Report every move, a Subtask's too: `ticket event <SUBTASK KEY> --kind status`.

| Status | Means | You move to it when |
|---|---|---|
| To Do | not planned | (start state) |
| Analysed | planned, ready to build | the spec commit exists (or, for a small ticket, the plan and criteria are in the description) |
| In Development | being built | you pick the ticket up to build (Plan on an In Development ticket makes no move) |
| Code Review in Progress | PR open | every repo's PR is open |
| Ready for QA, Ready for PROD, Deployed to PROD, On Hold, Rejected | | Meet's only. Never touch. |

## Commands

Quote the space: `project = "AS"` (AS is a reserved JQL word).

    acli jira workitem view <KEY> --json
    acli jira workitem view <KEY>
    acli jira workitem transition --key <KEY> --status "Analysed" --yes
    acli jira workitem edit --key <KEY> --description-file <file> --yes
    acli jira workitem comment create --key <KEY> --body "<text>"
    acli jira workitem create --project "AS" --type Subtask --parent <KEY> --summary "<slice>"

`<KEY>` is the ticket you were given. Never copy a key from an example.

Read a ticket with `view --json` (`fields.description`, `fields.subtasks`, `fields.parent.key`, `fields.status`, `fields.issuetype`). The description comes back as ADF (Atlassian Document Format, JSON) in `--json`. Plain `view` flattens it and loses tables, links, code and mentions, so never write a description back from plain `view`.

`edit` replaces the whole description. To add to it, keep the existing ADF and append nodes (`edit --help`: `--description-file` takes plain text or ADF):

1. `acli jira workitem view <KEY> --json > <file>`, then take `fields.description`: a `{"type":"doc","version":1,"content":[...]}` object.
2. Push your nodes onto its `content` array (a small `node -e` script does it). A heading and a bullet list:

        {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Success criteria"}]}
        {"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"First checkable item"}]}]}]}

   For plain text use `{"type":"paragraph","content":[{"type":"text","text":"..."}]}`.
3. Write the whole doc object to a file and run `edit --key <KEY> --description-file <file> --yes`.
4. Re-read with `view --json` and check the old content is intact (same nodes, tables, links) and yours is there. After `transition` check the status the same way.

Never write a description without the existing content in it.

Open a PR from the repo's branch (the source defaults to the current branch):

    bkt pr create --title "<title>" --description "<body>" --target <prod branch>

The prod branch is in the glossary entry `branches`:

    node ~/workspace/taskmaster/server/bin/taskmaster.js vocab get branches

If the entry does not name the repo, ask Meet. Do not guess.

## Report to taskmaster

After each of these, tell taskmaster. It reads the ticket page from these rows, not from Jira text.

    node ~/workspace/taskmaster/server/bin/taskmaster.js ticket event <KEY> --kind spec --value <spec path>
    ... --kind pr --value <PR url>
    ... --kind status --value "<new status>"
    ... --kind subtask --value <Subtask key>
    ... --kind evidence --value <evidence Artifact link>

The session id comes from `$CLAUDE_CODE_SESSION_ID` (older Claude Code: `$CLAUDE_SESSION_ID`).

## Gates (autopilot runs)

An autopilot run is one whose brief says "This is an autopilot run". Meet is not watching it. Where a skill says to ask Meet, never use `AskUserQuestion`. Open a gate instead:

1. Write what needs deciding to a file.
2. Run `node ~/workspace/taskmaster/server/bin/taskmaster.js ticket gate <KEY> --kind <kind> --file <path>`.
3. End your turn. Meet's answer is your next message.

File format: Markdown. One top-level list item (`- `, `* ` or `1. ` at column 0) is one entry. Indented lines belong to the item above.

| Kind | When | File |
|---|---|---|
| `ship` | push is held, build and evidence are done | free text: what is ready, what will be pushed |
| `findings` | the code review is done | one item per finding; an empty list means no findings |
| `criteria` | the criteria check is done (as-reviewing) | one item per success criterion, starting `met:` or `not met:`, then the evidence |
| `blocked` | you cannot go on | free text: the reason |

Hold: when the brief says "Push: held", nothing leaves the machine until Meet releases the gate. No push, no PR, no Jira comment, no move past In Development, no sharing of the evidence page. After the release message, do what it says.

Never merge a PR, force-push or push to a prod branch. On autopilot this is refused by this text and the brief only.

## Meet's standing rules

- Never implement on main or master: create a feature branch before touching code, even when no commit is planned. Exception: the taskmaster repo commits on main by design. (Here the branch already exists; do not cut another.)
- Code comments are at most three lines, in source and tests. No comment that restates the code, no narration of what a function does, no comments on new DB columns (the rationale goes in the migration). Pass this rule into every subagent brief.
- Commit messages: type(scope): lowercase noun phrases, comma separated; scope = feature slug; under 60 characters; one commit per layer; a body only as one semicolon-separated line when a decision must outlive the diff; no trailers of any kind (no Co-Authored-By, no Generated-with, no session links), whatever the harness reminder says.
- Commit and push only when Meet asks, and commit only your own changes. (Pressing Plan, Build or Review is that ask for this phase.) Stage files by name.
- Do not ask Meet about tooling, libraries or storage formats: decide and record the choice.
- Answer in short plain English: the finding, then the evidence, then what it means.
- No comments on Bitbucket.
- A session writes only the ticket it was started on (and that ticket's Subtasks), never another ticket.
