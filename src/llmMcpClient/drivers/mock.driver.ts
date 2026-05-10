import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types';
import { DriverError } from '../errors';

export interface MockResponseSpec {
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  textContent?: string | null;
  tokens?: { in: number; out: number; cached?: number };
  latencyMs?: number;
  rawResponse?: unknown;
}

type Queued =
  | { kind: 'response'; spec: MockResponseSpec }
  | { kind: 'error'; err: DriverError };

export class MockLLMDriver implements LLMDriver {
  private queue: Queued[] = [];
  readonly invocations: DriverInvokeOpts[] = [];

  constructor(public readonly provider: EvalProviderENUM) {}

  queueResponse(spec: MockResponseSpec): this {
    this.queue.push({ kind: 'response', spec });
    return this;
  }

  queueError(err: DriverError): this {
    this.queue.push({ kind: 'error', err });
    return this;
  }

  reset(): void {
    this.queue.length = 0;
    this.invocations.length = 0;
  }

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    this.invocations.push(opts);
    const next = this.queue.shift();
    if (!next) throw new Error('MockLLMDriver: no response queued');
    if (next.kind === 'error') throw next.err;
    const s = next.spec;
    return {
      rawResponse: s.rawResponse ?? { mocked: true, toolCalls: s.toolCalls },
      toolCalls: s.toolCalls,
      textContent: s.textContent ?? null,
      tokens: s.tokens ?? { in: 0, out: 0 },
      latencyMs: s.latencyMs ?? 0,
    };
  }
}
