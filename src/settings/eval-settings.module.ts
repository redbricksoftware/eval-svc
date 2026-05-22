import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EvalSettingsEntity } from './entities/eval-settings.entity';
import { EvalSettingsService } from './eval-settings.service';
import { EvalSettingsController } from './eval-settings.controller';
import { StartupSettingsSeeder } from './startup-settings-seeder.service';

/**
 * @Global so JudgeService and the cell worker can inject EvalSettingsService
 * without each module having to repeat the import — same pattern as
 * EvalQueueModule.
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([EvalSettingsEntity])],
  providers: [EvalSettingsService, StartupSettingsSeeder],
  controllers: [EvalSettingsController],
  exports: [EvalSettingsService],
})
export class EvalSettingsModule {}
