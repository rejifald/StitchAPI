// stitch stream → Fastify SSE reply. A stitch's `.stream()` (and a `StitchResult.stream()`) is an
// `AsyncGenerator<StitchEvent>`; an SSE endpoint wants `text/event-stream` frames. Core's `ssePump`
// makes the frames, the same on every host; this writes them to `reply.raw` (Fastify ships no
// `reply.sse` of its own) and lets the pump go when the client leaves.
import type { FastifyReply } from 'fastify';
import {
    SSE_HEADERS,
    type SseEmitOptions,
    type StitchEventSource,
    sseFrame,
    ssePump,
} from 'stitchapi/sse-emit';

/** How each `delta` / terminal `error` becomes an SSE frame (see {@link SseEmitOptions}). */
export type StreamStitchSseOptions = SseEmitOptions;

/**
 * Stream a stitch's output to a Fastify {@link FastifyReply} as Server-Sent Events. Pass the
 * stitch's `.stream()` generator (or any `StitchEventSource`): each `delta` becomes one SSE frame. A
 * run that succeeds ends with an `event: done` frame, one that fails with `event: stitch-error` and a
 * generic `{ status, message }` (the raw message is withheld; opt in via `error`). The other events
 * (`start` / `progress` / `drift` / `result`) are control signals and are not forwarded to the client.
 *
 * Takes over the reply via `reply.hijack()` and writes raw frames, so do **not** also `send()`
 * from the same handler. Headers already set on the reply (a CORS plugin's, a request id) are sent
 * too, under the SSE ones. Resolves once the response is fully written, or the client disconnects,
 * which aborts the stitch.
 *
 * ```ts
 * app.get('/chat', (req, reply) =>
 *   streamStitchSse(reply, chat.stream({ query: { q: req.query.q } }),
 *                 { delta: (c: any) => c.text }),
 * );
 * ```
 */
export async function streamStitchSse<T>(
    reply: FastifyReply,
    source: StitchEventSource<T>,
    options: StreamStitchSseOptions = {},
): Promise<void> {
    const pump = ssePump(source, options);
    const res = reply.raw;
    // Take control of the reply: we own the socket from here, Fastify won't try to send.
    reply.hijack();
    if (res.destroyed) {
        // The client left before this call: no `close` is coming, and nobody will read the run.
        await pump.release();
        return;
    }
    const onClose = (): void => {
        void pump.release();
    };
    res.on('close', onClose);

    if (!res.headersSent) {
        // Fastify writes the headers set on `reply` when it sends, and after a hijack it never does.
        for (const [name, value] of Object.entries(reply.getHeaders()))
            if (value !== undefined) res.setHeader(name, value);
        res.writeHead(200, SSE_HEADERS);
        // Push the headers now, so the client opens the stream without waiting for the first delta.
        res.flushHeaders();
    }
    for (let f = await pump.next(); f; f = await pump.next())
        res.write(sseFrame(f));

    res.off('close', onClose);
    // Harmless when the client has already gone.
    res.end();
}
