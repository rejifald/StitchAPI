// @stitchapi/query-core behaviour. Driven by FAKE stitches (plain callables that
// return a `StitchResult`-shaped value) — no engine, no network. We exercise the
// unary lifecycle, cancel/refetch, and the streaming `delta` accumulation.
import * as api from '../src';
import { createStitchQuery, stitchKey, stitchQueryOptions } from '../src';
import type { StitchLike, StitchQuery } from '../src';
import { KEY_FIXTURES, fixtureStitch } from './support/key-fixtures';
import { judgeNames } from './support/secret-names';

import { stitch as createStitch, graphql, secrets } from 'stitchapi';
import type { StitchEvent } from 'stitchapi';
import { describe, expect, test, vi } from 'vitest';

// --- fakes -----------------------------------------------------------------

/** A unary stitch: resolves (or rejects) after a tick, ignoring streaming. */
function unaryStitch<T>(settle: (input: unknown) => Promise<T>): StitchLike<T> {
    return (input?: unknown): ReturnType<StitchLike<T>> => {
        const promise = settle(input);
        return {
            then: (onf, onr) => promise.then(onf, onr),
            // A unary fake never streams; the store only calls this when `streaming`.
            stream() {
                async function* gen(): AsyncGenerator<StitchEvent<T>> {
                    const value = await promise;
                    yield {
                        type: 'result',
                        data: value,
                        status: 200,
                        attempts: 1,
                        at: 0,
                    };
                }
                return gen();
            },
        };
    };
}

/** A streaming stitch: emits the given events from `.stream()`; `await` resolves
 * to the terminal `result` value (mirrors core's `StitchResult`). */
function streamStitch<T>(events: StitchEvent<T>[]): StitchLike<T> {
    return (): ReturnType<StitchLike<T>> => {
        const terminal = events.find((e) => e.type === 'result');
        const value =
            terminal?.type === 'result' ? terminal.data : (undefined as T);
        const promise = Promise.resolve(value);
        return {
            then: (onf, onr) => promise.then(onf, onr),
            stream() {
                async function* gen(): AsyncGenerator<StitchEvent<T>> {
                    for (const e of events) {
                        // Yield on a microtask so listeners observe each delta.
                        await Promise.resolve();
                        yield e;
                    }
                }
                return gen();
            },
        };
    };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Subscribe, which is what starts an enabled query, and hand the query back. */
function live<T>(q: StitchQuery<T>): StitchQuery<T> {
    q.subscribe(() => undefined);
    return q;
}

// --- unary lifecycle -------------------------------------------------------

describe('unary query lifecycle', () => {
    test('idle never fires when enabled (default): starts pending → success', async () => {
        const stitch = unaryStitch(async () => ({ id: 1 }));
        const q = live(createStitchQuery(stitch, undefined));

        expect(q.getSnapshot().status).toBe('pending');
        expect(q.getSnapshot().isPending).toBe(true);

        await tick();

        const s = q.getSnapshot();
        expect(s.status).toBe('success');
        expect(s.isSuccess).toBe(true);
        expect(s.isPending).toBe(false);
        expect(s.data).toEqual({ id: 1 });
        expect(s.error).toBeUndefined();
    });

    test('enabled: false stays idle until refetch()', async () => {
        const stitch = unaryStitch(async () => 'hi');
        const q = createStitchQuery(stitch, undefined, { enabled: false });

        expect(q.getSnapshot().status).toBe('idle');
        q.refetch();
        expect(q.getSnapshot().status).toBe('pending');
        await tick();
        expect(q.getSnapshot().status).toBe('success');
        expect(q.getSnapshot().data).toBe('hi');
    });

    test('a rejecting stitch lands on error with the thrown reason', async () => {
        const boom = new Error('boom');
        const stitch = unaryStitch(async () => {
            throw boom;
        });
        const q = live(createStitchQuery(stitch, undefined));

        await tick();
        const s = q.getSnapshot();
        expect(s.status).toBe('error');
        expect(s.isError).toBe(true);
        expect(s.error).toBe(boom);
        expect(s.data).toBeUndefined();
    });

    test('subscribe is notified on every transition; unsubscribe stops it', async () => {
        const stitch = unaryStitch(async () => 42);
        const q = createStitchQuery(stitch, undefined, { enabled: false });

        const listener = vi.fn();
        const off = q.subscribe(listener);

        q.refetch(); // pending
        await tick(); // success
        expect(listener).toHaveBeenCalled();
        const callsWhileSubscribed = listener.mock.calls.length;

        off();
        q.refetch();
        await tick();
        expect(listener.mock.calls.length).toBe(callsWhileSubscribed);
    });

    test('the input argument is forwarded to the call', async () => {
        const seen: unknown[] = [];
        const stitch = unaryStitch(async (input) => {
            seen.push(input);
            return 'ok';
        });
        live(createStitchQuery(stitch, { body: { name: 'a' } }));
        await tick();
        expect(seen).toEqual([
            { body: { name: 'a' }, signal: expect.any(AbortSignal) },
        ]);
    });
});

// --- snapshot identity -----------------------------------------------------

describe('snapshot identity', () => {
    test('getSnapshot returns a stable reference between real changes', async () => {
        const stitch = unaryStitch(async () => 1);
        const q = live(createStitchQuery(stitch, undefined));
        const a = q.getSnapshot();
        const b = q.getSnapshot();
        expect(a).toBe(b); // identical until the next transition
        await tick();
        const c = q.getSnapshot();
        expect(c).not.toBe(a);
        expect(q.getSnapshot()).toBe(c); // stable again
    });
});

// --- cancel ----------------------------------------------------------------

describe('cancel()', () => {
    test('cancel aborts the run: a late resolution does not publish success', async () => {
        let resolveIt: (v: string) => void = () => {};
        const stitch: StitchLike<string> = () => {
            const promise = new Promise<string>((res) => {
                resolveIt = res;
            });
            return {
                then: (onf, onr) => promise.then(onf, onr),
                stream() {
                    return (async function* () {})() as never;
                },
            };
        };
        const q = live(createStitchQuery(stitch, undefined));
        expect(q.getSnapshot().status).toBe('pending');

        q.cancel();
        // Now resolve the underlying promise — it must be ignored.
        resolveIt('late');
        await tick();
        expect(q.getSnapshot().status).toBe('error'); // never advanced to success
        expect((q.getSnapshot().error as Error).name).toBe('AbortError');
        expect(q.getSnapshot().data).toBeUndefined();
    });

    test('the call receives a signal, and cancel aborts it', async () => {
        const seen: unknown[] = [];
        const stitch = unaryStitch(async (input) => {
            seen.push(input);
            return 'v';
        });
        const q = createStitchQuery(stitch, undefined, { enabled: false });
        q.refetch();
        const { signal } = seen[0] as { signal: AbortSignal };
        expect(signal.aborted).toBe(false);
        q.cancel();
        expect(signal.aborted).toBe(true);
        expect((signal.reason as Error).name).toBe('AbortError');
        await tick();
        // The cancelled run never reaches success.
        expect(q.getSnapshot().status).toBe('error');
    });
});

// --- refetch ---------------------------------------------------------------

describe('refetch()', () => {
    test('refetch re-runs the call', async () => {
        let n = 0;
        const stitch = unaryStitch(async () => ++n);
        const q = live(createStitchQuery(stitch, undefined));
        await tick();
        expect(q.getSnapshot().data).toBe(1);

        q.refetch();
        expect(q.getSnapshot().status).toBe('success');
        expect(q.getSnapshot().isFetching).toBe(true);
        await tick();
        expect(q.getSnapshot().data).toBe(2);
    });

    test('a fast refetch supersedes an in-flight slow run (no stale overwrite)', async () => {
        const resolvers: ((v: number) => void)[] = [];
        const stitch: StitchLike<number> = () => {
            const promise = new Promise<number>((res) => resolvers.push(res));
            return {
                then: (onf, onr) => promise.then(onf, onr),
                stream() {
                    return (async function* () {})() as never;
                },
            };
        };
        const q = live(createStitchQuery(stitch, undefined)); // run #1
        q.refetch(); // run #2

        // Resolve the FIRST (now-superseded) run last — it must not publish.
        resolvers[1]?.(2);
        await tick();
        expect(q.getSnapshot().data).toBe(2);
        resolvers[0]?.(1);
        await tick();
        expect(q.getSnapshot().data).toBe(2); // run #1's late value ignored
    });
});

// --- streaming -------------------------------------------------------------

describe('streaming query', () => {
    const deltas = (n: number[]): StitchEvent<number[]>[] =>
        n.map((chunk) => ({ type: 'delta', chunk, at: 0 }));

    test('append mode accumulates chunks and ends on the result value', async () => {
        const events: StitchEvent<number[]>[] = [
            ...deltas([1, 2, 3]),
            {
                type: 'result',
                data: [1, 2, 3],
                status: 200,
                attempts: 1,
                at: 0,
            },
            { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
        ];
        const q = createStitchQuery(streamStitch(events), undefined, {
            streaming: true,
        });

        const seen: number[][] = [];
        q.subscribe(() => {
            const d = q.getSnapshot().data;
            if (Array.isArray(d)) seen.push(d);
        });

        // Drain all microtasks/macrotasks.
        await new Promise((r) => setTimeout(r, 10));

        const s = q.getSnapshot();
        expect(s.status).toBe('success');
        expect(s.data).toEqual([1, 2, 3]);
        expect(s.chunks).toEqual([1, 2, 3]);
        // We re-rendered as chunks arrived (the streaming differentiator).
        expect(seen).toContainEqual([1]);
        expect(seen).toContainEqual([1, 2]);
        expect(seen).toContainEqual([1, 2, 3]);
    });

    test('replace mode keeps only the latest chunk as data', async () => {
        const events: StitchEvent<number>[] = [
            { type: 'delta', chunk: 10, at: 0 },
            { type: 'delta', chunk: 20, at: 0 },
            { type: 'result', data: 20, status: 200, attempts: 1, at: 0 },
        ];
        const q = createStitchQuery(streamStitch(events), undefined, {
            streaming: true,
            mode: 'replace',
        });
        live(q);
        await new Promise((r) => setTimeout(r, 10));
        const s = q.getSnapshot();
        expect(s.data).toBe(20);
        expect(s.chunks).toEqual([]);
        expect(s.status).toBe('success');
    });

    test('a streamed error event lands on error status', async () => {
        const events: StitchEvent<number>[] = [
            { type: 'delta', chunk: 1, at: 0 },
            {
                type: 'error',
                name: 'StitchError',
                message: 'mid-stream failure',
                attempts: 1,
                at: 0,
            },
        ];
        const q = createStitchQuery(streamStitch(events), undefined, {
            streaming: true,
        });
        live(q);
        await new Promise((r) => setTimeout(r, 10));
        const s = q.getSnapshot();
        expect(s.status).toBe('error');
        expect((s.error as Error).message).toBe('mid-stream failure');
    });

    test('streaming passes through status streaming before success', async () => {
        const events: StitchEvent<number>[] = [
            { type: 'delta', chunk: 1, at: 0 },
            { type: 'result', data: 99, status: 200, attempts: 1, at: 0 },
        ];
        const statuses: string[] = [];
        const q = createStitchQuery(streamStitch(events), undefined, {
            streaming: true,
            mode: 'replace',
        });
        q.subscribe(() => statuses.push(q.getSnapshot().status));
        await new Promise((r) => setTimeout(r, 10));
        expect(statuses).toContain('streaming');
        expect(q.getSnapshot().status).toBe('success');
    });
});

// --- destroy ---------------------------------------------------------------

describe('destroy()', () => {
    test('destroy drops listeners and ignores a late resolution', async () => {
        let resolveIt: (v: string) => void = () => {};
        const stitch: StitchLike<string> = () => {
            const promise = new Promise<string>((res) => {
                resolveIt = res;
            });
            return {
                then: (onf, onr) => promise.then(onf, onr),
                stream() {
                    return (async function* () {})() as never;
                },
            };
        };
        const q = createStitchQuery(stitch, undefined);
        const listener = vi.fn();
        q.subscribe(listener); // starts the run, so the listener has heard `pending`
        listener.mockClear();
        q.destroy();
        resolveIt('late');
        await tick();
        expect(listener).not.toHaveBeenCalled();
    });
});

// --- lifecycle callbacks ---------------------------------------------------

describe('onSuccess / onError callbacks', () => {
    test('unary onSuccess fires once with the resolved value', async () => {
        const onSuccess = vi.fn();
        const q = createStitchQuery(
            unaryStitch(async () => ({ id: 1 })),
            undefined,
            { onSuccess },
        );
        live(q);
        await tick();
        expect(onSuccess).toHaveBeenCalledTimes(1);
        expect(onSuccess).toHaveBeenCalledWith({ id: 1 });
        q.destroy();
    });

    test('unary onError fires with the thrown reason', async () => {
        const onError = vi.fn();
        const boom = new Error('nope');
        const q = createStitchQuery(
            unaryStitch(async () => {
                throw boom;
            }),
            undefined,
            { onError },
        );
        live(q);
        await tick();
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledWith(boom);
        q.destroy();
    });

    test('streaming onSuccess fires with the terminal result value', async () => {
        const onSuccess = vi.fn();
        const events: StitchEvent<string>[] = [
            { type: 'delta', chunk: 'a', at: 0 },
            { type: 'result', data: 'final', status: 200, attempts: 1, at: 0 },
        ];
        const q = createStitchQuery(streamStitch(events), undefined, {
            streaming: true,
            onSuccess,
        });
        live(q);
        await tick();
        expect(onSuccess).toHaveBeenCalledWith('final');
        q.destroy();
    });

    test('streaming onError fires with an Error carrying the event message', async () => {
        const onError = vi.fn();
        const events: StitchEvent<string>[] = [
            { type: 'delta', chunk: 'a', at: 0 },
            {
                type: 'error',
                name: 'StitchError',
                message: 'stream failed',
                attempts: 1,
                at: 0,
            },
        ];
        const q = createStitchQuery(streamStitch(events), undefined, {
            streaming: true,
            onError,
        });
        live(q);
        await tick();
        expect(onError).toHaveBeenCalledTimes(1);
        const reason = onError.mock.calls[0]?.[0];
        expect(reason).toBeInstanceOf(Error);
        expect((reason as Error).message).toBe('stream failed');
        q.destroy();
    });

    test('a cancelled run does not fire onSuccess (the run-token guard covers callbacks)', async () => {
        const onSuccess = vi.fn();
        const q = createStitchQuery(
            unaryStitch(async () => ({ id: 1 })),
            undefined,
            { onSuccess },
        );
        live(q);
        q.cancel(); // invalidate before the microtask resolves
        await tick();
        expect(onSuccess).not.toHaveBeenCalled();
        q.destroy();
    });
});

// --- key derivation (the one shared implementation behind every binding) ----

/** A redacted value: a 64-bit digest of the secret, never the secret and never a constant. */
const REDACTED = /^\[redacted:[0-9a-f]{16}\]$/;

describe('stitchKey.name()', () => {
    const withConfig = (cfg: Record<string, unknown>): StitchLike<string> =>
        Object.assign(
            unaryStitch<string>(async () => 'x'),
            { __config: cfg },
        );

    test('prefers name, then path, then url, then the literal fallback', () => {
        expect(
            stitchKey.name(withConfig({ name: 'getUser', path: '/u/{id}' })),
        ).toBe('getUser');
        expect(stitchKey.name(withConfig({ path: '/users/{id}' }))).toBe(
            '/users/{id}',
        );
        expect(stitchKey.name(withConfig({ url: 'https://x.dev/feed' }))).toBe(
            'https://x.dev/feed',
        );
        expect(stitchKey.name(withConfig({}))).toBe('stitch');
    });

    test('a bare callable without __config falls back to the literal', () => {
        expect(stitchKey.name(unaryStitch(async () => 1))).toBe('stitch');
    });
});

describe('stitchKey.input()', () => {
    test('null / undefined stay null; primitives pass through', () => {
        expect(stitchKey.input(null)).toBeNull();
        expect(stitchKey.input(undefined)).toBeNull();
        expect(stitchKey.input(7)).toBe(7);
        expect(stitchKey.input('q')).toBe('q');
    });

    test('drops runtime-only signal / onProgress, keeps everything else', () => {
        const out = stitchKey.input({
            params: { id: '1' },
            signal: new AbortController().signal,
            onProgress: () => {},
        });
        expect(out).toEqual({ params: { id: '1' } });
    });

    test('redacts secret header VALUES but keeps benign headers varying the key', () => {
        const out = stitchKey.input({
            headers: {
                Authorization: 'Bearer tok',
                'x-csrf-token': 'abc',
                'x-goog-api-key': 'k',
                'accept-language': 'uk',
            },
        }) as { headers: Record<string, unknown> };
        expect(out.headers['Authorization']).toMatch(REDACTED);
        expect(out.headers['x-csrf-token']).toMatch(REDACTED);
        expect(out.headers['x-goog-api-key']).toMatch(REDACTED);
        expect(out.headers['accept-language']).toBe('uk');
    });

    // The parity pin against core. `isSecretHeader` here MIRRORS core's header rule set
    // (`packages/core/src/util.ts` — internal, so not importable without a new public export), and
    // core's `test/scrub-url-text.spec.ts` pins this SAME table. The `-key` suffix and `session`
    // rows are the ones the old list (`-token` / `-api-key`) missed: Azure `api-key`,
    // `Ocp-Apim-Subscription-Key`, `X-RapidAPI-Key`, `x-session-id`.
    test.each([
        ['authorization', true],
        ['Proxy-Authorization', true],
        ['cookie', true],
        ['Set-Cookie', true],
        ['x-api-key', true],
        ['api-key', true],
        ['Ocp-Apim-Subscription-Key', true],
        ['X-RapidAPI-Key', true],
        ['x-goog-api-key', true],
        ['x-session-id', true],
        ['x-auth-token', true],
        ['x-csrf-token', true],
        ['x-client-secret', true],
        ['x-amz-signature', true],
        ['x-authorization', true],
        ['x-auth', true],
        ['Cf-Access-Jwt-Assertion', true],
        ['x-passphrase', true],
        ['Idempotency-Key', false],
        ['x-idempotency-key', false],
        ['Sec-WebSocket-Key', false],
        ['Surrogate-Key', false],
        ['X-Cache-Key', false],
        ['accept', false],
        ['accept-language', false],
        ['content-type', false],
        ['user-agent', false],
        ['x-request-id', false],
        ['if-none-match', false],
        ['x-author', false],
        ['filter[x-acme-key]', true], // a query may spell a nested field in brackets
        ['filter[cache-key]', false],
    ])('header name table (mirrors core): %s → secret: %s', (name, secret) => {
        const out = stitchKey.input({ headers: { [name]: 'value' } }) as {
            headers: Record<string, unknown>;
        };
        expect(REDACTED.test(String(out.headers[name]))).toBe(secret);
        expect(out.headers[name] === 'value').toBe(!secret);
    });

    test('names a secret exactly where core does', () => {
        const { ours, core } = judgeNames((name) => {
            const out = stitchKey.input({ query: { [name]: 'value' } });
            return !JSON.stringify(out).includes('"value"');
        });
        expect(ours).toEqual(core);
    });

    test("reuses core's secrets.has: secrets.register widens header redaction", () => {
        // NEUTRAL by construction: `x-acme-cred` matches neither the static
        // `SECRET_HEADERS` list, nor the `-token` / `-api-key` suffix rules, nor any
        // built-in stem — so the registration is the ONLY thing that can redact it.
        // (The previous fixture, `x-querycore-spec-credential`, contained the
        // `credential` stem, so it passed via `secrets.has`'s built-in set whether or
        // not it was ever registered — it pinned the stems, not `secrets.register`.)
        secrets.register('x-acme-cred');
        const out = stitchKey.input({
            headers: { 'x-acme-cred': 'v', 'x-acme-region': 'eu' },
        }) as { headers: Record<string, unknown> };
        expect(out.headers['x-acme-cred']).toMatch(REDACTED);
        // An unregistered neutral header is untouched, so it still varies the key.
        expect(out.headers['x-acme-region']).toBe('eu');
    });
});

describe('stitchKey.of() / stitchQueryOptions()', () => {
    // #873: the name segment reads the stitch's redacted `__config`, so a literal URL secret never
    // lands in a persisted / devtools-visible query key. #880: a digest of the RAW endpoint is
    // appended when scrubbing changed it, so two stitches differing only by that secret still differ.
    test('the name segment of a string-form stitch carries no URL secret', () => {
        const real = createStitch({
            path: 'https://svc:pw873@h.test/x?page=1&api_key=key873',
            adapter: async (req) => ({
                status: 200,
                headers: {},
                body: {},
                url: req.url,
            }),
        });
        const [name] = stitchKey.of(real, {});
        expect(name).toMatch(
            /^https:\/\/h\.test\/x\?page=1&api_key=REDACTED \[redacted:[0-9a-f]{16}\]$/,
        );
        expect(JSON.stringify(stitchKey.of(real, {}))).not.toMatch(
            /pw873|key873/,
        );
    });

    test('the key is [name, sanitised input]', () => {
        const stitch = Object.assign(
            unaryStitch<string>(async () => 'x'),
            { __config: { path: '/users/{id}' } },
        );
        expect(
            stitchKey.of(stitch, {
                params: { id: '1' },
                headers: { authorization: 'Bearer t' },
            }),
        ).toEqual([
            '/users/{id}',
            {
                params: { id: '1' },
                headers: { authorization: expect.stringMatching(REDACTED) },
            },
        ]);
    });

    test('stitchQueryOptions returns the derived key and an awaiting queryFn', async () => {
        const stitch = Object.assign(
            unaryStitch(async (input) => ({ echoed: input })),
            { __config: { name: 'echo' } },
        );
        const options = stitchQueryOptions(stitch, { body: { a: 1 } });
        expect(options.queryKey).toEqual(['echo', { body: { a: 1 } }]);
        await expect(options.queryFn()).resolves.toEqual({
            echoed: { body: { a: 1 } },
        });
    });
});

// --- #880: distinct, secret-safe keys -------------------------------------------

describe('stitchKey — distinct keys for distinct nameless stitches (#880)', () => {
    const real = (cfg: Record<string, unknown>) =>
        createStitch({
            ...cfg,
            adapter: async () => ({
                status: 200,
                headers: {},
                body: {},
                url: '',
            }),
        } as never);
    const nameOfCfg = (cfg: Record<string, unknown>): string =>
        stitchKey.name(real(cfg));

    test('two nameless graphql stitches differing only by document get different keys', () => {
        const a = graphql({
            url: 'https://h.test/graphql',
            document: 'query A { a }',
        });
        const b = graphql({
            url: 'https://h.test/graphql',
            document: 'query B { b }',
        });
        expect(stitchKey.of(a, {})).not.toEqual(stitchKey.of(b, {}));
        // The document is digested, not echoed: a key stays short and carries no query text.
        expect(stitchKey.name(a)).toMatch(
            /^graphql https:\/\/h\.test\/graphql doc:[0-9a-f]{16}$/,
        );
    });

    test('two nameless stitches differing only by baseUrl get different keys', () => {
        expect(
            nameOfCfg({ baseUrl: 'https://a.test', path: '/users' }),
        ).not.toBe(nameOfCfg({ baseUrl: 'https://b.test', path: '/users' }));
    });

    test('two nameless stitches differing only by method get different keys', () => {
        expect(nameOfCfg({ path: '/users', method: 'POST' })).not.toBe(
            nameOfCfg({ path: '/users', method: 'PUT' }),
        );
        // GET is the default, so spelling it out does not split one endpoint's cache.
        expect(nameOfCfg({ path: '/users', method: 'get' })).toBe(
            nameOfCfg({ path: '/users' }),
        );
    });

    test('two nameless stitches differing only by a scrubbed URL secret get different keys', () => {
        const a = real({ url: 'https://h.test/x?api_key=first-secret' });
        const b = real({ url: 'https://h.test/x?api_key=second-secret' });
        expect(stitchKey.name(a)).not.toBe(stitchKey.name(b));
        expect(stitchKey.name(a) + stitchKey.name(b)).not.toMatch(
            /first-secret|second-secret/,
        );
    });

    test('a named stitch keys by its name alone', () => {
        expect(
            nameOfCfg({
                name: 'getUser',
                baseUrl: 'https://a.test',
                path: '/u',
                method: 'POST',
            }),
        ).toBe('getUser');
    });
});

describe('stitchKey — secrets redacted at every depth, by digest (#880)', () => {
    const SECRETS = ['tok-AAA', 'tok-BBB'] as const;
    const placements = [
        ['query', (s: string) => ({ query: { access_token: s, page: 1 } })],
        ['params', (s: string) => ({ params: { id: '1', apiKey: s } })],
        [
            'body (nested)',
            (s: string) => ({ body: { user: { profile: { password: s } } } }),
        ],
        [
            'body (in an array)',
            (s: string) => ({ body: { items: [{ client_secret: s }] } }),
        ],
        [
            'variables',
            (s: string) => ({ variables: { auth: { refresh_token: s } } }),
        ],
        [
            'headers',
            (s: string) => ({ headers: { Authorization: `Bearer ${s}` } }),
        ],
        [
            'headers (-key rule)',
            (s: string) => ({ headers: { 'X-RapidAPI-Key': s } }),
        ],
    ] as const;

    test.each(placements)(
        'a secret in %s never appears in the key',
        (_where, make) => {
            for (const secret of SECRETS) {
                expect(
                    JSON.stringify(stitchKey.input(make(secret))),
                ).not.toContain(secret);
            }
        },
    );

    test.each(placements)(
        'two different secrets in %s give two different keys',
        (_where, make) => {
            expect(stitchKey.input(make(SECRETS[0]))).not.toEqual(
                stitchKey.input(make(SECRETS[1])),
            );
            // …and the same secret gives the same key (a digest, not a nonce).
            expect(stitchKey.input(make(SECRETS[0]))).toEqual(
                stitchKey.input(make(SECRETS[0])),
            );
        },
    );

    test('a name registered after the stitch was built is out of its key', () => {
        const list = createStitch({
            url: 'https://h.test/x?acme_late=S-880&page=2',
        });
        secrets.register('acme_late');
        const name = stitchKey.name(list);
        expect(name).toContain('acme_late=REDACTED&page=2');
        expect(name).not.toContain('S-880');
        // …and two secrets still give two keys.
        const other = createStitch({
            url: 'https://h.test/x?acme_late=S-881&page=2',
        });
        expect(stitchKey.name(other)).not.toBe(name);
    });

    test('a registered name is redacted at depth too', () => {
        secrets.register('acme_ref880');
        const out = JSON.stringify(
            stitchKey.input({ body: { deep: { acme_ref880: 'R-880' } } }),
        );
        expect(out).not.toContain('R-880');
    });

    test('a non-string secret value is digested, not echoed', () => {
        const out = stitchKey.input({
            body: { credentials: { user: 'u-880', pin: 1234 } },
        });
        expect(JSON.stringify(out)).not.toMatch(/u-880|1234/);
        expect(
            (out as { body: { credentials: unknown } }).body.credentials,
        ).toMatch(REDACTED);
    });

    test('benign fields keep their values', () => {
        expect(
            stitchKey.input({ query: { page: 2 }, body: { name: 'Ada' } }),
        ).toEqual({
            query: { page: 2 },
            body: { name: 'Ada' },
        });
    });
});

describe('stitchKey — unserialisable input (#880)', () => {
    test('a bigint input keys deterministically', () => {
        const a = stitchKey.input({ params: { id: 10n } });
        expect(a).toEqual(stitchKey.input({ params: { id: 10n } }));
        expect(a).not.toEqual(stitchKey.input({ params: { id: 11n } }));
        // …and the key survives JSON, which every cache serialises it with.
        expect(() => JSON.stringify(a)).not.toThrow();
        expect(stitchKey.input(7n)).toEqual(stitchKey.input(7n));
    });

    test('a circular input throws a descriptive error, never a random key', () => {
        const body: Record<string, unknown> = { a: 1 };
        body['self'] = body;
        expect(() => stitchKey.input({ body })).toThrow(
            /circular reference at body\.self/,
        );
    });

    test('a shared (non-circular) reference is fine', () => {
        const shared = { x: 1 };
        expect(stitchKey.input({ body: { a: shared, b: shared } })).toEqual({
            body: { a: { x: 1 }, b: { x: 1 } },
        });
    });
});

// The shared fixture table: swr's spec runs the SAME rows against `swrKey`.
describe('stitchKey.of — the shared key fixture table (pinned against @stitchapi/swr)', () => {
    test('the table is not empty', () => {
        expect(KEY_FIXTURES.length).toBeGreaterThan(10);
    });

    test.each(KEY_FIXTURES.map((f) => [f.title, f] as const))(
        '%s',
        (_title, f) => {
            expect(stitchKey.of(fixtureStitch(f), f.input)).toEqual(f.key);
        },
    );
});

// The key is persisted and shown in devtools; the raw input never is. Every public output of this
// package that carries a key is checked for the raw secret.
describe('no public key output carries a raw secret (#880)', () => {
    const secret = 'sk-live-880-NEVER';
    const input = {
        headers: { authorization: `Bearer ${secret}` },
        query: { api_key: secret },
        body: { nested: [{ password: secret }] },
    };
    const s = Object.assign(
        unaryStitch<string>(async () => 'x'),
        {
            __config: { path: '/x' },
        },
    );

    test('stitchKey.of / .input / stitchQueryOptions().queryKey', () => {
        for (const out of [
            stitchKey.of(s, input),
            stitchKey.input(input),
            stitchQueryOptions(s, input).queryKey,
        ]) {
            expect(JSON.stringify(out)).not.toContain(secret);
        }
    });

    test('`changeKey` is equal for equal-shaped inputs and differs when a value does', () => {
        const input = { params: { id: 1n, q: undefined }, query: { a: [1] } };
        expect(
            api.changeKey({
                query: { a: [1] },
                params: { q: undefined, id: 1n },
                signal: new AbortController().signal,
                onProgress: () => undefined,
            }),
        ).toBe(api.changeKey(input));
        expect(api.changeKey({ ...input, query: { a: [2] } })).not.toBe(
            api.changeKey(input),
        );
        const cyclic: Record<string, unknown> = {};
        cyclic['self'] = cyclic;
        expect(api.changeKey(cyclic)).toContain('[Circular]');
    });

    test('`changeKey` is the only non-redacting key on the barrel, and it says so', () => {
        // The change detector for react/vue (#879) has to see raw values. It is a binding-author
        // helper: their own specs pin that it never reaches a binding's barrel, and this pins that
        // no second one appears here and that no public query key is built from it.
        expect(Object.keys(api).filter((k) => /change|dep/i.test(k))).toEqual([
            'changeKey',
        ]);
        expect(api.changeKey(input)).toContain(secret);
        expect(Object.keys(stitchKey)).not.toContain('change');
    });
});

// --- the key grammar's EXPORT surface --------------------------------------
//
// query-core has no `public-api-surface.spec.ts` of its own — only core does — so the
// pins for the fold live here, beside the behaviour they guard. Same intent as core's
// `REMOVED_PARSERS` / `REMOVED_SECRET_FUNCTIONS`: the namespace's members present, the
// verb-prefixed names it replaced ABSENT, so an alias cannot drift back and leave two
// spellings of one derivation in circulation.
//
// Pinning here covers all FIVE barrels, not just this one. React / Vue / Svelte /
// Angular re-export the grammar straight from this package, so a name absent here
// cannot reappear on theirs; and `@stitchapi/solid` deliberately re-exports only the
// adapter, pointing callers at this package for the key.
//
// Pinned as a WHOLE, not as three independent members: `of` alone would still pass an
// "is it exported?" check while dropping the segment accessors, and composing a wider
// key around a stitch's identity is the only reason the segments are public at all.
const KEY_NAMESPACE_MEMBERS = ['of', 'name', 'input'] as const;

const REMOVED_KEY_FUNCTIONS = [
    'deriveQueryKey',
    'nameOf',
    'keyInputFor',
] as const;

describe('the stitchKey export surface', () => {
    test.each(KEY_NAMESPACE_MEMBERS)(
        'exports stitchKey.%s as a function',
        (member) => {
            expect(
                typeof (api.stitchKey as Record<string, unknown>)[member],
            ).toBe('function');
        },
    );

    test.each(REMOVED_KEY_FUNCTIONS)(
        'does NOT export %s — the namespace replaced it',
        (name) => {
            expect(name in (api as Record<string, unknown>)).toBe(false);
        },
    );

    // A bare `queryKey` would collide with TanStack's own vocabulary — it is the field
    // name on the POJO this package hands them — which is why the grammar carries the
    // `stitch` prefix, exactly as `stitchQueryOptions` does (ADR 0012). Pinned so the
    // shorter spelling cannot be added later "for symmetry".
    test('does NOT export a bare queryKey — ADR 0012', () => {
        expect('queryKey' in (api as Record<string, unknown>)).toBe(false);
    });

    // Structural, not merely present: a barrel wired to some other derivation passes
    // the typeof checks above and fails here. `of` must be exactly its two segments.
    test('stitchKey.of is stitchKey.name plus stitchKey.input', () => {
        const stitch = Object.assign(
            unaryStitch<string>(async () => 'x'),
            { __config: { path: '/users/{id}' } },
        );
        const input = {
            params: { id: '1' },
            headers: { authorization: 'Bearer t' },
        };
        expect(api.stitchKey.of(stitch, input)).toEqual([
            api.stitchKey.name(stitch),
            api.stitchKey.input(input),
        ]);
    });
});
