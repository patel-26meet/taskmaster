import { homedir } from 'node:os';
import type { TicketDetail, TicketRow } from '@taskmaster/shared';
import type { Exec } from '../dispatch/exec';
import { isRecord } from '../util/values';

// Read-only: only `acli jira workitem search` and `view` run here, never an edit or a transition.
// search cannot return `parent`, so Epics and Subtasks come from `parent = KEY` lookups instead of one view per row.

const SITE = 'https://your-team.atlassian.net/browse/';
const KEY = /^AS-\d+$/;
const TIMEOUT_MS = 60_000;
const CHUNK = 20;
const PARALLEL = 6;
const STEPS = [1, 3, 7, 14, 30, 90];
const VIEW_FIELDS = 'key,issuetype,summary,status,assignee,description,parent,subtasks';

type Json = Record<string, unknown>;

function messageLine(text: string): string {
  const line = text.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? 'acli failed';
  return line.replace(/^✗\s*(Error:\s*)?/, '');
}

async function acli(exec: Exec, args: string[]): Promise<unknown> {
  const { stdout, stderr, code } = await exec('acli', ['jira', 'workitem', ...args], { cwd: homedir(), timeoutMs: TIMEOUT_MS });
  const marked = [stdout, stderr].flatMap((t) => t.split('\n')).find((l) => l.trim().startsWith('✗'));
  if (marked !== undefined) throw new Error(messageLine(marked));
  if (code !== 0) throw new Error(messageLine(stderr.trim() !== '' ? stderr : stdout));
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(messageLine(stdout));
  }
}

async function search(exec: Exec, jql: string, only?: string): Promise<Json[]> {
  const out = await acli(exec, ['search', '--jql', jql, ...(only === undefined ? [] : ['--fields', only]), '--json', '--paginate']);
  if (!Array.isArray(out)) throw new Error('acli search did not return a list');
  return out.filter(isRecord);
}

async function pool<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const at = next++;
      out[at] = await work(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, run));
  return out;
}

const fields = (issue: Json): Json => (isRecord(issue.fields) ? issue.fields : {});
const nameOf = (value: unknown): string => (isRecord(value) && typeof value.name === 'string' ? value.name : '');
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function assigneeOf(issue: Json): string | null {
  const a = fields(issue).assignee;
  return isRecord(a) && typeof a.displayName === 'string' ? a.displayName : null;
}

function rowOf(issue: Json, mine: boolean): TicketRow {
  const f = fields(issue);
  return { key: text(issue.key), type: nameOf(f.issuetype), summary: text(f.summary), status: nameOf(f.status), assignee: assigneeOf(issue), mine, epic: null, subtasks: [] };
}

const subtaskOf = (issue: Json): TicketRow['subtasks'][number] => ({ key: text(issue.key), summary: text(fields(issue).summary), status: nameOf(fields(issue).status) });

const keyNumber = (key: string): number => Number(key.replace(/^\D+/, '')) || 0;

/** The smallest step whose answer holds each key; a failed step search counts as no answer. */
async function assignedSteps(exec: Exec, mineJql: string): Promise<Map<string, number>> {
  const answers = await Promise.all(
    STEPS.map((days) =>
      search(exec, `${mineJql} AND (assignee changed to currentUser() after -${days}d OR created >= -${days}d)`, 'key').catch(() => []),
    ),
  );
  const within = new Map<string, number>();
  answers.forEach((found, at) => {
    for (const issue of found) if (!within.has(text(issue.key))) within.set(text(issue.key), STEPS[at]!);
  });
  return within;
}

function byRecentAssignment(a: TicketRow, b: TicketRow): number {
  const x = a.assignedWithinDays ?? Infinity;
  const y = b.assignedWithinDays ?? Infinity;
  return x === y ? keyNumber(b.key) - keyNumber(a.key) : x < y ? -1 : 1;
}

export async function listTickets(exec: Exec, scope: 'mine' | 'all'): Promise<TicketRow[]> {
  const base = 'project = "AS"';
  const mineJql = `${base} AND assignee = currentUser()`;
  const [issues, mineIssues, epics, steps] = await Promise.all([
    search(exec, `${scope === 'mine' ? mineJql : base} ORDER BY key DESC`),
    scope === 'mine' ? Promise.resolve(null) : search(exec, mineJql),
    search(exec, `${base} AND issuetype = Epic`),
    assignedSteps(exec, mineJql),
  ]);
  const mineKeys = new Set((mineIssues ?? issues).map((i) => text(i.key)));
  const rows = issues.map((i) => rowOf(i, mineKeys.has(text(i.key))));
  for (const row of rows) row.assignedWithinDays = row.mine ? (steps.get(row.key) ?? null) : null;
  const byKey = new Map(rows.map((r) => [r.key, r]));

  const epicOf = new Map<string, { key: string; summary: string }>();
  await pool(epics.filter((e) => KEY.test(text(e.key))), async (epic) => {
    const children = await search(exec, `${base} AND parent = ${text(epic.key)}`);
    for (const child of children) epicOf.set(text(child.key), { key: text(epic.key), summary: text(fields(epic).summary) });
  });
  for (const row of rows) row.epic = epicOf.get(row.key) ?? null;

  const parents = rows.filter((r) => r.type !== 'Epic' && r.type !== 'Subtask' && KEY.test(r.key)).map((r) => r.key);
  const chunks: string[][] = [];
  for (let i = 0; i < parents.length; i += CHUNK) chunks.push(parents.slice(i, i + CHUNK));
  const busy = await pool(chunks, async (chunk) => ((await search(exec, `${base} AND issuetype = Subtask AND parent in (${chunk.join(', ')})`)).length > 0 ? chunk : []));
  await pool(busy.flat(), async (key) => {
    byKey.get(key)!.subtasks = (await search(exec, `${base} AND issuetype = Subtask AND parent = ${key}`)).map(subtaskOf);
  });
  return rows.sort(byRecentAssignment);
}

/** The plain text of an Atlassian document: block nodes end a line, a hard break is a line. */
function adfText(node: unknown): string {
  if (!isRecord(node)) return '';
  if (node.type === 'text') return text(node.text);
  if (node.type === 'hardBreak') return '\n';
  const attrs = isRecord(node.attrs) ? node.attrs : {};
  if (node.type === 'mention') return text(attrs.text) || (text(attrs.id) === '' ? '' : `@${text(attrs.id)}`);
  if (node.type === 'inlineCard') return text(attrs.url);
  if (node.type === 'emoji') return text(attrs.text) || text(attrs.shortName);
  const inner = Array.isArray(node.content) ? node.content : [];
  const joined = inner.map(adfText);
  return ['doc', 'bulletList', 'orderedList'].includes(text(node.type)) ? joined.join('\n') : joined.join('');
}

export async function viewTicket(exec: Exec, key: string): Promise<TicketDetail> {
  if (!KEY.test(key)) throw new Error('key must look like AS-<number>');
  const [view, mine] = await Promise.all([
    acli(exec, ['view', key, '--json', '--fields', VIEW_FIELDS]),
    search(exec, `project = "AS" AND key = ${key} AND assignee = currentUser()`),
  ]);
  if (!isRecord(view)) throw new Error('acli view did not return a ticket');
  const f = fields(view);
  const parentIssue = isRecord(f.parent) ? f.parent : null;
  const parent = parentIssue === null ? null : { key: text(parentIssue.key), type: nameOf(fields(parentIssue).issuetype) };
  const row = rowOf(view, mine.length > 0);
  row.key = key;
  if (parentIssue !== null && parent?.type === 'Epic') row.epic = { key: parent.key, summary: text(fields(parentIssue).summary) };
  row.subtasks = (Array.isArray(f.subtasks) ? f.subtasks : []).filter(isRecord).map(subtaskOf);
  return { ...row, description: adfText(f.description).trim(), descriptionDoc: isRecord(f.description) ? f.description : null, parent, url: `${SITE}${key}` };
}
