import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Observable, Subject, interval, timer } from 'rxjs';
import { map } from 'rxjs/operators';
import { SSE_EVENT } from './sse-event-names.js';
import { SSE_MAX_STREAM_MS } from './sse-max-stream-ms.js';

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
  // eval-svc-04-F1: track active subscriber count per runId so the teardown
  // function can evict the Subject when the last subscriber disconnects.
  // Without this, a client closing a tab mid-run leaves the Subject in the Map
  // forever — the only eviction path was the live run.completed event handler,
  // meaning any run that never delivered a live terminal event leaked its Subject.
  private readonly subscriberCount = new Map<string, number>();

  /**
   * Returns the number of distinct runIds that currently have a Subject in the
   * map. Exposed for unit testing the eval-svc-04-F1 eviction logic.
   */
  subjectCount(): number {
    return this.subjects.size;
  }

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
   *
   * EVALSVC-BUG-007: `snapshot` may also be a Promise (the caller's async DB
   * read). Passing a plain, already-resolved SseEvent preserves the original
   * synchronous ordering below unchanged. Passing a Promise instead wires the
   * live subject subscription SYNCHRONOUSLY, before awaiting it — closing the
   * race where a run.completed published while the snapshot's DB read was
   * still in flight was silently dropped (no Subject/subscriber existed yet
   * to receive it) and a client that connected in that exact window stayed
   * pinned on a stale snapshot with only heartbeats forever.
   */
  subscribe(
    runId: string,
    snapshot?: SseEvent | Promise<SseEvent | undefined>,
  ): Observable<MessageEvent> {
    const isNew = !this.subjects.has(runId);
    if (isNew) {
      this.subjects.set(runId, new Subject<SseEvent>());
      this.subscriberCount.set(runId, 0);
    }
    const subject = this.subjects.get(runId)!;
    this.log.debug(
      `[SSE] subscribe runId=${runId} newSubject=${isNew} totalSubjects=${this.subjects.size} hasSnapshot=${snapshot !== undefined}`,
    );

    // Heartbeat every 30 seconds
    const heartbeat$ = interval(30_000).pipe(
      map(() => ({ type: SSE_EVENT.HEARTBEAT, data: {} })),
    );

    // RW-POLISH-eval-1: force-close streams that outlive SSE_MAX_STREAM_MS
    // (default 30 min) — see sse-max-stream-ms.ts for the rationale. Fires at
    // most once per subscribe() call; the heartbeat above keeps ticking right
    // up until this does.
    const maxLifetime$ = timer(SSE_MAX_STREAM_MS);

    return new Observable<MessageEvent>((subscriber) => {
      // eval-svc-04-F1: increment subscriber count on subscribe.
      this.subscriberCount.set(
        runId,
        (this.subscriberCount.get(runId) ?? 0) + 1,
      );

      // Original synchronous path (snapshot already resolved, or omitted):
      // deliver it before wiring the live stream. If the run is already
      // terminal (run.completed), complete immediately — there will be no
      // further live events. Unchanged from pre-BUG-007 behavior.
      if (snapshot !== undefined && !(snapshot instanceof Promise)) {
        this.log.debug(`[SSE] snapshot runId=${runId} type=${snapshot.type}`);
        subscriber.next(this.toMessageEvent(snapshot));
        if (snapshot.type === SSE_EVENT.RUN_COMPLETED) {
          subscriber.complete();
          // eval-svc-04-F1: evict on the snapshot-terminal path too. The cleanup
          // call below decrements the counter and removes the Subject when zero.
          return () => {
            this.log.debug(`[SSE] teardown (snapshot-terminal) runId=${runId}`);
            this.decrementAndMaybeCleanup(runId);
          };
        }
      }

      const events$ = subject.asObservable();

      const sub = events$.subscribe({
        next: (event) => {
          this.log.debug(`[SSE] deliver runId=${runId} type=${event.type}`);
          subscriber.next(this.toMessageEvent(event));
          // Auto-complete and cleanup on run.completed.
          // eval-svc-04-F1: evict from the maps BEFORE calling
          // subscriber.complete() so the count is 0 when the teardown's
          // decrementAndMaybeCleanup runs. The Subject itself is complete()d by
          // cleanup(); then subscriber.complete() completes the outer stream.
          if (event.type === SSE_EVENT.RUN_COMPLETED) {
            this.log.debug(
              `[SSE] auto-complete runId=${runId} on run.completed`,
            );
            this.evictMaps(runId);
            subscriber.complete();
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

      // RW-POLISH-eval-1: force-close cleanly on max lifetime. This is a
      // normal (non-error) completion — identical in shape to a client
      // disconnecting — so it flows through the same teardown below, which
      // decrements the subscriber count and evicts the Subject when this was
      // the last one. A client that has not seen run.completed must take a clean
      // end for a lost stream and connect again, as eval-svc-ui does; it then
      // gets the snapshot (eval-svc-008-01).
      const maxLifetimeSub = maxLifetime$.subscribe(() => {
        this.log.debug(
          `[SSE] max stream lifetime (${SSE_MAX_STREAM_MS}ms) reached, force-closing runId=${runId}`,
        );
        subscriber.complete();
      });

      // EVALSVC-BUG-007: the live subject subscription above is already wired
      // by the time we get here — synchronously, in the same tick this
      // Observable was subscribed to. Awaiting the snapshot Promise now can
      // no longer miss a run.completed published during the wait: if one
      // arrives, the `next` handler above already delivered it and completed
      // the subscriber before this callback ever runs.
      let asyncSnapshotDelivered = false;
      if (snapshot instanceof Promise) {
        snapshot
          .then((snap) => {
            if (asyncSnapshotDelivered || subscriber.closed) return;
            asyncSnapshotDelivered = true;
            if (!snap) return;
            this.log.debug(
              `[SSE] snapshot(async) runId=${runId} type=${snap.type}`,
            );
            subscriber.next(this.toMessageEvent(snap));
            if (snap.type === SSE_EVENT.RUN_COMPLETED) {
              this.log.debug(
                `[SSE] auto-complete(async snapshot) runId=${runId}`,
              );
              this.evictMaps(runId);
              subscriber.complete();
            }
          })
          .catch((e: unknown) => {
            this.log.warn(
              `[SSE] async snapshot rejected runId=${runId}`,
              e as Error,
            );
          });
      }

      return () => {
        this.log.debug(`[SSE] teardown runId=${runId}`);
        sub.unsubscribe();
        heartbeatSub.unsubscribe();
        maxLifetimeSub.unsubscribe();
        // eval-svc-04-F1: decrement subscriber count on teardown. When the
        // last subscriber for a non-terminal run disconnects (tab close, browser
        // navigation), evict the Subject so the map doesn't grow unbounded.
        this.decrementAndMaybeCleanup(runId);
      };
    });
  }

  /**
   * Removes the Subject and subscriber-count entry from the maps and completes
   * the Subject. Used by onModuleDestroy and by decrementAndMaybeCleanup.
   */
  private cleanup(runId: string): void {
    const subject = this.subjects.get(runId);
    if (subject) {
      this.log.debug(
        `[SSE] cleanup runId=${runId} totalSubjectsBefore=${this.subjects.size}`,
      );
      this.evictMaps(runId);
      subject.complete();
    }
  }

  /**
   * eval-svc-04-F1: removes the runId from both maps WITHOUT completing the
   * Subject (the Subject is still open during its own next() delivery). Used
   * from the live run.completed event handler so that when subscriber.complete()
   * triggers the Observable teardown synchronously, decrementAndMaybeCleanup
   * sees an empty map entry and skips the second cleanup().
   */
  private evictMaps(runId: string): void {
    this.subjects.delete(runId);
    this.subscriberCount.delete(runId);
  }

  /**
   * eval-svc-04-F1: decrement the subscriber count for a run. When the count
   * reaches zero and the Subject has not already been cleaned up by a live
   * run.completed event, evict the Subject from the Map so memory does not grow
   * unbounded when clients disconnect before a terminal event fires.
   */
  private decrementAndMaybeCleanup(runId: string): void {
    const current = this.subscriberCount.get(runId) ?? 0;
    const next = Math.max(0, current - 1);
    if (next === 0) {
      this.cleanup(runId);
    } else {
      this.subscriberCount.set(runId, next);
    }
  }

  // A clean end without run.completed, see maxLifetimeSub.
  onModuleDestroy(): void {
    for (const subject of this.subjects.values()) {
      subject.complete();
    }
    this.subjects.clear();
    this.subscriberCount.clear();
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
