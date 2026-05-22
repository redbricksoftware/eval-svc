import { SseEventBus } from './sse-event-bus';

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
});
