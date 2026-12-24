// stitch stream → Express SSE response. A stitch's `.stream()` (and a `StitchResult.stream()`) is an
// `AsyncIterable<StitchEvent>`; an SSE endpoint wants `text/event-stream` frames. Core's `ssePump`
// makes the frames, the same on every host; this writes them to Express's `res` (a Node
// `http.ServerResponse`) and lets the pump go when the client leaves.
import type { Request, Response } from 'express';
import {
    SSE_HEADERS,
    type SseEmitOptions,
    type StitchEventSource,
    sseFrame,
    ssePump,
} from 'stitchapi/sse-emit';

export type { StitchEventSource };

/**
 * How each `delta` / terminal `error` becomes an SSE frame (see {@link SseEmitOptions}) — the
 * host-parity shape, identical in `@stitchapi/{elysia,fastify,hono,nest}` because all of them
 * alias core's one `SseEmitOptions`.
 *
 * Express's extra `req` fallback is NOT on this type: it lives on
 * {@link ExpressStreamStitchSseOptions}, which is what {@link streamStitchSse} accepts. One
 * exported identifier denotes one structural contract (P9), so the name that is shared across
 * hosts keeps the shared shape and the divergent side is framework-qualified.
 */
export type StreamStitchSseOptions = SseEmitOptions;

/**
 * What {@link streamStitchSse} accepts: the shared {@link StreamStitchSseOptions} plus Express's
 * one framework-specific field. Framework-qualified (ADR 0012 rule 6 — the
 * `SolidStitchStore`/`SvelteStitchStore` precedent) precisely because it diverges from the shape
 * the other hosts ship under the shared name.
 */
export type ExpressStreamStitchSseOptions = SseEmitOptions & {
    /**
     * The Express request, when available. Express normally fires `close` on the *response* on
     * disconnect, but passing `req` lets the helper also listen on the request for
     * environments/proxies that signal disconnect there. Either aborts the stitch.
     */
    req?: Request;
};

/**
 * Stream a stitch's output to an Express {@link Response} as Server-Sent Events. Pass the stitch's
 * `.stream()` generator (or any `StitchEventSource`): each `delta` becomes one SSE frame. A run that
 * succeeds ends with an `event: done` frame, one that fails with `event: stitch-error` and a generic
 * `{ status, message }` (the raw message is withheld; opt in via `error`). The other events (`start` /
 * `progress` / `drift` / `result`) are control signals and are not forwarded to the client.
 *
 * Writes raw frames straight to the socket, so do **not** also `res.send()`/`res.json()` from the
 * same handler. Resolves once the response is fully written, or the client disconnects (`res` emits
 * `close`), which aborts the stitch.
 *
 * ```ts
 * app.get('/chat', (req, res) =>
 *   streamStitchSse(res, chat.stream({ query: { q: req.query.q } }),
 *                   { delta: (c: any) => c.text, req }),
 * );
 * ```
 */
export async function streamStitchSse<T>(
    res: Response,
    source: StitchEventSource<T>,
    options: ExpressStreamStitchSseOptions = {},
): Promise<void> {
    const pump = ssePump(source, options);
    if (res.destroyed) {
        // The client left before this call: no `close` is coming, and nobody will read the run.
        await pump.release();
        return;
    }
    const { req } = options;
    const onClose = (): void => {
        void pump.release();
    };
    // A request also emits `close` once its body has been read, with the client still listening.
    const onReqClose = (): void => {
        if (!req?.complete || req.socket.destroyed) onClose();
    };
    res.on('close', onClose);
    req?.on('close', onReqClose);

    if (!res.headersSent) {
        res.writeHead(200, SSE_HEADERS);
        // Push the headers now, so the client opens the stream without waiting for the first delta.
        res.flushHeaders();
    }
    for (let f = await pump.next(); f; f = await pump.next())
        res.write(sseFrame(f));

    res.off('close', onClose);
    req?.off('close', onReqClose);
    // Harmless when the client has already gone.
    res.end();
}
