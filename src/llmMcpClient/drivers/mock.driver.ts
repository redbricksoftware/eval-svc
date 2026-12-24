import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import type {
  DriverFinishReason,
  DriverInvokeOpts,
  DriverResult,
  LLMDriver,
} from '../types.js';
import { DriverError } from '../errors.js';

export interface MockResponseSpec {
  toolCalls: Array<{
    name: string;
    args: Record<string, unknown>;
    malformed?: boolean;
  }>;
  textContent?: string | null;
  tokens?: { in: number; out: number; cached?: number };
  latencyMs?: number;
  rawResponse?: unknown;
  /** Defaults to 'stop' (a complete answer) when unset. */
  finishReason?: DriverFinishReason;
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

  // Not `async` (no await); returns/rejects Promises directly so the mock
  // mirrors a real LLMDriver, which rejects rather than throwing synchronously.
  invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    this.invocations.push(opts);
    const next = this.queue.shift();
    if (!next) {
      return Promise.reject(new Error('MockLLMDriver: no response queued'));
    }
    if (next.kind === 'error') return Promise.reject(next.err);
    const s = next.spec;
    return Promise.resolve({
      rawResponse: s.rawResponse ?? { mocked: true, toolCalls: s.toolCalls },
      toolCalls: s.toolCalls,
      textContent: s.textContent ?? null,
      tokens: s.tokens ?? { in: 0, out: 0 },
      latencyMs: s.latencyMs ?? 0,
      finishReason: s.finishReason ?? 'stop',
    });
  }
}
