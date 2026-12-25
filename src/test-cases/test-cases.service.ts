import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ArrayOverlap,
  FindOptionsWhere,
  MoreThan,
  QueryFailedError,
  Raw,
  Repository,
} from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { createHash, randomBytes } from 'node:crypto';
import {
  TestCaseDTO,
  CreateTestCaseDTO,
  UpdateTestCaseDTO,
  RotateWebhookTokenResponseDTO,
} from '../dto/test-case.dto.js';
import { computeNextCronRun } from '../triggers/cron-schedule.js';
import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
  EvalProviderENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
import { isTextEval } from '../evaluator/eval-type.util.js';
import { TestCaseEntity } from './entities/test-case.entity.js';
import {
  validateTestCaseInvariants,
  InvariantError,
} from './test-cases-invariants.js';

export interface FindAllOpts {
  tags?: string[];
  search?: string;
  evalType?: EvalTypeENUM;
  enabledOnly?: boolean;
  limit?: number;
  cursor?: string;
}

export interface PageResult {
  items: TestCaseDTO[];
  nextCursor: string | null;
}

@Injectable()
export class TestCasesService {
  constructor(
    @InjectRepository(TestCaseEntity)
    private readonly repo: Repository<TestCaseEntity>,
  ) {}

  async create(
    dto: CreateTestCaseDTO,
    userId: string | null,
  ): Promise<TestCaseDTO> {
    this.applyInvariants(dto);

    const now = new Date();
    const id = uuidv7();

    return this.repo.manager.transaction(async (em) => {
      // App-level pre-check for the common case (clean 409, no wasted INSERT).
      // The DB unique index on name is the real guard — see the 23505 catch on
      // save() below, which closes the concurrent-create race (EVALSVC-BUG-021).
      const existing = await em.findOne(TestCaseEntity, {
        where: { name: dto.name },
      });
      if (existing)
        throw new ConflictException(`name "${dto.name}" already in use`);

      const scheduleEnabled = dto.scheduleEnabled ?? false;
      const scheduleCron = dto.scheduleCron?.trim() || null;
      const enabled = dto.enabled ?? true;
      const nextScheduledRunAt =
        enabled && scheduleEnabled && scheduleCron
          ? computeNextCronRun(scheduleCron, now)
          : null;

      const entity = em.create(TestCaseEntity, {
        id,
        name: dto.name,
        description: dto.description ?? null,
        systemPrompt: dto.systemPrompt,
        userPrompt: dto.userPrompt,
        inputData: dto.inputData,
        evalType: dto.evalType,
        outputFormat:
          dto.outputFormat ??
          (isTextEval(dto.evalType)
            ? EvalOutputFormatENUM.TEXT
            : EvalOutputFormatENUM.JSON),
        outputSchema: dto.outputSchema ?? null,
        outputSample: dto.outputSample ?? null,
        outputEnforcement:
          dto.outputEnforcement ?? EvalOutputEnforcementENUM.NONE,
        judgeModelProvider: dto.judgeModelProvider ?? null,
        judgeModelId: dto.judgeModelId?.trim() || null,
        scheduleEnabled,
        scheduleCron,
        nextScheduledRunAt,
        webhookEnabled: dto.webhookEnabled ?? false,
        webhookTokenHash: null,
        expectedJson: dto.expectedJson ?? null,
        expectedText: dto.expectedText ?? null,
        evalPrompt: dto.evalPrompt ?? null,
        models: dto.models,
        fieldOverrides: dto.fieldOverrides ?? null,
        tags: dto.tags ?? [],
        attachments: dto.attachments ?? [],
        enabled,
        createdBy: userId,
        updatedBy: userId,
        createdAt: now,
        updatedAt: now,
      });

      try {
        await em.save(entity);
      } catch (err) {
        this.rethrowDuplicateName(err, dto.name);
      }
      return this.toDTO(entity);
    });
  }

  /**
   * EVALSVC-BUG-021: the name-uniqueness pre-check is a findOne inside a
   * default-isolation transaction, so two concurrent creates (or updates) with
   * the same name can both pass it and hit the DB unique index on
   * test_cases.name. Map that 23505 to a 409 (the API's documented duplicate-name
   * response) instead of surfacing a raw QueryFailedError as a 500 — mirrors
   * RunCellsService.addCellAndRun.
   */
  private rethrowDuplicateName(err: unknown, name: string): never {
    if (
      err instanceof QueryFailedError &&
      (err as QueryFailedError & { driverError?: { code?: string } })
        .driverError?.code === '23505'
    ) {
      throw new ConflictException(`name "${name}" already in use`);
    }
    throw err;
  }

  async findById(id: string): Promise<TestCaseDTO> {
    const entity = await this.repo.findOne({ where: { id } });
    if (!entity) throw new NotFoundException(`test case ${id} not found`);
    return this.toDTO(entity);
  }

  async findAll(opts: FindAllOpts): Promise<PageResult> {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);

    // Build the base predicate shared by all search branches
    const baseWhere: FindOptionsWhere<TestCaseEntity> = {};
    if (opts.tags && opts.tags.length > 0) {
      baseWhere.tags = ArrayOverlap(opts.tags);
    }
    if (opts.enabledOnly) baseWhere.enabled = true;
    if (opts.cursor) baseWhere.id = MoreThan(opts.cursor);
    if (opts.evalType) baseWhere.evalType = opts.evalType;

    // When a search term is present, OR-expand across name + description using
    // ILIKE (Postgres case-insensitive LIKE). TypeORM represents an OR-where
    // as an array of FindOptionsWhere objects.
    //
    // Leading-wildcard ILIKE is unindexable; at large corpus size add a
    // pg_trgm GIN index on name/description (or a tsvector column).
    // Acceptable for the current ops-tool scale.
    let where:
      FindOptionsWhere<TestCaseEntity> | FindOptionsWhere<TestCaseEntity>[];
    if (opts.search) {
      // XC-injection-sandbox-F9: escape LIKE metacharacters in the user term so
      // a `%`/`_` does NOT over-match every row (and a `%` alone can't force a
      // cheap full-table scan). `~` is the escape char; it must be escaped first.
      // The value is still fully parameterized — this is wildcard correctness,
      // not SQL injection. Uses Raw(...ESCAPE '~') because ILike() emits no
      // ESCAPE clause, so a `~`-escaped term would otherwise be matched literally.
      const escaped = opts.search.replace(/[~%_]/g, '~$&');
      const term = `%${escaped}%`;
      const ilikeEscaped = (paramName: string) =>
        Raw((alias) => `${alias} ILIKE :${paramName} ESCAPE '~'`, {
          [paramName]: term,
        });
      where = [
        { ...baseWhere, name: ilikeEscaped('searchName') },
        { ...baseWhere, description: ilikeEscaped('searchDesc') },
      ];
    } else {
      where = baseWhere;
    }

    const items = await this.repo.find({
      where,
      order: { id: 'ASC' },
      take: limit + 1,
    });

    const hasMore = items.length > limit;
    const sliced = hasMore ? items.slice(0, limit) : items;
    return {
      items: sliced.map((e) => this.toDTO(e)),
      nextCursor: hasMore ? sliced[sliced.length - 1].id : null,
    };
  }

  async update(
    id: string,
    dto: UpdateTestCaseDTO,
    userId: string | null,
  ): Promise<TestCaseDTO> {
    return this.repo.manager.transaction(async (em) => {
      const entity = await em.findOne(TestCaseEntity, { where: { id } });
      if (!entity) throw new NotFoundException(`test case ${id} not found`);

      if (dto.name !== undefined && dto.name !== entity.name) {
        const dup = await em.findOne(TestCaseEntity, {
          where: { name: dto.name },
        });
        if (dup)
          throw new ConflictException(`name "${dto.name}" already in use`);
        entity.name = dto.name;
      }
      if (dto.description !== undefined)
        entity.description = dto.description ?? null;
      if (dto.systemPrompt !== undefined)
        entity.systemPrompt = dto.systemPrompt;
      if (dto.userPrompt !== undefined) entity.userPrompt = dto.userPrompt;
      if (dto.inputData !== undefined) entity.inputData = dto.inputData;
      if (dto.evalType !== undefined) entity.evalType = dto.evalType;
      if (dto.outputFormat !== undefined)
        entity.outputFormat = dto.outputFormat ?? null;
      if (dto.outputSchema !== undefined)
        entity.outputSchema = dto.outputSchema ?? null;
      if (dto.outputSample !== undefined)
        entity.outputSample = dto.outputSample ?? null;
      if (dto.outputEnforcement !== undefined)
        entity.outputEnforcement = dto.outputEnforcement;
      if (dto.judgeModelProvider !== undefined)
        entity.judgeModelProvider = dto.judgeModelProvider ?? null;
      const prevScheduleEnabled = entity.scheduleEnabled;
      const prevScheduleCron = entity.scheduleCron;
      const prevEnabled = entity.enabled;

      if (dto.judgeModelId !== undefined)
        entity.judgeModelId = dto.judgeModelId?.trim() || null;
      if (dto.scheduleEnabled !== undefined)
        entity.scheduleEnabled = dto.scheduleEnabled;
      if (dto.scheduleCron !== undefined)
        entity.scheduleCron = dto.scheduleCron?.trim() || null;
      if (dto.webhookEnabled !== undefined)
        entity.webhookEnabled = dto.webhookEnabled;
      if (dto.expectedJson !== undefined)
        entity.expectedJson = dto.expectedJson ?? null;
      if (dto.expectedText !== undefined)
        entity.expectedText = dto.expectedText ?? null;
      if (dto.evalPrompt !== undefined)
        entity.evalPrompt = dto.evalPrompt ?? null;
      if (dto.models !== undefined) entity.models = dto.models;
      if (dto.fieldOverrides !== undefined)
        entity.fieldOverrides = dto.fieldOverrides ?? null;
      if (dto.tags !== undefined) entity.tags = dto.tags;
      if (dto.attachments !== undefined) entity.attachments = dto.attachments;
      if (dto.enabled !== undefined) entity.enabled = dto.enabled;
      entity.updatedBy = userId;
      entity.updatedAt = new Date();

      this.applyInvariants(entity);

      if (entity.enabled && entity.scheduleEnabled && entity.scheduleCron) {
        const shouldRecompute =
          !prevEnabled ||
          !prevScheduleEnabled ||
          prevScheduleCron !== entity.scheduleCron ||
          !entity.nextScheduledRunAt;
        if (shouldRecompute) {
          entity.nextScheduledRunAt = computeNextCronRun(
            entity.scheduleCron,
            entity.updatedAt,
          );
        }
      } else {
        entity.nextScheduledRunAt = null;
      }

      try {
        await em.save(entity);
      } catch (err) {
        this.rethrowDuplicateName(err, entity.name);
      }
      return this.toDTO(entity);
    });
  }

  async clone(
    id: string,
    newName: string,
    userId: string | null,
  ): Promise<TestCaseDTO> {
    const src = await this.findById(id);
    return this.create(
      {
        name: newName,
        description: src.description ?? undefined,
        systemPrompt: src.systemPrompt,
        userPrompt: src.userPrompt,
        inputData: src.inputData,
        evalType: src.evalType,
        outputFormat: src.outputFormat ?? undefined,
        outputSchema: src.outputSchema ?? undefined,
        outputSample: src.outputSample ?? undefined,
        outputEnforcement: src.outputEnforcement,
        judgeModelProvider: src.judgeModelProvider ?? undefined,
        judgeModelId: src.judgeModelId ?? undefined,
        scheduleEnabled: false,
        webhookEnabled: false,
        expectedJson: src.expectedJson ?? undefined,
        expectedText: src.expectedText ?? undefined,
        evalPrompt: src.evalPrompt ?? undefined,
        models: src.models,
        fieldOverrides: src.fieldOverrides ?? undefined,
        tags: src.tags,
        attachments: src.attachments,
        enabled: src.enabled,
      },
      userId,
    );
  }

  async delete(id: string): Promise<void> {
    const result = await this.repo.delete({ id });
    if (result.affected === 0)
      throw new NotFoundException(`test case ${id} not found`);
  }

  async rotateWebhookToken(
    id: string,
    userId: string | null,
  ): Promise<RotateWebhookTokenResponseDTO> {
    const entity = await this.repo.findOne({ where: { id } });
    if (!entity) throw new NotFoundException(`test case ${id} not found`);
    const token = `eval_wh_${randomBytes(24).toString('hex')}`;
    entity.webhookTokenHash = createHash('sha256')
      .update(token, 'utf8')
      .digest('hex');
    entity.webhookEnabled = true;
    entity.updatedBy = userId;
    entity.updatedAt = new Date();
    await this.repo.save(entity);
    return {
      token,
      webhookPath: `/webhooks/test-cases/${entity.id}/trigger`,
    };
  }

  async revokeWebhookToken(id: string, userId: string | null): Promise<void> {
    const entity = await this.repo.findOne({ where: { id } });
    if (!entity) throw new NotFoundException(`test case ${id} not found`);
    entity.webhookTokenHash = null;
    entity.webhookEnabled = false;
    entity.updatedBy = userId;
    entity.updatedAt = new Date();
    await this.repo.save(entity);
  }

  async findEntityForWebhook(id: string): Promise<TestCaseEntity | null> {
    return this.repo.findOne({ where: { id } });
  }

  private applyInvariants(input: {
    evalType: unknown;
    outputFormat?: unknown;
    outputSchema?: unknown;
    outputSample?: unknown;
    outputEnforcement?: unknown;
    judgeModelProvider?: unknown;
    judgeModelId?: unknown;
    scheduleEnabled?: unknown;
    scheduleCron?: unknown;
    expectedJson?: unknown;
    expectedText?: unknown;
    evalPrompt?: unknown;
    models: unknown;
  }): void {
    try {
      validateTestCaseInvariants({
        evalType: input.evalType as never,
        outputFormat: input.outputFormat as
          EvalOutputFormatENUM | null | undefined,
        outputSchema: input.outputSchema,
        outputSample: input.outputSample as string | null | undefined,
        outputEnforcement: input.outputEnforcement as
          EvalOutputEnforcementENUM | undefined,
        judgeModelProvider: input.judgeModelProvider as
          EvalProviderENUM | null | undefined,
        judgeModelId: input.judgeModelId as string | null | undefined,
        scheduleEnabled: input.scheduleEnabled as boolean | undefined,
        scheduleCron: input.scheduleCron as string | null | undefined,
        expectedJson: input.expectedJson,
        expectedText: input.expectedText as string | null | undefined,
        evalPrompt: input.evalPrompt as string | null,
        models:
          (input.models as Array<{ provider: string; modelId: string }>) ?? [],
      });
    } catch (e) {
      if (e instanceof InvariantError) {
        throw new BadRequestException({ field: e.field, message: e.message });
      }
      throw e;
    }
  }

  toDTO(entity: TestCaseEntity): TestCaseDTO {
    const dto = new TestCaseDTO();
    dto.id = entity.id;
    dto.name = entity.name;
    dto.description = entity.description;
    dto.systemPrompt = entity.systemPrompt;
    dto.userPrompt = entity.userPrompt;
    dto.inputData = entity.inputData;
    dto.evalType = entity.evalType;
    dto.outputFormat = entity.outputFormat ?? null;
    dto.outputSchema = entity.outputSchema ?? null;
    dto.outputSample = entity.outputSample ?? null;
    dto.outputEnforcement =
      entity.outputEnforcement ?? EvalOutputEnforcementENUM.NONE;
    dto.judgeModelProvider = entity.judgeModelProvider ?? null;
    dto.judgeModelId = entity.judgeModelId ?? null;
    dto.scheduleEnabled = Boolean(entity.scheduleEnabled);
    dto.scheduleCron = entity.scheduleCron ?? null;
    dto.nextScheduledRunAt = entity.nextScheduledRunAt
      ? entity.nextScheduledRunAt.toISOString()
      : null;
    dto.webhookEnabled = Boolean(entity.webhookEnabled);
    dto.hasWebhookToken = Boolean(entity.webhookTokenHash);
    dto.expectedJson = entity.expectedJson;
    dto.expectedText = entity.expectedText;
    dto.evalPrompt = entity.evalPrompt;
    dto.models = entity.models;
    dto.fieldOverrides = entity.fieldOverrides;
    dto.tags = entity.tags;
    dto.attachments = Array.isArray(entity.attachments)
      ? entity.attachments
      : [];
    dto.enabled = entity.enabled;
    dto.createdBy = entity.createdBy;
    dto.updatedBy = entity.updatedBy;
    dto.createdAt = entity.createdAt.toISOString();
    dto.updatedAt = entity.updatedAt.toISOString();
    return dto;
  }
}
