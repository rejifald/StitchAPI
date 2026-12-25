// @stitchapi/sentry — a Sentry TraceSink for StitchAPI.
//
// The logger sinks (`@stitchapi/pino`, core's `loggerSink`) and the OTLP bridge
// cover logs and traces; Sentry's model is different — a trail of **breadcrumbs**
// leading up to a **captured error**. This sink maps the stitch event stream onto
// that: routine events become breadcrumbs (category `stitch`), and an `error` event
// is captured as a Sentry issue with the call's context — so the breadcrumb trail is
// attached automatically.
//
// Bring your own Sentry. The sink imports no SDK — it talks to a tiny structural
// {@link SentryLike} surface that `@sentry/node`, `@sentry/browser`, `@sentry/react`,
// and friends all satisfy (`import * as Sentry from '@sentry/node'`). So there is no
// `@sentry/*` dependency, and a test double is a drop-in.
//
// SECURITY: a custom TraceSink receives the RAW event — core only redacts inside its
// own built-in sinks. So this sends **metadata only** (name, method, redacted URL,
// status, attempt counts, drift path/level/change, phase, timing) and NEVER
// `event.input` (its headers carry the live `authorization`/`cookie`), `event.data`,
// or a `delta` chunk. Its text comes from core's `traceView`, not from the event. Both the URL
// userinfo (`user:pass@`) and the query string are dropped — either can carry a credential
// (`?api_key=…`).
import type {
    AtLeastOne,
    StitchEvent,
    TraceContext,
    TraceSink,
} from 'stitchapi';
import { compact } from 'stitchapi';
import { type TraceView, traceView } from 'stitchapi/trace';

// ---------------------------------------------------------------------------
// Sentry contract (structural — any @sentry/* SDK satisfies it)
// ---------------------------------------------------------------------------

/** Sentry severity levels. */
export type SentryLevel = 'fatal' | 'error' | 'warning' | 'info' | 'debug';

/** A Sentry breadcrumb (the subset this sink sets). */
export interface SentryBreadcrumb {
    category?: string;
    message?: string;
    level?: SentryLevel;
    type?: string;
    data?: Record<string, unknown>;
}

/** The capture context this sink passes to `captureMessage`. */
export interface SentryCaptureContext {
    level?: SentryLevel;
    tags?: Record<string, string | number | boolean>;
    extra?: Record<string, unknown>;
}

/** The minimal slice of a Sentry SDK this sink calls — declared structurally so a
 * real `@sentry/node` / `@sentry/browser` / `@sentry/react` namespace, a Hub, and a
 * plain test double are all interchangeable. */
export interface SentryLike {
    addBreadcrumb(breadcrumb: SentryBreadcrumb): void;
    captureMessage(
        message: string,
        context?: SentryCaptureContext | SentryLevel,
    ): unknown;
}

/** Options for {@link sentrySink}. */
export interface SentrySinkOptions {
    /**
     * Breadcrumb the happy-path lifecycle (`start` / `result` / `done`). Default
     * `false` — these are noisy in Sentry, where breadcrumbs matter most just before
     * an error. Retries, circuit trips, and drift findings are always breadcrumbed.
     *
     * DELIBERATE DIVERGENCE (contract P8): `@stitchapi/pino`'s same-named
     * `lifecycle` defaults to `true`. Sentry breadcrumbs/events cost quota, so the
     * lifecycle is off by default here; pino log lines are cheap and
     * level-filtered, so it is on by default there.
     */
    lifecycle?: boolean;
    /**
     * Capture Sentry issues via `captureMessage`: `errors` for every `error` event
     * (default `true`) and `drift` for an **error-level** `drift` finding (a breaking
     * API change; default `false`). `capture: false` disables both — only breadcrumbs
     * are left (e.g. when your framework already reports the error to Sentry and you
     * just want the stitch trail). `capture: true` (or omitting the option) resolves
     * both sub-fields to the defaults above. Pass a {@link SentryCaptureOptions}
     * envelope to set them independently.
     */
    capture?: boolean | AtLeastOne<SentryCaptureOptions>;
}

/** Envelope for {@link SentrySinkOptions.capture} (CONTRACT.md P24). */
export interface SentryCaptureOptions {
    /** Capture `error` events as Sentry issues via `captureMessage`. Default `true`. */
    errors?: boolean;
    /**
     * Also capture an **error-level** `drift` finding (a breaking API change) as its
     * own Sentry issue, not just a breadcrumb. Default `false`.
     */
    drift?: boolean;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Resolve {@link SentrySinkOptions.capture} to its two booleans (P24 envelope). */
function resolveCapture(
    capture: boolean | AtLeastOne<SentryCaptureOptions> | undefined,
): { errors: boolean; drift: boolean } {
    if (capture === false) return { errors: false, drift: false };
    if (capture === true || capture === undefined) {
        return { errors: true, drift: false };
    }
    return { errors: capture.errors ?? true, drift: capture.drift ?? false };
}

// Sentry's name for a view's level; a `start` breadcrumb is `info`, not `debug`.
function sentryLevel({ type, level }: TraceView): SentryLevel {
    if (type === 'start') return 'info';
    return level === 'warn' ? 'warning' : level;
}

/** Sentry's wording of one event; the view's own line where the two agree. */
function breadcrumbMessage(view: TraceView, event: StitchEvent): string {
    const { name } = view;
    switch (event.type) {
        case 'progress':
            return `· ${name} ${event.phase}#${event.attempt}`;
        case 'drift':
            return `drift ${name} ${view.fields['path']} ${event.finding.change}`;
        case 'error':
            return `✗ ${name} ${event.name}: ${view.fields['message']}`;
        case 'done':
            return `done ${name} (${event.ok ? 'ok' : 'failed'}, ${event.elapsed}ms)`;
        default:
            return view.message;
    }
}

/** Build the metadata-only breadcrumb for an event, or `null` to skip it. */
function breadcrumbFor(
    view: TraceView,
    event: StitchEvent,
    lifecycle: boolean,
): SentryBreadcrumb | null {
    const { type } = view;
    if (
        !lifecycle &&
        (type === 'start' || type === 'result' || type === 'done')
    )
        return null;
    // The error text is already in the message, so it is not repeated in `data`.
    const { message: _message, ...errorData } = view.fields;
    return {
        category: type === 'drift' ? 'stitch.drift' : 'stitch',
        level: sentryLevel(view),
        message: breadcrumbMessage(view, event),
        data: type === 'error' ? errorData : view.fields,
    };
}

// ---------------------------------------------------------------------------
// the sink
// ---------------------------------------------------------------------------

/**
 * A {@link TraceSink} that forwards the stitch event stream to Sentry: routine events
 * become breadcrumbs, and an `error` event is captured as an issue with the call's
 * context (so the breadcrumb trail attaches). Bring any `@sentry/*` SDK:
 *
 * ```ts
 * import * as Sentry from '@sentry/node';
 * import { seam } from 'stitchapi';
 * import { sentrySink } from '@stitchapi/sentry';
 *
 * const api = seam({ baseUrl: 'https://api.example.com', trace: sentrySink(Sentry) });
 * ```
 *
 * The same sink works on a single stitch (`stitch({ trace: sentrySink(Sentry) })`).
 */
export function sentrySink(
    sentry: SentryLike,
    options: SentrySinkOptions = {},
): TraceSink {
    const lifecycle = options.lifecycle ?? false;
    const { errors: captureErrors, drift: captureDrift } = resolveCapture(
        options.capture,
    );

    return {
        handle(event: StitchEvent, ctx: TraceContext): void {
            // `null` ⇒ `info` (a strategy announcement) or `delta` (raw response data):
            // never sent.
            const view = traceView(event, ctx);
            if (view === null) return;
            const crumb = breadcrumbFor(view, event, lifecycle);
            if (crumb) sentry.addBreadcrumb(crumb);

            if (event.type === 'error' && captureErrors) {
                sentry.captureMessage(
                    `${ctx.name}: ${event.name} — ${view.fields['message']}`,
                    {
                        level: 'error',
                        tags: compact({
                            stitch: ctx.name,
                            status: event.status,
                        }),
                        extra: {
                            attempts: event.attempts,
                            ...(ctx.spanId ? { spanId: ctx.spanId } : {}),
                        },
                    },
                );
            } else if (
                event.type === 'drift' &&
                event.finding.level === 'error' &&
                captureDrift
            ) {
                sentry.captureMessage(
                    `${ctx.name}: drift ${view.fields['path']} ${event.finding.change}`,
                    {
                        level: 'warning',
                        tags: { stitch: ctx.name, drift: event.finding.change },
                        extra: compact({
                            path: view.fields['path'],
                            detail: view.fields['detail'],
                        }),
                    },
                );
            }
        },
    };
}
