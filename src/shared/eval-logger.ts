import pino, {
  type DestinationStream,
  type Logger as PinoLogger,
  type LoggerOptions,
} from 'pino';
import type { LoggerService, LogLevel } from '@nestjs/common';
import {
  safeDatabaseField,
  safeErrorMessage,
  withSafeMessages,
} from './database-errors.js';
import { isProductionLike } from './is-production-like.js';

export type EvalLogLevel =
  'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export type LogContext = Record<string, unknown>;

export interface EvalLoggerOptions {
  service: string;
  level?: EvalLogLevel;
  pretty?: boolean;
  destination?: DestinationStream;
}

const NESTJS_TO_PINO: Record<string, EvalLogLevel> = {
  log: 'info',
  verbose: 'trace',
  debug: 'debug',
  warn: 'warn',
  error: 'error',
  fatal: 'fatal',
};

const LEVEL_ORDER: EvalLogLevel[] = [
  'trace',
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
];

const REDACTED = '[REDACTED]';
const STACK_CAP = 5000;
const RESPONSE_DATA_CAP = 8000;
const MAX_REDACT_DEPTH = 100;
const MAX_REDACT_NODES = 100_000;
const TRUNCATED_DEPTH = '[Truncated: max depth]';
const TRUNCATED_NODES = '[Truncated: max nodes]';
const CIRCULAR = '[Circular]';
const THREW_ON_ACCESS = '[Threw on access]';
const RESERVED_BINDING_KEYS: readonly string[] = [
  'service',
  'level',
  'time',
  'msg',
  'pid',
  'hostname',
];

const CREDENTIAL_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-goog-api-key',
  'x-admin-key',
  'api-key',
  'authentication',
  'proxy-authorization',
]);

const SENSITIVE_KEYS: ReadonlySet<string> = new Set(
  [
    'authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'x-admin-key',
    'api-key',
    'proxy-authorization',
    'x-amz-security-token',
    'x-functions-key',
    'password',
    'token',
    'secret',
    'apiKey',
    'api_key',
    'client_secret',
    'clientSecret',
    'refresh_token',
    'refreshToken',
    'access_token',
    'accessToken',
    'signingSecret',
    'privateKey',
    'sessionToken',
    'registrationToken',
    'credentials',
    'passwd',
    'pwd',
    'idToken',
    'authToken',
    'apiSecret',
    'webhookSecret',
    'bearerToken',
    'secretValue',
    'pollingSecret',
  ].map((k) => k.toLowerCase()),
);

const SENSITIVE_KEY_SUFFIXES: readonly string[] = [
  'apikey',
  'apisecret',
  'clientsecret',
  'webhooksecret',
  'signingsecret',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'bearertoken',
  'sessiontoken',
  'privatekey',
  'password',
  'passwd',
];

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_.\s]/g, '');
}

const SENSITIVE_KEYS_NORMALIZED: ReadonlySet<string> = new Set(
  [...SENSITIVE_KEYS, ...CREDENTIAL_HEADER_NAMES].map(normalizeKey),
);

function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SENSITIVE_KEYS_NORMALIZED.has(normalized)) return true;
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function isDevEnv(): boolean {
  return !isProductionLike(process.env.NODE_ENV);
}

function capStack(stack: string): string {
  return isDevEnv() ? stack : stack.slice(0, STACK_CAP);
}

function boundResponseData(redacted: unknown): unknown {
  if (isDevEnv()) return redacted;
  let json: string;
  try {
    json = JSON.stringify(redacted) ?? '';
  } catch {
    return '[unserializable response.data]';
  }
  if (json.length <= RESPONSE_DATA_CAP) return redacted;
  return `[response.data truncated: ${json.length} chars]`;
}

interface RedactCtx {
  seen: WeakSet<object>;
  memo: WeakMap<object, unknown>;
  nodes: { n: number };
  markers: { n: number };
  depth: number;
}

function newRedactCtx(): RedactCtx {
  return {
    seen: new WeakSet(),
    memo: new WeakMap(),
    nodes: { n: 0 },
    markers: { n: 0 },
    depth: 0,
  };
}

function marker<T>(ctx: RedactCtx, text: string): T {
  ctx.markers.n++;
  return text as unknown as T;
}

function isPlainObjectOrArray(value: unknown): boolean {
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isAxiosLikeError(err: unknown): err is Error & {
  isAxiosError?: boolean;
  config?: Record<string, unknown>;
  response?: Record<string, unknown>;
} {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as Record<string, unknown>;
  if (e.isAxiosError === true) return true;
  return 'config' in e && 'response' in e;
}

const CREDENTIAL_QUERY_PARAMS: ReadonlySet<string> = new Set(
  [
    'key',
    'sig',
    'signature',
    'auth',
    'hapikey',
    'apikey',
    'api_key',
    'apisecret',
    'access_token',
    'accesstoken',
    'refresh_token',
    'id_token',
    'token',
    'session_token',
    'sessiontoken',
    'password',
    'secret',
    'client_secret',
    'x-amz-signature',
    'x-goog-api-key',
  ].map(normalizeKey),
);

function isCredentialQueryParam(name: string): boolean {
  return (
    isSensitiveKey(name) || CREDENTIAL_QUERY_PARAMS.has(normalizeKey(name))
  );
}

function sanitizeUrl(url: string): string {
  let parsed: URL | undefined;
  let relative = false;
  try {
    parsed = new URL(url);
  } catch {
    try {
      parsed = new URL(url, 'http://url.invalid');
      relative = true;
    } catch {
      parsed = undefined;
    }
  }
  if (!parsed) {
    const q = url.indexOf('?');
    return q === -1 ? url : `${url.slice(0, q)}?${REDACTED}`;
  }
  parsed.username = '';
  parsed.password = '';
  for (const name of [...parsed.searchParams.keys()]) {
    if (isCredentialQueryParam(name)) parsed.searchParams.set(name, REDACTED);
  }
  return relative
    ? `${parsed.pathname}${parsed.search}${parsed.hash}`
    : parsed.toString();
}

function isRedisCommand(value: unknown): value is { name: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'args' in value &&
    'name' in value &&
    typeof value.name === 'string'
  );
}

function isForeignError(value: unknown): value is Error {
  return (
    typeof value === 'object' &&
    value !== null &&
    !isPlainObjectOrArray(value) &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

function redactDeep<T>(value: T, ctx: RedactCtx = newRedactCtx()): T {
  if (Array.isArray(value)) {
    const arr = value as unknown as object;
    if (ctx.memo.has(arr)) return ctx.memo.get(arr) as T;
    if (ctx.depth >= MAX_REDACT_DEPTH) return marker(ctx, TRUNCATED_DEPTH);
    if (ctx.seen.has(arr)) return marker(ctx, CIRCULAR);
    if (ctx.nodes.n++ >= MAX_REDACT_NODES) return marker(ctx, TRUNCATED_NODES);
    ctx.seen.add(arr);
    const childCtx: RedactCtx = { ...ctx, depth: ctx.depth + 1 };
    const markersBefore = ctx.markers.n;
    const out = value.map((item: unknown) =>
      ctx.nodes.n++ >= MAX_REDACT_NODES
        ? marker<unknown>(ctx, TRUNCATED_NODES)
        : redactDeep(item, childCtx),
    );
    ctx.seen.delete(arr);
    if (ctx.markers.n === markersBefore) ctx.memo.set(arr, out);
    return out as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    if (value instanceof Error) {
      return projectError(value, ctx) as T;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return value;
    }
    const obj = value as object;
    if (ctx.memo.has(obj)) return ctx.memo.get(obj) as T;
    if (ctx.depth >= MAX_REDACT_DEPTH) return marker(ctx, TRUNCATED_DEPTH);
    if (ctx.seen.has(obj)) return marker(ctx, CIRCULAR);
    if (ctx.nodes.n++ >= MAX_REDACT_NODES) return marker(ctx, TRUNCATED_NODES);
    ctx.seen.add(obj);
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const childCtx: RedactCtx = { ...ctx, depth: ctx.depth + 1 };
    const markersBefore = ctx.markers.n;
    for (const key of Object.keys(source)) {
      if (isSensitiveKey(key)) {
        out[key] = REDACTED;
      } else if (ctx.nodes.n++ >= MAX_REDACT_NODES) {
        out[key] = marker(ctx, TRUNCATED_NODES);
      } else {
        try {
          out[key] = redactDeep(source[key], childCtx);
        } catch {
          out[key] = marker(ctx, THREW_ON_ACCESS);
        }
      }
    }
    ctx.seen.delete(obj);
    if (ctx.markers.n === markersBefore) ctx.memo.set(obj, out);
    return out as unknown as T;
  }
  return value;
}

function scrubAxiosError(
  err: Error & {
    config?: Record<string, unknown>;
    response?: Record<string, unknown>;
  },
  ctx: RedactCtx,
): Record<string, unknown> {
  const base = pino.stdSerializers.err(err) as Record<string, unknown>;
  delete base.config;
  delete base.response;
  delete base.request;

  const config = err.config;
  if (config && typeof config === 'object') {
    const safeConfig: Record<string, unknown> = {};
    if (typeof config.url === 'string')
      safeConfig.url = sanitizeUrl(config.url);
    if (typeof config.method === 'string') safeConfig.method = config.method;
    if (config.headers && typeof config.headers === 'object') {
      const plainHeaders: Record<string, unknown> = {
        ...(config.headers as Record<string, unknown>),
      };
      for (const key of Object.keys(plainHeaders)) {
        if (isSensitiveKey(key)) plainHeaders[key] = REDACTED;
      }
      safeConfig.headers = redactDeep(plainHeaders, ctx);
    }
    base.config = safeConfig;
  }

  const response = err.response;
  if (response && typeof response === 'object') {
    const safeResponse: Record<string, unknown> = {};
    if ('status' in response) safeResponse.status = response.status;
    if ('statusText' in response) safeResponse.statusText = response.statusText;
    if ('data' in response) {
      const data = response.data;
      if (typeof data === 'string') {
        safeResponse.data = REDACTED;
      } else if (
        data !== null &&
        typeof data === 'object' &&
        !isPlainObjectOrArray(data)
      ) {
        safeResponse.data = REDACTED;
      } else {
        safeResponse.data = boundResponseData(redactDeep(data, ctx));
      }
    }
    base.response = safeResponse;
  }

  return base;
}

function projectError(err: Error, ctx: RedactCtx): unknown {
  if (ctx.depth >= MAX_REDACT_DEPTH)
    return { type: err.name, message: marker(ctx, TRUNCATED_DEPTH) };
  if (ctx.seen.has(err))
    return { type: err.name, message: marker(ctx, CIRCULAR) };
  ctx.seen.add(err);
  const childCtx: RedactCtx = { ...ctx, depth: ctx.depth + 1 };

  const isAxios = isAxiosLikeError(err);
  const serialized: Record<string, unknown> = isAxios
    ? scrubAxiosError(err, childCtx)
    : {
        ...(pino.stdSerializers.err(err) as Record<string, unknown>),
      };

  const live = err as unknown as Record<string, unknown>;
  for (const key of Object.keys(serialized)) {
    if (key === 'type' || key === 'message' || key === 'stack') continue;
    if (isAxios && (key === 'config' || key === 'response')) continue;

    if (key === 'aggregateErrors' && Array.isArray(live.errors)) {
      serialized[key] = (live.errors as unknown[]).map((e) =>
        e instanceof Error
          ? projectError(e, childCtx)
          : redactDeep(e, childCtx),
      );
      continue;
    }

    const liveVal = live[key];
    const databaseField = safeDatabaseField(live, key);
    if (key === 'command' && isRedisCommand(liveVal)) {
      serialized[key] = { name: liveVal.name };
    } else if (
      (key === 'input' || key === 'base') &&
      live.code === 'ERR_INVALID_URL'
    ) {
      serialized[key] =
        `${typeof liveVal === 'string' ? (/^[a-z][a-z\d+.-]*:\/\//i.exec(liveVal)?.[0] ?? '') : ''}${REDACTED}`;
    } else if (databaseField) {
      serialized[key] = databaseField.value;
    } else if (liveVal instanceof Error || isForeignError(liveVal)) {
      serialized[key] = projectError(liveVal, childCtx);
    } else if (isSensitiveKey(key)) {
      serialized[key] = REDACTED;
    } else {
      serialized[key] = redactDeep(liveVal, childCtx);
    }
  }

  if (typeof serialized.message === 'string') {
    serialized.message = withSafeMessages(serialized.message, err);
  }
  if (typeof serialized.stack === 'string') {
    serialized.stack = capStack(withSafeMessages(serialized.stack, err));
  }
  ctx.seen.delete(err);
  return serialized;
}

function safeShallowCopy(
  source: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return { meta: THREW_ON_ACCESS };
  }
  for (const key of keys) {
    try {
      out[key] = source[key];
    } catch {
      out[key] = THREW_ON_ACCESS;
    }
  }
  return out;
}

function renameReservedKeys(
  meta: Record<string, unknown>,
): Record<string, unknown> {
  for (const key of RESERVED_BINDING_KEYS) {
    if (key in meta) {
      meta[`meta_${key}`] = meta[key];
      delete meta[key];
    }
  }
  return meta;
}

function messageToString(message: unknown): string {
  if (typeof message === 'string') return message;
  if (message instanceof Error) return safeErrorMessage(message);
  if (message !== null && typeof message === 'object') {
    const safe = redactDeep(message);
    try {
      return JSON.stringify(safe);
    } catch {
      return '[unserializable object]';
    }
  }
  return String(message);
}

function shouldUsePretty(
  options: Pick<EvalLoggerOptions, 'destination' | 'pretty'>,
): boolean {
  if (options.destination) return false;
  if (options.pretty !== undefined) return options.pretty;
  const env = process.env.NODE_ENV;
  const inTest = env === 'test' || process.env.JEST_WORKER_ID !== undefined;
  const isDev = env === 'development' || env === undefined;
  return isDev && !inTest;
}

function buildPino(options: EvalLoggerOptions): PinoLogger {
  const isProd = process.env.NODE_ENV === 'production';
  const usePretty = shouldUsePretty(options);
  const level: EvalLogLevel = options.level ?? (isProd ? 'info' : 'debug');

  const pinoOptions: LoggerOptions = {
    level,
    base: { service: options.service },
    formatters: {
      level: (label: string) => ({ level: label }),
      log: (obj: Record<string, unknown>) => {
        try {
          if (obj.err instanceof Error) {
            const { err, ...rest } = obj;
            const redacted = redactDeep(rest);
            redacted.err = err;
            return redacted;
          }
          return redactDeep(obj);
        } catch {
          return {
            redactionFailure: '[Threw during redaction — meta dropped]',
          };
        }
      },
    },
    serializers: {
      err: (err: NodeJS.ErrnoException) =>
        err instanceof Error ? projectError(err, newRedactCtx()) : err,
    },
  };

  if (usePretty) {
    pinoOptions.transport = {
      target: 'pino-pretty',
      options: {
        colorize: true,
        messageFormat: '{service}/{context} {msg}',
        ignore: 'pid,hostname,service,context',
      },
    };
    return pino(pinoOptions);
  }

  return options.destination
    ? pino(pinoOptions, options.destination)
    : pino(pinoOptions);
}

/**
 * Self-contained structured Pino logger implementing NestJS's LoggerService.
 * Redacts credential-shaped keys and scrubs database error parameters/details.
 */
export class EvalLogger implements LoggerService {
  readonly service: string;
  private readonly _pino: PinoLogger;

  constructor(options: EvalLoggerOptions, _pinoOverride?: PinoLogger) {
    if (typeof options.service !== 'string' || options.service.trim() === '') {
      throw new Error('EvalLogger requires a non-empty `service` name');
    }
    this.service = options.service;
    this._pino = _pinoOverride ?? buildPino(options);
  }

  private _resolve(contextOrMeta?: string | LogContext): {
    context?: string;
    meta: Record<string, unknown>;
  } {
    if (typeof contextOrMeta === 'string') {
      return { context: contextOrMeta, meta: {} };
    }
    return { context: undefined, meta: contextOrMeta ?? {} };
  }

  private _bindings(
    context?: string,
    meta?: Record<string, unknown>,
  ): Record<string, unknown> {
    const out = renameReservedKeys(safeShallowCopy(meta ?? {}));
    if (context) out.context = context;
    return out;
  }

  private _emit(
    level: 'info' | 'warn' | 'debug' | 'trace' | 'fatal',
    message: unknown,
    contextOrMeta?: string | LogContext | Error,
    nestContext?: string,
  ): void {
    if (!this._pino.isLevelEnabled(level)) return;
    if (contextOrMeta instanceof Error) {
      this._pino[level](
        this._bindings(nestContext, { err: contextOrMeta }),
        messageToString(message),
      );
      return;
    }
    const { context, meta } = this._resolve(contextOrMeta);
    this._pino[level](
      this._bindings(context ?? nestContext, meta),
      messageToString(message),
    );
  }

  log(
    message: unknown,
    contextOrMeta?: string | LogContext,
    nestContext?: string,
  ): void {
    this._emit('info', message, contextOrMeta, nestContext);
  }

  warn(
    message: unknown,
    contextOrMeta?: string | LogContext,
    nestContext?: string,
  ): void {
    this._emit('warn', message, contextOrMeta, nestContext);
  }

  error(
    message: unknown,
    errorOrMeta?: Error | string | LogContext,
    contextOrMeta?: string | LogContext,
  ): void {
    if (!this._pino.isLevelEnabled('error')) return;
    const { context, meta } = this._resolve(contextOrMeta);
    let extra: Record<string, unknown> = this._bindings(context, meta);

    if (errorOrMeta instanceof Error) {
      extra = { ...extra, err: errorOrMeta };
    } else if (typeof errorOrMeta === 'string') {
      if (errorOrMeta) extra = { ...extra, stack: capStack(errorOrMeta) };
    } else if (errorOrMeta && typeof errorOrMeta === 'object') {
      extra = {
        ...extra,
        ...renameReservedKeys(safeShallowCopy(errorOrMeta)),
      };
    }

    if (message instanceof Error && !('err' in extra)) {
      extra = { ...extra, err: message };
    }

    this._pino.error(extra, messageToString(message));
  }

  debug(
    message: unknown,
    contextOrMeta?: string | LogContext,
    nestContext?: string,
  ): void {
    this._emit('debug', message, contextOrMeta, nestContext);
  }

  verbose(
    message: unknown,
    contextOrMeta?: string | LogContext,
    nestContext?: string,
  ): void {
    this._emit('trace', message, contextOrMeta, nestContext);
  }

  fatal(
    message: unknown,
    contextOrMeta?: string | LogContext,
    nestContext?: string,
  ): void {
    this._emit('fatal', message, contextOrMeta, nestContext);
  }

  setLogLevels(levels: LogLevel[]): void {
    if (levels.length === 0) {
      this._pino.level = 'silent';
      return;
    }
    const pinoLevels = levels
      .map((l) => NESTJS_TO_PINO[l])
      .filter((l): l is EvalLogLevel => Boolean(l));
    const minLevel = LEVEL_ORDER.find((l) => pinoLevels.includes(l)) ?? 'info';
    this._pino.level = minLevel;
  }
}
