// A trace sink observes a run and must never change it. A sink that throws, or whose async `handle`
// rejects, is reported once on `console.warn`, without the event it was given, and the run goes on.
// Beside it: `multiplex` isolates its sinks from one another, and a lazy module load that failed is
// tried again by the next call rather than remembered.
import { multiplex, seam, stitch } from '../src';
import type { Adapter, StitchEvent, StitchStore, TraceSink } from '../src';
import { cookieSession } from '../src/auth';
import { memoryStore } from '../src/store';
import { conformance } from '../src/testing';

import type { MockInstance } from 'vitest';

const SECRET = 'hunter2';

const ok: Adapter = async () => ({
    status: 200,
    headers: { 'set-cookie': 'sid=1' },
    body: { ok: true },
});

const collect = async (gen: AsyncIterable<StitchEvent>): Promise<string[]> => {
    const out: string[] = [];
    for await (const e of gen) out.push(e.type);
    return out;
};

/** A sink that fails on every event, quoting the event in its error as a careless one would. */
const broken = (how: 'throws' | 'rejects'): TraceSink => ({
    handle: (event) => {
        const error = new TypeError(`cannot write ${JSON.stringify(event)}`);
        if (how === 'throws') throw error;
        return Promise.reject(error) as unknown as undefined;
    },
});

const seen = (): TraceSink & { types: string[]; flushed: number } => {
    const sink = {
        types: [] as string[],
        flushed: 0,
        handle(event: StitchEvent) {
            sink.types.push(event.type);
        },
        flush() {
            sink.flushed += 1;
        },
    };
    return sink;
};

const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => unhandled.push(e);
const turn = () => new Promise((r) => setTimeout(r, 5));

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
});

const warnings = (): string[] => warn.mock.calls.map((c) => String(c[0]));

describe.each(['throws', 'rejects'] as const)('a sink that %s', (how) => {
    test('leaves the run as it was, and is reported once without the event', async () => {
        const call = stitch({
            url: 'https://api.test/x',
            method: 'POST',
            adapter: ok,
            trace: broken(how),
        });
        const input = { body: { note: SECRET } };
        await expect(call(input)).resolves.toEqual({ ok: true });
        expect((await call.safe(input)).ok).toBe(true);
        expect(await collect(call.stream(input))).toEqual([
            'start',
            'progress',
            'result',
            'done',
        ]);
        await turn();
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toMatch(/trace sink .*TypeError/);
        expect(warnings()[0]).not.toContain(SECRET);
        expect(unhandled).toEqual([]);
    });

    test('does not fail a traced login', async () => {
        const sink = broken(how);
        const call = stitch({
            url: 'https://api.test/x',
            adapter: ok,
            trace: sink,
            auth: cookieSession({
                cookie: 'sid',
                tenancy: 'app',
                login: stitch({
                    url: 'https://api.test/login',
                    method: 'POST',
                    adapter: ok,
                    trace: sink,
                }),
            }),
        });
        await expect(call()).resolves.toEqual({ ok: true });
        await turn();
        expect(warnings()).toHaveLength(1);
        expect(unhandled).toEqual([]);
    });

    test('does not keep the other sinks of a multiplex from the event', async () => {
        const [first, last] = [seen(), seen()];
        const call = stitch({
            url: 'https://api.test/x',
            adapter: ok,
            trace: multiplex(first, broken(how), broken(how), last),
        });
        await expect(call()).resolves.toEqual({ ok: true });
        await turn();
        expect(first.types).toEqual(['start', 'progress', 'result', 'done']);
        expect(last.types).toEqual(first.types);
        expect(warnings()).toHaveLength(2); // once for each broken sink
        expect(unhandled).toEqual([]);
    });

    test('a failing call still fails with its own error', async () => {
        const call = stitch({
            url: 'https://api.test/x',
            adapter: async () => {
                throw new Error('down');
            },
            trace: broken(how),
        });
        await expect(call()).rejects.toThrow('down');
    });
});

test('a sink may throw anything', async () => {
    for (const thrown of [undefined, null, 'text']) {
        const call = stitch({
            url: 'https://api.test/x',
            adapter: ok,
            trace: {
                handle() {
                    // eslint-disable-next-line @typescript-eslint/only-throw-error -- the point of the test
                    throw thrown;
                },
            },
        });
        await expect(call()).resolves.toEqual({ ok: true });
    }
    expect(warnings()).toHaveLength(3);
});

describe('flush', () => {
    const failing = (flush: () => Promise<void>): TraceSink => ({
        handle: () => undefined,
        flush,
    });

    test.each([
        ['rejects', () => Promise.reject(new Error('flush failed'))],
        [
            'throws',
            () => {
                throw new Error('flush failed');
            },
        ],
    ])(
        'a sink that %s still lets the others flush, and the caller hears of it',
        async (_n, flush) => {
            const [first, last] = [seen(), seen()];
            await expect(
                multiplex(first, failing(flush), last).flush?.(),
            ).rejects.toThrow('flush failed');
            expect([first.flushed, last.flushed]).toEqual([1, 1]);
        },
    );

    test('a failing flush does not keep seam.close() from closing the store', async () => {
        let closed = 0;
        const store: StitchStore = {
            ...memoryStore(),
            close: async () => {
                closed += 1;
            },
        };
        const api = seam({
            baseUrl: 'https://api.test',
            store,
            trace: failing(() => Promise.reject(new Error('flush failed'))),
        });
        await expect(api.close()).rejects.toThrow('flush failed');
        expect(closed).toBe(1);
    });

    test('seam.close() closes the vault backend even when the store fails, and reports the first failure', async () => {
        const order: string[] = [];
        const closing = (name: string, fails: boolean): StitchStore => ({
            ...memoryStore(),
            close: async () => {
                order.push(name);
                if (fails) throw new Error(`${name} failed`);
            },
        });
        const api = seam({
            baseUrl: 'https://api.test',
            store: closing('store', true),
            vault: closing('vault', true),
            trace: failing(() => {
                order.push('flush');
                return Promise.reject(new Error('flush failed'));
            }),
        });
        await expect(api.close()).rejects.toThrow('flush failed');
        expect(order).toEqual(['flush', 'store', 'vault']);
    });
});

test('the conformance kit still sees the raw throw', async () => {
    const report = await conformance.sink(() => broken('throws'));
    expect(report.ok).toBe(false);
    expect(report.violations[0]?.detail).toContain('cannot write');
});

describe('a lazy load that failed', () => {
    afterEach(() => {
        vi.doUnmock('../src/cache');
        vi.doUnmock('../src/otlp');
        vi.unstubAllEnvs();
        vi.resetModules();
    });

    test('the cache is loaded again by the next call, and once for concurrent ones', async () => {
        vi.resetModules();
        let attempts = 0;
        vi.doMock('../src/cache', async (original) => {
            const real = await original<typeof import('../src/cache')>();
            return {
                ...real,
                createCache: (...args: Parameters<typeof real.createCache>) => {
                    attempts += 1;
                    if (attempts === 1) throw new Error('chunk missing');
                    return real.createCache(...args);
                },
            };
        });
        const fresh = (await import('../src')).stitch;
        let requests = 0;
        const call = fresh({
            url: 'https://api.test/x',
            adapter: async () => {
                requests += 1;
                return { status: 200, headers: {}, body: requests };
            },
            cache: '1m',
            trace: false,
        });
        const [a, b] = await Promise.all([call.safe(), call.safe()]);
        expect([a.error?.message, b.error?.message]).toEqual([
            'chunk missing',
            'chunk missing',
        ]);
        expect(attempts).toBe(1);
        expect(await call()).toBe(1);
        expect(await call()).toBe(1); // cached, on the controller of the second load
        expect(attempts).toBe(2);
    });

    test('the OTLP exporter is loaded again by a stitch built later', async () => {
        vi.resetModules();
        vi.stubEnv('STITCH_EXPORT', 'otlp');
        let attempts = 0;
        const types: string[] = [];
        vi.doMock('../src/otlp', () => {
            attempts += 1;
            if (attempts === 1) throw new Error('chunk missing');
            return {
                otlp: {
                    sink: () => ({
                        handle: (e: StitchEvent) => {
                            types.push(e.type);
                        },
                    }),
                },
            };
        });
        const fresh = (await import('../src')).stitch;
        await fresh({ url: 'https://api.test/x', adapter: ok })();
        await turn();
        await fresh({ url: 'https://api.test/x', adapter: ok })();
        await turn();
        expect(attempts).toBe(2);
        expect(types).toEqual(['start', 'progress', 'result', 'done']);
    });
});
