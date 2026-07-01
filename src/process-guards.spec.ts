import {
  makeUnhandledRejectionHandler,
  makeUncaughtExceptionHandler,
} from './process-guards.js';

describe('process guards', () => {
  it('unhandledRejection handler logs once (code + message) then exits(1)', () => {
    const exit = jest.fn();
    const log = jest.fn();
    const handler = makeUnhandledRejectionHandler(log, exit);

    handler(Object.assign(new Error('boom'), { code: 14 }));

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('unhandledRejection'),
      { code: 14, detail: 'boom' },
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('uncaughtException handler logs then exits(1)', () => {
    const exit = jest.fn();
    const log = jest.fn();
    const handler = makeUncaughtExceptionHandler(log, exit);

    handler(new Error('kaboom'));

    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('uncaughtException'),
      { detail: 'kaboom' },
    );
  });
});
