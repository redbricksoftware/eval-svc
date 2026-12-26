import {
  installProcessGuards,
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

  it('unhandledRejection handler stringifies non-Error reasons', () => {
    const exit = jest.fn();
    const log = jest.fn();
    const handler = makeUnhandledRejectionHandler(log, exit);

    handler('plain string rejection');

    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('unhandledRejection'),
      { code: undefined, detail: 'plain string rejection' },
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

  it('installProcessGuards registers both listeners with injectable log/exit', () => {
    const onSpy = jest.spyOn(process, 'on').mockImplementation(() => process);
    const exit = jest.fn();
    const log = jest.fn();

    try {
      installProcessGuards({ exit, log });
      expect(onSpy).toHaveBeenCalledWith(
        'unhandledRejection',
        expect.any(Function),
      );
      expect(onSpy).toHaveBeenCalledWith(
        'uncaughtException',
        expect.any(Function),
      );
    } finally {
      onSpy.mockRestore();
    }
  });
});
