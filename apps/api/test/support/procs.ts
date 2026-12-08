import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import net from 'node:net';

export type SpawnedProcess = {
  // Sends the signal once (a repeated call only waits) and resolves with the exit code.
  // A process still alive after 30 seconds is killed. Death by signal is reported as 128 + n.
  stop(signal?: NodeJS.Signals): Promise<number>;
  // Resolves with the first output line that matches; rejects on timeout or when the process
  // exits first, with the output so far in the message.
  waitForLog(pattern: RegExp, timeoutMs: number): Promise<string>;
  waitForExit(timeoutMs: number): Promise<number>;
  // Everything the process wrote to stdout and stderr so far.
  output(): string;
};

// Runs a Node entrypoint (type stripping, as in production) in a child process. The child gets
// only the variables passed here plus PATH, so nothing leaks in from the developer's shell.
export async function spawnProcess(
  entry: string,
  env: Record<string, string>,
): Promise<SpawnedProcess> {
  const child = spawn(process.execPath, [entry], {
    env: { PATH: process.env.PATH ?? '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  const watchers = new Set<() => void>();
  const onData = (chunk: Buffer) => {
    output += chunk.toString('utf8');
    for (const watcher of [...watchers]) watcher();
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  const exited = new Promise<number>((resolve) => {
    child.once('exit', (code, signal) => {
      if (code !== null) resolve(code);
      else resolve(128 + (signal ? (osConstants.signals[signal] ?? 0) : 0));
    });
  });
  let hasExited = false;
  void exited.then(() => {
    hasExited = true;
    for (const watcher of [...watchers]) watcher();
  });

  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });

  let signalSent = false;

  return {
    async stop(signal: NodeJS.Signals = 'SIGTERM') {
      if (!hasExited && !signalSent) {
        signalSent = true;
        child.kill(signal);
      }
      const force = setTimeout(() => child.kill('SIGKILL'), 30_000);
      try {
        return await exited;
      } finally {
        clearTimeout(force);
      }
    },

    waitForLog(pattern: RegExp, timeoutMs: number) {
      return new Promise<string>((resolve, reject) => {
        const find = () => output.split('\n').find((line) => pattern.test(line));
        const timer = setTimeout(() => {
          settle();
          reject(new Error(`no log line matching ${pattern} within ${timeoutMs} ms:\n${output}`));
        }, timeoutMs);
        const check = () => {
          const line = find();
          if (line !== undefined) {
            settle();
            resolve(line);
          } else if (hasExited) {
            settle();
            reject(new Error(`process exited before a log line matched ${pattern}:\n${output}`));
          }
        };
        const settle = () => {
          clearTimeout(timer);
          watchers.delete(check);
        };
        watchers.add(check);
        check();
      });
    },

    waitForExit(timeoutMs: number) {
      return new Promise<number>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`process still running after ${timeoutMs} ms:\n${output}`)),
          timeoutMs,
        );
        void exited.then((code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    },

    output: () => output,
  };
}

// A TCP port nothing is listening on right now: bind port 0, read the number, release it.
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port was assigned');
  return address.port;
}
