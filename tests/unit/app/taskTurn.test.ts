/**
 * A turn of the event loop (src/app/taskTurn.ts): it resolves in a later task, never in the run of promise jobs that
 * asked for it, and turns resolve in the order they were asked for.
 */
import { describe, expect, it } from 'vitest';
import { taskTurn } from '@/app/taskTurn';

describe('taskTurn', () => {
  it('resolves in a later task: a chain of promise jobs however long does not reach it, and other tasks run meanwhile', async () => {
    const turn = taskTurn();
    const order: string[] = [];
    // Another task. Its order with the turn is not stated: Node orders the messages of one channel, not of two.
    const earlier = new MessageChannel();
    const earlierRan = new Promise<void>((resolve) => {
      earlier.port1.onmessage = () => {
        order.push('another task');
        resolve();
      };
    });
    earlier.port2.postMessage(0);
    const turned = turn().then(() => void order.push('the turn'));
    // A thousand promise jobs in a row: the turn is none of them.
    for (let i = 0; i < 1000; i++) await Promise.resolve();
    expect(order).toEqual([]);
    await Promise.all([earlierRan, turned]);
    earlier.port1.close();
    expect([...order].sort()).toEqual(['another task', 'the turn']);
  });

  it('gives its turns in the order they were asked for, one message a turn', async () => {
    const posted: number[] = [];
    let deliver: (() => void) | null = null;
    const channel = {
      port1: { postMessage: () => undefined, onmessage: null as ((ev: unknown) => void) | null },
      port2: {
        postMessage: (m: unknown) => {
          posted.push(m as number);
        },
        onmessage: null as ((ev: unknown) => void) | null,
      },
    };
    const turn = taskTurn(channel);
    deliver = () => channel.port1.onmessage!({});
    const order: number[] = [];
    const all = [0, 1, 2].map((i) => turn().then(() => void order.push(i)));
    expect(posted).toHaveLength(3);
    await Promise.resolve();
    expect(order).toEqual([]);
    // Each message that arrives releases the oldest turn, and only that one.
    deliver();
    await all[0];
    expect(order).toEqual([0]);
    deliver();
    deliver();
    await Promise.all(all);
    expect(order).toEqual([0, 1, 2]);
    // A message with no turn waiting does nothing.
    deliver();
  });
});
