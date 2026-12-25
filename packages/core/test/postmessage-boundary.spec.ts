// What a `postmessage` channel does at its two edges in time and size: a schema's PARSED value is what
// crosses (as for every other `input`/`output`), a responder that has been withdrawn answers nothing
// more, and an `events` subscription ends with its consumer and holds a bounded number of messages.
import {
    type MessageTransport,
    type PostMessageChannel,
    channel,
} from '../src/postmessage';
import { collectEvents } from './support/streams';

import { z } from 'zod';

type Handler = (data: unknown, origin: string) => void;

// One channel, and the peer's side of its transport driven by hand: `deliver` is synchronous, so a
// test decides exactly what is waiting when.
function peer(): {
    ch: PostMessageChannel;
    posted: { type: string; id: string; payload: unknown }[];
    deliver: (type: string, payload: unknown, id?: string) => void;
    deliverRaw: (message: unknown) => void;
} {
    const handlers = new Set<Handler>();
    const posted: { type: string; id: string; payload: unknown }[] = [];
    const transport: MessageTransport = {
        post: (message) => void posted.push(message as (typeof posted)[number]),
        subscribe: (handler) => {
            handlers.add(handler);
            return () => handlers.delete(handler);
        },
    };
    return {
        ch: channel.private(transport),
        posted,
        deliver: (type, payload, id) => {
            for (const h of handlers) h({ type, id, payload }, '');
        },
        deliverRaw: (message) => {
            for (const h of handlers) h(message, '');
        },
    };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

const deferred = <T = void>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
};

describe('respond — the parsed value crosses', () => {
    test('the handler gets the parsed payload: coerced, defaulted, stripped', async () => {
        const p = peer();
        const got: unknown[] = [];
        p.ch.respond('sum', (v: unknown) => void got.push(v), {
            input: z.object({
                n: z.coerce.number(),
                unit: z.string().default('kg'),
            }),
        });
        p.deliver('sum', { n: '3', note: 'x' }, '1');
        await tick();
        expect(got).toEqual([{ n: 3, unit: 'kg' }]);
        await p.ch.close();
    });

    test('the peer gets the parsed result', async () => {
        const p = peer();
        p.ch.respond('me', () => ({ id: 1, internal: 'x' }), {
            output: z.object({ id: z.number() }),
        });
        p.deliver('me', undefined, '1');
        await tick();
        expect(p.posted.map((m) => m.payload)).toEqual([{ id: 1 }]);
        await p.ch.close();
    });

    test('with no schema both sides pass as they are', async () => {
        const p = peer();
        p.ch.respond('echo', (v: unknown) => v);
        p.deliver('echo', { any: ['thing'] }, '1');
        await tick();
        expect(p.posted.map((m) => m.payload)).toEqual([{ any: ['thing'] }]);
        await p.ch.close();
    });
});

describe('respond — a withdrawn responder answers nothing more', () => {
    // How the application withdraws it, while a step of the answer is still being waited for.
    const withdrawals: [
        string,
        (ch: PostMessageChannel, off: () => void) => unknown,
    ][] = [
        [
            'unregistered',
            (_ch, off) => {
                off();
            },
        ],
        ['replaced', (ch) => ch.respond('q', () => 'second')],
        ['closed', (ch) => ch.close()],
    ];

    test.each(withdrawals)(
        '%s while the payload is validated: the handler does not run',
        async (_name, withdraw) => {
            const p = peer();
            const gate = deferred();
            const handler = vi.fn(() => 'first');
            const off = p.ch.respond('q', handler, {
                input: {
                    validate: async (value: unknown) => {
                        await gate.promise;
                        return { ok: true as const, value };
                    },
                } as never,
            });
            p.deliver('q', 1, '1');
            await withdraw(p.ch, off);
            gate.resolve();
            await tick();
            expect(handler).not.toHaveBeenCalled();
            expect(p.posted).toEqual([]);
            await p.ch.close();
        },
    );

    test.each(withdrawals)(
        '%s while the handler runs: its result is not posted',
        async (_name, withdraw) => {
            const p = peer();
            const gate = deferred<string>();
            const off = p.ch.respond('q', () => gate.promise);
            p.deliver('q', 1, '1');
            await tick();
            await withdraw(p.ch, off);
            gate.resolve('first');
            await tick();
            expect(p.posted).toEqual([]);
            await p.ch.close();
        },
    );
});

describe('events — the subscription ends with its consumer', () => {
    // Deliver one message and say whether a subscription took it: the payload is read when it is
    // queued for a consumer, and not at all when nobody listens.
    const taken = (p: ReturnType<typeof peer>): boolean => {
        let read = false;
        p.deliverRaw({
            type: 't',
            get payload() {
                read = true;
                return 0;
            },
        });
        return read;
    };

    test('while it is read it receives', async () => {
        const p = peer();
        const run = p.ch.events('t')();
        const settled = run.then((v) => v);
        await tick();
        expect(taken(p)).toBe(true);
        await p.ch.close();
        await expect(settled).resolves.toEqual([0]);
        expect(taken(p)).toBe(false);
    });

    test('a `break` out of the loop ends it', async () => {
        const p = peer();
        const seen: unknown[] = [];
        const loop = (async () => {
            for await (const e of p.ch.events('t').stream()) {
                if (e.type !== 'delta') continue;
                seen.push(e.chunk);
                break;
            }
        })();
        await tick();
        p.deliver('t', 1);
        await loop;
        expect(seen).toEqual([1]);
        expect(taken(p)).toBe(false);
        await p.ch.close();
    });

    test('a payload off the contract ends it', async () => {
        const p = peer();
        const run = collectEvents(
            p.ch.events('t', { output: z.object({ n: z.number() }) }).stream(),
        );
        await tick();
        p.deliver('t', { bad: true });
        expect((await run).done?.ok).toBe(false);
        expect(taken(p)).toBe(false);
        await p.ch.close();
    });

    test('an abort ends it', async () => {
        const p = peer();
        const ctl = new AbortController();
        const run = collectEvents(
            p.ch.events('t').stream({ signal: ctl.signal }),
        );
        await tick();
        ctl.abort();
        await run;
        expect(taken(p)).toBe(false);
        await p.ch.close();
    });
});

describe('events — how many messages may wait', () => {
    const flood = (p: ReturnType<typeof peer>, n: number): void => {
        for (let i = 1; i <= n; i++) p.deliver('t', i);
    };

    test.each([
        ['the scalar', 3],
        ['the envelope', { messages: 3 }],
    ])(
        'one more than the cap ends it, naming the cap: %s',
        async (_n, buffer) => {
            const p = peer();
            const run = collectEvents(p.ch.events('t', { buffer }).stream());
            await tick();
            flood(p, 5); // the pending read takes the first, three wait, the fifth is one too many
            const out = await run;
            expect(out.error?.message).toMatch(/buffer\.messages cap \(3\)/);
            expect(out.done?.ok).toBe(false);
            await p.ch.close();
        },
    );

    test('up to the cap everything arrives, in order', async () => {
        const p = peer();
        const settled = p.ch
            .events('t', { buffer: 3 })()
            .then((v) => v);
        await tick();
        flood(p, 4);
        await tick();
        flood(p, 3);
        await tick();
        await p.ch.close();
        await expect(settled).resolves.toEqual([1, 2, 3, 4, 1, 2, 3]);
    });

    test('by default 10 000 wait', async () => {
        const p = peer();
        const settled = p.ch
            .events('t')()
            .then((v) => v);
        await tick();
        flood(p, 10_000);
        await tick();
        await p.ch.close();
        await expect(settled).resolves.toHaveLength(10_000);

        const over = peer();
        const run = collectEvents(over.ch.events('t').stream());
        await tick();
        flood(over, 10_002);
        expect((await run).error?.message).toMatch(/cap \(10000\)/);
        await over.ch.close();
    });

    test('`retain: false` delivers each message and keeps none', async () => {
        const p = peer();
        const run = collectEvents(
            p.ch.events('t', { stream: { retain: false } }).stream(),
        );
        await tick();
        flood(p, 3);
        await tick();
        await p.ch.close();
        const out = await run;
        expect(out.deltas).toEqual([1, 2, 3]);
        expect(out.result).toEqual([]);
    });
});
