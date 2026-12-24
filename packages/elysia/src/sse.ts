// `streamStitchSse`: stream a stitch's `.stream()` output to the client as Server-Sent Events. Core's
// `ssePump` makes the frames, the same on every host; this carries them in a `ReadableStream` and lets
// the pump go when the stream is cancelled (the client left).
//
// Web-standard: returns a plain `Response` whose body is a `ReadableStream` — no `node:*`, so it runs
// under Bun, Node, Deno and the edge alike. Return it straight from an Elysia handler.
import {
    SSE_HEADERS,
    type SseEmitOptions,
    type StitchEventSource,
    sseFrame,
    ssePump,
} from 'stitchapi/sse-emit';

export type { StitchEventSource };

/** How each `delta` / terminal `error` becomes an SSE message (see {@link SseEmitOptions}). */
export type StreamStitchSseOptions = SseEmitOptions;

/**
 * Stream a stitch's events to the client as SSE. Returns a Web-standard {@link Response} with a
 * `text/event-stream` body, so an Elysia handler is one line:
 *
 * ```ts
 * import { sseSurface } from 'stitchapi/sse';
 *
 * app.get('/chat', ({ stitch, query }) => {
 *   const completion = stitch.stitch({ kind: sseSurface, path: '/v1/messages' });
 *   return streamStitchSse(completion.stream({ body: { prompt: query.q } }), {
 *     delta: (chunk: any) => chunk.data,
 *   });
 * });
 * ```
 *
 * Each `delta` becomes one frame. A run that succeeds ends with an `event: done` frame, one that fails
 * with `event: stitch-error` and a generic `{ status, message }` (the raw message is withheld; opt in
 * via `error`); every other event (`start`/`progress`/`result`/…) is consumed but not forwarded. A
 * client that disconnects aborts the stitch.
 */
export function streamStitchSse<T>(
    source: StitchEventSource<T>,
    options: StreamStitchSseOptions = {},
): Response {
    const pump = ssePump(source, options);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>(
        {
            // One frame per pull, so a slow client holds the stitch back instead of filling memory.
            async pull(controller) {
                const frame = await pump.next();
                if (frame) controller.enqueue(encoder.encode(sseFrame(frame)));
                else controller.close();
            },
            cancel() {
                void pump.release();
            },
        },
        // Nothing runs until the body is read: a client that has already left never starts the stitch.
        { highWaterMark: 0 },
    );
    return new Response(body, { headers: SSE_HEADERS });
}
