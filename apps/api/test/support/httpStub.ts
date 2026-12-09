import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { Socket } from 'node:net';

// A small HTTP server for tests that need something to answer a real outbound request: it records
// every request it receives and answers each one as the handler says. The webhook delivery job is
// the first user (task 6.4); the refund provider call can use it too.

export type StubRequest = {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  /** The body as received, as text. */
  body: string;
  /** The host clock when the request arrived, in milliseconds (only ever compared to the host clock). */
  at: number;
};

/** What to do with a request: answer it (after `delayMs`, with `body` as text), or never answer. */
export type StubAnswer = { status: number; delayMs?: number; body?: string } | 'hang';

export type HttpStub = {
  /** `http://127.0.0.1:<port>`, no trailing slash. */
  url: string;
  port: number;
  /** Every request received so far, oldest first. */
  requests: StubRequest[];
  /** Stops listening and drops every open connection, answered or not. Safe to call twice. */
  stop(): Promise<void>;
};

// `handler` receives the request and its 1-based position, so a test can script "fail twice, then
// succeed". Pass `port` to listen on a port chosen earlier (a test that starts the stub late, on
// the port a worker was already told to post to).
export async function startHttpStub(
  handler: (request: StubRequest, n: number) => StubAnswer,
  options: { port?: number } = {},
): Promise<HttpStub> {
  const requests: StubRequest[] = [];
  const sockets = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request: StubRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        at: Date.now(),
      };
      requests.push(request);
      const answer = handler(request, requests.length);
      if (answer === 'hang') return;

      const respond = () => {
        res.writeHead(answer.status, { 'content-type': 'text/plain' });
        res.end(answer.body ?? '');
      };
      if (answer.delayMs === undefined) return respond();
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!res.destroyed) respond();
      }, answer.delayMs);
      timers.add(timer);
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub has no port');

  let stopped: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    stop() {
      stopped ??= new Promise<void>((resolve) => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        // `close` waits for open connections, and a hanging request never ends: drop them.
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      });
      return stopped;
    },
  };
}
