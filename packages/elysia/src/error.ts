// StitchError → Elysia HTTP response (mirrors @stitchapi/hono's error.ts and the Fastify
// error-handler). A failed stitch rejects with a `StitchError` (or a subclass such as
// `RateLimitError`) carrying the upstream `status`. Core's `failureReply` recognises it and decides the
// status, headers and body; this bridges that reply to Elysia's HTTP layer so a route calling a stitch needs no per-route try/catch: the
// plugin registers `stitchError.handler` as the app's `.onError`, or map by hand with
// `stitchError.map`.
//
// The two functions below are the implementations; the barrel exports only the `stitchError`
// namespace that faces them. They stay plain module functions so `plugin.ts` (and a bundler)
// reaches one of them without pulling the other in behind it.
//
// Web-standard: builds a plain `Response` (Fetch) — no `node:*`, so it runs under Bun, Node,
// Deno and the edge alike.
import type { ErrorContextLike } from './context';

import {
    type StitchErrorOptions,
    failureReply,
    isStitchFailure,
} from 'stitchapi/http-error';

export type { StitchErrorLike, StitchErrorOptions } from 'stitchapi/http-error';

/**
 * Map half of {@link stitchError}; the namespace carries the contract. Internal — the
 * barrel exports the namespace, not this.
 *
 * Map a thrown stitch failure to a JSON {@link Response}, or `undefined` when `err` is not a Stitch
 * error (so a caller can rethrow / fall through). The status is `502` by default; override it via
 * {@link StitchErrorOptions.status}.
 */
export function stitchErrorResponse(
    err: unknown,
    options: StitchErrorOptions = {},
): Response | undefined {
    const reply = failureReply(err, options);
    return reply && new Response(JSON.stringify(reply.body), reply);
}

/**
 * Handler half of {@link stitchError}; the namespace carries the contract. Internal — the
 * barrel exports the namespace, not this.
 *
 * Build an Elysia `.onError` handler that converts a Stitch failure into a JSON {@link Response}
 * (via {@link stitchErrorResponse} — `502` by default). Any non-Stitch error is left for Elysia's
 * default handling by returning `undefined`.
 */
export function stitchOnError(
    options: StitchErrorOptions = {},
): (ctx: ErrorContextLike) => Response | undefined {
    // Elysia calls `.onError` with a rich context; we only read `.error`. Returning a value short-
    // circuits the response; returning `undefined` lets Elysia's default error handling proceed.
    return (ctx: ErrorContextLike): Response | undefined =>
        stitchErrorResponse(ctx.error, options);
}

/**
 * The one name for "a stitch failed, turn it into HTTP" in this package — the guard, the
 * mapper and the `.onError` handler as one namespace, so the same concept reads the same way
 * across every `@stitchapi/*` host adapter (ADR 0012; the export-surface analogue of the
 * `secrets` / `duration` folds in core). The verb lives at the call site rather than in three
 * verb-prefixed top-level names:
 *
 * - `stitchError.is(err)` narrows an unknown error to a {@link StitchErrorLike}.
 * - `stitchError.map(err, options?)` returns a JSON {@link Response}, or `undefined` when `err`
 *   is not a stitch failure — so a caller can rethrow / fall through.
 * - `stitchError.handler(options?)` builds the `.onError` handler that does both for you. The
 *   plugin registers it for you unless you pass `onError: false`; call this directly only to
 *   wire your own options.
 *
 * ```ts
 * app.onError(stitchError.handler());
 * // configure the status (e.g. propagate the upstream status instead of 502):
 * //   app.onError(stitchError.handler({ status: (e) => e.status ?? 502 }))
 *
 * // …or map one error by hand:
 * //   const res = stitchError.map(err) ?? new Response('teapot', { status: 418 });
 * ```
 *
 * A facade, not a re-implementation: each member points at the module function above, so
 * `plugin.ts` keeps importing those directly and a bundler that reaches one member does not
 * weld the other two onto the consumer's path.
 */
export const stitchError = {
    is: isStitchFailure,
    map: stitchErrorResponse,
    handler: stitchOnError,
} as const;
