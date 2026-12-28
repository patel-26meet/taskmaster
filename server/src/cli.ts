import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { UsageError, parsing, type Io } from './cli/client';
import { kbCommand } from './cli/kb';
import { learnCommand } from './cli/learn';
import { ticketCommand } from './cli/ticket';
import { vocabCommand } from './cli/vocab';
import { loadConfig, resolveConfigPath } from './config';
import {
  defaultHookPath,
  defaultSettingsPath,
  defaultStatuslineScriptPath,
  installHooks,
  installStatusline,
  uninstallHooks,
  uninstallStatusline,
} from './installer';
import { installContext, uninstallContext } from './installer-context';
import { installDecide, uninstallDecide } from './installer-decide';
import { defaultRepoSkillsDir, defaultSkillsDir, installSkills, uninstallSkills } from './installer-skills';
import { Ledger } from './store/ledger';

// The events the relay is installed for live in installer.ts; they are offered from here too, so that everything `taskmaster` does can be
// found in one place.
export { HOOK_EVENTS, buildHookEntries } from './installer';

// The `taskmaster` command line (server/bin/taskmaster.js runs main() on process.argv; running this file directly, `tsx src/cli.ts <args>`, does too):
//   taskmaster install-hooks [--settings <path>] [--hook <abs path>] [--dry-run]
//   taskmaster uninstall-hooks [--settings <path>]
//   taskmaster install-statusline [--settings <path>] [--dry-run]
//   taskmaster uninstall-statusline [--settings <path>]
//   taskmaster install-context [--settings <path>] [--dry-run], taskmaster uninstall-context [--settings <path>]
//   taskmaster install-decide [--settings <path>] [--dry-run], taskmaster uninstall-decide [--settings <path>]
//   taskmaster install-skills [--skills-dir <path>] [--dry-run], taskmaster uninstall-skills [--skills-dir <path>]
//   taskmaster ledger query [--since] [--until] [--session] [--event] [--repo] [--limit] [--data]
//   taskmaster vocab list|get|propose|render|approve|reject, taskmaster kb add|search|get|confirm|retire|list (see cli/vocab.ts, cli/kb.ts)
//   taskmaster serve [--config <path>]
// Exit codes: 0 done, 1 something could not be done (the reason is on stderr), 2 the command line itself is wrong (usage on stderr).

export type { Io };

const processIo: Io = {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
};

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The dataDir of the repo's own taskmaster.config.json. */
function repoDataDir(): string {
  return loadConfig(resolveConfigPath(REPO_ROOT)).dataDir;
}

/** <dataDir>/ledger of the repo's own taskmaster.config.json: where the server writes the ledger. */
export function defaultLedgerDir(): string {
  return join(repoDataDir(), 'ledger');
}

/** <dataDir>/statusline of the repo's own taskmaster.config.json: where the statusline wrapper writes and the server reads. */
export function defaultStatuslineDir(): string {
  return join(repoDataDir(), 'statusline');
}

// Usage -----------------------------------------------------------------------------------------------------------------------

const USAGE = `Usage: taskmaster <command> [options]

Commands:
  install-hooks          Add the taskmaster relay hook to Claude Code's user settings
  uninstall-hooks        Take it out again
  install-statusline     Have Claude Code's statusline command tell taskmaster the exact context window of each session
  uninstall-statusline   Put the statusline command back as it was
  install-context        Add the three hooks that give sessions the glossary and the knowledge base
  uninstall-context      Take them out again
  install-decide         Add the hook that lets Meet answer permission, question and plan dialogs from the inbox
  uninstall-decide       Take them out again
  install-skills         Link every skill in the repo's skills/ into ~/.claude/skills
  uninstall-skills       Remove those links
  ledger query           Print rows of the event ledger as JSON lines, newest first
  vocab ...              The glossary: list, get, propose, render, approve, reject (writes through the server when it is up)
  kb ...                 The knowledge base: add, search, get, confirm, retire, list (the same)
  learn run|list         The learner: read what you told your sessions and keep the lessons (run waits for the end)
  ticket event ...       Record a spec, PR, status or subtask on an AS ticket (a ledger row; Jira is not written)
  serve                  Run the server and print the address it listens on

Run "taskmaster <command> --help" for the options of a command.
`;

const INSTALL_USAGE = `Usage: taskmaster install-hooks [--settings <path>] [--hook <abs path>] [--dry-run]

Adds the relay hook (hooks/taskmaster_hook.py) to Claude Code's user settings, for every event the ledger records. Hooks of yours in
the file are left as they are. The file is backed up to <settings dir>/backups/settings.json.taskmaster.<timestamp> before it is
changed, and replaced in one step, so that nothing that reads it meanwhile sees half of it. Running the command again changes nothing.

Options:
  --settings <path>   The settings file to change (default: ~/.claude/settings.json)
  --hook <path>       The absolute path of taskmaster_hook.py (default: the one in this repository)
  --dry-run           Print the "hooks" block that would be written and the backup that would be made, and change nothing
  -h, --help          Show this help
`;

const UNINSTALL_USAGE = `Usage: taskmaster uninstall-hooks [--settings <path>]

Removes the relay hook from Claude Code's user settings: every hook whose command contains taskmaster_hook.py, and nothing else.
The file is backed up to <settings dir>/backups/settings.json.taskmaster.<timestamp> before it is changed.

Options:
  --settings <path>   The settings file to change (default: ~/.claude/settings.json)
  -h, --help          Show this help
`;

const INSTALL_STATUSLINE_USAGE = `Usage: taskmaster install-statusline [--settings <path>] [--dry-run]

Makes hooks/taskmaster_statusline.py Claude Code's statusLine command. On every refresh of the status line it writes the JSON that
Claude Code gives it, which has the exact context window of the session, to <dataDir>/statusline/<session id>.json for the board,
and then runs the statusline command that was there before (kept after --then), so that the status line shows what it showed.
With no statusline command before, the status line stays empty. The file is backed up to
<settings dir>/backups/settings.json.taskmaster.<timestamp> before it is changed, and replaced in one step. Running the command again
changes nothing.

Options:
  --settings <path>   The settings file to change (default: ~/.claude/settings.json)
  --dry-run           Print the "statusLine" object that would be written and the backup that would be made, and change nothing
  -h, --help          Show this help
`;

const UNINSTALL_STATUSLINE_USAGE = `Usage: taskmaster uninstall-statusline [--settings <path>]

Puts back the statusline command that install-statusline wrapped (read back from its --then), or removes the statusLine when there
was none before. A statusLine that is not the taskmaster one is left alone. The file is backed up to
<settings dir>/backups/settings.json.taskmaster.<timestamp> before it is changed.

Options:
  --settings <path>   The settings file to change (default: ~/.claude/settings.json)
  -h, --help          Show this help
`;

const INSTALL_CONTEXT_USAGE = `Usage: taskmaster install-context [--settings <path>] [--dry-run]

Adds three synchronous hooks that run hooks/taskmaster_context.py (SessionStart, SubagentStart, UserPromptSubmit) to Claude Code's user
settings, beside the relay's hooks, which are not touched. The glossary and knowledge base directories and the workspace root come
from taskmaster.config.json. The file is backed up before it is changed, and replaced in one step. Running the command again changes nothing.

Options:
  --settings <path>   The settings file to change (default: ~/.claude/settings.json)
  --dry-run           Print the "hooks" block that would be written and the backup that would be made, and change nothing
  -h, --help          Show this help
`;

const UNINSTALL_CONTEXT_USAGE = `Usage: taskmaster uninstall-context [--settings <path>]

Removes the context hooks: every hook whose command contains taskmaster_context.py, and nothing else.

Options:
  --settings <path>   The settings file to change (default: ~/.claude/settings.json)
  -h, --help          Show this help
`;

const INSTALL_DECIDE_USAGE = `Usage: taskmaster install-decide [--settings <path>] [--dry-run]

Adds the synchronous hook that runs hooks/taskmaster_decide.py (PermissionRequest: permissions, plans and questions) to Claude Code's
user settings. Its timeout is decisions.holdHours of the config (8 hours) plus 5 minutes: run the command again after changing it.
An older install's PreToolUse decide hook is removed. The relay's and the context hooks are not touched. The file is backed up
before it is changed, and replaced in one step. Running the command again changes nothing.

Options:
  --settings <path>   The settings file to change (default: ~/.claude/settings.json)
  --dry-run           Print the "hooks" block that would be written and the backup that would be made, and change nothing
  -h, --help          Show this help
`;

const UNINSTALL_DECIDE_USAGE = `Usage: taskmaster uninstall-decide [--settings <path>]

Removes the decide hooks: every hook whose command contains taskmaster_decide.py, and nothing else.

Options:
  --settings <path>   The settings file to change (default: ~/.claude/settings.json)
  -h, --help          Show this help
`;

const INSTALL_SKILLS_USAGE = `Usage: taskmaster install-skills [--skills-dir <path>] [--dry-run]

Links each skills/<name> of this repository into the skills directory as <skills dir>/<name>. A path that is already there and is
not a link to the repository's skill is left alone, reported as a conflict, and makes the command exit 1.

Options:
  --skills-dir <path>   The directory to link into (default: ~/.claude/skills)
  --dry-run             Say what would be linked and change nothing
  -h, --help            Show this help
`;

const UNINSTALL_SKILLS_USAGE = `Usage: taskmaster uninstall-skills [--skills-dir <path>]

Removes the links in the skills directory that point into this repository's skills, and nothing else.

Options:
  --skills-dir <path>   The directory to remove links from (default: ~/.claude/skills)
  -h, --help            Show this help
`;

const QUERY_USAGE = `Usage: taskmaster ledger query [--since <ms|ISO>] [--until <ms|ISO>] [--session <id>] [--event <name>]
                            [--repo <repo>] [--limit <n>] [--data <dir>]

Prints the rows of the event ledger that match every option given, one JSON object per line, newest first.

Options:
  --since <ms|ISO>    Rows at or after this time: milliseconds since the epoch, or an ISO date or date-time (a date alone
                      is that day's midnight, local time)
  --until <ms|ISO>    Rows at or before this time, in the same forms
  --session <id>      Rows of this session
  --event <name>      Rows of this event, by its whole name, e.g. hook.PreToolUse, spawn, prompt
  --repo <repo>       Rows of this repo, as the board names it (e.g. Backend/storefront-server)
  --limit <n>         At most this many rows (default: 500)
  --data <dir>        The ledger directory (default: <repo>/data/ledger)
  -h, --help          Show this help
`;

const SERVE_USAGE = `Usage: taskmaster serve [--config <path>]

Runs the taskmaster server: it reads the sessions Claude Code keeps under ~/.claude, takes the events of the relay hook, writes the
ledger under <dataDir>/ledger, and serves the board's API and its live stream on 127.0.0.1 (port 4242 unless the config says
otherwise). It prints the address it listens on and runs until it is stopped with Ctrl-C (or SIGTERM), then exits 0. It exits 1,
saying why, when it cannot start.

Options:
  --config <path>   The config file to use (default: taskmaster.config.json in the repository root)
  -h, --help        Show this help
`;

const LEDGER_USAGE = `Usage: taskmaster ledger query [options]

Commands:
  ledger query      Print rows of the event ledger as JSON lines (see "taskmaster ledger query --help")
`;

/** An absolute path from a path option, or the default when the option is not given. */
function pathOption(flag: string, value: string | undefined, fallback: () => string, usage: string): string {
  if (value === undefined) return fallback();
  if (value.trim() === '') throw new UsageError(`${flag} needs a path`, usage);
  return resolve(value);
}

// install-hooks and uninstall-hooks ----------------------------------------------------------------------------------------------

function installCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(INSTALL_USAGE, () =>
    parseArgs({
      args: [...args],
      options: { settings: { type: 'string' }, hook: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: false,
    }),
  );
  if (values.help === true) {
    io.out(INSTALL_USAGE);
    return 0;
  }
  const settingsPath = pathOption('--settings', values.settings, defaultSettingsPath, INSTALL_USAGE);
  const hookPath = pathOption('--hook', values.hook, defaultHookPath, INSTALL_USAGE);

  const dryRun = values['dry-run'] === true;

  const result = installHooks({ settingsPath, hookPath, dryRun });

  io.out(`Settings file: ${settingsPath}\n`);
  for (const { event, status } of result.events) io.out(`  ${status.padEnd(9)}  ${event}\n`);
  if (dryRun) {
    // What a run would write, to the last space: the block is last, so that everything from its first line on is the JSON.
    if (result.backupPath !== null) io.out(`Backup would be: ${result.backupPath}\n`);
    io.out(
      result.changed
        ? 'Dry run: nothing was written. This is the "hooks" block that would be written:\n'
        : 'Dry run: nothing would change, every taskmaster hook is already in place. This is the "hooks" block as it stands:\n',
    );
    io.out(`${JSON.stringify(result.hooks, null, 2)}\n`);
  } else {
    if (result.backupPath !== null) io.out(`Backup: ${result.backupPath}\n`);
    if (result.changed) {
      const count = (status: string): number => result.events.filter((entry) => entry.status === status).length;
      const parts = [`${String(count('added'))} added`, `${String(count('updated'))} updated`].filter((part) => !part.startsWith('0 '));
      io.out(`Done: ${parts.join(', ')}.\n`);
    } else {
      io.out('Nothing changed: every taskmaster hook is already in place.\n');
    }
  }
  if (!existsSync(hookPath)) {
    io.err(`taskmaster: warning: ${hookPath} does not exist, so the hooks ${dryRun ? 'would do' : 'just installed do'} nothing until it does\n`);
  }
  return 0;
}

function uninstallCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(UNINSTALL_USAGE, () =>
    parseArgs({ args: [...args], options: { settings: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: false }),
  );
  if (values.help === true) {
    io.out(UNINSTALL_USAGE);
    return 0;
  }
  const settingsPath = pathOption('--settings', values.settings, defaultSettingsPath, UNINSTALL_USAGE);

  const result = uninstallHooks({ settingsPath });

  if (!result.changed) {
    io.out(`Nothing to remove: ${settingsPath} ${existsSync(settingsPath) ? 'has no taskmaster hooks' : 'does not exist'}.\n`);
    return 0;
  }
  io.out(`Settings file: ${settingsPath}\n`);
  for (const { event, count } of result.removed) io.out(`  removed    ${event}${count > 1 ? ` (${String(count)} hooks)` : ''}\n`);
  if (result.backupPath !== null) io.out(`Backup: ${result.backupPath}\n`);
  const total = result.removed.reduce((sum, entry) => sum + entry.count, 0);
  io.out(`Done: removed ${String(total)} hook${total === 1 ? '' : 's'} from ${String(result.removed.length)} event${result.removed.length === 1 ? '' : 's'}.\n`);
  return 0;
}

// install-statusline and uninstall-statusline --------------------------------------------------------------------------------

function installStatuslineCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(INSTALL_STATUSLINE_USAGE, () =>
    parseArgs({
      args: [...args],
      options: { settings: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: false,
    }),
  );
  if (values.help === true) {
    io.out(INSTALL_STATUSLINE_USAGE);
    return 0;
  }
  const settingsPath = pathOption('--settings', values.settings, defaultSettingsPath, INSTALL_STATUSLINE_USAGE);
  const dryRun = values['dry-run'] === true;

  const result = installStatusline({ settingsPath, scriptPath: defaultStatuslineScriptPath(), statuslineDir: defaultStatuslineDir(), dryRun });

  io.out(`Settings file: ${settingsPath}\n`);
  const after = result.previous === null ? 'running no command after it (there was none before)' : `running after it: ${result.previous}`;
  io.out(`  ${result.status.padEnd(9)}  statusLine, ${after}\n`);
  if (dryRun) {
    // What a run would write: the object is last, so that everything from its first line on is the JSON.
    if (result.backupPath !== null) io.out(`Backup would be: ${result.backupPath}\n`);
    io.out(
      result.changed
        ? 'Dry run: nothing was written. This is the "statusLine" object that would be written:\n'
        : 'Dry run: nothing would change, the taskmaster statusLine is already in place. This is the "statusLine" object as it stands:\n',
    );
    io.out(`${JSON.stringify(result.statusLine, null, 2)}\n`);
  } else {
    if (result.backupPath !== null) io.out(`Backup: ${result.backupPath}\n`);
    io.out(result.changed ? 'Done: the statusLine command is the taskmaster wrapper now.\n' : 'Nothing changed: the taskmaster statusLine is already in place.\n');
  }
  return 0;
}

function uninstallStatuslineCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(UNINSTALL_STATUSLINE_USAGE, () =>
    parseArgs({ args: [...args], options: { settings: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: false }),
  );
  if (values.help === true) {
    io.out(UNINSTALL_STATUSLINE_USAGE);
    return 0;
  }
  const settingsPath = pathOption('--settings', values.settings, defaultSettingsPath, UNINSTALL_STATUSLINE_USAGE);

  const result = uninstallStatusline({ settingsPath });

  if (!result.changed) {
    io.out(`Nothing to remove: ${settingsPath} ${existsSync(settingsPath) ? 'has no taskmaster statusLine' : 'does not exist'}.\n`);
    return 0;
  }
  io.out(`Settings file: ${settingsPath}\n`);
  io.out(result.restored === null ? '  removed    statusLine (there was none before the install)\n' : `  restored   statusLine: ${result.restored}\n`);
  if (result.backupPath !== null) io.out(`Backup: ${result.backupPath}\n`);
  io.out(result.restored === null ? 'Done: the statusLine is removed.\n' : 'Done: the statusLine command is the one it wrapped again.\n');
  return 0;
}

// install-context, uninstall-context, install-skills, uninstall-skills ----------------------------------------------------------

function installContextCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(INSTALL_CONTEXT_USAGE, () =>
    parseArgs({
      args: [...args],
      options: { settings: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: false,
    }),
  );
  if (values.help === true) {
    io.out(INSTALL_CONTEXT_USAGE);
    return 0;
  }
  const settingsPath = pathOption('--settings', values.settings, defaultSettingsPath, INSTALL_CONTEXT_USAGE);
  const dryRun = values['dry-run'] === true;
  const config = loadConfig(resolveConfigPath(REPO_ROOT));

  const result = installContext({ settingsPath, glossaryDir: config.glossaryDir, kbDir: config.kbDir, workspaceRoot: config.workspaceRoot, dryRun });

  io.out(`Settings file: ${settingsPath}\n`);
  for (const { event, status } of result.events) io.out(`  ${status.padEnd(9)}  ${event}\n`);
  if (dryRun) {
    if (result.backupPath !== null) io.out(`Backup would be: ${result.backupPath}\n`);
    io.out(
      result.changed
        ? 'Dry run: nothing was written. This is the "hooks" block that would be written:\n'
        : 'Dry run: nothing would change, the context hooks are already in place. This is the "hooks" block as it stands:\n',
    );
    io.out(`${JSON.stringify(result.hooks, null, 2)}\n`);
  } else {
    if (result.backupPath !== null) io.out(`Backup: ${result.backupPath}\n`);
    io.out(result.changed ? 'Done: the context hooks are in place.\n' : 'Nothing changed: the context hooks are already in place.\n');
  }
  return 0;
}

function uninstallContextCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(UNINSTALL_CONTEXT_USAGE, () =>
    parseArgs({ args: [...args], options: { settings: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: false }),
  );
  if (values.help === true) {
    io.out(UNINSTALL_CONTEXT_USAGE);
    return 0;
  }
  const settingsPath = pathOption('--settings', values.settings, defaultSettingsPath, UNINSTALL_CONTEXT_USAGE);

  const result = uninstallContext({ settingsPath });

  if (!result.changed) {
    io.out(`Nothing to remove: ${settingsPath} ${existsSync(settingsPath) ? 'has no context hooks' : 'does not exist'}.\n`);
    return 0;
  }
  io.out(`Settings file: ${settingsPath}\n`);
  for (const { event, count } of result.removed) io.out(`  removed    ${event}${count > 1 ? ` (${String(count)} hooks)` : ''}\n`);
  if (result.backupPath !== null) io.out(`Backup: ${result.backupPath}\n`);
  io.out('Done: the context hooks are removed.\n');
  return 0;
}

function installDecideCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(INSTALL_DECIDE_USAGE, () =>
    parseArgs({
      args: [...args],
      options: { settings: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: false,
    }),
  );
  if (values.help === true) {
    io.out(INSTALL_DECIDE_USAGE);
    return 0;
  }
  const settingsPath = pathOption('--settings', values.settings, defaultSettingsPath, INSTALL_DECIDE_USAGE);
  const dryRun = values['dry-run'] === true;

  const result = installDecide({ settingsPath, dryRun, holdHours: loadConfig(resolveConfigPath(REPO_ROOT)).decisions.holdHours });

  io.out(`Settings file: ${settingsPath}\n`);
  for (const { event, status } of result.events) io.out(`  ${status.padEnd(9)}  ${event}\n`);
  if (dryRun) {
    if (result.backupPath !== null) io.out(`Backup would be: ${result.backupPath}\n`);
    io.out(
      result.changed
        ? 'Dry run: nothing was written. This is the "hooks" block that would be written:\n'
        : 'Dry run: nothing would change, the decide hook is already in place. This is the "hooks" block as it stands:\n',
    );
    io.out(`${JSON.stringify(result.hooks, null, 2)}\n`);
  } else {
    if (result.backupPath !== null) io.out(`Backup: ${result.backupPath}\n`);
    io.out(result.changed ? 'Done: the decide hook is in place.\n' : 'Nothing changed: the decide hook is already in place.\n');
  }
  return 0;
}

function uninstallDecideCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(UNINSTALL_DECIDE_USAGE, () =>
    parseArgs({ args: [...args], options: { settings: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: false }),
  );
  if (values.help === true) {
    io.out(UNINSTALL_DECIDE_USAGE);
    return 0;
  }
  const settingsPath = pathOption('--settings', values.settings, defaultSettingsPath, UNINSTALL_DECIDE_USAGE);

  const result = uninstallDecide({ settingsPath });

  if (!result.changed) {
    io.out(`Nothing to remove: ${settingsPath} ${existsSync(settingsPath) ? 'has no decide hooks' : 'does not exist'}.\n`);
    return 0;
  }
  io.out(`Settings file: ${settingsPath}\n`);
  for (const { event, count } of result.removed) io.out(`  removed    ${event}${count > 1 ? ` (${String(count)} hooks)` : ''}\n`);
  if (result.backupPath !== null) io.out(`Backup: ${result.backupPath}\n`);
  io.out('Done: the decide hooks are removed.\n');
  return 0;
}

function installSkillsCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(INSTALL_SKILLS_USAGE, () =>
    parseArgs({
      args: [...args],
      options: { 'skills-dir': { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: false,
    }),
  );
  if (values.help === true) {
    io.out(INSTALL_SKILLS_USAGE);
    return 0;
  }
  const skillsDir = pathOption('--skills-dir', values['skills-dir'], defaultSkillsDir, INSTALL_SKILLS_USAGE);
  const dryRun = values['dry-run'] === true;

  const entries = installSkills({ skillsDir, repoSkillsDir: defaultRepoSkillsDir(), dryRun });

  for (const { link, target, status } of entries) io.out(`  ${status.padEnd(9)}  ${link} -> ${target}${status === 'conflict' ? '  (left alone)' : ''}\n`);
  const conflicts = entries.filter((entry) => entry.status === 'conflict');
  if (conflicts.length > 0) {
    io.err(`taskmaster: ${conflicts.map((entry) => entry.link).join(', ')} already exist${conflicts.length === 1 ? 's' : ''} and ${conflicts.length === 1 ? 'is' : 'are'} not a link to this repository's skill, so left alone\n`);
    return 1;
  }
  io.out(dryRun ? 'Dry run: nothing was linked.\n' : 'Done.\n');
  return 0;
}

function uninstallSkillsCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(UNINSTALL_SKILLS_USAGE, () =>
    parseArgs({ args: [...args], options: { 'skills-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: false }),
  );
  if (values.help === true) {
    io.out(UNINSTALL_SKILLS_USAGE);
    return 0;
  }
  const skillsDir = pathOption('--skills-dir', values['skills-dir'], defaultSkillsDir, UNINSTALL_SKILLS_USAGE);

  const removals = uninstallSkills({ skillsDir, repoSkillsDir: defaultRepoSkillsDir() });

  for (const { link } of removals) io.out(`  removed    ${link}\n`);
  io.out(removals.length === 0 ? `Nothing to remove: ${skillsDir} has no links to this repository's skills.\n` : `Done: removed ${String(removals.length)} link${removals.length === 1 ? '' : 's'}.\n`);
  return 0;
}

// ledger query ----------------------------------------------------------------------------------------------------------------

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;

/** Milliseconds since the epoch from `--since`/`--until`: digits are ms, a bare date is that day's local midnight, else ISO 8601. */
function timeOption(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  let ms = Number.NaN;
  const day = ISO_DAY.exec(text);
  if (/^\d+$/.test(text)) {
    ms = Number(text);
  } else if (day !== null) {
    const [year, month, date] = [Number(day[1]), Number(day[2]), Number(day[3])];
    const local = new Date(year, month - 1, date);
    // new Date(2026, 12, 45) rolls over into the next year instead of failing, so check the day came out as written.
    if (local.getFullYear() === year && local.getMonth() === month - 1 && local.getDate() === date) ms = local.getTime();
  } else if (ISO_TIME.test(text)) {
    ms = Date.parse(text);
  }
  if (!Number.isFinite(ms)) {
    throw new UsageError(`${flag} must be milliseconds since the epoch or an ISO date or time (2026-10-22, 2026-10-22T09:30), got "${value}"`, QUERY_USAGE);
  }
  return ms;
}

function limitOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value.trim());
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new UsageError(`--limit must be a whole number of at least 1, got "${value}"`, QUERY_USAGE);
  }
  return limit;
}

function queryCommand(args: readonly string[], io: Io): number {
  const { values } = parsing(QUERY_USAGE, () =>
    parseArgs({
      args: [...args],
      options: {
        since: { type: 'string' },
        until: { type: 'string' },
        session: { type: 'string' },
        event: { type: 'string' },
        repo: { type: 'string' },
        limit: { type: 'string' },
        data: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }),
  );
  if (values.help === true) {
    io.out(QUERY_USAGE);
    return 0;
  }
  const since = timeOption('--since', values.since);
  const until = timeOption('--until', values.until);
  const limit = limitOption(values.limit);
  const ledger = new Ledger(pathOption('--data', values.data, defaultLedgerDir, QUERY_USAGE));

  const rows = ledger.query({ since, until, sessionId: values.session, event: values.event, repo: values.repo, limit });

  for (const row of rows) io.out(`${JSON.stringify(row)}\n`);
  if (ledger.skipped > 0) {
    io.err(`taskmaster: skipped ${String(ledger.skipped)} line${ledger.skipped === 1 ? '' : 's'} in the ledger that could not be read (not JSON, or not a ledger row)\n`);
  }
  return 0;
}

// serve -----------------------------------------------------------------------------------------------------------------------

async function serveCommand(args: readonly string[], io: Io): Promise<number> {
  const { values } = parsing(SERVE_USAGE, () =>
    parseArgs({ args: [...args], options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: false }),
  );
  if (values.help === true) {
    io.out(SERVE_USAGE);
    return 0;
  }
  const configPath = values.config === undefined ? undefined : pathOption('--config', values.config, () => '', SERVE_USAGE);
  // The server (Fastify, chokidar, the store) is loaded only when it is wanted: `taskmaster install-hooks` does not need any of it.
  const { runServer } = await import('./server');
  return runServer(configPath, { io });
}

function ledgerCommand(args: readonly string[], io: Io): number {
  const [subcommand, ...rest] = args;
  if (subcommand === 'query') return queryCommand(rest, io);
  if (subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    io.out(LEDGER_USAGE);
    return 0;
  }
  throw new UsageError(subcommand === undefined ? 'ledger needs a command' : `unknown ledger command "${subcommand}"`, LEDGER_USAGE);
}

// main ------------------------------------------------------------------------------------------------------------------------

/** Runs one command line (without `node` and the script name) and returns the exit code. Never throws. */
export async function main(argv: readonly string[], io: Io = processIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'install-hooks':
        return installCommand(rest, io);
      case 'uninstall-hooks':
        return uninstallCommand(rest, io);
      case 'install-statusline':
        return installStatuslineCommand(rest, io);
      case 'uninstall-statusline':
        return uninstallStatuslineCommand(rest, io);
      case 'install-context':
        return installContextCommand(rest, io);
      case 'uninstall-context':
        return uninstallContextCommand(rest, io);
      case 'install-decide':
        return installDecideCommand(rest, io);
      case 'uninstall-decide':
        return uninstallDecideCommand(rest, io);
      case 'install-skills':
        return installSkillsCommand(rest, io);
      case 'uninstall-skills':
        return uninstallSkillsCommand(rest, io);
      case 'ledger':
        return ledgerCommand(rest, io);
      case 'vocab':
        return await vocabCommand(rest, io);
      case 'kb':
        return await kbCommand(rest, io);
      case 'learn':
        return await learnCommand(rest, io);
      case 'ticket':
        return ticketCommand(rest, io);
      case 'serve':
        return await serveCommand(rest, io);
      case '--help':
      case '-h':
      case 'help':
        io.out(USAGE);
        return 0;
      case undefined:
        io.err(USAGE);
        return 2;
      default:
        throw new UsageError(`unknown command "${command}"`, USAGE);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`taskmaster: ${error.message}\n\n${error.usage}`);
      return 2;
    }
    io.err(`taskmaster: ${error instanceof Error ? error.message : String(error)}\n`);   // a settings file that cannot be used, a ledger that cannot be read
    return 1;
  }
}

/** True when this file is the script node was started with (and not just imported by the bin shim, a test or the server). */
function isEntryScript(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;   // argv[1] is not a file (`node -`, a REPL)
  }
}

// Run as a script (`tsx src/cli.ts install-hooks`, `node --import tsx src/cli.ts ...`) it runs the command line; imported, it only
// defines main().
if (isEntryScript()) process.exitCode = await main(process.argv.slice(2));
