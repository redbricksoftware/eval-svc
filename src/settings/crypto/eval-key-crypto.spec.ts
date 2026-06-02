import {
  encryptKey,
  encryptKeyForStorage,
  decryptKey,
  assertEvalEncryptionKey,
  isEncrypted,
} from './eval-key-crypto.js';

describe('eval-key-crypto', () => {
  const original = process.env.EVAL_ENCRYPTION_KEY;

  beforeEach(() => {
    process.env.EVAL_ENCRYPTION_KEY = '0'.repeat(64); // 32 bytes hex
  });

  afterAll(() => {
    if (original === undefined) delete process.env.EVAL_ENCRYPTION_KEY;
    else process.env.EVAL_ENCRYPTION_KEY = original;
  });

  it('round-trips a value', () => {
    const enc = encryptKey('sk-ant-secret');
    expect(enc).not.toContain('sk-ant-secret');
    expect(decryptKey(enc)).toBe('sk-ant-secret');
  });

  it('produces a distinct ciphertext per call (random IV)', () => {
    expect(encryptKey('same')).not.toBe(encryptKey('same'));
  });

  it('rejects a tampered ciphertext (GCM auth tag)', () => {
    const enc = encryptKey('sk-ant-secret');
    const [iv, tag] = enc.split(':');
    const tampered = [iv, tag, Buffer.from('zzzz').toString('base64')].join(
      ':',
    );
    expect(() => decryptKey(tampered)).toThrow();
  });

  it('throws on malformed (non iv:tag:ct) input', () => {
    expect(() => decryptKey('not-encrypted')).toThrow(/malformed/);
  });

  it('throws when EVAL_ENCRYPTION_KEY is unset', () => {
    delete process.env.EVAL_ENCRYPTION_KEY;
    expect(() => encryptKey('x')).toThrow(/EVAL_ENCRYPTION_KEY/);
    expect(() => assertEvalEncryptionKey()).toThrow(/EVAL_ENCRYPTION_KEY/);
  });

  it('throws when EVAL_ENCRYPTION_KEY is the wrong length', () => {
    process.env.EVAL_ENCRYPTION_KEY = 'abc';
    expect(() => encryptKey('x')).toThrow(/EVAL_ENCRYPTION_KEY/);
  });

  // M15: a 64-char value that is the right LENGTH but contains non-hex
  // characters must be rejected. Without the content check,
  // Buffer.from(badHex, 'hex') truncates at the first invalid pair and yields a
  // short, weakened key.
  it('rejects a 64-char key that is not valid hex (M15)', () => {
    process.env.EVAL_ENCRYPTION_KEY = 'z'.repeat(64); // length 64, not hex
    expect(() => encryptKey('x')).toThrow(/EVAL_ENCRYPTION_KEY/);
    expect(() => assertEvalEncryptionKey()).toThrow(/EVAL_ENCRYPTION_KEY/);

    // Mixed valid+invalid (the dangerous case: passes a naive length check).
    process.env.EVAL_ENCRYPTION_KEY = 'gg' + '0'.repeat(62);
    expect(() => assertEvalEncryptionKey()).toThrow(/EVAL_ENCRYPTION_KEY/);
  });

  it('accepts a valid 64-char hex key (mixed case)', () => {
    process.env.EVAL_ENCRYPTION_KEY = 'AbCdEf' + '0'.repeat(58);
    expect(() => assertEvalEncryptionKey()).not.toThrow();
  });

  describe('encryptKeyForStorage (N5 — shared by service + seeder)', () => {
    it('passes null through unchanged', () => {
      expect(encryptKeyForStorage(null)).toBeNull();
    });

    it('passes empty string through unchanged', () => {
      expect(encryptKeyForStorage('')).toBe('');
    });

    it('encrypts a real value to a decryptable envelope', () => {
      const stored = encryptKeyForStorage('sk-ant-secret');
      expect(stored).not.toBeNull();
      expect(stored).not.toContain('sk-ant-secret');
      expect(isEncrypted(stored!)).toBe(true);
      expect(decryptKey(stored!)).toBe('sk-ant-secret');
    });
  });

  describe('isEncrypted strict envelope detection (H18)', () => {
    it('returns true for a real ciphertext envelope', () => {
      expect(isEncrypted(encryptKey('sk-secret'))).toBe(true);
    });

    it('returns false for plaintext with two colons (the misclassification bug)', () => {
      // The old colon-count heuristic flagged this as encrypted; the strict
      // check sees that segment-1 is not a 12-byte IV.
      expect(isEncrypted('host:port:value')).toBe(false);
    });

    it('returns false for plaintext with no colons', () => {
      expect(isEncrypted('sk-ant-plaintextkey')).toBe(false);
    });

    it('returns false when the IV segment is not 12 bytes', () => {
      const real = encryptKey('x');
      const [, tag, ct] = real.split(':');
      // Replace IV with an 8-byte base64 value.
      const badIv = Buffer.alloc(8).toString('base64');
      expect(isEncrypted([badIv, tag, ct].join(':'))).toBe(false);
    });

    it('returns false when the tag segment is not 16 bytes', () => {
      const real = encryptKey('x');
      const [iv, , ct] = real.split(':');
      const badTag = Buffer.alloc(8).toString('base64');
      expect(isEncrypted([iv, badTag, ct].join(':'))).toBe(false);
    });
  });
});
