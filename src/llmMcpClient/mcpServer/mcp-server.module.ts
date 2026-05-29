import { Module } from '@nestjs/common';
import { McpServerController } from './mcp-server.controller.js';
import { McpServerService } from './mcp-server.service.js';
import { McpSessionRegistry } from './mcp-session.registry.js';

@Module({
  controllers: [McpServerController],
  providers: [McpSessionRegistry, McpServerService],
  exports: [McpSessionRegistry, McpServerService],
})
export class McpServerModule {}
