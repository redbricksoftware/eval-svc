import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EvalApiKeyEntity } from './entities/eval-api-key.entity.js';
import { EvalMcpAuditInterceptor } from './eval-mcp-audit.interceptor.js';
import { EvalMcpAuthService } from './eval-mcp-auth.service.js';
import { EvalMcpScopeGuard } from './eval-mcp-scope.guard.js';
import { EvalApiKeyService } from './services/eval-api-key.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([EvalApiKeyEntity])],
  providers: [
    EvalApiKeyService,
    EvalMcpAuthService,
    EvalMcpScopeGuard,
    EvalMcpAuditInterceptor,
  ],
  exports: [
    EvalApiKeyService,
    EvalMcpAuthService,
    EvalMcpScopeGuard,
    EvalMcpAuditInterceptor,
  ],
})
export class EvalMcpAuthModule {}
