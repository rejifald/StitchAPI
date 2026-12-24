// One physical request behaves the same on every surface, up to its open (ADR 0026). The buffered
// call and the OPEN of an `sse` / `stream` call go through one module, so each rule below is stated
// once and run over all three. What only a live body or a reconnect can show follows the table.
import { StitchError, stitch } from '../src';
import { cookieSession } from '../src/auth';
import { sse } from '../src/sse';
import { stream } from '../src/stream';
import type {
    Adapter,
    AdapterRequest,
    AdapterResult,
    AuthContext,
    AuthStrategy,
    StitchConfig,
    StitchEvent,
    StitchInput,
    TraceContext,
} from '../src/types';
import { streamOf } from './support/streams';

type Reply = Partial<AdapterResult> | Error | Promise<Partial<AdapterResult>>;

/** Scripted transport: one reply per request, the last one repeating. A streaming request gets its
 *  text as a live body. */
function scripted(...replies: ((req: AdapterRequest) => Reply)[]) {
    const requests: AdapterRequest[] = [];
    const adapter: Adapter = async (req) => {
        const make = replies[Math.min(requests.length, replies.length - 1)]!;
        requests.push(req);
        const reply = await make(req);
        if (reply instanceof Error) throw reply;
        const body = reply.body ?? 'id: 1\ndata: ok\n\n';
        return {
            status: 200,
            headers: {},
            ...reply,
            body:
                req.stream && typeof body === 'string'
                    ? streamOf([body])
                    : body,
        };
    };
    return { adapter, requests };
}

const status = (code: number) => (): Reply => ({ status: code, body: 'no' });
const refused = (): Reply => new Error('connect ECONNREFUSED');
const ok = (): Reply => ({});

interface Callable {
    (input?: StitchInput): PromiseLike<unknown>;
    stream(input?: StitchInput): AsyncGenerator<StitchEvent, void>;
}
type Options = Partial<StitchConfig> & { adapter: Adapter };

async function collect(gen: AsyncGenerator<StitchEvent, void>) {
    const events: StitchEvent[] = [];
    for await (const ev of gen) events.push(ev);
    return {
        events,
        types: events.map((e) =>
            e.type === 'progress' ? `progress:${e.phase}` : e.type,
        ),
        error: events.find((e) => e.type === 'error'),
        done: events.filter((e) => e.type === 'done'),
    };
}

const rejection = (p: PromiseLike<unknown>): Promise<unknown> =>
    Promise.resolve(p).then(
        () => {
            throw new Error('expected rejection');
        },
        (e: unknown) => e,
    );

const url = 'https://x.test/e';
const surfaces: [string, (o: Options) => Callable][] = [
    ['buffered', (o) => stitch({ url, ...o } as never) as never],
    ['sse', (o) => sse({ url, ...o } as never) as never],
    ['stream', (o) => stream({ url, ...o } as never) as never],
];

/** A token that is stale until `refresh` runs. Records the context each hook was handed. */
function staleToken() {
    let token = 'stale';
    const contexts: AuthContext[] = [];
    const auth: AuthStrategy = {
        apply(req, ctx) {
            contexts.push(ctx);
            ctx.emit('auth', 'apply');
            req.headers['authorization'] = token;
        },
        shouldRefresh: (res) => res.status === 401,
        refresh(ctx) {
            contexts.push(ctx);
            token = 'fresh';
        },
    };
    return {
        auth,
        contexts,
        expire: () => {
            token = 'stale';
        },
    };
}
const needsFresh = (req: AdapterRequest): Reply =>
    req.headers['authorization'] === 'fresh' ? {} : { status: 401, body: 'no' };

describe.each(surfaces)(
    'one physical request on the %s surface',
    (_n, make) => {
        test('an expired token is refreshed once and the request resent', async () => {
            const { adapter, requests } = scripted(needsFresh);
            const { auth } = staleToken();
            const out = await collect(make({ adapter, auth }).stream());
            expect(out.types).toContain('progress:auth');
            expect(out.error).toBeUndefined();
            expect(requests.map((r) => r.headers['authorization'])).toEqual([
                'stale',
                'fresh',
            ]);
        });

        test('a refresh that does not help fails with the 401, after one resend', async () => {
            const { adapter, requests } = scripted(status(401));
            const out = await collect(
                make({ adapter, auth: staleToken().auth }).stream(),
            );
            expect(out.error).toMatchObject({ status: 401 });
            expect(out.done).toHaveLength(1);
            expect(requests).toHaveLength(2);
        });

        test('auth runs in the run’s own context: announcements surface, the run id is bound', async () => {
            const { adapter } = scripted(ok);
            const { auth, contexts } = staleToken();
            const out = await collect(make({ adapter, auth }).stream());
            expect(out.events.find((e) => e.type === 'info')).toMatchObject({
                topic: 'auth',
                detail: 'apply',
            });
            const start = out.events.find((e) => e.type === 'start');
            expect(contexts[0]?.run?.spanId).toBe(start?.spanId);
        });

        test('delegate mode leaves the internal throttle inert', async () => {
            const { adapter } = scripted(ok);
            const s = make({
                adapter,
                throttle: { rate: '1/s', delegate: true },
            });
            const t = Date.now();
            await s();
            const out = await collect(s.stream());
            expect(out.types).not.toContain('progress:throttled');
            expect(Date.now() - t).toBeLessThan(500);
        });

        test.each([
            ['each', { each: 30 }],
            ['total', { total: 30 }],
        ])(
            'timeout.%s bounds the open and aborts the transport',
            async (_s, timeout) => {
                const { adapter, requests } = scripted(
                    () =>
                        new Promise((r) =>
                            setTimeout(() => {
                                r({});
                            }, 200),
                        ),
                );
                const out = await collect(make({ adapter, timeout }).stream());
                expect(
                    out.error?.type === 'error' && out.error.message,
                ).toMatch(/^timed out after/);
                expect(out.done).toHaveLength(1);
                expect(requests[0]?.signal?.aborted).toBe(true);
            },
        );

        test.each([
            ['a refused status', status(503)],
            ['a connection error', refused],
        ])('retry covers %s', async (_s, first) => {
            const { adapter, requests } = scripted(first, ok);
            const out = await collect(
                make({
                    adapter,
                    retry: {
                        attempts: 3,
                        backoff: { curve: 'fixed', base: 1 },
                    },
                }).stream(),
            );
            expect(out.types).toContain('progress:retry');
            expect(out.error).toBeUndefined();
            expect(out.done[0]).toMatchObject({ ok: true, attempts: 2 });
            expect(requests).toHaveLength(2);
        });

        test('without `retry`, a refused status is final and keeps its parsed body', async () => {
            const { adapter, requests } = scripted(() => ({
                status: 422,
                body: '{"why":"bad"}',
            }));
            const err = (await rejection(make({ adapter })())) as StitchError;
            expect(err).toBeInstanceOf(StitchError);
            expect(err.status).toBe(422);
            expect(requests).toHaveLength(1);
        });

        test('an open breaker blocks the next request', async () => {
            const { adapter, requests } = scripted(status(503));
            const s = make({
                adapter,
                circuit: { failures: 1, cooldown: '1m' },
            });
            await collect(s.stream());
            const out = await collect(s.stream());
            expect(out.types).toContain('progress:circuit');
            expect(out.error).toBeDefined();
            expect(requests).toHaveLength(1);
        });
    },
);

describe('a live body after the open', () => {
    const slowBody = (ms: number) => (): Reply => ({
        body: new ReadableStream<Uint8Array>({
            async start(c) {
                c.enqueue(new TextEncoder().encode('id: 1\ndata: a\n\n'));
                await new Promise((r) => setTimeout(r, ms));
                c.enqueue(new TextEncoder().encode('id: 2\ndata: b\n\n'));
                c.close();
            },
        }),
    });

    test('is not bounded by `timeout`', async () => {
        const { adapter, requests } = scripted(slowBody(120));
        const s = sse({ url, adapter, timeout: { each: 40, total: 60 } });
        expect(await s()).toHaveLength(2);
        expect(requests[0]?.signal?.aborted).toBe(false);
    });

    test('is still ended by the caller’s abort, which reaches the transport', async () => {
        const { adapter, requests } = scripted(slowBody(120));
        const ac = new AbortController();
        const s = sse({ url, adapter, timeout: { each: 40 } });
        const seen: string[] = [];
        for await (const ev of s.stream({ signal: ac.signal })) {
            seen.push(ev.type);
            if (ev.type === 'delta') ac.abort();
        }
        expect(seen.slice(-3)).toEqual(['delta', 'error', 'done']);
        expect(requests[0]?.signal?.aborted).toBe(true);
    });

    test.each([
        [
            'finishes',
            (ac: AbortController) =>
                sse({ url, adapter: scripted(ok).adapter })({
                    signal: ac.signal,
                }),
        ],
        [
            'is left early',
            async (ac: AbortController) => {
                const s = sse({ url, adapter: scripted(slowBody(20)).adapter });
                for await (const ev of s.stream({ signal: ac.signal }))
                    if (ev.type === 'delta') break;
            },
        ],
    ])(
        'leaves no listener on the caller’s signal once it %s',
        async (_s, run) => {
            const ac = new AbortController();
            let listeners = 0;
            const add = ac.signal.addEventListener.bind(ac.signal);
            const remove = ac.signal.removeEventListener.bind(ac.signal);
            ac.signal.addEventListener = ((...a: Parameters<typeof add>) => {
                listeners++;
                add(...a);
            }) as typeof add;
            ac.signal.removeEventListener = ((
                ...a: Parameters<typeof remove>
            ) => {
                listeners--;
                remove(...a);
            }) as typeof remove;
            await run(ac);
            expect(listeners).toBe(0);
        },
    );

    test('is cancelled when a refresh discards the response', async () => {
        let cancelled = false;
        const wall = (): Reply => ({
            body: new ReadableStream<Uint8Array>({
                cancel() {
                    cancelled = true;
                },
            }),
        });
        const { adapter, requests } = scripted(wall, ok);
        let walled = true;
        const auth: AuthStrategy = {
            apply() {
                /* nothing to sign */
            },
            shouldRefresh: () => walled,
            refresh() {
                walled = false;
            },
        };
        expect(await sse({ url, adapter, auth })()).toHaveLength(1);
        expect(cancelled).toBe(true);
        expect(requests).toHaveLength(2);
    });

    test('an error body that never ends is bounded by `timeout`', async () => {
        const { adapter } = scripted(() => ({
            status: 500,
            body: new ReadableStream<Uint8Array>(),
        }));
        const err = await rejection(
            sse({ url, adapter, timeout: { each: 30 } })(),
        );
        expect((err as Error).message).toMatch(/^timed out after/);
    });

    test('a drop in mid-body does not count against the breaker', async () => {
        const drop = (): Reply => ({
            body: new ReadableStream<Uint8Array>({
                start(c) {
                    c.error(new Error('reset'));
                },
            }),
        });
        const { adapter, requests } = scripted(drop);
        const s = sse({
            url,
            adapter,
            circuit: { failures: 1, cooldown: '1m' },
        });
        await collect(s.stream());
        await collect(s.stream());
        expect(requests).toHaveLength(2);
    });

    test('holds no concurrency slot', async () => {
        const { adapter } = scripted(slowBody(150));
        const s = sse({ url, adapter, throttle: { concurrency: 1 } });
        const t = Date.now();
        await Promise.all([s(), s()]);
        expect(Date.now() - t).toBeLessThan(280);
    });
});

describe('a login during a stream’s open', () => {
    test('is traced as a child of the stream’s run', async () => {
        const seen: { name: string; ctx: TraceContext }[] = [];
        const trace = {
            handle(ev: StitchEvent, ctx: TraceContext) {
                if (ev.type === 'start') seen.push({ name: ev.name, ctx });
            },
        };
        const login = stitch({
            name: 'login',
            url: 'https://x.test/login',
            method: 'POST',
            trace,
            adapter: () =>
                Promise.resolve({
                    status: 200,
                    headers: { 'set-cookie': 'sid=1' },
                    body: {},
                }),
        });
        const s = sse({
            name: 'feed',
            url,
            trace,
            auth: cookieSession({ login, cookie: 'sid', tenancy: 'app' }),
            adapter: scripted(ok).adapter,
        });
        await s();
        const feed = seen.find((e) => e.name === 'feed');
        const child = seen.find((e) => e.name === 'login');
        expect(child?.ctx.parentSpanId).toBe(feed?.ctx.spanId);
    });

    test('ends the stream when the login is refused, without a reconnect', async () => {
        const logins = scripted(status(403));
        const feed = scripted(ok);
        const out = await collect(
            sse({
                url,
                auth: cookieSession({
                    login: stitch({
                        url: 'https://x.test/login',
                        method: 'POST',
                        adapter: logins.adapter,
                    }),
                    cookie: 'sid',
                    tenancy: 'app',
                }),
                adapter: feed.adapter,
                sse: { reconnect: { attempts: 3, delay: 1 } },
            }).stream(),
        );
        expect(out.done[0]).toMatchObject({ ok: false });
        expect(logins.requests).toHaveLength(1);
        expect(feed.requests).toHaveLength(0);
    });
});

describe('reconnect and the request it reopens', () => {
    const dropAfter =
        (id: number, ms = 0) =>
        (): Reply => ({
            body: new ReadableStream<Uint8Array>({
                async start(c) {
                    c.enqueue(
                        new TextEncoder().encode(
                            `id: ${String(id)}\ndata: x\n\n`,
                        ),
                    );
                    await new Promise((r) => setTimeout(r, ms));
                    c.error(new Error('reset'));
                },
            }),
        });
    const reconnect = { attempts: 3, delay: 1 };
    const retry = {
        attempts: 3,
        backoff: { curve: 'fixed', base: 1 },
    } as const;

    test('a reopen is never retried: a refused status there is final', async () => {
        const { adapter, requests } = scripted(dropAfter(1), status(503));
        const out = await collect(
            sse({ url, adapter, retry, sse: { reconnect } }).stream(),
        );
        expect(out.error).toMatchObject({ status: 503, attempts: 2 });
        expect(out.done).toHaveLength(1);
        expect(requests).toHaveLength(2);
    });

    test('retry then reconnect: their limits add up, they do not multiply', async () => {
        const { adapter, requests } = scripted(refused);
        const out = await collect(
            sse({ url, adapter, retry, sse: { reconnect } }).stream(),
        );
        expect(requests).toHaveLength(6);
        expect(out.error).toMatchObject({ attempts: 6 });
        const attempts = out.events.flatMap((e) =>
            e.type === 'progress' && e.phase === 'request' ? [e.attempt] : [],
        );
        expect(attempts).toEqual([1, 2, 3, 4, 5, 6]);
    });

    test('reconnect alone still rescues a refused first connection', async () => {
        const { adapter, requests } = scripted(refused, ok);
        const s = sse({ url, adapter, sse: { reconnect } });
        expect(await s()).toHaveLength(1);
        expect(requests).toHaveLength(2);
    });

    test('every reopen gets a fresh `timeout.total`', async () => {
        const { adapter, requests } = scripted(dropAfter(1, 90), ok);
        const s = sse({
            url,
            adapter,
            timeout: { total: 60 },
            sse: { reconnect },
        });
        expect(await s()).toHaveLength(2);
        expect(requests[1]?.headers['last-event-id']).toBe('1');
    });

    test('a token that expired while the stream was live is refreshed on the reopen', async () => {
        const token = staleToken();
        const { adapter, requests } = scripted(
            needsFresh,
            () => {
                token.expire();
                return dropAfter(1)();
            },
            needsFresh,
        );
        const s = sse({
            url,
            adapter,
            auth: token.auth,
            sse: { reconnect },
        });
        expect(await s()).toHaveLength(2);
        expect(requests).toHaveLength(4);
    });

    test('an open breaker ends the run instead of using up reconnects', async () => {
        const { adapter, requests } = scripted(refused);
        const out = await collect(
            sse({
                url,
                adapter,
                circuit: { failures: 1, cooldown: '1m' },
                sse: { reconnect },
            }).stream(),
        );
        expect(requests).toHaveLength(1);
        expect(
            out.types.filter((t) => t === 'progress:reconnect'),
        ).toHaveLength(1);
        expect(out.done).toHaveLength(1);
    });

    test.each([
        ['an abort', {}, true],
        ['an exhausted `timeout.total`', { timeout: { total: 40 } }, false],
    ])(
        '%s during the reconnect wait ends in error and done',
        async (_s, extra, abort) => {
            const { adapter } = scripted(refused);
            const ac = new AbortController();
            const s = sse({
                url,
                adapter,
                sse: { reconnect: { attempts: 3, delay: 5000 } },
                ...extra,
            });
            if (abort)
                setTimeout(() => {
                    ac.abort();
                }, 20);
            const out = await collect(s.stream({ signal: ac.signal }));
            expect(out.types.slice(-2)).toEqual(['error', 'done']);
            expect(out.done[0]).toMatchObject({ ok: false });
        },
    );
});
