import { clearMailbox } from './mailpit.ts';
import { startStack } from './stack.ts';

// Playwright runs this once before the first test; the function it returns runs once after the
// last one (or when the run is interrupted with Ctrl-C). If the start fails halfway, `startStack`
// has already stopped what it started and removed the Compose project before it throws.
export default async function globalSetup(): Promise<() => Promise<void>> {
  const stop = await startStack();
  try {
    await clearMailbox();
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
