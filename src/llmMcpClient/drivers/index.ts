import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import type { LLMDriver } from '../types.js';
import { AnthropicDriver } from './anthropic.driver.js';
import { GeminiDriver } from './gemini.driver.js';
import { OllamaDriver } from './ollama.driver.js';
import { OpenAIDriver } from './openai.driver.js';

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

export { MockLLMDriver } from './mock.driver.js';
export { AnthropicDriver } from './anthropic.driver.js';
export { OpenAIDriver } from './openai.driver.js';
export { GeminiDriver } from './gemini.driver.js';
export { OllamaDriver } from './ollama.driver.js';
