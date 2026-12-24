// A run read through `ssePump` reaches its trace sink whole. A sink such as OTLP exports on `done`,
// so a run the pump stops reading early must still send its closing events.
import { stitch } from '../src';
import type { Adapter, StitchEvent, TraceSink } from '../src';
import { RUN_INPUT } from '../src/abort';
import { otlp } from '../src/otlp';
import type { OtelSpan } from '../src/otlp';
import { sse } from '../src/sse';
import { ssePump } from '../src/sse-emit';
import { streamAdapter, streamOf } from './support/streams';

const URL = 'https://api.example.test/stream';

function recorder(): { sink: TraceSink; events: StitchEvent[] } {
    const events: StitchEvent[] = [];
    return { events, sink: { handle: (event) => void events.push(event) } };
}

// What closed the run, in order.
const closing = (events: StitchEvent[]): unknown[] =>
    events.flatMap<unknown>((e) =>
        e.type === 'error'
            ? [{ error: e.status }]
            : e.type === 'done'
              ? [{ ok: e.ok }]
              : [],
    );

const failing: Adapter = () =>
    Promise.resolve({ status: 503, headers: {}, body: 'down' });

// Sends `frames`, then stays silent. An abort errors the body, as `fetch` does, unless `deaf`.
function upstream(frames: string[], deaf = false) {
    const encoder = new TextEncoder();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const send = (data: string): void => {
        body.enqueue(encoder.encode(`data: ${data}\n\n`));
    };
    const adapter: Adapter = (req) => {
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                body = controller;
                frames.forEach(send);
            },
        });
        if (!deaf)
            req.signal?.addEventListener('abort', () => {
                body.error(req.signal?.reason);
            });
        return Promise.resolve({ status: 200, headers: {}, body: stream });
    };
    return { adapter, send };
}

describe('ssePump and the trace', () => {
    test.each([
        ['a buffered run', stitch],
        ['a streaming run', sse],
    ])('%s that fails sends one `error` and one `done`', async (_, make) => {
        const { sink, events } = recorder();
        const pump = ssePump(
            make({ url: URL, adapter: failing, trace: sink }).stream(),
        );
        expect((await pump.next())?.event).toBe('stitch-error');
        await pump.release();
        expect(closing(events)).toEqual([{ error: 503 }, { ok: false }]);
    });

    test('a client that leaves while the upstream is silent closes the run once', async () => {
        const { sink, events } = recorder();
        const { adapter } = upstream(['a']);
        const pump = ssePump(sse({ url: URL, adapter, trace: sink }).stream());
        await pump.next();
        const pending = pump.next();
        await pump.release();
        expect(await pending).toBeUndefined();
        expect(closing(events)).toEqual([{ error: undefined }, { ok: false }]);
    });

    test('a client that leaves between two deltas closes the run once', async () => {
        const { sink, events } = recorder();
        const { adapter } = upstream(['a', 'b']);
        const pump = ssePump(sse({ url: URL, adapter, trace: sink }).stream());
        await pump.next();
        await pump.release();
        expect(closing(events)).toEqual([{ error: undefined }, { ok: false }]);
        expect(events.filter((e) => e.type === 'delta')).toHaveLength(1);
    });

    test('a run that has succeeded stays a success', async () => {
        const { sink, events } = recorder();
        const adapter = streamAdapter(streamOf(['data: a\n\n']));
        const pump = ssePump(sse({ url: URL, adapter, trace: sink }).stream());
        while (await pump.next());
        await pump.release();
        expect(closing(events)).toEqual([{ ok: true }]);
    });

    test('an adapter that ignores the signal is let go at its next delta', async () => {
        const { sink, events } = recorder();
        const { adapter, send } = upstream(['a'], true);
        const pump = ssePump(sse({ url: URL, adapter, trace: sink }).stream());
        await pump.next();
        const pending = pump.next();
        const released = pump.release();
        expect(await pending).toBeUndefined(); // the client does not wait for the upstream
        send('b');
        await released;
        expect(closing(events)).toEqual([{ error: undefined }, { ok: false }]);
        expect(events.filter((e) => e.type === 'delta')).toHaveLength(1);
    });

    test('a run that keeps sending after the abort is ended', async () => {
        let sent = 0;
        let cleaned = false;
        const endless = Object.assign(
            (async function* (): AsyncGenerator<StitchEvent> {
                try {
                    for (;;) {
                        await Promise.resolve();
                        yield { type: 'delta', chunk: ++sent, at: 0 };
                    }
                } finally {
                    cleaned = true;
                }
            })(),
            { [RUN_INPUT]: {} },
        );
        const pump = ssePump(endless);
        await pump.next();
        await pump.release();
        expect(cleaned).toBe(true);
        expect(sent).toBe(2);
    });

    test('the OTLP sink exports the span of a failed run', async () => {
        const spans: OtelSpan[] = [];
        const trace = otlp.sink({
            exporter: { export: (batch) => void spans.push(...batch) },
        });
        const pump = ssePump(
            sse({ url: URL, adapter: failing, trace }).stream(),
        );
        while (await pump.next());
        await pump.release();
        const roots = spans.filter((s) => s.parentSpanId === undefined);
        expect(roots).toHaveLength(1);
        expect(roots[0]?.status.code).toBe('ERROR');
    });
});
