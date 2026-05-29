import nock from 'nock';
import { OllamaDiscoveryService } from './ollama-discovery.service.js';

describe('OllamaDiscoveryService', () => {
  beforeAll(() => nock.disableNetConnect());
  afterAll(() => nock.enableNetConnect());
  afterEach(() => nock.cleanAll());

  it('parses /api/tags into a normalized model list', async () => {
    nock('http://localhost:11434')
      .get('/api/tags')
      .reply(200, {
        models: [
          {
            name: 'llama3.1:8b',
            size: 4_700_000_000,
            modified_at: '2026-04-01T00:00:00Z',
            details: { family: 'llama' },
          },
          {
            name: 'qwen2.5:7b',
            size: 4_400_000_000,
            modified_at: '2026-04-02T00:00:00Z',
            details: { family: 'qwen' },
          },
        ],
      });
    const svc = new OllamaDiscoveryService('http://localhost:11434');
    const models = await svc.refresh();
    expect(models).toEqual([
      {
        modelId: 'llama3.1:8b',
        sizeBytes: 4_700_000_000,
        family: 'llama',
        modifiedAt: '2026-04-01T00:00:00Z',
      },
      {
        modelId: 'qwen2.5:7b',
        sizeBytes: 4_400_000_000,
        family: 'qwen',
        modifiedAt: '2026-04-02T00:00:00Z',
      },
    ]);
    expect(svc.snapshot()).toEqual(models);
  });

  it('returns empty + reachable=false when Ollama is down', async () => {
    nock('http://localhost:11434')
      .get('/api/tags')
      .replyWithError('ECONNREFUSED');
    const svc = new OllamaDiscoveryService('http://localhost:11434');
    const models = await svc.refresh();
    expect(models).toEqual([]);
    expect(svc.reachable()).toBe(false);
  });

  it('does not fetch and stays unreachable when baseUrl is a blocked metadata IP (prod)', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // No nock interceptor: the SSRF guard must reject before any fetch, so
      // refresh returns the (empty) cache and marks the service unreachable.
      const svc = new OllamaDiscoveryService('http://169.254.169.254');
      const models = await svc.refresh();
      expect(models).toEqual([]);
      expect(svc.reachable()).toBe(false);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });

  it('snapshot returns the last-known list even when refresh fails', async () => {
    nock('http://localhost:11434')
      .get('/api/tags')
      .reply(200, {
        models: [
          { name: 'm1', size: 1, modified_at: 't', details: { family: 'f' } },
        ],
      });
    const svc = new OllamaDiscoveryService('http://localhost:11434');
    await svc.refresh();
    nock.cleanAll();
    nock('http://localhost:11434').get('/api/tags').replyWithError('boom');
    await svc.refresh();
    expect(svc.snapshot()).toHaveLength(1);
    expect(svc.reachable()).toBe(false);
  });
});
