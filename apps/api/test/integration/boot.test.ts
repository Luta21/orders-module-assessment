import { randomUUID } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, inject, it } from 'vitest';
import { loadConfig } from '../../src/config/index.ts';
import { bossCheck } from '../../src/http/readiness.ts';
import { createProducerBoss, ensureQueues, installBossSchema } from '../../src/jobs/boss.ts';
import { freePort, spawnProcess, type SpawnedProcess } from '../support/procs.ts';

const SERVER = path.resolve(import.meta.dirname, '../../src/server.ts');
const SECRET = 'boot-test-secret-'.padEnd(32, 'z');

const adminUrl = inject('databaseUrl');
const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
const created: string[] = [];

const running: SpawnedProcess[] = [];

async function start(env: Record<string, string>): Promise<SpawnedProcess> {
  const proc = await spawnProcess(SERVER, env);
  running.push(proc);
  return proc;
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((proc) => proc.stop('SIGKILL')));
});

async function asAdmin(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

// A database of its own: pg-boss owns the `pgboss` schema of the database it runs in, and the
// API must find it installed (or not) exactly as a test arranges.
async function freshDatabase(label: string, options: { installed: boolean }): Promise<string> {
  const name = `boot_${label}_${suffix}`;
  await asAdmin(`create database ${name}`);
  created.push(name);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const databaseUrl = url.toString();
  if (options.installed) await installQueues(databaseUrl);
  return databaseUrl;
}

// What `npm run db:migrate` does for pg-boss: the schema, then the queues.
async function installQueues(databaseUrl: string): Promise<void> {
  const config = loadConfig({ DATABASE_URL: databaseUrl, PAYMENT_WEBHOOK_SECRET: SECRET });
  await installBossSchema(databaseUrl);
  const boss = await createProducerBoss(config);
  try {
    await ensureQueues(boss, config);
  } finally {
    await boss.stop({ graceful: true });
  }
}

afterAll(async () => {
  for (const name of created) await asAdmin(`drop database if exists ${name} with (force)`);
}, 120_000);

async function get(port: number, route: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(5000) });
}

// Ready is 200 only once the producer instance has started, a moment after the port opens.
async function waitForReady(port: number, timeoutMs = 20_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await get(port, '/api/health/ready');
    if (response.status === 200) return response;
    if (Date.now() > deadline) throw new Error(`not ready after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('API boot under native type stripping (FA-3)', () => {
  it('boots, serves live and ready, drains with 503 on SIGTERM and exits 0', async () => {
    const port = await freePort();
    const proc = await start({
      DATABASE_URL: await freshDatabase('boot', { installed: true }),
      PAYMENT_WEBHOOK_SECRET: SECRET,
      API_PORT: String(port),
    });
    await proc.waitForLog(/api listening/, 15_000);

    expect((await get(port, '/api/health/live')).status).toBe(200);
    const ready = await waitForReady(port);
    expect(await ready.json()).toEqual({ status: 'ready' });

    const stopping = proc.stop('SIGTERM');
    await proc.waitForLog(/shutting down/, 5000);

    const draining = await get(port, '/api/health/ready');
    expect(draining.status).toBe(503);
    expect(draining.headers.get('retry-after')).toBe('5');
    expect(((await draining.json()) as { code: string }).code).toBe('service_unavailable');
    expect((await get(port, '/api/health/live')).status).toBe(200);

    expect(await Promise.race([stopping, proc.waitForExit(10_000)])).toBe(0);

    // The connection string, password included, never reaches the logs.
    expect(proc.output()).not.toMatch(/:\/\/[^\s"]*:[^\s"@]*@/);
  });

  it('stays up and answers 503 on ready when the database port is closed (Review Focus 3)', async () => {
    const port = await freePort();
    const closedDatabasePort = await freePort();
    const proc = await start({
      DATABASE_URL: `postgres://orders:orders@127.0.0.1:${closedDatabasePort}/orders`,
      PAYMENT_WEBHOOK_SECRET: SECRET,
      API_PORT: String(port),
    });
    await proc.waitForLog(/api listening/, 15_000);

    expect((await get(port, '/api/health/live')).status).toBe(200);
    const ready = await get(port, '/api/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(((await ready.json()) as { code: string }).code).toBe('service_unavailable');

    // Still serving after the failed check, and it shuts down cleanly even though the pg-boss
    // producer is still trying to start in the background.
    expect((await get(port, '/api/health/live')).status).toBe(200);
    expect(await proc.stop('SIGTERM')).toBe(0);
    expect(proc.output()).not.toContain('orders:orders');
  });

  it('answers 503 within the probe timeout when the database accepts connections but never answers', async () => {
    // A black hole: the TCP connection opens and nothing is ever said, as behind a dropped route.
    const sockets: net.Socket[] = [];
    const blackHole = net.createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => blackHole.listen(0, '127.0.0.1', resolve));
    const { port: databasePort } = blackHole.address() as net.AddressInfo;

    try {
      const port = await freePort();
      const proc = await start({
        DATABASE_URL: `postgres://orders:orders@127.0.0.1:${databasePort}/orders`,
        PAYMENT_WEBHOOK_SECRET: SECRET,
        API_PORT: String(port),
      });
      await proc.waitForLog(/api listening/, 15_000);

      const startedAt = Date.now();
      const ready = await get(port, '/api/health/ready');
      expect(ready.status).toBe(503);
      // The probe gave up at its own limit (3 s) rather than hanging with the connection.
      expect(Date.now() - startedAt).toBeLessThan(4500);
      await proc.waitForLog(/READINESS_TIMEOUT/, 5000);
      expect((await get(port, '/api/health/live')).status).toBe(200);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => blackHole.close(resolve));
    }
  }, 60_000);

  it('answers 503 on ready until the pg-boss schema is installed, then 200 without a restart', async () => {
    // The deploy order of a new environment: the API starts before `npm run db:migrate` has run.
    const databaseUrl = await freshDatabase('late', { installed: false });
    const port = await freePort();
    const proc = await start({
      DATABASE_URL: databaseUrl,
      PAYMENT_WEBHOOK_SECRET: SECRET,
      API_PORT: String(port),
    });
    await proc.waitForLog(/api listening/, 15_000);

    expect((await get(port, '/api/health/live')).status).toBe(200);
    const notReady = await get(port, '/api/health/ready');
    expect(notReady.status).toBe(503);
    expect(((await notReady.json()) as { code: string }).code).toBe('service_unavailable');
    // The reason is in the log, once, from the library's own start retry.
    await proc.waitForLog(/"reason":"pg-boss is not installed".*retrying/, 5000);

    await installQueues(databaseUrl);

    // The producer retries its start in the background: the next attempt is a few seconds away.
    const ready = await waitForReady(port, 45_000);
    expect(await ready.json()).toEqual({ status: 'ready' });
    expect(await proc.stop('SIGTERM')).toBe(0);
  }, 90_000);

  it('exits non-zero and names the variable when the environment is invalid', async () => {
    const proc = await start({ API_PORT: String(await freePort()) });
    expect(await proc.waitForExit(15_000)).toBe(1);
    expect(proc.output()).toContain('Invalid configuration');
    expect(proc.output()).toContain('DATABASE_URL');
    expect(proc.output()).toContain('PAYMENT_WEBHOOK_SECRET');
  });

  it('does not echo a rejected secret when it exits', async () => {
    const shortSecret = 'too-short-secret';
    const proc = await start({
      DATABASE_URL: inject('databaseUrl'),
      PAYMENT_WEBHOOK_SECRET: shortSecret,
    });
    expect(await proc.waitForExit(15_000)).toBe(1);
    expect(proc.output()).toContain('PAYMENT_WEBHOOK_SECRET');
    expect(proc.output()).not.toContain(shortSecret);
  });
});

describe('bossCheck against a real producer instance (PB-14)', () => {
  it('passes while the pool reaches the database, fails while it cannot, recovers on its own, and fails once stopped', async () => {
    const databaseUrl = await freshDatabase('check', { installed: true });
    const name = new URL(databaseUrl).pathname.slice(1);
    const config = loadConfig({ DATABASE_URL: databaseUrl, PAYMENT_WEBHOOK_SECRET: SECRET });
    // During the outage the instance emits `error` events; none of them is the test's concern.
    const boss = await createProducerBoss(config, { onError: () => undefined });
    const check = bossCheck(boss, () => true);

    try {
      await expect(check()).resolves.toBe(undefined);

      // Every connection dropped and new ones refused, as in the database outage of I27.
      await asAdmin(`alter database ${name} allow_connections false`);
      await asAdmin(
        `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${name}'`,
      );
      await expect(check()).rejects.toThrow();

      // Same instance, no restart: ready again as soon as the database accepts connections.
      await asAdmin(`alter database ${name} allow_connections true`);
      const deadline = Date.now() + 10_000;
      for (;;) {
        const outcome = await check().then(
          () => 'ready',
          () => 'failing',
        );
        if (outcome === 'ready') break;
        if (Date.now() > deadline) throw new Error('the check did not recover within 10 s');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      await asAdmin(`alter database ${name} allow_connections true`);
      await boss.stop({ graceful: false, timeout: 1000 });
    }

    await expect(check()).rejects.toThrow(/not opened/i);
  }, 60_000);
});
