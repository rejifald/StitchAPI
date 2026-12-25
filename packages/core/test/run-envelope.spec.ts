// Every run ends the same way, whatever path it takes and wherever it fails: exactly one `error` or
// `result`, then exactly one `done`, nothing after, and nothing thrown out of `.stream()`. The table
// runs that one rule over every path and every point a run can fail at.
import { StitchError, memoryStore, stitch } from '../src';
import { sse } from '../src/sse';
import { stream } from '../src/stream';
import type { Surface } from '../src/surface';
import type {
    Adapter,
    AdapterRequest,
    StitchConfig,
    StitchEvent,
    StitchInput,
    StitchStore,
} from '../src/types';
import { asValidator } from './support/schema';
import { streamOf } from './support/streams';

interface Callable {
    (input?: StitchInput): PromiseLike<unknown>;
    stream(input?: StitchInput): AsyncGenerator<StitchEvent, void>;
}
type Options = Partial<StitchConfig>;
interface Ran {
    events: StitchEvent[];
    thrown?: unknown;
}

async function drain(gen: AsyncGenerator<StitchEvent, void>): Promise<Ran> {
    const events: StitchEvent[] = [];
    try {
        for await (const ev of gen) events.push(ev);
    } catch (thrown) {
        return { events, thrown };
    }
    return { events };
}

const typesOf = (ran: Ran): string[] => ran.events.map((e) => e.type);

/** The rule under test. Returns the terminal event for a case to look into. */
function endsOnce(ran: Ran): StitchEvent {
    expect(ran.thrown).toBeUndefined();
    const types = typesOf(ran);
    expect(types.filter((t) => t === 'result' || t === 'error')).toHaveLength(
        1,
    );
    expect(types.filter((t) => t === 'done')).toHaveLength(1);
    expect(types.at(-1)).toBe('done');
    const terminal = ran.events.at(-2)!;
    expect(ran.events.at(-1)).toMatchObject({ ok: terminal.type === 'result' });
    return terminal;
}

const boom = (what: string) => (): never => {
    throw new Error(`boom: ${what}`);
};
const rejection = (p: PromiseLike<unknown>): Promise<unknown> =>
    Promise.resolve(p).then(
        () => {
            throw new Error('expected rejection');
        },
        (e: unknown) => e,
    );

const PAGES = 2;
/** Answers every path: a page object when buffered, one SSE frame when live. */
const origin = (body: unknown = { items: [1] }): Adapter =>
    vi.fn((req: AdapterRequest) =>
        Promise.resolve({
            status: 200,
            headers: {},
            body: req.stream ? streamOf(['id: 1\ndata: ok\n\n']) : body,
        }),
    );
const paginate = {
    items: (page: unknown) => (page as { items: unknown[] }).items,
    next: (_body: unknown, fetched: number) =>
        fetched < PAGES ? { query: { page: fetched + 1 } } : undefined,
};

// ---- the paths -------------------------------------------------------------
type Path =
    | 'buffered'
    | 'cached miss'
    | 'cached follower'
    | 'paginated'
    | 'sse'
    | 'stream';
const base = (o: Options) => ({
    baseUrl: 'https://x.test',
    path: '/e',
    adapter: origin(),
    trace: false as const,
    ...o,
});
const cached = (o: Options): Callable =>
    stitch({
        ...base(o),
        cache: { ttl: '60s', tenancy: 'app' },
    } as never) as never;
const paths: Record<Path, (o: Options) => Callable> = {
    buffered: (o) => stitch(base(o) as never) as never,
    'cached miss': cached,
    // The second of two identical calls. When the first fails, it runs on its own and fails too.
    'cached follower': cached,
    paginated: (o) =>
        stitch({
            ...base(o),
            paginate: { ...paginate, ...o.paginate },
        } as never) as never,
    sse: (o) => sse(base(o) as never) as never,
    stream: (o) => stream(base(o) as never) as never,
};
async function runPath(
    path: Path,
    o: Options,
    input?: StitchInput,
): Promise<Ran> {
    const s = paths[path](o);
    if (path !== 'cached follower') return drain(s.stream(input));
    const [leader, follower] = await Promise.all([
        drain(s.stream(input)),
        drain(s.stream(input)),
    ]);
    endsOnce(leader);
    return follower;
}

// ---- the failure points ----------------------------------------------------
const all = Object.keys(paths) as Path[];
const wholeBody: Path[] = [
    'buffered',
    'cached miss',
    'cached follower',
    'paginated',
];
const rejecting: Surface = {
    id: 'rejecting',
    interpret: () => ({ ok: false, message: 'boom: surface' }),
};
const invalid = (message: string) =>
    asValidator({
        validate: () => ({ ok: false, issues: [{ path: [], message }] }),
    });
const failures: {
    at: string;
    on: Path[];
    /** Built per run, so a case may hold state. */
    make: () => { options: Options; input?: StitchInput };
    message: RegExp;
}[] = [
    {
        at: 'input validation',
        on: all,
        make: () => ({
            options: { input: { query: invalid('boom: input') } },
            input: { query: {} },
        }),
        message: /invalid query: value rejected/,
    },
    {
        at: 'url build',
        on: all,
        make: () => ({ options: { baseUrl: boom('url') } }),
        message: /boom: url/,
    },
    {
        at: 'page-2 url build',
        on: ['paginated'],
        make: () => {
            const adapter = vi.fn(origin());
            return {
                options: {
                    adapter,
                    baseUrl: () =>
                        adapter.mock.calls.length
                            ? boom('page 2 url')()
                            : 'https://x.test',
                },
            };
        },
        message: /boom: page 2 url/,
    },
    {
        at: 'auth.apply',
        on: all,
        make: () => ({ options: { auth: { apply: boom('auth') } } }),
        message: /boom: auth/,
    },
    {
        at: 'the onRequest hook',
        on: all,
        make: () => ({ options: { hooks: { onRequest: boom('hook') } } }),
        message: /boom: hook/,
    },
    {
        at: 'transport',
        on: all,
        make: () => ({
            options: {
                adapter: () => Promise.reject(new Error('boom: transport')),
            },
        }),
        message: /boom: transport/,
    },
    {
        at: 'status',
        on: all,
        make: () => ({
            options: {
                adapter: () =>
                    Promise.resolve({ status: 500, headers: {}, body: 'no' }),
            },
        }),
        message: /HTTP 500/,
    },
    {
        at: 'surface rejection',
        on: wholeBody,
        make: () => ({ options: { kind: rejecting } }),
        message: /boom: surface/,
    },
    {
        at: 'transform',
        on: wholeBody,
        make: () => ({ options: { transform: boom('transform') } }),
        message: /boom: transform/,
    },
    {
        at: 'paginate.items',
        on: ['paginated'],
        make: () => ({
            options: { paginate: { ...paginate, items: boom('items') } },
        }),
        message: /boom: items/,
    },
    {
        at: 'paginate.next',
        on: ['paginated'],
        make: () => ({
            options: { paginate: { ...paginate, next: boom('next') } },
        }),
        message: /boom: next/,
    },
    {
        at: 'output validation',
        on: all,
        make: () => ({ options: { output: invalid('boom: output') } }),
        message: /contract violation/,
    },
    {
        at: 'an output validator that throws',
        on: all,
        make: () => ({
            options: { output: asValidator({ validate: boom('validator') }) },
        }),
        message: /boom: validator/,
    },
    {
        at: 'store read',
        on: ['cached miss', 'cached follower'],
        make: () => ({
            options: { store: { ...memoryStore(), get: boom('store') } },
        }),
        message: /boom: store/,
    },
    {
        at: 'abort in a wait',
        on: all,
        make: () => {
            const ac = new AbortController();
            return {
                options: {
                    adapter: () => {
                        setTimeout(() => {
                            ac.abort(new Error('boom: abort'));
                        }, 5);
                        return Promise.resolve({
                            status: 503,
                            headers: {},
                            body: 'no',
                        });
                    },
                    retry: {
                        attempts: 2,
                        backoff: { curve: 'fixed', base: 60_000 },
                    },
                },
                input: { signal: ac.signal },
            };
        },
        message: /boom: abort/,
    },
];

describe('a run ends in one terminal event, then one done', () => {
    test.each(all)('%s: success', async (path) => {
        const ran = await runPath(path, {});
        expect(endsOnce(ran).type).toBe('result');
        expect(typesOf(ran).filter((t) => t === 'start')).toHaveLength(1);
    });

    test.each(
        failures.flatMap(({ on, ...f }) => on.map((path) => ({ path, ...f }))),
    )('$path: $at fails', async ({ path, make, message }) => {
        const { options, input } = make();
        const terminal = endsOnce(await runPath(path, options, input));
        expect(terminal.type === 'error' && terminal.message).toMatch(message);
    });
});

describe('what the awaited caller gets', () => {
    test.each(wholeBody)(
        '%s: a thrown transform is a StitchError caused by the original',
        async (path) => {
            const original = new Error('boom');
            const s = paths[path]({
                transform: () => {
                    throw original;
                },
            });
            const err = await rejection(s());
            expect(err).toBeInstanceOf(StitchError);
            expect(err).toMatchObject({ attempts: 1, cause: original });
        },
    );

    // An author's callback may call another stitch. That call's failure is already a StitchError with
    // its own body and url, so it arrives as it is.
    const nested = stitch({
        url: 'https://x.test/detail',
        trace: false,
        adapter: () =>
            Promise.resolve({
                status: 404,
                headers: {},
                body: { why: 'gone' },
            }),
    });
    const callbacks: { at: string; on: Path[]; options: Options }[] = [
        {
            at: 'transform',
            on: wholeBody,
            options: { transform: () => nested() },
        },
        {
            at: 'output validator',
            on: all,
            options: {
                output: asValidator({
                    validate: async () => ({ value: await nested() }),
                }),
            },
        },
        {
            at: 'paginate.items',
            on: ['paginated'],
            // Both callbacks are synchronous, so the nested failure is one already caught.
            options: {
                paginate: {
                    ...paginate,
                    items: () => {
                        throw goneError;
                    },
                },
            },
        },
        {
            at: 'paginate.next',
            on: ['paginated'],
            options: {
                paginate: {
                    ...paginate,
                    next: () => {
                        throw goneError;
                    },
                },
            },
        },
    ];
    let goneError: unknown;
    beforeAll(async () => {
        goneError = await rejection(nested());
    });

    test.each(
        callbacks.flatMap(({ on, ...c }) => on.map((path) => ({ path, ...c }))),
    )(
        '$path: a StitchError thrown by $at keeps its body',
        async ({ path, options }) => {
            const err = await rejection(paths[path](options)());
            expect(err).toBeInstanceOf(StitchError);
            expect(err).toMatchObject({ status: 404, body: { why: 'gone' } });
        },
    );

    test('cache hit: a StitchError thrown by the re-validating output validator keeps its body', async () => {
        let checks = 0;
        const adapter = origin();
        const s = stitch({
            ...base({ adapter }),
            cache: {
                ttl: '60s',
                tenancy: 'app',
                fingerprint: { fallback: 'revalidate' },
            },
            output: asValidator({
                validate: async (value: unknown) => ({
                    ok: true,
                    value: ++checks === 1 ? value : await nested(),
                }),
            }),
        } as never) as never as Callable;
        await expect(s()).resolves.toEqual({ items: [1] });
        const err = await rejection(s());
        expect(err).toBeInstanceOf(StitchError);
        expect(err).toMatchObject({ status: 404, body: { why: 'gone' } });
        // The second call failed on the stored value, not on a fresh response.
        expect(adapter).toHaveBeenCalledTimes(1);
    });

    test.each(wholeBody)(
        '%s: a thrown non-Error carrying a `.response` keeps its body and cause',
        async (path) => {
            const original = { response: { body: { why: 'gone' } } };
            const s = paths[path]({
                transform: () => {
                    // eslint-disable-next-line @typescript-eslint/only-throw-error -- the case under test
                    throw original;
                },
            });
            await expect(rejection(s())).resolves.toMatchObject({
                body: { why: 'gone' },
                cause: original,
            });
        },
    );
});

describe('a cached run after its terminal events', () => {
    const brokenWrites = (): StitchStore => ({
        ...memoryStore(),
        set: () => Promise.reject(new Error('store is read-only')),
    });

    test('a failing cache write fails neither the run nor its follower', async () => {
        const adapter = origin();
        const s = cached({ adapter, store: brokenWrites() });
        const [leader, follower] = await Promise.all([
            drain(s.stream()),
            drain(s.stream()),
        ]);
        expect(endsOnce(leader).type).toBe('result');
        expect(endsOnce(follower)).toMatchObject({
            type: 'result',
            attempts: 0,
        });
        expect(adapter).toHaveBeenCalledTimes(1);
        await expect(s()).resolves.toEqual({ items: [1] });
    });

    test('the write starts only after `done`', async () => {
        const order: string[] = [];
        const backing = memoryStore();
        const s = cached({
            store: {
                ...backing,
                set: (...args) => {
                    order.push('write');
                    return backing.set(...args);
                },
            },
        });
        for await (const ev of s.stream())
            if (ev.type !== 'progress') order.push(ev.type);
        expect(order).toEqual(['start', 'result', 'done', 'write']);
    });

    // The consumer decides when a stream ends. Walking away from a leader must not strand the callers
    // waiting on it.
    test.each(['progress', 'result'])(
        'a leader left at `%s` still releases its follower',
        async (leaveAt) => {
            const s = cached({});
            const leader = s.stream();
            let follower: Promise<Ran> | undefined;
            for await (const ev of leader) {
                if (ev.type === 'progress' && ev.phase === 'request') {
                    follower = drain(s.stream());
                    // Let it get as far as joining the run in flight.
                    await new Promise((r) => setTimeout(r, 5));
                }
                if (follower && ev.type === leaveAt) break;
            }
            expect(follower).toBeDefined();
            expect(endsOnce(await follower!).type).toBe('result');
        },
        1000,
    );
});

test('a paginated run builds each page’s request once', async () => {
    const baseUrl = vi.fn(() => 'https://x.test');
    endsOnce(await runPath('paginated', { baseUrl }));
    expect(baseUrl).toHaveBeenCalledTimes(PAGES);
});

describe('findings on a paginated run', () => {
    const findings = (ran: Ran) =>
        ran.events.flatMap((e) => (e.type === 'drift' ? [e.finding] : []));

    test('an inert `verdict.flag` is reported once, not per page', async () => {
        const adapter = origin();
        const ran = await runPath('paginated', {
            adapter,
            verdict: { flag: 'meta.success' },
        });
        expect(endsOnce(ran).type).toBe('result');
        expect(adapter).toHaveBeenCalledTimes(PAGES);
        expect(findings(ran)).toMatchObject([
            { level: 'info', path: 'meta.success', change: 'undeclared' },
        ]);
    });

    test('each page’s surface findings come through, before the output contract’s', async () => {
        let page = 0;
        const noisy: Surface = {
            id: 'noisy',
            interpret: (res) => ({
                ok: true,
                data: res.body,
                findings: [
                    {
                        level: 'warn',
                        path: `page.${String(++page)}`,
                        change: 'undeclared',
                        detail: 'noticed by the surface',
                    },
                ],
            }),
        };
        const ran = await runPath('paginated', {
            kind: noisy,
            output: invalid('not a list'),
        });
        expect(endsOnce(ran).type).toBe('error');
        expect(findings(ran).map((f) => f.path)).toEqual([
            'page.1',
            'page.2',
            expect.any(String),
        ]);
        expect(findings(ran).at(-1)).toMatchObject({ change: 'invalid' });
    });
});
