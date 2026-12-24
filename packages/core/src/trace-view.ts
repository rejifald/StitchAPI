// The `stitchapi/trace` subpath: what a custom `TraceSink` needs in order not to log a secret.
// `traceView` is the metadata-only reading of an event that the pino, NestJS, Fastify and Sentry
// sinks are built on; the two redactors below are for a sink that wants the full event instead.
//
// Its own entry, and deliberately not on the root barrel: nothing on the `stitch` path imports it.
import { compact } from './compact';
import type { LogLevel } from './trace';
import type { StitchEvent, TraceContext } from './types';

export { redactEventForTransport } from './trace';
export { scrubUrl } from './util';

/** One {@link StitchEvent} as metadata that is safe to log, from {@link traceView}. */
export interface TraceView {
    /** The event's own `type`. `info` and `delta` have no view. */
    type: StitchEvent['type'];
    /**
     * `error` for an `error` event, `info` for `result`, `warn` for a `retry` or `circuit`
     * `progress` step, the finding's own level for `drift` (`info` and `verbose` findings read as
     * `debug`), and `debug` for everything else.
     */
    level: LogLevel;
    /** The stitch's name, from the {@link TraceContext}. */
    name: string;
    /** A plain one-line summary, without colour. */
    message: string;
    /**
     * The event's metadata, without the stitch name: `method` and `url` (`start`); `phase`,
     * `attempt`, `waited` (`progress`); `path`, `level`, `change`, `detail` (`drift`); `status`,
     * `attempts` (`result`); `message`, `status`, `attempts` (`error`); `ok`, `elapsed`,
     * `attempts` (`done`). An absent value has no key.
     */
    fields: Record<string, string | number | boolean>;
}

// Strip the URL userinfo (`user:pass@`) and the whole query: either can carry a credential under
// any name, so unlike `scrubUrl` no param name is trusted here.
function viewUrl(url: string): string {
    try {
        const u = new URL(url);
        if (u.username || u.password) {
            u.username = '';
            u.password = '';
            url = u.toString();
        }
    } catch {
        // not an absolute/parseable URL — fall through to the query-only strip
    }
    const q = url.indexOf('?');
    return q === -1 ? url : `${url.slice(0, q)}?…`;
}

/**
 * Read a {@link StitchEvent} as metadata that is safe to log. A custom `TraceSink` receives the
 * **raw** event; log what this returns instead. No payload is in it: not the request `input`, the
 * result `data`, a `delta` chunk or a drift `sample`. A URL loses its userinfo and its query.
 *
 * Returns `null` for an event that is not to be logged: `delta` (raw response data), `info` (a
 * strategy announcement), and any event type this version does not know.
 *
 * @example
 * ```ts
 * import type { TraceSink } from 'stitchapi';
 * import { traceView } from 'stitchapi/trace';
 *
 * const sink: TraceSink = {
 *     handle(event, ctx) {
 *         const view = traceView(event, ctx);
 *         if (view) console[view.level](view.message, view.fields);
 *     },
 * };
 * ```
 */
export function traceView(
    event: StitchEvent,
    ctx: TraceContext,
): TraceView | null {
    const { name } = ctx;
    const view = (
        level: LogLevel,
        message: string,
        fields: TraceView['fields'],
    ): TraceView => ({ type: event.type, level, name, message, fields });

    switch (event.type) {
        case 'start': {
            const url = viewUrl(event.url);
            return view('debug', `→ ${name} ${event.method} ${url}`, {
                method: event.method,
                url,
            });
        }
        case 'progress': {
            const { phase, attempt, waited } = event;
            return view(
                phase === 'retry' || phase === 'circuit' ? 'warn' : 'debug',
                `· ${name} ${phase}#${attempt}${
                    waited !== undefined ? ` waited ${waited}ms` : ''
                }`,
                compact({ phase, attempt, waited }),
            );
        }
        case 'drift': {
            const { path, level, change, detail } = event.finding;
            return view(
                level === 'error' || level === 'warn' ? level : 'debug',
                `drift ${name} ${path} ${change}${detail ? ` (${detail})` : ''}`,
                compact({ path, level, change, detail }),
            );
        }
        case 'result': {
            const { status, attempts } = event;
            return view(
                'info',
                `← ${name} ${status} (${attempts} attempt(s))`,
                { status, attempts },
            );
        }
        case 'error': {
            const { message, status, attempts } = event;
            return view(
                'error',
                `✗ ${name} ${message}${status != null ? ` ${status}` : ''} (${attempts} attempt(s))`,
                {
                    message,
                    ...(status != null ? { status } : {}),
                    attempts,
                },
            );
        }
        case 'done': {
            const { ok, elapsed, attempts } = event;
            return view(
                'debug',
                `${name} done ${ok ? 'ok' : 'failed'} in ${elapsed}ms (${attempts} attempt(s))`,
                { ok, elapsed, attempts },
            );
        }
        default:
            return null;
    }
}
