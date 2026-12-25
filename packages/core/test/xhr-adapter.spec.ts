// The xhrAdapter (ADR 0005 Decision 9): a browser-only, zero-dep Adapter whose reason to exist
// over fetchAdapter is UPLOAD progress (fetch can't report bytes sent). Driven here by an
// injected fake XMLHttpRequest, since vitest runs in node (no XMLHttpRequest global).
import { stitch, xhrAdapter } from '../src';
import type { AdapterProgress } from '../src/types';
import type { XhrLikeCtor, XhrProgress } from '../src/xhr-adapter';

// A minimal fake XMLHttpRequest: records open/headers/body, then on `send` fires upload
// progress, download progress, and onload with a scripted arraybuffer response.
class FakeXHR {
    static last: FakeXHR | undefined;
    static script: { status: number; headers: string; body: ArrayBuffer } = {
        status: 200,
        headers: 'content-type: application/json\r\n',
        body: new ArrayBuffer(0),
    };

    method = '';
    url = '';
    sent: unknown;
    responseType = '';
    requestHeaders: Record<string, string> = {};
    status = 0;
    response: unknown = null;
    upload = { onprogress: null as ((e: XhrProgress) => void) | null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    onprogress: ((e: XhrProgress) => void) | null = null;

    constructor() {
        FakeXHR.last = this;
    }
    open(method: string, url: string): void {
        this.method = method;
        this.url = url;
    }
    setRequestHeader(name: string, value: string): void {
        this.requestHeaders[name.toLowerCase()] = value;
    }
    getAllResponseHeaders(): string {
        return FakeXHR.script.headers;
    }
    abort(): void {
        this.onabort?.();
    }
    send(body: string | FormData | null): void {
        this.sent = body;
        queueMicrotask(() => {
            this.upload.onprogress?.({
                lengthComputable: true,
                loaded: 5,
                total: 10,
            });
            this.upload.onprogress?.({
                lengthComputable: true,
                loaded: 10,
                total: 10,
            });
            this.onprogress?.({ lengthComputable: true, loaded: 8, total: 16 });
            this.onprogress?.({
                lengthComputable: true,
                loaded: 16,
                total: 16,
            });
            this.status = FakeXHR.script.status;
            this.response = FakeXHR.script.body;
            this.onload?.();
        });
    }
}

const asCtor = FakeXHR as unknown as XhrLikeCtor;
const jsonBody = (obj: unknown): ArrayBuffer =>
    new TextEncoder().encode(JSON.stringify(obj)).buffer;

describe('xhrAdapter (ADR 0005 Decision 9)', () => {
    beforeEach(() => {
        FakeXHR.last = undefined;
    });

    test('reports upload AND download progress, tagged by phase (upload first)', async () => {
        FakeXHR.script = {
            status: 200,
            headers: 'content-type: application/json\r\n',
            body: jsonBody({ ok: true }),
        };
        const events: AdapterProgress[] = [];

        const res = await xhrAdapter(asCtor)({
            url: 'http://h/u',
            method: 'POST',
            headers: {},
            bodyType: 'json',
            body: { a: 1 },
            onProgress: (p) => events.push(p),
        });

        expect(res).toEqual({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: { ok: true },
        });
        const phases = events.map((e) => e.direction);
        expect(phases).toContain('upload');
        expect(phases).toContain('download');
        expect(phases.indexOf('upload')).toBeLessThan(
            phases.indexOf('download'),
        );
        // upload progress carries byte counts (the whole point of this adapter)
        expect(events.find((e) => e.direction === 'upload')).toMatchObject({
            loaded: 5,
            total: 10,
        });
    });

    test('encodes the request body via the shared helper + sets content-type', async () => {
        FakeXHR.script = { status: 200, headers: '', body: jsonBody({}) };

        await xhrAdapter(asCtor)({
            url: 'http://h/u',
            method: 'POST',
            headers: {},
            bodyType: 'json',
            body: { a: 1 },
        });

        expect(FakeXHR.last?.sent).toBe(JSON.stringify({ a: 1 }));
        expect(FakeXHR.last?.requestHeaders['content-type']).toBe(
            'application/json',
        );
    });

    test('rejects streaming (buffered-only transport)', async () => {
        await expect(
            xhrAdapter(asCtor)({
                url: 'http://h/u',
                method: 'GET',
                headers: {},
                stream: true,
            }),
        ).rejects.toThrow(/stream/i);
    });

    test('a pre-aborted signal rejects without sending the request', async () => {
        // A fake that models REAL XHR abort semantics: `abort()` dispatches an `abort` event ONLY
        // once a request is in flight (the send() flag is set). `abort()` BEFORE `send()` is a
        // no-op event-wise — which is exactly why a pre-aborted signal must be handled by
        // rejecting, not by calling `abort()` and then sending anyway. `send()` fires `onload`
        // (a real server answering), so a cancelled request that slips through RESOLVES.
        class RealAbortXHR {
            static last: RealAbortXHR | undefined;
            sentFlag = false;
            responseType = '';
            status = 0;
            response: unknown = new ArrayBuffer(0);
            upload = { onprogress: null as ((e: XhrProgress) => void) | null };
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            onabort: (() => void) | null = null;
            onprogress: ((e: XhrProgress) => void) | null = null;
            constructor() {
                RealAbortXHR.last = this;
            }
            open(): void {
                /* no-op fake */
            }
            setRequestHeader(): void {
                /* no-op fake */
            }
            getAllResponseHeaders(): string {
                return 'content-type: application/json\r\n';
            }
            abort(): void {
                if (this.sentFlag) this.onabort?.(); // no `abort` event before send()
            }
            send(): void {
                this.sentFlag = true;
                this.status = 200;
                this.onload?.();
            }
        }

        const ac = new AbortController();
        ac.abort(); // already aborted before the call
        await expect(
            xhrAdapter(RealAbortXHR)({
                url: 'http://h/u',
                method: 'GET',
                headers: {},
                signal: ac.signal,
            }),
        ).rejects.toThrow(/abort/i);
        // The cancelled request must never go out.
        expect(RealAbortXHR.last?.sentFlag).toBe(false);
    });

    // React Native reports a native timeout with `timeout` alone, never `error`.
    test('a timeout rejects as a network error, and is retried like one', async () => {
        let sends = 0;
        class TimeoutXHR extends FakeXHR {
            ontimeout: (() => void) | null = null;
            override send(): void {
                sends += 1;
                queueMicrotask(() => this.ontimeout?.());
            }
        }
        const get = stitch({
            url: 'http://h/u',
            adapter: xhrAdapter(TimeoutXHR as unknown as XhrLikeCtor),
            retry: { attempts: 2, backoff: { base: 1 } },
        });

        await expect(get()).rejects.toThrow('xhrAdapter: network error');
        expect(sends).toBe(2);
    });

    describe("abort surfaces the signal's reason", () => {
        const call = (signal: AbortSignal) =>
            xhrAdapter(asCtor)({
                url: 'http://h/u',
                method: 'GET',
                headers: {},
                signal,
            });

        test('mid-flight', async () => {
            const ac = new AbortController();
            const reason = new Error('user navigated away');
            const p = call(ac.signal); // FakeXHR answers on a microtask
            ac.abort(reason);
            await expect(p).rejects.toBe(reason);
        });

        test('already aborted', async () => {
            const reason = new Error('user navigated away');
            await expect(call(AbortSignal.abort(reason))).rejects.toBe(reason);
        });

        test('an AbortError when no reason was given', async () => {
            await expect(call(AbortSignal.abort())).rejects.toMatchObject({
                name: 'AbortError',
            });
            const ac = new AbortController();
            const p = call(ac.signal);
            ac.abort();
            await expect(p).rejects.toMatchObject({ name: 'AbortError' });
        });
    });
});
