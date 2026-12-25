// What one run may cost and how it ends: a response reports a bounded number of findings, a validator
// that rejects always fails the run, a feed can be read without being kept, and a run that is
// abandoned lets go of its body and tells its trace sink that it is over.
import { drift, stitch } from '../src';
import type { StitchEvent, TraceSink } from '../src';
import { otlp } from '../src/otlp';
import type { OtelSpan } from '../src/otlp';
import { sse } from '../src/sse';
import { stream } from '../src/stream';
import type { Adapter, AdapterRequest } from '../src/types';
import {
    collectEvents,
    streamAdapter,
    streamOf,
    streamThenError,
} from './support/streams';

import { z } from 'zod';

const answers =
    (body: unknown): Adapter =>
    () =>
        Promise.resolve({ status: 200, headers: {}, body });

const url = 'https://x.test/r';

describe('findings per response', () => {
    const wide = (n: number): Record<string, number> =>
        Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));

    test('up to 100 are reported one by one', async () => {
        const s = stitch({
            url,
            output: drift(z.object({})),
            adapter: answers(wide(100)),
        });
        const { drifts, done } = await collectEvents(s.stream());
        expect(drifts.map((d) => d.path)).toEqual(Object.keys(wide(100)));
        expect(done?.ok).toBe(true);
    });

    test('past 100 one more finding counts the rest', async () => {
        const s = stitch({
            url,
            output: drift(z.object({})),
            adapter: answers(wide(5000)),
        });
        const { drifts, done } = await collectEvents(s.stream());
        expect(drifts).toHaveLength(101);
        expect(drifts[100]).toEqual({
            level: 'info',
            path: '',
            change: 'undeclared',
            detail: '4900 more findings',
        });
        expect(done?.ok).toBe(true);
    });

    test('it carries the most serious level among the rest', async () => {
        const s = stitch({
            url,
            output: drift(z.object({ late: z.coerce.number() })),
            adapter: answers({ ...wide(150), late: '7' }),
        });
        const { drifts } = await collectEvents(s.stream());
        expect(drifts.at(-1)).toMatchObject({
            level: 'warn',
            change: 'coerced',
            detail: '51 more findings',
        });
    });

    test('an `info` among the rest outranks a `verbose` before it', async () => {
        const defaulted = z.object(
            Object.fromEntries(
                Object.keys(wide(150)).map((k) => [k, z.number().default(0)]),
            ),
        );
        const s = stitch({
            url,
            output: drift(z.object({ one: defaulted, two: z.object({}) })),
            adapter: answers({ one: {}, two: wide(50) }),
        });
        const { drifts } = await collectEvents(s.stream());
        expect(drifts.at(-1)).toMatchObject({
            level: 'info',
            change: 'undeclared',
            detail: '100 more findings',
        });
    });

    test('a contract violation of any size fails the run', async () => {
        const s = stitch({
            url,
            output: z.array(z.number()),
            adapter: answers(Array<string>(500).fill('x')),
        });
        const { drifts, done } = await collectEvents(s.stream());
        expect(drifts).toHaveLength(101);
        expect(drifts.every((d) => d.level === 'error')).toBe(true);
        expect(done?.ok).toBe(false);
    });
});

describe('a validator that rejects without naming an issue', () => {
    const rejects = {
        validate: () => Promise.resolve({ ok: false as const, issues: [] }),
    };

    test('fails a buffered call', async () => {
        const s = stitch({ url, output: rejects, adapter: answers({ a: 1 }) });
        await expect(s()).rejects.toThrow(/contract/i);
        const { drifts } = await collectEvents(s.stream());
        expect(drifts).toEqual([
            {
                level: 'error',
                path: '',
                change: 'invalid',
                detail: 'validation failed',
            },
        ]);
    });

    test('fails a stream before the value is delivered', async () => {
        const s = stream({
            url,
            stream: 'lines',
            output: rejects,
            adapter: streamAdapter(streamOf(['a\nb\n'])),
        });
        const out = await collectEvents(s.stream());
        expect(out.deltas).toEqual([]);
        expect(out.done?.ok).toBe(false);
    });
});

describe('`stream.retain`', () => {
    const lines = (retain?: boolean) =>
        stream({
            url,
            stream:
                retain === undefined
                    ? { decode: 'lines' }
                    : { decode: 'lines', retain },
            adapter: streamAdapter(streamOf(['a\nb\n'])),
        });

    test.each([undefined, true])(
        '%s: the final result is every chunk',
        async (retain) => {
            const out = await collectEvents(lines(retain).stream());
            expect(out.deltas).toEqual(['a', 'b']);
            expect(out.result).toEqual(['a', 'b']);
        },
    );

    test('false: every chunk is delivered and none is kept', async () => {
        const out = await collectEvents(lines(false).stream());
        expect(out.deltas).toEqual(['a', 'b']);
        expect(out.result).toEqual([]);
        expect(out.done?.ok).toBe(true);
    });

    test('false: a body with no resume point is still not reopened after a delivery', async () => {
        let opens = 0;
        const s = sse({
            url,
            stream: { retain: false },
            sse: { reconnect: { attempts: 3, delay: 1 } },
            adapter: () => {
                opens++;
                return Promise.resolve({
                    status: 200,
                    headers: {},
                    body: streamThenError(['data: a\n\n']),
                });
            },
        });
        const out = await collectEvents(s.stream());
        expect(out.deltas).toHaveLength(1);
        expect(out.done?.ok).toBe(false);
        expect(opens).toBe(1);
    });
});

describe('a resumable stream and its `output` contract', () => {
    test('a value the contract throws on ends the stream; it is not asked for again', async () => {
        const requests: AdapterRequest[] = [];
        const s = sse({
            url,
            sse: { reconnect: { attempts: 3, delay: 1 } },
            output: {
                validate: (v: unknown) => {
                    if (v === 'b') throw new Error('cannot read b');
                    return Promise.resolve({ ok: true as const, value: v });
                },
            },
            adapter: (req) => {
                requests.push(req);
                return Promise.resolve({
                    status: 200,
                    headers: {},
                    body: streamOf(['id: 1\ndata: a\n\nid: 2\ndata: b\n\n']),
                });
            },
        });
        const out = await collectEvents(s.stream());
        expect(out.deltas).toEqual([{ id: '1', data: 'a' }]);
        expect(out.error?.message).toMatch(/cannot read b/);
        expect(requests).toHaveLength(1);
    });
});

describe('a run its consumer stops reading', () => {
    const endless = (): { adapter: Adapter; cancelled: () => boolean } => {
        let cancelled = false;
        return {
            cancelled: () => cancelled,
            adapter: streamAdapter(
                new ReadableStream({
                    pull: (c) => {
                        c.enqueue(new TextEncoder().encode('x\n'));
                    },
                    cancel: () => {
                        cancelled = true;
                    },
                }),
            ),
        };
    };
    const readOne = async (
        events: AsyncIterable<StitchEvent>,
    ): Promise<void> => {
        for await (const e of events) if (e.type === 'delta') break;
    };

    test('closes the body', async () => {
        const body = endless();
        const s = stream({ url, stream: 'lines', adapter: body.adapter });
        await readOne(s.stream());
        expect(body.cancelled()).toBe(true);
    });

    test('its trace gets one closing `done`', async () => {
        const seen: StitchEvent[] = [];
        const trace: TraceSink = { handle: (e) => void seen.push(e) };
        const s = stream({
            url,
            stream: 'lines',
            trace,
            adapter: endless().adapter,
        });
        await readOne(s.stream());
        expect(seen.filter((e) => e.type === 'done')).toEqual([
            {
                type: 'done',
                ok: false,
                attempts: 1,
                elapsed: expect.any(Number) as number,
                at: expect.any(Number) as number,
            },
        ]);
        expect(seen.at(-1)?.type).toBe('done');
    });

    test('a run read to its end has one `done`, its own', async () => {
        const seen: StitchEvent[] = [];
        const s = stitch({
            url,
            trace: { handle: (e) => void seen.push(e) },
            adapter: answers(1),
        });
        await s();
        await collectEvents(s.stream());
        expect(seen.filter((e) => e.type === 'done').map((e) => e.ok)).toEqual([
            true,
            true,
        ]);
    });

    test('its span is exported and let go', async () => {
        const spans: OtelSpan[] = [];
        const sink = otlp.sink({
            exporter: { export: (batch) => void spans.push(...batch) },
        });
        const s = stream({
            url,
            stream: 'lines',
            trace: sink,
            adapter: endless().adapter,
        });
        await readOne(s.stream());
        expect(spans.map((x) => [x.kind, x.status.code])).toEqual([
            ['INTERNAL', 'UNSET'],
            ['CLIENT', 'UNSET'],
        ]);
        const open = Object.getOwnPropertyDescriptor(
            sink,
            Symbol.for('stitch.otlp.openSpans'),
        )?.value as Map<string, unknown>;
        expect(open.size).toBe(0);
    });
});

describe('runs an OTLP sink holds open', () => {
    test('past 10 000 the oldest is exported, saying why', () => {
        const batches: OtelSpan[][] = [];
        const sink = otlp.sink({
            exporter: { export: (batch) => void batches.push(batch) },
        });
        const start = (i: number): void => {
            sink.handle(
                {
                    type: 'start',
                    name: 'feed',
                    method: 'GET',
                    url,
                    at: i,
                } as StitchEvent,
                { name: 'feed', spanId: `run-${i}`, traceId: 't' },
            );
        };
        for (let i = 0; i < 10_000; i++) start(i);
        expect(batches).toEqual([]);
        start(10_000);
        expect(batches).toHaveLength(1);
        expect(batches[0]?.[0]).toMatchObject({
            spanId: 'run-0',
            status: { code: 'ERROR', message: 'over 10000 open runs' },
        });
    });
});
