import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { CatalogService } from './catalog.service';

function makeConfig(overrides: Record<string, string | undefined> = {}) {
  return {
    get: (key: string) => overrides[key],
  };
}

describe('CatalogService', () => {
  it('returns all 4 providers', async () => {
    const service = new CatalogService(
      makeConfig({ ANTHROPIC_API_KEY: 'sk-test' }) as never,
    );
    const catalog = await service.getCatalog();
    const providers = catalog.providers.map((p) => p.provider);
    expect(providers).toContain(EvalProviderENUM.ANTHROPIC);
    expect(providers).toContain(EvalProviderENUM.OPENAI);
    expect(providers).toContain(EvalProviderENUM.GEMINI);
    expect(providers).toContain(EvalProviderENUM.OLLAMA);
  });

  it('marks Anthropic as configured when API key is set', async () => {
    const service = new CatalogService(
      makeConfig({ ANTHROPIC_API_KEY: 'sk-test' }) as never,
    );
    const catalog = await service.getCatalog();
    const anthropic = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.ANTHROPIC,
    )!;
    expect(anthropic.configured).toBe(true);
  });

  it('marks Anthropic as not configured when key is missing', async () => {
    const service = new CatalogService(makeConfig({}) as never);
    const catalog = await service.getCatalog();
    const anthropic = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.ANTHROPIC,
    )!;
    expect(anthropic.configured).toBe(false);
  });

  it('returns static models for cloud providers', async () => {
    const service = new CatalogService(makeConfig({}) as never);
    const catalog = await service.getCatalog();
    const anthropic = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.ANTHROPIC,
    )!;
    expect(anthropic.models.length).toBeGreaterThan(0);
    expect(anthropic.models[0].modelId).toBeTruthy();
  });

  it('ollama not configured when OLLAMA_BASE_URL not set', async () => {
    const service = new CatalogService(makeConfig({}) as never);
    const catalog = await service.getCatalog();
    const ollama = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.OLLAMA,
    )!;
    expect(ollama.configured).toBe(false);
    expect(ollama.models).toHaveLength(0);
  });
});
