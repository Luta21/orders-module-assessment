import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import { fromKysely, getConstructionPlans, PgBoss } from 'pg-boss';
import type { ConstructorOptions, Job, JobWithMetadata } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { Database } from '../../src/db/types.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';

// Characterisation of pg-boss 12.41.0 for task 3.1 (ledger rows PB-1 to PB-13 in
// docs/plans/verified-facts.md). Each test pins what the library was observed to do, so an
// upgrade that changes it fails here instead of in the worker. The design numbers that depend on
// these facts are in docs/design.md section 10.
//
// The timed probes run side by side (describe.concurrent) to keep the file near 30 seconds; each
// uses queues of its own. The outage probe (PB-13) runs last and alone.
//
// The file runs in a database of its own: it drops and reinstalls the `pgboss` schema and blocks
// connections to the database during the outage probe, which the other files sharing the test
// Postgres must not see.

let privateDatabase: PrivateDatabase;
let url: string;
let db: Kysely<Database>;
const API_DIR = path.resolve(import.meta.dirname, '../..');

// The roles of design section 10, as constructor options.
const INSTALLER = { migrate: true, supervise: false, schedule: false, registerInstance: false };
const PRODUCER = { migrate: false, supervise: false, schedule: false, registerInstance: false };
const WORKER = {
  migrate: false,
  supervise: true,
  schedule: false,
  superviseIntervalSeconds: 1,
  // Expiry and heartbeat recovery run in the monitor pass, which each queue enters once per
  // monitorIntervalSeconds (default 60) however often supervision ticks (PB-10).
  monitorIntervalSeconds: 1,
  registerInstance: false,
};

const bosses: PgBoss[] = [];
const errorEvents = new Map<PgBoss, Error[]>();
// The instances a running probe created, so that each probe stops its own when it ends.
const scope = new AsyncLocalStorage<PgBoss[]>();

function newBoss(options: ConstructorOptions): PgBoss {
  const boss = new PgBoss({ connectionString: url, max: 4, ...options });
  const errors: Error[] = [];
  errorEvents.set(boss, errors);
  // An `error` event with no listener would throw inside the library's timers.
  boss.on('error', (error) => errors.push(error));
  bosses.push(boss);
  scope.getStore()?.push(boss);
  return boss;
}

function probe(name: string, body: () => Promise<void>, timeoutMs = 60_000): void {
  it(
    name,
    async () => {
      const own: PgBoss[] = [];
      try {
        await scope.run(own, body);
      } finally {
        for (const boss of own) await boss.stop({ graceful: false, timeout: 1000 }).catch(() => {});
      }
    },
    timeoutMs,
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  what: string,
  read: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs: number,
  everyMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

async function dbNowMs(): Promise<number> {
  const { rows } = await sql<{ ms: string }>`
    select (extract(epoch from clock_timestamp()) * 1000)::bigint::text as ms`.execute(db);
  return Number(rows[0]?.ms);
}

async function runOnOwnConnection(text: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(text);
  } finally {
    await client.end();
  }
}

let admin: PgBoss;

async function jobById<T = object>(queue: string, id: string): Promise<JobWithMetadata<T>> {
  const [job] = await admin.findJobs<T>(queue, { id });
  if (!job) throw new Error(`job ${id} not found in ${queue}`);
  return job;
}

beforeAll(async () => {
  privateDatabase = await createPrivateDatabase('pgboss');
  url = privateDatabase.url;
  db = createDb(url, { max: 5 });
  admin = newBoss(INSTALLER);
  await admin.start();
}, 120_000);

afterAll(async () => {
  for (const boss of bosses) await boss.stop({ graceful: false, timeout: 1000 }).catch(() => {});
  await db.destroy();
  await privateDatabase.drop();
}, 120_000);

describe('pg-boss 12.41.0 characterisation', () => {
  probe(
    'PB-1: a short-lived installer instance installs the schema, twice, without error',
    async () => {
      const schema = 'pgboss_pb1';
      await sql`drop schema if exists pgboss_pb1 cascade`.execute(db);

      const first = newBoss({ ...INSTALLER, schema });
      await first.start();
      const versionFirst = await first.schemaVersion();
      // start() returns while the background-migration (BAM) poll may still be running, so the flag
      // is transient right after it; on a fresh install it goes idle and no build is left pending.
      await waitFor('BAM idle', () => !first.isBamWorking(), 10_000);
      const bamStatus = await first.getBamStatus();
      const drift = await first.detectSchemaDrift();
      await first.stop();

      const second = newBoss({ ...INSTALLER, schema });
      await second.start();
      const versionSecond = await second.schemaVersion();
      await second.stop();

      const { rows } = await sql<{ version: number }>`
      select version from pgboss_pb1.version`.execute(db);

      // Schema version 48 is the one pg-boss 12.41.0 installs; an upgrade changes it.
      expect(versionFirst).toBe(48);
      expect(rows[0]?.version).toBe(48);
      expect(versionSecond).toBe(versionFirst);
      expect(bamStatus).toEqual([]);
      expect(drift.ok).toBe(true);

      // A producer cannot install: with migration off, start() refuses a missing schema.
      const producer = newBoss({ ...PRODUCER, schema: 'pgboss_pb1_missing' });
      await expect(producer.start()).rejects.toThrow(/pg-boss is not installed/);

      // The printed plan is not idempotent: running it again fails, so db:migrate uses start().
      // The plan carries its own BEGIN and COMMIT, so it runs on a connection of its own that is
      // closed afterwards: a failed run leaves that connection's transaction aborted.
      await sql`drop schema if exists pgboss_pb1 cascade`.execute(db);
      const plan = getConstructionPlans(schema);
      expect(plan).toMatch(/BEGIN/i);
      await runOnOwnConnection(plan);
      await expect(runOnOwnConnection(plan)).rejects.toThrow(/already exists/);
    },
  );

  probe(
    'PB-2: a producer needs start(); with migration, supervision and scheduling off it can send',
    async () => {
      const queue = 'pb2-producer';
      await admin.createQueue(queue);

      const producer = newBoss(PRODUCER);
      // Without start() the library's own pool is not open.
      await expect(producer.send(queue, { n: 1 })).rejects.toThrow(/Database not opened/);
      // A per-call db does not change that: send() reads the queue cache through the instance pool.
      await expect(
        db.transaction().execute((trx) => producer.send(queue, { n: 1 }, { db: fromKysely(trx) })),
      ).rejects.toThrow(/Database not opened/);

      await producer.start();
      const id = await producer.send(queue, { n: 2 });
      expect(id).toEqual(expect.any(String));
      const stored = await jobById<{ n: number }>(queue, id as string);
      expect(stored.data).toEqual({ n: 2 });
      expect(stored.state).toBe('created');

      // The roles of design section 10 leave no background work on a producer.
      expect([producer.isMaintaining(), producer.isBamWorking(), producer.isTimekeeping()]).toEqual(
        [false, false, false],
      );

      // registerInstance: false keeps an instance out of the registry; true writes a named row.
      const registered = newBoss({ ...PRODUCER, registerInstance: true, instanceName: 'pb2-api' });
      await registered.start();
      const instances = await admin.getInstances();
      expect(instances.map((instance) => instance.name)).toEqual(['pb2-api']);
    },
  );

  probe(
    'PB-3: send() with the caller transaction vanishes on rollback and exists after commit',
    async () => {
      const queue = 'pb3-transactional';
      await admin.createQueue(queue);
      const producer = newBoss(PRODUCER);
      await producer.start();

      const rolledBack = randomUUID();
      await expect(
        db.transaction().execute(async (trx) => {
          const id = await producer.send(
            queue,
            { tag: 'rolled-back' },
            { id: rolledBack, db: fromKysely(trx) },
          );
          expect(id).toBe(rolledBack);
          // Visible inside the transaction that wrote it.
          const inside = await sql<{ n: number }>`
          select count(*)::int as n from pgboss.job
          where name = ${queue} and id = ${rolledBack}`.execute(trx);
          expect(inside.rows[0]?.n).toBe(1);
          throw new Error('rollback on purpose');
        }),
      ).rejects.toThrow('rollback on purpose');
      expect(await admin.findJobs(queue, { id: rolledBack })).toEqual([]);

      const committed = randomUUID();
      await db.transaction().execute(async (trx) => {
        await producer.send(queue, { tag: 'committed' }, { id: committed, db: fromKysely(trx) });
      });
      const [row] = await admin.findJobs(queue, { id: committed });
      expect(row?.data).toEqual({ tag: 'committed' });

      const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from pgboss.job where name = ${queue}`.execute(db);
      expect(rows[0]?.n).toBe(1);
    },
  );

  probe('PB-4: send() resolves null when no row is inserted and throws on an error', async () => {
    const shortQueue = 'pb4-short';
    await admin.createQueue(shortQueue, { policy: 'short' });
    const standard = 'pb4-standard';
    await admin.createQueue(standard);
    const producer = newBoss(PRODUCER);
    await producer.start();

    // 'short' policy: one queued job at a time, so the second insert is dropped, not rejected.
    expect(await producer.send(shortQueue, { n: 1 })).toEqual(expect.any(String));
    expect(await producer.send(shortQueue, { n: 2 })).toBeNull();

    // An id that already exists is dropped too.
    const id = randomUUID();
    expect(await producer.send(standard, { n: 1 }, { id })).toBe(id);
    expect(await producer.send(standard, { n: 1 }, { id })).toBeNull();

    // The same inside a caller transaction: it carries on, so the caller must check for null.
    const inTrx = await db
      .transaction()
      .execute((trx) => producer.send(standard, { n: 2 }, { id, db: fromKysely(trx) }));
    expect(inTrx).toBeNull();

    // A missing queue is an error raised before any SQL, not a null.
    await expect(producer.send('pb4-no-such-queue', { n: 1 })).rejects.toThrow(
      /Queue pb4-no-such-queue does not exist/,
    );

    // An SQL error rejects too, also inside a caller transaction. A startAfter string that does
    // not begin with an ISO date is cast as an interval of seconds, so this one fails in SQL.
    await expect(
      producer.send(standard, { n: 3 }, { startAfter: 'not-a-timestamp' }),
    ).rejects.toThrow(/invalid input syntax for type interval/);
    await expect(
      db
        .transaction()
        .execute((trx) =>
          producer.send(standard, { n: 3 }, { startAfter: 'not-a-timestamp', db: fromKysely(trx) }),
        ),
    ).rejects.toThrow(/invalid input syntax/);
  });

  probe(
    'PB-5: startAfter takes an ISO string, a Date, seconds or Postgres timestamp text',
    async () => {
      const queue = 'pb5-start-after';
      await admin.createQueue(queue);
      const producer = newBoss(PRODUCER);
      await producer.start();

      const now = await dbNowMs();
      const target = now + 3000;
      const { rows: textRows } = await sql<{ t: string }>`
      select (clock_timestamp() + interval '1 hour')::text as t`.execute(db);
      const pgText = textRows[0]?.t as string;
      const withMicros = new Date(target).toISOString().replace(/\.\d{3}Z$/, '.123456Z');

      const ids = {
        iso: await producer.send(
          queue,
          { k: 'iso' },
          { startAfter: new Date(target).toISOString() },
        ),
        date: await producer.send(queue, { k: 'date' }, { startAfter: new Date(target) }),
        seconds: await producer.send(queue, { k: 'seconds' }, { startAfter: 3 }),
        micros: await producer.send(queue, { k: 'micros' }, { startAfter: withMicros }),
        pgText: await producer.send(queue, { k: 'pgText' }, { startAfter: pgText }),
      };

      const stored: Record<string, { startAfter: number; text: string }> = {};
      for (const [key, id] of Object.entries(ids)) {
        const job = await jobById(queue, id as string);
        const { rows } = await sql<{ t: string }>`
        select start_after::text as t from pgboss.job
        where name = ${queue} and id = ${id}`.execute(db);
        stored[key] = { startAfter: job.startAfter.getTime(), text: rows[0]?.t ?? '' };
      }

      // An ISO string and a Date land on the requested instant to the millisecond; seconds count
      // from the database clock when the job is sent; microseconds survive in the stored column,
      // and the text Postgres prints for a timestamptz is stored exactly.
      expect(stored.iso?.startAfter).toBe(target);
      expect(stored.date?.startAfter).toBe(target);
      expect(stored.seconds?.startAfter).toBeGreaterThanOrEqual(now + 3000);
      expect(stored.seconds?.startAfter).toBeLessThan(now + 3000 + 2000);
      expect(stored.micros?.text).toMatch(/\.123456\+00$/);
      expect(stored.pgText?.text).toBe(pgText);

      // A worker does not receive any of the four near ones before its instant.
      const worker = newBoss(PRODUCER);
      await worker.start();
      const received: Array<{ k: string; startedOn: number; startAfter: number }> = [];
      await worker.work<{ k: string }>(queue, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
        for (const job of jobs) {
          const meta = await jobById(queue, job.id);
          received.push({
            k: job.data.k,
            startedOn: meta.startedOn.getTime(),
            startAfter: meta.startAfter.getTime(),
          });
        }
      });
      await waitFor('the four near jobs', () => received.length === 4, 20_000);
      expect(received.map((r) => r.k).sort()).toEqual(['date', 'iso', 'micros', 'seconds']);
      for (const r of received) expect(r.startedOn).toBeGreaterThanOrEqual(r.startAfter);
    },
  );

  describe.concurrent('timed behaviour', () => {
    probe(
      'PB-6: retryLimit counts retries; backoff is jittered doubling; retryDelayMax caps it',
      async () => {
        const worker = newBoss(PRODUCER);
        await worker.start();
        const doubling = 'pb6-backoff';
        const capped = 'pb6-capped';
        const options = { retryLimit: 3, retryDelay: 1, retryBackoff: true };
        await admin.createQueue(doubling, options);
        await admin.createQueue(capped, { ...options, retryDelayMax: 1 });

        const calls: Record<string, number[]> = { [doubling]: [], [capped]: [] };
        for (const queue of [doubling, capped]) {
          await worker.work(queue, { pollingIntervalSeconds: 0.5 }, async () => {
            calls[queue]?.push(Date.now());
            throw new Error('boom');
          });
        }
        const ids: Record<string, string> = {};
        for (const queue of [doubling, capped]) {
          ids[queue] = (await worker.send(queue, { q: queue })) as string;
        }
        await waitFor(
          'both exhausted',
          async () => {
            const states = await Promise.all(
              [doubling, capped].map(async (q) => (await jobById(q, ids[q] as string)).state),
            );
            return states.every((state) => state === 'failed');
          },
          40_000,
        );

        const gaps = (queue: string) => {
          const times = calls[queue] as number[];
          return times.slice(1).map((t, i) => (t - (times[i] as number)) / 1000);
        };

        // retryLimit 3 means three retries after the first attempt: four handler calls in all.
        expect(calls[doubling]).toHaveLength(4);
        expect(calls[capped]).toHaveLength(4);
        const final = await jobById(doubling, ids[doubling] as string);
        expect(final.retryCount).toBe(3);
        expect(final.retryLimit).toBe(3);
        expect(JSON.stringify(final.output)).toContain('boom');

        // The n-th retry (n from 0) waits retryDelay * 2^n * (1 + random), so each gap sits between
        // a doubling and the next one. The 0.5 s polling interval adds to the observed gap.
        const [g1, g2, g3] = gaps(doubling) as [number, number, number];
        expect(g1).toBeGreaterThanOrEqual(1);
        expect(g1).toBeLessThan(2 + 1);
        expect(g2).toBeGreaterThanOrEqual(2);
        expect(g2).toBeLessThan(4 + 1);
        expect(g3).toBeGreaterThanOrEqual(4);
        expect(g3).toBeLessThan(8 + 1);

        // retryDelayMax 1 s holds every gap to about one second (plus one polling interval).
        for (const gap of gaps(capped)) {
          expect(gap).toBeGreaterThanOrEqual(1);
          expect(gap).toBeLessThan(1 + 1);
        }
      },
    );

    probe(
      'PB-7: a dead-letter queue is named at creation and must exist first; creating again is a no-op',
      async () => {
        const dlq = 'pb7-dlq';
        const main = 'pb7-main';
        const full = {
          retryLimit: 5,
          retryDelay: 7,
          retryBackoff: true,
          retryDelayMax: 90,
          expireInSeconds: 45,
          heartbeatSeconds: 12,
        };

        await expect(admin.createQueue(main, { deadLetter: 'pb7-not-created' })).rejects.toThrow(
          /does not exist/,
        );
        await admin.createQueue(dlq);
        await admin.createQueue(main, { ...full, deadLetter: dlq });
        expect(await admin.getQueue(main)).toMatchObject({ name: main, deadLetter: dlq, ...full });

        // The same call again, and a call with other options, both leave the queue as it was.
        await admin.createQueue(main, { ...full, deadLetter: dlq });
        await admin.createQueue(main, { retryLimit: 1 });
        expect(await admin.getQueue(main)).toMatchObject({ deadLetter: dlq, ...full });

        // updateQueue is how changed options reach an existing queue.
        await admin.updateQueue(main, { retryLimit: 6, retryDelay: 8, expireInSeconds: 50 });
        expect(await admin.getQueue(main)).toMatchObject({
          retryLimit: 6,
          retryDelay: 8,
          expireInSeconds: 50,
          retryDelayMax: 90,
          heartbeatSeconds: 12,
        });
        // updateQueue's type accepts retryDelayMax and heartbeatSeconds (null clears them), and
        // the library requires retryBackoff: true for retryDelayMax. `policy` is not in the type.
        await expect(admin.updateQueue(main, { retryDelayMax: 20 })).rejects.toThrow(
          /retryDelayMax can only be set if retryBackoff is true/,
        );
        await admin.updateQueue(main, { retryBackoff: true, retryDelayMax: 20 });
        await admin.updateQueue(main, { heartbeatSeconds: 30 });
        expect(await admin.getQueue(main)).toMatchObject({
          retryDelayMax: 20,
          heartbeatSeconds: 30,
        });
        const loose = admin as unknown as {
          updateQueue(name: string, options: object): Promise<void>;
        };
        await expect(loose.updateQueue(main, { policy: 'short' })).rejects.toThrow(
          /policy cannot be changed after creation/,
        );

        // Names and bounds of the per-queue expiry and heartbeat options.
        await expect(admin.createQueue('pb7-hb-low', { heartbeatSeconds: 9 })).rejects.toThrow(
          /heartbeatSeconds/,
        );
        await expect(admin.createQueue('pb7-exp-zero', { expireInSeconds: 0 })).rejects.toThrow();
        await admin.createQueue('pb7-hb-min', { heartbeatSeconds: 10, expireInSeconds: 1 });
        expect(await admin.getQueue('pb7-hb-min')).toMatchObject({
          heartbeatSeconds: 10,
          expireInSeconds: 1,
        });
      },
    );

    probe(
      "PB-8: an exhausted job reaches its dead-letter queue with the original data and that queue's retry settings",
      async () => {
        const dlq = 'pb8-dlq';
        const main = 'pb8-main';
        await admin.createQueue(dlq, {
          retryLimit: 5,
          retryDelay: 10,
          retryBackoff: true,
          retryDelayMax: 300,
        });
        await admin.createQueue(main, {
          deadLetter: dlq,
          retryLimit: 1,
          retryDelay: 1,
          retryBackoff: false,
        });

        const worker = newBoss(PRODUCER);
        await worker.start();
        let attempts = 0;
        await worker.work(main, { pollingIntervalSeconds: 0.5 }, async () => {
          attempts += 1;
          throw new Error('always fails');
        });
        const payload = {
          refundId: 'r-1',
          nested: { amount: 1234, tags: ['a', 'b'] },
          unicode: 'café',
        };
        const originalId = (await worker.send(main, payload)) as string;

        type Meta = JobWithMetadata<typeof payload> & { sourceRetryCount: number };
        const received: Meta[] = [];
        await worker.work<typeof payload>(
          dlq,
          { pollingIntervalSeconds: 0.5, includeMetadata: true },
          async (jobs) => {
            for (const job of jobs) received.push(job as unknown as Meta);
          },
        );
        await waitFor('the dead-letter copy', () => received.length > 0, 20_000);

        const meta = received[0] as Meta;
        // retryLimit 1: the first attempt and one retry, then the copy.
        expect(attempts).toBe(2);
        expect(meta.data).toEqual(payload);
        expect(meta.sourceName).toBe(main);
        expect(meta.sourceId).toBe(originalId);
        expect(meta.sourceRetryCount).toBe(1);
        expect(JSON.stringify(meta.sourceOutput)).toContain('always fails');
        // The copy is a fresh job on the dead-letter queue and takes that queue's own retry limit,
        // delay and backoff (not the failed job's). The dead-letter queue's retryDelayMax is not copied.
        expect(meta.retryLimit).toBe(5);
        expect(meta.retryDelay).toBe(10);
        expect(meta.retryBackoff).toBe(true);
        expect(meta.retryDelayMax).toBeNull();
        // The shape a dead-letter handler works with.
        expect(Object.keys(meta)).toEqual(
          expect.arrayContaining([
            'id',
            'name',
            'data',
            'retryCount',
            'signal',
            'sourceId',
            'sourceName',
          ]),
        );
      },
    );

    probe(
      'PB-9: returning normally ends a job for good; throwing retries until the limit',
      async () => {
        const queue = 'pb9-end';
        await admin.createQueue(queue, { retryLimit: 2, retryDelay: 1, retryBackoff: false });
        const worker = newBoss(PRODUCER);
        await worker.start();
        const calls: Record<string, number> = { returns: 0, throws: 0 };
        await worker.work<{ kind: 'returns' | 'throws' }>(
          queue,
          { pollingIntervalSeconds: 0.5 },
          async (jobs) => {
            for (const job of jobs) {
              calls[job.data.kind] = (calls[job.data.kind] ?? 0) + 1;
              if (job.data.kind === 'throws') throw new Error('transient');
            }
          },
        );
        const returnsId = (await worker.send(queue, { kind: 'returns' })) as string;
        const throwsId = (await worker.send(queue, { kind: 'throws' })) as string;

        await waitFor(
          'both settled',
          async () => {
            const [a, b] = await Promise.all([jobById(queue, returnsId), jobById(queue, throwsId)]);
            return a.state === 'completed' && b.state === 'failed';
          },
          30_000,
        );
        // Give a wrongly retried job time to show itself.
        await sleep(2500);
        expect(calls).toEqual({ returns: 1, throws: 3 });
        expect((await jobById(queue, returnsId)).state).toBe('completed');
        expect((await jobById(queue, throwsId)).state).toBe('failed');
      },
    );

    probe(
      'PB-10: a killed worker is recovered by supervision once its heartbeat or expiry has run out',
      async () => {
        const heartbeatQueue = 'pb10-heartbeat';
        const expiryQueue = 'pb10-expiry';
        await admin.createQueue(heartbeatQueue, {
          expireInSeconds: 120,
          heartbeatSeconds: 10,
          retryLimit: 2,
          retryDelay: 0,
        });
        await admin.createQueue(expiryQueue, { expireInSeconds: 5, retryLimit: 2, retryDelay: 0 });
        expect(() => new PgBoss({ connectionString: url, superviseIntervalSeconds: 0.5 })).toThrow(
          /at least every second/,
        );

        // The supervising instance of design section 10, ticking every second so the test is short.
        const supervisor = newBoss({ ...WORKER });
        await supervisor.start();

        const code = [
          "import { PgBoss } from 'pg-boss';",
          'const boss = new PgBoss({ connectionString: process.env.DATABASE_URL, migrate: false, supervise: false, schedule: false, registerInstance: false, max: 2 });',
          "boss.on('error', (error) => console.error('ERR ' + error.message));",
          'await boss.start();',
          'await boss.work(process.env.QUEUE, { pollingIntervalSeconds: 0.5 }, async (jobs) => {',
          "  console.log('CLAIMED ' + jobs[0].id);",
          '  await new Promise(() => {});',
          '});',
          "console.log('READY');",
        ].join('\n');

        const killAfterClaim = async (queue: string) => {
          const id = (await supervisor.send(queue, { n: 1 })) as string;
          const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
            cwd: API_DIR,
            env: { PATH: process.env.PATH ?? '', DATABASE_URL: url, QUEUE: queue },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let output = '';
          child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
          try {
            await waitFor(`${queue} claimed`, () => output.includes('CLAIMED '), 20_000, 50);
            const killedAt = Date.now();
            child.kill('SIGKILL');
            const recovered = await waitFor(
              `${queue} recovered`,
              async () => {
                const job = await jobById(queue, id);
                return job.state === 'active' ? undefined : job;
              },
              40_000,
              100,
            );
            return { state: recovered.state, secondsAfterKill: (Date.now() - killedAt) / 1000 };
          } finally {
            child.kill('SIGKILL');
          }
        };

        const [heartbeat, expiry] = await Promise.all([
          killAfterClaim(heartbeatQueue),
          killAfterClaim(expiryQueue),
        ]);

        // Both come back claimable (state retry), and not before the heartbeat or expiry window has
        // run out: about 10 s for the heartbeat queue and 5 s for the expiry queue, plus up to one
        // supervise tick.
        expect(heartbeat.state).toBe('retry');
        expect(expiry.state).toBe('retry');
        expect(heartbeat.secondsAfterKill).toBeGreaterThanOrEqual(8);
        expect(heartbeat.secondsAfterKill).toBeLessThanOrEqual(10 + 1 + 4);
        expect(expiry.secondsAfterKill).toBeGreaterThanOrEqual(3);
        expect(expiry.secondsAfterKill).toBeLessThanOrEqual(5 + 1 + 4);

        // A second worker takes the recovered job as a retry.
        const claimedAgain: number[] = [];
        await supervisor.work(heartbeatQueue, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
          for (const job of jobs) claimedAgain.push(job.retryCount);
        });
        await waitFor('the retry', () => claimedAgain.length > 0, 15_000);
        expect(claimedAgain).toEqual([1]);
      },
    );

    probe(
      'PB-11: schedule() is idempotent, rejects an invalid cron, and fires on its cadence',
      async () => {
        const queue = 'pb11-cron';
        await admin.createQueue(queue);
        const scheduler = newBoss({ ...PRODUCER, schedule: true, cronMonitorIntervalSeconds: 1 });
        await scheduler.start();

        // A seconds-field cron is only so the test is short; production uses '* * * * *'.
        const every2s = '*/2 * * * * *';
        await scheduler.schedule(queue, every2s, { tick: 1 }, { precision: 'second' });
        const first = await scheduler.getSchedules(queue);
        await scheduler.schedule(queue, every2s, { tick: 1 }, { precision: 'second' });
        // Another instance, as after a restart, schedules the same thing again.
        const restarted = newBoss({ ...PRODUCER, schedule: true, cronMonitorIntervalSeconds: 1 });
        await restarted.start();
        await restarted.schedule(queue, every2s, { tick: 1 }, { precision: 'second' });
        const after = await restarted.getSchedules(queue);
        expect(first).toHaveLength(1);
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({
          name: queue,
          cron: every2s,
          timezone: 'UTC',
          kind: 'cron',
        });

        const outcome = (promise: Promise<void>) =>
          promise.then(
            () => 'accepted',
            (e: unknown) => String(e),
          );
        expect(
          await outcome(scheduler.schedule(queue, 'not a cron', null, { key: 'bad1' })),
        ).toMatch(/Invalid characters/);
        expect(
          await outcome(scheduler.schedule(queue, '61 * * * *', null, { key: 'bad2' })),
        ).toMatch(/expected range 0-59/);
        expect(await outcome(scheduler.schedule(queue, '', null, { key: 'bad3' }))).toMatch(
          /cron expression must be a non-empty string/,
        );
        expect(await outcome(scheduler.schedule('pb11-no-such-queue', '* * * * *'))).toMatch(
          /not found/,
        );
        // The parser is lenient about a short expression (four fields are accepted and stored), so
        // a bad SWEEP_CRON is caught here only for the other kinds of error.
        expect(await outcome(scheduler.schedule(queue, '* * * *', null, { key: 'short' }))).toBe(
          'accepted',
        );
        await scheduler.unschedule(queue, 'short');

        // Jobs appear on the cadence.
        await waitFor(
          'two scheduled jobs',
          async () => (await admin.findJobs(queue)).length >= 2,
          40_000,
          250,
        );

        await scheduler.unschedule(queue);
        expect(await scheduler.getSchedules(queue)).toEqual([]);
        expect(scheduler.previewSchedule('* * * * *').length).toBeGreaterThan(0);
      },
    );

    probe(
      'PB-12: handlers receive an array; batchSize, localConcurrency and polling have these names and bounds; stop() takes milliseconds',
      async () => {
        const queue = 'pb12-worker';
        await admin.createQueue(queue);
        const producer = newBoss(PRODUCER);
        await producer.start();

        // Option bounds are checked when work() registers the handler.
        const noop = async () => {};
        await expect(producer.work(queue, { pollingIntervalSeconds: 0.4 }, noop)).rejects.toThrow(
          /500ms/,
        );
        await expect(producer.work(queue, { batchSize: 0 }, noop)).rejects.toThrow(/batchSize/);
        await expect(producer.work(queue, { localConcurrency: 0 }, noop)).rejects.toThrow(
          /localConcurrency/,
        );

        // batchSize: three queued jobs arrive in one call as an array of three.
        const batches: number[] = [];
        for (let n = 0; n < 3; n++) await producer.send(queue, { n });
        const workerId = await producer.work(
          queue,
          { pollingIntervalSeconds: 0.5, batchSize: 3 },
          async (jobs) => {
            batches.push(jobs.length);
            expect(Array.isArray(jobs)).toBe(true);
          },
        );
        expect(workerId).toEqual(expect.any(String));
        await waitFor('the batch', () => batches.length > 0, 15_000);
        await producer.offWork(queue);
        expect(batches).toEqual([3]);

        // localConcurrency: two workers run two one-second jobs side by side; the default runs one.
        const overlap = async (queueName: string, localConcurrency: number | undefined) => {
          await admin.createQueue(queueName);
          let running = 0;
          let peak = 0;
          let done = 0;
          await producer.work(
            queueName,
            { pollingIntervalSeconds: 0.5, ...(localConcurrency ? { localConcurrency } : {}) },
            async () => {
              running += 1;
              peak = Math.max(peak, running);
              await sleep(1000);
              running -= 1;
              done += 1;
            },
          );
          await producer.send(queueName, { n: 1 });
          await producer.send(queueName, { n: 2 });
          await waitFor(`${queueName} done`, () => done === 2, 20_000);
          await producer.offWork(queueName);
          return peak;
        };
        expect(await overlap('pb12-concurrent', 2)).toBe(2);
        expect(await overlap('pb12-serial', undefined)).toBe(1);

        // stop(): timeout is in milliseconds. A graceful stop waits for the handler in flight.
        const graceful = newBoss(PRODUCER);
        await graceful.start();
        const slowQueue = 'pb12-stop-graceful';
        await admin.createQueue(slowQueue);
        let finished = false;
        await graceful.work(slowQueue, { pollingIntervalSeconds: 0.5 }, async () => {
          await sleep(2000);
          finished = true;
        });
        const gracefulId = (await graceful.send(slowQueue, { n: 1 })) as string;
        await waitFor(
          'handler running',
          async () => (await jobById(slowQueue, gracefulId)).state === 'active',
          10_000,
          50,
        );
        const gracefulStart = Date.now();
        await graceful.stop({ graceful: true, timeout: 10_000 });
        const gracefulMs = Date.now() - gracefulStart;
        expect(finished).toBe(true);
        expect((await jobById(slowQueue, gracefulId)).state).toBe('completed');
        expect(gracefulMs).toBeGreaterThanOrEqual(1000);
        expect(gracefulMs).toBeLessThan(6000);

        // A timeout shorter than the handler ends the wait: the handler's signal is aborted and the
        // job goes back for a retry without waiting for the handler.
        const impatient = newBoss(PRODUCER);
        await impatient.start();
        const hungQueue = 'pb12-stop-timeout';
        await admin.createQueue(hungQueue, { retryLimit: 1, retryDelay: 0 });
        let signalRef: AbortSignal | undefined;
        await impatient.work(hungQueue, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
          signalRef = (jobs[0] as Job).signal;
          await sleep(6000);
        });
        const hungId = (await impatient.send(hungQueue, { n: 1 })) as string;
        await waitFor(
          'hung handler running',
          async () => (await jobById(hungQueue, hungId)).state === 'active',
          10_000,
          50,
        );
        const impatientStart = Date.now();
        await impatient.stop({ graceful: true, timeout: 1000 });
        const impatientMs = Date.now() - impatientStart;
        const afterStop = await jobById(hungQueue, hungId);
        expect(impatientMs).toBeGreaterThanOrEqual(900);
        expect(impatientMs).toBeLessThan(5000);
        expect(signalRef?.aborted).toBe(true);
        expect(afterStop.state).toBe('retry');
        expect(afterStop.retryCount).toBe(0);
      },
    );
  });

  probe(
    'PB-13: an outage emits error events, the instance does not throw, and work resumes when connections return',
    async () => {
      const queue = 'pb13-outage';
      await admin.createQueue(queue);
      const worker = newBoss({ ...WORKER });
      await worker.start();
      const processed: number[] = [];
      await worker.work<{ n: number }>(queue, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
        for (const job of jobs) processed.push(job.data.n);
      });
      await worker.send(queue, { n: 1 });
      await waitFor('the first job', () => processed.includes(1), 15_000);

      // Block new connections and drop the existing ones, from a connection to another database.
      const dbName = decodeURIComponent(new URL(url).pathname.slice(1));
      const controlUrl = new URL(url);
      controlUrl.pathname = '/postgres';
      const control = new pg.Client({ connectionString: controlUrl.toString() });
      await control.connect();
      const errors = errorEvents.get(worker) as Error[];
      const errorsBefore = errors.length;
      let errorsDuringOutage = 0;
      try {
        await control.query(
          `alter database ${control.escapeIdentifier(dbName)} allow_connections false`,
        );
        await control.query(
          'select pg_terminate_backend(pid) from pg_stat_activity where datname = $1',
          [dbName],
        );
        await sleep(5000);
        errorsDuringOutage = errors.length - errorsBefore;
      } finally {
        await control.query(
          `alter database ${control.escapeIdentifier(dbName)} allow_connections true`,
        );
        await control.end();
      }
      expect(errorsDuringOutage).toBeGreaterThan(0);

      // The same instance picks work up again with no restart.
      const producer = newBoss(PRODUCER);
      await producer.start();
      await producer.send(queue, { n: 2 });
      const sentAt = Date.now();
      await waitFor('work after the outage', () => processed.includes(2), 40_000, 200);
      expect((Date.now() - sentAt) / 1000).toBeLessThan(10);
    },
    90_000,
  );
});
