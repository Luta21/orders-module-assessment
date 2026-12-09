import { PgBoss } from 'pg-boss';
import { describe, expect, it } from 'vitest';
import { bossCheck, composeReadiness } from './readiness.ts';

describe('composeReadiness', () => {
  it('resolves when every check resolves, and when there are no checks', async () => {
    await expect(
      composeReadiness([() => Promise.resolve(), () => Promise.resolve()])(),
    ).resolves.toBe(undefined);
    await expect(composeReadiness([])()).resolves.toBe(undefined);
  });

  it('rejects when any one check rejects, with that check own error', async () => {
    const failure = Object.assign(new Error('pool down'), { code: 'ECONNREFUSED' });
    await expect(
      composeReadiness([() => Promise.resolve(), () => Promise.reject(failure)])(),
    ).rejects.toBe(failure);
  });

  it('runs every check even if the first fails, so one log shows every failing part', async () => {
    const ran: string[] = [];
    const check = composeReadiness([
      () => {
        ran.push('first');
        return Promise.reject(new Error('first'));
      },
      () => {
        ran.push('second');
        return Promise.reject(new Error('second'));
      },
      () => {
        ran.push('third');
        return Promise.resolve();
      },
    ]);

    // The first failure in check order is the one reported, however the checks finish.
    await expect(check()).rejects.toThrow('first');
    expect(ran).toEqual(['first', 'second', 'third']);
  });

  it('reports the first failure in check order, not the first to finish', async () => {
    const slow = new Error('slow database');
    const check = composeReadiness([
      () => new Promise<void>((_, reject) => setTimeout(() => reject(slow), 30)),
      () => Promise.reject(new Error('fast pg-boss')),
    ]);
    await expect(check()).rejects.toBe(slow);
  });

  it('turns a check that throws before it returns a promise into a rejection', async () => {
    const check = composeReadiness([
      () => {
        throw new Error('sync failure');
      },
    ]);
    await expect(check()).rejects.toThrow('sync failure');
  });

  it('waits for the slowest check, so a hung one is for the probe timeout to cut off', async () => {
    let finished = false;
    const check = composeReadiness([
      () => Promise.resolve(),
      () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            finished = true;
            resolve();
          }, 30),
        ),
    ]);
    await check();
    expect(finished).toBe(true);
  });
});

describe('bossCheck', () => {
  // A real instance that was never started or opened: no database is needed to see that the check
  // refuses it. The reachable and unreachable cases run against Postgres in boot.test.ts (PB-14).
  const idle = () => new PgBoss({ connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none' });

  it('rejects with BOSS_NOT_STARTED until the instance has started, without touching it', async () => {
    const boss = idle();
    await expect(bossCheck(boss, () => false)()).rejects.toMatchObject({
      code: 'BOSS_NOT_STARTED',
    });
  });

  it('rejects when the instance claims to be started but its pool is not open', async () => {
    const boss = idle();
    await expect(bossCheck(boss, () => true)()).rejects.toThrow(/not opened/i);
  });
});
