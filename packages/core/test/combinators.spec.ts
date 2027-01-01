// stitchapi/pipe — the parallel combinators all / any / race. Covers the result shapes, fail-fast /
// first-success / first-settle semantics, AUTO-CANCELLATION of members that can no longer affect the
// result (a blocker member observes its `req.signal`), and the sibling-child-run fan that a trace
// draws. The decider in each cancel test is delayed a beat so the blocker has attached its abort
// listener before the result is known (deterministic, not a race).
import { stitch } from '../src';
import type { StitchEvent, TraceContext, TraceSink } from '../src';
import { all, any, race } from '../src/pipe';
import type { Composable, Member } from '../src/pipe';
import { stream } from '../src/stream';

interface Res {
    status: number;
    headers: Record<string, string>;
    body: unknown;
}

// Resolve immediately to `body` (HTTP 200).
const ok = (body: unknown) =>
    stitch({
        name: 'ok',
        baseUrl: 'http://x',
        path: '/ok',
        adapter: async (): Promise<Res> => ({ status: 200, headers: {}, body }),
    });

// Resolve `body` after `ms` (HTTP 200).
const okAfter = (ms: number, body: unknown) =>
    stitch({
        name: 'ok',
        baseUrl: 'http://x',
        path: '/ok',
        adapter: (): Promise<Res> =>
            new Promise((res) => {
                setTimeout(() => {
                    res({ status: 200, headers: {}, body });
                }, ms);
            }),
    });

// Fail immediately with a non-retryable 400 → a `StitchError` with `.status` 400.
const boom = () =>
    stitch({
        name: 'boom',
        baseUrl: 'http://x',
        path: '/boom',
        adapter: async (): Promise<Res> => ({
            status: 400,
            headers: {},
            body: { e: 'x' },
        }),
    });

// Fail with a 400 after `ms`.
const boomAfter = (ms: number) =>
    stitch({
        name: 'boom',
        baseUrl: 'http://x',
        path: '/boom',
        adapter: (): Promise<Res> =>
            new Promise((res) => {
                setTimeout(() => {
                    res({ status: 400, headers: {}, body: { e: 'x' } });
                }, ms);
            }),
    });

// Never settles on its own — only when its request is aborted. Records the abort.
function blocker() {
    let aborted = false;
    const s = stitch({
        name: 'blocker',
        baseUrl: 'http://x',
        path: '/b',
        adapter: (req): Promise<Res> =>
            new Promise<Res>((_resolve, reject) => {
                const onAbort = () => {
                    aborted = true;
                    reject(new Error('aborted'));
                };
                if (req.signal?.aborted) onAbort();
                else req.signal?.addEventListener('abort', onAbort);
            }),
    });
    return { s, aborted: () => aborted };
}

function capturingSink(): {
    sink: TraceSink;
    seen: { ev: StitchEvent; ctx: TraceContext }[];
} {
    const seen: { ev: StitchEvent; ctx: TraceContext }[] = [];
    return {
        seen,
        sink: { handle: (ev, ctx) => void seen.push({ ev, ctx: { ...ctx } }) },
    };
}

test('all: resolves to a typed named object when every member succeeds', async () => {
    await expect(all({ a: ok({ n: 1 }), b: ok({ n: 2 }) })()).resolves.toEqual({
        a: { n: 1 },
        b: { n: 2 },
    });
});

test('all (array form): resolves to a positional tuple, in order', async () => {
    await expect(all([ok({ n: 1 }), ok({ n: 2 })])()).resolves.toEqual([
        { n: 1 },
        { n: 2 },
    ]);
});

test('all (argument-list form): bare members resolve to a positional tuple, in order', async () => {
    await expect(all(ok({ n: 1 }), ok({ n: 2 }))()).resolves.toEqual([
        { n: 1 },
        { n: 2 },
    ]);
});

test('all (argument-list form): a single bare member is a one-element tuple, not a bag', async () => {
    await expect(all(ok({ n: 1 }))()).resolves.toEqual([{ n: 1 }]);
});

test('all (array form): fail-fast — the first failure rejects and aborts the rest', async () => {
    const slow = blocker();
    await expect(all([boomAfter(10), slow.s])()).rejects.toMatchObject({
        status: 400,
    });
    expect(slow.aborted()).toBe(true);
});

test('all: fail-fast — the first failure rejects and aborts the rest', async () => {
    const slow = blocker();
    await expect(
        all({ bad: boomAfter(10), slow: slow.s })(),
    ).rejects.toMatchObject({ status: 400 });
    expect(slow.aborted()).toBe(true); // sibling auto-cancelled
});

test('any: resolves with the first success and cancels the losers', async () => {
    const slow = blocker();
    await expect(any([slow.s, okAfter(10, { ok: true })])()).resolves.toEqual({
        ok: true,
    });
    expect(slow.aborted()).toBe(true);
});

test('any: rejects with an AggregateError when every member fails', async () => {
    await expect(any([boom(), boom()])()).rejects.toBeInstanceOf(
        AggregateError,
    );
});

test('any (argument-list form): bare members behave like the array form', async () => {
    const slow = blocker();
    await expect(any(slow.s, okAfter(10, { ok: true }))()).resolves.toEqual({
        ok: true,
    });
    expect(slow.aborted()).toBe(true);
});

test('race (argument-list form): bare members behave like the array form', async () => {
    const slow = blocker();
    await expect(race(boomAfter(10), slow.s)()).rejects.toMatchObject({
        status: 400,
    });
    expect(slow.aborted()).toBe(true);
});

test('race: the first to settle wins — even a fast failure — and cancels the rest', async () => {
    const slow = blocker();
    await expect(race([boomAfter(10), slow.s])()).rejects.toMatchObject({
        status: 400,
    });
    expect(slow.aborted()).toBe(true);
});

test('all: members run as sibling child runs of one parent (trace fan)', async () => {
    const { sink, seen } = capturingSink();
    const mk = (name: string) =>
        stitch({
            name,
            baseUrl: 'http://x',
            path: `/${name}`,
            trace: sink,
            adapter: async (): Promise<Res> => ({
                status: 200,
                headers: {},
                body: {},
            }),
        });

    await all({ a: mk('a'), b: mk('b') })();

    const start = (name: string) =>
        seen.find((s) => s.ctx.name === name && s.ev.type === 'start')!;
    const a = start('a');
    const b = start('b');
    expect(a.ctx.parentSpanId).toBeDefined();
    expect(a.ctx.parentSpanId).toBe(b.ctx.parentSpanId); // same parent — the group run
    expect(a.ctx.traceId).toBe(b.ctx.traceId); // one trace tree
});

// A caller's signal that knows how many listeners it holds.
const counted = (signal = new AbortController().signal) => {
    const listening = new Set<EventListener>();
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    // A listener bound to a `signal` option is dropped when that one aborts.
    signal.addEventListener = ((
        type: string,
        fn: EventListener,
        opts?: AddEventListenerOptions,
    ) => {
        listening.add(fn);
        opts?.signal?.addEventListener('abort', () => listening.delete(fn));
        add(type, fn, opts);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, fn: EventListener) => {
        listening.delete(fn);
        remove(type, fn);
    }) as typeof signal.removeEventListener;
    return { signal, listening: () => listening.size };
};

// A long-lived signal shared by many calls (a page's, a server's shutdown) must not collect a
// listener per call, however the group ends.
describe('the caller signal keeps no listener once the group has settled', () => {
    test.each([
        ['all', () => all({ a: ok(1), b: ok(2) })],
        ['all (array form)', () => all([ok(1), ok(2)])],
        ['any', () => any([ok(1), ok(2)])],
        ['race', () => race([ok(1), ok(2)])],
    ])('%s: when it succeeds', async (_name, make) => {
        const c = counted();
        await make()({ signal: c.signal });
        expect(c.listening()).toBe(0);
    });

    test('all: when a member fails', async () => {
        const c = counted();
        await expect(
            all([boom(), ok(1)])({ signal: c.signal }),
        ).rejects.toThrow();
        expect(c.listening()).toBe(0);
    });
});

// A group settles once, and its members may still fail after that. None of those failures is the
// caller's to handle, whatever the member is.
describe('no member leaves an unhandled rejection', () => {
    const late = () =>
        new Promise<never>((_resolve, reject) => {
            setTimeout(() => {
                reject(new Error('late'));
            }, 5);
        });
    const pause = (ms: number) =>
        new Promise<void>((resolve) => {
            setTimeout(resolve, ms);
        });
    // Sends one line, stays open for a while, then breaks off.
    const brokenBody = () => {
        let sent = false;
        return new ReadableStream<Uint8Array>({
            async pull(controller) {
                if (sent) await late();
                sent = true;
                controller.enqueue(new TextEncoder().encode('a\n'));
            },
        });
    };
    // A member typed by its brand alone, as a hand-written one is.
    const branded = (run?: () => Promise<unknown>) =>
        Object.assign(async () => undefined, {
            __composable: true as const,
            ...(run && { __runWith: run }),
        });
    const members: Record<string, () => Member> = {
        'a stitch': () => blocker().s,
        'a stitch that ignores the signal': () =>
            stitch({ url: 'http://x/late', adapter: late }),
        'a stream': () =>
            stream({
                url: 'http://x/stream',
                stream: 'lines',
                adapter: async () => ({
                    status: 200,
                    headers: {},
                    body: brokenBody(),
                }),
            }),
        'a nested group': () => all([blocker().s, boomAfter(2)]),
        'a plain function': () => branded(),
        'a function that throws at once': () =>
            branded(() => {
                throw new Error('at once');
            }),
        'a function that rejects late': () => branded(late),
    };
    type Group = (m: Member[]) => Composable<unknown>;
    const groups: Record<string, Group> = {
        all: (m) => all(m),
        any: (m) => any(m),
        race: (m) => race(m),
    };
    // What happens around the group's own decision.
    const deciders: (() => Member)[] = [
        () => ok(1),
        boom,
        () => okAfter(2, 1),
        () => blocker().s,
    ];
    const aborts = ['before', 'at once', 'during', 'after'] as const;

    test.each(
        Object.keys(groups).flatMap((group) =>
            Object.keys(members).map((member) => [group, member] as const),
        ),
    )('%s with %s', async (group, member) => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            const cases = aborts.flatMap((when) =>
                deciders.flatMap((decider) =>
                    [false, true].map((memberFirst) => ({
                        when,
                        decider,
                        memberFirst,
                    })),
                ),
            );
            const held = await Promise.all(
                cases.map(async ({ when, decider, memberFirst }) => {
                    const ctrl = new AbortController();
                    const c = counted(ctrl.signal);
                    const odd = members[member]!();
                    const pair = memberFirst
                        ? [odd, decider()]
                        : [decider(), odd];
                    if (when === 'before') ctrl.abort();
                    const run = groups[group]!(pair)({
                        signal: c.signal,
                    }).catch(() => undefined);
                    if (when === 'at once') ctrl.abort();
                    if (when === 'during') {
                        await pause(1);
                        ctrl.abort();
                    }
                    // Nothing else ends a group in which every member waits.
                    const stop = setTimeout(() => {
                        ctrl.abort();
                    }, 20);
                    await run;
                    clearTimeout(stop);
                    const left = c.listening();
                    ctrl.abort();
                    return left;
                }),
            );
            await pause(20);
            expect(unhandled).toEqual([]);
            expect(held.every((n) => n === 0)).toBe(true);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });
});
