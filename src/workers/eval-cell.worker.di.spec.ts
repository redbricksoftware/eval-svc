import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { RunEntity } from '../runs/entities/run.entity.js';
import { EvalAttachmentEntity } from '../attachments/entities/eval-attachment.entity.js';
import { EvaluatorService } from '../evaluator/evaluator.service.js';
import { COST_CALCULATOR_TOKEN } from '../costCalculator/cost-calculator.module.js';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import { SseEventBus } from '../sse/sse-event-bus.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { ProviderRateLimiter } from '../rateLimiter/provider-rate-limiter.js';
import {
  EvalCellQueueService,
  EVAL_CELL_QUEUE_ANTHROPIC,
  EVAL_CELL_QUEUE_OPENAI,
  EVAL_CELL_QUEUE_GEMINI,
  EVAL_CELL_QUEUE_OLLAMA,
} from './eval-cell-queue.service.js';
import {
  EvalCellWorkerBase,
  EvalCellAnthropicWorker,
  EvalCellOpenAIWorker,
  EvalCellGeminiWorker,
  EvalCellOllamaWorker,
} from './eval-cell.worker.js';

// Not re-exported from the package root, so mirror the literals from
// @nestjs/bullmq/dist/bull.constants.js. BullExplorer.registerWorkers() reads
// exactly these two keys off the provider's class to decide which queue a
// processor binds to and with which WorkerOptions.
const PROCESSOR_METADATA = 'bullmq:processor_metadata';
const WORKER_METADATA = 'bullmq:worker_metadata';

/**
 * The four per-provider workers exist only to bind EvalCellWorkerBase to four
 * queues with four limiter configs. Their DI wiring is therefore pure
 * metadata — nothing in the unit spec for the base class would notice if a
 * processor lost its @Processor binding, its worker options, or an injected
 * dependency. This suite pins all three so the shared-dependency wiring can be
 * refactored without silently breaking discovery or injection.
 */
describe('per-provider cell worker DI + @Processor bindings', () => {
  const cellsRepo = { __tag: 'cells' };
  const runsRepo = { __tag: 'runs' };
  const evaluator = { __tag: 'evaluator' };
  const costCalc = { __tag: 'costCalc' };
  const driverRegistry = new DriverRegistry();
  const sseEventBus = { __tag: 'sse' };
  const queueService = { __tag: 'queueService' };
  const settingsService = { __tag: 'settings' };
  const rateLimiter = { __tag: 'rateLimiter' };
  const attachmentsRepo = { __tag: 'attachments' };

  const WORKERS = [
    EvalCellAnthropicWorker,
    EvalCellOpenAIWorker,
    EvalCellGeminiWorker,
    EvalCellOllamaWorker,
  ];

  async function buildModule() {
    return Test.createTestingModule({
      providers: [
        { provide: getRepositoryToken(RunCellEntity), useValue: cellsRepo },
        { provide: getRepositoryToken(RunEntity), useValue: runsRepo },
        { provide: EvaluatorService, useValue: evaluator },
        { provide: COST_CALCULATOR_TOKEN, useValue: costCalc },
        { provide: DriverRegistry, useValue: driverRegistry },
        { provide: SseEventBus, useValue: sseEventBus },
        { provide: EvalCellQueueService, useValue: queueService },
        { provide: EvalSettingsService, useValue: settingsService },
        { provide: ProviderRateLimiter, useValue: rateLimiter },
        {
          provide: getRepositoryToken(EvalAttachmentEntity),
          useValue: attachmentsRepo,
        },
        ...WORKERS,
      ],
    }).compile();
  }

  it.each([
    ['anthropic', EvalCellAnthropicWorker],
    ['openai', EvalCellOpenAIWorker],
    ['gemini', EvalCellGeminiWorker],
    ['ollama', EvalCellOllamaWorker],
  ])(
    'resolves every dependency of the %s worker through Nest DI',
    async (_name, WorkerClass) => {
      const moduleRef = await buildModule();
      const worker = moduleRef.get<EvalCellWorkerBase>(WorkerClass);

      expect(worker).toBeInstanceOf(EvalCellWorkerBase);
      // Repository params come from @InjectRepository, costCalc from an
      // @Inject(TOKEN) — both are param-decorator metadata, not paramtypes, so
      // asserting them catches a DI-metadata regression a type check cannot.
      expect(worker['cells']).toBe(cellsRepo);
      expect(worker['runs']).toBe(runsRepo);
      expect(worker['costCalc']).toBe(costCalc);
      expect(worker['evaluator']).toBe(evaluator);
      expect(worker['driverRegistry']).toBe(driverRegistry);
      expect(worker['sseEventBus']).toBe(sseEventBus);
      expect(worker['queueService']).toBe(queueService);
      expect(worker['settingsService']).toBe(settingsService);
      expect(worker['rateLimiter']).toBe(rateLimiter);
      expect(worker['attachmentsRepo']).toBe(attachmentsRepo);
    },
  );

  it.each([
    [EvalCellAnthropicWorker, EVAL_CELL_QUEUE_ANTHROPIC],
    [EvalCellOpenAIWorker, EVAL_CELL_QUEUE_OPENAI],
    [EvalCellGeminiWorker, EVAL_CELL_QUEUE_GEMINI],
    [EvalCellOllamaWorker, EVAL_CELL_QUEUE_OLLAMA],
  ])('binds to its own sub-queue (%p -> %s)', (WorkerClass, queueName) => {
    expect(
      (
        Reflect.getMetadata(PROCESSOR_METADATA, WorkerClass) as {
          name?: string;
        }
      )?.name,
    ).toBe(queueName);
  });

  it('keeps the per-provider limiter configuration (spec §10)', () => {
    const optionsOf = (WorkerClass: typeof EvalCellWorkerBase) =>
      Reflect.getMetadata(WORKER_METADATA, WorkerClass) as {
        concurrency?: number;
        limiter?: { max: number; duration: number };
      };

    expect(optionsOf(EvalCellAnthropicWorker).limiter).toEqual({
      max: 50,
      duration: 60_000,
    });
    expect(optionsOf(EvalCellOpenAIWorker).limiter).toEqual({
      max: 50,
      duration: 60_000,
    });
    expect(optionsOf(EvalCellGeminiWorker).limiter).toEqual({
      max: 60,
      duration: 60_000,
    });
    // Ollama is local — no limiter, but it still carries a concurrency option.
    expect(optionsOf(EvalCellOllamaWorker).limiter).toBeUndefined();
    for (const WorkerClass of WORKERS) {
      expect(optionsOf(WorkerClass).concurrency).toBeGreaterThan(0);
    }
  });

  it('gives each worker a distinct class identity (readable logs + DI tokens)', () => {
    const names = WORKERS.map((w) => w.name);
    expect(new Set(names).size).toBe(WORKERS.length);
    expect(names).toEqual([
      'EvalCellAnthropicWorker',
      'EvalCellOpenAIWorker',
      'EvalCellGeminiWorker',
      'EvalCellOllamaWorker',
    ]);
  });
});
