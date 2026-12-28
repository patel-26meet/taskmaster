# taskmaster

**A personal software factory, run on Claude Code.** A Jira ticket goes in; reviewed pull requests with evidence come out. In between, Claude sessions do the planning, building and reviewing, and I make the decisions.

What makes it a factory and not a set of chat windows is that every session starts already knowing how I work. A **glossary** holds my rules and my vocabulary. A **knowledge base** holds what earlier sessions learned the hard way. Both are put into each session automatically, and both grow from the work itself.

```mermaid
flowchart TB
    T[Jira ticket] --> line
    subgraph line [Claude sessions]
        direction LR
        P[Plan<br/>spec + success criteria] --> B[Build<br/>one worktree per repo] --> R[Review<br/>met / not met per criterion]
    end
    line --> D{My call}
    D -- fix these --> line
    D -- good --> M[I merge]
    brain[(Glossary +<br/>knowledge base)] -- rules, terms, notes --> line
    line -. new notes and corrections .-> brain
```

## The production line

| Stage | What happens | Who decides |
|---|---|---|
| **Plan** | A live session researches the ticket, works through the design with me and writes a spec with checkable success criteria. | Me, in the session |
| **Build** | A fresh session builds against that spec, in its own git worktree for each repo. It tests, records evidence and opens one PR per repo. | Nobody, on autopilot |
| **Review** | The build session runs a code review. Then a fresh session checks the PRs and marks every success criterion met or not met. | Nobody, on autopilot |
| **Your call** | One card shows the criteria and the findings. I tick what should be fixed, and it goes back to the session that built it. | Me |
| **Merge** | Always by hand. | Me |

**Autopilot** carries a planned ticket from Build to Your call. It does not take a session's word that a stage is finished: the turn must have ended, the reported PR, evidence and status must be there, and Jira, read again, must agree. A session that stalls gets one nudge, then a "Needs you" card.

## The shared brain

**Glossary: how I work and what I mean.** Rules such as "never implement on main", and terms that mean different things in different repos (an "order" in the backend is a "purchase" in the web app). Sessions and subagents get the rules when they start. On each prompt, a small judgment model picks the terms that apply, so a session gets the definitions it needs and not the whole dictionary.

**Knowledge base: what we already found out.** Short notes on traps, facts and decisions. Each says what happened, why, and how to check that it is still true. When a prompt matches a note, the session is told the note exists. A scorecard shows which notes get opened and which are noise.

**Learning: corrections become rules.** Once a day a learner reads what I told my sessions and looks for corrections that are really habits. Say the same thing in two sessions and it comes back as a proposed rule, with the quotes behind it. Nothing reaches a session until I approve it.

## The control room

A local web app over every Claude session in the workspace:

- **Board**: what each session is doing now, its subagents, model and context use.
- **Inbox**: permission prompts, questions, plan approvals and autopilot cards, answered from the browser.
- **Tickets**: my Jira tickets, with Plan, Build, Review and Autopilot buttons.
- **Dispatch**: start work across several repos at once. It suggests the repos from the brief, and can fall back to Cursor when Claude hits its usage limit.
- **Terminals**: the real terminal of each session, up to six in a grid.
- **Glossary**, **Knowledge** and **Activity**: the shared brain, and a feed of everything that happened.

## How it works

```mermaid
flowchart LR
    C[Claude Code sessions] -- hooks + transcripts --> S[Fastify server<br/>127.0.0.1:4242]
    S -- rules, terms, notes, answers --> C
    S <-- REST + live stream --> W[React app<br/>localhost:5173]
    S --> L[(Ledger<br/>JSON lines)]
    S <--> F[(Glossary + knowledge base<br/>JSON files in git)]
```

There is no database. The glossary and knowledge base are JSON files in git, so a change to a rule has a diff and a history. Every hook event is written to an append-only ledger. The server listens on this machine only.

## Run it

Needs Node 22.22+, `python3` and the `claude` CLI. Set `workspaceRoot` in the config file to the folder that holds your repos.

```sh
npm install --no-audit
npm run dev                                   # server on :4242, app on http://localhost:5173

npx --no-install taskmaster install-hooks     # sessions report what they do
npx --no-install taskmaster install-context   # sessions get the glossary and knowledge base
npx --no-install taskmaster install-decide    # answer prompts from the Inbox
npx --no-install taskmaster install-skills    # the plan, build and review skills
```

The hook commands edit `~/.claude/settings.json` after backing it up. Each command takes `--dry-run` and has a matching `uninstall-`.

## Limits

- It is built for one person. To use it yourself, change my defaults: the Jira project key (`AS`) and site (`your-team.atlassian.net`) in `server/src` and `web/src`, `workspaceRoot` in the config, and the checkout path in `skills/`, `hooks/taskmaster_context.py`, `server/src/glossary/render.ts` and `server/src/kb/search.ts`.
- The glossary and knowledge base in `data/` are small examples. My real ones stay private.
- Picking glossary terms sends each prompt to Jev, an outside model from TypeSafe. Prompts that look like they hold a secret are never sent, and `glossarySelect.enabled: false` turns it off.
- Autopilot has no queue yet; each ticket is started by hand.
- "Never merge, never force-push" is an instruction to autopilot sessions, not yet a technical block.

Everything else (each page, every config key, the ledger events, the CLI) is in the [manual](docs/manual.md).
