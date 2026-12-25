// Zero-infra observability sink: append every StitchEvent as a JSONL record and,
// optionally, print a compact colored one-line-per-event summary to stderr. No deps.
import { compact } from './compact';
import { processWide } from './process-wide';
import type {
    AtLeastOne,
    DriftLevel,
    StitchEvent,
    StitchInput,
    TraceContext,
    TraceSink,
} from './types';
import {
    SECRET_HEADERS,
    dirnameOf,
    nodeFs,
    oneLine,
    readEnv,
    redactKeys,
    redactParams,
    redactSecretsDeep,
    scrubUrl,
} from './util';

type StartEvent = Extract<StitchEvent, { type: 'start' }>;

export interface TraceOptions {
    console?: boolean; // pretty one-line-per-event to stderr (default true)
    file?: string | false; // JSONL path; default `${process.env.HOME}/.stitch/runs/proto.jsonl`; false disables
    /**
     * How much of the request body / response value is persisted to the JSONL sink —
     * {@link TraceBodyOptions}, or a shorthand (CONTRACT.md P12/P13):
     *   - `body: 2048` ≡ `body: { chars: 2048 }` — truncate past that many characters; anything
     *     larger is replaced with a `{ truncated, chars, preview }` marker, so a multi-MB
     *     response never bloats the log or persists a payload in full;
     *   - `body: false` — never persist a payload, keep only the marker;
     *   - `body: { chars: false }` — full capture, no truncation. Deliberately the long
     *     spelling: unbounded logs are the footgun, so opting in is explicit.
     * Default {@link DEFAULT_MAX_BODY_CHARS} characters.
     */
    body?: number | false | AtLeastOne<TraceBodyOptions>;
    /**
     * Extra header names (case-insensitive) to redact on top of the built-in
     * denylist. Additive — you can widen the denylist but never shrink it, so a
     * custom value can't accidentally un-redact `authorization`/`cookie`/…
     */
    redactHeaders?: readonly string[];
}

/**
 * Bounds on what the JSONL sink persists of a body/result. An envelope rather than a bare cap key
 * so the next persistence control lands inside it instead of adding a top-level word (P21). The
 * ceiling is `chars`, not an unsuffixed `max`: it counts UTF-16 code units of the JSON encoding —
 * decoded text, not bytes — so it takes no `'64kb'`-style size token (CONTRACT.md P25; the byte
 * caps, `serve`'s `body.max` and shell's `buffer.max`, do).
 */
export interface TraceBodyOptions {
    /**
     * Character cap on a persisted body/result; `false` disables truncation entirely (full
     * capture, the pre-1.0 behaviour); `0` keeps only the marker.
     */
    chars?: number | false;
}

// Redact an event for delivery over an UNTRUSTED transport — the `stitch serve` SSE stream, which
// is unauthenticated and may be fronted, and `stitch run`'s stdout. Unlike the built-in file sink
// this PRESERVES the response payload (`delta`/`result` — a streaming consumer, or the operator who
// ran the stitch, asked for it); it only scrubs the credential-bearing metadata a `start` frame
// echoes back from the caller's own request input:
//   - the URL string (`scrubUrl`: userinfo and secret query values; a secret path param is already
//     out of a `start` event's URL);
//   - `input.headers` and `input.query`, name→value maps, by the same rule (`redactKeys`), and
//     `input.params` (`safeParams`);
//   - every other slot of `input` — `body`, `variables`, and any added later — by the deep
//     secret-name redactor (`redactSecretsDeep`: `password` / `client_secret` / `token` / …), so a
//     slot has to be exempted to ride in the clear, not remembered to be redacted.
// Every other event type passes through untouched: the engine writes no request text on one that it
// has not already scrubbed (`safeText`), and a drift finding holds no value.
export function redactEventForTransport(event: StitchEvent): StitchEvent {
    if (event.type !== 'start') return event;
    const { input } = event;
    return {
        ...event,
        url: scrubUrl(event.url),
        // `compact` drops an override for a slot the caller left out (each redactor maps `undefined`
        // to itself), so the frame has the keys the input had.
        input: compact({
            ...(redactSecretsDeep(input) as StitchInput),
            headers: redactKeys(input.headers) as StitchInput['headers'],
            query: redactKeys(input.query) as StitchInput['query'],
            params: safeParams(event),
        }),
    };
}

// The `params` of a `start` event as its URL shows them. A secret name goes, as in a payload. So does
// one the URL redacts by name, `code` in `/cb{?code}`, where it is a query param; `code` in
// `/countries/{code}` is a path segment and stays in both.
function safeParams({
    input: { params },
    url,
}: StartEvent): StitchInput['params'] {
    if (!params) return params;
    const shown = scrubUrl(url);
    return Object.fromEntries(
        Object.entries(redactParams(params, '[REDACTED]') ?? params).map(
            ([k, v]) => [
                k,
                shown.includes(`${k}=REDACTED`)
                    ? '[REDACTED]'
                    : redactKeys(v, [], true),
            ],
        ),
    );
}

// Default body/result truncation cap: large enough to keep a small JSON response or
// error body fully readable, small enough to bound on-disk growth and limit how much
// payload is persisted by default. Opt into full capture with `body: { chars: false }`.
const DEFAULT_MAX_BODY_CHARS = 2048;

// Fold the `body` slot into the internal cap the sink enforces: a bare number is the P12 scalar
// for `{ chars }`; `body: false` means "marker only" (the cap is 0 — never a payload); and
// `{ chars: false }` is the deliberate long spelling for full capture (no truncation).
// `AtLeastOne` over the one-field envelope guarantees `chars` is present in the object form.
function resolveBodyCap(body: TraceOptions['body']): number | false {
    if (body === undefined) return DEFAULT_MAX_BODY_CHARS;
    if (body === false) return 0;
    if (typeof body === 'number') return body;
    return body.chars;
}

// JSON replacer making trace serialisation total over BigInt — a value type `JSON.stringify`
// throws on. Mirrors the cache key encoder (cache.ts): a bigint becomes its decimal string with
// an `n` suffix, so a traced payload that carries one (e.g. a parsed byte size) never crashes the
// side-effect-only sink. Tracing must never break the call it observes.
function bigintSafe(_key: string, value: unknown): unknown {
    return typeof value === 'bigint' ? `${value.toString()}n` : value;
}

// Replace a request body / response value with a compact marker once its JSON
// encoding exceeds `max` characters; `false` disables truncation (full capture).
// The preview is the JSON prefix of the ALREADY-REDACTED value (`prepareRecord` scrubs
// the whole record first), so neither a header secret nor a secret-named body field
// reaches it.
function capBody(value: unknown, max: number | false): unknown {
    if (max === false || value === undefined || value === null) return value;
    try {
        const json = JSON.stringify(value, bigintSafe);
        if (json.length <= max) return value;
        return {
            truncated: true,
            chars: json.length,
            preview: json.slice(0, max),
        };
    } catch {
        // Unserializable (a cycle, or a value that stringifies to undefined) —
        // leave it to the outer writer, which already JSON.stringifies the record.
        return value;
    }
}

// Build the final JSONL record for one event, on a fresh clone — the live event the engine
// emitted is untouched:
//   - `redactKeys` over the WHOLE record, as a payload, replaces the value of a secret-named
//     field at any depth with `[REDACTED]` — `password` / `client_secret` / `access_token` inside
//     the request body, GraphQL variables, the response `data` or a streamed `chunk` — and any
//     denylisted header name (`authorization`, a `redactHeaders` name) wherever it sits. A payload
//     walk redacts a NON-EMPTY STRING only, so token counts and flags survive. No event field of
//     the spine's own is secret-named, so only payload keys can match;
//   - a `start` event's `input.headers` and `input.query` are the two flat maps that are NOT
//     payloads, so they are re-redacted from the live event as maps: the header rules
//     (`api-key`, `x-session-id`, … — a superset of `isSecretKey`) apply whatever the value, so
//     a query param named `code` or `key` is a credential here though it is data in a payload —
//     what `scrubUrl` strips from `url`. `input.params` follows the URL too (`safeParams`);
//   - URL credential-scrubbing on `start`;
//   - body/result truncation — AFTER the scrub, so a `preview` never holds a secret either.
function prepareRecord(
    name: string,
    event: StitchEvent,
    denylist: readonly string[],
    maxBody: number | false,
): unknown {
    const record = redactKeys({ name, ...event }, denylist, true) as Record<
        string,
        unknown
    >;
    if (event.type === 'start') {
        if (typeof record['url'] === 'string')
            record['url'] = scrubUrl(record['url']);
        const input = record['input'];
        if (input !== null && typeof input === 'object') {
            const i = input as Record<string, unknown>;
            const { headers, query, params } = event.input;
            if (headers) i['headers'] = redactKeys(headers, denylist);
            if (query) i['query'] = redactKeys(query, denylist);
            if (params) i['params'] = safeParams(event);
            // The request payload, under either name: size-bound it (already scrubbed above).
            for (const k of ['body', 'variables'])
                if (k in i) i[k] = capBody(i[k], maxBody);
        }
    } else if (event.type === 'result') {
        record['data'] = capBody(record['data'], maxBody);
    } else if (event.type === 'delta') {
        // A streamed chunk is response-body data too — cap it like `result.data`.
        record['chunk'] = capBody(record['chunk'], maxBody);
    }
    return record;
}

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const BLUE = '\x1b[34m';
const GREEN = '\x1b[32m';
const CYAN = '\x1b[36m';

const LEVEL_COLOR: Record<DriftLevel, string> = {
    error: RED,
    warn: YELLOW,
    info: BLUE,
    verbose: DIM,
};

// The text goes on one line first, so the only escape sequences in it are the colours added here.
function paint(color: string, text: string): string {
    return `${color}${oneLine(text)}${RESET}`;
}

// Render one StitchEvent as a compact human-readable line (without trailing newline).
function format(name: string, event: StitchEvent): string | null {
    switch (event.type) {
        case 'start':
            return `${paint(CYAN, '→')} ${oneLine(`${name} ${event.method} ${scrubUrl(event.url)}`)}`;
        case 'progress': {
            const waited =
                event.waited != null ? ` waited ${event.waited}ms` : '';
            return paint(
                DIM,
                `  · ${name} ${event.phase}#${event.attempt}${waited}`,
            );
        }
        case 'info': {
            const detail = event.detail != null ? `: ${event.detail}` : '';
            return paint(DIM, `  ℹ ${name} ${event.topic}${detail}`);
        }
        case 'drift': {
            const f = event.finding;
            const detail = f.detail != null ? ` (${f.detail})` : '';
            return paint(
                LEVEL_COLOR[f.level],
                `  ⚠ ${name} drift[${f.level}] ${f.path} ${f.change}${detail}`,
            );
        }
        case 'result':
            return `${paint(GREEN, '←')} ${oneLine(name)} ${event.status} ok (${event.attempts} attempt(s))`;
        case 'error': {
            const status = event.status != null ? ` ${event.status}` : '';
            return paint(RED, `✗ ${name} ${event.message}${status}`);
        }
        case 'done':
            return paint(DIM, `  ${name} done in ${event.elapsed}ms`);
        default:
            return null; // 'delta' and any future events: file-only, no console line
    }
}

// The log levels {@link loggerSink} maps events onto. A strict subset of the methods
// every host logger (pino/winston/console) exposes — DriftLevel ('error'|'warn'|'info')
// is a subset too, so a drift finding's own level is a valid LogLevel as-is.
export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

/** The minimal logger `loggerSink` needs — pino, winston, console, and most host loggers satisfy it. */
export interface LoggerLike {
    error(message: string): void;
    warn(message: string): void;
    info(message: string): void;
    debug(message: string): void;
}

export interface LoggerSinkOptions {
    /**
     * Override the default event-type → level mapping. By default: result→info, error→error,
     * start/progress/info/done→debug, drift→the finding's own level, and `delta` is never logged
     * (it carries response-body data). Set a type to a level to override; `drift` is special-
     * cased to the finding level unless you override it here.
     */
    levels?: Partial<Record<StitchEvent['type'], LogLevel>>;
    /**
     * Resolve the level per event INSTANCE — a strict superset of {@link levels} (which keys only on
     * the event *type*). Return a {@link LogLevel} to log at it, `null` to DROP the event, or
     * `undefined` to defer to {@link levels} / the defaults. Lets a host express conditional rules the
     * per-type map can't — e.g. a `retry`/`circuit` `progress` at `warn` but a routine throttle at
     * `debug`, or dropping the happy-path lifecycle. Takes precedence over {@link levels}. `delta` is
     * dropped before this runs, so it is never called for one.
     */
    levelOf?: (
        event: StitchEvent,
        ctx: TraceContext,
    ) => LogLevel | null | undefined;
    /**
     * Override the payload-free one-liner. Return the message to log, or `null` to skip the event.
     * The default formatter emits metadata only — name, method, scrubbed URL, status, attempt counts,
     * drift path/level, timing — never `event.input`, `event.value`, or a `delta` chunk. SECURITY: if
     * you supply your own, YOU take on that guarantee — a custom sink receives the **raw** event, so
     * log only metadata, never a header/body/chunk value or `JSON.stringify(event)`. `delta` is
     * dropped before this runs.
     */
    format?: (event: StitchEvent, ctx: TraceContext) => string | null;
}

// The DEFAULT level of the events that are not `debug`.
const DEFAULT_LEVELS: Partial<Record<StitchEvent['type'], LogLevel>> = {
    result: 'info',
    error: 'error',
};

// Render one StitchEvent as a PLAIN (no ANSI) metadata-only one-liner — the same
// name/method/url/status/attempts/timing fields `format` paints, minus colour and glyphs, except
// that the URL here also loses its query and fragment. NEVER includes the response body / result value / delta chunk, so it is safe to log
// verbatim even though a custom sink receives the un-redacted event. `null` ⇒ don't log.
function summary(name: string, event: StitchEvent): string | null {
    switch (event.type) {
        case 'start':
            return `${name} ${event.method} ${scrubUrl(event.url).replace(/[?#][^]*/, '')}`;
        case 'progress': {
            const waited =
                event.waited != null ? ` waited ${event.waited}ms` : '';
            return `${name} ${event.phase}#${event.attempt}${waited}`;
        }
        case 'info': {
            const detail = event.detail != null ? `: ${event.detail}` : '';
            return `${name} ${event.topic}${detail}`;
        }
        case 'drift': {
            const f = event.finding;
            const detail = f.detail != null ? ` (${f.detail})` : '';
            return `${name} drift[${f.level}] ${f.path} ${f.change}${detail}`;
        }
        case 'result':
            return `${name} ${event.status} ok (${event.attempts} attempt(s))`;
        case 'error': {
            const status = event.status != null ? ` ${event.status}` : '';
            return `${name} ${event.message}${status}`;
        }
        case 'done':
            return `${name} done in ${event.elapsed}ms`;
        default:
            return null; // 'delta': raw response data — never logged.
    }
}

/**
 * A {@link TraceSink} that bridges the stitch event stream to any host logger — pino, winston,
 * the `console`, anything that is a {@link LoggerLike} — mapping each {@link StitchEvent} to a
 * log level. The logger-agnostic core twin of `@stitchapi/nest`'s NestJS-specific `loggerSink`.
 *
 * Default level map: `result` → `info`, `error` → `error`, `start`/`progress`/`info`/`done` →
 * `debug`, and `drift` → the finding's own `level` ('error'|'warn'|'info'). A `delta` event is
 * **never** logged — a streamed chunk is raw response data. Override any per-type level via
 * {@link LoggerSinkOptions.levels} (e.g. `{ result: 'debug' }`); `drift` still follows the finding
 * level unless you pin it there too. For conditional rules the per-type map can't express, pass a
 * {@link LoggerSinkOptions.levelOf} resolver (per-instance; `null` drops the event); for a different
 * house style, pass a {@link LoggerSinkOptions.format} formatter (it then owns the payload-free
 * guarantee). `@stitchapi/nest`'s Nest-flavored `loggerSink` is built by delegating here with both.
 *
 * SECURITY: a custom sink receives the **raw** event (core only redacts inside its own built-in
 * sinks), so a `start` event's `input.headers` still holds `authorization` / `cookie` and a
 * `delta`'s `chunk` is raw response data. This sink therefore logs **only metadata** — name,
 * method, scrubbed URL, status, attempt counts, drift path/level, timing — never `event.input`,
 * `event.value`, a `delta` chunk, or `JSON.stringify(event)`, and it strips the URL query and
 * fragment (either can carry a credential). That keeps it payload-free on a secret-bearing seam regardless of core's
 * trace redaction.
 *
 * @example
 * ```ts
 * import { stitch } from 'stitchapi';
 * import { loggerSink } from 'stitchapi';
 * import pino from 'pino';
 *
 * const api = stitch({ baseUrl: '…', path: '/users', trace: loggerSink(pino()) });
 * ```
 */
export function loggerSink(
    logger: LoggerLike,
    opts?: LoggerSinkOptions,
): TraceSink {
    const overrides = opts?.levels;
    const resolveLevel = opts?.levelOf;
    const format = opts?.format;
    return {
        handle(event: StitchEvent, ctx: TraceContext): void {
            // A streamed chunk is raw response data — never logged, regardless of any option.
            if (event.type === 'delta') return;
            // Per-instance resolver wins (null ⇒ drop, undefined ⇒ defer); else per-type
            // override; else drift follows its finding level, everything else its default.
            // DriftLevel ⊂ LogLevel, so the finding level needs no map.
            let level = resolveLevel?.(event, ctx);
            if (level === null) return; // resolver dropped it
            // `undefined` ⇒ no resolver, or it deferred: fall back to the per-type override,
            // drift's finding level, or the default. (`level` is non-null here, so `??=` only
            // fires on undefined.)
            level ??=
                overrides?.[event.type] ??
                (event.type === 'drift'
                    ? // a drift finding's level is a LogLevel as-is, except `verbose` (the quiet
                      // soft-drift tier) which maps to `debug`.
                      event.finding.level === 'verbose'
                        ? 'debug'
                        : event.finding.level
                    : (DEFAULT_LEVELS[event.type] ?? 'debug'));
            // Default formatter is payload-free; a `format` override owns that guarantee itself.
            const message = format
                ? format(event, ctx)
                : summary(ctx.name, event);
            if (message == null) return;
            // The default line is one line; a `format` of your own is logged as you wrote it.
            logger[level](format ? message : oneLine(message));
        },
        // Logging is synchronous; nothing is buffered to drain.
    };
}

// Resolve the JSONL path once: `false` disables (null), `undefined` => default under $HOME.
function resolvePath(file: TraceOptions['file']): string | null {
    if (file === false) return null;
    if (file === undefined) {
        const home = readEnv('HOME');
        return home ? `${home}/.stitch/runs/proto.jsonl` : null;
    }
    return file;
}

// stderr in Node; console.error in the browser (where `process` doesn't exist).
function writeLine(line: string): void {
    const proc = (
        globalThis as { process?: { stderr?: { write(s: string): void } } }
    ).process;
    if (proc?.stderr) proc.stderr.write(`${line}\n`);
    else console.error(line);
}

export function createTrace(
    opts?: TraceOptions,
): TraceSink & { path: string | null } {
    const toConsole = opts?.console ?? true;
    // File tracing needs node:fs — absent (browser), it is an explicit no-op.
    const fs = nodeFs();
    const path = fs ? resolvePath(opts?.file) : null;
    let dirReady = false;
    // Privacy policy resolved once: the denylist is the built-ins WIDENED by any
    // caller-supplied names (never shrunk), and bodies truncate at the cap unless
    // full capture is requested.
    const denylist = [
        ...SECRET_HEADERS,
        ...(opts?.redactHeaders ?? []).map((h) => h.toLowerCase()),
    ];
    const maxBody = resolveBodyCap(opts?.body);

    return {
        path,
        handle(event: StitchEvent, ctx: TraceContext): void {
            if (fs && path) {
                if (!dirReady) {
                    // Owner-only, like a shell history: a trace holds request and response data. The
                    // modes apply to what is created here; an existing file keeps its own.
                    fs.mkdirSync(dirnameOf(path), {
                        recursive: true,
                        mode: 0o700,
                    });
                    dirReady = true;
                }
                fs.appendFileSync(
                    path,
                    `${JSON.stringify(prepareRecord(ctx.name, event, denylist, maxBody), bigintSafe)}\n`,
                    { mode: 0o600 },
                );
            }
            if (toConsole) {
                const line = format(ctx.name, event);
                if (line != null) writeLine(line);
            }
        },
        // Sync appends mean there is nothing buffered to drain.
        flush(): void {
            /* console/JSONL writes are synchronous; nothing is buffered */
        },
    };
}

/** A console-only sink: the colored one-line-per-event stream to stderr, nothing on disk. */
export function consoleSink(): TraceSink {
    return createTrace({ console: true, file: false });
}

/**
 * A file-only sink: append every event as JSONL to `path` (defaults to
 * `~/.stitch/runs/proto.jsonl`). Writing to disk is a side effect, so you reach
 * for this explicitly — a stitch never opens a trace file on its own.
 */
export function fileSink(
    path?: string,
    opts?: Omit<TraceOptions, 'console' | 'file'>,
): TraceSink {
    return createTrace(
        compact({
            console: false,
            file: path,
            ...opts,
        }),
    );
}

// The sinks already reported for failing. Weak: a sink built per request must not be kept alive by it.
const sinkWarned = (): WeakSet<object> =>
    processWide('stitchapi.trace.sinkWarned/1', WeakSet<object>);

/**
 * Hand one event to a sink on a run's behalf. A sink observes a run and must never change it, so a
 * throw from `handle`, or a rejection from an async one, stops here and is warned about once per
 * sink. The warning names the error's kind and not its message, which can quote the event, and the
 * event is not redacted yet at this point.
 */
export function observe(
    // `handle` is typed `void`, but an `async` one is assignable to that and returns a promise.
    sink: { handle(event: StitchEvent, ctx: TraceContext): unknown },
    event: StitchEvent,
    ctx: TraceContext,
): void {
    const failed = (error: unknown): void => {
        if (sinkWarned().has(sink)) return;
        sinkWarned().add(sink);
        const e = error as
            { code?: string | symbol; name?: string } | null | undefined;
        console.warn(
            `stitchapi: a trace sink failed (${String(e?.code ?? e?.name ?? typeof error)}), so its ` +
                `events may be lost. The run is not affected; later failures are not reported.`,
        );
    };
    try {
        const pending = sink.handle(event, ctx) as
            Partial<PromiseLike<unknown>> | null | undefined;
        pending?.then?.(undefined, failed);
    } catch (error) {
        failed(error);
    }
}

/**
 * Run every step in turn, even after one fails, then reject with the first failure. For a teardown,
 * where stopping early would leave the remaining connections open.
 */
export async function inTurn(steps: (() => unknown)[]): Promise<void> {
    const errors: unknown[] = [];
    for (const step of steps) {
        try {
            await step();
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length) throw errors[0];
}

/**
 * Fan every event out to several sinks (e.g. console/JSONL + OTLP) — one event stream, many consumers.
 * They are independent: one that throws keeps neither an event nor a `flush` from the others. `flush`
 * takes them in turn and rejects with the first failure at the end.
 */
export function multiplex(...sinks: TraceSink[]): TraceSink {
    return {
        handle(event, ctx): void {
            for (const sink of sinks) observe(sink, event, ctx);
        },
        async flush(): Promise<void> {
            await inTurn(sinks.map((sink) => () => sink.flush?.()));
        },
    };
}

/** Parse `STITCH_EXPORT` (comma list, e.g. "otlp" or "console,otlp") into lowercased export names. */
export function exportsFromEnv(value: string | undefined): string[] {
    return (value ?? '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
}
