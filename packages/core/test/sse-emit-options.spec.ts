// `stitchapi/sse-emit`'s frame options are a P12 shorthand over a P20-safe envelope: a bare
// function is the `data` shorthand, the object form must set at least one field, and `{}` is a
// compile error. The `AtLeastOne` narrowing forced the fold's default from a `= {}` parameter
// default to a `?? {}` after the fold, so these assert the RESOLVED value at each spelling —
// a narrowed type is not a changed runtime, and the no-argument path is the one that moved.
import { resolveDelta, resolveError, ssePump } from '../src/sse-emit';
import type { SseEmitOptions, SseFrame } from '../src/sse-emit';

test('no argument still resolves to the empty frame (the default moved, the behaviour did not)', () => {
    expect(resolveDelta()).toEqual({});
    expect(resolveError()).toEqual({});
});

test('undefined resolves to the empty frame — an absent slot is not an error', () => {
    expect(resolveDelta(undefined)).toEqual({});
    expect(resolveError(undefined)).toEqual({});
});

test('the bare function is the `data` shorthand (P12), folded to the envelope', () => {
    const shape = (c: unknown) => String(c);
    expect(resolveDelta(shape)).toEqual({ data: shape });

    const onErr = (e: unknown) => String(e);
    expect(resolveError(onErr)).toEqual({ data: onErr });
});

test('the object form passes through by reference, extra fields intact', () => {
    const data = (c: unknown) => String(c);
    const full = { data, event: 'tick', id: (_: unknown, i: number) => `${i}` };
    expect(resolveDelta(full)).toBe(full);

    const err = { data: (e: unknown) => String(e), event: 'failed' };
    expect(resolveError(err)).toBe(err);
});

test('a single field is enough — AtLeastOne narrows the bag, it does not require all of it', () => {
    expect(resolveDelta({ event: 'tick' })).toEqual({ event: 'tick' });
    expect(resolveError({ event: 'failed' })).toEqual({ event: 'failed' });
});

test('the empty bag is rejected (compile-time, P20)', () => {
    // @ts-expect-error — `{}` sets no field: omit the slot for the default instead
    void resolveDelta({});
    // @ts-expect-error — same for the terminal error frame
    void resolveError({});
    expect(true).toBe(true);
});

// The two capabilities lifted out of @stitchapi/nest into the shared envelope (P16), so all six
// hosts gained them. Asserted on the pump every host drives.
describe('delta frames: index + function-form event', () => {
    const framesOf = async (
        delta: SseEmitOptions['delta'],
        ...chunks: unknown[]
    ): Promise<SseFrame[]> => {
        const pump = ssePump(
            (async function* () {
                await Promise.resolve();
                for (const chunk of chunks)
                    yield { type: 'delta', chunk, at: 0 } as const;
            })(),
            { done: false, ...(delta === undefined ? {} : { delta }) },
        );
        const frames: SseFrame[] = [];
        for (let f = await pump.next(); f; f = await pump.next())
            frames.push(f);
        return frames;
    };

    test('data receives the zero-based frame index', async () => {
        expect(await framesOf((c, i) => `${String(c)}#${i}`, 'a', 'b')).toEqual(
            [{ data: 'a#0' }, { data: 'b#1' }],
        );
    });

    test('a one-argument shaper still works — widening the signature broke nothing', async () => {
        expect(
            await framesOf((c: unknown) => String(c).toUpperCase(), 'a'),
        ).toEqual([{ data: 'A' }]);
    });

    test('event may be a function of the chunk and the index, naming each frame', async () => {
        expect(
            await framesOf(
                {
                    event: (c, i) => `${(c as { kind: string }).kind}-${i}`,
                    data: (c) => (c as { text: string }).text,
                },
                { kind: 'token', text: 'a' },
                { kind: 'usage', text: 'b' },
            ),
        ).toEqual([
            { event: 'token-0', data: 'a' },
            { event: 'usage-1', data: 'b' },
        ]);
    });

    test('a fixed event string labels every frame, and none leaves them unnamed', async () => {
        expect(await framesOf({ event: 'tick' }, 'a', 'b')).toEqual([
            { event: 'tick', data: 'a' },
            { event: 'tick', data: 'b' },
        ]);
        expect(await framesOf(undefined, 'a')).toEqual([{ data: 'a' }]);
    });
});
