export type ShutdownOptions = {
  // How long to keep listening after readiness starts answering 503, so probes see it.
  drainDelayMs: number;
  // Total time allowed from the first signal to a finished close.
  graceMs: number;
  // Called first, synchronously: flips the process to "draining".
  onDrain: () => void;
  // Stops the server and releases its resources.
  close: () => Promise<void>;
  log: { info(msg: string): void; error(obj: object, msg: string): void };
  exit?: (code: number) => void;
  signals?: NodeJS.Signals[];
};

// Graceful shutdown (design section 14, Lifecycle). On the first signal: drain, wait out the
// drain delay, close, exit 0. A close that fails, or one that outlasts the grace period, exits
// 1; so does a second signal, so an operator is never stuck behind a hung shutdown.
// The two waits are process-lifecycle timers, not a business mechanism.
export function installShutdown(options: ShutdownOptions): void {
  const { drainDelayMs, graceMs, onDrain, close, log } = options;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const signals = options.signals ?? ['SIGTERM', 'SIGINT'];

  let shuttingDown = false;
  let exited = false;
  let graceTimer: NodeJS.Timeout | undefined;

  const finish = (code: number): void => {
    if (exited) return;
    exited = true;
    clearTimeout(graceTimer);
    exit(code);
  };

  const shutDown = async (): Promise<void> => {
    let code = 0;
    try {
      onDrain();
      await new Promise<void>((resolve) => setTimeout(resolve, drainDelayMs));
      await close();
    } catch (err) {
      log.error({ err }, 'shutdown failed');
      code = 1;
    }
    finish(code);
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      log.error({ signal }, 'second signal received, exiting now');
      finish(1);
      return;
    }
    shuttingDown = true;
    graceTimer = setTimeout(() => {
      log.error({ graceMs }, 'shutdown exceeded the grace period');
      finish(1);
    }, graceMs);
    void shutDown();
    log.info(`received ${signal}, shutting down`);
  };

  for (const signal of signals) process.on(signal, onSignal);
}
