import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { COMPOSE_PROJECT, LOG_DIR, PIDFILE, PORTS, REPO_ROOT, URLS, serviceEnv } from './env.ts';

// The end-to-end stack: Postgres and Mailpit in Docker (a Compose project of their own), then the
// real API, the real worker and the real web app as host processes, all started and stopped here.
//
// Why a launcher of our own and not Playwright's `webServer` option: `webServer` starts before the
// global setup, so the API would be up before the database, and the worker (which exits when the
// pg-boss schema is missing) could not be started at all until `db:migrate` had run. The order here
// is fixed: containers, migrate, seed, API and worker, web, Mailpit emptied.
//
// Why `node src/server.ts` and not `npm run start:api`: the script loads a repo-root `.env` if there
// is one, and npm puts two more processes between us and the server, so the pid we hold would not be
// the server's. Starting node directly with a complete, explicit environment gives a run that does
// not depend on the developer's machine, and a pid that is the real process.

const execFileAsync = promisify(execFile);

const COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.yml');
const API_DIR = path.join(REPO_ROOT, 'apps', 'api');
const WEB_DIR = path.join(REPO_ROOT, 'apps', 'web');
const VITE_BIN = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

// A process we started: its name, the child and the file its output goes to.
type Managed = { name: string; child: ChildProcess; logPath: string };

// What each port is for, so the refusal to start can name it.
const PORT_USE: Array<[number, string]> = [
  [PORTS.postgres, 'Postgres of the e2e stack'],
  [PORTS.smtp, 'Mailpit SMTP of the e2e stack'],
  [PORTS.mailpit, 'Mailpit web UI and API of the e2e stack'],
  [PORTS.api, 'the API'],
  [PORTS.web, 'the Vite dev server'],
];

/** Start the whole stack and return the function that stops it. Everything it starts, it stops. */
export async function startStack(): Promise<() => Promise<void>> {
  mkdirSync(LOG_DIR, { recursive: true });
  await reapStaleProcesses();

  const started: Managed[] = [];
  let composeUp = false;

  async function stop(): Promise<void> {
    // Reverse order of start. Each step is isolated: one failing must not leave the next running.
    for (const managed of [...started].reverse()) {
      await stopProcess(managed).catch((error: unknown) => {
        log(`could not stop ${managed.name}: ${describe(error)}`);
      });
    }
    started.length = 0;
    rmSync(PIDFILE, { force: true });
    if (composeUp) {
      await compose(['down', '-v', '--remove-orphans']).catch((error: unknown) => {
        log(`compose down failed: ${describe(error)}`);
      });
      composeUp = false;
    }
  }

  try {
    // A leftover project of the same name (a run that was killed) is ours to remove; nothing else is.
    await compose(['down', '-v', '--remove-orphans']);
    await assertPortsFree();

    composeUp = true;
    await compose(['up', '-d', '--wait', 'postgres', 'mailpit']);
    await waitFor('Mailpit', () => httpOk(`${URLS.mailpit}/api/v1/messages`), 30_000);

    const env = { PATH: process.env['PATH'] ?? '', ...serviceEnv() };
    await runToEnd('migrate', ['src/migrate.ts'], API_DIR, env);
    await runToEnd('seed', ['src/scripts/seed.ts'], API_DIR, env);

    const api = startProcess('api', [path.join('src', 'server.ts')], API_DIR, env, started);
    const worker = startProcess('worker', [path.join('src', 'worker.ts')], API_DIR, env, started);
    await waitFor('API ready', () => httpOk(`${URLS.api}/api/health/ready`), 60_000, [api, worker]);
    await waitFor('worker started', () => logContains(worker, 'worker started'), 60_000, [
      api,
      worker,
    ]);

    // `--host 127.0.0.1 --strictPort`: the web app is at the address the tests use or the run fails.
    const web = startProcess(
      'web',
      [VITE_BIN, '--host', '127.0.0.1', '--port', String(PORTS.web), '--strictPort'],
      WEB_DIR,
      { PATH: process.env['PATH'] ?? '' },
      started,
    );
    await waitFor('web app', () => httpOk(`${URLS.web}/`), 60_000, [api, worker, web]);
    // The proxy: the browser only ever talks to the web server, which forwards /api.
    await waitFor(
      'API through the web proxy',
      () => httpOk(`${URLS.web}/api/health/live`),
      30_000,
      [api, worker, web],
    );

    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Docker Compose

async function compose(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'docker',
    ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, ...args],
    { cwd: REPO_ROOT, maxBuffer: 10 * 1024 * 1024 },
  );
  return stdout;
}

// Refuse to start when a port is taken, and say which one and what it is for. Nothing is killed.
async function assertPortsFree(): Promise<void> {
  const busy: string[] = [];
  for (const [port, use] of PORT_USE) {
    if (await isListening(port)) busy.push(`  port ${port} (${use})`);
  }
  if (busy.length === 0) return;
  throw new Error(
    [
      'The end-to-end run needs these ports on 127.0.0.1 and they are already in use:',
      ...busy,
      'Stop whatever listens on them and run again, for example the development stack of this',
      'project (`docker compose down`, and the processes of `npm run dev`). To see what holds a port:',
      '`lsof -iTCP:<port> -sTCP:LISTEN`. This run has not stopped anything that it did not start.',
    ].join('\n'),
  );
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Processes

function startProcess(
  name: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  started: Managed[],
): Managed {
  const logPath = path.join(LOG_DIR, `${name}.log`);
  const fd = openSync(logPath, 'w');
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  const managed: Managed = { name, child, logPath };
  started.push(managed);
  // Written at once, so a runner that is killed a moment later still leaves the pids to reap.
  writeFileSync(
    PIDFILE,
    JSON.stringify(started.map((m) => ({ name: m.name, pid: m.child.pid, marker: markerOf(m) }))),
  );
  return managed;
}

// A command that runs to the end (migrate, seed). Its output goes to a log file too.
async function runToEnd(
  name: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<void> {
  const logPath = path.join(LOG_DIR, `${name}.log`);
  const fd = openSync(logPath, 'w');
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  const code = await new Promise<number | null>((resolve) => {
    child.once('exit', (exitCode) => resolve(exitCode));
  });
  if (code !== 0) throw new Error(`${name} exited with ${String(code)}\n${tail(logPath)}`);
}

// SIGTERM first (the processes shut down cleanly on it: design section 14), SIGKILL if one is stuck.
async function stopProcess(managed: Managed): Promise<void> {
  const { child } = managed;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => child.once('exit', () => resolve(true))),
    sleep(30_000).then(() => false),
  ]);
  if (!exited) {
    log(`${managed.name} did not stop within 30 s, killing pid ${String(child.pid)}`);
    child.kill('SIGKILL');
  }
}

// The runner can be killed without a teardown (SIGKILL), which leaves our processes behind. The next
// run finds them by the pid file and stops them, but only a pid whose command line is still the one
// we recorded: a recycled pid is somebody else's process and is left alone.
async function reapStaleProcesses(): Promise<void> {
  if (!existsSync(PIDFILE)) return;
  let recorded: Array<{ name: string; pid: number; marker: string }> = [];
  try {
    recorded = JSON.parse(readFileSync(PIDFILE, 'utf8')) as typeof recorded;
  } catch {
    rmSync(PIDFILE, { force: true });
    return;
  }
  for (const { name, pid, marker } of recorded) {
    const command = await commandOf(pid);
    if (command === null || !command.includes(marker)) continue;
    log(`stopping ${name} (pid ${pid}) left behind by an earlier run`);
    try {
      process.kill(pid, 'SIGTERM');
      await sleep(3000);
      if ((await commandOf(pid)) !== null) process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  rmSync(PIDFILE, { force: true });
}

async function commandOf(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command=']);
    return stdout.trim() === '' ? null : stdout.trim();
  } catch {
    return null;
  }
}

// A part of the command line that identifies the process as ours.
function markerOf(managed: Managed): string {
  if (managed.name === 'web') return 'vite.js';
  return managed.name === 'api' ? 'server.ts' : 'worker.ts';
}

// ---------------------------------------------------------------------------------------------
// Waiting

async function httpOk(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

function logContains(managed: Managed, text: string): boolean {
  return readFileSync(managed.logPath, 'utf8').includes(text);
}

// Poll `check` until it is true. Not a business timer: this waits for a process to come up. If a
// process we started has exited meanwhile, fail at once with the end of its log.
async function waitFor(
  what: string,
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
  watch: Managed[] = [],
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    for (const managed of watch) {
      if (managed.child.exitCode !== null || managed.child.signalCode !== null) {
        throw new Error(
          `${managed.name} exited while waiting for ${what} (code ${String(managed.child.exitCode)})\n${tail(managed.logPath)}`,
        );
      }
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out after ${timeoutMs / 1000} s waiting for ${what}\n` +
          watch.map((managed) => `--- ${managed.name}\n${tail(managed.logPath)}`).join('\n'),
      );
    }
    await sleep(250);
  }
}

function tail(logPath: string, lines = 25): string {
  try {
    return readFileSync(logPath, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '(no log)';
  }
}

function log(message: string): void {
  process.stdout.write(`[e2e] ${message}\n`);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
