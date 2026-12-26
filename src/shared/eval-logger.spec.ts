import { Writable } from 'node:stream';
import { EvalLogger } from './eval-logger.js';

function createCapturingLogger(opts?: {
  level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
}) {
  const lines: Array<Record<string, unknown>> = [];
  const destination = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) {
          lines.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      callback();
    },
  });
  const logger = new EvalLogger({
    service: 'eval-svc',
    level: opts?.level ?? 'trace',
    destination,
  });
  return { logger, lines };
}

describe('EvalLogger', () => {
  const prevNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = prevNodeEnv;
  });

  it('rejects empty or whitespace-only service names', () => {
    expect(() => new EvalLogger({ service: '' })).toThrow(/non-empty/);
    expect(() => new EvalLogger({ service: '   ' })).toThrow(/non-empty/);
  });

  it('emits structured JSON across all NestJS log levels and respects setLogLevels', () => {
    const { logger, lines } = createCapturingLogger({ level: 'trace' });
    logger.log('info msg', 'CtxA');
    logger.warn('warn msg', { tag: 'w' }, 'CtxB');
    logger.debug('debug msg', 'CtxC');
    logger.verbose('trace msg', 'CtxD');
    logger.fatal('fatal msg', 'CtxE');
    logger.error('error msg', 'Error: stack trace', 'CtxF');

    expect(lines.map((l) => l.level)).toEqual([
      'info',
      'warn',
      'debug',
      'trace',
      'fatal',
      'error',
    ]);
    expect(lines[0]).toMatchObject({
      service: 'eval-svc',
      context: 'CtxA',
      msg: 'info msg',
    });
    expect(lines[1]).toMatchObject({
      context: 'CtxB',
      tag: 'w',
      msg: 'warn msg',
    });
    expect(lines[5]).toMatchObject({
      context: 'CtxF',
      stack: 'Error: stack trace',
      msg: 'error msg',
    });

    // Restrict levels to warn+
    logger.setLogLevels(['warn', 'error']);
    logger.log('should be suppressed', 'CtxA');
    logger.warn('should appear', 'CtxA');
    expect(lines).toHaveLength(7);
    expect(lines[6].msg).toBe('should appear');

    // Empty levels silences logger
    logger.setLogLevels([]);
    logger.error('silenced');
    expect(lines).toHaveLength(7);
  });

  it('redacts sensitive keys, credential suffixes, normalized variants, and nested objects/arrays', () => {
    const { logger, lines } = createCapturingLogger();
    const shared = { nestedToken: 'secret-nested', safe: 'ok' };
    logger.log('payload', {
      authorization: 'Bearer abc',
      'X-Api-Key': 'key-1',
      custom_client_secret: 'shh',
      myApiKey: 'sk-123',
      items: [{ password: 'pw', label: 'visible' }, shared, shared],
    });

    const entry = lines[0];
    expect(entry.authorization).toBe('[REDACTED]');
    expect(entry['X-Api-Key']).toBe('[REDACTED]');
    expect(entry.custom_client_secret).toBe('[REDACTED]');
    expect(entry.myApiKey).toBe('[REDACTED]');
    expect(entry.items).toEqual([
      { password: '[REDACTED]', label: 'visible' },
      { nestedToken: 'secret-nested', safe: 'ok' },
      { nestedToken: 'secret-nested', safe: 'ok' },
    ]);
  });

  it('renames reserved binding keys so caller metadata cannot spoof core log fields', () => {
    const { logger, lines } = createCapturingLogger();
    logger.log('reserved test', {
      service: 'evil-svc',
      level: 'fatal',
      msg: 'spoofed',
      pid: 999,
      hostname: 'spoof-host',
      time: 123,
    });

    const entry = lines[0];
    expect(entry.service).toBe('eval-svc');
    expect(entry.level).toBe('info');
    expect(entry.msg).toBe('reserved test');
    expect(entry.meta_service).toBe('evil-svc');
    expect(entry.meta_level).toBe('fatal');
    expect(entry.meta_msg).toBe('spoofed');
    expect(entry.meta_pid).toBe(999);
    expect(entry.meta_hostname).toBe('spoof-host');
    expect(entry.meta_time).toBe(123);
  });

  it('handles circular references, throwing getters, and non-string messages safely', () => {
    const { logger, lines } = createCapturingLogger();
    const circ: Record<string, unknown> = { a: 1 };
    circ.self = circ;

    const throwingMeta: Record<string, unknown> = { ok: true };
    Object.defineProperty(throwingMeta, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter exploded');
      },
    });

    logger.log('circ', { circ });
    logger.log('throwing', throwingMeta);
    logger.log({ apiKey: 'sk-msg-secret', count: 2 });
    logger.log(42);

    expect((lines[0].circ as Record<string, unknown>).self).toBe('[Circular]');
    expect(lines[1].boom).toBe('[Threw on access]');
    expect(lines[1].ok).toBe(true);
    expect(JSON.parse(lines[2].msg as string)).toEqual({
      apiKey: '[REDACTED]',
      count: 2,
    });
    expect(lines[3].msg).toBe('42');
  });

  it('handles deep nesting truncation when exceeding MAX_REDACT_DEPTH', () => {
    const { logger, lines } = createCapturingLogger();
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 110; i++) {
      deep = { child: deep };
    }
    logger.log('deep object', { deep });
    expect(JSON.stringify(lines[0])).toContain('[Truncated: max depth]');
  });

  it('scrubs axios-like errors (URL userinfo/query params, headers, string/large response.data)', () => {
    process.env.NODE_ENV = 'production';
    const { logger, lines } = createCapturingLogger();
    const axiosErr = Object.assign(new Error('Request failed'), {
      isAxiosError: true,
      config: {
        url: 'https://user:pass@api.example.com/v1/items?api_key=sk-secret&page=2',
        method: 'POST',
        headers: {
          Authorization: 'Bearer top-secret',
          'content-type': 'application/json',
        },
      },
      response: {
        status: 401,
        statusText: 'Unauthorized',
        data: 'sensitive raw body',
      },
    });

    logger.error('http failure', axiosErr, 'HttpClient');
    const err = lines[0].err as Record<string, unknown>;
    const config = err.config as Record<string, unknown>;
    const response = err.response as Record<string, unknown>;
    expect(config.url).toBe(
      'https://api.example.com/v1/items?api_key=%5BREDACTED%5D&page=2',
    );
    expect((config.headers as Record<string, unknown>).Authorization).toBe(
      '[REDACTED]',
    );
    expect((config.headers as Record<string, unknown>)['content-type']).toBe(
      'application/json',
    );
    expect(response.status).toBe(401);
    expect(response.data).toBe('[REDACTED]');

    // Large plain object response.data is truncated in production
    const bigAxiosErr = Object.assign(new Error('Big response'), {
      isAxiosError: true,
      config: { url: '/relative/path?token=secret', method: 'GET' },
      response: {
        status: 500,
        data: { blob: 'a'.repeat(9_000) },
      },
    });
    logger.error(bigAxiosErr);
    const err2 = lines[1].err as Record<string, unknown>;
    expect((err2.config as Record<string, unknown>).url).toBe(
      '/relative/path?token=%5BREDACTED%5D',
    );
    expect((err2.response as Record<string, unknown>).data as string).toMatch(
      /^\[response\.data truncated:/,
    );
  });

  it('scrubs Postgres, Redis command, ERR_INVALID_URL, AggregateError, and foreign error fields', () => {
    const { logger, lines } = createCapturingLogger();

    const pgErr = Object.assign(
      new Error('invalid input syntax for type uuid: "secret-uuid"'),
      {
        severity: 'ERROR',
        code: '22P02',
        detail: 'Key (email)=(user@example.com) already exists.',
        internalQuery: 'SELECT * FROM secrets',
      },
    );
    logger.error('pg fail', pgErr);
    const loggedPg = lines[0].err as Record<string, unknown>;
    expect(loggedPg.internalQuery).toBe('[REDACTED]');
    expect(loggedPg.message).not.toContain('secret-uuid');

    const redisErr = Object.assign(new Error('ERR wrong number'), {
      command: { name: 'AUTH', args: ['super-secret-password'] },
    });
    logger.error('redis fail', redisErr);
    expect((lines[1].err as Record<string, unknown>).command).toEqual({
      name: 'AUTH',
    });

    const urlErr = Object.assign(new Error('Invalid URL'), {
      code: 'ERR_INVALID_URL',
      input: 'https://user:secret@bad host/path',
    });
    logger.error('url fail', urlErr);
    expect((lines[2].err as Record<string, unknown>).input).toBe(
      'https://[REDACTED]',
    );

    const agg = new AggregateError(
      [Object.assign(new Error('inner'), { apiKey: 'sk-inner' })],
      'multiple failed',
    );
    logger.error('agg fail', agg);
    const loggedAgg = lines[3].err as {
      aggregateErrors: Array<Record<string, unknown>>;
    };
    expect(loggedAgg.aggregateErrors[0].apiKey).toBe('[REDACTED]');

    // Object passed as second arg to error()
    logger.error('meta err', { apiKey: 'sk-meta', reason: 'bad' }, 'Ctx');
    expect(lines[4]).toMatchObject({
      context: 'Ctx',
      apiKey: '[REDACTED]',
      reason: 'bad',
    });
  });

  it('caps long stack traces in production', () => {
    process.env.NODE_ENV = 'production';
    const { logger, lines } = createCapturingLogger();
    logger.error('long stack', 'S'.repeat(6_000));
    expect((lines[0].stack as string).length).toBe(5_000);
  });
});
