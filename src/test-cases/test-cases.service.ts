import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, MoreThan, FindOptionsWhere, ArrayOverlap } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { EvalTestCase } from '@kineticflux/shared-dto/dist/eval/eval-test-case.entity';
import { EvalTestCaseTool } from '@kineticflux/shared-dto/dist/eval/eval-test-case-tool.entity';
import {
  CreateEvalTestCaseDTO,
  EvalTestCaseDTO,
  EvalTestCaseToolInputDTO,
  UpdateEvalTestCaseDTO,
} from '@kineticflux/shared-dto/dist/eval/eval-test-case.dto';

export interface FindAllOpts {
  tags?: string[];
  enabledOnly?: boolean;
  limit?: number;
  cursor?: string;
}

export interface PageResult {
  items: EvalTestCaseDTO[];
  nextCursor: string | null;
}

@Injectable()
export class TestCasesService {
  constructor(
    @InjectRepository(EvalTestCase)
    private readonly testCases: Repository<EvalTestCase>,
    @InjectRepository(EvalTestCaseTool)
    private readonly tools: Repository<EvalTestCaseTool>,
  ) {}

  async create(
    dto: CreateEvalTestCaseDTO,
    userId: string | null,
  ): Promise<EvalTestCaseDTO> {
    this.assertExpectedToolPresent(dto.expectedToolName, dto.tools);

    const id = uuidv7();
    return this.testCases.manager.transaction(async (em) => {
      const existing = await em.findOne(EvalTestCase, {
        where: { name: dto.name },
      });
      if (existing)
        throw new ConflictException(`name "${dto.name}" already in use`);

      const tc = em.create(EvalTestCase, {
        id,
        name: dto.name,
        description: dto.description ?? null,
        inputType: dto.inputType,
        inputs: dto.inputs,
        expectedToolName: dto.expectedToolName,
        expectedArgs: dto.expectedArgs,
        validationRules: dto.validationRules as unknown as Record<
          string,
          unknown
        >,
        payloadJudge: (dto.payloadJudge ?? null) as unknown as Record<
          string,
          unknown
        > | null,
        tags: dto.tags ?? [],
        enabled: dto.enabled ?? true,
        createdBy: userId,
        updatedBy: userId,
      });
      await em.save(tc);

      const tools = dto.tools.map((t, i) =>
        em.create(EvalTestCaseTool, {
          id: uuidv7(),
          testCaseId: id,
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          ordering: t.ordering ?? i,
        }),
      );
      await em.save(tools);

      const reloaded = await em.findOneOrFail(EvalTestCase, {
        where: { id },
        relations: ['tools'],
      });
      return EvalTestCaseDTO.fromEntity(reloaded);
    });
  }

  async findById(id: string): Promise<EvalTestCaseDTO> {
    const tc = await this.testCases.findOne({
      where: { id },
      relations: ['tools'],
    });
    if (!tc) throw new NotFoundException(`test case ${id} not found`);
    return EvalTestCaseDTO.fromEntity(tc);
  }

  async findAll(opts: FindAllOpts): Promise<PageResult> {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const where: FindOptionsWhere<EvalTestCase> = {};
    if (opts.tags && opts.tags.length > 0) {
      // ArrayOverlap = Postgres `&&` — match if row tags share ANY value with filter (OR-semantics).
      where.tags = ArrayOverlap(opts.tags);
    }
    if (opts.enabledOnly) where.enabled = true;
    if (opts.cursor) where.id = MoreThan(opts.cursor);

    const items = await this.testCases.find({
      where,
      relations: ['tools'],
      order: { id: 'ASC' },
      take: limit + 1,
    });

    const hasMore = items.length > limit;
    const sliced = hasMore ? items.slice(0, limit) : items;
    return {
      items: sliced.map((tc) => EvalTestCaseDTO.fromEntity(tc)),
      nextCursor: hasMore ? sliced[sliced.length - 1].id : null,
    };
  }

  async update(
    id: string,
    dto: UpdateEvalTestCaseDTO,
    userId: string | null,
  ): Promise<EvalTestCaseDTO> {
    return this.testCases.manager.transaction(async (em) => {
      // Load without tools relation to avoid TypeORM cascade confusion during save.
      const tc = await em.findOne(EvalTestCase, { where: { id } });
      if (!tc) throw new NotFoundException(`test case ${id} not found`);

      if (dto.name !== undefined && dto.name !== tc.name) {
        const dup = await em.findOne(EvalTestCase, {
          where: { name: dto.name },
        });
        if (dup)
          throw new ConflictException(`name "${dto.name}" already in use`);
        tc.name = dto.name;
      }
      if (dto.description !== undefined) tc.description = dto.description;
      if (dto.inputType !== undefined) tc.inputType = dto.inputType;
      if (dto.inputs !== undefined) tc.inputs = dto.inputs;
      if (dto.expectedToolName !== undefined)
        tc.expectedToolName = dto.expectedToolName;
      if (dto.expectedArgs !== undefined) tc.expectedArgs = dto.expectedArgs;
      if (dto.validationRules !== undefined) {
        tc.validationRules = dto.validationRules as unknown as Record<
          string,
          unknown
        >;
      }
      if (dto.payloadJudge !== undefined) {
        tc.payloadJudge = dto.payloadJudge as unknown as Record<
          string,
          unknown
        > | null;
      }
      if (dto.tags !== undefined) tc.tags = dto.tags;
      if (dto.enabled !== undefined) tc.enabled = dto.enabled;
      tc.updatedBy = userId;

      const finalToolList: EvalTestCaseToolInputDTO[] | undefined = dto.tools;
      const finalExpectedToolName = dto.expectedToolName ?? tc.expectedToolName;

      if (finalToolList) {
        this.assertExpectedToolPresent(finalExpectedToolName, finalToolList);
        await em.query('DELETE FROM test_case_tools WHERE "testCaseId" = $1', [
          id,
        ]);
        for (let i = 0; i < finalToolList.length; i++) {
          const t = finalToolList[i];
          await em.query(
            `INSERT INTO test_case_tools (id, "testCaseId", name, description, "inputSchema", ordering)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
            [
              uuidv7(),
              id,
              t.name,
              t.description,
              JSON.stringify(t.inputSchema),
              t.ordering ?? i,
            ],
          );
        }
      } else {
        // tools unchanged but expectedToolName changed → re-validate
        const existingTools: EvalTestCaseTool[] = await em.find(
          EvalTestCaseTool,
          { where: { testCaseId: id } },
        );
        this.assertExpectedToolPresent(
          finalExpectedToolName,
          existingTools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        );
      }

      await em.save(tc);
      const reloaded = await em.findOneOrFail(EvalTestCase, {
        where: { id },
        relations: ['tools'],
      });
      return EvalTestCaseDTO.fromEntity(reloaded);
    });
  }

  async clone(
    id: string,
    newName: string,
    userId: string | null,
  ): Promise<EvalTestCaseDTO> {
    const src = await this.findById(id);
    return this.create(
      {
        name: newName,
        description: src.description ?? undefined,
        inputType: src.inputType,
        inputs: src.inputs,
        expectedToolName: src.expectedToolName,
        expectedArgs: src.expectedArgs,
        validationRules: src.validationRules,
        payloadJudge: src.payloadJudge ?? undefined,
        tags: src.tags,
        enabled: src.enabled,
        tools: src.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          ordering: t.ordering,
        })),
      },
      userId,
    );
  }

  async delete(id: string): Promise<void> {
    const result = await this.testCases.delete({ id });
    if (result.affected === 0)
      throw new NotFoundException(`test case ${id} not found`);
  }

  private assertExpectedToolPresent(
    expectedToolName: string,
    tools: { name: string }[],
  ): void {
    const match = tools.filter((t) => t.name === expectedToolName);
    if (match.length === 0) {
      throw new ConflictException(
        `expectedToolName "${expectedToolName}" must match exactly one tool in tools[]`,
      );
    }
    if (match.length > 1) {
      throw new ConflictException(
        `expectedToolName "${expectedToolName}" matches ${match.length} tools; must be unique`,
      );
    }
  }
}
