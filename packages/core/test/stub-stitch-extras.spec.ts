// Extra behaviours of stubStitch/failStitch (src/test-stub.ts) beyond testing-kit.spec.ts's basics
// (canned value + spy, synthesized stream, fn-of-input, failStitch reject/safe/stream):
//   - .with(partial) merges `partial` UNDER the call input field by field (the call input wins on a
//     shared key), and its calls are recorded on the original stub;
//   - the call spy records .unwrap()/.safe()/.stream() too (not just the callable), and reset()
//     clears it;
//   - opts.events overrides the synthesized stream and nothing else; opts.name/status/config flow onto __config and
//     the synthesized result event;
//   - failStitch({ status, message }) puts the status on the StitchError, safe().error, and the
//     synthesized error event.
import { failStitch, stubStitch } from '../src/test-stub';
import type { StitchEvent, StitchInput } from '../src/types';

const collect = async (
    it: AsyncIterable<StitchEvent>,
): Promise<StitchEvent[]> => {
    const out: StitchEvent[] = [];
    for await (const e of it) out.push(e);
    return out;
};

describe('stubStitch.with', () => {
    test('merges the bound partial UNDER the call input', async () => {
        const echo = stubStitch<StitchInput>((input) => input);
        const bound = echo.with({ params: { a: 1 } });
        // disjoint keys combine…
        await expect(bound({ query: { b: 2 } })).resolves.toEqual({
            params: { a: 1 },
            query: { b: 2 },
            headers: {},
        });
        // …and the call input wins on a shared key.
        await expect(bound({ params: { a: 99 } })).resolves.toEqual({
            params: { a: 99 },
            query: {},
            headers: {},
        });
    });

    test('records a bound call on the original stub, with its merged input', async () => {
        const s = stubStitch('V');
        const bound = s.with({ query: { a: 1 } });
        await bound.with({ params: { id: 1 } })({ query: { b: 2 } });
        await bound.safe();
        await s();
        expect(s.callCount()).toBe(3);
        expect(s.calls()[0]).toMatchObject({
            params: { id: 1 },
            query: { a: 1, b: 2 },
        });
        expect(s.calls()[1]).toMatchObject({ query: { a: 1 } });
        expect(s.calls()[2]).toEqual({});
        s.reset();
        await bound();
        expect(s.callCount()).toBe(1);
    });
});

describe('stubStitch call spy', () => {
    test('records callable / unwrap / safe / stream invocations, and reset clears them', async () => {
        const s = stubStitch('V');
        s();
        await s.unwrap({ params: { id: 1 } });
        await s.safe();
        await collect(s.stream());
        expect(s.callCount()).toBe(4);
        expect(s.calls()[1]).toEqual({ params: { id: 1 } });
        // The optional filter is a predicate over the call input, like mockAdapter's spy.
        expect(s.callCount((i) => i.params !== undefined)).toBe(1);
        s.reset();
        expect(s.callCount()).toBe(0);
        expect(s.calls()).toEqual([]);
    });

    test('counts a call once however its result is consumed', async () => {
        const s = stubStitch('V');
        const r = s();
        await r;
        await r.safe();
        await collect(r.stream());
        expect(s.callCount()).toBe(1);
        await s.inspect();
        await s.report();
        expect(s.callCount()).toBe(3);
        await s.invalidate();
        await s.cache.keyOf();
        expect(s.callCount()).toBe(3);
    });
});

// `.safe()` is the never-throws accessor — that is the whole reason it exists. A function impl
// that throws SYNCHRONOUSLY used to escape it, because `resolve()` evaluated `impl(input)` as an
// ARGUMENT to `Promise.resolve` (no chain to catch it yet). The async twin already resolved
// `{ ok: false }`, and so does the real stitch when its adapter throws synchronously — the stub
// was the odd one out.
describe('stubStitch: a synchronous throw in the impl', () => {
    const boom = () =>
        stubStitch<string>(() => {
            throw new Error('boom');
        });

    test('.safe() resolves { ok: false } instead of throwing', async () => {
        const res = await boom().safe();
        expect(res.ok).toBe(false);
        expect(res.error?.message).toBe('boom');
    });

    test("the call result's .safe() resolves { ok: false } too", async () => {
        const res = await boom()().safe();
        expect(res.ok).toBe(false);
        expect(res.error?.message).toBe('boom');
    });

    test('.unwrap() REJECTS rather than throwing synchronously', async () => {
        const s = boom();
        let p: Promise<string> | undefined;
        expect(() => {
            p = s.unwrap();
        }).not.toThrow();
        await expect(p).rejects.toThrow('boom');
    });

    test('an async rejection behaves identically (the two twins agree)', async () => {
        const s = stubStitch<string>(() => Promise.reject(new Error('boom')));
        const res = await s.safe();
        expect(res.ok).toBe(false);
        expect(res.error?.message).toBe('boom');
    });

    test('.stream() still yields start → error → done', async () => {
        const types = (await collect(boom().stream())).map((e) => e.type);
        expect(types).toEqual(['start', 'error', 'done']);
    });
});

describe('stubStitch options', () => {
    test('opts.events overrides the synthesized stream', async () => {
        const s = stubStitch('ignored', {
            events: () => [
                { type: 'info', topic: 'custom', at: 1 },
                { type: 'done', ok: true, elapsed: 0, attempts: 1, at: 1 },
            ],
        });
        const types = (await collect(s.stream())).map((e) => e.type);
        expect(types).toEqual(['info', 'done']);
    });

    test('opts.events scripts .stream() alone, bound or not: awaiting still gives the value', async () => {
        const seen: StitchInput[] = [];
        const s = stubStitch('V', {
            events: (input) => {
                seen.push(input);
                return [
                    { type: 'done', ok: true, elapsed: 0, attempts: 1, at: 1 },
                ];
            },
        });
        const bound = s.with({ query: { a: 1 } });
        for (const h of [s, bound]) {
            expect(await h()).toBe('V');
            expect(await h.unwrap()).toBe('V');
            expect((await h.inspect()).data).toBe('V');
            expect((await h.report()).data).toBe('V');
        }
        expect(seen).toEqual([]);
        const events = await collect(bound().stream());
        expect(events.map((e) => e.type)).toEqual(['done']);
        expect(seen[0]).toMatchObject({ query: { a: 1 } });
    });

    test('opts.name / status / config flow onto __config and the result event', async () => {
        const s = stubStitch('V', {
            name: 'myStub',
            status: 201,
            config: { baseUrl: 'https://x.test' },
        });
        expect(s.__config.name).toBe('myStub');
        expect(s.__config.baseUrl).toBe('https://x.test');
        const result = (await collect(s.stream())).find(
            (e): e is Extract<StitchEvent, { type: 'result' }> =>
                e.type === 'result',
        );
        expect(result?.status).toBe(201);
    });
});

describe('failStitch with a { status, message } shape', () => {
    test('puts the status on the error, safe().error, and the error event', async () => {
        const f = failStitch({ status: 503, message: 'down' });
        await expect(f.unwrap()).rejects.toMatchObject({
            name: 'StitchError',
            status: 503,
            message: 'down',
        });
        const safe = await f.safe();
        expect(safe.ok).toBe(false);
        expect(safe.error?.status).toBe(503);
        const errEvent = (await collect(f.stream())).find(
            (e): e is Extract<StitchEvent, { type: 'error' }> =>
                e.type === 'error',
        );
        expect(errEvent?.status).toBe(503);
    });
});

// #867: a StitchError from another copy of the package (the CJS build beside the ESM one, or a
// second installed version) is a class of its own, so failStitch's pass-through must not hinge on
// `instanceof`. A fresh module registry stands in for the root's
// copy: its RateLimitError fails `instanceof` here yet must reach `.safe()` as the same instance.
describe('failStitch with a StitchError from another copy of the module', () => {
    test('passes it through unchanged instead of flattening it', async () => {
        vi.resetModules();
        const copy = await import('../src/resilience');
        const foreign = new copy.RateLimitError({
            status: 429,
            retryAfter: 1000,
            response: { status: 429, headers: {}, body: null },
        });
        const { error } = await failStitch(foreign).safe();
        expect(error).toBe(foreign);
        await expect(failStitch(foreign)()).rejects.toBe(foreign);
    });
});
