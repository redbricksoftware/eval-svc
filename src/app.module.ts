import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { evalDataSource } from './data-source';
import { HealthModule } from './health/health.module';
import { McpServerModule } from './llmMcpClient/mcpServer/mcp-server.module';
import { TestCasesModule } from './test-cases/test-cases.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot(),
    TypeOrmModule.forRoot({
      ...evalDataSource.options,
      autoLoadEntities: true,
    }),
    HealthModule,
    McpServerModule,
    TestCasesModule,
  ],
})
export class AppModule {}
