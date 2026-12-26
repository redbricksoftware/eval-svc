export const REDACTED = '[REDACTED]';

/**
 * Explicit opt-in symbol allowing a tool return object to pass through ONLY
 * the named top-level fields (`'plaintext'` or `'webhookToken'`) without
 * redaction for one-time secret issuance/rotation responses.
 */
export const ALLOW_ONE_TIME_PLAINTEXT = Symbol('ALLOW_ONE_TIME_PLAINTEXT');

const EXACT_SECRET_KEYS: ReadonlySet<string> = new Set([
  'anthropicapikey',
  'openaiapikey',
  'geminiapikey',
  'apikey',
  'authsecret',
  'webhooksecret',
  'webhooktoken',
  'webhooktokenhash',
  'authorization',
  'cookie',
  'setcookie',
  'encryptionkey',
  'bearertoken',
  'sessiontoken',
  'idtoken',
  'secret',
  'password',
  'privatekey',
  'keyhash',
  'keydigest',
  'accesstoken',
  'refreshtoken',
  'plaintext',
  'token',
]);

const SECRET_SUFFIXES: readonly string[] = [
  'apikey',
  'secret',
  'password',
  'privatekey',
  'keyhash',
  'keydigest',
  'accesstoken',
  'refreshtoken',
  'webhooktoken',
  'webhooktokenhash',
  'encryptionkey',
  'bearertoken',
  'sessiontoken',
  'idtoken',
];

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\beval_mcp_[A-Za-z0-9_-]+/g,
  /\beval_wh_[0-9a-fA-F]{32,}/g,
  /\btok_admin_[A-Za-z0-9_-]+/g,
  /\btok_live_[A-Za-z0-9_-]+/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\bBearer\s+[^\s"',}]+/gi,
];

const ALLOWED_ONE_TIME_FIELDS: ReadonlySet<string> = new Set([
  'plaintext',
  'webhookToken',
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_.\s]/g, '');
}

function isSecretFieldName(key: string): boolean {
  const normalized = normalizeKey(key);
  if (EXACT_SECRET_KEYS.has(normalized)) {
    return true;
  }
  return SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

export function redactTokenPatterns(text: string): string {
  let result = text;
  for (const pattern of TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, (match) => {
      if (match.toLowerCase().startsWith('bearer ')) {
        return `Bearer ${REDACTED}`;
      }
      if (match.toLowerCase().startsWith('basic ')) {
        return `Basic ${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function redactUrl(url: URL): string {
  const safe = new URL(url.toString());
  if (safe.username) safe.username = REDACTED;
  if (safe.password) safe.password = REDACTED;
  if (safe.search) safe.search = `?${REDACTED}`;
  return redactTokenPatterns(safe.toString());
}

function sanitizeInternal(
  value: unknown,
  seen: WeakSet<object>,
  topLevelAllow: ReadonlySet<string> | null,
): unknown {
  if (typeof value === 'string') {
    return redactTokenPatterns(value);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return value;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof URL) {
    return redactUrl(value);
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (
    Buffer.isBuffer(value) ||
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer
  ) {
    return '[Binary]';
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeInternal(item, seen, null));
    }
    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactTokenPatterns(value.message),
      };
    }
    if (value instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of value.entries()) {
        const keyStr = typeof k === 'string' ? k : String(k);
        out[keyStr] = isSecretFieldName(keyStr)
          ? REDACTED
          : sanitizeInternal(v, seen, null);
      }
      return out;
    }
    if (value instanceof Set) {
      return [...value].map((item) => sanitizeInternal(item, seen, null));
    }

    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      let entry: unknown;
      try {
        entry = (value as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      if (
        topLevelAllow?.has(key) &&
        ALLOWED_ONE_TIME_FIELDS.has(key) &&
        typeof entry === 'string'
      ) {
        out[key] = entry;
      } else if (isSecretFieldName(key)) {
        out[key] = REDACTED;
      } else {
        out[key] = sanitizeInternal(entry, seen, null);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeMcpOutput<T>(value: T): T {
  let allowFields: ReadonlySet<string> | null = null;
  if (isPlainObject(value)) {
    const rawAllow = (value as Record<PropertyKey, unknown>)[
      ALLOW_ONE_TIME_PLAINTEXT
    ];
    if (Array.isArray(rawAllow)) {
      const valid = rawAllow.filter(
        (field): field is string =>
          typeof field === 'string' && ALLOWED_ONE_TIME_FIELDS.has(field),
      );
      if (valid.length > 0) {
        allowFields = new Set(valid);
      }
    }
  }
  return sanitizeInternal(value, new WeakSet<object>(), allowFields) as T;
}

export function withOneTimePlaintext<T extends Record<string, unknown>>(
  obj: T,
  field: 'plaintext' | 'webhookToken',
): T {
  Object.defineProperty(obj, ALLOW_ONE_TIME_PLAINTEXT, {
    value: [field],
    enumerable: false,
    configurable: true,
  });
  return obj;
}
