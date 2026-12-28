---
name: taskmaster-kb
description: Search, read, write and confirm taskmaster knowledge-base notes: gotchas, environment facts and Meet's decisions. Use before a deploy, migration or any step a note could cover, and after anything failed for a non-obvious reason.
---

# The taskmaster knowledge base

Notes are short, checked facts about how things really behave here. Search before a risky step, and write one after you learn something the hard way.

Search, read, confirm:

    node ~/workspace/taskmaster/server/bin/taskmaster.js kb search <words>...
    node ~/workspace/taskmaster/server/bin/taskmaster.js kb get <id>
    node ~/workspace/taskmaster/server/bin/taskmaster.js kb confirm <id>

Write a note:

    node ~/workspace/taskmaster/server/bin/taskmaster.js kb add --title "<the trap>" --body "<the recipe>" --why "<what happened, dated>" --verify "<how to check it still holds>" --repo <repo> --kind gotcha

## Shape of a note

- title: names the trap, so a search for the symptom finds it.
- when: where and at what step it applies. --repo names the repos (default: this directory's repo); --moment says the step, e.g. "before a deploy".
- tags: --tag words you expect to appear in future prompts, because the prompt hook matches them to bring the note up.
- body: the recipe, what to do instead, in plain steps.
- why: the dated incident that proved it, for example "2026-10-22: the migration ran against prod". A gotcha needs it.
- verify: one command or check that tells whether the note is still true.

## Rules

- Search before a deploy, a migration, or any step a note could cover.
- If a note you relied on was right, confirm it. Confirmations show which notes are alive.
- If it was wrong, say so to Meet. Retire only on his word.
- Words that matter for one ticket only go in with `--kind temp`, so they expire with the ticket.
- Other kinds: fact (environment), decision (Meet's call).
- The session id is picked up from CLAUDE_CODE_SESSION_ID (or CLAUDE_SESSION_ID) automatically when it is set.
