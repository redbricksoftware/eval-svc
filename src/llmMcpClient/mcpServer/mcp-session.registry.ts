import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import type { McpToolDef } from '../types.js';

interface Capture {
  name: string;
  args: Record<string, unknown>;
}

interface Session {
  cellId: string;
  tools: McpToolDef[];
  capture: Capture | null;
  /** Epoch ms when the session was opened — used by the TTL sweep. */
  openedAt: number;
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
export class McpSessionRegistry implements OnModuleInit, OnModuleDestroy {
  /**
   * Max lifetime of a session before the sweep evicts it. A single eval cell
   * resolves in seconds; 10 min is a generous ceiling that only ever catches
   * leaked sessions (a cell that crashed or whose client never called close).
   */
  static readonly SESSION_TTL_MS = 10 * 60 * 1000;
  /** How often the background sweep runs. */
  static readonly SWEEP_INTERVAL_MS = 5 * 60 * 1000;

  private readonly log = new Logger(McpSessionRegistry.name);
  private bySessionToken = new Map<string, Session>();
  private sweepTimer: NodeJS.Timeout | null = null;
  /**
   * EVALSVC-PERF-002: full-teardown callback registered by McpServerService
   * (mirrors the transportEvictor pattern one layer up — McpServerService
   * already depends on this registry, so it registers itself here instead of
   * the registry importing the service, avoiding a circular dependency). When
   * set, the TTL sweep routes eviction through this callback so a leaked
   * session's Server + HTTP transport are torn down too, not just the
   * lightweight Session object here. Null in unit tests that construct the
   * registry directly without a McpServerService.
   */
  private fullTeardown: ((sessionToken: string) => Promise<void>) | null =
    null;
  /**
   * Per-process HMAC signing secret. Random at construction, never logged,
   * never leaves the process — there is no env knob because the secret only
   * ever needs to round-trip between this registry and the in-process client
   * within the same process lifetime.
   */
  private readonly hmacSecret = randomBytes(32);

  onModuleInit(): void {
    // Periodic eviction of leaked sessions. unref() so the timer never keeps
    // the process alive on shutdown.
    this.sweepTimer = setInterval(
      () => this.sweepExpired(),
      McpSessionRegistry.SWEEP_INTERVAL_MS,
    );
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * EVALSVC-PERF-002: registers the callback that routes sweep eviction
   * through full teardown (Server + HTTP transport + registry session), not
   * just this registry's own Map entry. Called by McpServerService.
   */
  registerFullTeardown(
    teardown: (sessionToken: string) => Promise<void>,
  ): void {
    this.fullTeardown = teardown;
  }

  /**
   * Evict every session whose age exceeds SESSION_TTL_MS. The sweep exists
   * precisely for crashed/wedged clients that never call close() — the exact
   * case where routing through the full teardown callback matters most,
   * since close() is what tears down the McpServerService Server instance and
   * the controller-owned HTTP transport, not just this Map entry.
   */
  private sweepExpired(): void {
    const cutoff = Date.now() - McpSessionRegistry.SESSION_TTL_MS;
    const expired: string[] = [];
    for (const [token, session] of this.bySessionToken) {
      if (session.openedAt <= cutoff) expired.push(token);
    }
    if (expired.length === 0) return;

    this.log.warn(
      `Evicting ${expired.length} stale MCP session(s) (TTL ${McpSessionRegistry.SESSION_TTL_MS}ms exceeded — leaked client?)`,
    );
    for (const token of expired) {
      if (this.fullTeardown) {
        // Best-effort: a teardown failure must not stop the sweep from
        // reclaiming the rest, nor leave this entry un-evicted forever.
        this.fullTeardown(token).catch((e) => {
          this.log.warn(
            `Full teardown failed for stale session ${token}; evicting the registry entry anyway`,
            e as Error,
          );
          this.bySessionToken.delete(token);
        });
      } else {
        this.bySessionToken.delete(token);
      }
    }
  }

  open(cellId: string, tools: McpToolDef[]): OpenSessionResult {
    const sessionToken = uuidv7();
    this.bySessionToken.set(sessionToken, {
      cellId,
      tools,
      capture: null,
      openedAt: Date.now(),
    });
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

  /**
   * eval-svc-03-F2: whether a LIVE session exists for this token. verifyHmac
   * only proves the registry would have signed the token — it returns true even
   * for a session already evicted by the TTL sweep or close(), which would let a
   * swept/replayed token resurrect an empty Server. Callers gate on this so a
   * token with no live session is rejected before any server state is allocated.
   */
  hasSession(sessionToken: string): boolean {
    return this.bySessionToken.has(sessionToken);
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

  /**
   * H19: O(1), session-unambiguous capture lookup keyed by the sessionToken the
   * caller already holds. The old `getCapture(cellId)` did an O(n) Map scan and
   * was ambiguous when a retry/attempt reused the same cellId across sessions —
   * it could return another session's capture. Sessions are keyed by token, so
   * this is a direct Map hit.
   */
  getCaptureByToken(sessionToken: string): Capture | null {
    return this.bySessionToken.get(sessionToken)?.capture ?? null;
  }

  close(sessionToken: string): void {
    this.bySessionToken.delete(sessionToken);
  }
}
