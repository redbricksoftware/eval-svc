import { SseEventBus } from './sse-event-bus.js';
import { SSE_EVENT } from './sse-event-names.js';

describe('SseEventBus', () => {
  let bus: SseEventBus;

  beforeEach(() => {
    bus = new SseEventBus();
  });

  afterEach(() => {
    bus.onModuleDestroy();
  });

  it('delivers published events to subscriber and auto-completes on run.completed', (done) => {
    const events: Array<{ type: string }> = [];
    const obs$ = bus.subscribe('run-1');
    const sub = obs$.subscribe({
      next: (e) => events.push(e as { type: string }),
      complete: () => {
        // Should have received cell.status AND run.completed
        expect(events).toHaveLength(2);
        expect(events[0].type).toBe('cell.status');
        expect(events[1].type).toBe('run.completed');
        sub.unsubscribe();
        done();
      },
    });

    bus.publish('run-1', {
      type: 'cell.status',
      data: { cellId: 'c1', status: 'RUNNING' },
    });
    bus.publish('run-1', {
      type: 'run.completed',
      data: { runId: 'run-1', status: 'COMPLETED' },
    });
  });

  it('does not deliver events to other runId subscribers', () => {
    // eval-svc-05-F5: delivery is synchronous via the in-process per-run Subject,
    // so the isolation property can be asserted immediately after publish — no
    // wall-clock setTimeout (which only proved nothing arrived within 10ms and
    // flakes under CI load).
    const events: unknown[] = [];
    const sub = bus
      .subscribe('run-X')
      .subscribe({ next: (e) => events.push(e) });

    bus.publish('run-Y', { type: 'cell.status', data: {} });

    expect(events).toHaveLength(0);
    sub.unsubscribe();
  });

  it('no-ops when publishing to a run with no subscribers', () => {
    expect(() =>
      bus.publish('run-no-sub', { type: 'run.completed', data: {} }),
    ).not.toThrow();
  });

  describe('M4 — snapshot on subscribe', () => {
    it('emits a non-terminal snapshot first, then live events', (done) => {
      const events: Array<{ type: string }> = [];
      const sub = bus
        .subscribe('run-snap', {
          type: 'run.snapshot',
          data: { runId: 'run-snap', status: 'RUNNING', completedCells: 1 },
        })
        .subscribe({
          next: (e) => events.push(e as { type: string }),
          complete: () => {
            expect(events[0].type).toBe('run.snapshot');
            expect(events[1].type).toBe('cell.completed');
            expect(events[2].type).toBe('run.completed');
            sub.unsubscribe();
            done();
          },
        });

      bus.publish('run-snap', {
        type: 'cell.completed',
        data: { cellId: 'c1' },
      });
      bus.publish('run-snap', {
        type: 'run.completed',
        data: { runId: 'run-snap', status: 'COMPLETED' },
      });
    });

    it('a terminal snapshot delivers once and auto-completes (late connect after finalize)', (done) => {
      const events: Array<{ type: string; data: string }> = [];
      // The terminal snapshot completes synchronously during subscribe(), so we
      // can't reference the returned subscription inside complete() — assert and
      // finish there directly.
      bus
        .subscribe('run-done', {
          type: 'run.completed',
          data: { runId: 'run-done', status: 'COMPLETED', passedCells: 3 },
        })
        .subscribe({
          next: (e) => events.push(e as { type: string; data: string }),
          complete: () => {
            // Only the terminal snapshot was delivered, then the stream closed.
            expect(events).toHaveLength(1);
            expect(events[0].type).toBe('run.completed');
            const payload = JSON.parse(events[0].data) as Record<
              string,
              unknown
            >;
            expect(payload.status).toBe('COMPLETED');
            expect(payload.passedCells).toBe(3);
            done();
          },
        });
    });

    it('omitting the snapshot preserves the original live-only behavior', (done) => {
      const events: Array<{ type: string }> = [];
      const sub = bus.subscribe('run-nosnap').subscribe({
        next: (e) => events.push(e as { type: string }),
        complete: () => {
          expect(events).toHaveLength(1);
          expect(events[0].type).toBe('run.completed');
          sub.unsubscribe();
          done();
        },
      });
      bus.publish('run-nosnap', {
        type: 'run.completed',
        data: { runId: 'run-nosnap', status: 'COMPLETED' },
      });
    });
  });

  describe('eval-svc-04-F1 — Subject map eviction on subscriber teardown', () => {
    // Before the fix, a client disconnecting before a live run.completed left
    // the Subject in the map forever. The run.completed cleanup() path was the
    // only eviction path.

    it('evicts the Subject when the last subscriber unsubscribes mid-run (no terminal event)', () => {
      // Subscribe but never publish a run.completed.
      const sub = bus.subscribe('run-leak').subscribe({ next: () => {} });

      // Subject should exist while a subscriber is active.
      expect(bus.subjectCount()).toBe(1);

      // Simulate a client disconnecting (tab close, navigation).
      sub.unsubscribe();

      // After the last subscriber tears down, the Subject should be evicted.
      expect(bus.subjectCount()).toBe(0);
    });

    it('evicts the Subject when the last subscriber disconnects after a terminal snapshot', () => {
      // A late-connecting subscriber gets a terminal snapshot and auto-completes.
      // The teardown function must also evict the Subject.
      // The Observable teardown runs synchronously when subscriber.complete()
      // triggers unsubscribe inside RxJS, so subjectCount() is 0 by the time
      // subscribe() returns (it all happens within the subscribe() call).
      bus
        .subscribe('run-snap-done', {
          type: 'run.completed',
          data: { runId: 'run-snap-done', status: 'COMPLETED' },
        })
        .subscribe({ complete: () => {} });

      // After subscribe() returns, the subscription has completed and the
      // teardown has run — Subject must be evicted.
      expect(bus.subjectCount()).toBe(0);
    });

    it('does not evict the Subject while multiple subscribers are active', () => {
      const sub1 = bus.subscribe('run-multi').subscribe({ next: () => {} });
      const sub2 = bus.subscribe('run-multi').subscribe({ next: () => {} });

      expect(bus.subjectCount()).toBe(1);

      // First subscriber leaves — Subject must stay because sub2 is still live.
      sub1.unsubscribe();
      expect(bus.subjectCount()).toBe(1);

      // Last subscriber leaves — now the Subject is evicted.
      sub2.unsubscribe();
      expect(bus.subjectCount()).toBe(0);
    });

    it('evicts the Subject via the live run.completed event (existing path unaffected)', (done) => {
      const sub = bus.subscribe('run-live-complete').subscribe({
        complete: () => {
          // The eviction happens before subscriber.complete() fires (evictMaps
          // is called before calling subscriber.complete() in the event handler).
          expect(bus.subjectCount()).toBe(0);
          sub.unsubscribe();
          done();
        },
      });

      expect(bus.subjectCount()).toBe(1);
      bus.publish('run-live-complete', {
        type: 'run.completed',
        data: { runId: 'run-live-complete', status: 'COMPLETED' },
      });
    });
  });

  describe('EVALSVC-BUG-007 — async snapshot no longer misses a live event published during the DB read', () => {
    it('delivers a live run.completed published while the async snapshot promise is still pending', async () => {
      let resolveSnapshot!: (
        v: { type: string; data: unknown } | undefined,
      ) => void;
      const pendingSnapshot = new Promise<
        { type: string; data: unknown } | undefined
      >((res) => {
        resolveSnapshot = res;
      });

      const events: Array<{ type: string }> = [];
      const done = new Promise<void>((resolveDone) => {
        bus.subscribe('run-race', pendingSnapshot).subscribe({
          next: (e) => events.push(e as { type: string }),
          complete: () => resolveDone(),
        });
      });

      // Publish the run.completed event WHILE the snapshot promise is still
      // unresolved — simulating a finalize() write landing during the
      // controller's async DB read for buildSnapshot(). Pre-fix, the old
      // `from(buildSnapshot(id)).pipe(switchMap(subscribe))` controller
      // wiring meant sseEventBus.subscribe() (and thus this Subject
      // subscription) was never even CALLED until the snapshot promise
      // resolved — so this publish() would have found no Subject and been
      // silently dropped.
      bus.publish('run-race', {
        type: 'run.completed',
        data: { runId: 'run-race', status: 'COMPLETED' },
      });

      // Now let the (stale) snapshot resolve, showing the run still RUNNING —
      // representing the DB row as it was read before the completion landed.
      resolveSnapshot({
        type: 'run.snapshot',
        data: { runId: 'run-race', status: 'RUNNING' },
      });

      await done;

      // The live run.completed was captured (and, since the subscriber had
      // already completed by the time the stale snapshot resolved, the stale
      // RUNNING snapshot was correctly suppressed — see the single-event
      // assertion below).
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('run.completed');
    });

    it('delivers the async snapshot when it resolves before any live event', async () => {
      const snapshotPromise = Promise.resolve({
        type: 'run.snapshot',
        data: { runId: 'run-async', status: 'RUNNING' },
      });

      const events: Array<{ type: string }> = [];
      const sub = bus.subscribe('run-async', snapshotPromise).subscribe({
        next: (e) => events.push(e as { type: string }),
      });

      // Let the microtask queue drain so the snapshot promise resolves.
      await Promise.resolve();
      await Promise.resolve();

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('run.snapshot');
      sub.unsubscribe();
    });

    it('completes the stream when the async snapshot itself is already terminal (late connect after finalize)', async () => {
      const snapshotPromise = Promise.resolve({
        type: 'run.completed',
        data: { runId: 'run-async-done', status: 'COMPLETED' },
      });

      const events: Array<{ type: string }> = [];
      const completed = new Promise<void>((resolve) => {
        bus.subscribe('run-async-done', snapshotPromise).subscribe({
          next: (e) => events.push(e as { type: string }),
          complete: () => resolve(),
        });
      });

      await completed;

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('run.completed');
      expect(bus.subjectCount()).toBe(0);
    });
  });

  describe('RW-POLISH-eval-1 — max stream lifetime cap', () => {
    // SSE_MAX_STREAM_MS is evaluated at module-load time (same IIFE pattern as
    // EVAL_CELL_TIMEOUT_MS — see cell-timeout.spec.ts), so each test needs a
    // fresh module import to pick up a test-local env override.
    const origEnv = process.env.SSE_MAX_STREAM_MS;

    afterEach(() => {
      jest.useRealTimers();
      if (origEnv === undefined) delete process.env.SSE_MAX_STREAM_MS;
      else process.env.SSE_MAX_STREAM_MS = origEnv;
    });

    it('keeps delivering heartbeats on schedule up to the cap, then force-completes the stream cleanly', async () => {
      // Just past two 30s heartbeat ticks, so both ticks are observable before
      // the cap fires.
      process.env.SSE_MAX_STREAM_MS = '65000';
      jest.resetModules();
      const { SseEventBus: FreshSseEventBus } =
        await import('./sse-event-bus.js');
      const freshBus = new FreshSseEventBus();

      jest.useFakeTimers();
      const events: Array<{ type: string }> = [];
      let completed = false;
      const sub = freshBus.subscribe('run-cap').subscribe({
        next: (e) => events.push(e as { type: string }),
        complete: () => {
          completed = true;
        },
      });

      await jest.advanceTimersByTimeAsync(30_000);
      expect(events.filter((e) => e.type === SSE_EVENT.HEARTBEAT)).toHaveLength(
        1,
      );
      expect(completed).toBe(false);

      await jest.advanceTimersByTimeAsync(30_000);
      expect(events.filter((e) => e.type === SSE_EVENT.HEARTBEAT)).toHaveLength(
        2,
      );
      expect(completed).toBe(false);
      expect(freshBus.subjectCount()).toBe(1);

      // The cap (65s) fires 5s after the second heartbeat.
      await jest.advanceTimersByTimeAsync(5_000);
      expect(completed).toBe(true);
      // Force-close is a normal disconnect-shaped teardown — the last
      // subscriber leaving evicts the Subject, same as any other disconnect.
      expect(freshBus.subjectCount()).toBe(0);

      sub.unsubscribe();
      freshBus.onModuleDestroy();
    });

    it('does not force-close a stream that is still under the cap', async () => {
      process.env.SSE_MAX_STREAM_MS = '100000';
      jest.resetModules();
      const { SseEventBus: FreshSseEventBus } =
        await import('./sse-event-bus.js');
      const freshBus = new FreshSseEventBus();

      jest.useFakeTimers();
      let completed = false;
      const sub = freshBus.subscribe('run-nocap').subscribe({
        complete: () => {
          completed = true;
        },
      });

      await jest.advanceTimersByTimeAsync(90_000);
      expect(completed).toBe(false);
      expect(freshBus.subjectCount()).toBe(1);

      sub.unsubscribe();
      freshBus.onModuleDestroy();
    });

    it('a live run.completed before the cap still wins (cap never fires)', async () => {
      process.env.SSE_MAX_STREAM_MS = '50000';
      jest.resetModules();
      const { SseEventBus: FreshSseEventBus } =
        await import('./sse-event-bus.js');
      const freshBus = new FreshSseEventBus();

      jest.useFakeTimers();
      let completed = false;
      let completeCount = 0;
      const sub = freshBus.subscribe('run-early-complete').subscribe({
        complete: () => {
          completed = true;
          completeCount += 1;
        },
      });

      freshBus.publish('run-early-complete', {
        type: SSE_EVENT.RUN_COMPLETED,
        data: { runId: 'run-early-complete', status: 'COMPLETED' },
      });
      expect(completed).toBe(true);

      // Advancing well past the cap must not double-complete or throw.
      await jest.advanceTimersByTimeAsync(60_000);
      expect(completeCount).toBe(1);

      sub.unsubscribe();
      freshBus.onModuleDestroy();
    });
  });

  describe('toMessageEvent wire format', () => {
    // Regression: clients using fetch-event-source read the event type from
    // `JSON.parse(ev.data).type`, NOT from the SSE `event:` line. If `type` is
    // not embedded in the data payload, the eval-svc-ui dispatch silently drops
    // every cell.status / cell.completed / run.completed event and the Results
    // tab is stuck on "Running" until a manual refresh.
    it('includes type in the data JSON payload', (done) => {
      type Emitted = { type: string; data: string };
      const emitted: Emitted[] = [];
      const sub = bus.subscribe('run-wire').subscribe({
        next: (e) => emitted.push(e),
        complete: () => {
          expect(emitted).toHaveLength(2);
          const cellEvent = JSON.parse(emitted[0].data) as Record<
            string,
            unknown
          >;
          expect(cellEvent.type).toBe('cell.completed');
          expect(cellEvent.cellId).toBe('c1');
          expect(cellEvent.status).toBe('PASSED');
          const runEvent = JSON.parse(emitted[1].data) as Record<
            string,
            unknown
          >;
          expect(runEvent.type).toBe('run.completed');
          expect(runEvent.runId).toBe('run-wire');
          // The SSE-line type is still set for any consumer that reads
          // `ev.event` instead of parsing the data body.
          expect(emitted[0].type).toBe('cell.completed');
          expect(emitted[1].type).toBe('run.completed');
          sub.unsubscribe();
          done();
        },
      });

      bus.publish('run-wire', {
        type: 'cell.completed',
        data: { cellId: 'c1', status: 'PASSED', passedDelta: 1 },
      });
      bus.publish('run-wire', {
        type: 'run.completed',
        data: { runId: 'run-wire', status: 'COMPLETED' },
      });
    });
  });
});
