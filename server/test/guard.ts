import { Socket } from 'node:net';

// Set up before every test file (vitest.config.ts): a test that connects to port 4242 or 5173 fails at once, with the reason.
//
// 4242 is where the taskmaster server of the person who runs these tests listens, with their real ~/.claude and their real ledger behind it, and
// 5173 is their Vite dev server. A test that posts to them (a hook event, a request) writes into a board and a ledger that are in use (ruling
// R32: every `npm test` once put a made-up session on the live board). Tests start their own server on port 0 and talk to that one.
//
// Every TCP client of Node comes down to Socket.prototype.connect (fetch, http.request, net.connect), so that is where it is stopped.
// A child process (the relay hook, run by hook-script.test.ts) is not in this process and is not stopped here: it is given its port.

const LIVE_PORTS: ReadonlySet<number> = new Set([4242, 5173]);

/** The port a call of `socket.connect` is for: `connect(port, host)`, `connect({ port })`, or the already normalized `[{ port }, callback]`. */
function portOf(args: unknown[]): number | null {
  const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
  const port: unknown = typeof first === 'object' && first !== null && 'port' in first ? first.port : first;
  if (typeof port === 'number') return port;
  return typeof port === 'string' && /^\d+$/.test(port) ? Number(port) : null;
}

const connect = Socket.prototype.connect;

Socket.prototype.connect = function guardedConnect(this: Socket, ...args: unknown[]): Socket {
  const port = portOf(args);
  if (port !== null && LIVE_PORTS.has(port)) {
    throw new Error(`a test tried to connect to port ${String(port)}, where the live taskmaster server or Vite dev server listens: start a server on port 0 and use that one`);
  }
  return Reflect.apply(connect, this, args) as Socket;
} as typeof Socket.prototype.connect;

// No booted server or child process of a test may build a live Jev judge from a key in the environment.
if (process.env.TASKMASTER_LIVE_JEV !== '1') delete process.env.TYPESAFE_API_KEY;
