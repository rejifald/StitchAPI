// A self-contained logger → TraceSink bridge for Fastify's built-in Pino logger
// (`fastify.log` / `request.log`). It is deliberately INLINED here — not imported from
// `@stitchapi/pino` or `@stitchapi/nest` — so this plugin is a single, independently
// mergeable unit with no cross-package coupling. The mapping mirrors the house style of
// the Nest bridge (`packages/nest/src/bridges.ts`), adapted to Pino's level vocabulary.
import type { StitchEvent, TraceContext, TraceSink } from 'stitchapi';
import { traceView } from 'stitchapi/trace';

/**
 * The minimal logger surface this sink calls — declared structurally so Fastify's
 * `fastify.log` / `request.log` (a Pino `FastifyBaseLogger`) satisfies it, and a plain
 * `{ error, warn, info, debug }` test double works too. This is exactly Pino's
 * level-method shape, which is also core's own `LoggerLike`.
 */
export interface FastifyLoggerLike {
    error(message: string): void;
    warn(message: string): void;
    info(message: string): void;
    debug(message: string): void;
}

export interface FastifyLoggerSinkOptions {
    /**
     * Emit the happy-path lifecycle events (`start` → `debug`, `result` → `info`,
     * `done` → `debug`). Default `true`. They sit at `debug`/`info` so a production log
     * level naturally hides the noisy ones — set `false` to drop them entirely and log
     * only retries, drift findings, and errors.
     */
    lifecycle?: boolean;
}

/**
 * A {@link TraceSink} that forwards the stitch event stream to Fastify's built-in Pino
 * logger (or any {@link FastifyLoggerLike}), mapping each {@link StitchEvent} to a Pino
 * level: `error` → `error`, a flaky `progress` (`retry`/`circuit`) → `warn`, `drift` → its
 * finding level, the happy-path lifecycle (`start`/`result`/`done`) → `debug`/`info`, and a
 * `delta` chunk is **never** logged (it is raw response data).
 *
 * Used by the plugin to bridge `fastify.log` into the seam (see `logger` option). It logs
 * **only metadata**, so it is safe on a secret-bearing seam regardless of core's own trace
 * redaction: each line is `traceView`'s message (`stitchapi/trace`), which holds no payload, URL
 * userinfo or query.
 */
export function fastifyLoggerSink(
    logger: FastifyLoggerLike,
    options: FastifyLoggerSinkOptions = {},
): TraceSink {
    const lifecycle = options.lifecycle ?? true;
    return {
        handle(event: StitchEvent, ctx: TraceContext): void {
            const view = traceView(event, ctx);
            if (view === null) return;
            const { type } = view;
            if (
                !lifecycle &&
                (type === 'start' || type === 'result' || type === 'done')
            )
                return;
            logger[view.level](view.message);
        },
        // Logging is synchronous; nothing is buffered to drain.
    };
}
