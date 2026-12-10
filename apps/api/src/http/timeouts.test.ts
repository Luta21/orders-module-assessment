import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.ts';
import { buildApp, CONNECTION_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from './app.ts';

// Security review, finding 2 (the Fastify part): the framework's defaults are a request timeout of
// 0 and a connection timeout of 0, so a client that sends part of a body and stops holds a
// connection open for ever. These tests start a real server on a loopback port with small limits
// (the `limits` seam of `buildApp`) and a raw socket that does what such a client does.

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function listen(limits?: Parameters<typeof buildApp>[0]['limits']) {
  const app = buildApp({
    config: loadConfig({
      DATABASE_URL: 'postgres://orders:orders@localhost:5432/orders',
      PAYMENT_WEBHOOK_SECRET: 'x'.repeat(32),
      LOG_LEVEL: 'silent',
    }),
    db: undefined as never,
    boss: undefined as never,
    ports: undefined as never,
    readiness: async () => {},
    lifecycle: { draining: false },
    limits,
  });
  apps.push(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, port: (app.server.address() as AddressInfo).port };
}

// A client that opens a connection, writes what it is given and then says nothing. Resolves with
// what the server wrote back and how long the connection stayed open, or rejects after `giveUpMs`.
function stallingClient(port: number, written: string, giveUpMs: number) {
  return new Promise<{ received: string; openedForMs: number }>((resolve, reject) => {
    const started = Date.now();
    let received = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(written));
    socket.on('data', (chunk) => {
      received += String(chunk);
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(giveUp);
      resolve({ received, openedForMs: Date.now() - started });
    });
    const giveUp = setTimeout(() => {
      socket.destroy();
      reject(new Error(`the server kept the connection open for ${giveUpMs} ms`));
    }, giveUpMs);
  });
}

describe('limits on slow clients (finding 2)', () => {
  it('runs with a request timeout and a connection timeout of 30 s and 60 s', async () => {
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(CONNECTION_TIMEOUT_MS).toBe(60_000);
    const { app } = await listen();
    expect(app.server.requestTimeout).toBe(30_000);
    expect(app.server.timeout).toBe(60_000);
    // Node does not expire a stalled body at `requestTimeout` while the headers timeout is larger
    // (measured with the 408 test below), so the default must keep it at or below.
    expect(app.server.headersTimeout).toBeLessThanOrEqual(app.server.requestTimeout);
    expect(app.server.headersTimeout).toBeGreaterThan(0);
    // Not in the Node typings of this version, but a property of the server.
    expect(
      (app.server as unknown as { connectionsCheckingInterval: number })
        .connectionsCheckingInterval,
    ).toBe(5_000);
  });

  it('keeps the headers timeout at or below a shorter request timeout too', async () => {
    const { app } = await listen({ requestTimeoutMs: 300 });
    expect(app.server.headersTimeout).toBeLessThanOrEqual(300);
  });

  it('closes a request whose body stalls: 408, then the connection is gone', async () => {
    const { port } = await listen({
      requestTimeoutMs: 300,
      // The server looks for requests past their limit on an interval of its own (30 s by default).
      connectionsCheckingIntervalMs: 100,
    });
    // The header promises 100 bytes; 5 arrive and then nothing.
    const request =
      'POST /api/orders/quote HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
      'Content-Length: 100\r\n\r\n{"lin';
    const result = await stallingClient(port, request, 10_000);
    expect(result.received).toMatch(/^HTTP\/1\.1 408 /);
    expect(result.openedForMs).toBeLessThan(5_000);
  });

  it('closes a connection that is idle in the middle of a request line', async () => {
    const { port } = await listen({ connectionTimeoutMs: 300 });
    const result = await stallingClient(
      port,
      'POST /api/orders/quote HTTP/1.1\r\nHost: x\r\n',
      10_000,
    );
    expect(result.openedForMs).toBeLessThan(5_000);
  });

  it('does not touch a request that arrives whole and in time', async () => {
    const { app } = await listen({ requestTimeoutMs: 300, connectionsCheckingIntervalMs: 100 });
    const response = await fetch(
      `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/health/live`,
    );
    expect(response.status).toBe(200);
  });
});
