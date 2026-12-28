import type { AgentsEntry } from '../../src/sources/agents';

/**
 * An entry of the agents list for tests: an interactive session that is idle, with no id, no state and no pid, named `demo`, in no
 * directory. A test file says what its sessions have in common with `over` (the directory they are in, the pid they have, when they
 * started) in a one-line `agent` of its own, so that the fields that are the list's, and not the test's, are written down once.
 */
export function agentsEntry(sessionId: string, over: Partial<AgentsEntry> = {}): AgentsEntry {
  return {
    id: null,
    sessionId,
    name: 'demo',
    cwd: '',
    pid: null,
    startedAt: 0,
    kind: 'interactive',
    state: null,
    status: 'idle',
    waitingFor: null,
    ...over,
  };
}
