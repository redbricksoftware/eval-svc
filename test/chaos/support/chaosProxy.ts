import net from 'node:net';

/**
 * RES-X-7 / RW-X7: an in-process TCP chaos proxy used to make a real dependency
 * "go down" and come back at a STABLE address.
 *
 * Why a proxy instead of `docker stop` / `docker start`:
 *   - testcontainers' `StartedTestContainer` surface (v12) exposes `stop()` and
 *     `restart()` but no `start()` on a stopped container, so a stop/start pair
 *     with a controllable outage WINDOW is not directly expressible. `restart()`
 *     gives no window at all.
 *   - Even with a fixed host-port binding, a container stop/start costs seconds
 *     of nondeterministic Docker latency inside a window the test has to reason
 *     about, and leaves the daemon in a half-state if the run is interrupted.
 *   - The proxy severs sockets synchronously and refuses new connects
 *     immediately, which is EXACTLY the wire-level signature of the backend
 *     process dying (RST on live sockets, ECONNREFUSED on new ones). That is the
 *     stimulus the code under test reacts to — ioredis's reconnect state machine
 *     and undici's connect error both key off it, not off Docker.
 *
 * The container itself stays up throughout, so the address the app was
 * configured with (the PROXY's address) never changes across the outage, and a
 * direct-to-container client (e.g. the publisher in the Redis-outage scenario)
 * can still drive the backend while the app is partitioned from it.
 *
 * `down()` is the fault: stop accepting AND destroy every live socket.
 * `up()` re-binds the SAME port. Between the two the port is unbound; the
 * (small) chance another process claims it in that window is handled by
 * `listenWithRetry`, which retries EADDRINUSE a few times before failing loudly
 * rather than hanging.
 */
export class ChaosTcpProxy {
  private server: net.Server | undefined;
  private readonly live = new Set<net.Socket>();

  private constructor(
    readonly port: number,
    private readonly targetHost: string,
    private readonly targetPort: number,
  ) {}

  /** Allocates a stable localhost port and starts forwarding to the target. */
  static async start(
    targetHost: string,
    targetPort: number,
  ): Promise<ChaosTcpProxy> {
    const proxy = await ChaosTcpProxy.startDown(targetHost, targetPort);
    await proxy.up();
    return proxy;
  }

  /**
   * Allocates a stable localhost port but leaves it UNBOUND — every connect
   * attempt gets ECONNREFUSED. Models "the dependency was already down when the
   * process booted".
   */
  static async startDown(
    targetHost: string,
    targetPort: number,
  ): Promise<ChaosTcpProxy> {
    const probe = net.createServer();
    const port = await new Promise<number>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        if (typeof addr === 'object' && addr !== null) resolve(addr.port);
        else
          reject(new Error('chaos proxy: could not resolve an ephemeral port'));
      });
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return new ChaosTcpProxy(port, targetHost, targetPort);
  }

  get isUp(): boolean {
    return this.server !== undefined;
  }

  /** `redis://` form, for STREAM_REDIS_URL. */
  get redisUrl(): string {
    return `redis://127.0.0.1:${this.port}`;
  }

  /** Path-less http origin, for SVC_INTERNAL_URL (which rejects a path component). */
  get httpOrigin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async up(): Promise<void> {
    if (this.server) return;
    const server = net.createServer((client) => {
      const upstream = net.connect(this.targetPort, this.targetHost);
      this.live.add(client);
      this.live.add(upstream);
      const teardown = (): void => {
        this.live.delete(client);
        this.live.delete(upstream);
        client.destroy();
        upstream.destroy();
      };
      // A forwarding error must never surface as an uncaught 'error' event.
      client.on('error', teardown);
      upstream.on('error', teardown);
      client.on('close', teardown);
      upstream.on('close', teardown);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    server.on('error', () => undefined);
    await listenWithRetry(server, this.port);
    this.server = server;
  }

  /**
   * The fault. Models the backend process dying: new connects are refused and
   * every already-established socket is severed (RST), which is what drives
   * ioredis into `reconnecting` / undici into a connect error.
   */
  async down(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.live) socket.destroy();
    this.live.clear();
    if (server)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Idempotent teardown — safe to call from a `finally` regardless of state. */
  async close(): Promise<void> {
    await this.down();
  }
}

async function listenWithRetry(
  server: net.Server,
  port: number,
  attempts = 10,
): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException): void => reject(err);
        server.once('error', onError);
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', onError);
          resolve();
        });
      });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE' && code !== 'EADDRNOTAVAIL') throw err;
      await new Promise<void>((r) => setTimeout(r, 100));
    }
  }
  throw new Error(
    `chaos proxy: could not re-bind :${port} after ${attempts} attempts`,
  );
}
