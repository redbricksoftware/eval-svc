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
  Raw,
  Repository,
} from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import {
  TestCaseDTO,
  CreateTestCaseDTO,
  UpdateTestCaseDTO,
} from '@kineticflux/shared-dto/eval/test-case.dto';
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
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
      const existing = await em.findOne(TestCaseEntity, {
        where: { name: dto.name },
      });
      if (existing)
        throw new ConflictException(`name "${dto.name}" already in use`);

      const entity = em.create(TestCaseEntity, {
        id,
        name: dto.name,
        description: dto.description ?? null,
        systemPrompt: dto.systemPrompt,
        userPrompt: dto.userPrompt,
        inputData: dto.inputData,
        evalType: dto.evalType,
        expectedJson: dto.expectedJson ?? null,
        expectedText: dto.expectedText ?? null,
        evalPrompt: dto.evalPrompt ?? null,
        models: dto.models,
        fieldOverrides: dto.fieldOverrides ?? null,
        tags: dto.tags ?? [],
        enabled: dto.enabled ?? true,
        createdBy: userId,
        updatedBy: userId,
        createdAt: now,
        updatedAt: now,
      });

      await em.save(entity);
      return this.toDTO(entity);
    });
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
      | FindOptionsWhere<TestCaseEntity>
      | FindOptionsWhere<TestCaseEntity>[];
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
      // Use `!== undefined` (NOT `'x' in dto`): after class-transformer builds
      // the UpdateTestCaseDTO instance, every declared optional property exists
      // on the instance as `undefined`, so `'expectedJson' in dto` is always
      // true and would clobber the persisted value to null on any PATCH that
      // omits the field. An explicit `null` still passes `!== undefined`, so
      // callers can still clear the field (e.g. switching evalType to RUBRIC).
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
      if (dto.enabled !== undefined) entity.enabled = dto.enabled;
      entity.updatedBy = userId;
      entity.updatedAt = new Date();

      this.applyInvariants(entity);

      await em.save(entity);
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
        expectedJson: src.expectedJson ?? undefined,
        expectedText: src.expectedText ?? undefined,
        evalPrompt: src.evalPrompt ?? undefined,
        models: src.models,
        fieldOverrides: src.fieldOverrides ?? undefined,
        tags: src.tags,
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

  private applyInvariants(input: {
    evalType: unknown;
    expectedJson?: unknown;
    expectedText?: unknown;
    evalPrompt?: unknown;
    models: unknown;
  }): void {
    try {
      validateTestCaseInvariants({
        evalType: input.evalType as never,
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
    dto.expectedJson = entity.expectedJson;
    dto.expectedText = entity.expectedText;
    dto.evalPrompt = entity.evalPrompt;
    dto.models = entity.models;
    dto.fieldOverrides = entity.fieldOverrides;
    dto.tags = entity.tags;
    dto.enabled = entity.enabled;
    dto.createdBy = entity.createdBy;
    dto.updatedBy = entity.updatedBy;
    dto.createdAt = entity.createdAt.toISOString();
    dto.updatedAt = entity.updatedAt.toISOString();
    return dto;
  }
}
