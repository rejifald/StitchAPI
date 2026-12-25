// rnStreamAdapter: streaming requests read XMLHttpRequest.responseText incrementally
// and surface it as a ReadableStream<Uint8Array> (the same shape fetchAdapter hands
// back, which core's sse/stream decoders consume); unary requests delegate.
import { rnStreamAdapter } from '../src/adapter';
import type { RnStreamingXhr, RnStreamingXhrCtor } from '../src/adapter';

import type { Adapter, AdapterRequest } from 'stitchapi';
import { describe, expect, test } from 'vitest';

// A fake XMLHttpRequest the test drives by hand: emit headers, push response-text
// slices, then complete — mirroring how RN populates `responseText` as bytes land.
class FakeStreamingXhr implements RnStreamingXhr {
    responseType = '';
    readyState = 0;
    status = 0;
    responseText = '';
    onreadystatechange: (() => void) | null = null;
    onprogress: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    sentBody: string | null = null;
    aborted = false;
    private resHeaders = 'content-type: text/event-stream\r\n';

    open(): void {
        this.readyState = 1;
    }
    setRequestHeader(): void {}
    getAllResponseHeaders(): string {
        return this.resHeaders;
    }
    send(body?: string | null): void {
        this.sentBody = body ?? null;
    }
    abort(): void {
        this.aborted = true;
        this.onabort?.();
    }

    // --- test drivers ---
    emitHeaders(status = 200, headers?: string): void {
        this.status = status;
        if (headers !== undefined) this.resHeaders = headers;
        this.readyState = 2;
        this.onreadystatechange?.();
    }
    push(chunk: string): void {
        this.responseText += chunk;
        this.readyState = 3;
        this.onprogress?.();
        this.onreadystatechange?.();
    }
    complete(): void {
        this.readyState = 4;
        this.onload?.();
    }
}

// A constructor that hands back a preexisting instance, so the test keeps a handle
// on the XHR `rnStreamAdapter` creates internally.
function ctorReturning(instance: RnStreamingXhr): RnStreamingXhrCtor {
    return function FakeCtor(this: unknown) {
        return instance;
    } as unknown as RnStreamingXhrCtor;
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let out = '';
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
}

const streamReq = (over: Partial<AdapterRequest> = {}): AdapterRequest => ({
    url: 'https://api.test/events',
    method: 'GET',
    headers: {},
    stream: true,
    ...over,
});

describe('rnStreamAdapter — streaming branch', () => {
    test('surfaces incremental responseText as an ordered ReadableStream', async () => {
        const xhr = new FakeStreamingXhr();
        const adapter = rnStreamAdapter({ XHR: ctorReturning(xhr) });

        const resP = adapter(streamReq());
        xhr.emitHeaders();
        const res = await resP;

        expect(res.body).toBeInstanceOf(ReadableStream);
        xhr.push('data: a\n\n');
        xhr.push('data: b\n\n');
        xhr.complete();

        expect(await drain(res.body as ReadableStream<Uint8Array>)).toBe(
            'data: a\n\ndata: b\n\n',
        );
    });

    test('resolves the response at HEADERS_RECEIVED, before the body completes', async () => {
        const xhr = new FakeStreamingXhr();
        const adapter = rnStreamAdapter({ XHR: ctorReturning(xhr) });

        const resP = adapter(streamReq());
        xhr.emitHeaders(
            201,
            'x-trace: 7\r\ncontent-type: text/event-stream\r\n',
        );
        const res = await resP; // resolved though no body bytes have arrived yet

        expect(res.status).toBe(201);
        expect(res.headers['x-trace']).toBe('7');
        expect(res.url).toBe('https://api.test/events');

        xhr.push('data: late\n\n');
        xhr.complete();
        expect(await drain(res.body as ReadableStream<Uint8Array>)).toBe(
            'data: late\n\n',
        );
    });

    test('reassembles a frame split across chunk boundaries', async () => {
        const xhr = new FakeStreamingXhr();
        const adapter = rnStreamAdapter({ XHR: ctorReturning(xhr) });
        const resP = adapter(streamReq());
        xhr.emitHeaders();
        const res = await resP;

        xhr.push('data: hel');
        xhr.push('lo\n\n');
        xhr.complete();
        expect(await drain(res.body as ReadableStream<Uint8Array>)).toBe(
            'data: hello\n\n',
        );
    });

    test('does not split a surrogate pair across chunks', async () => {
        const xhr = new FakeStreamingXhr();
        const adapter = rnStreamAdapter({ XHR: ctorReturning(xhr) });
        const resP = adapter(streamReq());
        xhr.emitHeaders();
        const res = await resP;

        // '😀' is 😀 — push the halves in separate chunks.
        xhr.push('x\uD83D');
        xhr.push('\uDE00y');
        xhr.complete();
        expect(await drain(res.body as ReadableStream<Uint8Array>)).toBe(
            'x😀y',
        );
    });

    test('JSON-encodes a non-string POST body for a streaming request', async () => {
        const xhr = new FakeStreamingXhr();
        const adapter = rnStreamAdapter({ XHR: ctorReturning(xhr) });
        const resP = adapter(
            streamReq({ method: 'POST', body: { prompt: 'hi' } }),
        );
        xhr.emitHeaders();
        await resP;
        xhr.complete();
        expect(xhr.sentBody).toBe('{"prompt":"hi"}');
    });

    test('rejects when the request is already aborted', async () => {
        const xhr = new FakeStreamingXhr();
        const adapter = rnStreamAdapter({ XHR: ctorReturning(xhr) });
        const ac = new AbortController();
        ac.abort();
        await expect(adapter(streamReq({ signal: ac.signal }))).rejects.toThrow(
            /abort/i,
        );
    });
});

// Real XHR semantics, as in the WHATWG spec and React Native's XMLHttpRequest.js:
// every ending moves to DONE and fires `readystatechange` BEFORE its own event, a
// throwing handler is reported instead of reaching the code that caused the event,
// and `abort()` fires nothing before send() or after DONE.
class RealXhr extends FakeStreamingXhr {
    sendCalls = 0;
    abortCalls = 0;
    thrown: unknown[] = [];
    override send(body?: string | null): void {
        this.sendCalls += 1;
        super.send(body);
    }
    override abort(): void {
        this.abortCalls += 1;
        if (this.sendCalls === 0 || this.readyState === 4) return;
        this.status = 0;
        this.responseText = '';
        this.done(this.onabort);
    }
    done(event: (() => void) | null): void {
        this.readyState = 4;
        for (const handler of [this.onreadystatechange, event]) {
            try {
                handler?.();
            } catch (err) {
                this.thrown.push(err);
            }
        }
    }
}

describe.each([
    ['abort event only', FakeStreamingXhr],
    ['real XHR event order', RealXhr],
])('rnStreamAdapter — abort (%s)', (_name, Xhr) => {
    const start = (signal: AbortSignal) =>
        rnStreamAdapter({ XHR: ctorReturning(new Xhr()) })(
            streamReq({ signal }),
        );

    test('rejects with the reason of a mid-flight abort', async () => {
        const ac = new AbortController();
        const reason = new Error('user navigated away');
        const p = start(ac.signal);
        ac.abort(reason);
        await expect(p).rejects.toBe(reason);
    });

    test('errors the body stream with the reason after the headers', async () => {
        const xhr = new Xhr();
        const ac = new AbortController();
        const reason = new Error('user navigated away');
        const resP = rnStreamAdapter({ XHR: ctorReturning(xhr) })(
            streamReq({ signal: ac.signal }),
        );
        xhr.emitHeaders();
        const res = await resP;
        ac.abort(reason);
        await expect(
            drain(res.body as ReadableStream<Uint8Array>),
        ).rejects.toBe(reason);
    });

    test('rejects with an AbortError when no reason was given', async () => {
        const ac = new AbortController();
        const p = start(ac.signal);
        ac.abort();
        await expect(p).rejects.toMatchObject({ name: 'AbortError' });
        await expect(start(AbortSignal.abort())).rejects.toMatchObject({
            name: 'AbortError',
        });
    });
});

test('rnStreamAdapter never sends an already aborted request', async () => {
    const xhr = new RealXhr();
    const reason = new Error('user navigated away');
    const p = rnStreamAdapter({ XHR: ctorReturning(xhr) })(
        streamReq({ signal: AbortSignal.abort(reason) }),
    );
    expect(xhr.sendCalls).toBe(0);
    await expect(p).rejects.toBe(reason);
});

// How each platform reports a failed request: the spec resets the status and the
// text; React Native keeps the status and puts the error message in `responseText`.
describe.each([
    ['spec', (xhr: RealXhr) => ((xhr.status = 0), (xhr.responseText = ''))],
    ['React Native', (xhr: RealXhr) => (xhr.responseText = 'connection lost')],
])('rnStreamAdapter — a failed request (%s)', (_platform, reset) => {
    const start = () => {
        const xhr = new RealXhr();
        const res = rnStreamAdapter({ XHR: ctorReturning(xhr) })(streamReq());
        const fail = (event: 'onerror' | 'ontimeout') => {
            reset(xhr);
            xhr.done(xhr[event]);
        };
        return { xhr, res, fail };
    };

    test('rejects before the headers', async () => {
        const { res, fail } = start();
        fail('onerror');
        await expect(res).rejects.toThrow('rnStreamAdapter: network error');
    });

    test.each(['onerror', 'ontimeout'] as const)(
        'errors the body stream after the headers (%s)',
        async (event) => {
            const { xhr, res, fail } = start();
            xhr.emitHeaders();
            const { body } = await res;
            xhr.push('data: a\n\n');
            fail(event);
            await expect(
                drain(body as ReadableStream<Uint8Array>),
            ).rejects.toThrow('rnStreamAdapter: network error');
        },
    );
});

describe('rnStreamAdapter — a finished request', () => {
    const start = async () => {
        const xhr = new RealXhr();
        const ac = new AbortController();
        const resP = rnStreamAdapter({ XHR: ctorReturning(xhr) })(
            streamReq({ signal: ac.signal }),
        );
        xhr.emitHeaders();
        const body = (await resP).body as ReadableStream<Uint8Array>;
        xhr.push('data: a\n\n');
        return { xhr, ac, body };
    };

    test.each([
        ['with load', (xhr: RealXhr) => xhr.onload],
        ['with readystatechange alone', () => null],
    ])('closes the body stream %s', async (_name, event) => {
        const { xhr, body } = await start();
        xhr.done(event(xhr));
        expect(await drain(body)).toBe('data: a\n\n');
        expect(xhr.thrown).toEqual([]);
    });

    test('fails a status-0 request that only fires readystatechange', async () => {
        const { xhr, body } = await start();
        xhr.status = 0;
        xhr.done(null);
        await expect(drain(body)).rejects.toThrow('network error');
    });

    test('a cancelled reader ends quietly and aborts once', async () => {
        const { xhr, ac, body } = await start();
        await body.cancel();
        ac.abort();
        expect(xhr.thrown).toEqual([]);
        expect(xhr.abortCalls).toBe(1);
    });
});

describe('rnStreamAdapter — unary branch', () => {
    test('delegates non-streaming requests to the unary adapter', async () => {
        const seen: AdapterRequest[] = [];
        const unary: Adapter = async (req) => {
            seen.push(req);
            return { status: 200, headers: {}, body: { ok: true } };
        };
        const adapter = rnStreamAdapter({ unary });

        const res = await adapter({
            url: 'https://api.test/u',
            method: 'GET',
            headers: {},
        });

        expect(res.body).toEqual({ ok: true });
        expect(seen).toHaveLength(1);
    });
});
