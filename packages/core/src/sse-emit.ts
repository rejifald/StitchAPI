// The `stitchapi/sse-emit` subpath: turning a stitch's event stream into Server-Sent Events on the
// SERVER. It is the emission-side twin of `stitchapi/sse` (which CONSUMES an SSE response). Every HTTP
// host (`@stitchapi/{elysia,express,fastify,hono,nest,next}`) drives the same pump, `ssePump`: it
// reads the events, shapes and checks the frames, withholds a failure's raw message, writes the last
// frame and lets the upstream go. A host only decides how a ready frame reaches its client (a Node
// socket, a Web `ReadableStream`, Hono's stream, an Observable).
//
// Zero-dep and browser-safe (no `node:*`), and reached only through the `sse-emit` subpath:
// `import { stitch }` pulls in none of it.
import { openStream } from './abort';
import {
    type StitchErrorEvent,
    isStitchFailure,
    reasonPhrase,
    toErrorEvent,
} from './failure';
import type { AtLeastOne, StitchEvent, StitchEventSource } from './types';
import { envelope, parseDuration } from './util';
import { toJson } from './wire-json';

export type { StitchErrorEvent } from './failure';

/**
 * Anything an SSE emitter can drive: an event iterable (a `.stream()` generator), or anything
 * that hands one back (a `StitchResult`, a stitch stub). RE-EXPORTED from the barrel rather than
 * restated here, so an adapter accepts exactly what core says a source is — there is one
 * definition, so there is nothing to keep in step. (`AsyncGenerator` needs no arm of its own: it
 * already satisfies `AsyncIterable`.)
 */
export type { StitchEventSource } from './types';

/** Shape a `delta` chunk into the SSE frame `data`: a string is sent as it is, anything else as JSON
 *  (a BigInt as its decimal string, `undefined` as `null`). Receives the zero-based frame index alongside
 *  the chunk, so a shaper can number, batch or checkpoint without keeping its own counter. A
 *  one-argument shaper stays valid — JS ignores extra arguments and TS accepts the narrower
 *  signature — so `data: (c) => c.text` needs no change. */
export type DeltaShaper = (chunk: unknown, index: number) => unknown;
/** Shape a terminal `error` event into the SSE frame `data`: a string as it is, anything else as
 *  JSON. */
export type ErrorShaper = (event: StitchErrorEvent) => unknown;

/**
 * How each `delta` becomes a message frame. The bare {@link DeltaShaper} form (`delta: (c) => …`)
 * is shorthand for `{ data: (c) => … }` (folded by {@link resolveDelta}).
 */
export interface DeltaFrameOptions {
    /**
     * Map a `delta` chunk to the SSE frame `data`. Default: the chunk itself. A string is sent as it
     * is and anything else as JSON. Pull the text out of a structured chunk with, e.g.,
     * `(c) => c.choices[0].delta.content ?? ''`. Receives the zero-based frame index as a second
     * argument.
     */
    data?: DeltaShaper;
    /**
     * Emit an `event:` line per frame (the SSE event name). Default: none (an unnamed `message`
     * event, which `EventSource.onmessage` receives). A fixed string labels every message
     * (`event: 'token'`); a **function** names them per chunk — e.g. routing tool-calls and text
     * to different client handlers off one stream. A name with a line break in it ends the stream
     * as a failure: it would start a new SSE line.
     */
    event?: string | ((chunk: unknown, index: number) => string);
    /**
     * Provide an `id:` line per frame (the SSE last-event id), e.g. for resumable streams. Receives
     * the chunk and the zero-based frame index. A line break in it ends the stream as a failure.
     */
    id?: (chunk: unknown, index: number) => string;
}

/**
 * How the terminal `error` becomes the final frame. The bare {@link ErrorShaper} form
 * (`error: (e) => …`) is shorthand for `{ data: (e) => … }` (folded by {@link resolveError}).
 */
export interface ErrorFrameOptions {
    /**
     * Shape the SSE `data` of the final frame when the run fails: an `error` event, or a throw
     * mid-stream (handed over as the same event shape). **Default: `{ status, message }`**, the
     * values a failed JSON call answers with: `502` / `Bad Gateway` for a stitch failure, `500` /
     * `Internal Server Error` for any other throw. The raw `event.message` is withheld, because it
     * can name internal hosts (`getaddrinfo ENOTFOUND payments.internal.corp`) or the upstream's
     * status (`HTTP 401`). Opt in with `(e) => e.message` when the messages are known to be safe,
     * or return your own payload (`(e) => ({ code: e.status })`).
     */
    data?: ErrorShaper;
    /**
     * The `event:` name of the final error frame. Default `'stitch-error'`: `EventSource` fires
     * its own `error` event when a connection drops, so a frame named `error` would arrive in the
     * same handler.
     */
    event?: string;
    /**
     * Observe the real failure, server-side (a stitch `error` event, or a throw) — use it to
     * log/trace. It does **not** shape the client-facing frame: the SSE `data` sent to the client
     * is controlled by {@link ErrorFrameOptions.data} (generic by default), so the raw
     * message reaches your logs here but never the client.
     */
    observe?: (err: unknown) => void;
}

/**
 * The framework-agnostic SSE emit options every adapter shares. Every host adapter publishes the
 * same name for it — `StreamStitchSseOptions` — derived from this: elysia, express, fastify, hono
 * and nest alias it bare, and next `extends` it to add its own `signal`/`headers`. A field only one
 * framework can offer does NOT go on the shared name: Express's request-socket `req` lives on the
 * framework-qualified `ExpressStreamStitchSseOptions` beside it (P9 / ADR 0012 rule 6).
 */
export interface SseEmitOptions {
    /**
     * How each `delta` becomes a frame. Pass a **function** as shorthand for `{ data }`
     * (`delta: (c) => c.text`), or the full `{ data, event, id }` object to set the SSE
     * `event:` / `id:` lines too.
     */
    delta?: DeltaShaper | AtLeastOne<DeltaFrameOptions>;
    /**
     * How the terminal error becomes the final frame. Pass a **function** as shorthand for
     * `{ data }` (`error: (e) => e.message`), or the full `{ data, event, observe }` object. By
     * default the client gets `event: stitch-error` with a generic `{ status, message }`.
     */
    error?: ErrorShaper | AtLeastOne<ErrorFrameOptions>;
    /**
     * End a run that succeeded with an `event: done` frame (`data: {}`). **Default `true`**: a bare
     * close looks to `EventSource` like a lost connection, so it reconnects and runs the stitch
     * again. A client closes its source when it sees the frame. `false` leaves the frame out.
     */
    done?: boolean;
    /**
     * How long an `EventSource` waits before it reconnects after a lost connection: ms, or a
     * duration token (`'3s'`). Sent once, as the `retry:` line of the first frame. Default: none
     * (the browser picks, a few seconds).
     */
    retry?: number | string;
}

// The bare function form of each frame option is the `data` shorthand: `envelope` folds it to
// `{ data }` and passes a full object through.
/** Fold the `delta` option's function shorthand (`(c) => …` ≡ `{ data: (c) => … }`). */
export const resolveDelta = (
    o?: DeltaShaper | AtLeastOne<DeltaFrameOptions>,
): DeltaFrameOptions => envelope(o, 'data') ?? {};
/** Fold the `error` option's function shorthand (`(e) => …` ≡ `{ data: (e) => … }`). */
export const resolveError = (
    o?: ErrorShaper | AtLeastOne<ErrorFrameOptions>,
): ErrorFrameOptions => envelope(o, 'data') ?? {};

/** The response headers of an event stream, the same on every host. */
export const SSE_HEADERS = {
    'content-type': 'text/event-stream',
    // `no-transform`: a proxy that compresses the stream would hold frames back.
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
} as const;

/** One frame, ready to be written: {@link sseFrame} turns it into bytes. */
export interface SseFrame {
    data: string;
    event?: string;
    id?: string;
    /** The reconnect delay, in ms. */
    retry?: number;
}

/**
 * Write one frame: `event:`, `id:` and `retry:` when set, then one `data:` line per line of `data`
 * (split on every line ending SSE knows, so data can never start a field of its own), and the blank
 * line that ends it. An empty `event` is treated as none.
 */
export function sseFrame({ data, event, id, retry }: SseFrame): string {
    const lines: string[] = [];
    if (event) lines.push(`event: ${event}`);
    if (id !== undefined) lines.push(`id: ${id}`);
    if (retry !== undefined) lines.push(`retry: ${retry}`);
    for (const line of data.split(/\r\n|\r|\n/)) lines.push(`data: ${line}`);
    return `${lines.join('\n')}\n\n`;
}

const text = (value: unknown): string =>
    typeof value === 'string' ? value : toJson(value);

// An `event:` or `id:` value is one line by definition. Refused rather than repaired, so a chunk
// can't rename a frame or add one, and the same input fails the same way on every host.
function oneLine(field: 'event' | 'id', value: string): string {
    if (/[\r\n]/.test(value))
        throw new Error(`SSE \`${field}\` must not contain a line break`);
    return value;
}

/** A stitch's stream as ready frames. A host reads it at the pace of its client. */
export interface SsePump {
    /**
     * The next frame, or `undefined` when the stream is over. Never rejects: a failure is a frame.
     */
    next(): Promise<SseFrame | undefined>;
    /**
     * The client has gone: abort the run, even one that is waiting on its upstream, and let it send
     * its closing events to the trace. A pending {@link SsePump.next} resolves with `undefined`.
     * Safe to call twice.
     */
    release(): Promise<void>;
}

/**
 * Drive a stitch's stream (or any {@link StitchEventSource}) as SSE frames: one per `delta`, then
 * `done`, or `stitch-error` when the run fails. The other events are control signals and are
 * consumed without a frame.
 *
 * ```ts
 * const pump = ssePump(chat.stream({ query: { q } }));
 * res.writeHead(200, SSE_HEADERS);
 * res.on('close', () => pump.release());
 * for (let f = await pump.next(); f; f = await pump.next()) res.write(sseFrame(f));
 * res.end();
 * ```
 */
export function ssePump<T>(
    source: StitchEventSource<T>,
    options: SseEmitOptions = {},
): SsePump {
    const delta = resolveDelta(options.delta);
    const error = resolveError(options.error);
    const events = openStream<StitchEvent<T>>(
        Symbol.asyncIterator in source ? source : source.stream(),
    );
    const wait = Math.round(parseDuration(options.retry) ?? -1);
    let retry = wait >= 0 && Number.isFinite(wait) ? wait : undefined;
    let index = 0;
    let over = false;

    // The reconnect delay goes out once, on whichever frame is first.
    const send = (frame: SseFrame): SseFrame => {
        if (retry !== undefined) frame.retry = retry;
        retry = undefined;
        return frame;
    };

    const deltaFrame = (chunk: unknown): SseFrame => {
        const i = index++;
        const frame: SseFrame = {
            data: text(delta.data ? delta.data(chunk, i) : chunk),
        };
        const event =
            typeof delta.event === 'function'
                ? delta.event(chunk, i)
                : delta.event;
        if (event) frame.event = oneLine('event', event);
        if (delta.id) frame.id = oneLine('id', delta.id(chunk, i));
        return frame;
    };

    const observe = (reason: unknown): void => {
        try {
            error.observe?.(reason);
        } catch {
            // A broken logger must not keep the client from hearing how its stream ended.
        }
    };

    // The last frame of a failed run. It has to go out, so options that cannot make one (a throwing
    // `data`, a line break in `event`) are reported and leave the default frame.
    const errorFrame = (
        event: StitchErrorEvent,
        reason: unknown,
        status: number,
    ): SseFrame => {
        over = true;
        void events.release();
        observe(reason);
        const frame: SseFrame = {
            event: 'stitch-error',
            data: toJson({ status, message: reasonPhrase(status) }),
        };
        try {
            return {
                event: oneLine('event', error.event ?? 'stitch-error'),
                data: error.data ? text(error.data(event)) : frame.data,
            };
        } catch (e) {
            observe(e);
            return frame;
        }
    };

    return {
        async next() {
            try {
                for (;;) {
                    const event = await events.next();
                    // Ended by the last frame, or released: there is no one to say `done` to.
                    if (over) return undefined;
                    if (event?.type === 'delta')
                        return send(deltaFrame(event.chunk));
                    if (event?.type === 'error')
                        return send(
                            errorFrame(event, new Error(event.message), 502),
                        );
                    if (event === undefined) {
                        over = true;
                        void events.release();
                        if (options.done !== false)
                            return send({ event: 'done', data: '{}' });
                    }
                }
            } catch (e) {
                return send(
                    errorFrame(
                        toErrorEvent(e),
                        e,
                        isStitchFailure(e) ? 502 : 500,
                    ),
                );
            }
        },
        release() {
            over = true;
            return events.release();
        },
    };
}
