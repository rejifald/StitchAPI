// A wait inside a run ends when its caller aborts or `timeout.total` runs out, whoever is being
// waited for. Pinned here for auth (`apply` and `refresh`: a token endpoint or a login that hangs)
// and for the store calls that come before a request (the breaker's phase, a cache lookup).
//
// Only the WAIT ends. The strategy's own work goes on, because a refresh is shared: it has to finish
// and store its token for the callers still waiting.
import { memoryStore, stitch } from '../src';
import { oauth2 } from '../src/auth';
import { sse } from '../src/sse';
import type {
    Adapter,
    AdapterRequest,
    AdapterResult,
    AuthContext,
    AuthStrategy,
    StitchConfig,
    StitchEvent,
    StitchInput,
    StitchStore,
} from '../src/types';
import { streamThenError } from './support/streams';

const URL = 'https://api.test/x';

// Everything between two held promises is promise jobs, so one turn of the event loop runs them all.
const turn = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));

const STILL_WAITING = new Error('the call is still waiting');

/** What `call` has rejected with one turn from now. A call that hangs reads as `STILL_WAITING`. */
async function rejection(call: PromiseLike<unknown>): Promise<Error> {
    let seen: Error = STILL_WAITING;
    call.then(
        () => {
            seen = new Error('the call resolved');
        },
        (e: unknown) => {
            seen = e as Error;
        },
    );
    await turn();
    return seen;
}

/** A promise the test settles by hand. */
function held<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (why: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

const ok = (body: unknown = 'ok'): AdapterResult => ({
    status: 200,
    headers: {},
    body,
});

/** A transport that answers each request with the next status (the last one repeats). */
function answering(...statuses: number[]) {
    const sent: AdapterRequest[] = [];
    const adapter: Adapter = (req) => {
        const status = statuses[Math.min(sent.length, statuses.length - 1)];
        sent.push(req);
        return Promise.resolve({ ...ok(), status: status ?? 200 });
    };
    return { adapter, sent };
}

/** A strategy that hangs in one of its two steps until the test settles `gate`. */
function hangingIn(step: 'apply' | 'refresh') {
    const gate = held();
    const started = { apply: 0, refresh: 0 };
    const run = (name: 'apply' | 'refresh', ctx: AuthContext) => {
        started[name]++;
        ctx.emit('auth', name);
        return name === step ? gate.promise : Promise.resolve();
    };
    const auth: AuthStrategy = {
        async apply(req, ctx) {
            await run('apply', ctx);
            req.headers['authorization'] = 'Bearer late';
        },
        shouldRefresh: (res) => res.status === 401,
        refresh: (ctx) => run('refresh', ctx),
    };
    return { auth, gate, started };
}

const build = (config: Partial<StitchConfig>) =>
    stitch({ url: URL, trace: false, ...config } as StitchConfig);

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
};
beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    vi.useRealTimers();
});

// `timeout.total` is wall-clock by design (no injected `clock` drives it), so its tests fake the
// wall clock. `setImmediate` stays real: `turn` needs it.
const fakeWallClock = () =>
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

describe.each(['apply', 'refresh'] as const)('a hung `%s`', (step) => {
    // `refresh` runs only after a 401.
    const statuses = step === 'refresh' ? [401, 200] : [200];
    const sentBefore = step === 'refresh' ? 1 : 0;

    test("an abort ends the wait at once, with the caller's own reason", async () => {
        const { auth, gate, started } = hangingIn(step);
        const { adapter, sent } = answering(...statuses);
        const ctrl = new AbortController();
        const run = Promise.resolve(
            build({ adapter, auth })({ signal: ctrl.signal }),
        );
        run.catch(() => undefined);
        await turn();
        expect(started[step]).toBe(1);

        const reason = new Error('user left');
        ctrl.abort(reason);
        const err = await rejection(run);
        expect(err.message).toBe('user left');
        expect(err.cause).toBe(reason);

        // The strategy finishes later: nothing is sent on behalf of a call that is over.
        gate.resolve();
        await turn();
        expect(sent).toHaveLength(sentBefore);
    });

    test('`timeout.total` ends the wait at the deadline, with the usual budget error', async () => {
        fakeWallClock();
        const { auth, gate, started } = hangingIn(step);
        const { adapter, sent } = answering(...statuses);
        const run = Promise.resolve(
            build({ adapter, auth, timeout: { total: 1000 } })(),
        );
        run.catch(() => undefined);
        await turn();
        expect(started[step]).toBe(1);

        vi.advanceTimersByTime(999);
        expect(await rejection(run)).toBe(STILL_WAITING);
        vi.advanceTimersByTime(1);
        const err = await rejection(run);
        expect(err.message).toBe('timed out after 1000ms');
        expect((err.cause as Error).name).toBe('TimeoutError');
        expect(vi.getTimerCount()).toBe(0);

        gate.resolve();
        await turn();
        expect(sent).toHaveLength(sentBefore);
    });

    test('a strategy that fails after its caller left is not an unhandled rejection', async () => {
        const { auth, gate } = hangingIn(step);
        const { adapter } = answering(...statuses);
        const ctrl = new AbortController();
        const run = Promise.resolve(
            build({ adapter, auth })({ signal: ctrl.signal }),
        );
        run.catch(() => undefined);
        await turn();
        ctrl.abort(new Error('user left'));
        expect((await rejection(run)).message).toBe('user left');

        gate.reject(new Error('token endpoint is down'));
        await turn();
        await turn();
        expect(unhandled).toEqual([]);
    });

    test('the throttle slot is given back, once', async () => {
        const { auth, gate } = hangingIn(step);
        const inFlight: ((r: AdapterResult) => void)[] = [];
        let refused = step === 'refresh';
        const adapter: Adapter = () => {
            if (refused) {
                refused = false;
                return Promise.resolve({ ...ok(), status: 401 });
            }
            return new Promise((resolve) => inFlight.push(resolve));
        };
        let hang = true;
        const call = build({
            adapter,
            throttle: { concurrency: 1 },
            auth: {
                ...auth,
                apply: (req, ctx) => (hang ? auth.apply(req, ctx) : undefined),
            },
        });
        const ctrl = new AbortController();
        const gone = Promise.resolve(call({ signal: ctrl.signal }));
        gone.catch(() => undefined);
        await turn();

        const second = Promise.resolve(call());
        const third = Promise.resolve(call());
        hang = false;
        await turn();
        expect(inFlight).toHaveLength(0); // both queue behind the hung call

        ctrl.abort(new Error('user left'));
        expect((await rejection(gone)).message).toBe('user left');
        expect(inFlight).toHaveLength(1);

        // The abandoned step settling must not hand out the second call's slot.
        gate.resolve();
        await turn();
        expect(inFlight).toHaveLength(1);

        inFlight[0]?.(ok('second'));
        await expect(second).resolves.toBe('second');
        await turn();
        inFlight[1]?.(ok('third'));
        await expect(third).resolves.toBe('third');
    });

    test('what the strategy announced before the interruption is not reported, as when it throws', async () => {
        const topics = async (
            fail: (
                gate: { reject(e: Error): void },
                c: AbortController,
            ) => void,
        ): Promise<string[]> => {
            const { auth, gate } = hangingIn(step);
            const { adapter } = answering(...statuses);
            const ctrl = new AbortController();
            const seen: StitchEvent[] = [];
            const read = (async () => {
                for await (const ev of build({ adapter, auth }).stream({
                    signal: ctrl.signal,
                }))
                    seen.push(ev);
            })();
            await turn();
            fail(gate, ctrl);
            await turn();
            expect(seen.at(-1)?.type).toBe('done');
            await read;
            return seen.flatMap((e) =>
                e.type === 'info' ? [String(e.detail)] : [e.type],
            );
        };
        const thrown = await topics((gate) => {
            gate.reject(new Error('no'));
        });
        expect(thrown).not.toContain(step);
        expect(
            await topics((_gate, ctrl) => {
                ctrl.abort(new Error('no'));
            }),
        ).toEqual(thrown);
    });
});

describe('a strategy is not started for a call that is already over', () => {
    // `delegate` skips the throttle, whose own check would otherwise come first.
    const throttle = { delegate: true } as const;

    test('an aborted signal', async () => {
        const { auth, started } = hangingIn('apply');
        const { adapter } = answering(200);
        const reason = new Error('gone before it began');
        const err = await rejection(
            build({ adapter, auth, throttle })({
                signal: AbortSignal.abort(reason),
            }),
        );
        expect(err.cause).toBe(reason);
        expect(started.apply).toBe(0);
    });

    test('a spent budget', async () => {
        fakeWallClock();
        const { auth, started } = hangingIn('apply');
        const { adapter } = answering(200);
        const err = await rejection(
            build({
                adapter,
                auth,
                throttle,
                timeout: { total: 50 },
                // Validation runs inside the budget, and here it uses all of it.
                input: {
                    query: (v: unknown) => {
                        vi.setSystemTime(Date.now() + 60);
                        return v !== null;
                    },
                },
            })(),
        );
        expect(err.message).toBe('timed out after 50ms');
        expect(started.apply).toBe(0);
    });
});

describe('a refresh shared by two callers', () => {
    test('one aborts, the other gets the token, and it is stored', async () => {
        const tokens: ((token: string) => void)[] = [];
        const auth = oauth2({
            tokenUrl: 'https://api.test/token',
            client: { id: 'id', secret: 'secret' },
            adapter: () =>
                new Promise((resolve) =>
                    tokens.push((access_token) => {
                        resolve(ok({ access_token }));
                    }),
                ),
        });
        const adapter: Adapter = (req) =>
            Promise.resolve(
                req.headers['authorization'] === 'Bearer t1'
                    ? { ...ok(), status: 401 }
                    : ok(req.headers['authorization']),
            );
        const call = build({ adapter, auth });
        const ctrl = new AbortController();
        // The caller that leaves is the one that STARTED the shared fetch.
        const quitter = Promise.resolve(call({ signal: ctrl.signal }));
        quitter.catch(() => undefined);
        const stays = Promise.resolve(call());
        await turn();
        tokens[0]?.('t1');
        await turn();
        expect(tokens).toHaveLength(2); // both were refused; one refresh between them

        ctrl.abort(new Error('user left'));
        expect((await rejection(quitter)).message).toBe('user left');

        tokens[1]?.('t2');
        await expect(stays).resolves.toBe('Bearer t2');
        await expect(call()).resolves.toBe('Bearer t2'); // from the store
        expect(tokens).toHaveLength(2);
    });
});

describe('a stream', () => {
    test('an abort ends a hung `apply` on the first open', async () => {
        const { auth, started } = hangingIn('apply');
        const { adapter, sent } = answering(200);
        const ctrl = new AbortController();
        const run = Promise.resolve(
            sse({ url: URL, trace: false, adapter, auth })({
                signal: ctrl.signal,
            }),
        );
        run.catch(() => undefined);
        await turn();
        expect(started.apply).toBe(1);
        ctrl.abort(new Error('user left'));
        expect((await rejection(run)).message).toBe('user left');
        expect(sent).toHaveLength(0);
    });

    test('an abort ends a hung `apply` on a reconnect', async () => {
        let applied = 0;
        let opened = 0;
        const call = sse({
            url: URL,
            trace: false,
            adapter: () => {
                opened++;
                return Promise.resolve({
                    ...ok(),
                    body: streamThenError(['id: 1\ndata: one\n\n']),
                });
            },
            auth: {
                apply: () => (++applied === 1 ? undefined : held().promise),
            },
            sse: { reconnect: { attempts: 3, delay: 0 } },
        });
        const ctrl = new AbortController();
        const run = Promise.resolve(call({ signal: ctrl.signal }));
        run.catch(() => undefined);
        await vi.waitFor(() => {
            expect(applied).toBe(2);
        });
        ctrl.abort(new Error('user left'));
        expect((await rejection(run)).message).toBe('user left');
        expect(opened).toBe(1);
    });
});

// The same wait on a store the consumer supplies: a Redis that stops answering.
describe('a store read that hangs before the request', () => {
    /** A store whose reads of keys starting with `prefix` hang once `hang()` is called. */
    function hangingStore(prefix: string) {
        const inner = memoryStore();
        let hung = false;
        const reads: string[] = [];
        const store: StitchStore = {
            get: (key) => {
                if (!hung || !key.startsWith(prefix)) return inner.get(key);
                reads.push(key);
                return held<unknown>().promise;
            },
            set: (key, value, ttl) => inner.set(key, value, ttl),
        };
        return {
            store,
            reads,
            hang: () => {
                hung = true;
            },
        };
    }

    describe.each([
        ["the breaker's phase", 'circuit:', { circuit: { failures: 1 } }],
        ['a cache lookup', '', { cache: { ttl: '60s', tenancy: 'app' } }],
    ] as const)('%s', (_name, prefix, config) => {
        const warm = async () => {
            const { adapter, sent } = answering(200);
            const { store, hang, reads } = hangingStore(prefix);
            const call = build({
                adapter,
                store,
                timeout: { total: 1000 },
                ...config,
            });
            // The first call loads the cache engine, a real module load that a turn may not cover.
            await call();
            hang();
            const start = async (input?: StitchInput) => {
                const run = Promise.resolve(call(input));
                run.catch(() => undefined);
                await turn();
                expect(reads).not.toHaveLength(0);
                return run;
            };
            return { start, sent };
        };

        test('an abort ends the wait at once', async () => {
            const { start, sent } = await warm();
            const ctrl = new AbortController();
            const run = start({ signal: ctrl.signal, query: { q: 1 } });
            await turn();
            ctrl.abort(new Error('user left'));
            expect((await rejection(run)).message).toBe('user left');
            expect(sent).toHaveLength(1);
        });

        test('`timeout.total` ends the wait at the deadline', async () => {
            const { start, sent } = await warm();
            fakeWallClock();
            const run = start({ query: { q: 1 } });
            await turn();
            vi.advanceTimersByTime(1000);
            expect((await rejection(run)).message).toBe(
                'timed out after 1000ms',
            );
            expect(sent).toHaveLength(1);
        });
    });
});

test('a call that is already aborted gets no cache hit', async () => {
    const { adapter } = answering(200);
    const call = build({ adapter, cache: { ttl: '60s', tenancy: 'app' } });
    await call();
    const reason = new Error('gone before it began');
    const err = await rejection(call({ signal: AbortSignal.abort(reason) }));
    expect(err.cause).toBe(reason);
});

test('an abort ends the wait to evict a stale cache entry', async () => {
    const inner = memoryStore();
    let evicting = 0;
    const store: StitchStore = {
        get: (key) => inner.get(key),
        set: (key, value, ttl) => {
            if (value !== undefined) return inner.set(key, value, ttl);
            evicting++;
            return held().promise;
        },
    };
    const { adapter, sent } = answering(200);
    const config = {
        adapter,
        store,
        name: 'shared',
        cache: {
            ttl: '60s',
            tenancy: 'app',
            fingerprint: { fallback: 'revalidate' },
        },
    } as const;
    await build({ ...config, output: () => true })();
    // Another contract reads the same entry, refuses it, and evicts it.
    const strict = build({
        ...config,
        output: () => false,
    });
    const ctrl = new AbortController();
    const run = Promise.resolve(strict({ signal: ctrl.signal }));
    run.catch(() => undefined);
    await vi.waitFor(() => {
        expect(evicting).toBe(1);
    });
    ctrl.abort(new Error('user left'));
    expect((await rejection(run)).message).toBe('user left');
    expect(sent).toHaveLength(1);
});

// The throttle wait shares the helper. An abort that lands in the same instant as the grant used to
// give the slot back twice, once for the abandoned wait and once for the attempt that still ran, and
// let one call too many through.
test('an abort in the instant a slot is granted releases it once', async () => {
    for (let jobs = 0; jobs < 30; jobs++) {
        let now = 0;
        let most = 0;
        const answers: (() => void)[] = [];
        const call = build({
            throttle: { concurrency: 1 },
            adapter: () => {
                most = Math.max(most, ++now);
                return new Promise((resolve) =>
                    answers.push(() => {
                        now--;
                        resolve(ok());
                    }),
                );
            },
        });
        const ctrl = new AbortController();
        const first = Promise.resolve(call());
        await turn();
        const quitter = Promise.resolve(call({ signal: ctrl.signal }));
        quitter.catch(() => undefined);
        await turn();
        const rest = [call(), call()].map((c) => Promise.resolve(c));
        await turn();

        answers.shift()?.();
        for (let i = 0; i < jobs; i++) await Promise.resolve();
        ctrl.abort(new Error('user left'));
        // Answer whatever is in flight, one turn at a time, until everyone is through.
        for (let i = 0; i < 6; i++) {
            await turn();
            answers.splice(0).forEach((answer) => {
                answer();
            });
        }
        await Promise.all([first, ...rest]);
        expect(most, `abort ${jobs} promise jobs after the grant`).toBe(1);
    }
});
