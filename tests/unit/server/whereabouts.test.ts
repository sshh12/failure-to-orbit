/** AN ISOLATE THAT IS HELD IS ASKED WHERE IT STANDS before the process ends for it: a loop that does not end, a blocking wait, and one that is well. */
import { afterEach, describe, expect, it } from 'vitest';
import { Worker } from 'node:worker_threads';
import { whereIs } from '../../../server/shard/whereabouts';

let worker: Worker | null = null;
afterEach(async () => void (await worker?.terminate()));

/** A worker that says what it is at, as the shard's isolate does, and then does `what`. */
async function isolate(what: string): Promise<Worker> {
  worker = new Worker(
    `const { parentPort } = require('node:worker_threads');
     globalThis.__ftoWhereabouts = () => ({ doing: 'the islands', island: { id: 'i5', bodies: 4 } });
     function listTheTiles(until) { let n = 0; while (performance.now() < until) n++; return n; }
     function followTheGround() { ${what} }
     parentPort.postMessage('up');
     setTimeout(followTheGround, 20);`,
    { eval: true },
  );
  await new Promise((resolve) => worker!.once('message', resolve));
  await new Promise((resolve) => setTimeout(resolve, 150));
  return worker;
}

describe('where a silent isolate stands', () => {
  it('is known while its thread spins: the island, and the calls it is in', async () => {
    const w = await isolate('return listTheTiles(performance.now() + 60000) + 1;');
    const where = await whereIs(w.threadId, 2000);
    expect(where?.at).toEqual({ doing: 'the islands', island: { id: 'i5', bodies: 4 } });
    expect(where!.stack.join(' ')).toMatch(/listTheTiles .*followTheGround /);
    // It was not stopped for it, and ends when it is told to.
    const t0 = performance.now();
    await w.terminate();
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('is known while its thread waits for a lock, and of one that is not there there is no answer', async () => {
    const w = await isolate('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);');
    const where = await whereIs(w.threadId, 2000);
    expect(where!.stack.join(' ')).toContain('followTheGround');
    expect(await whereIs(w.threadId + 1000, 50)).toBeNull();
  });
});
