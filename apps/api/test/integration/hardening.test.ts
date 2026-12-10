import { randomUUID } from 'node:crypto';
import { QUEUES } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import pino from 'pino';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/types.ts';
import { serializeError } from '../../src/http/logging.ts';
import {
  createProducerBoss,
  createWorkerBoss,
  ensureQueues,
  installBossSchema,
} from '../../src/jobs/boss.ts';
import { registerHandlers } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { makeCustomer } from '../support/factories.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';

// The hardening batch of the security review (T-069). Each group below proves one finding against
// the real thing: a real worker over a real queue and a real database error for the stored job
// output, a real listening server for the request timeout, the headers of real answers.

// ---- finding 6.6: a database error's `detail` in the stored output of a failed job ---------------------

describe('a failed job stores no row data (finding 6.6)', () => {
  const PROBE = 'stored-output-probe@example.com';
  let priv: PrivateDatabase;
  let config: Config;
  let db: Kysely<Database>;
  let producer: PgBoss;
  let worker: PgBoss;
  const logLines: string[] = [];

  beforeAll(async () => {
    priv = await createPrivateDatabase('hardening');
    config = loadConfig({
      DATABASE_URL: priv.url,
      PAYMENT_WEBHOOK_SECRET: 'hardening-test-webhook-secret-0123456789',
      LOG_LEVEL: 'silent',
      SUPERVISE_SECONDS: '1',
      JOB_RETRY_BASE_SECONDS: '1',
      JOB_RETRY_MAX_DELAY_SECONDS: '1',
      JOB_RETRY_LIMIT: '1',
    });
    db = createDb(priv.url, { max: 4 });
    await migrateToLatest(db);
    await installBossSchema(priv.url);
    producer = await createProducerBoss(config);
    await ensureQueues(producer, config);
    worker = await createWorkerBoss(config);
  }, 120_000);

  afterAll(async () => {
    await worker?.stop({ graceful: false, timeout: 1000 });
    await producer?.stop({ graceful: false, timeout: 1000 });
    await db?.destroy();
    await priv?.drop();
  }, 120_000);

  it('keeps the failing row of a CHECK violation out of pgboss.job.output and out of the log', async () => {
    const customer = await makeCustomer(db, { email: PROBE });
    // The same logger options as the worker process: the err serializer of the API.
    const log = pino(
      { level: 'info', serializers: { err: serializeError } },
      {
        write(line: string) {
          logLines.push(line);
        },
      },
    );
    await registerHandlers(
      worker,
      [
        {
          queue: QUEUES.expire,
          // A real database error: the CHECK on the counter fails, and Postgres puts the whole row,
          // the address included, in the error's `detail`.
          handle: async (_jobs, ctx) => {
            await sql`update customers set completed_orders_count = -1 where id = ${customer.id}`.execute(
              ctx.db,
            );
          },
          work: { pollingIntervalSeconds: 0.5 },
        },
      ],
      { db, config, log, email: new FakeEmailSender(), refund: new ScriptedRefundProvider() },
    );

    // The control: the database's own error does carry the row, so the test can fail.
    const raw =
      await sql`update customers set completed_orders_count = -1 where id = ${customer.id}`
        .execute(db)
        .then(
          () => undefined,
          (err: unknown) => err as { detail?: string; constraint?: string },
        );
    expect(raw?.detail).toContain(PROBE);

    const jobId = await producer.send(QUEUES.expire, { orderId: randomUUID() });
    expect(jobId).not.toBeNull();

    // `output` is written when the job fails, whether it then retries or is failed for good.
    let output = '';
    const deadline = Date.now() + 30_000;
    for (;;) {
      const { rows } = await sql<{ state: string; output: string | null }>`
        select state::text as state, output::text as output
        from pgboss.job where id = ${jobId}`.execute(db);
      const row = rows[0];
      if (row?.output != null && row.state !== 'active' && row.state !== 'created') {
        output = row.output;
        break;
      }
      if (Date.now() > deadline) throw new Error(`job did not fail: ${JSON.stringify(row)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // It still says what failed and where: the name, the code and the constraint.
    expect(output).toContain('customers_completed_orders_count_chk');
    expect(output).toContain('23514');
    expect(output).not.toContain(PROBE);
    expect(output).not.toContain('Failing row');
    expect(output).not.toContain('"detail"');

    // And the worker's own log of the same failure.
    const logged = logLines.join('');
    expect(logged).toContain('job handler failed');
    expect(logged).toContain('customers_completed_orders_count_chk');
    expect(logged).not.toContain(PROBE);
  }, 60_000);
});
