# taskmaster manual

taskmaster is a local board for Claude Code. It shows every live session under your workspace (its state, what it is doing now, its subagents, the exact model and the context window in use), the transcript of each session, and a feed of what happened across all of them. It also holds an inbox: permission prompts, questions and plan approvals from a session can be answered from the browser. It sends a prompt to a session only because you asked: a start or a reply you pressed, or a ticket you put on autopilot. On autopilot the prompts are fixed texts you can read on the ticket page (the build brief, "continue" after a pause, one nudge, your answer to a gate), and each is in the ledger. It never prompts a session it did not start. It never writes Jira, pushes or merges itself: sessions do, and autopilot sessions are refused a merge.

The product was called workbus. The `workbus` command, the `WORKBUS_*` environment variables and `workbus.config.json` still work.

It reads what Claude Code already writes (`~/.claude/sessions`, the transcripts under `~/.claude/projects`, `~/.claude/jobs` and `claude agents --json`) and merges the events of a small relay hook and, once it is installed, the context window that Claude Code reports to its statusline. A Fastify server on `127.0.0.1:4242` tails the transcripts by byte offset, keeps a ledger of every hook event, and serves a REST API and a live stream. A Vite and React page on `http://localhost:5173` (it proxies `/api` to the server) shows the board, one page per session, and the activity feed.

The relay hook, `hooks/taskmaster_hook.py`, is installed into `~/.claude/settings.json` as an async hook for 25 events. It waits at most 0.25 s for the server, prints nothing and always exits 0, so a server that is not running does not slow Claude Code down or disturb it.

## Run it

It needs Node 22.22 or newer, `python3` (the relay hook and the statusline wrapper are Python 3 scripts that use the standard library only) and the `claude` CLI on the PATH (the server lists the sessions with `claude agents --json`).

```sh
npm install --no-audit
npm run dev -w server    # the API and the live stream on http://127.0.0.1:4242
npm run dev -w web       # the board on http://localhost:5173
```

`npm run dev` starts both. The server restarts when its source changes (`tsx watch`).

Run the `taskmaster` commands below from the repository root, where `npx` finds `taskmaster` in the repository's `node_modules/.bin`. Anywhere else `npx` would look for a package of that name on the npm registry; `npx --no-install taskmaster` never does.

Install the relay hook once, so that sessions report their events:

```sh
npx taskmaster install-hooks --dry-run   # prints the "hooks" block and the backup it would make, writes nothing
npx taskmaster install-hooks             # adds the hook for every event, after backing the file up
npx taskmaster uninstall-hooks           # removes the taskmaster hooks and nothing else
```

The settings file is replaced in one step, everything in it that is not a taskmaster hook is left as it is, and the backup goes to `~/.claude/backups/settings.json.taskmaster.<timestamp>`. Claude Code sessions that are already running watch the settings file and pick the hooks up (seen on 2.1.306; older sessions untested). Running the command again changes nothing.

Claude Code gives its `statusLine` command the exact context window each session runs with. Install the statusline wrapper, `hooks/taskmaster_statusline.py`, so that the board measures each session against that window rather than the `contextWindow` entry of the config:

```sh
npx taskmaster install-statusline --dry-run   # prints the "statusLine" object and the backup it would make, writes nothing
npx taskmaster install-statusline             # makes the wrapper the statusLine command, after backing the file up
npx taskmaster uninstall-statusline           # puts back the command it wrapped, or removes the statusLine if there was none
```

The wrapper becomes the `statusLine` command and keeps the one that was there after `--then`. On every refresh of the status line it writes the JSON that Claude Code gives it to `data/statusline/<session id>.json`, then runs the command it wraps with `/bin/bash -c` on the same input: what that command prints, and its exit code, are the status line's, as before. Writing the file never stops the command, and a failure to write it is silent. The wrapper adds about 14 ms to each refresh (it runs as `python3 -I -S`; measured against `cat` alone). The settings file is backed up and replaced as `install-hooks` does it, and running the command again changes nothing. Known differences: the command it wraps can see up to two variables more than it would alone, which the Python that runs the wrapper sets when they are not there: `LC_CTYPE=C.UTF-8` when none of `LANG`, `LC_ALL` and `LC_CTYPE` is set (the locale coercion of PEP 538, which `PYTHONCOERCECLOCALE=0` cannot turn off under `-I`), and macOS's `__CF_USER_TEXT_ENCODING`.

The command names the script by its absolute path in this checkout, and `python3` by its name. If the repository is moved or deleted, or the checkout has no `hooks/taskmaster_statusline.py`, `python3` exits with 2 and the status line stays blank until `npx taskmaster uninstall-statusline` puts the old command back. `python3` is looked up on the `PATH` of each session: an editor started from the Dock, whose `PATH` has no `/opt/homebrew/bin`, gets `/usr/bin/python3`, the shim of the Command Line Tools, which takes 40 to 60 ms per refresh instead of about 14 and adds `CPATH`, `LIBRARY_PATH`, `MANPATH` and `SDKROOT` to the environment of the command; on a machine without the Command Line Tools the shim would show their install dialog, and the status line would stay blank. A later version may write the absolute path of the interpreter into the command at install time.

The glossary and the knowledge base reach a session through three synchronous hooks (`hooks/taskmaster_context.py`: SessionStart, SubagentStart, UserPromptSubmit), and the skills `taskmaster-vocab` and `taskmaster-kb` tell agents how to propose words and keep notes:

```sh
npx taskmaster install-context --dry-run      # prints the "hooks" block, writes nothing; the relay's hooks are not touched
npx taskmaster install-context                # adds the three hooks, after backing the settings file up
npx taskmaster uninstall-context              # removes only them
npx taskmaster install-decide --dry-run       # prints the decide hook (PermissionRequest), writes nothing
npx taskmaster install-decide                 # adds it with a timeout of the hold (8 h) plus 5 min; uninstall-decide removes only it
npx taskmaster install-skills --dry-run       # lists the links it would make in ~/.claude/skills
npx taskmaster install-skills                 # links skills/<name> into ~/.claude/skills (exit 1 on a path that is already taken)
npx taskmaster uninstall-skills               # removes only links that point into this repository
```

The hooks take the glossary, knowledge-base and workspace directories from `taskmaster.config.json`: run `install-context` again after changing them.

Two more commands: `npx taskmaster ledger query --session <id> --event hook.PreToolUse --limit 20` prints ledger rows as JSON lines, newest first, and `npx taskmaster serve [--config <file>]` runs the server without the file watcher of `npm run dev`, so it does not restart when its source changes; `--config` names the config file to read instead of the one in the repository root. The relay reads two environment variables: `TASKMASTER_PORT` (default 4242) and `TASKMASTER_DISABLE=1`, which turns it off.

The glossary and the knowledge base have commands too, which agents in other repos run by absolute path (`node ~/workspace/taskmaster/server/bin/taskmaster.js ...`, from any directory):

- `taskmaster vocab list [--repo <repo>] [--kind term|rule]`, `vocab get <slug>`, `vocab propose --term <t> --meaning <m> [--not <n>] [--example "<say>|<infer>"]... [--alias <a>]... [--scope <s>]...`, `vocab render [--repo <repo>]` (the block the hook injects), `vocab approve <file>`, `vocab reject <file> [--reason <r>]`.
- `taskmaster kb add --title <t> --body <b> [--why <w>] [--verify <v>] [--repo <r>]... [--tag <t>]... [--kind gotcha|fact|decision|temp]`, `kb search <words>...`, `kb get <id>`, `kb confirm <id>`, `kb retire <id>`, `kb list [--repo <r>] [--since <iso or ms>] [--kind <k>]`.
- `taskmaster learn run` (starts a learner pass and waits for its end; with no server it runs in process, and refuses when a server answers on the port or another pass holds `data/learn/run.lock`), `learn list` (one line per lesson). Both take `--data <dir>` and `--json`.

All of them take `--data <dir>` and `--json`. They write through the server when it is running, so the board updates at once, and to the files under `data/` when it is not. `--session` defaults to `$CLAUDE_SESSION_ID`.

## Glossary and knowledge base

The glossary is Meet's vocabulary: standing rules and terms, one JSON file each in `data/glossary/`. A term has a meaning, what it is not, and examples. The knowledge base is short notes in `data/kb/` (kinds `gotcha`, `fact`, `decision`, `temp`), with `index.json` beside them.

What a session gets, from the three hooks of `install-context`:

- At session start and when a subagent starts, one block with the rules and the terms for the session's repo. Outside the workspace the block holds only the entries scoped `*`.
- It also says how many notes apply to the repo and which is the latest.
- On each prompt, a line naming notes whose title or tags match the prompt, with the command to read them.

A block is at most 9,500 characters. Blocks over that are cut by priority. The Glossary page says which entries were cut.

The start block is small: the rules, the terms scoped `*` or with priority 2 or more, and the notes hint. The other terms come per prompt, see below.

Notes scorecard: for each note the Knowledge page shows how many sessions were shown it (`kb.surfaced`), how many of those opened it (a `kb get <id>` Bash call) and how often it was confirmed. Flags: `noise` (shown in 10 or more sessions, opened in under 5%), `quiet` (older than 60 days, not shown or opened for 60 days), `used` (opened at least once, not noise). They replace the old stale flag. The counts are read from the ledger once, on the first request for the scorecard (in chunks, so the server stays responsive), and then kept current from new rows. `GET /api/kb/scorecard`.

Block cost: each proposal card shows, per repo in its scope, the block size before and after, whether it fits 9,500, and which terms it would push out (`GET /api/glossary/proposals/costs`; `POST /api/glossary/cost` takes an entry body). The Render tab lists the rules of the chosen repo, longest first, with their characters (`GET /api/glossary/render/rules?repo=`). Rules are never cut, so this is what a new rule has to fit beside.

The skills `taskmaster-vocab` and `taskmaster-kb` tell agents how to propose words and keep notes. They call the CLI by absolute path, and `kb add` without `--repo` fails outside the workspace, because there is no repo to take. A headless `claude -p` run has no one to approve the CLI call, so it needs `--allowedTools "Bash(node ~/workspace/taskmaster/server/bin/taskmaster.js:*)"`.

The pages: Glossary (entries, editor, proposals, the rendered block, a try box), Knowledge (the feed of notes, the note sheet, memory). The Glossary nav item shows a badge with the number of pending proposals. Both update live. A note or proposal written with the server down is in the files, and shows once the server is up.

## Learning

Once a day the learner reads what you told your sessions, finds the corrections that are habits, and keeps a tally of each one. When the same lesson shows up in two different sessions, or you say it as a standing rule ("always", "never", "from now on"), it becomes a normal glossary proposal (a rule) for you to approve, edit, merge into an existing rule, or reject as "not a rule". Nothing reaches a session before you approve it.

- It reads only the ledger and Claude Code's feedback memory files (`type: feedback`). Not the transcripts. It takes follow-up prompts of 600 characters or less (never the first prompt of a session, harness text or anything that looks like a secret: a stricter check than the one for Jev also drops bare keys, JWTs, bearer tokens and passwords in URLs, in every text it takes and in the model's wording), the end of what the assistant said just before, denied permissions with a reason, rejected plans with feedback, and changed feedback memory files.
- One headless `claude -p` call per 40 candidates (the prompt goes in on stdin, not on the command line), with no tools, no settings, no hooks and no saved session, on your own Claude login. It runs in `data/learn/run`; the server does not list that session and raises no "Session gone" for it.
- A lesson is scoped to the repos it was seen in (one name per repo, so `meet-workbus` and `taskmaster` are one), and to `*` only when it was seen in 2 or more different repos. A lesson that maps to no repo is scoped to `.`, never wider. Its text is 240 characters at most. At most `learn.maxOpenProposals` (3) learned proposals are open at once; the others wait, most observations first. A lesson seen once and not again in 30 days is dropped, unless it is ready to propose; at most 60 are watched, and the oldest single-observation ones go first. Rejected lessons are always sent to the model. "Not a rule" is remembered: later matches are counted but it is never proposed again. A match with an existing rule is counted against that rule's slug ("said again"). Whether a proposal was approved or rejected is read from the `glossary.approved` and `glossary.rejected` ledger rows; if its file just disappeared (removed by git or by hand), the lesson goes back to watching.
- The quotes stay in `data/learn/lessons.json`, which is not in git. A proposal file holds only counts and dates, and a `lesson` id that links it to the lesson. Ledger rows hold ids and counts, never text.
- The first run is always by hand: the timer never starts a run while there has been none. Start it with Run now or `taskmaster learn run`; it reads the whole ledger. After that the run starts at the first moment after `learn.hour` (06:00 local) that the server is up and the last run is over 20 hours old, and on demand (`taskmaster learn run`, `POST /api/learn/run`). A failed call is written as `learn.ran` with a short fixed reason (`timeout`, `usage limit`, `auth`, `not json`, `exit <n>`, `bad answer`), never the text of the error. The watermark moves after every batch that worked, so a later failure does not send the same prompts again, and the run is tried again the next day.
- One notification per run that proposed something, not one per proposal.
- A learned proposal card (on the Glossary Proposals tab and in the Inbox) says "learned from N corrections · S sessions · R repos" with the dates, and lists the quotes, each with its date, repo, source and a link to its session (a memory quote shows the file name). Buttons: Approve, Edit then approve, Merge into… (pick an active rule, optionally reword it), and Not a rule. There is no plain Reject on it.
- The cost lines on a proposal say when the block already cut terms before it, for example "fits · 2 terms already cut".
- The Glossary page has a Learning tab: the last run (when, ok or why it failed, candidates, observed, proposed, tokens, cost), a Run now button (it shows a spinner while a run goes), and the lessons grouped by status: open as a proposal, waiting to be proposed, watching, became a rule, covered by a rule, not a rule. A waiting or watching lesson has a small "not a rule" button.
- API: `GET /api/learn` (lessons with their quotes, the last run, whether one is running), `POST /api/learn/run` (202), `POST /api/learn/lessons/:id/reject`, `POST /api/learn/lessons/:id/merge` (`{ slug, meaning? }`), `GET /api/learn/summary` (new proposals and rules said again, for a morning brief). The stream sends `learn` events.

## Inbox and the decide hook

The Inbox page lists what needs you, newest first:

- Decision cards: a permission prompt, an AskUserQuestion, or a plan approval (ExitPlanMode) from a session. Answer from the card: Allow or Deny with a reason for a permission (the model sees the reason), an option per question, Approve or Reject with feedback for a plan. Approve leaves plan mode with edits auto-accepted, as the terminal's "auto-accept edits" does.
- Finished cards: a turn that ended, with the files it edited, its commits, the branch, whether it pushed, and the last message. Mark one seen and it goes.
- Asks cards: a session ended its turn with a question to you. The card shows the first line; `[more]` shows the whole message. A background session's card has a reply box: Send resumes the session with your text (see Dispatch and chat). Mark seen to clear it.
- Proposal cards: a glossary proposal waiting for you.

"Go to terminal" on a card focuses the Terminal.app tab of the session by its tty. When the session is not in Terminal.app (a VS Code terminal) it brings VS Code forward and shows `claude --resume <id>`. For a background session it shows `claude attach <id>` to copy instead.

`hooks/taskmaster_decide.py` is the sync hook behind decision cards. It runs on `PermissionRequest`: a permission for any tool, a plan (ExitPlanMode) or a question (AskUserQuestion). It asks the server, waits for your answer and prints it as the hook's decision. It never errors and always exits 0.

- **The hold.** A decision stays answerable for `decisions.holdHours` (8 hours by default), from the card or from the terminal. Whichever answers first wins and the other closes (a terminal answer is ledgered `by: terminal`).
- **The dialog stays on screen.** The terminal's own dialog is visible the whole time the hook waits, for a question too.
- **A restart keeps it.** Open decisions are saved in `data/inbox/held.json` and loaded when the server starts. The hook asks again for up to 2 minutes when the server is gone, so a restart that is back in that time keeps the card. A decision whose hook does not come back within 150 s of the server listening again is dropped. One gap: an answer given in the half second between two of the hook's polls, just before a restart, is lost and the terminal dialog is what is left.
- **No answer.** After the hold, or when the server is down at the ask, wrong, or away for more than 2 minutes, the hook prints nothing and only the terminal dialog is left.

```sh
npx --no-install taskmaster install-decide --dry-run   # prints the hook, writes nothing
npx --no-install taskmaster install-decide             # adds it, after a backup
npx --no-install taskmaster uninstall-decide           # removes only it
```

The hook's `timeout` in the settings is the hold plus 5 minutes, so run `install-decide` again after changing `decisions.holdHours`. Running it over an older install also removes the `PreToolUse` decide hook that questions used before: there the dialog was hidden while the hook waited.

**Away.** The switch at the bottom of the left navbar says you are away from the desk. It is saved in `data/inbox/away.json`, so a restart keeps it, and each flip is an `away.changed` ledger row. While it is on, a new decision raises no banner at the desk. `GET /api/away` reads it and `PUT /api/away` with `{"on": true}` sets it.

`TASKMASTER_DISABLE=1` turns the hook off. A session's card routing can be switched off with `PUT /api/sessions/<id>/route` and the body `{"on": false}`: its prompts then stay in the terminal.

Notifications open the item. The `notify` stream frames carry a `url`; the taskmaster tab, when open, shows them with the browser's Notification API (press the enable button on the Inbox page once), and a click opens the item. The `osascript` banner stays as before. `terminal-notifier` does not work on this Mac (macOS gives it no notification permission), so it is not used.

## Prompt glossary selection

On each prompt, the context hook asks the server which terms apply (`POST /api/glossary/select`, 1 s at most). The server asks Jev, TypeSafe's judgment model, one question per term, and injects the definitions of the terms at or above `glossarySelect.threshold` (0.4), under "Terms for this prompt". Subagents start the same way. A prompt that looks like a secret is never sent to Jev.

If the server is down or does not answer in time, the hook injects the terms whose words appear in the prompt (whole-word matches) and posts a `fallback` selection when it can reach the server. The Selections tab of the Glossary page lists each prompt (as a hash, not the text) with the picks, the near misses and the time taken, and lets you mark "should have had <term>".

The TypeSafe key is read by the server only: the `TYPESAFE_API_KEY` variable, or the file `~/.config/taskmaster/typesafe.key` (`~/.config/workbus/typesafe.key` is still read when the new one is missing). It never goes to a hook, the ledger, the repository or the page.

## Dispatch and chat

The Dispatch page starts work from the browser and lets you talk to it. `/dispatch` lists what was started, newest first, with a Start form: repo (a git repo under the workspace), title (optional), brief, engine, model, effort, permission mode and worktree. `/dispatch/<id>` is the chat: each run's conversation and an **open terminal** link for Claude runs (type there; the reply box shows for a Cursor run that has ended), plus the `claude attach <id>` line to copy when you want to take over in a terminal. Each dispatch is kept in `data/dispatch/<id>.json` (not in git).

- Suggested repos: while no repo is picked by hand, the form fills the picks from the title and brief (and the ticket, its parent and siblings) and says why beside each. Any change you make to the picks stops it. The evidence: repos the ticket already ran in, repo names in the text, identifiers and file names found in a repo's code, glossary terms and notes scoped to a repo, and each repo's commit subjects. Linked worktrees are left out unless named. Thin evidence gives no pick. `cd server && npx tsx ../scripts/eval-repo-suggest.mts <dataDir> <workspaceRoot>` scores it against older AS tickets.
- Engine: Claude runs as a background session (`claude --bg`), so it survives a server restart and shows on the Board. Its permission prompts and questions come to the Inbox as before. The repo must be trusted by Claude Code: if it is not, the start fails with the CLI's own line; run `claude` in that repo once and accept the trust prompt. Model and effort are fixed for the life of a session.
- Reply: a reply sent while the session works is queued and goes in order when the turn ends, one turn each. "Interrupt and send" stops the turn and sends at once. A live Claude session is never resumed: the reply is typed into its terminal (a `/clear` gives the session a new id under the same agents id; the run follows it). Only an ended session is resumed, after `dispatch.settleMs`, with the text: the same session id and transcript continue. If the resume would start a copy, taskmaster stops the copy and fails the reply with `reply made a copy`; it does not retry.
- Title: leave it blank and Claude Code names the session itself (no `--name`). Until it has, the list and the chat show the brief's first line, dim; then the session's name. Notifications use the same rule. A blank title on engine `cursor` uses the brief's first line.
- Asks cards: every asks card shows the whole question under `[more]`. Only a background session's card has a reply box: a session taskmaster started replies through its dispatch; any other background session replies through `POST /api/sessions/<id>/reply`, which the ledger records as `session.replied`. An interactive session's card has Go to terminal instead.
- Worktrees: a start runs in a new git worktree by default (`<repo>/.claude/worktrees/<kebab(branch)>`, on the branch you chose), so the repo's own checkout is not touched. Worktree off runs in the repo as it is. Taskmaster never removes a finished worktree; the chat page shows one line to copy when the work is done, which removes the worktree of every repo and deletes the branches this dispatch made, and `claude stop <id>` stops the session.

### Several repos

- Pick more than one repo in the Start form. The first is the main one: the session starts there, and its worktree is the working directory. The others are added to it (`--add-dir`), each in its own worktree, and the brief and the glossary block use each repo's own names. An extra repo that is a linked worktree of the main repo (say `Frontend/storefront-web-sep` next to `Frontend/storefront-web`) shares its branches, so git cannot check the branch out there a second time: it is added as it is, on whatever branch it has.
- Groups: save the picked set as a group and start from it later. Groups are files in `data/repo-groups/`, tracked in git. The form's delete button removes a group at once; a group file deleted by hand needs a server restart.
- Branch field: one branch name for all the repos. It defaults to `feat/<title>`. Tick "reuse" to use a branch that already exists instead of making a new one.
- Prod bases: each repo's prod branch is kept in `data/repo-bases.json`. The Start form asks once for a repo it does not know and saves the answer. Every new branch is cut from `origin/<base>` and made with no upstream, so a push never goes to the base by accident. A repo with no origin (such as taskmaster) is cut from its local base, with no fetch. A new branch that already exists on origin is refused unless you tick reuse.
- Drift alerts: if someone checks out another branch (or a detached head) in one of the worktrees, the chat shows a red line and you get one notification. Switching back clears it.
- Cleanup line: the chat has a line that removes the worktrees and deletes only the branches this dispatch made. A reused branch stays.
- Limits: at most 5 extra repos per start. A multi-repo start with the worktree off refuses Cursor, which needs a worktree.
- Failed start: if Claude or Cursor fails to start, the worktrees and branches made for it are removed, so a retry with the same branch works.
- Trust: only the main repo must be trusted by Claude (run `claude` there once). Extra repos need no trust prompt.

### Router rules

Engine `auto` runs Claude and falls back to Cursor's headless CLI (`cursor-agent`).

- Claude cannot finish when: the usage limit is hit, or the first run fails early (no session within `router.earlyFailureSeconds`, or the session failed before any reply, for example a model that does not exist).
- An overloaded error (529 or another 5xx) never switches the engine: Claude Code retries it, and a turn it ends is left for you to reply to.
- A bad answer or failing tests is not a failure.
- The fallback happens once per dispatch, in the same worktree. Cursor gets a handoff prompt: the glossary block, the original brief, why Claude stopped and Claude's last message.
- Nothing switches back to Claude by itself. You can pick the engine for each reply; a Claude reply after Cursor starts with a note of what Cursor did.
- Engine `claude` never falls back. Engine `cursor` starts Cursor.

What Cursor does differently:

- It runs with `--force`, so it asks nothing: the decide hooks never ask, and no decision reaches the Inbox.
- It runs your user-level hooks, so its hook events and the context hook (glossary) reach taskmaster too. The glossary block and Jev's picks are also put at the top of each prompt.
- Each line of its output is a `dispatch.cursor` ledger row. Its chats can show on the Board as separate sessions.
- It runs only in a worktree. With worktree off the dispatch fails at once with `cursor needs a worktree`.
- A turn is a detached process: it keeps running if the server restarts, and the log is read again at boot.
- `cursor-agent` must be installed and logged in, on the server's PATH. Otherwise the dispatch fails with that reason.

## Terminals

The **Terminals** page (`/terminals`; `/terminals/<id>` opens one, by dispatch id or session id) shows the real Claude Code screen of a session. The server runs `claude attach <id>` in a pseudo-terminal and streams it over a WebSocket to xterm.js. Every session taskmaster starts (Start form, Plan, Build, Review) opens this way.

- Views: list (live sessions on the left, one terminal on the right) or grid. A spinner marks a session whose turn is running, an amber dot one that waits for you. The view, the grid and the tile sizes are remembered.
- The grid shows the terminals you put on it, in an order that only you change.
  - **Tray.** Above the grid, one chip per live session, in a fixed order. Green is on screen, dim is off the grid, dashed is parked by the tile count, amber waits for you while it is off or parked; the label counts those. Click a chip to show or hide its terminal.
  - **Tiles 1 to 6.** How many show. Lowering the number parks the last tiles and raising it brings the same ones back. Showing a chip when the grid is at the number raises it by one; at six the page says the grid is full.
  - **In a tile's header:** `hide` takes the tile off the grid and the session keeps running (its terminal is detached); `×` stops and closes the session, after asking; `solo` shows only that tile and `back` returns; the title is a menu to show another session in that place (the two swap if the other is on the grid, otherwise the old one goes off).
  - **New sessions.** A session taskmaster started takes a place by itself only while the grid is below the tile count; otherwise it is only a chip. One you hid stays hidden.
  - **Also:** drag a header onto another tile to swap them, drag a chip onto a tile to put it there, click to type, double-click a tile to open it in the list, drag a gap to resize two tiles or a crossing to resize four, double-click a gap for equal sizes. A waiting tile is outlined amber. Rows that are not live are listed under the grid.
- Closing the tab closes only the attach; the session keeps running. A dropped connection shows a bar and reconnects by itself.
- Keys go to Claude (Esc, Shift+Tab, Ctrl+C, arrows); Cmd+W, T and L stay the browser's. A pasted or dropped image is saved under `data/term-paste/` and its path is typed in.
- A session still running in another terminal (Terminal.app, an editor) cannot be attached: its row says "running in another terminal; it opens here once it ends there".
- Picking an ended session (last 7 days) reopens it, with no extra button: taskmaster runs `claude --bg --resume <sessionId>` (never while it is alive) and opens it. A dispatch that owned it gets a new run; otherwise a new dispatch marked resumed.
- A reopen is refused with "no saved conversation to reopen" when Claude has no transcript for the id: Claude would start an empty session under it. Every refused reopen is a `dispatch.resumeRefused` row in the ledger, with the reason.
- Sessions of `cursor-agent` do not show as rows of their own: Cursor runs the same hooks, but its ids are Cursor chats.
- Ended rows are hidden by default; the **show ended** toggle shows them. The choice is remembered.
- A finished background session stays live in the list for as long as its Claude process is up, also after the board has dropped the session (`retainEndedHours`). Closing a live row stops that process; closing an ended row only hides it.
- Files: beside the terminal, the list view shows the Markdown files the session wrote or edited (plans, specs, reports, in any repo), together with those of the other sessions of the same ticket. Click one to read it rendered over the terminal pane; Esc or × closes it, and the open file is in the link (`?file=`).
- The **×** on a row closes it, after stopping the session when it is live, and asks first for a live one. Closed rows stay out of the list; a closed session that comes back live shows again.
- Card replies (Inbox, Board, dispatch) to a live Claude session are typed into the terminal. The dispatch chat is now the read-only record, with an **open terminal** link. The brief may be empty: the session starts idle and you type the first prompt.
- Cursor: a `cursor` dispatch, or an `auto` one that falls back (usage limit, overload), runs `cursor-agent` interactively in tmux (`wb-<dispatchId>-<n>`) and shows in the same view; an open terminal switches to it and says why. Engine `claude` never falls back. Stopping the dispatch kills the tmux session; reopening resumes the chat (`--resume <chatId>`) if its id is under `~/.cursor/chats`, else re-sends the handoff prompt.

## AS tickets

The **Tickets** page (`/tickets`) lists Meet's AS tickets from Jira (read only; taskmaster never writes Jira) as one flat list. The Epic shows as a dim tag on the row. The most recently assigned to Meet come first: Jira is asked what was assigned within 1, 3, 7, 14, 30 and 90 days, and the rest follow by newest key. Each ticket has a button that starts a dispatch pre-filled for it: **Plan** (To Do), **Build** or **Resume build** (Analysed, In Development; In Development also offers **Plan**, which makes no status move), **Review** (Code Review in Progress). The session does the Jira moves, through four skills in `skills/`:

- `as-workflow`: shared reference (statuses, `acli` and `bkt` commands, reporting, Meet's rules).
- `as-planning`: research, brainstorm, spec with success criteria, then Analysed (from To Do; In Development stays).
- `as-implementing`: build, commit, push, one PR per repo, then Code Review in Progress.
- `as-reviewing`: check the PRs against the success criteria; no status move.

```sh
npx taskmaster install-skills     # links all skills, these four included, into ~/.claude/skills
```

Sessions report each spec, PR, move and evidence link with `taskmaster ticket event <KEY> --kind spec|pr|status|subtask|evidence --value <text>`.

## Autopilot

On a ticket that is Analysed or In Development (Meet's, a Story, Task or Bug), the **Autopilot** button starts the build with no form. Planning stays a live session. The button has a **hold before push** switch (default `autopilot.holdBeforePush`). The page shows the text the session is told. A second press on a ticket already on autopilot gets a 409.

Before anything starts, taskmaster checks, with no session involved:

- Jira, read now, says Analysed or In Development, the type is Story, Task or Bug, and the ticket is Meet's.
- The newest spec row names a file committed on the ticket's branch with at least one item under `## Success Criteria`. With no spec row, the Jira description needs a "Success criteria" heading.
- The branch is known, every repo has a prod base, and no session of the ticket is working or waiting on a permission or question.

A failed check starts nothing and the page lists which one failed.

The build runs in a fresh session on the planning branch. It opens a **gate** with `taskmaster ticket gate <KEY> --kind ship|findings|criteria|blocked --file <path>` and ends its turn. A gate card stays in the Inbox until you answer it. The answer goes to the same session as a reply.

| Card | When | You can |
|---|---|---|
| Held before push | hold is on; built, committed, evidence made, nothing pushed | release; send back with a note; take over in the terminal |
| Your call | PRs open, ticket in Code Review in Progress, code review done, criteria check done | see met or not met per success criterion; tick the findings and unmet criteria to fix; fix none; run the check again; open the terminal |
| Needs you | the stage stopped or stalled | reply; open the terminal; take the ticket off autopilot |
| Finished | the fix turn ended; the card shows the session's last message | dismiss |

After the code review gate, a fresh session runs `as-reviewing` on the same branch and writes one met or not met line per success criterion (a gate of kind `criteria`). Your call shows those lines above the findings. What you tick goes to the build session, which fixes it, pushes and republishes the evidence. Taskmaster does not check that the fixes were pushed: Finished shows when the fix turn ends, with the session's last message. Merging stays yours.

How taskmaster knows a stage is finished: the turn ended, the ticket rows agree (a gate row from that stage's own session; for the build also the PR, evidence and status rows) and Jira, read again, says Code Review in Progress. The session's last message never decides. A turn that ends with none of these gets one nudge after 60 s idle, then a Needs you card. Needs you is also raised when the dispatch fails, when a running session shows no activity for 30 minutes (it is not killed), when Jira disagrees with the rows, and when a session waits on a permission or question and no decision card is open for it for 10 minutes. Meet's ruling of 2026-11-24: a decision card now lives 8 hours (`decisions.holdHours`), so a session waiting on an open decision card does not raise Needs you.

The prompts autopilot sends are fixed texts: the build brief, the review brief, the nudge, release, send back, and fix. The briefs are `dispatch.prompt` rows with `source` `start` (the brief is also in `autopilot.started`). The replies are logged with `source` `autopilot`, or `queued` when they had to wait. The "continue" after a pause, named at the top of this manual, comes with the queue of Phase 2.

Phase 1 does not have a queue, a guard hook, parallel slots, Cursor or deploy to dev. There is no guard yet: the forbidden actions (merge a PR, force-push, push to a prod branch) are refused by skill text and the brief only, until the guard of Phase 2. Hold before push is also skill text only.

## Notifications

The server raises a macOS notification (`osascript`) for these kinds. Set a kind to `true` or `false` in `notifications` in the config.

| kind | when | default | repeats |
|---|---|---|---|
| `proposal` | an agent proposes a glossary term; the learner raises one for a whole run | on | each proposal; each learner run that proposed something |
| `waiting` | a session waits for you (permission or a question) | on | not again for the same cause within 5 minutes |
| `backgroundDone` | a background session finished | on | once a day |
| `processGone` | a session's process is gone | on | once a day |
| `injectionOverCap` | a repo's glossary block was cut to fit the cap | on | once a day per repo |
| `usageLimit` | a session hit the usage limit | on | not again for 30 minutes, or until the limit resets |
| `decision` | a session asked for a decision (opens the card) | on | each decision; the `waiting` notification for the same ask is not sent. None while Away is on |
| `finished` | a turn of at least `finishedMinMinutes` minutes ended (opens the card) | on | each turn |
| `dispatchFallback` | Claude stopped and Cursor took over (opens the chat) | on | once per dispatch |
| `dispatchFailed` | a dispatch failed, for example `cursor needs a worktree` (opens the chat) | on | once per dispatch |
| `gate` | an autopilot ticket opened a card: Held before push, Your call, Needs you or Finished (opens the ticket page) | on | each card |
| `kbWritten` | a note was written | off | each note |
| `stale` | a session has been idle for `staleAfterDays` | off | once a day |

Every notification is also written to the ledger as `notify.sent`, and each one carries a `url` on the stream: `<boardUrl>/inbox?item=<id>` for decisions, finished turns and proposals, the terminal of the session (`/terminals/<session id>`) for the rest.

## Ledger events

Besides one `hook.<Event>` row per hook event, and the `prompt` and `spawn` rows: `glossary.injected`, `glossary.proposed`, `glossary.approved`, `glossary.rejected`, `glossary.updated`, `kb.written`, `kb.updated`, `kb.confirmed`, `kb.retired`, `kb.promoted`, `kb.surfaced`, `notify.sent`, `decision.asked` (every ask, routed or not), `decision.answered` (with `by`: `inbox`, `terminal`, `timeout` or `released`), `away.changed` (the Away switch: `on`, and `by`: `board`), `inbox.seen` (a finished or asks card marked seen), `glossary.selected` (one per prompt or subagent: `source` is `jev`, `literal`, `fallback` or `skipped`, the picks, the scores and the time) and `glossary.missed` (you marked a term as missed). The learner adds `learn.ran` (counts, tokens, cost and time, or the failure reason), `learn.observed` (lesson id, slug, row id, source, session, repo), `learn.proposed` (lesson id and proposal file) and `learn.rejected` (a lesson marked "not a rule"); none of them holds text. Dispatch adds `dispatch.created`, `dispatch.spawned` (engine, argv and cwd; the agents id for Claude, the pid and log file for Cursor), `dispatch.prompt` (the text sent; `source` is `start`, `reply`, `inbox`, `fallback` or `queued`), `dispatch.routed` (the engine and why), `dispatch.fallback` (from, to, reason, evidence), `dispatch.stopped`, `dispatch.failed`, `dispatch.cursor` (one row per line of Cursor output) and `dispatch.turnAssumed`, plus `autopilot.started`, `autopilot.precheckFailed`, `autopilot.stage` (key, from, to, reason) and `autopilot.answer`, the `ticket.<kind>` rows that sessions report (`ticket.gate` carries the gate kind and the file text), plus `session.replied` (a reply sent to a background session taskmaster did not start). Read them with `npx --no-install taskmaster ledger query --event <name>`.

## Where the data lives

In `data/` next to `taskmaster.config.json` (the `dataDir` key). `data/glossary/` (entries and proposals), `data/kb/` (notes and `index.json`) are tracked in git. `data/ledger`, `data/sessions`, `data/statusline`, `data/autopilot`, `data/inbox` (seen cards, session routing, the held decisions and the Away switch) and `data/learn` (the learner's lessons and quotes) are not.

- `data/ledger/YYYY-MM-DD.jsonl` is the event ledger, one JSON row per line. Every hook event is written here in full before anything else happens to it (a top-level payload field over 32 KB is cut down: a string or an array is replaced by its size and sha256, an object keeps its small members and has its large ones replaced that way, and an object still over the limit after that is replaced whole), together with the `prompt` and `spawn` events read from the transcripts. A row's `at` is the time of its event, and the row sits in the day file of that time. Read it with `npx taskmaster ledger query` or `GET /api/ledger`.
- `data/autopilot/<KEY>.json` is the autopilot run of one ticket: its stage, dispatches, hold state and open card. A restart reads them and goes on.
- `data/sessions/<session id>.json` is the server's copy of a session's summary, so that a session that has ended is still listed after the server restarts.
- `data/statusline/<session id>.json` is the last JSON that Claude Code gave the statusline wrapper for a session, as it came. The server takes the session's window from its `context_window.context_window_size`, and deletes the file once it is older than `retainEndedHours` and the session is not one the server knows (it ended and was dropped, or never showed up).

## Config

`taskmaster.config.json` in the repository root, or `workbus.config.json` there when only that exists (or the file named by `taskmaster serve --config`). Every key is optional. An unknown key is ignored, and a key of the wrong type, or a file that is not JSON, leaves the default.

| key | default | meaning |
|---|---|---|
| `workspaceRoot` | `/Users/meet/workspace` | Sessions whose working directory is under it are on the board. A session's repo is its path relative to it. |
| `port` | `4242` | The API port. Changing it means changing the proxy target in `web/vite.config.ts` too, and setting `TASKMASTER_PORT` to the same port in the `env` of Claude Code's settings (`~/.claude/settings.json`), where the relay hook reads it. |
| `staleAfterDays` | `3` | A session that is alive but idle, and untouched this many days (weekdays, while `staleSkipsWeekends` is on), shows as stale. |
| `staleSkipsWeekends` | `true` | Saturday and Sunday (local time) do not count towards `staleAfterDays`. `false` counts plain calendar days. |
| `retainEndedHours` | `24` | A session that has ended is dropped from the board after this many hours. |
| `includeOutsideWorkspace` | `false` | List sessions outside `workspaceRoot` too (`?all=true` on `/api/sessions` does it for one request). |
| `contextWindow` | the model ids in the file, and `default` 200000 | Context window in tokens per exact model id, and `default` for a model with no entry. A dated id such as `claude-haiku-4-5-20251001` uses the entry of the undated one. The window a session's statusline reports (`install-statusline`) comes before both. |
| `claudeHome` | `~/.claude` | Where Claude Code keeps its files. |
| `dataDir` | `data/` next to the config file | Where the ledger, the session copies and the statusline files are written. `install-statusline` puts its `statusline` directory into the command, so run it again after changing this. |
| `glossaryDir` | `<dataDir>/glossary` | Where the glossary entries and proposals are kept. |
| `kbDir` | `<dataDir>/kb` | Where the knowledge-base notes are kept. |
| `notifications` | `proposal`, `waiting`, `backgroundDone`, `processGone`, `injectionOverCap`, `usageLimit`, `decision`, `finished`, `dispatchFallback`, `dispatchFailed` and `gate` on; `kbWritten` and `stale` off | Which kinds of event raise a notification. Set a kind to `true` or `false`; any other value keeps its default. |
| `boardUrl` | `http://localhost:5173` | The page that notification urls point to. |
| `decisions.holdHours` | `8` | How long a decision stays answerable (more than 0; above 24 counts as 24). `install-decide` reads it from the config in the repository root, not from a `serve --config` file. Run `install-decide` again after changing it: the hook's settings timeout is this plus 5 minutes. `decisions.waitSeconds` and `dispatch.waitSeconds` are retired and ignored. |
| `autopilot.holdBeforePush` | `false` | The default of the hold before push switch on a new autopilot run. |
| `finishedMinMinutes` | `2` | A turn shorter than this raises no `finished` notification. |
| `glossarySelect` | `enabled` true, `model` `jev-latest`, `threshold` 0.4, `nearMiss` 0.25, `jevTimeoutMs` 900 | Per-prompt term selection. `enabled: false` leaves only the literal matches. |
| `learn` | `enabled` true, `hour` 6, `model` `claude-sonnet-5-5`, `maxOpenProposals` 3, `batchSize` 40 | The daily learner. `hour` is local time (0 to 23). `enabled: false` turns the daily run off; `taskmaster learn run` still works. |
| `dispatch.settleMs` | `5000` | Extra wait after a stopped session's process is gone, before the resume (0 to 30000). |
| `dispatch.turnProofTimeoutMs` | `120000` | How long to wait for proof that a sent reply started a turn before assuming it did (10000 to 600000). |
| `dispatch.permissionMode` | `auto` | Permission mode of a start when the form gives none: `acceptEdits`, `default`, `plan` or `auto`. |
| `dispatch.useWorktree` | `true` | Worktree on or off for a start that does not say. |
| `router.cursorBin` | `cursor-agent` | The Cursor CLI to run. |
| `router.cursorModel` | none | The model passed to Cursor; none uses Cursor's own default. |
| `router.earlyFailureSeconds` | `120` | How long a first Claude run may show no session before it counts as an early failure. |

The web assumes the default stale rule (3 weekdays) for the Finished window and the `gone quiet · 3 weekdays+` lane label; changing `staleAfterDays` does not change those.

## Tests

`npm test` runs the shared, server and web suites and `npm run typecheck` checks all three. No test may reach the live servers on 4242 or 5173: a guard in the server and web packages refuses the connection.
