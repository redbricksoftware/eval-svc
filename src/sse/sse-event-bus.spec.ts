import { SseEventBus } from './sse-event-bus.js';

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

  it('does not deliver events to other runId subscribers', (done) => {
    const events: unknown[] = [];
    const sub = bus
      .subscribe('run-X')
      .subscribe({ next: (e) => events.push(e) });

    bus.publish('run-Y', { type: 'cell.status', data: {} });

    setTimeout(() => {
      expect(events).toHaveLength(0);
      sub.unsubscribe();
      done();
    }, 10);
  });

  it('no-ops when publishing to a run with no subscribers', () => {
    expect(() =>
      bus.publish('run-no-sub', { type: 'run.completed', data: {} }),
    ).not.toThrow();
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
        next: (e) => emitted.push(e as unknown as Emitted),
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
