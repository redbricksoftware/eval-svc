import { type DynamicModule, Module, UseGuards } from '@nestjs/common';
import { McpModule } from '@nestjs/mcp';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { RunCellsModule } from '../run-cells/run-cells.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { SuitesModule } from '../suites/suites.module.js';
import { TestCasesModule } from '../test-cases/test-cases.module.js';
import { EvalApiKeysController } from './controllers/eval-api-keys.controller.js';
import { EvalMcpAuthModule } from './eval-mcp-auth.module.js';
import {
  EvalMcpAuthService,
  JWKS_JWT_VERIFIER,
  MCP_OAUTH_RESOURCE_TOKEN,
} from './eval-mcp-auth.service.js';
import { EvalMcpScopeGuard } from './eval-mcp-scope.guard.js';
import type { JwksJwtVerifier } from './jwks-jwt.verifier.js';
import {
  EVAL_MCP_SCOPES,
  EVAL_TOOL_SCOPE_REGISTRY,
  MCP_AUTH_VALIDATOR,
  isPrincipalAuthorizedForScopes,
  type McpAuthValidator,
} from './mcp-auth.types.js';
import { EvalMcpTools } from './tools/eval-mcp.tools.js';

export interface EvalMcpModuleOptions {
  enabled?: boolean;
  path?: string;
  oauthIssuer?: string;
  oauthResource?: string;
  authValidator?: McpAuthValidator;
  jwtVerifier?: JwksJwtVerifier;
}

@Module({})
export class EvalMcpModule {
  static register(options: EvalMcpModuleOptions = {}): DynamicModule {
    const enabled = options.enabled ?? process.env.EVAL_MCP_ENABLED === 'true';
    const path = options.path ?? 'v1/mcp';

    const overrideProviders = [
      ...(options.authValidator
        ? [{ provide: MCP_AUTH_VALIDATOR, useValue: options.authValidator }]
        : []),
      ...(options.jwtVerifier
        ? [{ provide: JWKS_JWT_VERIFIER, useValue: options.jwtVerifier }]
        : []),
      ...(options.oauthResource
        ? [
            {
              provide: MCP_OAUTH_RESOURCE_TOKEN,
              useValue: options.oauthResource,
            },
          ]
        : []),
    ];

    const authSubModule: DynamicModule = {
      module: EvalMcpAuthModule,
      imports: [],
      providers: overrideProviders,
      exports: overrideProviders,
    };

    if (!enabled) {
      return {
        module: EvalMcpModule,
        imports: [EvalMcpAuthModule],
        controllers: [EvalApiKeysController],
        providers: overrideProviders,
        exports: [EvalMcpAuthModule],
      };
    }

    const oauthIssuer =
      options.oauthIssuer ?? process.env.MCP_OAUTH_ISSUER?.trim();
    const oauthResource =
      options.oauthResource ?? process.env.MCP_OAUTH_RESOURCE?.trim();
    const useNativeOAuth = Boolean(oauthIssuer && oauthResource);

    const mcpImports: DynamicModule[] = [
      McpModule.forRootAsync({
        path,
        imports: [
          EvalMcpAuthModule,
          ...(overrideProviders.length > 0 ? [authSubModule] : []),
        ],
        inject: [EvalMcpAuthService],
        ...(useNativeOAuth
          ? {}
          : { decorators: [UseGuards(EvalMcpScopeGuard)] }),
        useFactory: (authService: EvalMcpAuthService) => ({
          name: 'eval-svc-admin',
          version: '1.0.0',
          description:
            'Administrative MCP server for eval-svc test cases, runs, suites, settings, catalog, and RBAC API keys.',
          include: [EvalMcpModule],
          filter: async (primitives, serving) => {
            const principal =
              await authService.resolvePrincipalForServing(serving);
            if (!principal) {
              return { tools: [] };
            }
            return {
              tools: primitives.tools.filter((tool) =>
                isPrincipalAuthorizedForScopes(
                  principal,
                  EVAL_TOOL_SCOPE_REGISTRY.get(tool.name),
                ),
              ),
            };
          },
          ...(useNativeOAuth && oauthIssuer && oauthResource
            ? {
                auth: {
                  verifier: authService,
                  resource: oauthResource,
                  authorizationServers: [oauthIssuer],
                  scopesSupported: [...EVAL_MCP_SCOPES],
                  resourceName: 'eval-svc Admin MCP',
                },
              }
            : {}),
        }),
      }),
    ];

    return {
      module: EvalMcpModule,
      imports: [
        EvalMcpAuthModule,
        AttachmentsModule,
        TestCasesModule,
        SuitesModule,
        RunsModule,
        RunCellsModule,
        CatalogModule,
        ...mcpImports,
      ],
      controllers: [EvalApiKeysController],
      providers: [...overrideProviders, EvalMcpTools],
      exports: [EvalMcpAuthModule],
    };
  }
}
