// @stitchapi/next — Next.js helpers for StitchAPI.
//
// Next App Router route handlers are Web-standard: they take a `Request` and return
// a `Response`. So a stitch already runs in one directly — `const api = seam(...)`,
// then call it in the handler. What's worth a helper is the two bits you'd otherwise
// hand-roll on the Web platform:
//
// - `streamStitchSse(stitch.stream())` — turn a streaming stitch into a `text/event-stream`
//   `Response` (the Web-standard twin of `@stitchapi/express`'s `streamStitchSse`,
//   which targets a Node `ServerResponse`).
// - `stitchError` — one namespace for "a stitch failed, turn it into HTTP": `.is(err)`
//   narrows an unknown error, `.map(err)` maps a thrown `StitchError` to a `Response`
//   with a safe status (default 502), or `undefined` for anything else so the caller can
//   rethrow it untouched. The same spelling every other `@stitchapi` host adapter exports
//   (ADR 0012; the export-surface analogue of the `secrets` fold in core). There is no
//   `.handler`: a route handler is its own `Request → Response` function, so Next has no
//   central error hook to register one on.
//
// Built on Web standards (`Response`, `ReadableStream`, `TextEncoder`) only — no
// `next` import — so the same helpers work in Next route handlers, Remix, SvelteKit
// endpoints, Bun, Deno, and Workers. `stitchapi` is the only peer dependency.
import {
    type StitchErrorOptions,
    failureReply,
    isStitchFailure,
} from 'stitchapi/http-error';
import {
    SSE_HEADERS,
    type SseEmitOptions,
    type StitchEventSource,
    sseFrame,
    ssePump,
} from 'stitchapi/sse-emit';

// ---------------------------------------------------------------------------
// SSE Response
// ---------------------------------------------------------------------------

// The frames come ready from core's `ssePump`, the same on every host; this file keeps only the
// Web-standard `Response` that carries them.
export type { StitchEventSource };

export interface StreamStitchSseOptions extends SseEmitOptions {
    /** Extra response headers (merged over the SSE defaults). */
    headers?: Record<string, string>;
    /** Abort the stitch when this fires: pass the route handler's `request.signal`. A runtime that
     * cancels the response body when the client leaves aborts the stitch without it. */
    signal?: AbortSignal;
}

/**
 * Stream a stitch's events as a `text/event-stream` `Response`. Each `delta` becomes
 * one frame. A run that succeeds ends with an `event: done` frame, one that fails with
 * `event: stitch-error` and a generic `{ status, message }` (the raw message is withheld; opt in via
 * `error`). Frames are made as the client reads them, and a client that leaves aborts the stitch.
 *
 * ```ts
 * // app/api/chat/route.ts
 * import { streamStitchSse } from '@stitchapi/next';
 *
 * export async function POST(request: Request) {
 *     const { prompt } = await request.json();
 *     return streamStitchSse(chat({ body: { prompt } }).stream(), {
 *         delta: (c) => String(c),
 *         signal: request.signal, // abort the upstream if the client leaves
 *     });
 * }
 * ```
 */
export function streamStitchSse<T>(
    source: StitchEventSource<T>,
    options: StreamStitchSseOptions = {},
): Response {
    const pump = ssePump(source, options);
    const release = (): void => {
        void pump.release();
    };
    if (options.signal?.aborted) release();
    else options.signal?.addEventListener('abort', release, { once: true });

    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>(
        {
            // One frame per pull, so a slow client holds the stitch back instead of filling memory.
            async pull(controller) {
                const frame = await pump.next();
                if (frame) {
                    controller.enqueue(encoder.encode(sseFrame(frame)));
                    return;
                }
                options.signal?.removeEventListener('abort', release);
                controller.close();
            },
            cancel: release,
        },
        // Nothing runs until the body is read: a client that has already left never starts the stitch.
        { highWaterMark: 0 },
    );

    const headers = new Headers(SSE_HEADERS);
    for (const [name, value] of Object.entries(options.headers ?? {}))
        headers.set(name, value);
    return new Response(body, { headers });
}

// ---------------------------------------------------------------------------
// Error Response
// ---------------------------------------------------------------------------

export type { StitchErrorLike, StitchErrorOptions } from 'stitchapi/http-error';

// The implementation behind the `stitchError` namespace at the end of this section; only that
// namespace is exported. It stays a plain module function, so the namespace is a thin facade.
/**
 * Map half of `stitchError`; the namespace carries the contract. Internal — the barrel
 * exports the namespace, not this.
 *
 * Map a thrown `StitchError` to a JSON `Response`, or `undefined` when `err` is not a Stitch
 * error — so the caller can rethrow / fall through.
 *
 * The reply is core's `failureReply`: `{ error: { status, message } }` with the reason phrase as the
 * message, and `Retry-After` when the failure says how long to wait. The raw `err.message` is **not**
 * echoed unless {@link StitchErrorOptions.disclose} or {@link StitchErrorOptions.body} says so.
 */
function stitchErrorResponse(
    err: unknown,
    options: StitchErrorOptions = {},
): Response | undefined {
    const reply = failureReply(err, options);
    return reply && new Response(JSON.stringify(reply.body), reply);
}

/**
 * The one name for "a stitch failed, turn it into HTTP" in this package — the guard and the
 * mapper as one namespace, so the same concept reads the same way across every `@stitchapi/*`
 * host adapter (ADR 0012; the export-surface analogue of the `secrets` / `duration` folds in
 * core). The verb lives at the call site rather than in two verb-prefixed top-level names:
 *
 * - `stitchError.is(err)` narrows an unknown error to a {@link StitchErrorLike}.
 * - `stitchError.map(err, options?)` returns a JSON `Response`, or `undefined` when `err` is
 *   not a stitch failure — so the caller can rethrow / fall through.
 *
 * ```ts
 * try {
 *     return Response.json(await getUser({ params: { id } }));
 * } catch (err) {
 *     const mapped = stitchError.map(err);
 *     if (mapped) return mapped; // undefined → not a StitchError
 *     throw err;
 * }
 * ```
 *
 * **No `.handler` here, deliberately.** The other hosts expose one because they have a central
 * error hook to register it on — Express's error middleware, Fastify's `setErrorHandler`,
 * Hono's and Elysia's `onError`. A Next App Router route handler has no such hook: each
 * handler is its own `Request → Response` function, so mapping happens in that handler's own
 * `catch`. A `handler()` here would have nowhere to be registered.
 *
 * A facade, not a re-implementation: each member points at the module function above.
 */
export const stitchError = {
    is: isStitchFailure,
    map: stitchErrorResponse,
} as const;
