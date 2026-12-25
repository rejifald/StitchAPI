// A browser-only Adapter backed by XMLHttpRequest. Its reason to exist over fetchAdapter is
// UPLOAD progress: `fetch` cannot report bytes sent, but `xhr.upload` can (ADR 0005 Decision 9).
// Zero-dependency; it reuses the shared body-encoding / response-decoding helpers so its wire
// behaviour matches fetchAdapter exactly. It is buffered-only — it rejects `req.stream` (use
// fetchAdapter to stream). Like axiosAdapter takes its client, this takes an optional XHR
// constructor (default `globalThis.XMLHttpRequest`) so it is testable off-browser.
//
// CROSS-ORIGIN REDIRECT credential leak (the fetch/axios adapters guard against this explicitly):
// xhr needs NO such guard. The browser follows redirects internally and re-applies CORS on the
// resulting cross-origin request — a custom request header like `x-api-key`/`x-amz-*` is not on
// the CORS-safelist, so the browser only sends it after a successful preflight the target host
// opted into (Access-Control-Allow-Headers). It is never silently forwarded to an unintended
// origin from JS. (JS also can't read Location or intercept the hop here, so there's nothing to
// strip.) Same protection fetchAdapter reconstructs by hand on Node, where the platform doesn't.
import { decodeResponseBody, encodeRequestBody } from './http-adapter';
import type { Adapter, AdapterRequest, AdapterResult } from './types';
import { abortReason } from './util';

/** The byte-progress shape XHR emits (a structural subset of the DOM `ProgressEvent`). */
export interface XhrProgress {
    lengthComputable: boolean;
    loaded: number;
    total: number;
}

/** The minimal surface of an XMLHttpRequest the adapter needs — structurally satisfied by the
 *  browser global. Mirrors the `AxiosLike` pattern so the transport stays dependency-injectable. */
export interface XhrLike {
    responseType: string;
    readonly status: number;
    readonly response: unknown;
    readonly upload: { onprogress: ((e: XhrProgress) => void) | null };
    onload: (() => void) | null;
    onerror: (() => void) | null;
    onabort: (() => void) | null;
    /** React Native reports a native timeout here, and not to `onerror`. */
    ontimeout?: (() => void) | null;
    onprogress: ((e: XhrProgress) => void) | null;
    open(method: string, url: string, async: boolean): void;
    setRequestHeader(name: string, value: string): void;
    getAllResponseHeaders(): string;
    send(body: string | FormData | null): void;
    abort(): void;
}
export type XhrLikeCtor = new () => XhrLike;

/**
 * Wrap `XMLHttpRequest` as a stitch {@link Adapter} with upload + download progress. Pass a
 * constructor to inject a custom/fake XHR (testing, non-browser polyfills); defaults to the
 * browser global. Throws if no constructor is available, and rejects `stream` (buffered-only).
 */
export function xhrAdapter(XHR?: XhrLikeCtor): Adapter {
    const xhrAdapterRequest: Adapter = function xhrAdapterRequest(
        req: AdapterRequest,
    ): Promise<AdapterResult> {
        if (req.stream) {
            return Promise.reject(
                new Error(
                    'xhrAdapter does not support streaming responses; use fetchAdapter for `stream`.',
                ),
            );
        }
        const Ctor =
            XHR ?? (globalThis.XMLHttpRequest as XhrLikeCtor | undefined);
        if (!Ctor) {
            return Promise.reject(
                new Error(
                    'xhrAdapter requires XMLHttpRequest (browser only). Pass a constructor for other runtimes.',
                ),
            );
        }

        return new Promise<AdapterResult>((resolve, reject) => {
            const xhr = new Ctor();
            xhr.open(req.method.toUpperCase(), req.url, true);
            xhr.responseType = 'arraybuffer';

            // Encode the body with the shared helper so json/form/multipart match fetchAdapter.
            const { body, contentType } = encodeRequestBody(req);
            const headers = { ...req.headers };
            if (contentType && !hasHeader(headers, 'content-type'))
                headers['content-type'] = contentType;
            for (const [k, v] of Object.entries(headers))
                xhr.setRequestHeader(k, v);

            const onProgress = req.onProgress;
            if (onProgress) {
                xhr.upload.onprogress = (e) => {
                    onProgress(
                        e.lengthComputable
                            ? {
                                  direction: 'upload',
                                  loaded: e.loaded,
                                  total: e.total,
                              }
                            : { direction: 'upload', loaded: e.loaded },
                    );
                };
                xhr.onprogress = (e) => {
                    onProgress(
                        e.lengthComputable
                            ? {
                                  direction: 'download',
                                  loaded: e.loaded,
                                  total: e.total,
                              }
                            : { direction: 'download', loaded: e.loaded },
                    );
                };
            }

            xhr.onload = () => {
                const resHeaders = parseHeaders(xhr.getAllResponseHeaders());
                const contentTypeResp = resHeaders['content-type'] ?? '';
                const bytes =
                    (xhr.response as ArrayBuffer | null) ?? new ArrayBuffer(0);
                resolve({
                    status: xhr.status,
                    headers: resHeaders,
                    body: decodeResponseBody(
                        req.response,
                        contentTypeResp,
                        bytes,
                    ),
                });
            };
            xhr.onerror = () => {
                reject(new Error('xhrAdapter: network error'));
            };
            xhr.ontimeout = xhr.onerror;
            xhr.onabort = () => {
                reject(
                    req.signal?.aborted
                        ? abortReason(req.signal)
                        : new Error('xhrAdapter: aborted'),
                );
            };

            if (req.signal) {
                // A pre-aborted signal must REJECT here, not `xhr.abort()`: calling abort() before
                // send() fires NO `abort` event (WHATWG XHR dispatches it only once the send() flag
                // is set), so `onabort` would never run and the cancelled request would be sent
                // anyway. Reject and return so `send()` below never fires.
                if (req.signal.aborted) {
                    reject(abortReason(req.signal));
                    return;
                }
                req.signal.addEventListener(
                    'abort',
                    () => {
                        xhr.abort();
                    },
                    { once: true },
                );
            }

            xhr.send(body ?? null);
        });
    };
    // The one reason xhr exists over fetch: `xhr.upload` reports bytes SENT, so it is a built-in
    // that can drive an upload progress bar. It also reports `direction: 'download'` progress via
    // `xhr.onprogress`. It is buffered-only — it rejects `stream`, so `supports` carries both
    // progress phases but not `'stream'`.
    xhrAdapterRequest.capabilities = {
        name: 'xhrAdapter',
        supports: ['uploadProgress', 'downloadProgress'],
    };
    return xhrAdapterRequest;
}

const hasHeader = (headers: Record<string, string>, name: string): boolean =>
    Object.keys(headers).some((k) => k.toLowerCase() === name.toLowerCase());

// Parse the raw CRLF-joined header block from getAllResponseHeaders() into a lowercased map.
function parseHeaders(raw: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of raw.trim().split(/[\r\n]+/)) {
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        out[line.slice(0, idx).trim().toLowerCase()] = line
            .slice(idx + 1)
            .trim();
    }
    return out;
}
