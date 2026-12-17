import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function until(predicate) {
  const deadline = performance.now() + 20_000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for queue condition');
    await delay(10);
  }
}

// A pump includes all durable writes for the batch, and can schedule a new
// pump on completion. Keep the event loop alive for unref'ed retry timers.
export async function waitForIdle(queue) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Queue did not drain within 20s')), 20_000);
  });
  try {
    while (queue.pumpTask) await Promise.race([queue.pumpTask, timeout]);
    assert.equal(queue.busy, false);
  } finally { clearTimeout(timer); }
}
