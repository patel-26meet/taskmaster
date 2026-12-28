import type { Exec } from '../../src/dispatch/exec';

export interface Call { args: string[]; jql: string | null }
type Reply = { stdout: string; stderr?: string; code?: number };

/** A fake acli: `answer` gets the JQL (or the key of a view) and returns the reply. */
export function fakeAcli(answer: (jql: string, args: string[]) => Reply): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (file, args) => {
    if (file !== 'acli') throw new Error(`unexpected command ${file}`);
    const at = args.indexOf('--jql');
    const jql = at >= 0 ? args[at + 1]! : null;
    calls.push({ args, jql });
    const reply = answer(jql ?? args[3]!, args);
    return { stdout: reply.stdout, stderr: reply.stderr ?? '', code: reply.code ?? 0 };
  };
  return { exec, calls };
}

export function issue(key: string, type: string, summary: string, status = 'To Do', assignee: string | null = 'Meet Maulesh Patel'): object {
  return { key, fields: { summary, status: { name: status }, issuetype: { name: type }, assignee: assignee === null ? null : { displayName: assignee } } };
}

export const json = (value: unknown): Reply => ({ stdout: JSON.stringify(value) });
