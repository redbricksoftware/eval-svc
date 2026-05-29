import {
  encryptKey,
  decryptKey,
  assertEvalEncryptionKey,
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
});
