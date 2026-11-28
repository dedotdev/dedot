import { afterEach, vi } from 'vitest';
import { cleanUpClients, stopAllProxies } from './harness.js';

// Collect unhandled rejections ourselves too, so a test that leaves one behind names itself
const unhandled: unknown[] = [];
process.on('unhandledRejection', (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanUpClients();
  await stopAllProxies();

  if (unhandled.length > 0) {
    const reasons = unhandled.splice(0);
    throw new Error(
      `Unhandled rejections during the test:\n${reasons.map((r) => String((r as any)?.stack ?? r)).join('\n')}`,
    );
  }
});
