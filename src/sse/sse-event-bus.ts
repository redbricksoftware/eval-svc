import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Observable, Subject, interval } from 'rxjs';
import { map } from 'rxjs/operators';
import { SSE_EVENT } from './sse-event-names.js';

export interface SseEvent {
  type: string;
  data: unknown;
}

/**
 * In-process pub/sub event bus keyed by runId.
 * Workers publish events; the SSE controller subscribes per run.
 */
@Injectable()
export class SseEventBus implements OnModuleDestroy {
  private readonly log = new Logger(SseEventBus.name);
  // SCALE NOTE: this bus is per-process (in-memory Map). Horizontal scaling
  // of eval-svc is NOT supported without replacing this with a Redis pub/sub
  // bus (see runner/sse-gateway pattern). A late-connecting subscriber still
  // gets the terminal state from the DB via the M4 snapshot-on-subscribe path,
  // but live deltas are lost across instances. eval-svc is intentionally
  // single-replica today.
  private readonly subjects = new Map<string, Subject<SseEvent>>();
  private readonly destroy$ = new Subject<void>();

  publish(runId: string, event: SseEvent): void {
    const subject = this.subjects.get(runId);
    const hasSubject = subject !== undefined;
    const subjectClosed = subject?.closed ?? false;
    const delivered = hasSubject && !subjectClosed;
    this.log.debug(
      `[SSE] publish runId=${runId} type=${event.type} hasSubject=${hasSubject} closed=${subjectClosed} delivered=${delivered}`,
    );
    if (delivered) {
      subject.next(event);
    }
  }

  /**
   * Subscribe to a run's event stream.
   *
   * M4: `snapshot` is the current run row's state (status + counters), emitted
   * to the new subscriber FIRST, before any live event. This closes a race:
   * the in-process Subject only delivers events published AFTER a subscriber
   * connects, and `run.completed` deletes the Subject entirely. A client that
   * connects after the run finished would otherwise get a fresh empty Subject
   * and a heartbeat forever, never learning the terminal status. With the
   * snapshot it always learns the current state immediately; if the run is
   * already terminal, the snapshot's `run.completed` type also auto-completes
   * the stream (same handling as a live terminal event).
   */
  subscribe(runId: string, snapshot?: SseEvent): Observable<MessageEvent> {
    const isNew = !this.subjects.has(runId);
    if (isNew) {
      this.subjects.set(runId, new Subject<SseEvent>());
    }
    const subject = this.subjects.get(runId)!;
    this.log.debug(
      `[SSE] subscribe runId=${runId} newSubject=${isNew} totalSubjects=${this.subjects.size} hasSnapshot=${snapshot !== undefined}`,
    );

    // Heartbeat every 30 seconds
    const heartbeat$ = interval(30_000).pipe(
      map(() => ({ type: SSE_EVENT.HEARTBEAT, data: {} })),
    );

    return new Observable<MessageEvent>((subscriber) => {
      // M4: deliver the current-state snapshot before wiring the live stream.
      // If the run is already terminal (run.completed), complete immediately —
      // there will be no further live events.
      if (snapshot) {
        this.log.debug(`[SSE] snapshot runId=${runId} type=${snapshot.type}`);
        subscriber.next(this.toMessageEvent(snapshot));
        if (snapshot.type === SSE_EVENT.RUN_COMPLETED) {
          subscriber.complete();
          return () => {
            this.log.debug(`[SSE] teardown (snapshot-terminal) runId=${runId}`);
          };
        }
      }

      const events$ = subject.asObservable();

      const sub = events$.subscribe({
        next: (event) => {
          this.log.debug(`[SSE] deliver runId=${runId} type=${event.type}`);
          subscriber.next(this.toMessageEvent(event));
          // Auto-complete and cleanup on run.completed
          if (event.type === SSE_EVENT.RUN_COMPLETED) {
            this.log.debug(
              `[SSE] auto-complete runId=${runId} on run.completed`,
            );
            subscriber.complete();
            this.cleanup(runId);
          }
        },
        error: (err) => subscriber.error(err),
        complete: () => subscriber.complete(),
      });

      const heartbeatSub = heartbeat$.subscribe((event) => {
        if (!subject.closed) {
          subscriber.next(this.toMessageEvent(event));
        }
      });

      return () => {
        this.log.debug(`[SSE] teardown runId=${runId}`);
        sub.unsubscribe();
        heartbeatSub.unsubscribe();
      };
    });
  }

  private cleanup(runId: string): void {
    const subject = this.subjects.get(runId);
    if (subject) {
      this.log.debug(
        `[SSE] cleanup runId=${runId} totalSubjectsBefore=${this.subjects.size}`,
      );
      subject.complete();
      this.subjects.delete(runId);
    }
  }

  onModuleDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
    for (const subject of this.subjects.values()) {
      subject.complete();
    }
    this.subjects.clear();
  }

  private toMessageEvent(event: SseEvent): MessageEvent {
    // Include `type` in BOTH places: the SSE wire's `event:` line (via
    // MessageEvent.type, written by NestJS @Sse) AND inside the JSON data
    // payload. The eval-svc-ui client uses fetch-event-source and reads the
    // type from `JSON.parse(ev.data).type` (see useRunEventsSse.onmessage),
    // not from the `event:` line. Keeping the `event:` line preserves the
    // standard SSE shape for any future client that listens by event type.
    const payload = {
      type: event.type,
      ...(event.data as Record<string, unknown>),
    };
    return {
      type: event.type,
      data: JSON.stringify(payload),
    } as unknown as MessageEvent;
  }
}
