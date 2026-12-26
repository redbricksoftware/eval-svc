import {
  safeDatabaseField,
  safeErrorMessage,
  withSafeMessages,
} from './database-errors.js';

describe('database-errors scrubbing', () => {
  it('redacts Postgres detail/internalQuery/parameters while keeping deadlock details', () => {
    const dupErr = {
      severity: 'ERROR',
      code: '23505',
      detail: 'Key (email)=(alice@example.com) already exists.',
      internalQuery: 'INSERT INTO users VALUES (secret)',
      query: 'INSERT INTO users VALUES ($1)',
      parameters: ['alice@example.com', 'pw'],
    };
    expect(safeDatabaseField(dupErr, 'parameters')).toEqual({
      value: '[2 parameters]',
    });
    expect(safeDatabaseField(dupErr, 'internalQuery')).toEqual({
      value: '[REDACTED]',
    });
    expect(safeDatabaseField(dupErr, 'detail')).toEqual({
      value: 'Key (email)=([REDACTED]) already exists.',
    });

    const deadlock = {
      severity: 'ERROR',
      code: '40P01',
      detail: 'Process 123 waits for ShareLock on transaction 456',
    };
    expect(safeDatabaseField(deadlock, 'detail')).toEqual({
      value: deadlock.detail,
    });
  });

  it('redacts Postgres data exception quotes, MySQL sql/sqlMessage, and Mongo keyValue/dup key', () => {
    const pgData = {
      severity: 'ERROR',
      code: '22P02',
      message: 'invalid input syntax for type integer: "secret-val"',
    };
    expect(safeErrorMessage(pgData)).toBe(
      'invalid input syntax for type integer: [REDACTED]',
    );

    const mysqlDup = {
      sqlState: '23000',
      errno: 1062,
      message: "Duplicate entry 'alice@example.com' for key 'users.email'",
      sqlMessage: "Duplicate entry 'alice@example.com' for key 'users.email'",
      sql: 'INSERT INTO `users` VALUES (123)',
    };
    expect(safeErrorMessage(mysqlDup)).toBe(
      "Duplicate entry [REDACTED] for key 'users.email'",
    );
    expect(safeDatabaseField(mysqlDup, 'sql')).toEqual({
      value: 'INSERT INTO users VALUES [REDACTED]',
    });

    const mongoDup = {
      name: 'MongoServerError',
      message: 'E11000 duplicate key error dup key: { email: "a@b.com" }',
      keyValue: { email: 'a@b.com' },
      writeErrors: [{ index: 0, code: 11000, errmsg: 'secret' }],
      errorResponse: { secret: true },
    };
    expect(safeErrorMessage(mongoDup)).toBe(
      'E11000 duplicate key error dup key: [REDACTED]',
    );
    expect(safeDatabaseField(mongoDup, 'keyValue')).toEqual({
      value: { email: '[REDACTED]' },
    });
    expect(safeDatabaseField(mongoDup, 'writeErrors')).toEqual({
      value: [{ index: 0, code: 11000 }],
    });
    expect(safeDatabaseField(mongoDup, 'errorResponse')).toEqual({
      value: '[REDACTED]',
    });
  });

  it('rewrites nested cause error messages in serialized text', () => {
    const inner = Object.assign(
      new Error('invalid input syntax for type uuid: "secret-id"'),
      { severity: 'ERROR', code: '22P02' },
    );
    const outer = new Error('wrap', { cause: inner });
    expect(withSafeMessages(`log: ${inner.message}`, outer)).toBe(
      'log: invalid input syntax for type uuid: [REDACTED]',
    );
  });
});
