import { Injectable, Logger } from '@nestjs/common';
import { assertOllamaUrlSafe } from './ollama-ssrf.guard.js';

export interface OllamaModel {
  modelId: string;
  sizeBytes: number;
  family: string | null;
  modifiedAt: string;
}

@Injectable()
export class OllamaDiscoveryService {
  private readonly log = new Logger(OllamaDiscoveryService.name);
  private cache: OllamaModel[] = [];
  private lastReachable = false;

  constructor(
    private readonly baseUrl: string = process.env.OLLAMA_BASE_URL ??
      'http://localhost:11434',
  ) {}

  async refresh(): Promise<OllamaModel[]> {
    try {
      await assertOllamaUrlSafe(this.baseUrl);
      const r = await fetch(`${this.baseUrl}/api/tags`);
      if (!r.ok) {
        this.lastReachable = false;
        return this.cache;
      }
      const body = (await r.json()) as {
        models?: Array<{
          name: string;
          size: number;
          modified_at: string;
          details?: { family?: string };
        }>;
      };
      const next = (body.models ?? []).map((m) => ({
        modelId: m.name,
        sizeBytes: m.size,
        family: m.details?.family ?? null,
        modifiedAt: m.modified_at,
      }));
      this.cache = next;
      this.lastReachable = true;
      return next;
    } catch (e) {
      this.log.warn(
        `Ollama discovery failed at ${this.baseUrl}: ${(e as Error).message}`,
      );
      this.lastReachable = false;
      return this.cache;
    }
  }

  snapshot(): OllamaModel[] {
    return this.cache;
  }

  reachable(): boolean {
    return this.lastReachable;
  }
}
