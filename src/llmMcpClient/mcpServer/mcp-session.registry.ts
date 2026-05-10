import { Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import type { McpToolDef } from '../types';

interface Capture {
  name: string;
  args: Record<string, unknown>;
}

interface Session {
  cellId: string;
  tools: McpToolDef[];
  capture: Capture | null;
}

export interface OpenSessionResult {
  sessionToken: string;
}

@Injectable()
export class McpSessionRegistry {
  private bySessionToken = new Map<string, Session>();

  open(cellId: string, tools: McpToolDef[]): OpenSessionResult {
    const sessionToken = uuidv7();
    this.bySessionToken.set(sessionToken, { cellId, tools, capture: null });
    return { sessionToken };
  }

  tools(sessionToken: string): McpToolDef[] {
    return this.bySessionToken.get(sessionToken)?.tools ?? [];
  }

  cellIdOf(sessionToken: string): string | null {
    return this.bySessionToken.get(sessionToken)?.cellId ?? null;
  }

  recordCall(
    sessionToken: string,
    name: string,
    args: Record<string, unknown>,
  ): void {
    const s = this.bySessionToken.get(sessionToken);
    if (!s) return;
    if (s.capture !== null) return; // ignore subsequent — first wins
    s.capture = { name, args };
  }

  getCapture(cellId: string): Capture | null {
    for (const s of this.bySessionToken.values()) {
      if (s.cellId === cellId) return s.capture;
    }
    return null;
  }

  close(sessionToken: string): void {
    this.bySessionToken.delete(sessionToken);
  }
}
