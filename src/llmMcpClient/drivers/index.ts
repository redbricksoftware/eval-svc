import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import type { LLMDriver } from '../types';
import { AnthropicDriver } from './anthropic.driver';
import { GeminiDriver } from './gemini.driver';
import { OllamaDriver } from './ollama.driver';
import { OpenAIDriver } from './openai.driver';

export class DriverRegistry {
  private map = new Map<EvalProviderENUM, LLMDriver>();

  register(provider: EvalProviderENUM, driver: LLMDriver): void {
    this.map.set(provider, driver);
  }

  get(provider: EvalProviderENUM): LLMDriver {
    const d = this.map.get(provider);
    if (!d) throw new Error(`no driver registered for provider ${provider}`);
    return d;
  }

  has(provider: EvalProviderENUM): boolean {
    return this.map.has(provider);
  }
}

export function defaultDriverRegistry(): DriverRegistry {
  const r = new DriverRegistry();
  r.register(EvalProviderENUM.ANTHROPIC, new AnthropicDriver());
  r.register(EvalProviderENUM.OPENAI, new OpenAIDriver());
  r.register(EvalProviderENUM.GEMINI, new GeminiDriver());
  r.register(EvalProviderENUM.OLLAMA, new OllamaDriver());
  return r;
}

export { MockLLMDriver } from './mock.driver';
export { AnthropicDriver } from './anthropic.driver';
export { OpenAIDriver } from './openai.driver';
export { GeminiDriver } from './gemini.driver';
export { OllamaDriver } from './ollama.driver';
