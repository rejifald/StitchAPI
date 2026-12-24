// `streamStitchSse`: stream a stitch's `.stream()` output to the client as Server-Sent Events. Core's
// `ssePump` makes the frames, the same on every host; this writes them through Hono's `streamSSE` and
// lets the pump go when Hono aborts the response (the client left).
//
// Edge-safe: built entirely on Hono's `streamSSE` (Fetch/Web Streams) — no `node:*`.
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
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
 * Stream a stitch's events to the client as SSE. Returns the `Response` produced by Hono's
 * `streamSSE`, so a handler is one line:
 *
 * ```ts
 * import { sseSurface } from 'stitchapi/sse';
 *
 * app.get('/chat', (c) => {
 *   const completion = c.get('stitch').stitch({ kind: sseSurface, path: '/v1/messages' });
 *   return streamStitchSse(c, completion.stream({ body: { prompt: c.req.query('q') } }), {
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
    c: Context,
    source: StitchEventSource<T>,
    options: StreamStitchSseOptions = {},
): Response {
    const pump = ssePump(source, options);
    // The client may have left before this call. Hono starts writing at once, so a run nobody will
    // read has to be let go first.
    if (c.req.raw.signal.aborted) void pump.release();
    const response = streamSSE(c, async (stream) => {
        stream.onAbort(() => pump.release());
        // `write`, not `writeSSE`: the frame is already checked and serialised.
        for (let f = await pump.next(); f; f = await pump.next())
            await stream.write(sseFrame(f));
    });
    // Over Hono's own, so every host answers with the same ones.
    for (const [name, value] of Object.entries(SSE_HEADERS))
        response.headers.set(name, value);
    return response;
}
