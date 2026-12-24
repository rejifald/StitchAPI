// A Pino TraceSink for StitchAPI — the logger-specific twin of core's `loggerSink`
// and `@stitchapi/nest`'s NestJS-flavored `loggerSink`. It forwards the stitch event
// stream to a Pino logger, mapping each {@link StitchEvent} to a Pino level and the
// STRUCTURED record Pino is built for: `logger.info({ stitch, method, url, … }, msg)`.
//
// Bring your own pino. The sink imports no logger — it talks to a tiny structural
// {@link PinoLoggerLike} surface, so a real `pino()` instance, a child logger, and a
// plain test double all satisfy it (mirroring core's "contract, not dependency"
// stance). `pino` is the single peer dependency.
import type { StitchEvent, TraceContext, TraceSink } from 'stitchapi';
import { traceView } from 'stitchapi/trace';

// ---------------------------------------------------------------------------
// logger contract
// ---------------------------------------------------------------------------

/**
 * A single Pino log method. Pino accepts both shapes — `log(msg)` and the structured
 * `log(mergingObject, msg)` — so this is declared as the union to keep a real pino
 * instance and a minimal test double interchangeable. This sink always calls the
 * structured form (`obj, msg`).
 */
export interface PinoLogFn {
    (obj: object, msg?: string): void;
    (msg: string): void;
}

/**
 * The minimal slice of a Pino logger this sink calls — declared structurally so a real
 * `pino()` instance, a `logger.child({ … })`, and a plain `{ error, warn, info, debug,
 * trace }` test double all satisfy it. `child` is optional and never required by this
 * sink (it is exposed only so a caller can compose one), so a partial logger is fine.
 */
export interface PinoLoggerLike {
    error: PinoLogFn;
    warn: PinoLogFn;
    info: PinoLogFn;
    debug: PinoLogFn;
    trace: PinoLogFn;
    child?: (bindings: object) => PinoLoggerLike;
}

/** Options for {@link pinoSink}. */
export interface PinoSinkOptions {
    /**
     * Emit the happy-path lifecycle events: `start` → `debug`, `result` → `info`,
     * `done` → `debug`. Default `true`. `start`/`done` sit at `debug` so a production
     * pino level (`info`) hides them by default; set `false` to drop the lifecycle
     * entirely and log only retries, drift findings, and errors.
     *
     * DELIBERATE DIVERGENCE (contract P8): `@stitchapi/sentry`'s same-named
     * `lifecycle` defaults to `false`. Pino log lines are cheap and level-filtered,
     * so the lifecycle is on by default here; Sentry breadcrumbs/events cost quota,
     * so it is off by default there.
     */
    lifecycle?: boolean;
}

// ---------------------------------------------------------------------------
// the sink
// ---------------------------------------------------------------------------

/**
 * A {@link TraceSink} that forwards the stitch event stream to a Pino logger (or any
 * {@link PinoLoggerLike}), mapping each {@link StitchEvent} to a Pino level and logging
 * the STRUCTURED form Pino is designed for — a metadata object plus a short message:
 *
 * - `error` → `error`
 * - `drift` → `error` / `warn` / `debug`, following the finding's `level`
 * - `progress` → `warn` when the phase is `retry` or `circuit` (the upstream is flaky
 *   or the breaker tripped), else `debug` (routine throttle / paginate / cache waits)
 * - `start` → `debug`, `result` → `info`, `done` → `debug` (only when `lifecycle`)
 * - `delta` → dropped (per-chunk streaming output — it is raw response data)
 *
 * SECURITY: a custom sink receives the **raw** event (core only redacts inside its own
 * built-in sinks), so a `start` event's `input.headers` still holds `authorization` /
 * `cookie` and a `delta`'s `chunk` is raw response data. This sink therefore logs
 * **only metadata** — name, method, redacted URL, status, attempt counts, drift
 * path/level/change, phase, waited timing — never `event.input`, `event.data`, a
 * `delta` chunk, or `JSON.stringify(event)`, and it strips both the URL userinfo
 * (`user:pass@`) and the query (either can carry a credential — `?api_key=…`). That
 * keeps it safe on a secret-bearing seam independent of core's trace redaction.
 *
 * @example
 * ```ts
 * import { seam } from 'stitchapi';
 * import { pinoSink } from '@stitchapi/pino';
 * import pino from 'pino';
 *
 * const api = seam({ trace: pinoSink(pino()) });
 * ```
 */
export function pinoSink(
    logger: PinoLoggerLike,
    options: PinoSinkOptions = {},
): TraceSink {
    const lifecycle = options.lifecycle ?? true;
    return {
        handle(event: StitchEvent, ctx: TraceContext): void {
            // `traceView` is the metadata-only reading; `null` ⇒ never logged.
            const view = traceView(event, ctx);
            if (view === null) return;
            const { type } = view;
            if (
                !lifecycle &&
                (type === 'start' || type === 'result' || type === 'done')
            )
                return;
            // Pino's structured form: a metadata-only `obj` plus a short message. The
            // `stitch` name is on every record so log queries can pivot on it.
            logger[view.level](
                { stitch: view.name, ...view.fields },
                view.message,
            );
        },
        // Logging is synchronous; nothing is buffered to drain.
    };
}
