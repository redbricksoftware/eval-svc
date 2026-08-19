import { EventEmitter } from 'node:events';
import {
  createSampledErrorLogger,
  attachQueueErrorLogger,
} from './queue-error-logger.js';

describe('baseline: unlistened error semantics (documents the bug RES-EVAL-1 fixes)', () => {
  it('a plain EventEmitter (the shape of a BullMQ Queue/Worker) throws synchronously when "error" is emitted with zero listeners', () => {
    // This is Node's EventEmitter contract, not our code — it is what made
    // eval-svc's zero `.on('error', ...)` listeners on any of its 10 BullMQ
    // Queue/Worker connections a process-crashing bug: any Redis blip fires
    // 'error' on one of them and Node throws because nothing is listening.
    const emitter = new EventEmitter();
    expect(() => emitter.emit('error', new Error('ECONNREFUSED'))).toThrow(
      'ECONNREFUSED',
    );
  });

  it('attaching a listener via attachQueueErrorLogger makes the same emit a no-throw', () => {
    const emitter = new EventEmitter();
    const logger = { warn: jest.fn<void, [string, ...unknown[]]>() };
    attachQueueErrorLogger(emitter, 'test-queue', logger);

    expect(() =>
      emitter.emit('error', new Error('ECONNREFUSED')),
    ).not.toThrow();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain('test-queue');
    expect(logger.warn.mock.calls[0][0]).toContain('ECONNREFUSED');
  });
});

describe('createSampledErrorLogger', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('logs the first error immediately', () => {
    const logger = { warn: jest.fn<void, [string, ...unknown[]]>() };
    const handle = createSampledErrorLogger('anthropic-queue', logger);

    handle(new Error('boom'));

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain('anthropic-queue');
    expect(logger.warn.mock.calls[0][0]).toContain('boom');
  });

  it('suppresses subsequent errors within the sample interval and reports the suppressed count on the next logged line', () => {
    const logger = { warn: jest.fn<void, [string, ...unknown[]]>() };
    const handle = createSampledErrorLogger('anthropic-queue', logger);

    handle(new Error('e1')); // logged (#1)
    handle(new Error('e2')); // suppressed
    handle(new Error('e3')); // suppressed
    expect(logger.warn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(29_999);
    handle(new Error('e4')); // still suppressed (< 30s since last log)
    expect(logger.warn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(2); // now >= 30s since the first log
    handle(new Error('e5')); // logs again, reporting suppressed count

    expect(logger.warn).toHaveBeenCalledTimes(2);
    const secondMessage = logger.warn.mock.calls[1][0];
    expect(secondMessage).toContain('3 suppressed');
  });

  it('resets the suppressed counter after each logged line', () => {
    const logger = { warn: jest.fn<void, [string, ...unknown[]]>() };
    const handle = createSampledErrorLogger('q', logger);

    handle(new Error('e1')); // logged
    jest.advanceTimersByTime(30_000);
    handle(new Error('e2')); // logged again, 0 suppressed
    expect(logger.warn.mock.calls[1][0]).not.toContain('suppressed');

    handle(new Error('e3')); // suppressed
    jest.advanceTimersByTime(30_000);
    handle(new Error('e4')); // logged, 1 suppressed

    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn.mock.calls[2][0]).toContain('1 suppressed');
  });

  it('honors a custom sample interval', () => {
    const logger = { warn: jest.fn<void, [string, ...unknown[]]>() };
    const handle = createSampledErrorLogger('q', logger, 5_000);

    handle(new Error('e1')); // logged
    jest.advanceTimersByTime(4_999);
    handle(new Error('e2')); // suppressed
    expect(logger.warn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    handle(new Error('e3')); // logged
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});

describe('attachQueueErrorLogger', () => {
  it('wires the sampled logger as the emitter\'s "error" listener', () => {
    const emitter = new EventEmitter();
    const logger = { warn: jest.fn<void, [string, ...unknown[]]>() };

    attachQueueErrorLogger(emitter, 'eval-cell-openai', logger);

    expect(emitter.listenerCount('error')).toBe(1);
    emitter.emit('error', new Error('ECONNRESET'));
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
