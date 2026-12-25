// One behaviour suite, run against both things that build a stitch handle (src/handle.ts): a real
// stitch over a fake adapter, and `stubStitch`. A stub stands in for a real stitch in other people's
// tests, so whatever a caller can observe through the handle must be the same on both.
//
// Skipped for the stub, because it cannot have one: a cache (the "a real cache" block below).
import { StitchError, isStitch, seam, secrets, stitch } from '../src';
import type { Stitch, StitchEvent, StitchInput } from '../src';
import { all } from '../src/pipe';
import { RateLimitError } from '../src/resilience';
import { stubStitch } from '../src/test-stub';

interface Subject {
    handle: Stitch;
    /** How many runs actually happened. */
    runs: () => number;
    /** The input each run was given, in order. */
    inputs: () => StitchInput[];
}

const real = (impl: () => unknown): Subject => {
    let runs = 0;
    const inputs: StitchInput[] = [];
    const handle = stitch({
        name: 'subject',
        url: 'https://api.test/x',
        method: 'POST',
        adapter: async () => ({ status: 200, headers: {}, body: null }),
        // The impl decides the outcome from inside the run, as a stub's impl does.
        transform: () => {
            runs += 1;
            return impl();
        },
        trace: {
            handle(ev: StitchEvent) {
                if (ev.type === 'start') inputs.push(ev.input);
            },
        },
    });
    return { handle, runs: () => runs, inputs: () => inputs };
};

const stub = (impl: () => unknown): Subject => {
    let runs = 0;
    const inputs: StitchInput[] = [];
    const handle = stubStitch(
        (input: StitchInput) => {
            runs += 1;
            inputs.push(input);
            return impl();
        },
        { name: 'subject' },
    );
    return { handle, runs: () => runs, inputs: () => inputs };
};

const types = async (gen: AsyncIterable<StitchEvent>): Promise<string[]> => {
    const out: string[] = [];
    // A real run also reports its attempts; the spine around them is what both sides share.
    for await (const e of gen) if (e.type !== 'progress') out.push(e.type);
    return out;
};

const fail = (error: unknown) => () => {
    throw error;
};

describe.each([
    ['a real stitch', real],
    ['a stub', stub],
])('the handle of %s', (_, subject) => {
    describe('members', () => {
        const members = [
            'stream',
            'safe',
            'unwrap',
            'inspect',
            'report',
            'with',
            'invalidate',
        ] as const;

        test.each([
            ['the handle', (h: Stitch) => h],
            ['a bound handle', (h: Stitch) => h.with({})],
            ['a twice bound handle', (h: Stitch) => h.with({}).with({})],
        ])('%s has every member', (_name, derive) => {
            const { handle } = subject(() => 'V');
            const h = derive(handle);
            expect(isStitch(h)).toBe(true);
            for (const k of members) expect(typeof h[k]).toBe('function');
            expect(typeof h.cache.invalidate).toBe('function');
            expect(typeof h.cache.keyOf).toBe('function');
            expect(h.__config).toEqual(handle.__config);
            expect(h.__config).toMatchObject({ name: 'subject', kind: 'http' });
        });

        test('every way to consume a success', async () => {
            const { handle } = subject(() => 'V');
            await expect(handle()).resolves.toBe('V');
            await expect(handle.unwrap()).resolves.toBe('V');
            const ok = { ok: true, data: 'V', error: null };
            await expect(handle.safe()).resolves.toEqual(ok);
            await expect(handle().safe()).resolves.toEqual(ok);
            const spine = ['start', 'result', 'done'];
            expect(await types(handle.stream())).toEqual(spine);
            expect(await types(handle().stream())).toEqual(spine);
        });

        test('cache operations are harmless without a cache', async () => {
            const { handle, runs } = subject(() => 'V');
            for (const h of [handle, handle.with({ query: { a: 1 } })]) {
                await expect(h.invalidate()).resolves.toBeUndefined();
                await expect(h.cache.invalidate()).resolves.toBeUndefined();
                await expect(h.cache.keyOf()).resolves.toBeUndefined();
            }
            expect(runs()).toBe(0);
        });

        test('joins a composition as a child run', async () => {
            const { handle, inputs } = subject(() => 'V');
            const bound = handle.with({ query: { a: 1 } });
            await expect(all([handle, bound] as never)()).resolves.toEqual([
                'V',
                'V',
            ]);
            expect(inputs()[1]).toMatchObject({ query: { a: 1 } });
        });
    });

    describe('one run per result', () => {
        test('however many handlers attach', async () => {
            const { handle, runs } = subject(() => 'V');
            const r = handle();
            expect(runs()).toBe(0); // lazy: nothing runs until something consumes it
            let settled = 0;
            const values = await Promise.all([
                r,
                r.safe(),
                r.then((v) => v),
                r.catch(() => 'never'),
                r.finally(() => (settled += 1)),
            ]);
            expect(values).toEqual([
                'V',
                { ok: true, data: 'V', error: null },
                'V',
                'V',
                'V',
            ]);
            expect(settled).toBe(1);
            expect(runs()).toBe(1);
        });

        test('on a bound handle too, and when it fails', async () => {
            const { handle, runs } = subject(fail(new StitchError('down')));
            const r = handle.with({ query: { a: 1 } })();
            const caught = await r.catch((e: unknown) => e);
            const { error } = await r.safe();
            expect(error).toBe(caught);
            expect(runs()).toBe(1);
        });

        test('each call, and each stream, is a run of its own', async () => {
            const { handle, runs } = subject(() => 'V');
            const r = handle();
            await r;
            await types(r.stream());
            await handle();
            expect(runs()).toBe(3);
        });
    });

    describe('.with()', () => {
        test('merges every input field, the call winning on a clash', async () => {
            const { handle, inputs } = subject(() => 'V');
            const early = new AbortController().signal;
            const late = new AbortController().signal;
            const onEarly = () => undefined;
            const onLate = () => undefined;
            await handle.with({
                params: { a: 1, b: 1 },
                query: { a: 1, b: 1 },
                headers: { 'x-a': '1', 'x-b': '1' },
                variables: { a: 1, b: 1 },
                body: { from: 'bound' },
                signal: early,
                onProgress: onEarly,
            })({
                params: { b: 2 },
                query: { b: 2 },
                headers: { 'x-b': '2' },
                variables: { b: 2 },
                body: { from: 'call' },
                signal: late,
                onProgress: onLate,
            });
            const [input] = inputs();
            expect(input).toEqual({
                params: { a: 1, b: 2 },
                query: { a: 1, b: 2 },
                headers: { 'x-a': '1', 'x-b': '2' },
                variables: { a: 1, b: 2 },
                body: { from: 'call' },
                signal: late,
                onProgress: onLate,
            });
            expect(input?.signal).toBe(late);
        });

        test('keeps every bound field the call leaves out', async () => {
            const { handle, inputs } = subject(() => 'V');
            const partial = {
                params: { a: 1 },
                query: { a: 1 },
                headers: { 'x-a': '1' },
                variables: { a: 1 },
                body: null, // a real body: only `undefined` means "not given"
                signal: new AbortController().signal,
                onProgress: () => undefined,
            };
            await handle.with(partial)();
            expect(inputs()[0]).toEqual(partial);
        });

        test('.with() of .with() layers, last one winning', async () => {
            const { handle, inputs } = subject(() => 'V');
            const outer = handle.with({ query: { a: 1, b: 1, c: 1 } });
            const inner = outer.with({ query: { b: 2, c: 2 } });
            await inner({ query: { c: 3 } });
            await outer();
            await handle();
            expect(inputs().map((i) => i.query)).toEqual([
                { a: 1, b: 2, c: 3 },
                { a: 1, b: 1, c: 1 },
                undefined,
            ]);
        });

        test('reaches every member that runs', async () => {
            const { handle, inputs } = subject(() => 'V');
            const bound = handle.with({ query: { a: 1 } });
            const call = { query: { b: 2 } };
            await bound(call);
            await bound(call).safe();
            await types(bound(call).stream());
            await bound.safe(call);
            await bound.unwrap(call);
            await types(bound.stream(call));
            await bound.inspect(call);
            await bound.report(call);
            expect(inputs()).toHaveLength(8);
            for (const i of inputs()) expect(i.query).toEqual({ a: 1, b: 2 });
        });
    });

    describe('failure', () => {
        test.each([
            ['a StitchError', new StitchError('down', { status: 503 })],
            [
                'a RateLimitError',
                new RateLimitError({
                    status: 429,
                    retryAfter: 1000,
                    response: { status: 429, headers: {}, body: 'slow' },
                }),
            ],
        ])('%s arrives as the same instance everywhere', async (_n, error) => {
            const { handle } = subject(fail(error));
            const id = (e: unknown) => e;
            for (const h of [handle, handle.with({ query: { a: 1 } })]) {
                expect(await h().then(id, id)).toBe(error);
                expect(await h.unwrap().catch(id)).toBe(error);
                expect((await h.safe()).error).toBe(error);
                expect((await h().safe()).error).toBe(error);
                expect((await h.inspect()).error).toBe(error);
                expect((await h.report()).error).toBe(error);
            }
        });

        // #867: `instanceof` cannot see an error class loaded twice (two installed versions).
        test('a StitchError from another copy of the package is one too', async () => {
            vi.resetModules();
            const copy = await import('../src/types');
            const error = new copy.StitchError('down', { status: 503 });
            expect(error).not.toBeInstanceOf(StitchError);
            const { handle } = subject(fail(error));
            expect((await handle.safe()).error).toBe(error);
            await expect(handle()).rejects.toBe(error);
        });

        test('any other error arrives as the cause of a StitchError', async () => {
            const boom = new TypeError('boom');
            const { handle } = subject(fail(boom));
            const caught = await handle.unwrap().catch((e: unknown) => e);
            expect(caught).toBeInstanceOf(StitchError);
            expect(caught).toMatchObject({ message: 'boom', cause: boom });
        });

        test.each([
            ['an Error', new Error('boom')],
            ['a string', 'boom'],
            ['undefined', undefined],
            ['null', null],
        ])('safe, inspect and report never throw %s', async (_n, thrown) => {
            const { handle } = subject(fail(thrown));
            const failed = { data: null, error: expect.any(StitchError) };
            await expect(handle.safe()).resolves.toEqual({
                ok: false,
                ...failed,
            });
            await expect(handle().safe()).resolves.toMatchObject(failed);
            await expect(handle.inspect()).resolves.toMatchObject(failed);
            await expect(handle.report()).resolves.toMatchObject(failed);
        });

        test('.stream() reports it as events', async () => {
            const { handle } = subject(fail(new Error('boom')));
            expect(await types(handle.stream())).toEqual([
                'start',
                'error',
                'done',
            ]);
        });
    });

    describe('inspect and report', () => {
        test('inspect: the value, the raw body behind it, and where it came from', async () => {
            const { handle } = subject(() => ({ n: 1 }));
            const seen = await handle.inspect();
            expect(seen).toEqual({
                data: { n: 1 },
                findings: [],
                status: 200,
                error: null,
                source: 'live',
            });
            expect(seen.raw).toEqual({ n: 1 });
            // Unredacted, so it must not ride along when the wrapper is logged or spread.
            expect(Object.keys(seen)).not.toContain('raw');
        });

        test('report: the inspection plus the run', async () => {
            const { handle } = subject(() => 'V');
            const report = await handle.report();
            expect(report).toEqual({
                data: 'V',
                findings: [],
                status: 200,
                error: null,
                source: 'live',
                attempts: 1,
                timing: { elapsed: expect.any(Number) },
                config: handle.__config,
                cache: 'disabled',
            });
            expect(report.raw).toBe('V');
        });

        test('a failure keeps its status', async () => {
            const { handle } = subject(
                fail(new StitchError('down', { status: 503 })),
            );
            const seen = await handle.report();
            expect(seen).toMatchObject({
                data: null,
                status: 503,
                attempts: 1,
            });
            expect(seen.raw).toBeNull();
        });

        test('`redact` applies to raw', async () => {
            const { handle } = subject(() => ({ password: 'hunter2', n: 1 }));
            const seen = await handle.inspect({}, { redact: true });
            expect(seen.raw).toEqual({ password: 'REDACTED', n: 1 });
            expect(seen.data).toEqual({ password: 'hunter2', n: 1 });
        });
    });
});

// Real stitch only: a stub is handed its redacted config, it does not redact one.
test('a handle bound after secrets.register redacts by the names known then', async () => {
    const s = stitch({
        url: 'https://api.test/x?lateBoundName=hunter2',
        adapter: async () => ({ status: 200, headers: {}, body: null }),
        trace: false,
    });
    secrets.register('lateBoundName');
    const bound = s.with({ query: { a: 1 } });
    expect(bound.__config.url).not.toContain('hunter2');
    const { config } = await bound.report();
    expect(config.url).not.toContain('hunter2');
    expect(config).toEqual(bound.__config);
});

// Not run against the stub: it has no cache, only the no-op operations checked above.
describe('a real cache (real stitch only)', () => {
    test('a bound handle names, reads and evicts the entry its merged input makes', async () => {
        let runs = 0;
        const s = stitch({
            url: 'https://api.test/x',
            adapter: async () => {
                runs += 1;
                return { status: 200, headers: {}, body: runs };
            },
            trace: false,
            cache: '1m',
        });
        const bound = s.with({ query: { a: 1 } });
        const merged = { query: { a: 1, b: 2 } };
        expect(await bound.cache.keyOf({ query: { b: 2 } })).toBe(
            await s.cache.keyOf(merged),
        );
        expect(await s(merged)).toBe(1);
        expect(await bound({ query: { b: 2 } })).toBe(1);
        await bound.invalidate({ query: { b: 2 } });
        expect(await s(merged)).toBe(2);
        await bound.cache.invalidate();
        expect(await s(merged)).toBe(3);
    });
});

// What the query bindings read to key a call. Not public API: hidden, and digested by its readers.
describe('the hidden key accessors', () => {
    interface Keyed {
        __principal?: string;
        __inputOf?: (input?: StitchInput) => StitchInput;
    }
    const keyed = (s: unknown): Keyed => s as Keyed;
    const cfg = { url: 'https://api.test/x' };

    test('__principal is what seam.as() bound, through .with()', () => {
        const member = seam().as('ada').stitch(cfg);
        expect(keyed(member).__principal).toBe('ada');
        expect(keyed(member.with({ query: { a: 1 } })).__principal).toBe('ada');
        expect(keyed(stitch(cfg)).__principal).toBeUndefined();
        expect(keyed(seam().stitch(cfg)).__principal).toBeUndefined();
    });

    test.each([
        ['a stitch', () => stitch<unknown>(cfg)],
        ['a stub', () => stubStitch(() => 'V')],
    ])('__inputOf merges as a run of %s does', (_name, make) => {
        expect(keyed(make()).__inputOf).toBeUndefined();
        const bound = make()
            .with({ query: { a: 1, b: 1 } })
            .with({ params: { id: '1' } });
        expect(keyed(bound).__inputOf?.({ query: { b: 2 } })).toMatchObject({
            query: { a: 1, b: 2 },
            params: { id: '1' },
        });
    });

    test('neither is enumerable', () => {
        const bound = seam()
            .as('ada')
            .stitch(cfg)
            .with({ query: { a: 1 } });
        expect(Object.keys(bound).join()).not.toMatch(/__principal|__inputOf/);
        expect(JSON.stringify(bound.__config)).not.toContain('ada');
    });
});
