import path from 'node:path';
import { afterEach, describe, expect, inject, it } from 'vitest';
import { freePort, spawnProcess, type SpawnedProcess } from '../support/procs.ts';

const SERVER = path.resolve(import.meta.dirname, '../../src/server.ts');
const SECRET = 'boot-test-secret-'.padEnd(32, 'z');

const running: SpawnedProcess[] = [];

async function start(env: Record<string, string>): Promise<SpawnedProcess> {
  const proc = await spawnProcess(SERVER, env);
  running.push(proc);
  return proc;
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((proc) => proc.stop('SIGKILL')));
});

async function get(port: number, route: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(5000) });
}

describe('API boot under native type stripping (FA-3)', () => {
  it('boots, serves live and ready, drains with 503 on SIGTERM and exits 0', async () => {
    const port = await freePort();
    const proc = await start({
      DATABASE_URL: inject('databaseUrl'),
      PAYMENT_WEBHOOK_SECRET: SECRET,
      API_PORT: String(port),
    });
    await proc.waitForLog(/api listening/, 15_000);

    expect((await get(port, '/api/health/live')).status).toBe(200);
    const ready = await get(port, '/api/health/ready');
    expect(ready.status).toBe(200);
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

    // Still serving after the failed check, and it shuts down cleanly.
    expect((await get(port, '/api/health/live')).status).toBe(200);
    expect(await proc.stop('SIGTERM')).toBe(0);
  });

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
