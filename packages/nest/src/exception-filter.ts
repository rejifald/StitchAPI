// StitchError → Nest HttpException (ADR 0006 Decision 10 follow-up). A failed stitch
// throws a `StitchError` (or a subclass such as `RateLimitError`) carrying the upstream `status`
// (packages/core/src/types.ts). Core's `failureReply` recognises it and decides the status, headers and
// body; this bridges that reply to Nest's HTTP layer so a controller calling a stitch needs no per-handler try/catch and no hand-rolled
// @Catch filter.
//
// The barrel exports only the `stitchError` namespace and the filter class (which stays top-level: it
// is DI-registered, the Nest idiom ADR 0012 rule 1 blesses).
import {
    type ArgumentsHost,
    Catch,
    HttpException,
    type HttpServer,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import {
    type FailureReply,
    type StitchErrorOptions,
    failureReply,
    isStitchFailure,
} from 'stitchapi/http-error';

export type { StitchErrorLike, StitchErrorOptions } from 'stitchapi/http-error';

// An `HttpException` carries a status and a body. The raw error stays on `cause`, for the server's log.
const toException = (reply: FailureReply, cause: unknown): HttpException =>
    new HttpException(
        reply.body as string | Record<string, unknown>,
        reply.status,
        { cause },
    );

/**
 * Map half of {@link stitchError}; the namespace carries the contract. Internal — the
 * barrel exports the namespace, not this.
 *
 * Map a thrown stitch failure to a Nest {@link HttpException}, or `undefined` when `err`
 * is not a {@link StitchErrorLike} (so a caller can rethrow it untouched). The status is
 * `502` by default; override it via {@link StitchErrorOptions.status}.
 *
 * The body is the shared `{ error: { status, message } }` with the reason phrase as the message. The
 * raw `err.message` is **not** forwarded unless {@link StitchErrorOptions.disclose} or
 * {@link StitchErrorOptions.body} says so; the original error is the exception's `cause`, for
 * server-side logging. An `HttpException` carries no headers, so `Retry-After` is sent by
 * {@link StitchExceptionFilter} only.
 */
export function toHttpException(
    err: unknown,
    options: StitchErrorOptions = {},
): HttpException | undefined {
    const reply = failureReply(err, options);
    return reply && toException(reply, err);
}

/**
 * The one name for "a stitch failed, turn it into HTTP" in this package — the guard and the
 * mapper as one namespace, so the same concept reads the same way across every `@stitchapi/*`
 * host adapter (ADR 0012; the export-surface analogue of the `secrets` / `duration` folds in
 * core). The verb lives at the call site rather than in two verb-prefixed top-level names:
 *
 * - `stitchError.is(err)` narrows an unknown error to a {@link StitchErrorLike}.
 * - `stitchError.map(err, options?)` returns a Nest {@link HttpException}, or `undefined` when
 *   `err` is not a stitch failure — so a caller can rethrow it untouched.
 *
 * ```ts
 * // inside a hand-rolled filter or an interceptor:
 * throw stitchError.map(err, { status: (e) => e.status ?? 502 }) ?? err;
 * ```
 *
 * **No `.handler` here, deliberately.** The other hosts expose one because their error hook
 * takes a plain function; Nest's takes a filter **instance**, resolved by the DI container and
 * registered with `useGlobalFilters` or an `APP_FILTER` provider. So the handler stays the
 * top-level {@link StitchExceptionFilter} class — the Nest idiom, and what ADR 0012 rule 1
 * blesses for a host adapter's primary surface. Folding a `useClass`-able class behind a
 * namespace member would break `{ provide: APP_FILTER, useClass: … }` for no naming gain.
 *
 * A facade, not a re-implementation: each member points at the module function above, so the
 * filter keeps calling those directly and a bundler that reaches one member does not weld the
 * other onto the consumer's path.
 */
export const stitchError = {
    is: isStitchFailure,
    map: toHttpException,
} as const;

/**
 * A global exception filter that converts a {@link StitchErrorLike} into an
 * {@link HttpException} (via {@link stitchError}`.map` — `502` by default) and lets Nest
 * render it, with `Retry-After` when the failure says how long to wait; every other exception is delegated to Nest's default handling, unchanged.
 * Register it globally so controllers calling stitches need no try/catch:
 *
 * ```ts
 * // main.ts — like any BaseExceptionFilter subclass, it needs the HTTP adapter:
 * app.useGlobalFilters(new StitchExceptionFilter(app.getHttpAdapter()));
 * // configure the status (e.g. propagate the upstream status instead of 502):
 * //   new StitchExceptionFilter(app.getHttpAdapter(), { status: (e) => e.status ?? 502 })
 * // …or as a provider (the adapter is resolved for you):
 * //   { provide: APP_FILTER, useClass: StitchExceptionFilter }
 * ```
 */
@Catch()
export class StitchExceptionFilter extends BaseExceptionFilter {
    constructor(
        applicationRef?: HttpServer,
        private readonly options: StitchErrorOptions = {},
    ) {
        super(applicationRef);
    }

    override catch(exception: unknown, host: ArgumentsHost): void {
        const reply = failureReply(exception, this.options);
        if (reply) this.setHeaders(reply.headers, host);
        super.catch(reply ? toException(reply, exception) : exception, host);
    }

    // Nest's base filter writes the body and the status, never a header.
    private setHeaders(
        headers: Record<string, string>,
        host: ArgumentsHost,
    ): void {
        const adapter =
            this.applicationRef ?? this.httpAdapterHost?.httpAdapter;
        if (!adapter) return;
        const response: unknown = host.getArgByIndex(1);
        if (adapter.isHeadersSent(response)) return;
        for (const [name, value] of Object.entries(headers))
            adapter.setHeader(response, name, value);
    }
}
