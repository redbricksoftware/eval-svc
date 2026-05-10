import { Module } from '@nestjs/common';
import { McpServerController } from './mcp-server.controller';
import { McpServerService } from './mcp-server.service';
import { McpSessionRegistry } from './mcp-session.registry';

@Module({
  controllers: [McpServerController],
  providers: [McpSessionRegistry, McpServerService],
  exports: [McpSessionRegistry, McpServerService],
})
export class McpServerModule {}
