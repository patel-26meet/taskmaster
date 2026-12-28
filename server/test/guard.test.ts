import { once } from 'node:events';
import { createServer as createHttpServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Socket, connect, createConnection, createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

// The guard of test/guard.ts, which vitest.config.ts sets up before every test file. Nothing here reaches port 4242 or 5173: the guard
// stops the call before a socket is opened, and that is what is tested.

const servers: { close(): unknown }[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

describe('the guard against the live ports', () => {
  it.each([4242, 5173])('stops a socket that is connected to port %i, however the call is made', (port) => {
    const refused = /port \d+, where the live taskmaster server or Vite dev server listens/;

    expect(() => connect({ port, host: '127.0.0.1' })).toThrow(refused);
    expect(() => connect(port, '127.0.0.1')).toThrow(refused);
    expect(() => connect(String(port))).toThrow(refused);
    expect(() => createConnection({ port })).toThrow(refused);
    expect(() => new Socket().connect(port, 'localhost')).toThrow(refused);
    expect(() => new Socket().connect({ port: String(port) as unknown as number })).toThrow(refused);
  });

  it.each([4242, 5173])('makes a request to port %i fail, whether it is made by fetch or by http', async (port) => {
    const refused = new RegExp(`port ${String(port)}, where the live taskmaster server`);

    const fetched = await fetch(`http://127.0.0.1:${String(port)}/api/sessions`).then(
      () => 'answered',
      (error: unknown) => error,
    );

    expect(fetched).not.toBe('answered');
    expect(JSON.stringify([(fetched as { cause?: { message?: string } }).cause?.message ?? ''])).toMatch(refused);
    expect(() => get({ host: '127.0.0.1', port, path: '/api/sessions' })).toThrow(refused);
  });

  it('lets a connection to any other port through: to a server a test starts on port 0', async () => {
    const tcp = createServer((socket) => socket.end('hello'));
    const web = createHttpServer((_request, response) => response.end('ok'));
    servers.push(tcp, web);
    for (const server of [tcp, web]) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    const [tcpPort, webPort] = [(tcp.address() as AddressInfo).port, (web.address() as AddressInfo).port];
    expect([4242, 5173]).not.toContain(tcpPort);
    expect([4242, 5173]).not.toContain(webPort);

    const socket = connect(tcpPort, '127.0.0.1');
    const [chunk] = (await once(socket, 'data')) as [Buffer];
    socket.destroy();

    expect(chunk.toString()).toBe('hello');
    const response = await fetch(`http://127.0.0.1:${String(webPort)}/`);
    expect(await response.text()).toBe('ok');
  });

  it('lets a connection through that has no port at all (a path), and a refused connection to another port still fails as it does', async () => {
    expect(() => connect('/tmp/taskmaster-no-such-socket').destroy()).not.toThrow();
    const dead = createServer();
    dead.listen(0, '127.0.0.1');
    await once(dead, 'listening');
    const { port } = dead.address() as AddressInfo;
    dead.close();
    await once(dead, 'close');

    const error = await new Promise<NodeJS.ErrnoException>((resolve) => connect(port, '127.0.0.1').on('error', resolve));

    expect(error.code).toBe('ECONNREFUSED');
  });
});
