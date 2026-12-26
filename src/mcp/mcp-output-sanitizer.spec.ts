import {
  REDACTED,
  sanitizeMcpOutput,
  withOneTimePlaintext,
} from './mcp-output-sanitizer.js';

describe('sanitizeMcpOutput', () => {
  it('redacts secret field names and token patterns while preserving benign metrics', () => {
    const input: Record<string, unknown> = {
      anthropicApiKey: 'sk-ant-1234567890abcdef',
      openaiApiKey: 'sk-proj-1234567890abcdef',
      geminiApiKey: 'AIzaSyFakeKeyValue',
      webhookSecret: 'whsec_123',
      webhookToken: 'eval_wh_123',
      keyHash: 'scrypt:abc:def',
      keyDigest: 'deadbeef',
      accessToken: 'abc',
      refreshToken: 'def',
      plaintext: 'eval_mcp_abcdef123456_secretval',
      nested: {
        message:
          'Leak eval_mcp_abcdef123456_secretval and tok_admin_xyz123 and tok_live_abc456 and sk-123456789012345 and Bearer my-jwt-value',
      },
      // Benign non-secret metrics must be preserved
      tokensIn: 120,
      tokensOut: 45,
      totalTokens: 165,
      maxTokens: 4096,
      hasAnthropicKey: true,
      hasOpenaiKey: false,
      hasGeminiKey: true,
      webhookConfigured: true,
    };

    const out = sanitizeMcpOutput(input);

    expect(out.anthropicApiKey).toBe(REDACTED);
    expect(out.openaiApiKey).toBe(REDACTED);
    expect(out.geminiApiKey).toBe(REDACTED);
    expect(out.webhookSecret).toBe(REDACTED);
    expect(out.webhookToken).toBe(REDACTED);
    expect(out.keyHash).toBe(REDACTED);
    expect(out.keyDigest).toBe(REDACTED);
    expect(out.accessToken).toBe(REDACTED);
    expect(out.refreshToken).toBe(REDACTED);
    expect(out.plaintext).toBe(REDACTED);

    const nestedMsg = (out.nested as { message: string }).message;
    expect(nestedMsg).not.toContain('eval_mcp_');
    expect(nestedMsg).not.toContain('tok_admin_');
    expect(nestedMsg).not.toContain('tok_live_');
    expect(nestedMsg).not.toContain('sk-123456789012345');
    expect(nestedMsg).not.toContain('my-jwt-value');
    expect(nestedMsg).toContain(`Bearer ${REDACTED}`);

    expect(out.tokensIn).toBe(120);
    expect(out.tokensOut).toBe(45);
    expect(out.totalTokens).toBe(165);
    expect(out.maxTokens).toBe(4096);
    expect(out.hasAnthropicKey).toBe(true);
    expect(out.hasOpenaiKey).toBe(false);
    expect(out.hasGeminiKey).toBe(true);
    expect(out.webhookConfigured).toBe(true);
  });

  it('handles circular references safely', () => {
    const obj: Record<string, unknown> = { ok: true };
    obj.self = obj;
    const out = sanitizeMcpOutput(obj);
    expect(out.ok).toBe(true);
    expect(out.self).toBe('[Circular]');
  });

  it('allows explicit top-level one-time plaintext bypass strictly for the named field', () => {
    const payload = withOneTimePlaintext(
      {
        id: 'key-1',
        plaintext: 'eval_mcp_0123456789ab_onceonly',
        anthropicApiKey: 'sk-should-still-redact-123456',
        nested: { plaintext: 'should-redact-nested' },
      },
      'plaintext',
    );

    const out = sanitizeMcpOutput(payload);
    expect(out.plaintext).toBe('eval_mcp_0123456789ab_onceonly');
    expect(out.anthropicApiKey).toBe(REDACTED);
    expect(out.nested.plaintext).toBe(REDACTED);
  });

  it('redacts class instances (DTOs/entities), Error, Map, Set, Buffer, URL, and eval_wh_/AIza/Basic patterns', () => {
    class FakeTestCaseDto {
      id = 'tc-1';
      webhookTokenHash = 'hash-secret';
      systemPrompt =
        'Leak eval_wh_0123456789abcdef0123456789abcdef and AIzaSyA12345678901234567890123456789012 and Basic dXNlcjpwYXNz';
    }
    const dto = new FakeTestCaseDto();
    Object.defineProperty(dto, 'explodingGetter', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });

    const input = {
      dto,
      err: new Error('failed with Bearer secret.jwt.token'),
      map: new Map<string, unknown>([
        ['apiKey', 'secret-in-map'],
        ['note', 'tok_admin_mapsecret'],
      ]),
      set: new Set(['sk-abcdefghijklmnop', 'safe']),
      buf: Buffer.from('binary'),
      url: new URL('https://user:pass@example.com/hook?token=abc'),
    };

    const out = sanitizeMcpOutput(input) as Record<string, unknown>;
    const dtoOut = out.dto as Record<string, unknown>;
    expect(dtoOut.id).toBe('tc-1');
    expect(dtoOut.webhookTokenHash).toBe(REDACTED);
    expect(String(dtoOut.systemPrompt)).not.toContain('eval_wh_');
    expect(String(dtoOut.systemPrompt)).not.toContain('AIzaSy');
    expect(String(dtoOut.systemPrompt)).toContain(`Basic ${REDACTED}`);
    expect(dtoOut.explodingGetter).toBeUndefined();

    expect(out.err).toEqual({
      name: 'Error',
      message: `failed with Bearer ${REDACTED}`,
    });
    expect(out.map).toEqual({ apiKey: REDACTED, note: REDACTED });
    expect(out.set).toEqual([REDACTED, 'safe']);
    expect(out.buf).toBe('[Binary]');
    expect(String(out.url)).toBe(
      `https://%5BREDACTED%5D:%5BREDACTED%5D@example.com/hook?${REDACTED}`,
    );
  });
});
