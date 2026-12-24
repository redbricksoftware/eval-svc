import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { defaultDriverRegistry, DriverRegistry } from './index.js';
import { MockLLMDriver } from './mock.driver.js';

describe('DriverRegistry', () => {
  it('returns the right driver per provider', () => {
    const r = defaultDriverRegistry();
    expect(r.get(EvalProviderENUM.ANTHROPIC).provider).toBe(
      EvalProviderENUM.ANTHROPIC,
    );
    expect(r.get(EvalProviderENUM.OPENAI).provider).toBe(
      EvalProviderENUM.OPENAI,
    );
    expect(r.get(EvalProviderENUM.GEMINI).provider).toBe(
      EvalProviderENUM.GEMINI,
    );
    expect(r.get(EvalProviderENUM.OLLAMA).provider).toBe(
      EvalProviderENUM.OLLAMA,
    );
  });

  it('lets tests override a slot with a Mock', () => {
    const r = new DriverRegistry();
    const mock = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    r.register(EvalProviderENUM.ANTHROPIC, mock);
    expect(r.get(EvalProviderENUM.ANTHROPIC)).toBe(mock);
  });

  it('throws on unknown provider', () => {
    const r = new DriverRegistry();
    expect(() => r.get('NOPE' as EvalProviderENUM)).toThrow(/no driver/i);
  });
});
