import { Injectable } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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
  /**
   * Per-session HMAC the in-process client must echo on every MCP request.
   * Defense-in-depth on top of the proxy allow-list (the MCP route is
   * internal-only): even if a sessionToken leaks, a caller cannot drive the
   * session without this signature, and the signing secret is regenerated per
   * process so a token captured from a prior process is useless.
   */
  sessionHmac: string;
}

@Injectable()
export class McpSessionRegistry {
  private bySessionToken = new Map<string, Session>();
  /**
   * Per-process HMAC signing secret. Random at construction, never logged,
   * never leaves the process — there is no env knob because the secret only
   * ever needs to round-trip between this registry and the in-process client
   * within the same process lifetime.
   */
  private readonly hmacSecret = randomBytes(32);

  open(cellId: string, tools: McpToolDef[]): OpenSessionResult {
    const sessionToken = uuidv7();
    this.bySessionToken.set(sessionToken, { cellId, tools, capture: null });
    return { sessionToken, sessionHmac: this.hmacFor(sessionToken) };
  }

  /** HMAC-SHA256(secret, sessionToken), hex-encoded. */
  hmacFor(sessionToken: string): string {
    return createHmac('sha256', this.hmacSecret)
      .update(sessionToken)
      .digest('hex');
  }

  /**
   * Constant-time verification of a presented HMAC against the one this
   * registry would compute for the session token. False on any
   * length/format mismatch (timingSafeEqual throws on unequal lengths).
   */
  verifyHmac(sessionToken: string, presented: string | undefined): boolean {
    if (!presented) return false;
    const expected = Buffer.from(this.hmacFor(sessionToken), 'utf8');
    let presentedBuf: Buffer;
    try {
      presentedBuf = Buffer.from(presented, 'utf8');
    } catch {
      return false;
    }
    if (presentedBuf.length !== expected.length) return false;
    return timingSafeEqual(presentedBuf, expected);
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
