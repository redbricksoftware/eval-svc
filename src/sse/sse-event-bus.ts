import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Observable, Subject, interval } from 'rxjs';
import { map } from 'rxjs/operators';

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
  private readonly subjects = new Map<string, Subject<SseEvent>>();
  private readonly destroy$ = new Subject<void>();

  publish(runId: string, event: SseEvent): void {
    const subject = this.subjects.get(runId);
    if (subject && !subject.closed) {
      subject.next(event);
    }
  }

  subscribe(runId: string): Observable<MessageEvent> {
    if (!this.subjects.has(runId)) {
      this.subjects.set(runId, new Subject<SseEvent>());
    }
    const subject = this.subjects.get(runId)!;

    // Heartbeat every 30 seconds
    const heartbeat$ = interval(30_000).pipe(
      map(() => ({ type: 'heartbeat', data: {} })),
    );

    return new Observable<MessageEvent>((subscriber) => {
      const events$ = subject.asObservable();

      const sub = events$.subscribe({
        next: (event) => {
          subscriber.next(this.toMessageEvent(event));
          // Auto-complete and cleanup on run.completed
          if (event.type === 'run.completed') {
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
        sub.unsubscribe();
        heartbeatSub.unsubscribe();
      };
    });
  }

  private cleanup(runId: string): void {
    const subject = this.subjects.get(runId);
    if (subject) {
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
