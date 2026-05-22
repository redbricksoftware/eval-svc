import { forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, Repository } from 'typeorm';
import { RunCellDTO } from '@kineticflux/shared-dto/dist/eval/run-cell.dto';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { RunCellEntity } from './entities/run-cell.entity';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service';
import { RunsService } from '../runs/runs.service';

export interface ListForRunOpts {
  status?: string;
  provider?: string;
  modelId?: string;
}

@Injectable()
export class RunCellsService {
  constructor(
    @InjectRepository(RunCellEntity)
    private readonly cells: Repository<RunCellEntity>,
    private readonly queueService: EvalCellQueueService,
    @Inject(forwardRef(() => RunsService))
    private readonly runsService: RunsService,
  ) {}

  async getById(id: string): Promise<RunCellDTO> {
    const cell = await this.cells.findOne({ where: { id } });
    if (!cell) throw new NotFoundException(`run cell ${id} not found`);
    return this.toDTO(cell);
  }

  async listForRun(
    runId: string,
    opts: ListForRunOpts = {},
  ): Promise<{ items: RunCellDTO[] }> {
    const where: FindOptionsWhere<RunCellEntity> = { runId };
    if (opts.status) where.status = opts.status as EvalRunCellStatusENUM;
    if (opts.provider) where.provider = opts.provider as EvalProviderENUM;
    if (opts.modelId) where.modelId = opts.modelId;

    const cells = await this.cells.find({ where, order: { createdAt: 'ASC' } });
    return { items: cells.map((c) => this.toDTO(c)) };
  }

  async rerun(cellId: string): Promise<RunCellDTO> {
    const cell = await this.cells.findOne({ where: { id: cellId } });
    if (!cell) throw new NotFoundException(`run cell ${cellId} not found`);

    // Reset cell back to RUNNING state, clearing prior result fields.
    await this.cells.query(
      `UPDATE run_cells SET
        status = $1,
        attempt = $2,
        "capturedOutput" = NULL,
        "capturedJson" = NULL,
        "judgeVerdict" = NULL,
        "diffSummary" = NULL,
        "errorCode" = NULL,
        "errorMessage" = NULL,
        "completedAt" = NULL
      WHERE id = $3`,
      [EvalRunCellStatusENUM.PENDING, cell.attempt + 1, cellId],
    );

    // Reset the parent run's cumulative counters to 0 and mark it RUNNING.
    // finalize() will rebuild the counters from run_cells aggregation, so any
    // incremental worker deltas accumulated before finalize are overwritten
    // atomically. Without this reset, the worker's +1 increments on finalize
    // double-count cells that already contributed counters in a prior completion
    // of this run (the counter-drift bug).
    await this.runsService.resetForRerun(cell.runId);

    await this.queueService.enqueueCell(
      { cellId, runId: cell.runId },
      cell.provider,
    );

    const updated = await this.cells.findOne({ where: { id: cellId } });
    return this.toDTO(updated!);
  }

  toDTO(cell: RunCellEntity): RunCellDTO {
    const dto = new RunCellDTO();
    dto.id = cell.id;
    dto.runId = cell.runId;
    dto.provider = cell.provider;
    dto.modelId = cell.modelId;
    dto.status = cell.status;
    dto.capturedOutput = cell.capturedOutput;
    dto.capturedJson = cell.capturedJson;
    dto.judgeVerdict = cell.judgeVerdict;
    dto.diffSummary = cell.diffSummary;
    dto.tokensIn = cell.tokensIn;
    dto.tokensOut = cell.tokensOut;
    dto.latencyMs = cell.latencyMs;
    dto.costUsd = cell.costUsd !== null ? Number(cell.costUsd) : null;
    dto.errorCode = cell.errorCode;
    dto.errorMessage = cell.errorMessage;
    dto.attempt = cell.attempt;
    dto.createdAt = cell.createdAt.toISOString();
    dto.completedAt = cell.completedAt ? cell.completedAt.toISOString() : null;
    return dto;
  }
}
