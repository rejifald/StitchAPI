// The execution engine: turns a resolved config + input into a stream of typed events.
// `execute` is an async generator (start → progress → drift → result → done); the await
// path consumes it to the result. `executeRaw` runs the request once and returns the raw
// response (used by cookieSession to read Set-Cookie from a login stitch).
// Type-only: erased at compile time, so the cache engine is NOT statically bundled into core.
// The real module is reached via a lazy `import('./cache')` only when a stitch has a `cache`
// block (bundle-frugal gate — ADR 0003 decision 11).
import type { CacheController, CacheHit, RequestDescriptor } from './cache';
import { compact } from './compact';
import { classifyDiff, renderConcretePath, validationErrors } from './drift';
import { fetchAdapter } from './http-adapter';
import {
    CircuitOpenError,
    RateLimitError,
    TimeoutError,
    acceptsStatus,
    backoffDelay,
    createCircuit,
    parseRetryAfter,
    withTimeout,
} from './resilience';
import { vaultView } from './store';
import { classifyStatus, flagFinding, interpretOf } from './surface';
import type { Surface, SurfaceOutcome } from './surface';
import { observe } from './trace';
import type {
    AcquireOptions,
    Adapter,
    AdapterRequest,
    AdapterResult,
    AuthContext,
    Clock,
    DriftFinding,
    DriftSpec,
    PaginateOptions,
    ResolvedStitchConfig,
    RunContext,
    StitchEvent,
    StitchInput,
    StitchStore,
    TraceSink,
} from './types';
import { StitchError } from './types';
import {
    abortReason,
    appendQueryString,
    buildQuery,
    expandPath,
    getPath,
    hex,
    isSafeMethod,
    isSecretPayloadKey,
    joinUrl,
    newRunContext,
    now,
    parseDuration,
    scrubText,
    scrubUrl,
    shown,
    startTimer,
    systemClock,
    topLevelQueryIndex,
} from './util';
import type { Validator } from './validator';

// Browser-safe UUID for Idempotency-Key: crypto.randomUUID where available (Node ≥ 19,
// secure browser contexts), else a Math.random v4 — uniqueness, not secrecy, is the need.
function randomUUID(): string {
    const c = globalThis.crypto as Crypto | undefined;
    if (c?.randomUUID) return c.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
        const r = Math.floor(Math.random() * 16);
        return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
}

/** One throttle grant: how long it waited, and — once per throttle — why it is per-process. */
interface Acquired {
    waited: number;
    note?: string;
}

export interface Runtime {
    cfg: ResolvedStitchConfig;
    adapter: Adapter;
    throttle: {
        acquire(key: string, opts?: AcquireOptions): Promise<Acquired>;
        release(key: string): void;
    };
    trace: TraceSink;
    store: StitchStore;
    clock: Clock;
    authCtx: AuthContext;
    /** Lazily-initialised cache controller (ADR 0003). Memoised so all calls of one stitch share
     *  a single coalescer + LRU; the `import('./cache')` fires once, only for a cached stitch. */
    cacheInit?: Promise<CacheController> | undefined;
}

export function makeRuntime(
    cfg: ResolvedStitchConfig,
    throttle: Runtime['throttle'],
    trace: TraceSink,
    store: StitchStore,
    opts?: { vault?: StitchStore; principal?: string; clock?: Clock },
): Runtime {
    const clock = opts?.clock ?? systemClock;
    const authCtx: AuthContext = {
        store,
        // Secrets live in the vault, off `__config` and redacted from traces. A seam injects its
        // shared vault; otherwise it is a reserved namespace over the config's `vault` backend,
        // falling back to the store the throttle counters already share.
        vault: opts?.vault ?? vaultView(cfg.vault ?? store),
        // The SAME clock the engine schedules on (ADR 0010), so a strategy's time-driven control
        // flow — oauth2's token freshness window — is deterministic under an injected clock.
        clock,
        emit: () => {
            /* progress surfaces via yielded events, not authCtx */
        },
    };
    // The principal is set only when a seam binds one — it is never sourced from StitchInput.
    if (opts?.principal !== undefined) authCtx.principal = opts.principal;
    return {
        cfg,
        adapter: cfg.adapter ?? fetchAdapter(),
        throttle,
        trace,
        store,
        clock,
        authCtx,
    };
}

// A per-call view of the shared `authCtx` whose `emit` collects `info` events into `sink`. The
// Runtime (and its `authCtx`) is shared across a stitch's concurrent calls, so the buffer must be
// per-call: spread a fresh ctx (sharing store/vault/principal) with a private emit, run the
// strategy, then yield whatever it announced. `apply`/`refresh` are plain async fns and can't yield.
function emitInto(
    run: Run,
    sink: StitchEvent[],
    parent: RunContext,
): AuthContext {
    return {
        ...run.rt.authCtx,
        // The current run (ADR 0007) so a strategy that spawns a sub-call — `cookieSession`'s
        // login — can run it as a CHILD of this run (parentSpanId = run.spanId).
        run: parent,
        emit: (topic, detail) =>
            sink.push(
                compact({
                    type: 'info',
                    topic,
                    // It can quote a request or an error, so it is text like any other.
                    detail: detail && safeText(run, detail),
                    at: now(),
                }),
            ),
    };
}

// The DISPLAY name — on every event, trace line, OTLP span name and hook. The `path` fallback is
// scrubbed: `stitch('https://h/x?api_key=S')` lands its URL on `path`, and an unnamed stitch's
// name must not carry the credential into a log. The store keys below (`hostKey`, and
// `cacheStitchId` in cache.ts) keep the RAW fallback — re-deriving them is #845's call.
const storeKeyOf = (cfg: ResolvedStitchConfig) =>
    cfg.name ?? cfg.path ?? 'stitch';
export const nameOf = (cfg: ResolvedStitchConfig) => scrubUrl(storeKeyOf(cfg));

// The low-cardinality target an HTTP attempt span is named by — `{method} {template}`, the OTel
// HTTP client convention, and the OTLP sink's `url.template` attribute. It is the stitch's RFC 6570
// PATH template as written, never expanded: `/users/{id}`. The rule, in order:
//   1. a function `url` (or a function `baseUrl`, whose path prefix is then unknown) is computed per
//      call, so it names nothing — no template;
//   2. the endpoint is `url`, else `baseUrl` + `path` (joined as `buildRequest` joins them);
//   3. every query (a literal `?…`, a `{?q}`/`{&q}` operator) and fragment is dropped, so a secret
//      riding the query never reaches a span name;
//   4. scheme and authority (userinfo, host, port) are dropped, leaving the path — the scheme is
//      optional, so a scheme-relative `//user:pass@host/x` is authority too;
//   5. an absolute `url` that carries no `{…}` variable is a single literal URL, whose path may be an
//      instance id (`/users/42`) or a secret, so it is no template either. A relative `path` — the
//      stitch's declared route — is a template even with no variable (`/users`).
// An expression body never contains `{` (RFC 6570), so both patterns exclude it: a stray `{#…` with
// no closing brace then fails in one scan instead of re-scanning to the end from every `{`.
const ORIGIN = /^(?:[a-z][a-z\d+.-]*:)?\/\/(?:[^/{]|\{[^/{}][^{}]*\})*/i;
function urlTemplate(cfg: ResolvedStitchConfig): string | undefined {
    const { url, baseUrl, path = '' } = cfg;
    const base = url === undefined ? baseUrl : '';
    const raw = url ?? path;
    if (typeof raw === 'function' || typeof base === 'function') return;
    const t = joinUrl(base ?? '', raw)
        .replace(/\{[?&#][^{}]*\}|[?#].*/g, '')
        .replace(ORIGIN, '');
    return t && (t.includes('{') || !ORIGIN.test(raw)) ? t : undefined;
}

// Inject a stable Idempotency-Key on writes. The key is computed once per logical call (here,
// in buildRequest) and the attempt loop reuses the same request, so it stays constant across
// retries. SAFE methods are skipped, and a caller-provided header wins (`headers` is already
// folded to lower case by `buildRequest`, so a case-insensitive match is a plain lookup).
// "Safe" rather than "GET/HEAD" because QUERY is a read that carries a body: stamping a
// dedupe token on a request that changes nothing is a category error, and the header would
// vary the cache key on every send.
function applyIdempotency(
    cfg: ResolvedStitchConfig,
    input: StitchInput,
    method: string,
    headers: Record<string, string>,
): void {
    if (!cfg.idempotency) return;
    if (isSafeMethod(method)) return; // writes only
    const header = (cfg.idempotency.header ?? 'Idempotency-Key').toLowerCase();
    if (Object.hasOwn(headers, header)) return;
    const keyOf = cfg.idempotency.keyOf;
    headers[header] = keyOf ? keyOf(input) : randomUUID();
}

const resolveStr = (v: string | (() => string) | undefined): string =>
    typeof v === 'function' ? v() : (v ?? '');

function buildRequest(
    cfg: ResolvedStitchConfig,
    input: StitchInput,
): AdapterRequest {
    // Endpoint resolution: when `url` is set it IS the whole endpoint (no base), but still
    // templated + query-split like a path. Otherwise join `baseUrl` + `path`. (Surface-specific
    // shaping — graphql's body/method/`/graphql` default — is applied below / by its helper.)
    const usingUrl = cfg.url !== undefined;
    const base = usingUrl ? '' : resolveStr(cfg.baseUrl);
    const raw = usingUrl ? resolveStr(cfg.url) : (cfg.path ?? '');
    // Split off a literal `?predefined=query` (brace-aware, so a `{?x}` template operator
    // isn't mistaken for it); the template part is expanded, the rest are query defaults.
    const qIdx = topLevelQueryIndex(raw);
    let tpl = raw;
    let predefined: Record<string, unknown> = {};
    if (qIdx >= 0) {
        tpl = raw.slice(0, qIdx);
        predefined = Object.fromEntries(
            new URLSearchParams(raw.slice(qIdx + 1)) as unknown as Iterable<
                [string, string]
            >,
        );
    }
    const query = { ...predefined, ...(input.query ?? {}) };
    const urlWith = (params: Record<string, unknown> = {}): string =>
        appendQueryString(
            joinUrl(base, expandPath(tpl, params)),
            buildQuery(query, cfg.wire?.array),
        );
    const url = urlWith(input.params);
    // A relative endpoint can't be fetched by the default transport — fail with a clear config
    // error here instead of a cryptic "Failed to parse URL" from fetch. A custom `adapter` OR a
    // surface that replaces the transport (`cfg.kind.execute`, ADR 0008 — e.g. `shell`, whose
    // "url" is a `shell:` pseudo-endpoint) may legitimately use a non-http URL, so this only
    // guards the default HTTP transport.
    if (
        cfg.adapter === undefined &&
        cfg.kind.execute === undefined &&
        !/^https?:\/\//i.test(url)
    ) {
        // A relative `url` set alongside a `baseUrl` is the common footgun: `url` is the whole
        // endpoint and ignores `baseUrl`, so the base is never joined — they almost certainly
        // meant `path`. Point straight at that instead of the generic guidance.
        const hint =
            cfg.url !== undefined && cfg.baseUrl !== undefined
                ? 'A relative `url` does NOT join `baseUrl` — `url` is the whole endpoint, so `baseUrl` is ignored. Pass the relative endpoint as `path` instead.'
                : 'Set `url` to a full endpoint, or give a relative `path` a `baseUrl` (e.g. from a shared fragment).';
        const e = new Error(
            `stitch ${JSON.stringify(nameOf(cfg))}: request URL ${JSON.stringify(scrubUrl(url))} is not absolute. ` +
                hint,
        );
        e.name = 'StitchConfigError';
        throw e;
    }
    const method = (cfg.method ?? 'GET').toUpperCase();
    const headers = { ...(cfg.headers ?? {}), ...(input.headers ?? {}) };
    let req: AdapterRequest = compact({
        url,
        method,
        headers,
        body: input.body,
        // The `wire` envelope is the AUTHORING shape; `AdapterRequest` stays flat, and
        // Both sides now spell the wire-format fields the same way; the FOREIGN spellings live
        // on the duck-types that meet a foreign API (`XhrLike.responseType`), and each adapter
        // converts there (CONTRACT.md P18/P24 (a)).
        bodyType: cfg.wire?.body,
        multipart: cfg.wire?.multipart,
        // Read by the transport only for a `'form'` body; the query string was already serialised
        // into `url` above, by the same walker and the same `wire.array`.
        array: cfg.wire?.array,
        response: cfg.wire?.response,
    });
    // Per-call execution controls (ADR 0005 Decisions 8-9): cancellation + byte progress, threaded
    // BEFORE the surface shapes the request so a surface that spreads `base` (e.g. `download`)
    // keeps them. Runtime-only — they never came from `__config`.
    if (input.signal) req.signal = input.signal;
    if (input.onProgress) req.onProgress = input.onProgress;
    // The surface shapes the request (graphql packs { query, variables } + forces POST, …);
    // absent, the http identity above stands.
    if (cfg.kind.buildRequest) req = cfg.kind.buildRequest(cfg, input, req);
    // Header names are case-insensitive on the wire, but the bag they travel in is not, and every
    // auth strategy reads and writes it by ONE key (`req.headers['cookie']`, `['authorization']`, the
    // lower-cased `apiKey` name). A caller's `Cookie` / `X-API-Key` / `Authorization` (an
    // `input.headers` slot, a config header, a surface's own) is a DIFFERENT key to that code, so the
    // strategy's pair landed beside the caller's instead of replacing it, and `fetch` joined the two
    // on the wire (`X-API-Key: FORGED, REAL`; `Cookie: SESSION=forged; SESSION=real`). Fold the names
    // to lower case once, here, after the last place a header can be authored and before auth runs
    // (it runs on a clone of this request), so there is only one spelling to collide on. The merge
    // order decides a clash: a later source (the call's input over the config) wins.
    req.headers = Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    // Idempotency runs AFTER surface shaping so a surface that forces a write still gets a key.
    applyIdempotency(cfg, input, req.method, req.headers);
    // The URL as the `start` event shows it. A path has no names in it, so the value of a secret-named
    // param (`/reset/{token}`) can only be left out here, where the template is still at hand.
    if (input.params && req.url === url)
        shown.set(req, {
            url: urlWith(
                Object.fromEntries(
                    Object.entries(input.params).map(([k, v]) => [
                        k,
                        v != null && isSecretPayloadKey(k) ? 'REDACTED' : v,
                    ]),
                ),
            ),
        });
    return req;
}

const cloneReq = (r: AdapterRequest): AdapterRequest => ({
    ...r,
    headers: { ...r.headers },
});
const hostKey = (req: AdapterRequest, cfg: ResolvedStitchConfig): string => {
    if (cfg.throttle?.pool === 'host') {
        try {
            return new URL(req.url).host;
        } catch {
            /* fall through */
        }
    }
    return storeKeyOf(cfg);
};

// A non-enumerable back-reference from an `error` event to the live error instance it was built
// from. Used ONLY for a RateLimitError so the awaited path can re-throw the REAL instance — keeping
// its `response` and class identity — rather than a flattened StitchError. Non-enumerable means it
// never reaches a trace sink (which serialises via Object.entries / JSON.stringify, both of which
// skip it), so the full `response` can't leak into a JSONL/console log. See `rebuildError` in handle.ts.
export const ERROR_SOURCE = Symbol('stitch.errorSource');

// The single writer of that channel: pin the live error behind an event so the awaited / `.safe()`
// path can recover it. `defineProperty` defaults to non-configurable, so a second pin on the same
// event throws — routing every producer through one helper is what makes "written once" structural,
// rather than an accident of mutually-exclusive branches at the call sites.
export const pinSource = <E extends object>(evt: E, err: unknown): E => {
    Object.defineProperty(evt, ERROR_SOURCE, { value: err, enumerable: false });
    return evt;
};

// Must the live error ride that channel to the caller, or can the awaited path rebuild it from the
// event alone? One question, asked once — the mirror of `rebuildError` in handle.ts,
// which decides what to do with whatever arrives. Three kinds ride:
//   • an error carrying `.response` (issue #155) — the full error response (body + url) for
//     `StitchError.body`/`.url`. Tested FIRST and untyped, because a BYO adapter may throw a
//     non-Error bag that carries one.
//   • a delegate-backoff RateLimitError (issue #145) — re-thrown as THAT instance, class identity
//     and `retryAfter` intact. (#662 folds this arm into the next by making it a StitchError.)
//   • any other foreign Error — a bare transport/internal failure (undici UND_ERR_SOCKET /
//     ECONNRESET / DNS, an AbortError, …) whose `.cause` becomes `StitchError.cause`, so a caller
//     can tell a socket reset from a generic "fetch failed". A StitchError the engine minted itself
//     is excluded: it keeps being rebuilt from the event (unchanged behaviour).
const ridesThrough = (err: unknown): boolean =>
    (err as { response?: AdapterResult } | null | undefined)?.response !==
        undefined ||
    err instanceof RateLimitError ||
    (err instanceof Error && !(err instanceof StitchError));

// Delegate-backoff (issue #145): the one place that decides a response is a rate-limit signal the
// host must own — `throttle.delegate` on AND the status matches `throttle.on` (default [429]) —
// and builds the error, `Retry-After` parsed by the same helper the internal retry uses. The
// buffered attempt loop and the streaming open both call it, so the paths cannot drift.
const delegateRateLimit = (
    cfg: ResolvedStitchConfig,
    res: AdapterResult,
    clock: Runtime['clock'],
    attempts: number,
): RateLimitError | undefined =>
    cfg.throttle?.delegate === true &&
    acceptsStatus(cfg.throttle.on ?? [429])(res.status)
        ? new RateLimitError({
              status: res.status,
              retryAfter: parseRetryAfter(res.headers['retry-after'], clock),
              response: res,
              attempts,
          })
        : undefined;

// A non-enumerable channel for the retained pre-validation body (`.inspect()`, ADR 0016). Like
// ERROR_SOURCE, non-enumerable means a trace sink (Object.entries / JSON.stringify) never sees it, so
// the unredacted body can't leak into a JSONL/console log. Rides the `result` event on the success
// path and the pinned StitchError (via ERROR_SOURCE) on the hard-fail path; read by `.inspect()` only.
export const RAW_BODY = Symbol('stitch.rawBody');

// Per-call run flags (ADR 0016), threaded into `execute` by `.inspect()`. `retainRaw` retains the
// pre-validation body and surfaces it on the terminal event; `bypassCache` skips the cache entirely
// (neither read nor write). Both default off, so the await/safe/stream paths are byte-identical.
export interface RunFlags {
    retainRaw?: boolean;
    bypassCache?: boolean;
}

/**
 * Everything one run carries from `start` to `done`, in one value: what it runs on, who it is, and
 * the few things that move while it does.
 */
interface Run {
    rt: Runtime;
    name: string;
    /** Run identity (ADR 0007). A page's requests nest under a context of their own instead. */
    id: RunContext;
    /** When the run began: `done.elapsed` and `timeout.total` count from here. */
    t0: number;
    /** What the caller passed, and the request before (`base`) and after auth: see `safeText`. */
    input: StitchInput;
    base?: AdapterRequest;
    req?: AdapterRequest;
    /** The live attempt counter every event stamps. */
    attempts: number;
    /** The `timeout.total` deadline. A stream's reopen starts a new one (ADR 0026). */
    budget: TotalBudget | undefined;
    /** Surface the pre-validation body on the terminal event (`.inspect()`, ADR 0016). */
    retainRaw: boolean | undefined;
}

const newRun = (
    rt: Runtime,
    id: RunContext,
    input: StitchInput,
    retainRaw?: boolean,
): Run => {
    const t0 = now();
    return {
        rt,
        name: nameOf(rt.cfg),
        id,
        input,
        t0,
        attempts: 0,
        budget: totalBudget(rt.cfg, t0),
        retainRaw,
    };
};

/** How a run came out. A path RETURNS one; only the envelope (`execute`) turns it into events. */
type RunOutcome = Succeeded | Failed;
interface Succeeded {
    ok: true;
    value: unknown;
    status: number;
    /** The pre-validation body, for `.inspect()`. Absent when there is none: a stream, a cache hit. */
    raw?: unknown;
    vary?: string | undefined;
    /** Work owed once the terminal events are out. It must not throw: the run has already ended. */
    after?: () => Promise<void>;
}
interface Failed {
    ok: false;
    /** The `error` event, ready to emit. */
    error: StitchEvent;
}

// Attach the retained raw body to a terminal `result` event on the non-enumerable RAW_BODY channel —
// only when `.inspect()` asked for it (`run.retainRaw`). A no-op otherwise, so the await/safe path
// yields a byte-identical event. The body never serialises into a trace sink (non-enumerable).
function withRaw(ev: StitchEvent, run: Run, raw: unknown): StitchEvent {
    if (run.retainRaw)
        Object.defineProperty(ev, RAW_BODY, { value: raw, enumerable: false });
    return ev;
}

// The contract-violation (hard drift) error event. When `.inspect()` asked to retain the raw body,
// pin a StitchError carrying it (on RAW_BODY) via the ERROR_SOURCE channel, so `.inspect()` recovers
// the body the failure path would otherwise drop (ADR 0016, required engine change). Without
// `retainRaw` the event is identical to before — no source pinned — so the await/safe path rebuilds
// its own StitchError exactly as it did pre-0016.
function contractViolationEvt(
    run: Run,
    status: number,
    raw?: unknown,
): StitchEvent {
    const evt: Extract<StitchEvent, { type: 'error' }> = {
        type: 'error',
        name: run.name,
        message: 'contract violation (drift)',
        status,
        attempts: run.attempts,
        at: now(),
    };
    if (run.retainRaw) {
        const err = new StitchError('contract violation (drift)', {
            status,
            attempts: run.attempts,
        });
        Object.defineProperty(err, RAW_BODY, { value: raw, enumerable: false });
        pinSource(evt, err);
    }
    return evt;
}

// The failing error's class discriminator for the `errorType` event field: its `name` (CONTRACT.md
// P10 — what `StitchError` subclasses set), so a sink can tell a `TimeoutError` from a socket
// `TypeError` without parsing the message. A plain `Error` names nothing — an HTTP status failure
// is one, and it carries `status` instead — so it yields `undefined` and the field is omitted.
const errorType = (err: unknown): string | undefined => {
    const n = (err as Error | undefined)?.name;
    return n === 'Error' ? undefined : n;
};

// Where a THROWN value (a transport / adapter / hook failure) becomes the error event — and so, via
// `rebuildError`, the `StitchError.message` every surface reads: MCP, serve, the host SSE frames,
// the trace sinks, OTLP `status.message`, pino / sentry. A transport writes the URL it called into
// its own message (`Failed to parse URL from http://host:99999/v1?api_key=…`, `request to
// https://host/v1?api_key=… failed`), so the message is URL-scrubbed HERE and no consumer has to
// remember to. The two other places the engine writes free text onto an event scrub the same way:
// `surfaceErrEvt` (a surface's verdict, which can quote an upstream body) and the `retry` progress
// `detail` of the transport and `interpret` arms. The foreign error is not touched: it rides on as
// `cause` (see `ridesThrough`), raw, for a caller who deliberately walks it. A bag with no
// `message` — or a `throw undefined` / `throw null`, which has no properties at all — is reported
// as the string it stringifies to.
//
// `safeText` also takes out what the text repeats of the request's own secrets — a header value a
// transport refused, a variable an upstream quoted back — since a bare value has no name beside it.
const safeText = ({ input, req, base }: Run, text: string): string =>
    scrubText(text, input, req, base);

// A surface's verdict is often an upstream's wording, so it is bounded too — after the scrub, which
// a cut value would escape.
const verdictText = (run: Run, text: string): string =>
    safeText(run, text).replace(/^([^]{1000})[^]+/, '$1…');

// `rides` says whether the live error reaches the awaited caller; only a caller that knows better than
// `ridesThrough` passes it.
function errEvt(
    run: Run,
    err: unknown,
    rides = ridesThrough(err),
): StitchEvent {
    const e = (err ?? {}) as {
        message?: string;
        status?: number;
        response?: AdapterResult;
    };
    // An error that already ended a run of its own (a login, a stitch called from a callback) was
    // read there, by the run that knew its secrets: start from that text.
    const message = safeText(
        run,
        shown.get(e)?.message ?? String(e.message ?? err),
    );
    const url = e.response?.url;
    // A thrown string or `undefined` cannot be a weak key, and has nothing to look up later.
    if (e === Object(e))
        shown.set(e, { message, url: url && safeText(run, url) });
    const evt: Extract<StitchEvent, { type: 'error' }> = compact({
        type: 'error',
        name: run.name,
        message,
        errorType: errorType(err),
        attempts: run.attempts,
        at: now(),
    });
    if (e.status !== undefined) evt.status = e.status;
    // Delegate-backoff signal: the structured `retryAfter` is stamped onto the EVENT so `.stream()`
    // consumers see it; the live instance itself rides ERROR_SOURCE below for the awaited path.
    if (err instanceof RateLimitError && err.retryAfter !== undefined)
        evt.retryAfter = err.retryAfter;
    // Non-enumerable ⇒ nothing pinned here ever serialises into a trace sink (privacy preserved);
    // the enumerable `status`/`message` are all a sink sees.
    return rides ? pinSource(evt, err) : evt;
}

// An author's callback over the response (`transform`, `output`, `paginate`) may call another stitch.
// That call's StitchError arrives as it is, with its own body and url, instead of being rebuilt from
// the event like one minted while sending.
const callbackFailed = (run: Run, err: unknown): Failed => ({
    ok: false,
    error: errEvt(run, err, ridesThrough(err) || err instanceof StitchError),
});

// The one place a run's last two events are written: its `result` or `error`, then `done`.
function* terminal(run: Run, end: RunOutcome): Generator<StitchEvent> {
    const { attempts } = run;
    yield end.ok
        ? withRaw(
              {
                  type: 'result',
                  data: end.value,
                  status: end.status,
                  attempts,
                  at: now(),
              },
              run,
              end.raw,
          )
        : end.error;
    yield {
        type: 'done',
        ok: end.ok,
        elapsed: now() - run.t0,
        attempts,
        at: now(),
    };
}

// Validate the call input against the declared per-slot schemas and RETURN the input the request is
// built from. On success a declared slot's PARSED value replaces the one the caller passed —
// coerced, defaulted, stripped — so the request matches the declared contract, which is the same
// rule `validateValue` states for `output` (ADR 0015). Before issue #648 this returned `void` and
// dropped `r.value`, so a schema gated the call without shaping it: the unparsed input went on the
// wire, and an unknown `?tenant=` a caller tacked on still overwrote one pinned in the endpoint.
//
// It filters; it does not lock down. A slot with NO schema is untouched — an undeclared slot stays
// the full passthrough it has always been (a schema constrains one slot, not the call). The parsed
// values land in a COPY: the caller still holds the object it passed, so filtering the request can
// never rewrite a bound partial or a literal reused across a loop.
async function validateInput(
    cfg: ResolvedStitchConfig,
    input: StitchInput,
): Promise<StitchInput> {
    if (!cfg.input) return input;
    const out = { ...input } as Record<string, unknown>;
    for (const part of [
        'params',
        'query',
        'body',
        'headers',
        'variables',
    ] as const) {
        // `input.*` is widened to SchemaLike for authoring ergonomics, but `compose` →
        // `normalizeInput` has already coerced every present slot to a Validator by now.
        // `variables` (the graphql surface's primary input) validates here too, and its parsed
        // value reaches the `{ query, variables }` body because the surface's `buildRequest` is
        // handed THIS object. An absent optional slot parses to `undefined`, which leaves the
        // surface's `input.variables ?? input.body` fallback intact.
        const v = cfg.input[part] as Validator | undefined;
        if (!v) continue;
        const r = await v.validate(out[part]);
        if (!r.ok) {
            // Which field, and what the schema's author says about it: a caller (a model, over MCP)
            // corrects its input by this. The text can quote what it was given, so a value under a
            // secret name is taken out; the issues as the validator wrote them are read on purpose.
            const text = r.issues.map(({ path, message }) =>
                [renderConcretePath(path), message].filter(Boolean).join(': '),
            );
            const e = new Error(
                scrubText(`invalid ${part}: ${text.join(', ')}`, input),
            );
            e.name = 'ValidationError';
            Object.defineProperty(e, 'issues', { value: r.issues });
            throw e;
        }
        out[part] = r.value;
    }
    return out;
}

// Validate ONE value against the output schema (ADR 0015). On success returns the PARSED value —
// coerced, defaulted, stripped — so the result matches the declared contract; on failure returns the
// hard `error`/`invalid` findings that fail the call. Natural variance an honest schema permits
// (optional absent, nullable null, empty/heterogeneous arrays) validates clean and yields nothing.
async function validateValue(
    cfg: ResolvedStitchConfig,
    value: unknown,
): Promise<{ value: unknown; errors: DriftFinding[] }> {
    const out = cfg.output;
    if (!out) return { value, errors: [] };
    // Probe cast keeps `__kind` `unknown`, so this is a real comparison — not an always-true
    // check against the `'drift'` literal (the idiom used by `outputSchemaSource`).
    const isDrift = (out as { __kind?: unknown }).__kind === 'drift';
    const validator: Validator = isDrift
        ? (out as DriftSpec).schema
        : (out as Validator);
    const r = await validator.validate(value);
    if (r.ok) return { value: r.value, errors: [] };
    return { value, errors: validationErrors(r.issues, value) };
}

// Buffered output check: validate `raw` (→ the parsed value), then — when wrapped in `drift()` — diff
// the raw body against the validated value for soft drift (undeclared / coerced / defaulted). Returns
// the VALIDATED value as the result (sound; matches the contract) plus all findings. A validation
// failure short-circuits with the hard `error` findings and the raw value (the call will fail).
async function validateOutput(
    cfg: ResolvedStitchConfig,
    raw: unknown,
): Promise<{ value: unknown; findings: DriftFinding[] }> {
    const out = cfg.output;
    if (!out) return { value: raw, findings: [] };
    const { value: validated, errors } = await validateValue(cfg, raw);
    if (errors.length) return { value: raw, findings: errors };
    if ((out as { __kind?: unknown }).__kind === 'drift')
        return {
            value: validated,
            findings: classifyDiff(raw, validated, (out as DriftSpec).options),
        };
    return { value: validated, findings: [] };
}

// `timeout.total` is a WALL-CLOCK budget for the whole logical call: every attempt,
// backoff sleep, and throttle wait counts against one shared deadline (GAP-AUDIT §1.1).
interface TotalBudget {
    deadline: number; // epoch ms after which the call must fail with a timeout
    total: number; // configured total (ms), kept for the error message
}

function totalBudget(
    cfg: ResolvedStitchConfig,
    t0: number,
): TotalBudget | undefined {
    const total = parseDuration(cfg.timeout?.total);
    return total == null ? undefined : { deadline: t0 + total, total };
}

const budgetError = (b: TotalBudget): TimeoutError =>
    new TimeoutError(`timed out after ${b.total}ms`);

// Sleep `ms`, but never past the budget's deadline — when the budget would run out
// mid-wait, wait only the remainder and fail with the timeout error. The caller's
// `signal` (if any) is threaded into `sleep` so an abort interrupts a retry/reconnect
// backoff PROMPTLY (clearing the timer) instead of sleeping out the full delay.
async function sleepWithin(
    ms: number,
    budget?: TotalBudget,
    signal?: AbortSignal,
    clock: Clock = systemClock,
): Promise<void> {
    if (budget == null) return clock.sleep(ms, signal);
    // `timeout.total` stays on wall-clock — its deadline is not driven by the injected clock.
    const remaining = budget.deadline - now();
    if (remaining <= ms) {
        if (remaining > 0) await clock.sleep(remaining, signal);
        throw budgetError(budget);
    }
    return clock.sleep(ms, signal);
}

// Wait for what `start` begins, but no longer than the caller's `signal` or the budget allows: an
// abort rejects at once with the caller's reason, a spent budget with the timeout error, and a run
// that is already over never starts it. Only the WAIT ends. The work goes on, so a token refresh or
// a login still finishes and is stored for the other callers sharing it. `start` gets a signal for
// work that should stop with the wait (a lease poll, #693); a value that arrives after the wait was
// given up goes to `late`, and a late failure is dropped.
async function within<T>(
    start: (gone?: AbortSignal) => T | Promise<T>,
    budget?: TotalBudget,
    signal?: AbortSignal,
    late?: (value: T) => void,
): Promise<T> {
    if (signal?.aborted) throw abortReason(signal);
    if (!budget && !signal) return start();
    if (budget && budget.deadline - now() <= 0) throw budgetError(budget);
    const gone = new AbortController();
    const onAbort = (): void => {
        gone.abort(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort);
    const stop =
        budget &&
        startTimer(() => {
            gone.abort(budgetError(budget));
        }, budget.deadline - now());
    const interrupt = new Promise<never>((_, reject) => {
        gone.signal.addEventListener('abort', () => {
            reject(abortReason(gone.signal));
        });
    });
    const pending = (async () => start(gone.signal))();
    try {
        return await Promise.race([pending, interrupt]);
    } catch (e) {
        // Here, not in the interrupt itself: one in the same instant as the value can still lose the
        // race, and then the value is the caller's and not late.
        void pending.then(late, () => {
            /* it failed after the wait ended, or that failure is what is being thrown */
        });
        throw e;
    } finally {
        stop?.();
        signal?.removeEventListener('abort', onAbort);
    }
}

// What one grant has to say, in order: the throttle's once-only `throttle.per-process` note (#725 —
// a limit that cannot be fleet-wide on this store says so instead of degrading in silence), then
// the `throttled` progress when the grant actually waited.
function* grantEvents(r: Acquired, attempt: number): Generator<StitchEvent> {
    if (r.note)
        yield {
            type: 'info',
            topic: 'throttle.per-process',
            detail: r.note,
            at: now(),
        };
    if (r.waited > 0)
        yield {
            type: 'progress',
            phase: 'throttled',
            attempt,
            waited: r.waited,
            at: now(),
        };
}

// Materialize a streaming-path error body for StitchError.body. A streaming adapter hands back the
// live `ReadableStream` unparsed (so it can be decoded into deltas); on the error branch the stream
// is never decoded, so read it to text and best-effort JSON-parse it — the same shape the buffered
// path produces. A non-stream body (an adapter that already buffered) passes through unchanged; a
// read failure degrades to `undefined` rather than throwing over the original HTTP error.
async function drainErrorBody(body: unknown): Promise<unknown> {
    if (
        body == null ||
        typeof (body as ReadableStream<Uint8Array>).getReader !== 'function'
    ) {
        return body; // already buffered/parsed (or empty) — nothing to drain.
    }
    try {
        const reader = (body as ReadableStream<Uint8Array>).getReader();
        const dec = new TextDecoder();
        let text = '';
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            // After `done` is false, `value` is a Uint8Array (never undefined).
            text += dec.decode(value, { stream: true });
        }
        text += dec.decode();
        if (text === '') return undefined;
        try {
            return JSON.parse(text);
        } catch {
            return text; // not JSON — keep the raw text payload.
        }
    } catch {
        return undefined; // body already consumed / errored — don't mask the HTTP error.
    }
}

// Drop a response the loop is about to replace (a refresh or a retry). Only a live body needs it: an
// unread one would hold its socket open until it was garbage-collected.
const discardBody = (res: AdapterResult): void => {
    const body = res.body as Partial<ReadableStream> | null | undefined;
    if (typeof body?.getReader === 'function')
        void body.cancel?.().catch(() => {
            /* already errored — nothing left to release */
        });
};

/**
 * What an attempt settles on: the raw response (still needed for its status/headers/url — the
 * result event, the cache entry's `vary`, the paginator's `lastStatus`) together with the surface's
 * verdict on it. Since ADR 0022 Decision 1 the verdict is rendered INSIDE the loop, so a surface
 * can see a non-2xx and — from step 4 — ask for another attempt.
 *
 * A `!ok` outcome here is always an APPLICATION-level rejection of a well-formed response: a
 * transport-level failure threw instead, back at the terminal-verdict site.
 */
interface AttemptResult {
    res: AdapterResult;
    outcome: SurfaceOutcome;
}

/**
 * One physical request, from "may I send?" to its OPEN — for every kind of run (ADR 0026). A
 * buffered call, a page, a login and a stream's (re)open all come through here, so throttle, auth,
 * `timeout`, `retry`, delegate-backoff and the status verdict are written once.
 *
 * A buffered request opens when its body has arrived; a live one (`baseReq.stream`) when its
 * headers have, and what differs for it is only what an unread body forces: it takes no concurrency
 * slot (ADR 0005 D12), its verdict is the status alone (ADR 0022), and `baseReq.signal` stays linked
 * to the transport after this returns — the caller hands in a signal scoped to the run.
 *
 * `parent` is the span its requests nest under: the run, or the page being fetched. `prior` is the
 * number of attempts an earlier open of the same stream already made. Attempts number
 * on from it, and a reopen gets exactly one: `sse.reconnect` owns the trying again from there.
 */
async function* attemptLoop(
    run: Run,
    baseReq: AdapterRequest,
    parent = run.id,
    prior = 0,
): AsyncGenerator<StitchEvent, AttemptResult> {
    const { rt, budget } = run;
    const { cfg } = rt;
    const { auth } = cfg;
    const live = baseReq.stream;
    const max = prior ? prior + 1 : (cfg.retry?.attempts ?? 1);
    // P7: `retry.on` accepts a status list OR a predicate — normalize to one matcher.
    const retryMatch = acceptsStatus(cfg.retry?.on ?? [429, 502, 503, 504]);
    const eachMs = parseDuration(cfg.timeout?.each);
    const key = hostKey(baseReq, cfg);
    let refreshed = false;
    // Delegate-backoff mode (issue #145, folded into `throttle` — P14): the host owns the gate. We
    // bypass the internal throttle for the call (no acquire/release, so `throttle` is inert and no
    // `throttled` event fires) and, on a response whose status matches `rlMatch` (default [429]),
    // surface a RateLimitError instead of retrying. Everything else — auth, the success path,
    // non-rate-limit failures — is unchanged.
    const delegate = cfg.throttle?.delegate === true;
    // One step of the auth strategy, and what it announced. An interrupted step announces nothing,
    // like one that threw.
    const authStep = async (
        step: (ctx: AuthContext) => void | Promise<void>,
    ): Promise<StitchEvent[]> => {
        const infos: StitchEvent[] = [];
        await within(
            () => step(emitInto(run, infos, parent)),
            budget,
            baseReq.signal,
        );
        return infos;
    };

    for (let attempt = prior + 1; attempt <= max; attempt++) {
        run.attempts = attempt;
        // Skip the throttle entirely in delegate mode — the outer gate paces the call, so acquiring
        // here would double-count against it (the bug this mode fixes).
        const grant = delegate
            ? undefined
            : await within(
                  (gone) =>
                      rt.throttle.acquire(
                          key,
                          compact({ rateOnly: live, signal: gone }),
                      ),
                  budget,
                  baseReq.signal,
                  // A limiter that ignores its signal still ends in a grant: hand it straight back.
                  // A live open is rate-only (Decision 12) and holds no slot.
                  () => {
                      if (!live) rt.throttle.release(key);
                  },
              );
        try {
            // Inside the `try`: a reader may stop at one of these, and the slot has to go back.
            if (grant) yield* grantEvents(grant, attempt);
            const req = cloneReq(baseReq);
            run.base = baseReq;
            run.req = req;
            if (auth) yield* await authStep((ctx) => auth.apply(req, ctx));
            await cfg.hooks?.onRequest?.({ name: nameOf(cfg), attempt, req });
            // One span per PHYSICAL request (ADR 0017 D6): its id is minted HERE, at request time,
            // and parented to the run — or to the page when paginating (`parent` is then the
            // page's context). A resend (retry, auth refresh) is a new request, so it mints a new id.
            yield {
                type: 'progress',
                phase: 'request',
                attempt,
                spanId: hex(8),
                parentSpanId: parent.spanId,
                at: now(),
            };

            // Clamp this attempt's abort to whatever is left of the total budget.
            const attemptMs =
                budget == null
                    ? eachMs
                    : Math.min(
                          eachMs ?? Infinity,
                          Math.max(0, budget.deadline - now()),
                      );
            // A surface may REPLACE the transport (ADR 0008): `cfg.kind.execute` runs here instead
            // of the HTTP adapter, still inside the resilience chain (retry/throttle/circuit/
            // timeout/trace/auth all wrap it). Absent, the ordinary HTTP adapter runs.
            const transport = cfg.kind.execute ?? rt.adapter;
            let res: AdapterResult;
            try {
                res = await withTimeout(
                    async (signal) => {
                        const r = await transport({ ...req, signal });
                        // A refused live response carries a payload, not a stream anyone wants: read
                        // it HERE, inside the timeout, so every rule below sees the parsed body the
                        // buffered path would have.
                        return live &&
                            (classifyStatus(r.status, cfg) ??
                                delegateRateLimit(cfg, r, rt.clock, attempt))
                            ? { ...r, body: await drainErrorBody(r.body) }
                            : r;
                    },
                    attemptMs,
                    req.signal, // link a caller's AbortSignal (e.g. a download's) to this attempt
                    rt.clock,
                    live,
                );
            } catch (err) {
                await cfg.hooks?.onError?.({
                    name: nameOf(cfg),
                    attempt,
                    error: err,
                });
                // A caller's abort is a deliberate cancel, not a failed attempt to try again: no
                // `retry` event, no onRetry, no backoff — the run ends here with the abort error.
                if (baseReq.signal?.aborted) throw err;
                if (attempt < max) {
                    yield compact({
                        type: 'progress',
                        phase: 'retry',
                        attempt,
                        detail: safeText(
                            run,
                            String((err as Error)?.message ?? err),
                        ),
                        errorType: errorType(err),
                        at: now(),
                    });
                    await cfg.hooks?.onRetry?.({
                        name: nameOf(cfg),
                        attempt,
                        error: err,
                    });
                    await sleepWithin(
                        backoffDelay(attempt + 1, cfg.retry),
                        budget,
                        baseReq.signal,
                        rt.clock,
                    );
                    continue;
                }
                throw err;
            }

            await cfg.hooks?.onResponse?.({ name: nameOf(cfg), attempt, res });

            if (auth?.shouldRefresh?.(res) && !refreshed && auth.refresh) {
                refreshed = true;
                discardBody(res);
                yield {
                    type: 'progress',
                    phase: 'auth',
                    attempt,
                    detail: 'refresh',
                    status: res.status,
                    at: now(),
                };
                yield* await authStep((ctx) => auth.refresh?.(ctx));
                attempt--; // redo this attempt with fresh auth, don't count it
                continue;
            }

            // Delegate-backoff: a rate-limit status is NOT retried — surface it so the host's outer
            // gate owns the backoff. Checked BEFORE the internal retry-on-status path so it wins even
            // when the same status is also in `retry.on` (the common `429` overlap). `Retry-After` is
            // parsed with the same helper the internal retry uses, so the host gets an identical hint.
            const limited = delegateRateLimit(cfg, res, rt.clock, attempt);
            if (limited) throw limited;

            if (retryMatch(res.status) && attempt < max) {
                // `!== false`, not a truthy check: `retry.respect` defaults ON. The server's stated
                // wait beats a curve we guessed, and the default `on` set is exactly the statuses
                // the header exists for. Only an explicit `false` forces the computed backoff.
                // Unbounded by design — `sleepWithin` already caps every wait at `timeout.total`.
                const ra =
                    cfg.retry?.respect !== false
                        ? parseRetryAfter(res.headers['retry-after'], rt.clock)
                        : undefined;
                discardBody(res);
                yield {
                    type: 'progress',
                    phase: 'retry',
                    attempt,
                    detail: `status ${res.status}`,
                    status: res.status,
                    at: now(),
                };
                await cfg.hooks?.onRetry?.({ name: nameOf(cfg), attempt, res });
                await sleepWithin(
                    ra ?? backoffDelay(attempt + 1, cfg.retry),
                    budget,
                    baseReq.signal,
                    rt.clock,
                );
                continue;
            }

            // ── THE TERMINAL VERDICT (ADR 0022 Decision 1) ────────────────────────────────────
            // The surface interprets EVERY response here, including the non-2xx the engine used to
            // throw on before any hook could see it. It sits after the retry-on-status path, so
            // `retry.on` still wins while attempts remain (retried, then accepted on the final
            // attempt — case D of accept-status.spec.ts), and it runs once per attempt rather than
            // once per run only because steps 2–4 above `continue` before reaching it.
            //
            // A LIVE response has no body to rule on yet, only a status — so the surface's hook, its
            // retry arm and `verdict.flag` do not apply to it (a documented limit of ADR 0022).
            const outcome: SurfaceOutcome = live
                ? (classifyStatus(res.status, cfg) ?? { ok: true, data: res })
                : interpretOf(cfg.kind)(res, cfg);

            // The BODY-AWARE RETRY (ADR 0022 Decision 5, issue #529). A surface that read the body
            // can ask for another attempt — a `200` carrying `{ status: 'PENDING' }`, an in-payload
            // rate limit. It shares `retry.attempts` (one budget is easier to reason about than
            // two), so `attempt < max` is the same condition the status-driven path above uses, and
            // exhausting it falls through to the ordinary failure handling below.
            //
            // The `retry` detail is distinguishable from the status path's `status NNN` so a trace
            // consumer can tell a body-driven re-attempt from a status-driven one.
            if (!outcome.ok && 'retry' in outcome && attempt < max) {
                yield {
                    type: 'progress',
                    phase: 'retry',
                    attempt,
                    detail: verdictText(run, `interpret: ${outcome.message}`),
                    status: res.status,
                    at: now(),
                };
                await cfg.hooks?.onRetry?.({ name: nameOf(cfg), attempt, res });
                await sleepWithin(
                    // `duration.parse`, not the raw value: `after` is authored by a surface, so it
                    // takes the house duration form (`500`, `'5s'`) like every other authored
                    // duration. An unparseable value falls through to the computed backoff.
                    parseDuration(outcome.after) ??
                        backoffDelay(attempt + 1, cfg.retry),
                    budget,
                    baseReq.signal,
                    rt.clock,
                );
                continue;
            }

            // A failed verdict routes on WHAT failed, which is what keeps `circuit` behaviour
            // unchanged (this ADR promises it does not move). The circuit tracks TRANSPORT health:
            //
            //   • the status itself failed → throw, exactly as before. The throw carries `.response`
            //     so `StitchError` keeps its `body`/`url`, and it propagates through
            //     `attemptWithCircuit`, which records a circuit failure.
            //   • a well-formed response the SURFACE rejected (graphql's 200-with-`errors`) → return
            //     the outcome. An application-level rejection is not a host-health signal, and one
            //     bad query must not open the circuit for every other call to that host. This is the
            //     behaviour today's ordering produced by accident; routing here makes it deliberate.
            //
            // `classifyStatus` — the STATUS, not the full verdict — because the question here is
            // "did the transport report a failure?", and only the status answers that. Asking the
            // body-aware `verdictOf` would route a falsy `verdict.flag` on a healthy `200` as a
            // transport failure and open the circuit on it, which is the same mistake as tripping
            // the breaker on graphql's `errors`. It honours `verdict.accept`, so a declared 404 the
            // surface later rejects on body grounds stays off the circuit too.
            if (!outcome.ok && classifyStatus(res.status, cfg)) {
                // The response is readable and not enumerable, as on a RateLimitError: a printed
                // error must not bring its headers and body along.
                throw Object.defineProperty(
                    Object.assign(new Error(outcome.message), {
                        status: res.status,
                    }),
                    'response',
                    { value: res },
                );
            }
            return { res, outcome };
        } finally {
            // No release in delegate mode — we never acquired a slot (the host owns the gate) — nor
            // for a live response, which only charged the rate gate.
            if (!delegate && !live) rt.throttle.release(key);
        }
    }
    throw new Error('retry attempts exhausted');
}

// Wraps attemptLoop with a circuit breaker (when configured). When the breaker is OPEN it
// fast-fails BEFORE any network call (emitting a `circuit` progress event), so a failing
// dependency stops being hammered; a success closes it, a failure (re)opens it. With no
// `circuit` config this is a transparent pass-through. A run its own caller aborted says nothing
// about the host, so it records neither a failure nor a success.
async function* attemptWithCircuit(
    run: Run,
    baseReq: AdapterRequest,
    parent?: RunContext,
    prior?: number,
): AsyncGenerator<StitchEvent, AttemptResult> {
    const { rt, budget } = run;
    const { cfg } = rt;
    if (!cfg.circuit) {
        return yield* attemptLoop(run, baseReq, parent, prior);
    }
    const circuit = createCircuit(
        cfg.circuit,
        rt.store,
        hostKey(baseReq, cfg),
        rt.clock,
    );
    if (
        (await within(() => circuit.phase(), budget, baseReq.signal)) === 'open'
    ) {
        yield {
            type: 'progress',
            phase: 'circuit',
            attempt: run.attempts,
            detail: 'open',
            at: now(),
        };
        throw new CircuitOpenError(); // fast-fail: do NOT touch the network
    }
    try {
        // A surface's application-level rejection reaches here as a returned `!ok` outcome, not a
        // throw, so it records a circuit SUCCESS — the transport is healthy, the payload is not.
        const settled = yield* attemptLoop(run, baseReq, parent, prior);
        await circuit.onSuccess();
        return settled;
    } catch (e) {
        if (!(e instanceof CircuitOpenError) && !baseReq.signal?.aborted) {
            const opened = await circuit.onFailure();
            if (opened)
                yield {
                    type: 'progress',
                    phase: 'circuit',
                    attempt: run.attempts,
                    detail: 'open',
                    at: now(),
                };
        }
        throw e;
    }
}

// Fold one partial call input over another, `b` winning. The one merge rule: `.with()` (handle.ts)
// and the paginator's next-page partial both use it, so every StitchInput field has to be here.
// `variables` is GraphQL's primary input and the slot a cursor rides in; `signal`/`onProgress` carry
// so an aborted paginated call still cancels, and a call's own signal beats a bound one. Those three
// keys are omitted when neither side sets them (exactOptionalPropertyTypes forbids `undefined`).
export function mergeInput(a: StitchInput, b: StitchInput): StitchInput {
    const merged: StitchInput = {
        params: { ...(a.params ?? {}), ...(b.params ?? {}) },
        query: { ...(a.query ?? {}), ...(b.query ?? {}) },
        headers: { ...(a.headers ?? {}), ...(b.headers ?? {}) },
        body: b.body !== undefined ? b.body : a.body,
    };
    if (a.variables ?? b.variables)
        merged.variables = { ...(a.variables ?? {}), ...(b.variables ?? {}) };
    const signal = b.signal ?? a.signal;
    if (signal) merged.signal = signal;
    const onProgress = b.onProgress ?? a.onProgress;
    if (onProgress) merged.onProgress = onProgress;
    return merged;
}

// Surface each finding, and say whether one of them fails the run.
function* report(findings: DriftFinding[]): Generator<StitchEvent, boolean> {
    let fatal = false;
    for (const finding of findings) {
        yield { type: 'drift', finding, at: now() };
        if (finding.level === 'error') fatal = true;
    }
    return fatal;
}

/** One buffered response, reshaped by `transform` and `pick` but not yet held to the contract. */
interface Fetched {
    ok: true;
    res: AdapterResult;
    value: unknown;
    /** What the surface noticed while interpreting it (`SurfaceOutcome.findings`). */
    noticed: DriftFinding[];
    /** The inert `verdict.flag`, if it was. */
    flag: DriftFinding | undefined;
}

// Send one buffered request and reshape what came back: a whole call, or one page of it.
async function* fetchBody(
    run: Run,
    baseReq: AdapterRequest,
    parent?: RunContext,
): AsyncGenerator<StitchEvent, Fetched | Failed> {
    const { cfg } = run.rt;
    // The surface's verdict is rendered inside the attempt loop (ADR 0022 Decision 1), so it arrives
    // already settled. A `!ok` here is an application-level rejection of a well-formed response
    // (graphql's "200-with-`errors`"); a transport failure threw instead.
    const { res, outcome } = yield* attemptWithCircuit(run, baseReq, parent);
    if (!outcome.ok) return { ok: false, error: surfaceErrEvt(run, outcome) };
    let value: unknown = outcome.data;
    try {
        if (cfg.transform) value = await cfg.transform(value);
    } catch (e) {
        return callbackFailed(run, e);
    }
    if (cfg.pick) value = getPath(value, cfg.pick);
    return {
        ok: true,
        res,
        value,
        noticed: outcome.findings ?? [],
        // A `verdict.flag` that resolved to nothing is diagnosed, never enforced (ADR 0022 Decision
        // 3). It reads the RAW response body, not `value` — the flag indexes what the server sent,
        // before transform/pick reshaped it.
        flag: flagFinding(res, cfg),
    };
}

// Hold a reshaped body to the `output` contract and settle the run on it. `raw` is the
// pre-validation body — the left side of 0015's `diff(raw, validated)`, the coordinate space a
// finding's `path` is anchored to — and what `.inspect()` (ADR 0016) surfaces.
async function* settle(
    run: Run,
    { res, value: raw, noticed, flag }: Fetched,
): AsyncGenerator<StitchEvent, RunOutcome> {
    let checked: Awaited<ReturnType<typeof validateOutput>>;
    try {
        checked = await validateOutput(run.rt.cfg, raw);
    } catch (e) {
        return callbackFailed(run, e);
    }
    const { value, findings } = checked;
    const { status } = res;
    // Three diagnostic sources, merged in PIPELINE order so a reader of `.inspect().findings` walks
    // the call the way it ran: what the surface noticed while interpreting the response
    // (`SurfaceOutcome.findings` — llm's truncated completion, issue #699), then the verdict
    // config's inert flag, then the `output` contract's drift. None of the first two is levelled by
    // `drift.level`: that resolves inside the diff, over the kinds the diff produces, and these
    // two are authored at a fixed level rather than derived from a comparison.
    return (yield* report([...noticed, ...(flag ? [flag] : []), ...findings]))
        ? { ok: false, error: contractViolationEvt(run, status, raw) }
        : { ok: true, value, status, raw, vary: res.headers['vary'] };
}

// A single buffered call.
async function* runFrom(
    run: Run,
    baseReq: AdapterRequest,
): AsyncGenerator<StitchEvent, RunOutcome> {
    const got = yield* fetchBody(run, baseReq);
    return got.ok ? yield* settle(run, got) : got;
}

// Pagination: one logical call that follows pages until `paginate.next` returns undefined
// (or `max` is hit), aggregating items. Each page is a full request — auth/retry/throttle apply.
async function* paginated(
    run: Run,
    baseReq: AdapterRequest,
    input: StitchInput,
    pg: PaginateOptions,
): AsyncGenerator<StitchEvent, RunOutcome> {
    const max = pg.pages ?? 50;
    const acc: unknown[] = [];
    const noticed: DriftFinding[] = [];
    let flag: DriftFinding | undefined;
    let pages = 0;

    for (;;) {
        // Each page is its own span, a child of the run, and its attempts nest under it (ADR 0017
        // D6): the page's context — same trace, a fresh span id, parented to the run — is what the
        // attempt loop parents its requests to. Its id rides the page's closing `paginate` event.
        const page = newRunContext(run.id);
        const got = yield* fetchBody(run, baseReq, page);
        if (!got.ok) return got;
        const { res, value } = got;
        noticed.push(...got.noticed);
        // The same dead path on every page is one thing to say, not fifty.
        flag ??= got.flag;

        let items: unknown[];
        try {
            items = pg.items
                ? pg.items(value)
                : Array.isArray(value)
                  ? value
                  : [value];
        } catch (e) {
            return callbackFailed(run, e);
        }
        acc.push(...items);
        pages += 1;
        yield {
            type: 'progress',
            phase: 'paginate',
            attempt: run.attempts,
            detail: `page ${pages} (+${items.length}, total ${acc.length})`,
            status: res.status,
            spanId: page.spanId,
            parentSpanId: run.id.spanId,
            at: now(),
        };

        let next: StitchInput | undefined;
        try {
            next =
                items.length && pages < max
                    ? pg.next(res.body, pages)
                    : undefined;
        } catch (e) {
            return callbackFailed(run, e);
        }
        // The aggregated pages ARE the body the contract validates and drift diffs against (ADR 0015).
        if (!next)
            return yield* settle(run, {
                ok: true,
                res,
                value: acc,
                noticed,
                flag,
            });
        baseReq = buildRequest(run.rt.cfg, mergeInput(input, next));
    }
}

// ---- cache integration (ADR 0003) -----------------------------------------
// The cache engine lives in its own subpath module; the engine reaches it only through a lazy
// `import('./cache')`, memoised on the runtime, and only when a stitch carries a `cache` block
// and is not `sensitive`. A cache-free stitch never loads a byte of it.
async function ensureCache(rt: Runtime): Promise<CacheController | null> {
    const { cfg } = rt;
    const config = cfg.cache;
    if (!config || cfg.sensitive) return null;
    rt.cacheInit ??= import('./cache')
        .then((m) =>
            m.createCache(
                compact({
                    config,
                    store: rt.store,
                    stitchId: m.cacheStitchId(cfg),
                    // The RAW output schema (not the Validator wrapper) so the fingerprinter can read
                    // its `~standard.vendor`; transform/pick are already raw on the config (ADR 0004
                    // fold).
                    output: outputSchemaSource(cfg),
                    transform: cfg.transform,
                    pick: cfg.pick,
                    principal: rt.authCtx.principal,
                }),
            ),
        )
        .catch((error: unknown) => {
            // Forget a failed load, so the next call tries again instead of failing for good.
            rt.cacheInit = undefined;
            throw error;
        });
    return rt.cacheInit;
}

// `normalizeOutput`/`drift()` wrap `output` through `toValidator`, which hides the original
// `~standard`. The wrapper keeps a non-enumerable `source` back-reference to the raw schema; unwrap
// it (and the `DriftSpec.schema` layer) so the fingerprinter sees the real Zod/Valibot/… instance.
// Falls back to the wrapper itself when no source was recorded — that is simply un-fingerprintable
// (a custom Validator/predicate), which the resolver handles by refusing or re-validating.
function outputSchemaSource(cfg: ResolvedStitchConfig): unknown {
    const out = cfg.output;
    if (!out) return undefined;
    // Cast to a probe shape (not `DriftSpec`) so `__kind` stays `unknown` — a real comparison, not
    // an always-true one against the `'drift'` literal.
    const isDrift = (out as { __kind?: unknown }).__kind === 'drift';
    const validator = isDrift ? (out as DriftSpec).schema : out;
    return (validator as { schema?: unknown }).schema ?? validator;
}

// The resolved request the cache key is derived from. The principal it scopes by is sourced from
// the trusted AuthContext at controller creation, never from StitchInput (ADR 0002 §2), so the
// descriptor itself stays principal-free; folding + scope are the controller's job.
function describe(baseReq: AdapterRequest): RequestDescriptor {
    const d: RequestDescriptor = {
        method: baseReq.method,
        url: baseReq.url,
        headers: baseReq.headers,
    };
    // The surface has already shaped the body (graphql's { query, variables } IS baseReq.body),
    // so the cache keys on the resolved request uniformly — no surface-specific branch.
    if (baseReq.body !== undefined) d.body = baseReq.body;
    return d;
}

const startEvt = (
    { rt: { cfg }, name, id }: Run,
    baseReq: AdapterRequest,
    input: StitchInput,
): StitchEvent =>
    compact({
        type: 'start',
        name,
        method: baseReq.method,
        url: shown.get(baseReq)?.url ?? baseReq.url,
        input,
        // Which surface shaped the call, and what carried it: the HTTP adapter, or the surface
        // itself when its `execute` replaces the transport (ADR 0008 — shell, postmessage). The
        // OTLP sink reads the latter to export an attempt as a CLIENT HTTP span or an INTERNAL one.
        surface: cfg.kind.id,
        transport: cfg.kind.execute ? cfg.kind.id : 'http',
        // The path template an HTTP attempt span is named by; only an HTTP request has one.
        template: cfg.kind.execute ? undefined : urlTemplate(cfg),
        at: now(),
        spanId: id.spanId,
        traceId: id.traceId,
        parentSpanId: id.parentSpanId,
    });

const cacheEvt = (detail: string): StitchEvent => ({
    type: 'progress',
    phase: 'cache',
    attempt: 0,
    detail,
    at: now(),
});

// A buffered upload bar that never moves is the quiet trap behind the adapter seam: a call passes
// `onProgress` with a body expecting bytes-sent, but the default `fetch` reports only
// `direction: 'download'` — the upload phase stays dark, no error, no events. When the active adapter
// declares its capabilities and `'uploadProgress'` is NOT among them (ADR 0005 Decision 9), say so
// once — an `info` event pointing at xhrAdapter — instead of no-op'ing. Deliberately a teaching
// note, not a throw: a body with `onProgress` can also legitimately want DOWNLOAD progress on a
// POST, which `fetch` does serve, so erroring would break a working call. Adapters that declare
// nothing (custom transports) and ADR 0008 surfaces that replace the transport are left alone — the
// open contract stands.
function uploadProgressWarning(
    rt: Runtime,
    input: StitchInput,
): StitchEvent | undefined {
    if (!input.onProgress || input.body === undefined) return undefined;
    if (rt.cfg.kind.execute) return undefined; // surface replaces the transport (shell/llm/pipe)
    const cap = rt.adapter.capabilities;
    if (!cap || cap.supports.includes('uploadProgress')) return undefined;
    return {
        type: 'info',
        topic: 'adapter.upload-progress-unsupported',
        detail:
            `onProgress is set with a request body, but ${cap.name ?? 'the active adapter'} cannot ` +
            `report upload progress — only 'direction: download' events fire. Use xhrAdapter() to draw ` +
            `an upload progress bar.`,
        at: now(),
    };
}

// Build the `error` event for a surface that interpreted the response as a failure. Reached by the
// retry arm too, once its attempts are spent — it carries no `status` (it is a body verdict, not a
// transport one), so the event simply omits the field.
function surfaceErrEvt(
    run: Run,
    outcome: Extract<SurfaceOutcome, { ok: false }>,
): StitchEvent {
    const evt: Extract<StitchEvent, { type: 'error' }> = {
        type: 'error',
        name: run.name,
        message: verdictText(run, outcome.message),
        attempts: run.attempts,
        at: now(),
    };
    const status = 'status' in outcome ? outcome.status : undefined;
    if (status !== undefined) evt.status = status;
    return evt;
}

// Streaming surfaces (sse/stream): open the LIVE body and decode it into `delta` chunks via the
// surface's `stream` hook (ADR 0005 Decisions 4-5). Each open is an ordinary physical request and goes
// through `attemptWithCircuit` like any other (ADR 0026); this run owns only what comes after it.
// Streaming bypasses the cache, but is resumable when the surface opts in: a surface that exposes the
// resume hooks (`resumeToken`/`applyResume`) AND a stitch that set `sse.reconnect` (off by default —
// issue #71) reconnect a DROPPED body, replaying the last resume token (sse → `Last-Event-ID`) and honouring a
// server-sent backoff (sse → the `retry:` field), capped at `reconnect.attempts`. Only a drop — a
// body that ran out has finished, and a stream with no resume token to replay is not reopened at
// all, since the reopened request could only ask for the whole body again (issue #640). The engine stays
// surface-agnostic: it never branches on `kind.id === 'sse'`; it reads the resume token / server
// backoff through the surface's generic hooks and the reconnect policy through one config accessor.
// It charges the rate gate at every open (each reconnect is a fresh request) but takes NO concurrency
// slot (a rate-only acquire, never released), so a long-lived connection can never pin a seam's
// concurrency budget (Decision 12). The await/`consume` path resolves to the COLLECTED array of
// every emitted chunk ACROSS reconnects — the terminal `result` mirrors the whole delta spine (Stage
// 5 sub-decision); `.stream()` yields the chunks incrementally and buffers nothing. transform/pick
// reshape a whole buffered body and are NOT applied here; the `output` contract, by contrast,
// validates each chunk before its `delta` is emitted (per-`delta`, via the surface's `contractValue`
// hook — ADR 0005 Addendum) and keeps firing across reconnects, snapshot-drift omitted.
async function* runStreaming(
    run: Run,
    baseReq: AdapterRequest,
    // A hook of `cfg.kind`, handed in because its presence is what chose this path.
    streamHook: NonNullable<Surface['stream']>,
): AsyncGenerator<StitchEvent, RunOutcome> {
    const { rt } = run;
    const { cfg } = rt;
    // The resume hooks (issue #71) are optional; the surface is resumable only when both are set.
    const { resumeToken, resumeRetry, applyResume } = cfg.kind;
    // Ask the transport for the live body — un-buffered, un-parsed (ADR 0005 Q1).
    baseReq = { ...baseReq, stream: true };

    // Resumability is a GENERIC decision the engine makes from surface capability + config — never
    // by sniffing `kind.id === 'sse'`. A surface CAN resume when it can both read a resume token
    // off a delta and inject it into the next request; the stitch enables it with `sse.reconnect`
    // (off by default — issue #71). `resolveReconnect` is the lone touch point for the `sse` config
    // slot, so no SSE-ism leaks into the loop below.
    //
    // Capability is necessary but NOT sufficient (issue #640). A surface exposes these hooks
    // unconditionally — `sseSurface` does — so this flag says "an id-carrying body could be
    // resumed here", not "this body carries ids". Whether THIS stream has a resume point is only
    // known once a token has actually been read off a delta, which is why the reconnect decision
    // below tests `lastToken` and not this flag alone.
    const policy = resolveReconnect(cfg);
    const canResume = policy.enabled && !!resumeToken && !!applyResume;

    // State carried ACROSS reconnects: the await/`.stream()` result is the whole delta spine, and a
    // reconnect inherits the prior connection's last resume token (sse → the `Last-Event-ID` to
    // replay). `lastRetryMs` holds the latest server-suggested backoff (sse → the `retry:` field);
    // it persists too, so a server `retry:` seen on an earlier connection still paces a later
    // reconnect until the server sends a new one.
    const chunks: unknown[] = [];
    let lastToken: string | undefined;
    let lastRetryMs: number | undefined;
    let lastStatus = 200; // status of the most recent successful open (for the terminal `result`)
    let reconnects = 0;

    // Open the live body and decode it into `delta` chunks. Returns how the connection ENDED so the
    // reconnect loop can decide what to do: nothing (the body ran out — the stream finished, and is
    // never reopened), or the failure, marked `drop` when it is reconnectable (the body threw
    // mid-stream, or never opened) and not when reopening could not help.
    async function* openAndDecode(): AsyncGenerator<
        StitchEvent,
        (Failed & { drop: boolean }) | undefined
    > {
        // A reopen carries the resume token (sse → `Last-Event-ID`), set BEFORE the request goes
        // through auth so a signing strategy covers it.
        const req = cloneReq(baseReq);
        if (lastToken !== undefined) applyResume?.(req, lastToken);
        let res: AdapterResult;
        try {
            ({ res } = yield* attemptWithCircuit(
                run,
                req,
                run.id,
                run.attempts,
            ));
        } catch (e) {
            return {
                ok: false,
                error: errEvt(run, e),
                // A connection that never opened is a drop like any other. A server that ANSWERED
                // with a refusal is not — replaying it would loop — and neither is an open breaker,
                // which would only burn the reconnects while it cools down.
                drop: !(
                    e instanceof CircuitOpenError ||
                    (e as { response?: unknown } | undefined)?.response
                ),
            };
        }
        lastStatus = res.status;

        // Decode the live body into `delta` chunks; collect them so the await path resolves to the
        // whole sequence ACROSS reconnects (Stage 5 sub-decision). With an `output` contract set,
        // validate each chunk BEFORE its `delta` is emitted (ADR 0005 Addendum) — and on every
        // reconnect too: a `critical`/schema failure fails the stream (the bad value is never
        // delivered or collected) while a `watch` finding warns and the delta still flows.
        // `contractValue` picks the part to validate (sse → the event `data`), default the whole
        // chunk; matches the buffered path's drift→error handling in `settle`.
        try {
            for await (const chunk of streamHook(res, cfg)) {
                // A caller that aborted after the PREVIOUS delta must not have this one delivered,
                // even though it already arrived off the transport — under load, the next chunk is
                // often decoded before the abort reaches the transport's own read, so relying on
                // that read to throw is a race, not a contract. Checked first, above every other
                // effect below (token bookkeeping, drift, `chunks.push`, the `delta` yield), so an
                // aborted chunk leaves no trace in either the awaited result or `.stream()`, and
                // `lastToken` never advances past data nobody received.
                //
                // THROW, not break: a plain loop exit falls through to the clean finish, which ends
                // in `done.ok === true`. An abort must end in error+done, so it throws the same error
                // the transport would have (just earlier and deterministically); the `catch` below
                // turns it into a drop exactly as it does a genuine transport-level AbortError.
                if (baseReq.signal?.aborted) throw abortReason(baseReq.signal);
                // Track the resume token / server backoff off each delta (sse → `id` / `retry`) so a
                // later drop resumes from here. Unchanged when the surface isn't resumable (no hook).
                const tok = resumeToken?.(chunk);
                if (tok !== undefined) lastToken = tok;
                // Parsed, not read raw: the hook takes the canonical duration form (P17), so a
                // surface may return `'1.5s'`. An unparseable token parses to `undefined` and
                // leaves the previous value standing — the same fall-through `after` gets (#609).
                const ret = parseDuration(resumeRetry?.(chunk));
                if (ret !== undefined) lastRetryMs = ret;

                if (cfg.output) {
                    const target = cfg.kind.contractValue
                        ? cfg.kind.contractValue(chunk)
                        : chunk;
                    let checked: Awaited<ReturnType<typeof validateValue>>;
                    try {
                        checked = await validateValue(cfg, target);
                    } catch (e) {
                        // Still a drop, like anything else that throws mid-stream.
                        return { ...callbackFailed(run, e), drop: true };
                    }
                    if (yield* report(checked.errors))
                        return {
                            ok: false,
                            error: contractViolationEvt(run, res.status),
                            drop: false,
                        };
                }
                // MEMORY NOTE: every chunk is accumulated so the awaited/`.stream()` result can
                // mirror the whole delta spine across reconnects (Stage 5 sub-decision). This means
                // `chunks` grows for the life of the connection — an UNBOUNDED/infinite stream grows
                // memory without limit. A consumer of an unbounded stream should read the `delta`
                // events incrementally (via `.stream()`) and MUST NOT rely on the accumulated final
                // result; awaiting such a stitch to completion is intentionally not memory-bounded.
                // Re-checked here, not only at loop entry: with an `output` contract set, the
                // validation above is an AWAIT, so an abort can land AFTER the entry guard and
                // before this point — and the chunk would still be collected and delivered, the
                // same defect displaced by one await. Found by review with a validator that
                // aborted as a side effect; the regression test pins exactly that shape.
                //
                // `lastToken` may already have advanced for a chunk dropped here. That is
                // unobservable: it is read only by the reconnect path (`applyResume` on a reopen,
                // and `recoverable` below), and an aborted stream never reopens — the reconnect
                // predicate disqualifies it outright.
                if (baseReq.signal?.aborted) throw abortReason(baseReq.signal);
                chunks.push(chunk);
                yield { type: 'delta', chunk, at: now() };
            }
        } catch (e) {
            return { ok: false, error: errEvt(run, e), drop: true }; // the body threw mid-stream
        }
        // The body ran out. A clean close is the stream saying it is DONE, not a failure to paper
        // over: the loop finalizes with what we collected rather than asking for it again (#640).
        return undefined;
    }

    // The caller's signal, relayed through one that lives as long as this run: a live body must stay
    // abortable after its open, and nothing may stay behind on the caller's own signal afterwards.
    const caller = baseReq.signal;
    const relay = new AbortController();
    const onAbort = (): void => {
        relay.abort(caller?.reason);
    };
    if (caller?.aborted) onAbort();
    caller?.addEventListener('abort', onAbort, { once: true });
    baseReq.signal = relay.signal;

    // The reconnect loop. The first open is mandatory; each subsequent open is gated on a genuine
    // DROP that this stream can pick up from, AND remaining reconnects. On such a drop we emit a
    // `reconnect` progress event (reusing the `progress` spine — Decision: no new StitchEvent type),
    // wait the backoff, then loop.
    try {
        for (;;) {
            const failed = yield* openAndDecode();
            // The body ran out, which is the stream FINISHING, not a drop to paper over: reopening
            // it would re-request a body that already arrived in full (issue #640).
            if (!failed) return { ok: true, value: chunks, status: lastStatus };
            // Reopening is only ever safe when the reopened body cannot re-deliver what the consumer
            // already holds: either this stream carried a resume point (replayed as sse's
            // `Last-Event-ID`, so the server continues from there), or nothing has been delivered yet
            // — a connect-phase or first-frame failure, where there is nothing to duplicate. Without
            // this an id-less body replayed itself in full on every reopen (issue #640). An aborted
            // run is disqualified outright: the abort guard above surfaces as a drop too, and must
            // not reopen a stream the caller just cancelled.
            if (
                !failed.drop ||
                relay.signal.aborted ||
                !canResume ||
                (lastToken === undefined && chunks.length) ||
                reconnects >= policy.maxAttempts
            )
                return failed;
            reconnects++;
            // A server-sent `retry:` (seen on any connection this run) wins; else the explicit
            // `reconnect.delay`; else the stitch's `retry` backoff math.
            const backoff =
                lastRetryMs ??
                policy.delay ??
                backoffDelay(reconnects + 1, cfg.retry);
            yield {
                type: 'progress',
                phase: 'reconnect',
                attempt: run.attempts,
                waited: backoff,
                at: now(),
            };
            // `timeout.total` bounds getting a stream open, so every reopen starts a new one,
            // counting this wait. An abort or an expiry during it ends the run.
            run.budget = totalBudget(cfg, now());
            await sleepWithin(backoff, run.budget, relay.signal, rt.clock);
        }
    } finally {
        caller?.removeEventListener('abort', onAbort);
    }
}

// Resolve the resumable-SSE reconnect policy from config (issue #71) — the ONE place the engine
// reads the `sse` config slot, keeping `runStreaming` free of SSE-isms. `sse.reconnect` is off by
// default; `true` enables it with sane defaults; the object form tunes the cap / fallback delay.
// `delay` stays `undefined` when unset so the caller can fall back to the `retry` policy.
function resolveReconnect(cfg: ResolvedStitchConfig): {
    enabled: boolean;
    maxAttempts: number;
    delay: number | undefined;
} {
    const r = cfg.sse?.reconnect;
    if (!r) return { enabled: false, maxAttempts: 0, delay: undefined };
    if (r === true) return { enabled: true, maxAttempts: 3, delay: undefined };
    return {
        enabled: true,
        maxAttempts: r.attempts ?? 3,
        delay: parseDuration(r.delay),
    };
}

// The cached path: lookup is OUTERMOST over the expensive chain; a hit short-circuits
// throttle/circuit/network/transform/output-validation; a miss runs the full chain (collapsed by
// in-process coalescing) and writes the validated result to the cache LAST (ADR 0003 §7).
async function* runCached(
    run: Run,
    ctl: CacheController,
    baseReq: AdapterRequest,
    input: StitchInput,
): AsyncGenerator<StitchEvent, RunOutcome> {
    const { cfg } = run.rt;

    // 'refuse' (ADR 0004): the output contract can't be soundly fingerprinted (no strategy for the
    // vendor / a non-Standard-Schema validator / an opaque un-versioned transform) and the caller
    // did not opt into re-validate-on-hit — fail closed, never store, and surface WHY for traces.
    if (ctl.policy === 'refuse') {
        yield cacheEvt(`bypass: ${ctl.reason}`);
        return yield* runFrom(run, baseReq);
    }

    // A non-cacheable method (a mutation sharing a fragment) runs normally, uncached.
    if (!ctl.cacheableMethod(baseReq.method)) {
        return yield* runFrom(run, baseReq);
    }
    // A non-storable response (binary read straight into the store) warns and passes through —
    // configuring `cache` here is a no-op-with-warning, never a crash (ADR 0003 §3). Read the
    // RESOLVED request's `response` so a surface that forces blob (`download`) is caught too.
    if (baseReq.response === 'blob' || baseReq.response === 'arrayBuffer') {
        yield cacheEvt('bypass: non-storable response type');
        return yield* runFrom(run, baseReq);
    }

    const d = describe(baseReq);
    const key = ctl.keyOf(d, input);
    if (key === undefined) {
        yield cacheEvt('bypass: unhashable request');
        return yield* runFrom(run, baseReq);
    }

    // The store is the consumer's, and may hang like any other dependency.
    const { signal } = baseReq;
    const op = await within(() => ctl.open(key, d), run.budget, signal);
    const found = await within(() => op.get(), run.budget, signal);
    if (found) {
        // policy 'revalidate' (ADR 0004): the schema couldn't be fingerprinted but the caller opted
        // in, so re-validate the stored value against the current output before serving — a fatal
        // mismatch means it is stale-shaped → evict and fall through to a miss. policy 'fast' skips
        // this (the value is bound to a known fingerprint, or there is no output schema). Either way
        // a hit still short-circuits network/throttle/transform.
        let stale = false;
        if (ctl.revalidateOnHit && cfg.output) {
            // Only the hard validation result matters on a cache hit: a stored value that no longer
            // satisfies the schema is stale-shaped. Soft drift (raw-vs-validated) is meaningless here.
            let checked: Awaited<ReturnType<typeof validateValue>>;
            try {
                checked = await validateValue(cfg, found.data);
            } catch (e) {
                return callbackFailed(run, e);
            }
            stale = yield* report(checked.errors);
        }
        if (!stale) {
            yield cacheEvt(ctl.revalidateOnHit ? 'hit (revalidated)' : 'hit');
            return { ok: true, value: found.data, status: found.status };
        }
        await within(() => op.delete(), run.budget, signal);
    }

    yield cacheEvt('miss');

    // In-process coalescing: the leader runs the chain; followers await its one shared result. Each
    // of them can abort on its own; the run itself is aborted when the last one does (ADR 0003 §6).
    const claim = ctl.coalesce === false ? undefined : ctl.join(key, signal);
    if (claim && !claim.leader) {
        let shared: CacheHit | undefined;
        try {
            shared = await claim.promise;
        } catch {
            if (signal?.aborted) throw abortReason(signal);
            // The leader failed. That is not shared: proceed independently, uncoalesced.
        }
        if (shared) {
            yield cacheEvt('coalesced');
            return { ok: true, value: shared.data, status: shared.status };
        }
    }
    const lead = claim?.leader ? claim : undefined;

    const publish = async ({
        value,
        status,
        vary,
    }: Succeeded): Promise<void> => {
        // What may be WRITTEN is a narrower question than what succeeded (issue #704 §1).
        // `verdict.accept` makes a declared non-2xx a successful outcome, so gating on `ok` alone
        // commits the ABSENCE behind a `404` to the store: a record created a second later stays
        // masked for the whole TTL. And the hit path above replays an entry WITHOUT re-running
        // `interpret`/`verdict`, so that stored `404` would also reach a reader whose own verdict
        // rejects it — the entry's accept list belonging to its WRITER rather than its reader.
        //
        // `< 400` is `classifyStatus`'s own threshold minus the accept term: exactly the statuses
        // every reader counts as a success on its own merits, so a stored entry is sound no matter
        // who reads it back. Deliberately inline and accept-BLIND by construction rather than a
        // `ctl.` predicate or a `bypass:` trace event: `runCached` is in the core entry, which
        // sits under a full bundle budget (scripts/bundle-size.mjs), and neither spelling fits in
        // the headroom. The skip is silent, but nothing unsound is kept.
        try {
            if (status < 400) await op.set(value, status, vary);
        } catch {
            // The caller already has its result; a store that refused it only costs the next hit.
        }
        // `settle` stays ungated: coalescing is in-process and the coalescer belongs to THIS
        // stitch, so every follower shares the leader's verdict and its accept list. Sharing one
        // concurrent accepted `404` among identical callers is the live behaviour they'd each
        // have got anyway — only the durable write, which outlives the burst and can be read
        // back by a different reader, is the one the status gate holds back. It comes after the
        // write so that a call arriving in between finds one or the other.
        lead?.settle({ data: value, status });
    };
    // A leading run is not the leader's alone: if this caller aborts, it goes on for the followers
    // and publishes without us.
    const end = yield* lead
        ? lead.run(baseReq, (req) => runFrom(run, req), publish)
        : runFrom(run, baseReq);
    if (end.ok) end.after = () => publish(end);
    return end;
}

// The run envelope. Every path below supplies only its middle — progress, deltas, findings — and
// RETURNS how it came out; the promise a run makes to its consumer is kept here, once: `start`, then
// exactly one `error` or `result`, then `done`, whatever was thrown on the way.
export async function* execute(
    rt: Runtime,
    callInput: StitchInput = {},
    // Run identity (ADR 0007). Defaults to a fresh root run; the caller supplies one to make
    // this a CHILD run — `newRunContext(parent)` inherits the parent's `traceId` and sets
    // `parentSpanId` (a `cookieSession` login, a `linked` step). Stamped on the `start` event and
    // carried onto the trace-sink ctx by `tee` (stitch.ts).
    id: RunContext = newRunContext(),
    // Per-call run flags (ADR 0016), set by `.inspect()`: `retainRaw` surfaces the pre-validation
    // body on the terminal event; `bypassCache` skips the cache entirely (neither read nor write).
    // Both default off, so every other consumer (await/safe/stream) is byte-identical.
    flags?: RunFlags,
): AsyncGenerator<StitchEvent, void> {
    const { cfg } = rt;
    const run = newRun(rt, id, callInput, flags?.retainRaw);
    let end: RunOutcome;
    try {
        // Everything below runs on the VALIDATED input — the parsed value of every declared slot
        // (issue #648) — so the request, the cache key it derives, and the events that echo it all
        // describe the same call.
        const input = await validateInput(cfg, callInput);
        run.input = input;

        // Teach, don't no-op: an upload progress bar the transport can't draw gets one `info` event,
        // not silence (and not a throw — see `uploadProgressWarning`). Emitted once per call, before
        // any surface dispatch, so the same note surfaces for buffered/paginated/cached paths alike.
        const progressWarning = uploadProgressWarning(rt, input);
        if (progressWarning) yield progressWarning;

        const baseReq = buildRequest(cfg, input);
        yield startEvt(run, baseReq, input);

        if (cfg.kind.stream) {
            // Streaming surfaces (sse/stream) take a dedicated path: open the live body and emit
            // `delta` chunks (Decisions 4-5). Streaming bypasses pagination and the cache, and is
            // exempt from the concurrency bucket (Decision 12). Checked before both so neither can
            // wrap a live stream. A `cache` it cannot use is announced, once a run (ADR 0003 §3).
            if (cfg.cache && !cfg.sensitive)
                yield cacheEvt('bypass: streaming response');
            end = yield* runStreaming(run, baseReq, cfg.kind.stream);
        } else if (cfg.paginate)
            end = yield* paginated(run, baseReq, input, cfg.paginate);
        else {
            // Cache lookup is OUTERMOST over the expensive chain but AFTER input validation, so a hit
            // can never tunnel an invalid call past the boundary and the key mirrors the resolved
            // request. `.inspect()` bypasses it by default (ADR 0016): a hit stores only `{ value,
            // status }` — no `raw` — so serving one defeats the probe; bypass runs the uncached path,
            // which neither reads nor writes the cache and stays out of single-flight coalescing (it
            // runs its own request).
            const ctl = flags?.bypassCache ? null : await ensureCache(rt);
            end = yield* ctl
                ? runCached(run, ctl, baseReq, input)
                : runFrom(run, baseReq);
        }
    } catch (e) {
        end = { ok: false, error: errEvt(run, e) };
    }
    try {
        yield* terminal(run, end);
    } finally {
        // Owed even to a consumer that stopped reading at `result`: a cached run's followers wait on it.
        if (end.ok) await end.after?.();
    }
}

// ---- cache surfaces (lazy; no static cache import on the hot path) ---------
/** Exact, single-entry eviction for the call `input` would make. A no-op for an uncached or
 *  non-cacheable-method stitch. Backs `stitch.invalidate(input)` (ADR 0003 §8). */
export async function cacheInvalidateExact(
    rt: Runtime,
    callInput: StitchInput = {},
): Promise<void> {
    const ctl = await ensureCache(rt);
    if (!ctl) return;
    let baseReq: AdapterRequest;
    let input: StitchInput;
    try {
        // The stored key mirrors the RESOLVED request, so eviction must derive it from the same
        // VALIDATED input the run stored under (issue #648) — otherwise this computes the key of a
        // request that was never made and evicts nothing. Input the schema rejects was never cached
        // either, so it exits as the same no-op a failed `buildRequest` already is.
        input = await validateInput(rt.cfg, callInput);
        baseReq = buildRequest(rt.cfg, input);
    } catch {
        return;
    }
    if (!ctl.cacheableMethod(baseReq.method)) return;
    const d = describe(baseReq);
    const key = ctl.keyOf(d, input);
    if (key === undefined) return;
    await (await ctl.open(key, d)).delete();
}

/** Bulk eviction of every entry this stitch produced (per-stitch generation bump). Backs
 *  `stitch.cache.invalidate()` and `seam.invalidate(stitch)` (ADR 0003 §8). */
export async function cacheInvalidateBulk(rt: Runtime): Promise<void> {
    const ctl = await ensureCache(rt);
    if (!ctl) return;
    await ctl.invalidate();
}

/** The derived opaque key for `input`, for introspection. Backs `stitch.cache.keyOf(input)`.
 *  `undefined` without a `cache` block, or for input that cannot be keyed or fails `input`. */
export async function cacheKeyOf(
    rt: Runtime,
    callInput: StitchInput = {},
): Promise<string | undefined> {
    const ctl = await ensureCache(rt);
    if (!ctl) return;
    let baseReq: AdapterRequest;
    let input: StitchInput;
    try {
        // Keyed on the VALIDATED input, as `cacheInvalidateExact` is (issue #648). Spelled the same
        // way on purpose: a shared helper gzips larger, and the whole entry has no bytes to spare.
        input = await validateInput(rt.cfg, callInput);
        baseReq = buildRequest(rt.cfg, input);
    } catch {
        return;
    }
    return ctl.keyOf(describe(baseReq), input);
}

export async function executeRaw(
    rt: Runtime,
    input: StitchInput = {},
): Promise<AdapterResult> {
    return executeRawTraced(
        rt,
        input,
        {
            handle() {
                /* an untraced run: nobody is listening */
            },
        },
        newRunContext(),
    );
}

/**
 * Like {@link executeRaw}, but TEES the run's events to `sink` as a CHILD run (ADR 0007) and
 * returns the raw response. `cookieSession` uses it to run its login as a traced child of the call
 * that triggered it (`id.parentSpanId` = the caller's spanId), so the login is no longer an invisible
 * side-call. The login's `result` carries only its **status** — never the (sensitive) login body —
 * and any `throttled`/`retry`/`info` events from the login's own attempts are teed through.
 */
export async function executeRawTraced(
    rt: Runtime,
    input: StitchInput,
    sink: TraceSink,
    id: RunContext,
): Promise<AdapterResult> {
    const run = newRun(rt, id, input);
    const ctx = compact({
        name: run.name,
        spanId: id.spanId,
        traceId: id.traceId,
        parentSpanId: id.parentSpanId,
    });
    const finish = (end: RunOutcome): void => {
        for (const ev of terminal(run, end)) observe(sink, ev, ctx);
    };
    const baseReq = buildRequest(rt.cfg, input);
    observe(sink, startEvt(run, baseReq, input), ctx);
    try {
        const gen = attemptLoop(run, baseReq);
        let step = await gen.next();
        while (!step.done) {
            observe(sink, step.value, ctx);
            step = await gen.next();
        }
        // The RAW response is the point here (a login's Set-Cookie headers), so the surface's verdict
        // is discarded — a failing status still threw inside the loop.
        const { res } = step.value;
        // Status only — a login response body is sensitive; the span needs only its outcome.
        finish({ ok: true, value: undefined, status: res.status });
        return res;
    } catch (e) {
        finish({ ok: false, error: errEvt(run, e) });
        throw e;
    }
}
