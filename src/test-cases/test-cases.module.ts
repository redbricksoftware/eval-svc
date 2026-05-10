import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { EvalTestCase } from '@kineticflux/shared-dto/dist/eval/eval-test-case.entity';
import { EvalTestCaseTool } from '@kineticflux/shared-dto/dist/eval/eval-test-case-tool.entity';
import { TestCasesService } from './test-cases.service';
import { TestCasesController } from './test-cases.controller';
import { DryRunService } from './dry-run.service';
import { CellLoop } from '../llmMcpClient/cellLoop';
import { McpServerModule } from '../llmMcpClient/mcpServer/mcp-server.module';
import { McpServerService } from '../llmMcpClient/mcpServer/mcp-server.service';
import { McpSessionRegistry } from '../llmMcpClient/mcpServer/mcp-session.registry';
import { ValidationModule } from '../validation/validation.module';
import { CostCalculatorModule } from '../costCalculator/cost-calculator.module';
import { LocalCostCalculator } from '../costCalculator/local-cost-calculator';
import { DryRunCostGuard } from '../costCalculator/dry-run-cost-guard';
import { JudgeModule, DRIVER_REGISTRY_TOKEN } from '../judge/judge.module';
import { DriverRegistry } from '../llmMcpClient/drivers';

@Module({
  imports: [
    TypeOrmModule.forFeature([EvalTestCase, EvalTestCaseTool]),
    McpServerModule,
    ValidationModule,
    CostCalculatorModule,
    JudgeModule,
  ],
  controllers: [TestCasesController],
  providers: [
    TestCasesService,
    DryRunService,
    {
      provide: CellLoop,
      inject: [McpSessionRegistry, McpServerService],
      useFactory: (r: McpSessionRegistry, m: McpServerService) =>
        new CellLoop(r, m),
    },
    {
      provide: DryRunCostGuard,
      inject: [LocalCostCalculator, ConfigService],
      useFactory: (c: LocalCostCalculator, cfg: ConfigService) =>
        new DryRunCostGuard(
          c,
          Number(cfg.get<string>('EVAL_DRY_RUN_MAX_USD') ?? 1),
        ),
    },
    {
      provide: DriverRegistry,
      inject: [DRIVER_REGISTRY_TOKEN],
      useFactory: (r: DriverRegistry) => r,
    },
  ],
  exports: [TestCasesService, DryRunService],
})
export class TestCasesModule {}
