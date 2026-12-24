// stitch.stream() → Nest @Sse() (ADR 0006 Decision 10 follow-up). A stitch's `stream()` is an
// AsyncGenerator<StitchEvent>; Nest's @Sse() wants an Observable<MessageEvent>. Core's `ssePump` makes
// the frames, the same on every host; this hands them to Nest as messages, and lets the pump go when
// the subscription tears down (the client left).
import { Observable } from 'rxjs';
import type { StitchEventSource } from 'stitchapi';
import { type SseEmitOptions, ssePump } from 'stitchapi/sse-emit';

// The canonical intake for event-stream consumers, re-exported from the core barrel: the
// event iterable itself (a `.stream()` generator) or anything that hands one back (a
// `StitchResult`, a stitch stub).
export type { StitchEventSource } from 'stitchapi';

/**
 * The SSE message shape Nest's `@Sse()` consumes — declared structurally so this
 * package does not import Nest's `MessageEvent` type (one less coupling); Nest's
 * `MessageEvent` satisfies it. The bridge sets `data` (always), plus `type`, `id` and
 * `retry` when the frame has them.
 */
export interface MessageEventLike {
    data: string | object;
    id?: string;
    type?: string;
    retry?: number;
}

/**
 * Options for {@link streamStitchSse} — core's shared {@link SseEmitOptions}, identical to every
 * other host (CONTRACT.md P16). The `delta` / `error` envelopes replace the flat `data` / `event` /
 * `id` / `errorData` / `onError` spellings this package used to declare on its own; P16's *Settled*
 * clause names those verbatim as the thing not to reintroduce.
 *
 * Nest's two genuine extras were not dropped to get here — they were lifted INTO the shared
 * envelope, so all six hosts gained them: `delta.data` now receives the frame `index`, and
 * `delta.event` accepts a function for per-message names.
 */
export type StreamStitchSseOptions = SseEmitOptions;

/**
 * Adapt a stitch's `stream()` (or any {@link StitchEventSource}) into an
 * `Observable<MessageEventLike>` for an `@Sse()` endpoint: each `delta` becomes a message. A run that
 * succeeds ends with a `done` message, one that fails with a `stitch-error` message carrying a generic
 * `{ status, message }` (the raw message is withheld; opt in via `error.data`, observe the real
 * failure server-side via `error.observe`). The observable then **completes** in both cases: Nest
 * writes an errored one as `event: error` with the error's own message. The other events (`start` /
 * `progress` / `drift` / `result`) are control signals and are not forwarded to the client.
 *
 * Nest writes the response headers itself, and numbers each message that has no `id`.
 *
 * ```ts
 * @Sse('chat')
 * chat(@Query('q') q: string) {
 *   return streamStitchSse(this.complete.stream({ body: { prompt: q } }),
 *                          { delta: (c: any) => c.text });
 * }
 * ```
 *
 * When the client disconnects, Nest unsubscribes, and that aborts the stitch.
 */
export function streamStitchSse<T>(
    source: StitchEventSource<T>,
    options: StreamStitchSseOptions = {},
): Observable<MessageEventLike> {
    return new Observable<MessageEventLike>((subscriber) => {
        const pump = ssePump(source, options);
        void (async () => {
            for (let f = await pump.next(); f; f = await pump.next()) {
                const { event: type, ...frame } = f;
                subscriber.next(
                    type === undefined ? frame : { ...frame, type },
                );
            }
            subscriber.complete();
        })();
        return () => {
            void pump.release();
        };
    });
}
