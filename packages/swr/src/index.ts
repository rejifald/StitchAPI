// @stitchapi/swr — use a stitch as an SWR fetcher.
//
// Unlike `@stitchapi/react` (which OWNS the call lifecycle via query-core), this is
// a thin adapter for apps already standardised on [SWR](https://swr.vercel.app):
// SWR keeps owning caching, deduping, and revalidation, while the stitch stays the
// typed, validated, traced fetcher. No `@stitchapi/query-core` — SWR is the store
// (CONTRACT.md P9 de-lists this adapter's minimal tier). Its only runtime imports are
// its peers: `stitchapi` for the shared secret-key predicate, same as query-core, and React.
//
// - `useStitchSWR` — the hook: `useSWR` with the stitch as the fetcher.
// - `swrKey`       — the cache key a stitch+input maps to, for manual `useSWR`,
//                    conditional fetching (`enabled ? swrKey(...) : null`), or
//                    global `mutate`.
//
// SWR models request/response only — for streaming (`sse` / `stream` surfaces)
// reach for `useStitchStream` from `@stitchapi/react` instead.
import { useEffect, useRef, useState } from 'react';
import { secrets } from 'stitchapi';
import type { Stitch } from 'stitchapi';
import useSWR, { type SWRConfiguration, type SWRResponse } from 'swr';

// ---------------------------------------------------------------------------
// The structural call contract
// ---------------------------------------------------------------------------

/** A callable that, given its input, returns an awaitable validated output. The
 * real `Stitch` satisfies this; so does a plain fake in a test. SWR only needs the
 * awaitable side, so — unlike the reactive bindings — there is no `.stream()`. */
// The MINIMAL await-only stitch duck-type (CONTRACT.md P9): this adapter never calls `.stream()`,
// so it accepts any `(input?) => PromiseLike<T>`. The RICH canonical `StitchLike` (awaitable +
// streamable) lives in `@stitchapi/query-core`; a real stitch satisfies both.
export type StitchLike<T, Input = unknown> = (input?: Input) => PromiseLike<T>;

// `QueryOutput` / `QueryInput` deliberately re-state `@stitchapi/query-core`'s
// inference helpers over THIS package's minimal `StitchLike` tier (CONTRACT.md P9
// de-list): same identifier, same conditional shape, but inferring from the
// await-only duck-type above — a cross-package import would add a runtime
// dependency this adapter intentionally does not have. query-core's rich tier is
// assignable to the minimal one, so both spellings agree on any real stitch.

/** The validated output type of a stitch (or `StitchLike`). */
export type QueryOutput<S> =
    S extends Stitch<infer O, infer _I>
        ? O
        : S extends StitchLike<infer O2, infer _I2>
          ? O2
          : unknown;

/** The input type of a stitch (or `StitchLike`). */
export type QueryInput<S> =
    S extends Stitch<infer _O, infer I>
        ? I
        : S extends StitchLike<infer _O2, infer I2>
          ? I2
          : unknown;

// ---------------------------------------------------------------------------
// swrKey
// ---------------------------------------------------------------------------

/** The SWR cache key a stitch+input maps to: a stable name for the stitch plus a
 * sanitised copy of the input (secret values replaced by a digest at any depth,
 * runtime-only fields dropped), so SWR caches and dedupes per call without leaking
 * or churning. */
export type StitchSWRKey = readonly [name: string, input: unknown];

// --- key derivation (a fork of @stitchapi/query-core) ---------------------
// The canonical implementation is query-core's `stitchKey` namespace —
// `stitchKey.name` / `stitchKey.input`, composed by `stitchKey.of` — and the five
// TanStack-family bindings all import it, so their keys cannot drift. This adapter
// re-states it instead of importing it: swr is one of the three stream-less
// adapters that deliberately carry NO `@stitchapi/query-core` dependency
// (CONTRACT.md P9). That makes the helpers below a KNOWN FORK, kept byte-for-byte
// in step with query-core's. It is pinned, not trusted: `test/swr.spec.tsx` runs
// query-core's own key fixture table (`packages/query-core/test/support/key-fixtures.ts`)
// against `swrKey`, so a fork that drifts — a dropped `secrets.has` clause, a changed
// digest — fails a test instead of landing a credential, or a different key, in SWR's cache.

/** The config slice a key's name derives from. Read off the stitch's public `__config` (endpoints
 * already scrubbed of literal secrets by core) and, for the endpoint alone, off its `__rawConfig`
 * (as written) — see {@link nameOf}. Every field is `unknown` because a fake or a foreign stitch
 * may carry anything there, and a thunk endpoint is stripped from `__config` but not the raw one. */
interface KeyConfig {
    name?: unknown;
    kind?: unknown;
    method?: unknown;
    url?: unknown;
    baseUrl?: unknown;
    path?: unknown;
    document?: unknown;
    operationName?: unknown;
    headers?: unknown;
    auth?: unknown;
}

/** What core hangs on a stitch, non-enumerable, for a key to be built from. A fake or a foreign
 * stitch has none of it, and one from an older core lacks the last two. */
interface KeySource {
    __config?: KeyConfig;
    __rawConfig?: KeyConfig;
    /** The principal of `seam.as(id)`, in clear: digest it. */
    __principal?: unknown;
    /** A call's input merged over what `.with()` bound. Only on a bound handle. */
    __inputOf?: unknown;
}

// The key's digest: a 64-bit non-cryptographic hash — cyrb53's two 32-bit multiply/xor-shift
// lanes, both kept, so 64 bits rather than 53 — written as 16 hex chars. Plain `Number` math over
// UTF-16 code units, synchronous, no dependency: it runs unchanged in browsers, React Native and
// Node. Core's `xxh128` (`stitchapi/fingerprint`'s `hash`) was the first candidate and is not used
// here: it needs `TextEncoder` (absent from Hermes before React Native 0.74, and the bindings
// accept 0.70) and BigInt math, which is slow on Hermes, and this runs on every render.
//
// What it protects: a redacted value is shown only as its digest, so a key never carries the secret
// and two different secrets give two different keys. What it does NOT protect: the digest is
// deterministic and unsalted (it has to be, or a persisted key would never match after a reload),
// so anyone who can read a cache can test guesses against it — a low-entropy secret (a PIN, a
// short password, a dictionary word) can be brute-forced from its digest. A high-entropy token
// cannot be recovered from 64 bits. FROZEN: changing it re-keys every persisted cache.
//
// A FORK of query-core's `digest` (this package has no query-core dependency, CONTRACT.md P9);
// query-core's `test/support/key-fixtures.ts`, run by both packages' specs, pins the two.
function digest(text: string): string {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 2654435761);
        h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return hex8(h2) + hex8(h1);
}

const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');

/** A `url` or `baseUrl` as the call would resolve it now: a function is called, so the key follows
 * the address and not the function's identity (an inline stitch has a new one on every render). One
 * that throws reads as ''; its call fails the same way, so there is no response to key. */
function addressOf(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value !== 'function') return '';
    try {
        const resolved: unknown = (value as () => unknown)();
        return typeof resolved === 'string' ? resolved : '';
    } catch {
        return '';
    }
}

/** The endpoint a config addresses: `url`, else `baseUrl` joined to `path`. */
function endpointOf(cfg: KeyConfig): string {
    const url = addressOf(cfg.url);
    if (url) return url;
    const base = addressOf(cfg.baseUrl);
    const path = addressOf(cfg.path);
    if (!base || !path || base.endsWith('/') || path.startsWith('/'))
        return base + path;
    return `${base}/${path}`;
}

/**
 * The name half of {@link swrKey} — a fork of query-core's `stitchKey.name`.
 *
 * The first segment of a derived query key: the stitch's `name` when it has one, otherwise a
 * description of the request it makes. Two nameless stitches share a name when every part below is
 * the same: name two that differ in anything else (an `llm` model, `pick`, `transform`).
 * Space-joined, each part only when it applies:
 *
 * - the surface `kind`, unless it is `http` (`graphql`, `sse`, …);
 * - the `method`, upper-cased, unless it is `GET`;
 * - the endpoint — `url`, else `baseUrl` + `path` — as the public `__config` shows it, so a literal
 *   secret in it reads `REDACTED` (#892);
 * - `doc:<digest>` for a GraphQL `document` and its `operationName`, so two queries on one URL
 *   differ without the query text riding in every key;
 * - `[redacted:<digest>]` of the RAW endpoint when core scrubbed a secret out of the public one;
 * - `address:<digest>` of the endpoint when `url` / `baseUrl` is a function, which is called here.
 *   It must return the same address until the address really changes. One that differs between two
 *   reads in a row is left out, and one that differs over time (a timestamp, a signature) moves the
 *   key with it: give such a stitch a `name`, which takes the address out of the key;
 * - `headers:<digest>` of the static `headers`;
 * - `auth:<name>` of the `auth` strategy;
 * - `'stitch'` when none of that exists (a bare callable with no `__config`).
 *
 * After a `name` or a description alike comes `principal:<digest>` when `seam.as(id)` bound one.
 *
 * NOT in it: which credential `auth` holds. A strategy keeps it private and may rotate it, so two
 * stitches that differ only there share an entry, unless each comes from its own `seam.as(id)`.
 *
 * This is NOT core's `nameOf` (`packages/core/src/engine.ts`): that one names a stitch in traces
 * and errors (`name ?? path ?? 'stitch'`, scrubbed) and has no reason to tell two endpoints
 * apart; this one is a cache identity and must (see #863 for one shared stitch identity).
 */
function nameOf(stitch: unknown): string {
    const s = stitch as KeySource | null | undefined;
    const cfg = s?.__config;
    const name =
        typeof cfg?.name === 'string'
            ? cfg.name
            : describe(cfg ?? {}, s?.__rawConfig ?? cfg ?? {});
    return s?.__principal === undefined
        ? name
        : `${name} principal:${digest(idText(s.__principal))}`;
}

// A principal as text. `seam.as` is typed for strings, and at runtime takes any id. As in core's
// response cache, `1` and `'1'` are two principals, so anything but a string carries its type.
function idText(id: unknown): string {
    if (typeof id === 'string') return id;
    return typeof id === 'object' && id !== null
        ? `\0${stableJson(sanitise(id, 'principal', []))}`
        : `\0${typeof id}:${String(id)}`;
}

function describe(cfg: KeyConfig, raw: KeyConfig): string {
    const parts: string[] = [];
    if (typeof cfg.kind === 'string' && cfg.kind !== 'http')
        parts.push(cfg.kind);
    const method =
        typeof cfg.method === 'string' ? cfg.method.toUpperCase() : 'GET';
    if (method !== 'GET') parts.push(method);
    const endpoint = endpointOf(cfg);
    if (endpoint) parts.push(endpoint);
    if (typeof cfg.document === 'string') {
        const { document, operationName: op } = cfg;
        parts.push(
            `doc:${digest(typeof op === 'string' ? `${document}\0${op}` : document)}`,
        );
    }
    const called = endpointOf(raw);
    if (typeof raw.url === 'function' || typeof raw.baseUrl === 'function') {
        // Read twice: an address that is new on every read would be a new key on every render.
        if (called !== endpoint && endpointOf(raw) === called)
            parts.push(`address:${digest(called)}`);
    } else if (called !== endpoint) parts.push(`[redacted:${digest(called)}]`);
    // Header names are case-insensitive, so two spellings of one name are one header.
    const headers = Object.entries(raw.headers ?? {}).map(
        ([k, v]) => [k.toLowerCase(), v] as const,
    );
    if (headers.length > 0)
        parts.push(
            `headers:${digest(stableJson(Object.fromEntries(headers)))}`,
        );
    if (raw.auth) {
        const { name } = raw.auth as { name?: unknown };
        parts.push(`auth:${typeof name === 'string' ? name : 'custom'}`);
    }
    return parts.length > 0 ? parts.join(' ') : 'stitch';
}

// Names whose VALUES are secrets, at any depth of the input — the header denylist on top of core's
// `secrets.has` predicate (which contributes the secret stems — `token`, `secret`, `apikey`, … —
// and any caller-registered names via `secrets.register`). We redact the value (rather than
// dropping the field) so the key stays stable per secret AND a call that legitimately varies by a
// non-secret field (e.g. `accept-language`) keeps a separate cache entry. Compared
// case-insensitively; the `*-key` suffix rule catches vendor spellings the stems miss (dashes
// defeat the `api_key`/`apikey` stems — `api-key`, `Ocp-Apim-Subscription-Key`, `x-goog-api-key`),
// and `session` catches `x-session-id`. `*-token` / `*-secret` are stems, so `secrets.has` already
// covers them. A few `*-key` headers are not credentials (`Idempotency-Key`, `Sec-WebSocket-Key`,
// `Surrogate-Key`, `X-Cache-Key`) and stay readable. The header rules apply to body, query and
// params keys too: over-redacting there costs readability, never correctness, since a redacted
// value is a digest that still varies the key.
//
// The header rules MIRROR core's `isSecretHeader` (`packages/core/src/util.ts`), which is internal —
// keep the two in step: `test/swr.spec.tsx` pins the same name table as core's
// `scrub-url-text.spec.ts`.
const SECRET_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'x-auth-token',
]);

function isSecretName(name: string): boolean {
    const k = name.toLowerCase();
    return (
        SECRET_HEADERS.has(k) ||
        (k.endsWith('-key') &&
            !/(idempotency|websocket|surrogate|cache)-key$/.test(k)) ||
        k.includes('session') ||
        secrets.has(k)
    );
}

const tagOf = (value: object): string =>
    Object.prototype.toString.call(value).slice(8, -1);

const isFn = (value: unknown): boolean => typeof value === 'function';

// The platform objects whose content is not in their own fields: JSON writes two different files
// alike, so their fields never stand for them.
const OPAQUE = new Set([
    'ArrayBuffer',
    'SharedArrayBuffer',
    'Blob',
    'File',
    'FileList',
    'FormData',
    'Headers',
    'Map',
    'ReadableStream',
    'Set',
    'URLSearchParams',
]);

/** Is `value` one of those, a large typed array, or a stream? A key holds a token of the instance
 * for it. A typed array of up to 1 KB passes through instead: it is cheap to compare by content. */
function isOpaque(value: unknown): value is object {
    if (typeof value !== 'object' || value === null) return false;
    if (ArrayBuffer.isView(value))
        return value.byteLength > 1_024 || tagOf(value) === 'DataView';
    return (
        OPAQUE.has(tagOf(value)) ||
        isFn(
            (value as { [Symbol.asyncIterator]?: unknown })[
                Symbol.asyncIterator
            ],
        )
    );
}

// One token per instance, whatever its size. The random part keeps a persisted key of an earlier
// page load from matching an instance of this one.
const tokens = new WeakMap<object, string>();
let issued = 0;
let session = '';

function tokenOf(value: object): { $instance: string } {
    let token = tokens.get(value);
    if (!token) {
        session ||= Math.random().toString(36).slice(2, 12);
        issued += 1;
        token = `${tagOf(value)} ${session}-${String(issued)}`;
        tokens.set(value, token);
    }
    return { $instance: token };
}

// A record or an array — what the key walk descends into. A class instance (a DTO) is walked by its
// own fields, as `JSON.stringify` would. A `Date` and an object with no fields of its own pass
// through as written.
function isWalkable(value: unknown): value is object {
    if (typeof value !== 'object' || value === null) return false;
    if (Array.isArray(value)) return true;
    if (ArrayBuffer.isView(value) || isOpaque(value)) return false;
    const tag = tagOf(value);
    return (
        tag === 'Object' || (tag !== 'Date' && Object.keys(value).length > 0)
    );
}

// What `JSON.stringify` would write for `value`: the result of its `toJSON`, when it has one. A cache
// would call it later, past the redaction, so the walk goes over what it returns. A `Date` stays a
// `Date`, which every cache can hash.
function jsonView(value: unknown): unknown {
    if (typeof value !== 'object' || value === null) return value;
    const { toJSON } = value as { toJSON?: unknown };
    return isFn(toJSON) && tagOf(value) !== 'Date'
        ? (value as { toJSON: () => unknown }).toJSON()
        : value;
}

// A copy of `value` a cache can serialise: every secret-named entry, at any depth, replaced by
// `[redacted:<digest>]`; a `bigint` (which `JSON.stringify` throws on) tagged as
// `{ $bigint: '<digits>' }`; a file, a stream and the like as `{ $instance: '<token>' }`, before
// anything reads their content. A cycle throws: no deterministic key exists for it, and the
// alternative — a fresh random key — refetched on every render.
function sanitise(given: unknown, path: string, ancestors: object[]): unknown {
    if (isOpaque(given)) return tokenOf(given);
    if (ArrayBuffer.isView(given)) return given;
    const value = jsonView(given);
    if (typeof value === 'bigint') return { $bigint: value.toString() };
    if (!isWalkable(value)) return value;
    // Both, as a `toJSON` returns a fresh object each time round a cycle.
    const pair = [given as object, value];
    if (pair.some((v) => ancestors.includes(v)))
        throw new TypeError(
            `stitchKey: the input has a circular reference at ${path || 'its root'}. ` +
                'A query key must be serialisable: pass an acyclic input.',
        );
    ancestors.push(...pair);
    const out = Array.isArray(value)
        ? value.map((v, i) => sanitise(v, `${path}[${i}]`, ancestors))
        : Object.fromEntries(
              Object.entries(value)
                  // Its job is done above; on the copy it would run a second time.
                  .filter(([k, v]) => k !== 'toJSON' || !isFn(v))
                  .map(([k, v]) => {
                      const at = path ? `${path}.${k}` : k;
                      return [
                          k,
                          isSecretName(k)
                              ? redact(v, at, ancestors)
                              : sanitise(v, at, ancestors),
                      ];
                  }),
          );
    ancestors.length -= pair.length;
    return out;
}

// A secret's stand-in: the digest of the value (a string as-is, anything else as sorted-key JSON).
// `null` / `undefined` carry no secret and stay as they are.
function redact(value: unknown, path: string, ancestors: object[]): unknown {
    if (value === null || value === undefined) return value;
    const text =
        typeof value === 'string'
            ? value
            : stableJson(sanitise(value, path, ancestors));
    return `[redacted:${digest(text)}]`;
}

// `JSON.stringify` with every record's keys sorted, so `{ a, b }` and `{ b, a }` digest alike.
// Wrapped in an array so a value JSON cannot write on its own (a function) still yields a string.
function stableJson(value: unknown): string {
    return JSON.stringify([value], (_k, v: unknown) =>
        isWalkable(v) && !Array.isArray(v)
            ? Object.fromEntries(
                  Object.entries(v).sort(([a], [b]) =>
                      a < b ? -1 : a > b ? 1 : 0,
                  ),
              )
            : v,
    );
}

/** The input a call of `stitch` runs with: `input`, over what `.with()` bound. A slot that neither
 * fills is left out, so a bound call keys like the same call written in full. */
function inputOf(stitch: unknown, input: unknown): unknown {
    const merge = (stitch as KeySource | null | undefined)?.__inputOf;
    if (typeof merge !== 'function') return input;
    const full = (merge as (input: unknown) => object)(input ?? undefined);
    const filled = Object.entries(full).filter(
        ([slot, value]) =>
            value !== undefined &&
            (slot === 'body' ||
                !isWalkable(value) ||
                Object.keys(value).length > 0),
    );
    return filled.length > 0 ? Object.fromEntries(filled) : input;
}

/**
 * The input half of {@link swrKey} — a fork of query-core's `stitchKey.input`.
 *
 * Build the value that goes into a cache/query key from a stitch's per-call
 * input — the second segment of a derived query key. Never puts a secret in the key:
 *
 * - drops `signal` / `onProgress` — runtime-only, never-serialised (CONTRACT.md);
 *   `onProgress` in particular churns identity every render, which would refetch
 *   forever if it entered the key;
 * - replaces the VALUE of every secret-named field, at any depth of `headers`, `query`,
 *   `params`, `body` and `variables`, with `[redacted:<digest>]` — a 64-bit digest of the
 *   value, so two different tokens key apart without either reaching a persisted /
 *   devtools-visible key;
 * - reads an object with a `toJSON` as what that returns, a `Date` excepted;
 * - tags a `bigint` as `{ $bigint: '<digits>' }` so the key survives `JSON.stringify`;
 * - replaces a file, a stream, a `Map`, a `FormData`, or binary data over 1 KB with
 *   `{ $instance: '<token>' }`, one token per instance: hold it in state, not inline in a render;
 * - keeps every other value as-is.
 *
 * `null` / `undefined` inputs stay `null`; a primitive input is returned unchanged.
 * A circular input throws a `TypeError` naming the path of the cycle.
 */
function keyInputFor(input: unknown): unknown {
    if (input === null || input === undefined) return null;
    if (typeof input !== 'object' || Array.isArray(input))
        return sanitise(input, '', []);
    const {
        signal: _signal,
        onProgress: _onProgress,
        ...rest
    } = input as { signal?: unknown; onProgress?: unknown } & Record<
        string,
        unknown
    >;
    return sanitise(rest, '', []);
}

/**
 * Build the SWR key for a stitch call — use it for conditional fetching or a
 * targeted `mutate`:
 *
 * ```ts
 * import useSWR from 'swr';
 * import { swrKey } from '@stitchapi/swr';
 *
 * // Skip the request until `id` exists (SWR's null-key convention).
 * const { data } = useSWR(id ? swrKey(getUser, { params: { id } }) : null, () =>
 *     getUser({ params: { id } }),
 * );
 * ```
 */
export function swrKey<S extends StitchLike<unknown, never>>(
    stitch: S,
    input: QueryInput<S>,
): StitchSWRKey;
export function swrKey<T, Input = unknown>(
    stitch: StitchLike<T, Input>,
    input: Input,
): StitchSWRKey;
export function swrKey<T>(stitch: StitchLike<T>, input: unknown): StitchSWRKey {
    return [nameOf(stitch), keyInputFor(inputOf(stitch, input))];
}

// ---------------------------------------------------------------------------
// useStitchSWR
// ---------------------------------------------------------------------------

/** How long an address has to read the same before it counts, in milliseconds. */
const STEADY = 5;

// A fork of the hook in `@stitchapi/react`.
/** A name without the digest of the address that a function `url` / `baseUrl` returned. */
const callOf = (name: string): string =>
    name.replace(/ ?\baddress:[0-9a-f]{16}/, '');

/**
 * The stitch's name, for a hook that asks again when it changes. The address behind a function `url` /
 * `baseUrl` counts once it reads the same twice, 5 ms apart: a function that returns another address
 * on every read (a timestamp, a signature) would otherwise ask again on every render, for ever.
 */
function useSteadyName(stitch: unknown): string {
    const read = nameOf(stitch);
    const [steady, setSteady] = useState(read);
    const used = useRef(read);
    const held = read !== steady && callOf(read) === callOf(used.current);
    const name = held ? used.current : read;
    useEffect(() => {
        used.current = name;
        if (name === read) return;
        const timer = setTimeout(() => {
            if (nameOf(stitch) === read) setSteady(read);
        }, STEADY);
        return () => {
            clearTimeout(timer);
        };
        // The stitch is left out: an inline one is new on every render, and its name says enough.
    }, [read, name]);
    return name;
}

/**
 * Run a stitch through SWR. Returns SWR's own response (`data`, `error`,
 * `isLoading`, `isValidating`, `mutate`) — SWR owns caching and revalidation; the
 * stitch is the validated fetcher. The cache key is {@link swrKey}, so two calls
 * with the same stitch + input dedupe.
 *
 * ```tsx
 * import { useStitchSWR } from '@stitchapi/swr';
 *
 * function Profile({ id }: { id: string }) {
 *     const { data, error, isLoading } = useStitchSWR(getUser, { params: { id } });
 *     if (isLoading) return <Spinner />;
 *     if (error) return <Retry />;
 *     return <h1>{data?.name}</h1>;
 * }
 * ```
 *
 * Pass SWR options as the third argument (`{ revalidateOnFocus, refreshInterval,
 * … }`). For conditional fetching use {@link swrKey} with a bare `useSWR`.
 */
// The third parameter is `options` (house vocabulary); its TYPE stays SWR's own
// `SWRConfiguration` — an adapter mirror keeps upstream spelling (CONTRACT.md P18) — minus
// `fetcher`, which the stitch IS: accepting one would be silently overridden.
export function useStitchSWR<S extends StitchLike<unknown, never>>(
    stitch: S,
    input: QueryInput<S>,
    options?: Omit<SWRConfiguration<QueryOutput<S>>, 'fetcher'>,
): SWRResponse<QueryOutput<S>>;
export function useStitchSWR<T, Input = unknown>(
    stitch: StitchLike<T, Input>,
    input: Input,
    options?: Omit<SWRConfiguration<T>, 'fetcher'>,
): SWRResponse<T>;
export function useStitchSWR<T>(
    stitch: StitchLike<T>,
    input: unknown,
    options?: Omit<SWRConfiguration<T>, 'fetcher'>,
): SWRResponse<T> {
    const name = useSteadyName(stitch);
    // The stitch is the fetcher; SWR caches by `swrKey`. `Promise.resolve` lifts
    // the stitch's thenable result into a real Promise for SWR.
    return useSWR<T>(
        [name, keyInputFor(inputOf(stitch, input))] satisfies StitchSWRKey,
        () => Promise.resolve(stitch(input)),
        options,
    );
}
