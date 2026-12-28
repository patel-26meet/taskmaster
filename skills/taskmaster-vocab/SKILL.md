---
name: taskmaster-vocab
description: Look up or propose a term of Meet's vocabulary (the taskmaster glossary). Use when Meet uses a word whose meaning you had to infer, when two repos name one thing differently, or to read the long form of a glossary entry.
---

# Meet's vocabulary

Meet's glossary is injected at the start of a session as short lines. These commands read the long form and propose new words.

Read the full entry for a slug, or list what is there:

    node ~/workspace/taskmaster/server/bin/taskmaster.js vocab get <slug>
    node ~/workspace/taskmaster/server/bin/taskmaster.js vocab list

Propose a word when you had to infer what Meet meant, or when two repos name one thing differently:

    node ~/workspace/taskmaster/server/bin/taskmaster.js vocab propose --term "<word>" --meaning "<one line>" --evidence "<the sentence you inferred it from>"

Optional flags: `--not "<what it is not>"`, `--example "<what Meet says>|<what it means>"`, `--alias <other name>`, `--scope <repo>`, `--kind rule`.

## Rules

- Propose, never assume. If a word is not in the glossary and you are guessing, propose it rather than acting on the guess.
- Include the sentence you inferred it from as --evidence, quoted as Meet wrote it.
- After proposing, say "proposed, pending Meet" and go on with your work. Do not wait, and do not treat the word as settled.
- Only Meet approves or rejects a proposal.
- The session id is picked up from CLAUDE_CODE_SESSION_ID (or CLAUDE_SESSION_ID) automatically when it is set. Otherwise add `--session "$CLAUDE_CODE_SESSION_ID"` yourself if you know it.
