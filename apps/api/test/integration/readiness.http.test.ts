import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { Database } from '../../src/db/types.ts';
import { buildApp } from '../../src/http/app.ts';
import { bossCheck, composeReadiness, dbCheck } from '../../src/http/readiness.ts';
import { createProducerBoss, installBossSchema } from '../../src/jobs/boss.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { testConfig } from '../support/env.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';

// I18, readiness over HTTP (design sections 9 and 14, test I18: "readiness fails when the database
// is unreachable"). The clauses and the test that owns each:
//
//   clause                                             owned by
//   -------------------------------------------------  ---------------------------------------------
//   database port closed: 503, the process stays up    boot.test.ts "stays up and answers 503 ..."
//   database that never answers: 503 inside 3 s       boot.test.ts "... accepts connections but never answers"
//   pg-boss schema missing: 503, then 200 by itself    boot.test.ts "... until the pg-boss schema is installed ..."
//   draining: 503 with Retry-After, check not called   app.test.ts, and boot.test.ts (SIGTERM)
//   whole outage of a running API and worker           outage.test.ts (I27), real processes
//   the producer check alone against a real producer   boot.test.ts "bossCheck against a real producer"
//   a failed check is logged by code, never its text   app.test.ts (a stub), and here (real errors)
//   EACH CHECK FAILS READINESS ON ITS OWN, over HTTP   here: in every test above the database and pg-boss
//   and recovers on the same instance, repeatedly      fail together, so a check that swallowed its own
//                                                      error would not have changed a single result
//
// What this file adds. `buildApp` runs with the real `composeReadiness`, `dbCheck` and `bossCheck`,
// but the API's own pool and the pg-boss producer sit on two private databases, so a test can make
// one of them unreachable and leave the other alone. Unreachable means what I27 means: new
// connections refused and every backend terminated, from a connection to a third database. The
// composition in `server.ts` (the list of checks and the 3 s limit) is proven on a real process by
// the boot tests above, because only a real process reads `DATABASE_URL` for both.

const adminUrl = inject('databaseUrl');

let appDatabase: PrivateDatabase;
let bossDatabase: PrivateDatabase;
let db: Kysely<Database>;
let boss: PgBoss;
let app: FastifyInstance;
const logs: string[] = [];
const lifecycle = { draining: false };
// What the real server knows from the start of the producer; the test flips it by hand.
let bossStarted = true;

beforeAll(async () => {
  appDatabase = await createPrivateDatabase('readyapi');
  bossDatabase = await createPrivateDatabase('readyboss');
  await installBossSchema(bossDatabase.url);

  // Pool and producer errors during an outage are expected and are not the test's concern; the
  // listeners keep a dropped connection from becoming an uncaught exception (design section 14).
  db = createDb(appDatabase.url, { max: 2, onError: () => undefined });
  boss = await createProducerBoss(testConfig(bossDatabase.url), { onError: () => undefined });
  app = buildApp({
    config: testConfig(appDatabase.url, { LOG_LEVEL: 'info' }),
    db,
    boss,
    ports: { payment: new SimulatedPaymentProvider() },
    readiness: composeReadiness([dbCheck(db), bossCheck(boss, () => bossStarted)]),
    lifecycle,
    logStream: { write: (message: string) => void logs.push(message.trimEnd()) },
  });
  await app.ready();
}, 120_000);

beforeEach(() => {
  logs.length = 0;
});

afterEach(async () => {
  // Whatever a test left blocked or flipped is put back, so a failure cannot leak into the next test.
  await Promise.all([allow(appDatabase), allow(bossDatabase)]);
  bossStarted = true;
  lifecycle.draining = false;
});

afterAll(async () => {
  await app.close();
  await boss.stop({ graceful: false, timeout: 1000 });
  await db.destroy();
  await appDatabase.drop();
  await bossDatabase.drop();
}, 120_000);

// ---- helpers -----------------------------------------------------------------------------------------

const nameOf = (database: PrivateDatabase): string => new URL(database.url).pathname.slice(1);

async function asAdmin(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

// New connections refused and every connection of the database ended (PB-13), as in I27.
async function block(database: PrivateDatabase): Promise<void> {
  await asAdmin(`alter database ${nameOf(database)} allow_connections false`);
  await asAdmin(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${nameOf(database)}'`,
  );
}

const allow = (database: PrivateDatabase): Promise<void> =>
  asAdmin(`alter database ${nameOf(database)} allow_connections true`);

type Answer = Awaited<ReturnType<FastifyInstance['inject']>>;

const ready = (): Promise<Answer> => app.inject({ method: 'GET', url: '/api/health/ready' });
const live = (): Promise<Answer> => app.inject({ method: 'GET', url: '/api/health/live' });

// Nothing that says where the database is or how to log in to it, in what a client or a log reader
// sees. The names are the private databases' own and long enough that they cannot occur by chance.
function connectionDetails(): string[] {
  const admin = new URL(adminUrl);
  const details = [
    nameOf(appDatabase),
    nameOf(bossDatabase),
    `${admin.hostname}:${admin.port}`,
    'postgres://',
    'postgresql://',
    'ECONNREFUSED',
    'terminating connection',
    'not currently accepting connections',
  ];
  if (admin.password.length >= 6) details.push(admin.password);
  return details;
}

function expectNoConnectionDetails(text: string): void {
  for (const detail of connectionDetails()) expect(text).not.toContain(detail);
}

function expectReady(answer: Answer): void {
  expect(answer.statusCode).toBe(200);
  expect(answer.json()).toEqual({ status: 'ready' });
}

function expectUnavailable(answer: Answer): void {
  expect(answer.statusCode).toBe(503);
  expect(answer.headers['retry-after']).toBe('5');
  expect(answer.headers['content-type']).toMatch(/^application\/problem\+json/);
  const body = answer.json<Record<string, unknown>>();
  expect(body).toMatchObject({ code: 'service_unavailable', status: 503 });
  expect(body).not.toHaveProperty('detail');
  expectNoConnectionDetails(answer.body);
}

async function expectLive(): Promise<void> {
  const answer = await live();
  expect(answer.statusCode).toBe(200);
  expect(answer.json()).toEqual({ status: 'ok' });
}

// The log lines the readiness route wrote for failed checks, parsed.
function failedCheckLines(): { errorCode?: unknown; level: number }[] {
  return logs
    .map((line) => JSON.parse(line) as { msg?: string; errorCode?: unknown; level: number })
    .filter((entry) => entry.msg === 'readiness check failed');
}

// One outage of one database, seen from outside: ready, then unreachable (503 on every probe,
// liveness 200), then reachable again (200 at once, on the same application instance).
async function outageAndRecovery(database: PrivateDatabase): Promise<void> {
  expectReady(await ready());
  try {
    await block(database);
    expectUnavailable(await ready());
    // A second probe in the same outage is still 503: a check that failed once is not remembered
    // as passed, and a failure is not cached beyond the probe.
    expectUnavailable(await ready());
    await expectLive();
  } finally {
    await allow(database);
  }
  expectReady(await ready());
}

// ---- tests -------------------------------------------------------------------------------------------

describe('I18: readiness over HTTP, each check on its own', () => {
  it('is 200 with both the database and pg-boss reachable, and liveness is 200', async () => {
    expectReady(await ready());
    await expectLive();
    expect(failedCheckLines()).toEqual([]);
  });

  it('is 503 when only the database is unreachable, and 200 again on the same instance, twice', async () => {
    await outageAndRecovery(appDatabase);
    await outageAndRecovery(appDatabase);
  });

  it('is 503 when only the pg-boss producer cannot reach its database, and 200 again, twice', async () => {
    await outageAndRecovery(bossDatabase);
    await outageAndRecovery(bossDatabase);
  });

  it('is 503 while the producer has not started, though the database is fine, and 200 once it has', async () => {
    bossStarted = false;
    expectUnavailable(await ready());
    await expectLive();
    expect(failedCheckLines().map((entry) => entry.errorCode)).toEqual(['BOSS_NOT_STARTED']);

    bossStarted = true;
    expectReady(await ready());
  });

  it('answers liveness while both databases are unreachable, and one 503 with one log line per probe', async () => {
    expectReady(await ready());
    try {
      await Promise.all([block(appDatabase), block(bossDatabase)]);
      await expectLive();
      logs.length = 0;
      expectUnavailable(await ready());
      // Both checks failed, the probe is one request: one answer and one line, not one per check.
      expect(failedCheckLines()).toHaveLength(1);
    } finally {
      await Promise.all([allow(appDatabase), allow(bossDatabase)]);
    }
    expectReady(await ready());
  });

  it('logs a failed check by its error code only, never by the text of the connection error', async () => {
    expectReady(await ready());
    for (const database of [appDatabase, bossDatabase]) {
      logs.length = 0;
      try {
        await block(database);
        expectUnavailable(await ready());
      } finally {
        await allow(database);
      }

      const failures = failedCheckLines();
      expect(failures).toHaveLength(1);
      // The code of the driver or of the server (for example a SQLSTATE or a socket error), and
      // not the fallback of the route for an error that carries none.
      expect(failures[0]?.errorCode).toEqual(expect.stringMatching(/^[A-Za-z0-9_]{3,}$/));
      expect(failures[0]?.errorCode).not.toBe('unknown');
      expectNoConnectionDetails(logs.join('\n'));
      expectReady(await ready());
    }
  });

  it('sends Retry-After on the 503 of an unavailable dependency only, never on another answer', async () => {
    const fine = await ready();
    expectReady(fine);
    expect(fine.headers['retry-after']).toBeUndefined();

    // A client error is the caller's to fix, not a reason to try the same request again later.
    const unknown = await app.inject({ method: 'GET', url: '/api/no-such-route' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers['retry-after']).toBeUndefined();

    try {
      await block(appDatabase);
      expect((await ready()).headers['retry-after']).toBe('5');
    } finally {
      await allow(appDatabase);
    }
  });

  it('answers 503 without asking either check while the process is draining, and 200 after', async () => {
    expectReady(await ready());
    try {
      // A database that is unreachable would make a check fail and log if a check were asked; the
      // drain is decided first, so the answer is the same 503 and nothing is logged.
      await block(appDatabase);
      lifecycle.draining = true;
      logs.length = 0;
      expectUnavailable(await ready());
      await expectLive();
      expect(failedCheckLines()).toEqual([]);

      // Not draining any more, the same unreachable database is now found by its check.
      lifecycle.draining = false;
      expectUnavailable(await ready());
      expect(failedCheckLines()).toHaveLength(1);
    } finally {
      await allow(appDatabase);
    }
    expectReady(await ready());
  });
});
