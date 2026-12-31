import { describe, expect, it } from 'vitest';
import { runExclusiveConnectorAuth } from './connectorLock.js';

describe('connectorLock', () => {
  it('serializes operations for the same lockKey in order', async () => {
    const order: string[] = [];
    const first = runExclusiveConnectorAuth('user-a:notion', async () => {
      order.push('first-start');
      await new Promise(resolve => setTimeout(resolve, 25));
      order.push('first-end');
      return 1;
    });
    const second = runExclusiveConnectorAuth('user-a:notion', async () => {
      order.push('second-start');
      order.push('second-end');
      return 2;
    });

    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(order).toEqual(['first-start', 'first-end', 'second-start', 'second-end']);
  });

  it('allows different lockKeys to run concurrently without blocking', async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const taskA = runExclusiveConnectorAuth('user-a:github', async () => {
      await gateA;
      return 'a';
    });
    const taskB = runExclusiveConnectorAuth('user-b:github', async () => 'b');

    await expect(taskB).resolves.toBe('b');
    releaseA();
    await expect(taskA).resolves.toBe('a');
  });
});
