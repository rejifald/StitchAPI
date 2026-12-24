// The three bridges between core primitives and the NestJS world (ADR 0006
// Decisions 6-8). None of them CHANGES core — they are built ON it: `nestLoggerSink` and
// `fromNestConfig` DELEGATE to core's `loggerSink` / `credential.from` (passing Nest-flavored
// level/format/source adapters), and `nestBorrowStore` wraps a `StitchStore`. A TraceSink,
// a `Secret` thunk, and a StitchStore are all existing extension points.
import { Logger } from '@nestjs/common';
import { loggerSink as coreLoggerSink } from 'stitchapi';
import type {
    LoggerLike as CoreLoggerLike,
    StitchStore,
    TraceSink,
} from 'stitchapi';
import { credential } from 'stitchapi/auth';
import { traceView } from 'stitchapi/trace';

/**
 * The minimal logger surface this sink calls — declared structurally so Nest's
 * `Logger` satisfies it and a plain `{ log, warn, error, debug, verbose }` test
 * double works too. `debug`/`verbose` are optional and guarded at the call site,
 * so a partial logger (or one whose level hides them) is fine.
 */
export interface NestLoggerLike {
    log(message: string): void;
    warn(message: string): void;
    error(message: string): void;
    debug?(message: string): void;
    verbose?(message: string): void;
}

/** Options for {@link nestLoggerSink}. */
export interface NestLoggerSinkOptions {
    /**
     * Emit the happy-path lifecycle events: `start` → `debug`, `result` → `verbose`,
     * `done` → `debug`. Default `true`. They sit at `debug`/`verbose` precisely so
     * Nest's default log level hides them in production — raise the level to see them,
     * or set `false` to drop them and log only retries, drift findings, and errors.
     */
    lifecycle?: boolean;
}

/**
 * A {@link TraceSink} that forwards the stitch event stream to a Nest {@link Logger}
 * (or any {@link NestLoggerLike}), mapping each {@link StitchEvent} to a log level:
 *
 * - `error` → `error`
 * - `drift` → `error` / `warn` / `debug`, following the finding's `level`
 * - `progress` → `warn` when the phase is `retry` or `circuit` (the upstream is flaky
 *   or the breaker tripped), else `debug` (routine throttle / paginate / cache waits)
 * - `start` → `debug`, `result` → `verbose`, `done` → `debug` (only when `lifecycle`)
 * - `delta` → dropped (per-chunk streaming output — it is raw response data)
 *
 * SECURITY: a custom sink receives the **raw** event (core only redacts inside its own
 * built-in sinks), so a `start` event's `input.headers` still holds `authorization` /
 * `cookie` and a `delta`'s `chunk` is raw response data. This sink therefore logs
 * **only metadata** — name, method, redacted URL, status, attempt counts, drift
 * path/level, timing — never `event.input`, `event.data`, a `delta` chunk, or
 * `JSON.stringify(event)`, and it strips both the URL userinfo (`user:pass@`) and the
 * query (either can carry a credential — `?api_key=…`). That keeps it safe on a
 * secret-bearing seam independent of core's trace redaction.
 */
export function nestLoggerSink(
    logger: NestLoggerLike = new Logger('Stitch'),
    options: NestLoggerSinkOptions = {},
): TraceSink {
    const lifecycle = options.lifecycle ?? true;
    // DELEGATE the level→log dispatch (and the never-log-delta rule) to core's `loggerSink`,
    // supplying Nest's house style as a verbose-aware logger adapter; what to log at which level,
    // and the line itself, come from `traceView`, which holds no payload.
    return coreLoggerSink(toCoreLogger(logger), {
        levelOf: (event, ctx) => {
            const view = traceView(event, ctx);
            if (view === null) return null;
            const { type } = view;
            return !lifecycle &&
                (type === 'start' || type === 'result' || type === 'done')
                ? null
                : view.level;
        },
        format: (event, ctx) => traceView(event, ctx)?.message ?? null,
    });
}

// Adapt a Nest `Logger` to core's `LoggerLike`. Core's level vocabulary is
// error|warn|info|debug; Nest's is error|warn|log|debug|verbose. We route core `info` →
// Nest `verbose` (the level `result` lands on) and guard `debug`/`verbose`, which a partial
// logger — or one whose level hides them — may omit.
function toCoreLogger(logger: NestLoggerLike): CoreLoggerLike {
    return {
        error: (m) => logger.error(m),
        warn: (m) => logger.warn(m),
        info: (m) => logger.verbose?.(m),
        debug: (m) => logger.debug?.(m),
    };
}

/** The minimal slice of Nest's `ConfigService` this package needs — kept structural so
 * `@nestjs/config` is not even a peer dependency. */
export interface NestConfigServiceLike {
    getOrThrow<T = string>(key: string): T;
}

/**
 * A `ConfigService`-backed secret resolver — core's `credential.from(source, name)` bound to a Nest
 * `ConfigService`. Returns a synchronous `Secret` thunk (`() => string`) resolved at call time,
 * so the credential never lands on `__config` or in a trace. Pass it to any auth strategy:
 * `bearer(fromNestConfig(config)('API_TOKEN'))`.
 *
 * Resolution delegates to core: a missing key still throws (the `ConfigService.getOrThrow` error
 * propagates), and — like core's `env()` / `credential.from()` — an empty value is rejected too, so a
 * blank credential can never silently ride along.
 *
 * NOTE: `Secret` is synchronous, so this cannot fetch a rotating secret per call — that
 * is what `oauth2` / `cookieSession` are for (they refresh asynchronously via the vault).
 */
export function fromNestConfig(
    config: NestConfigServiceLike,
): (key: string) => () => string {
    // `getOrThrow` already throws on a missing key (Nest's own error); core's `credential.from`
    // adds the empty-value rejection and the `() => string` thunk shape, matching
    // `env()`/`credential.from()`.
    return (key: string) =>
        credential.from((name) => String(config.getOrThrow(name)), key);
}

/**
 * Wrap a store the package does **not** own: every verb the store has delegates, but `close` is
 * omitted, so a seam's `close()` never tears down a store the app passed in (ADR 0006
 * Decision 8). The app — not the package — disposes a store it provides.
 *
 * The optional capabilities — `increment`, `reserve`, and the `lease`/`release` pair — are
 * forwarded only when the store has them, so the borrowed view reports the store's real
 * capability: inventing one would call a method that is not there, and dropping one would quietly
 * turn a fleet-wide throttle into a per-process one (#882).
 */
export function nestBorrowStore(store: StitchStore): StitchStore {
    const borrowed: StitchStore = {
        get: (key) => store.get(key),
        set: (key, value, ttl) => store.set(key, value, ttl),
    };
    const increment = store.increment?.bind(store);
    if (increment) borrowed.increment = increment;
    const reserve = store.reserve?.bind(store);
    if (reserve) borrowed.reserve = reserve;
    // The lease pair travels together or not at all — half a semaphore can take a slot it can
    // never give back.
    const lease = store.lease?.bind(store);
    const release = store.release?.bind(store);
    if (lease && release) {
        borrowed.lease = lease;
        borrowed.release = release;
    }
    return borrowed;
}
