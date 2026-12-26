import { jest } from '@jest/globals';
import { QUEUE_WAIT_MS, withinQueueWait } from './queue-wait.js';

describe('withinQueueWait', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('resolves promptly when work completes before deadline', async () => {
    await expect(withinQueueWait(Promise.resolve('done'))).resolves.toBe(
      'done',
    );
  });

  it('rejects on deadline without leaking unhandledRejection when work later rejects', async () => {
    jest.useFakeTimers();
    let rejectLate!: (err: Error) => void;
    const lateWork = new Promise<string>((_resolve, reject) => {
      rejectLate = reject;
    });

    const raced = withinQueueWait(lateWork);
    jest.advanceTimersByTime(QUEUE_WAIT_MS + 1);
    await expect(raced).rejects.toThrow(/no answer/);

    // Settling the losing promise with a rejection must not crash Node.
    rejectLate(new Error('late redis error'));
    await Promise.resolve();
  });
});
