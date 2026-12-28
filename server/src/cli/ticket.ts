import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { GATE_KINDS } from '@taskmaster/shared';
import { COMMON, UsageError, emit, parsing, resolveEnv, sessionOption, cwdRepo, type Io } from './client';
import { Ledger } from '../store/ledger';

export const TICKET_USAGE = `Usage: taskmaster ticket event <KEY> --kind spec|pr|status|subtask|evidence --value <text> [--session <id>]
       taskmaster ticket gate <KEY> --kind ship|findings|criteria|blocked --file <path> [--session <id>]

event records that a session did something on an AS ticket (a spec written, a PR opened, a status moved, a subtask made, evidence published).
gate opens an autopilot gate: it copies the file text (cut at 20000 characters) into one ticket.gate row, then the session ends its turn.
Both write one ledger row; taskmaster never writes Jira. --session defaults to $CLAUDE_CODE_SESSION_ID.
Takes --data <dir> (default: the repo's dataDir) and --config <file>.
`;

const KINDS = ['spec', 'pr', 'status', 'subtask', 'evidence'] as const;
const GATE_TEXT_MAX = 20000;

function event(args: readonly string[], io: Io): number {
  const { values, positionals } = parsing(TICKET_USAGE, () =>
    parseArgs({ args: [...args], options: { ...COMMON, kind: { type: 'string' }, value: { type: 'string' }, session: { type: 'string' } }, allowPositionals: true }),
  );
  const key = positionals[0];
  if (key === undefined || positionals.length !== 1) throw new UsageError('event needs a ticket key', TICKET_USAGE);
  if (!/^AS-\d+$/.test(key)) throw new UsageError(`key must look like AS-<number>, got "${key}"`, TICKET_USAGE);
  const kind = KINDS.find((k) => k === values.kind);
  if (kind === undefined) throw new UsageError(`--kind must be one of ${KINDS.join(', ')}, got "${values.kind ?? ''}"`, TICKET_USAGE);
  if (values.value === undefined || values.value.trim() === '') throw new UsageError('event needs --value', TICKET_USAGE);
  const env = resolveEnv(values.data, values.config);
  const sessionId = sessionOption(values.session);
  const cwd = process.cwd();
  new Ledger(env.ledgerDir).append({
    event: `ticket.${kind}`, sessionId, repo: cwdRepo(env), agentId: null, agentType: null, cliVersion: null,
    payload: { key, value: values.value, sessionId, cwd },
  });
  emit(io, values.json === true, { ok: true }, () => 'ok\n');
  return 0;
}

function gate(args: readonly string[], io: Io): number {
  const { values, positionals } = parsing(TICKET_USAGE, () =>
    parseArgs({ args: [...args], options: { ...COMMON, kind: { type: 'string' }, file: { type: 'string' }, session: { type: 'string' } }, allowPositionals: true }),
  );
  const key = positionals[0];
  if (key === undefined || positionals.length !== 1) throw new UsageError('gate needs a ticket key', TICKET_USAGE);
  if (!/^AS-\d+$/.test(key)) throw new UsageError(`key must look like AS-<number>, got "${key}"`, TICKET_USAGE);
  const kind = GATE_KINDS.find((k) => k === values.kind);
  if (kind === undefined) throw new UsageError(`--kind must be one of ${GATE_KINDS.join(', ')}, got "${values.kind ?? ''}"`, TICKET_USAGE);
  if (values.file === undefined || values.file.trim() === '') throw new UsageError('gate needs --file', TICKET_USAGE);
  const file = resolve(values.file);
  if (!existsSync(file) || !statSync(file).isFile()) throw new UsageError(`--file "${values.file}" is not a readable file`, TICKET_USAGE);
  const text = readFileSync(file, 'utf8').slice(0, GATE_TEXT_MAX);
  const env = resolveEnv(values.data, values.config);
  const sessionId = sessionOption(values.session);
  const cwd = process.cwd();
  new Ledger(env.ledgerDir).append({
    event: 'ticket.gate', sessionId, repo: cwdRepo(env), agentId: null, agentType: null, cliVersion: null,
    payload: { key, value: kind, file, text, sessionId, cwd },
  });
  emit(io, values.json === true, { ok: true }, () => 'ok\n');
  return 0;
}

export function ticketCommand(args: readonly string[], io: Io): number {
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h' || command === 'help' || rest.includes('--help') || rest.includes('-h')) {
    io.out(TICKET_USAGE);
    return 0;
  }
  if (command === 'event') return event(rest, io);
  if (command === 'gate') return gate(rest, io);
  throw new UsageError(command === undefined ? 'ticket needs a command' : `unknown ticket command "${command}"`, TICKET_USAGE);
}
