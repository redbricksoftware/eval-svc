/**
 * Database error scrubbing for structured logging.
 *
 * Database servers quote row/query values inside error fields (`parameters`,
 * `detail`, `hint`, `where`, `internalQuery`, `sql`, `sqlMessage`, `keyValue`,
 * etc.). This helper retains structural diagnostics (codes, constraint names,
 * column names) while redacting potentially sensitive values.
 */
type Fields = Record<string, unknown>;

const REDACTED = '[REDACTED]';
const WORDS = /^[\p{L}\p{M}\s,.;/_-]*/u;
const QUOTE = /["'`»«„“”‚‘’「『]/;

const PG_DATA_EXCEPTION = /^22/;
const PG_INTEGRITY_VIOLATION = /^23/;
const PG_DEADLOCK = '40P01';

const MYSQL_NAMES_ONLY = new Set([
  1044, 1045, 1048, 1049, 1054, 1062, 1146, 1264, 1364, 1406, 1451, 1452,
]);
const MYSQL_DUPLICATE = 1062;

function isPostgresError(e: Fields): boolean {
  return typeof e.severity === 'string' && typeof e.code === 'string';
}

function isMysqlError(e: Fields): boolean {
  return typeof e.sqlState === 'string' || typeof e.sqlMessage === 'string';
}

function isMongoError(e: Fields): boolean {
  return typeof e.name === 'string' && e.name.startsWith('Mongo');
}

function isQueryError(e: Fields): boolean {
  return (
    typeof e.query === 'string' &&
    typeof e.parameters === 'object' &&
    e.parameters !== null
  );
}

function wordsBeforeValue(text: string): string {
  const words = WORDS.exec(text)?.[0] ?? '';
  return words.length === text.length
    ? text
    : `${words.trimEnd()} ${REDACTED}`.trimStart();
}

function keyDetail(detail: string): string | undefined {
  const values = detail.indexOf(')=(');
  if (values < 0 || !/^[\p{L}\p{M}\s]*\(/u.test(detail)) return undefined;
  return `${detail.slice(0, values)})=(${REDACTED}${detail.slice(detail.lastIndexOf(')'))}`;
}

function postgresText(e: Fields, key: string, text: string): string {
  if (key === 'internalQuery') return REDACTED;
  if (key === 'detail' && e.code === PG_DEADLOCK) return text;
  if (key !== 'where' && e.routine === 'exec_stmt_raise') return REDACTED;
  if (key === 'detail' && PG_INTEGRITY_VIOLATION.test(e.code as string))
    return keyDetail(text) ?? wordsBeforeValue(text);
  return wordsBeforeValue(text);
}

function mysqlMessage(e: Fields, message: string): string {
  if (e.errno === MYSQL_DUPLICATE)
    return `${wordsBeforeValue(message)}${/ for key '[^']*'$/.exec(message)?.[0] ?? ''}`;
  if (MYSQL_NAMES_ONLY.has(e.errno as number)) return message;
  return cutAtQuote(message);
}

function cutAtQuote(message: string): string {
  const quote = message.search(QUOTE);
  return quote < 0 ? message : message.slice(0, quote) + REDACTED;
}

function mongoMessage(message: string): string {
  const key = message.indexOf('dup key:');
  return key < 0 ? message : `${message.slice(0, key)}dup key: ${REDACTED}`;
}

function mongoField(
  key: string,
  value: unknown,
): { value: unknown } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  switch (key) {
    case 'keyValue':
      return {
        value: Object.fromEntries(
          Object.keys(value).map((name) => [name, REDACTED]),
        ),
      };
    case 'writeErrors': {
      const errors = Array.isArray(value)
        ? (value as Fields[])
        : [value as Fields];
      return { value: errors.map((e) => ({ index: e?.index, code: e?.code })) };
    }
    case 'errorResponse':
    case 'result':
    case 'errInfo':
      return { value: REDACTED };
    default:
      return undefined;
  }
}

export function safeDatabaseField(
  error: object,
  key: string,
): { value: unknown } | undefined {
  const e = error as Fields;
  const value = e[key];
  if (key === 'parameters' && isQueryError(e)) {
    return { value: `[${Object.keys(value as object).length} parameters]` };
  }
  if (isMongoError(e)) return mongoField(key, value);
  if (typeof value !== 'string') return undefined;
  if (
    isPostgresError(e) &&
    ['detail', 'hint', 'where', 'internalQuery'].includes(key)
  ) {
    return { value: postgresText(e, key, value) };
  }
  if (isMysqlError(e)) {
    if (key === 'sql')
      return { value: wordsBeforeValue(value.replace(/`/g, '')) };
    if (key === 'sqlMessage') return { value: mysqlMessage(e, value) };
  }
  return undefined;
}

export function safeErrorMessage(error: { message: string }): string {
  const e = error as unknown as Fields;
  const { message } = error;
  if (isPostgresError(e))
    return PG_DATA_EXCEPTION.test(e.code as string)
      ? cutAtQuote(message)
      : message;
  if (isMysqlError(e)) return mysqlMessage(e, message);
  if (isMongoError(e)) return mongoMessage(message);
  return message;
}

export function withSafeMessages(text: string, error: unknown): string {
  let safe = text;
  let current = error;
  for (
    let depth = 0;
    depth < 10 && typeof current === 'object' && current !== null;
    depth++
  ) {
    const { message, cause } = current as {
      message?: unknown;
      cause?: unknown;
    };
    if (typeof message === 'string' && message) {
      const replacement = safeErrorMessage(current as Error);
      if (replacement !== message) safe = safe.split(message).join(replacement);
    }
    current = cause;
  }
  return safe;
}
