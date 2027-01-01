// `stitch serve` — a thin local HTTP front door (DESIGN.md §10) for remote and
// other-language callers. Registered stitches are exposed as:
//
//   GET  /                     → list available stitch names
//   POST /stitch/:name         → run the stitch; request body (JSON) is the input
//
// With `Accept: text/event-stream` (or `?stream=1`) the response is the live event
// stream as SSE; otherwise the final validated result is returned as JSON. Reuses the
// engine through `stitch.stream()` — no framework, no new dependencies.
//
// Not every browser request is answered: see `refusal` below.
//
// Every failure, a refused request included, answers `{ error: { status, message } }`, the reply the
// `@stitchapi/*` hosts send (`stitchapi/http-error`).
import { openStream } from './abort';
import { compact } from './compact';
import {
    type FailureReply,
    JSON_HEADERS,
    genericReply,
    reasonPhrase,
    toErrorEvent,
} from './failure';
import { type StitchRegistry, selectStitch } from './registry';
import { SSE_HEADERS, sseFrame } from './sse-emit';
import { redactEventForTransport } from './trace';
import type { AtLeastOne, StitchEvent, StitchInput } from './types';
import { parseBytes } from './util';
import { toJson } from './wire-json';

import {
    type IncomingMessage,
    type Server,
    type ServerResponse,
    createServer,
} from 'node:http';
import { isIP } from 'node:net';

export interface ServeOptions {
    port?: number; // default 8787; 0 picks an ephemeral port
    host?: string; // default 127.0.0.1
    /**
     * Who is answered beyond the default — {@link ServeAllowOptions}. By default a browser is
     * answered only on a page of the server's own origin, and only under a host name the server
     * knows as its own (an IP address, `localhost`, `*.localhost`, or the name given as `host`).
     * A caller that sends no browser headers (curl, another server) needs no entry in `origins`.
     * Anything refused gets a 403. CLI: `--allow-origin`, `--allow-host`.
     */
    allow?: AtLeastOne<ServeAllowOptions>;
    /**
     * How the request body is bounded — {@link ServeBodyOptions}, or its dominant field's scalar
     * (CONTRACT.md P12): `body: '4mb'` ≡ `body: { max: '4mb' }`. `serve` is unauthenticated
     * (loopback by default, but `--host` lets an operator bind a wider interface), so this bounds
     * the memory a single request can buffer. Default {@link MAX_REQUEST_BODY_BYTES}.
     */
    body?: number | string | AtLeastOne<ServeBodyOptions>;
    /**
     * Disclose a failed run's raw detail to the caller. **Default `false`**: the JSON error body
     * carries the reason phrase for the response status
     * (`{ error: { status: 502, message: 'Bad Gateway' } }`), and in SSE mode:
     *
     * - an `error` frame's `message` is that same phrase;
     * - a `start` frame omits the upstream `url` and its path `template`;
     * - `progress` and `info` frames, and a `drift` finding, omit their `detail` (a finding keeps
     *   its `level`, `path`, `change` and `sample`);
     * - a frame's `name` is the name the caller addressed the stitch by, not the stitch's own
     *   (which defaults to its `path`).
     *
     * The raw message can reveal internal topology (a transport failure reads like
     * `getaddrinfo ENOTFOUND payments.internal.corp`) or an upstream's own wording to an untrusted
     * client; the `url`, the `template`, the default `name` and a retry's `detail` name the same
     * hosts and routes; and a validator's issue message in a finding can echo the received value.
     * All of it is withheld by default, as every `@stitchapi/*` host adapter withholds the
     * message. The frames and event types stay; only those fields change. Turn it on when the
     * callers are trusted (local development, an internal network). CLI: `stitch serve --disclose`.
     */
    disclose?: boolean;
}

/**
 * What to answer beyond the server's own origin and names. Neither list is authentication: a caller
 * outside a browser can send any header.
 */
export interface ServeAllowOptions {
    /**
     * Browser origins, other than the server's own, whose pages may call it and read the reply
     * (CORS headers are sent to these): `'http://localhost:5173'`. Scheme, host and port, each
     * origin spelled out; there is no wildcard. An entry that is not an origin throws.
     */
    origins?: string | string[];
    /**
     * Further host names the server answers to, as a caller's `Host` header spells them: the
     * service name in a container network (`'stitch'` for `http://stitch:8787`), or the public
     * name a reverse proxy passes on. No scheme, no wildcard; a port is ignored. IP addresses,
     * `localhost` and `*.localhost` need no entry.
     *
     * {@link serve} always checks `Host`. A mounted {@link createServeHandler} cannot know its
     * public name, so it checks only when this is given.
     */
    hosts?: string | string[];
}

/**
 * Bounds on what a single request may buffer. An envelope rather than a bare byte-cap key so the
 * next request-body control lands inside it instead of adding a top-level word (P21). Inside it
 * `max` needs no unit suffix: bytes are the house size unit (CONTRACT.md P25), and a request body
 * off the socket is natively bytes — unlike the `chars` caps (`trace.body.chars`,
 * `stream.buffer.chars`), which count UTF-16 code units of decoded text and take no size token.
 */
export interface ServeBodyOptions {
    /**
     * Ceiling on the buffered request body; past it the request is rejected with 413. A raw byte
     * count or a size token — `4 * 1024 * 1024` or `'4mb'` (powers of 1024), parsed by the shared
     * {@link size}. An unparseable token falls back to the default cap, never to
     * "unbounded". Default {@link MAX_REQUEST_BODY_BYTES}.
     */
    max?: number | string;
}

export interface ServeHandle {
    url: string;
    port: number;
    server: Server;
    close(): Promise<void>;
}

// Default request-body cap. `serve` is unauthenticated (loopback by default; DESIGN.md §10), but
// `cli.ts --host` lets an operator bind a wider interface, so an unbounded body would let a single
// large/slow POST buffer the whole payload into memory → OOM. A few MB comfortably fits any real
// stitch input (JSON params/query/headers/variables) while capping that exposure. Unrelated to
// trace's `body.chars` cap (2048 code units) — that one truncates what gets *logged*, this one
// bounds what a single request may *buffer*. Override per server via {@link ServeOptions.body},
// as a byte count, a `'2mb'`-style token, or the `{ max }` envelope.
export const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

// Thrown by `readBody` when the body exceeds the cap; the handler maps it to 413.
class PayloadTooLargeError extends Error {
    constructor(readonly limit: number) {
        super(`request body exceeds ${limit} bytes`);
        this.name = 'PayloadTooLargeError';
    }
}

// Serialises BEFORE the header goes out: a value JSON cannot carry then throws with the status still
// open, and the caller gets a clean 500 instead of a 200 with no body.
function sendJson(
    res: ServerResponse,
    { status, headers, body }: FailureReply,
): void {
    const text = toJson(body);
    res.writeHead(status, headers);
    res.end(text);
}

const sendOk = (res: ServerResponse, body: unknown): void => {
    sendJson(res, { status: 200, headers: JSON_HEADERS, body });
};

// The HTTP status a failed run answers with: a failure that carries an error status passes through
// and everything else is a 502 (the mapping itself is #707's open decision).
const failureStatus = (status: number | undefined): number =>
    status && status >= 400 ? status : 502;

// The wire body of one SSE frame. `serve` is unauthenticated (loopback by default; DESIGN.md §10)
// and the SSE consumer is remote, so scrub credential-bearing metadata a `start` frame would
// otherwise echo — URL credentials and `authorization`/`cookie` headers — before it leaves the
// process. The streamed `delta`/`result` payload is preserved (it is what the caller asked for).
//
// Unless `disclose` is on, also drop what names the upstream: a `start` frame's `url` (its host)
// and `template` (its route, `/internal/ledger/{id}`), the raw transport error text a retry's
// `progress.detail` carries (the engine's `String(err.message)`), a strategy's `info.detail`, a
// `drift` finding's `detail` (a validator's issue message, which can echo the received value), and
// an `error` frame's `message` (which becomes the reason phrase JSON mode would answer with). A
// finding keeps its `level`, `path`, `change` and `sample`: those are structural coordinates
// (`items[3].x`), not values. Every frame that carries a `name` (`start`, `error`) gets the name the
// caller addressed the stitch by instead: the engine's own name defaults to the stitch's `path`, so
// an unnamed stitch would say `/internal/ledger/{id}` there. Everything else the engine stamps on a
// frame stays: span ids, `surface` / `transport` (ids the code defines), a `progress` frame's
// `status` (a number, which JSON mode also passes through) and an `errorType` (a class name, never
// a message). The frame types stay, so a client keyed on them is unaffected.
function frameBody(
    ev: StitchEvent,
    disclose: boolean | undefined,
    name: string,
): object {
    const safe = redactEventForTransport(ev);
    if (disclose) return safe;
    const body = withheld(safe);
    return 'name' in body ? { ...body, name } : body;
}

function withheld(safe: StitchEvent): object {
    switch (safe.type) {
        case 'start':
            return compact({ ...safe, url: undefined, template: undefined });
        case 'progress':
        case 'info':
            return compact({ ...safe, detail: undefined });
        case 'drift':
            return {
                ...safe,
                finding: compact({ ...safe.finding, detail: undefined }),
            };
        case 'error':
            return {
                ...safe,
                message: reasonPhrase(failureStatus(safe.status)),
            };
        default:
            return safe;
    }
}

// Read the request body, enforcing a byte cap. Rejects with a `PayloadTooLargeError` — before
// reading anything when `Content-Length` already declares an over-cap body, and mid-stream the
// moment the accumulated bytes cross the cap. We count bytes on the raw `Buffer` chunks (not
// decoded string length) so the cap is exact for multi-byte UTF-8, then decode once at the end.
//
// The up-front `Content-Length` rejection does NOT destroy the socket, so the handler's 413 still
// flushes to the client (destroying immediately would race the response away). The mid-stream
// rejection DOES `req.destroy()` — a chunked/`Content-Length`-lying sender must be cut off so it
// can't keep pushing bytes we'd otherwise buffer.
function readBody(
    req: IncomingMessage,
    limit: number = MAX_REQUEST_BODY_BYTES,
): Promise<string> {
    return new Promise((resolve, reject) => {
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > limit) {
            reject(new PayloadTooLargeError(limit));
            return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer | string) => {
            // A live HTTP socket emits `Buffer` chunks; some mock streams emit strings. Normalize to
            // a `Buffer` so the byte count is exact (a decoded string's `.length` counts code units,
            // not bytes) and `Buffer.concat` always gets buffers.
            const buf = typeof c === 'string' ? Buffer.from(c, 'utf8') : c;
            size += buf.length;
            if (size > limit) {
                req.destroy();
                reject(new PayloadTooLargeError(limit));
                return;
            }
            chunks.push(buf);
        });
        req.on('end', () => {
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
        req.on('error', reject);
    });
}

// The run's input from the request body: an empty body and `null` are no input. `undefined` for any other
// JSON that is not an object; text that is not JSON throws.
function parseInput(raw: string): StitchInput | undefined {
    const value: unknown = raw.trim() ? JSON.parse(raw) : null;
    if (value === null) return {};
    return typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}

const wantsSse = (req: IncomingMessage, url: URL): boolean =>
    (req.headers.accept ?? '').includes('text/event-stream') ||
    url.searchParams.get('stream') === '1';

// The host name in a `host[:port]` value, lower-cased and without its port or trailing dot;
// `undefined` for anything else. An IPv6 literal keeps its brackets.
const hostName = (value: string): string | undefined =>
    /^(\[[^\]]*\]|[^\s:/?#@[\]]+)(?::\d*)?$/
        .exec(value)?.[1]
        ?.toLowerCase()
        .replace(/\.$/, '');

// An origin in one canonical spelling (lower case, default port dropped), or `undefined` for a value
// that is not one, the opaque `null` included.
function originOf(value: string): URL | undefined {
    try {
        const url = new URL(value);
        return url.host &&
            /^\/?$/.test(url.pathname) &&
            !url.search &&
            !url.hash &&
            !url.username
            ? url
            : undefined;
    } catch {
        return undefined;
    }
}

const originKey = (url: URL): string => `${url.protocol}//${url.host}`;

// Read one `allow` list. A bad entry throws at startup: left in, it would never match, and the
// operator would learn of it only from a refused caller.
function allowList(
    value: string | string[] | undefined,
    field: keyof ServeAllowOptions,
    parse: (entry: string) => string | undefined,
): Set<string> {
    return new Set(
        [value ?? []].flat().map((entry) => {
            const parsed = entry.includes('*') ? undefined : parse(entry);
            if (parsed === undefined)
                throw new TypeError(
                    `invalid allow.${field} entry ${JSON.stringify(entry)}`,
                );
            return parsed;
        }),
    );
}

// Whether a `Host` header names this server. A browser puts the name it looked up there, so a name
// that is neither an address nor one of ours is another site's name pointed at this machine. An
// absent header is no browser.
function knownHost(header: string | undefined, names: Set<string>): boolean {
    if (header === undefined) return true;
    const name = hostName(header);
    if (name === undefined) return false;
    return (
        isIP(name) === 4 ||
        (name.startsWith('[') && isIP(name.slice(1, -1)) === 6) ||
        name === 'localhost' ||
        name.endsWith('.localhost') ||
        names.has(name)
    );
}

// Whether the request comes from a page of this server's own origin, or from no page at all. A
// browser states where a request comes from in `Sec-Fetch-Site` and `Origin`; a client that sends
// neither is not a browser. When both are sent they must agree. Only host and port are compared with
// `Host`: behind a TLS proxy the scheme the server sees is not the page's.
function ownOrigin({ headers }: IncomingMessage): boolean {
    const site = headers['sec-fetch-site'];
    const local =
        site === undefined || site === 'same-origin' || site === 'none';
    if (headers.origin === undefined) return local;
    const origin = originOf(headers.origin);
    if (!local || !origin || headers.host === undefined) return false;
    return (
        originOf(`${origin.protocol}//${headers.host}`)?.host === origin.host
    );
}

// The CORS headers for a page of an allowed origin: without them its browser withholds the reply.
function allowCors(
    req: IncomingMessage,
    res: ServerResponse,
    origin: string,
): void {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-expose-headers', 'retry-after');
    res.setHeader('vary', 'origin');
    if (req.method !== 'OPTIONS') return;
    res.setHeader('access-control-allow-methods', 'GET, POST');
    res.setHeader(
        'access-control-allow-headers',
        req.headers['access-control-request-headers'] ?? 'content-type',
    );
}

// Stream every event as SSE. This is `serve`'s own dialect, not the frames of the `@stitchapi/*` hosts:
// one frame per engine event, `event:` its type and `data:` the event as JSON, so a remote caller sees
// what a local `.stream()` consumer sees. It is additive-open (CONTRACT.md P27): new event types and
// new fields may appear, so a client ignores what it does not know. The run ends with its own `done`
// event; one that breaks off (an unexpected throw, a value JSON cannot carry) ends with an `error`
// event of status 500.
//
// `res.write` on a dead socket returns `false` but never throws, so the loop would go on for ever once
// the client has left. `openStream` ends it: releasing it on 'close' aborts the run, a silent one
// included, and settles the pending read.
//
// Frame bodies come from {@link frameBody}, which withholds a failure's raw message and the
// upstream-naming trace fields unless `disclose` is on.
async function streamSse(
    res: ServerResponse,
    stream: AsyncIterable<StitchEvent>,
    disclose: boolean | undefined,
    name: string,
): Promise<void> {
    const events = openStream(stream);
    const onClose = (): void => {
        void events.release();
    };
    res.on('close', onClose);
    const write = (ev: StitchEvent): void => {
        const data = toJson(frameBody(ev, disclose, name));
        res.write(sseFrame({ event: ev.type, data }));
    };
    res.writeHead(200, SSE_HEADERS);
    try {
        while (!res.writableEnded && !res.destroyed) {
            const ev = await events.next();
            if (ev === undefined) break;
            write(ev);
        }
    } catch (e) {
        if (!res.writableEnded && !res.destroyed)
            write({ ...toErrorEvent(e), status: 500 });
    }
    res.off('close', onClose);
    res.end();
    await events.release();
}

// Consume the stream and return the final result as JSON, or the failure as the shared reply: its
// `message` is the reason phrase for the response status unless `disclose` is on, and a
// delegate-backoff `RateLimitError` (its `error` event carries `retryAfter`, in ms) also answers with
// a `Retry-After` header, so a caller backs off for as long as the upstream asked.
async function runJson(
    res: ServerResponse,
    stream: AsyncIterable<StitchEvent>,
    disclose: boolean | undefined,
): Promise<void> {
    let value: unknown;
    let failure: Extract<StitchEvent, { type: 'error' }> | undefined;
    for await (const ev of stream) {
        if (ev.type === 'result') value = ev.data;
        else if (ev.type === 'error') failure = ev;
    }
    if (failure)
        sendJson(
            res,
            genericReply(
                failureStatus(failure.status),
                disclose ? failure.message : undefined,
                failure.retryAfter,
            ),
        );
    else sendOk(res, value);
}

// The path of a request and the stitch name in it, or `undefined` when either cannot be decoded.
function readTarget(
    target: string,
): { url: URL; name: string | undefined } | undefined {
    try {
        const url = new URL(target, 'http://localhost');
        const match = /^\/stitch\/([^/]+)\/?$/.exec(url.pathname);
        return { url, name: match?.[1] && decodeURIComponent(match[1]) };
    } catch {
        return undefined;
    }
}

// `Content-Type` is deliberately not checked: `curl -d` labels a JSON body as a form, and that call
// has to keep working. The origin and host rules decide who is answered, whatever the body claims
// to be.
function handler(
    registry: StitchRegistry,
    {
        body,
        disclose,
        allow,
    }: Pick<ServeOptions, 'body' | 'disclose' | 'allow'>,
    // The name `serve()` was bound to. Given, or with `allow.hosts`, `Host` is checked.
    bound?: string,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
    const origins = allowList(allow?.origins, 'origins', (entry) => {
        const url = originOf(entry);
        return url && originKey(url);
    });
    const names = allowList(allow?.hosts, 'hosts', hostName);
    const checkHost = bound !== undefined || allow?.hosts !== undefined;
    if (bound !== undefined) names.add(bound.toLowerCase());

    // Fold the P12 scalar and parse the cap ONCE here, not per request. An unparseable token
    // resolves to `undefined` and lands on the default cap — a typo can never widen this to
    // "unbounded".
    const max = typeof body === 'object' ? body.max : body;
    const limit = parseBytes(max) ?? MAX_REQUEST_BODY_BYTES;

    const answer = async (
        req: IncomingMessage,
        res: ServerResponse,
    ): Promise<void> => {
        // Who is asking comes first: nothing is listed, read or run for a refused caller.
        if (checkHost && !knownHost(req.headers.host, names)) {
            sendJson(
                res,
                genericReply(
                    403,
                    'host not allowed: name it in `allow.hosts` (--allow-host)',
                ),
            );
            return;
        }
        const origin = originOf(req.headers.origin ?? '');
        if (origin && origins.has(originKey(origin))) {
            allowCors(req, res, originKey(origin));
            if (req.method === 'OPTIONS') {
                res.writeHead(204);
                res.end();
                return;
            }
        } else if (!ownOrigin(req)) {
            sendJson(
                res,
                genericReply(
                    403,
                    'origin not allowed: name it in `allow.origins` (--allow-origin)',
                ),
            );
            return;
        }

        const target = readTarget(req.url ?? '/');
        if (!target) {
            sendJson(res, genericReply(400, 'malformed request path'));
            return;
        }
        const { url, name } = target;

        if (req.method === 'GET' && /^\/(stitch\/?)?$/.test(url.pathname)) {
            sendOk(res, { stitches: Object.keys(registry).sort() });
            return;
        }
        if (name === undefined) {
            sendJson(res, genericReply(404));
            return;
        }
        if (req.method !== 'POST') {
            sendJson(res, genericReply(405));
            return;
        }

        let stitch;
        try {
            stitch = selectStitch(registry, name);
        } catch (e) {
            sendJson(res, genericReply(404, (e as Error).message));
            return;
        }

        let input: StitchInput | undefined;
        try {
            input = parseInput(await readBody(req, limit));
        } catch (e) {
            sendJson(
                res,
                e instanceof PayloadTooLargeError
                    ? genericReply(413, e.message)
                    : genericReply(400, 'invalid JSON body'),
            );
            return;
        }

        if (!input) {
            sendJson(
                res,
                genericReply(400, 'request body must be a JSON object'),
            );
            return;
        }

        // Thread cancellation: if the client goes away (`req`/`res` 'close') abort the run so the
        // engine cancels the in-flight upstream call and stops reconnecting — otherwise an infinite
        // SSE stream would run forever, buffering chunks, for a caller that has already left.
        const controller = new AbortController();
        const onClose = (): void => {
            controller.abort();
        };
        req.on('close', onClose);
        res.on('close', onClose);
        try {
            const stream = stitch.stream({
                ...input,
                signal: controller.signal,
            }) as AsyncIterable<StitchEvent>;
            if (wantsSse(req, url))
                await streamSse(res, stream, disclose, name);
            else await runJson(res, stream, disclose);
        } finally {
            req.off('close', onClose);
            res.off('close', onClose);
        }
    };

    return async (req, res) => {
        try {
            await answer(req, res);
        } catch (e) {
            // Only a reply that has not started can still say 500.
            if (res.headersSent) res.end();
            else
                sendJson(
                    res,
                    genericReply(
                        500,
                        disclose ? toErrorEvent(e).message : undefined,
                    ),
                );
        }
    };
}

// A framework-free request handler. Exposed so it can be mounted in an existing
// server or driven directly in tests. `body` caps the request body (413 past it) — the
// scalar or the `{ max }` envelope; defaults to {@link MAX_REQUEST_BODY_BYTES}. `disclose`
// sends a failure's raw message instead of the status's reason phrase (default off). `allow`
// names the other browser origins and the host names to answer (403 for the rest); `Host` is
// checked only when `allow.hosts` is given.
//
// The returned handler never rejects: a request it cannot serve, or a failure it did not expect, is an
// error reply. A mounting server that forgets a `.catch` stays up.
export function createServeHandler(
    registry: StitchRegistry,
    options: Pick<ServeOptions, 'body' | 'disclose' | 'allow'> = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
    return handler(registry, options);
}

// Start a local server exposing the registry. `port: 0` (or the default 8787 taken)
// resolves to whatever port the OS assigned, reported on the handle.
export function serve(
    registry: StitchRegistry,
    opts: ServeOptions = {},
): Promise<ServeHandle> {
    const host = opts.host ?? '127.0.0.1';
    return new Promise((resolve) => {
        const handle = handler(registry, opts, host);
        const server = createServer((req, res) => {
            void handle(req, res);
        });
        server.listen(opts.port ?? 8787, host, () => {
            const addr = server.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            resolve({
                // An IPv6 address takes brackets in a URL.
                url: `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`,
                port,
                server,
                close: () =>
                    new Promise<void>((r) =>
                        server.close(() => {
                            r();
                        }),
                    ),
            });
        });
    });
}
