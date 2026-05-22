import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';

// Main queue names
export const EVAL_CELL_QUEUE = 'eval:cell';
export const EVAL_RUN_FINALIZE_QUEUE = 'eval:run-finalize';

/**
 * Per-provider sub-queue names (spec §10 — per-provider rate limits).
 * Each sub-queue carries its own BullMQ `limiter` config:
 *   Anthropic: 50 req/min
 *   OpenAI:    50 req/min
 *   Gemini:    60 req/min
 *   Ollama:    unlimited (no limiter)
 */
export const EVAL_CELL_QUEUE_ANTHROPIC = 'eval:cell:anthropic';
export const EVAL_CELL_QUEUE_OPENAI = 'eval:cell:openai';
export const EVAL_CELL_QUEUE_GEMINI = 'eval:cell:gemini';
export const EVAL_CELL_QUEUE_OLLAMA = 'eval:cell:ollama';

/** Maps provider enum to the sub-queue name. */
export const PROVIDER_QUEUE_NAME: Record<EvalProviderENUM, string> = {
  [EvalProviderENUM.ANTHROPIC]: EVAL_CELL_QUEUE_ANTHROPIC,
  [EvalProviderENUM.OPENAI]: EVAL_CELL_QUEUE_OPENAI,
  [EvalProviderENUM.GEMINI]: EVAL_CELL_QUEUE_GEMINI,
  [EvalProviderENUM.OLLAMA]: EVAL_CELL_QUEUE_OLLAMA,
};

export interface CellJobPayload {
  cellId: string;
  runId: string;
}

export interface RunFinalizePayload {
  runId: string;
}

/**
 * Enqueues eval:cell:* (per-provider) and eval:run-finalize jobs via BullMQ.
 * When no queue is injected (e.g. in unit tests), falls back to no-op.
 */
@Injectable()
export class EvalCellQueueService {
  private readonly log = new Logger(EvalCellQueueService.name);

  constructor(
    @Optional()
    @InjectQueue(EVAL_CELL_QUEUE_ANTHROPIC)
    private readonly anthropicQueue?: Queue<CellJobPayload>,
    @Optional()
    @InjectQueue(EVAL_CELL_QUEUE_OPENAI)
    private readonly openaiQueue?: Queue<CellJobPayload>,
    @Optional()
    @InjectQueue(EVAL_CELL_QUEUE_GEMINI)
    private readonly geminiQueue?: Queue<CellJobPayload>,
    @Optional()
    @InjectQueue(EVAL_CELL_QUEUE_OLLAMA)
    private readonly ollamaQueue?: Queue<CellJobPayload>,
    @Optional()
    @InjectQueue(EVAL_RUN_FINALIZE_QUEUE)
    private readonly finalizeQueue?: Queue<RunFinalizePayload>,
  ) {}

  async enqueueCell(
    payload: CellJobPayload,
    provider: EvalProviderENUM,
  ): Promise<void> {
    this.log.log('Enqueuing eval:cell job', {
      cellId: payload.cellId,
      runId: payload.runId,
      provider,
    });
    const queue = this.getProviderQueue(provider);
    if (queue) {
      await queue.add('process', payload, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      });
    }
  }

  async enqueueRunFinalize(payload: RunFinalizePayload): Promise<void> {
    this.log.log('Enqueuing eval:run-finalize job', { runId: payload.runId });
    if (this.finalizeQueue) {
      await this.finalizeQueue.add('finalize', payload);
    }
  }

  private getProviderQueue(
    provider: EvalProviderENUM,
  ): Queue<CellJobPayload> | undefined {
    switch (provider) {
      case EvalProviderENUM.ANTHROPIC:
        return this.anthropicQueue;
      case EvalProviderENUM.OPENAI:
        return this.openaiQueue;
      case EvalProviderENUM.GEMINI:
        return this.geminiQueue;
      case EvalProviderENUM.OLLAMA:
        return this.ollamaQueue;
    }
  }
}
