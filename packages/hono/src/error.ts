// StitchError → Hono HTTPException (mirrors @stitchapi/nest's exception-filter). A failed stitch
// rejects with a `StitchError` (or a subclass such as `RateLimitError`) carrying the upstream
// `status`. Core's `failureReply` recognises it and decides the status, headers and body; this bridges
// that reply to Hono's HTTP layer so a handler calling a stitch needs no per-route try/catch: register `stitchError.handler` as the
// app's `onError`, or map by hand with `stitchError.map`.
//
// The two functions below are the implementations; the barrel exports only the `stitchError`
// namespace that faces them. They stay plain module functions so this package's own call sites
// (and a bundler) reach one of them without pulling the other in behind it.
//
// Edge-safe: imports only Hono's `HTTPException` (Fetch-based) — no `node:*`.
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
    type FailureReply,
    type StitchErrorOptions,
    failureReply,
    genericReply,
    isStitchFailure,
} from 'stitchapi/http-error';

export type { StitchErrorLike, StitchErrorOptions } from 'stitchapi/http-error';

const toResponse = (reply: FailureReply): Response =>
    new Response(JSON.stringify(reply.body), reply);

/**
 * Map half of {@link stitchError}; the namespace carries the contract. Internal — the
 * barrel exports the namespace, not this.
 *
 * Map a thrown stitch failure to a Hono {@link HTTPException}, or `undefined` when `err` is not a
 * Stitch error (so a caller can rethrow it untouched). The status is `502` by default; override it
 * via {@link StitchErrorOptions.status}.
 */
export function toHttpException(
    err: unknown,
    options: StitchErrorOptions = {},
): HTTPException | undefined {
    const reply = failureReply(err, options);
    // Carried on the exception's `res`, so `getResponse()` renders this reply: a bare `message` would
    // be echoed into the body.
    return (
        reply &&
        new HTTPException(reply.status as ContentfulStatusCode, {
            res: toResponse(reply),
        })
    );
}

/**
 * Handler half of {@link stitchError}; the namespace carries the contract. Internal — the
 * barrel exports the namespace, not this.
 *
 * Build a Hono `onError` handler that converts a Stitch failure into an {@link HTTPException} (via
 * {@link toHttpException} — `502` by default) and lets Hono render it; an already-thrown
 * `HTTPException` is honoured as-is. Every other error is logged and answered with a generic `500`
 * of the same shape: `onError` is Hono's last handler, so an error rethrown from it leaves the app.
 */
export function stitchOnError(
    options: StitchErrorOptions = {},
): (err: Error, c: Context) => Response | Promise<Response> {
    return (err: Error, _c: Context) => {
        if (err instanceof HTTPException) return err.getResponse();
        const mapped = toHttpException(err, options);
        if (mapped) return mapped.getResponse();
        // What Hono's own default handler does with an error nobody handled.
        console.error(err);
        return toResponse(genericReply(500));
    };
}

/**
 * The one name for "a stitch failed, turn it into HTTP" in this package — the guard, the
 * mapper and the `onError` handler as one namespace, so the same concept reads the same way
 * across every `@stitchapi/*` host adapter (ADR 0012; the export-surface analogue of the
 * `secrets` / `duration` folds in core). The verb lives at the call site rather than in three
 * verb-prefixed top-level names:
 *
 * - `stitchError.is(err)` narrows an unknown error to a {@link StitchErrorLike}.
 * - `stitchError.map(err, options?)` returns a Hono {@link HTTPException}, or `undefined` when
 *   `err` is not a stitch failure — so a caller can rethrow it untouched.
 * - `stitchError.handler(options?)` builds the `onError` handler that does both for you.
 *
 * ```ts
 * app.onError(stitchError.handler());
 * // configure the status (e.g. propagate the upstream status instead of 502):
 * //   app.onError(stitchError.handler({ status: (e) => e.status ?? 502 }))
 *
 * // …or map one error by hand:
 * //   throw stitchError.map(err) ?? err;
 * ```
 *
 * A facade, not a re-implementation: each member points at the module function above, so this
 * package's own `middleware`/plugin code keeps importing those directly and a bundler that
 * reaches one member does not weld the other two onto the consumer's path.
 */
export const stitchError = {
    is: isStitchFailure,
    map: toHttpException,
    handler: stitchOnError,
} as const;
