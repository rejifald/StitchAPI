// The `stitchapi/download` surface subpath (ADR 0005 Decision 8): a buffered binary GET that
// resolves to `{ blob, filename }`. The surface forces `GET` + `response: 'blob'`, buffers the
// whole body into a `Blob` (reporting byte progress as it arrives when a caller passes
// `onProgress` — Decision 9), and names it from `Content-Disposition` (`filename*` preferred, then
// `filename`), falling back to the response URL's last path segment. It NEVER writes to disk —
// returning a `Blob` keeps it browser-first; saving is the caller's choice. Distinct from `stream`:
// `download` buffers; `stream` hands back live chunks.
//
// Bundle-frugal (Decision 10): reached only through the `download` subpath; `import { stitch }`
// pulls in none of it.
import type { InputOf } from './infer';
import { acceptsStatus } from './resilience';
import { seam as makeSeam } from './seam';
import { makeStitch } from './stitch';
import { verdictOf } from './surface';
import type { Surface, SurfaceOutcome } from './surface';
import {
    type NoCacheOnPaginate,
    type NoKindOnDownload,
    type NoRequestShapeOnDownload,
    type NoUnknownConfigKeys,
    type NoUnknownNestedKeys,
    type OneEndpointSpelling,
    type Seam,
    type SeamConfig,
    type Stitch,
    type StitchConfig,
    type StitchInput,
    isSeam,
} from './types';

/** What a `download` stitch resolves to: the buffered body and its parsed filename (when known). */
export interface DownloadResult {
    /**
     * The whole response body, buffered. Saving it is the caller's choice — the surface never
     * writes to disk, which is what keeps it browser-first.
     */
    blob: Blob;
    /**
     * Name parsed from `Content-Disposition` (`filename*` preferred over `filename`), falling back
     * to the response URL's last path segment. Absent when neither yields one.
     *
     * Always one bare name: directories, a drive prefix and control characters are removed, and `.`
     * or `..` counts as no name. The server still chooses it, so check the extension and decide what
     * happens when the file already exists before you write it to disk.
     */
    filename?: string;
}

// One `; name=value` parameter of a `Content-Disposition` header, the value quoted (group 2) or a
// bare token (group 3). A match starts only at the head of the header or at a `;`, and a quoted value
// is consumed whole, so text inside another parameter is never read as a `filename`. The classes
// around each separator are disjoint, which keeps the scan linear on any header.
const PARAM = /(?:^|;)\s*([^\s=;]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/g;

// Parse a filename from a `Content-Disposition` header. RFC 5987/8187 `filename*` (percent-encoded,
// with a charset) is preferred over a plain `filename` (quoted or a bare token). The first of each
// counts.
function filenameFromDisposition(cd: string | undefined): string | undefined {
    let ext: string | undefined;
    let plain: string | undefined;
    for (const [, name = '', quoted, token = ''] of (cd ?? '').matchAll(
        PARAM,
    )) {
        const value = quoted?.replace(/\\"/g, '"') ?? token;
        // `charset'language'value`: a `filename*` in any other shape is ignored.
        if (/^filename\*$/i.test(name))
            ext ??= /^[^']*'[^']*'(.+)/.exec(value)?.[1];
        else if (/^filename$/i.test(name)) plain ??= value;
    }
    if (ext === undefined) return plain;
    try {
        return decodeURIComponent(ext);
    } catch {
        return ext; // malformed percent-encoding: hand back the raw value
    }
}

// Reduce a parsed name to one plain file name (RFC 6266 §4.3): no control characters, only the last
// segment of a `/` or `\` path, no drive prefix. A name that is empty or only dots is no name.
function bareName(name: string | undefined): string | undefined {
    const bare = name
        ?.replace(/\p{Cc}/gu, '')
        .split(/[\\/]/)
        .pop()
        ?.replace(/^(?:\s*[a-z]:)+/i, '')
        .trim();
    return bare === undefined || /^[.\s]*$/.test(bare) ? undefined : bare;
}

// Fall back to the last path segment of the (final, post-redirect) response URL.
function filenameFromUrl(url: string | undefined): string | undefined {
    if (url === undefined) return undefined;
    let pathname: string;
    try {
        pathname = new URL(url).pathname;
    } catch {
        return undefined; // not an absolute URL
    }
    const segments = pathname.split('/').filter((s) => s !== '');
    const last = segments[segments.length - 1];
    if (last === undefined) return undefined;
    try {
        return decodeURIComponent(last);
    } catch {
        return last;
    }
}

/**
 * The download surface. No `stream` hook → it is a BUFFERED surface (rides the normal engine path,
 * not concurrency-exempt). `buildRequest` forces a blob GET; `interpret` names the buffered Blob.
 *
 * The request shape is the surface's, not the caller's: `method` is FIXED at `GET` and the response
 * is always read as a blob, and `NoRequestShapeOnDownload` makes authoring either a compile error
 * so the override is never silent. The response decoding is the load-bearing one — `interpret`
 * casts `res.body` to a `Blob`, so any other response type would make that cast a lie. To download
 * the result of a POST, use a plain `stitch()` with `wire: { response: 'blob' }`; the only thing
 * given up is the `Content-Disposition` filename parsing.
 *
 * Note the two shapes below are two LAYERS, not a leftover rename. `buildRequest` returns an
 * `AdapterRequest`, whose wire-format fields are FLAT (`response`); the guard reads the AUTHORING
 * config one layer up, where the same choice is nested as `wire.response`. Same word, two depths —
 * the foreign spelling (`XhrLike.responseType`) lives only on the duck-type that meets XHR.
 *
 * The literal `id: 'download'` (rather than `Surface`'s widened `string`) is load-bearing: it is
 * what lets `RequestShapeFixedByDownload` recognise this surface in `stitch({ kind: downloadSurface })`.
 */
export const downloadSurface: Surface<StitchInput, DownloadResult> & {
    readonly id: 'download';
} = {
    id: 'download',
    buildRequest: (_cfg, _input, base) => ({
        ...base,
        method: 'GET',
        response: 'blob',
    }),
    // A 500 is a failure BEFORE it is a downloaded Blob (ADR 0022 Decision 4). This hook returned
    // `{ ok: true }` UNCONDITIONALLY, correct only because the engine guaranteed it never saw a
    // non-2xx; step 3 removes that guarantee, and without the composed verdict an error page would
    // be handed back as the downloaded file.
    interpret: (res, cfg): SurfaceOutcome<DownloadResult> => {
        const failure = verdictOf(res, cfg);
        if (failure) return failure;
        // Past the declarative verdict comes the surface's OWN rule, which the composed `verdictOf`
        // cannot express: a buffered download resolves to a WHOLE Blob, so a success must be a
        // status that DEFINITIONALLY carries the whole entity — `200 OK`, or `204 No Content` (a
        // legitimately empty body). `verdictOf` rules on `>= 400`, so every other sub-400 status
        // arrives here already deemed acceptable, and two of them would otherwise be handed back as
        // a downloaded file:
        //   • `206 Partial Content` — `download` never sends a `Range`, so a 206 is a partial body
        //     the server volunteered (a range-serving proxy/CDN, a resumed-and-mismatched cache);
        //     accepting it hands the caller a truncated file as if it were the whole thing.
        //   • a `3xx` the adapter could not resolve — a chain that hit the hop cap, or one with no
        //     `Location` (http-adapter.ts `followRedirects` hands the last 3xx back rather than
        //     throwing). There is no entity at all behind it. A narrower `status === 206` rule would
        //     let that through as an empty Blob; test/gaps/download-redirect-loop.spec.ts pins it.
        // Knowingly OUTSIDE the allow-list: `203 Non-Authoritative Information` and `226 IM Used`
        // do carry a complete body, and are rejected anyway — rare enough, and not distinguishable
        // from a partial without trusting the transforming intermediary, that the strict reading
        // wins with `accept` as the documented way back in.
        //
        // `verdict.accept` is that opt-out, and reading it HERE is what keeps the rule honest under
        // ADR 0022: `classifyStatus` asks `accept` only at `>= 400`, so without this line a caller
        // who declared `206` NORMAL would still be rejected — the surface overriding an explicit
        // declaration rather than ruling where the caller made none. It cannot contradict the two
        // statuses ahead of it either way: `accept` only ever WIDENS (surface.ts), so a match makes
        // the whole conjunction false wherever it sits. The order below is evaluation COST — no
        // predicate is allocated on the hot `200` path — not semantics.
        if (
            res.status !== 200 &&
            res.status !== 204 &&
            !acceptsStatus(cfg.verdict?.accept)(res.status)
        )
            return {
                ok: false,
                message: `download: expected a complete body (200/204) but got HTTP ${res.status}${res.status === 206 ? ' — a partial (206) response was not requested (no Range header is ever sent)' : ''}`,
                status: res.status,
            };
        // No `blob.size` vs `content-length` cross-check here: a truncated body (Content-Length
        // advertises more bytes than are sent) never reaches this hook. undici HANGS on a clean-FIN
        // short read until the caller's `timeout` fires, and REJECTS on an abrupt socket close — so a
        // truncation surfaces as a timeout / transport error, never as a short Blob delivered here. A
        // length check would be dead code (and a gzip/br body legitimately has `size != content-length`
        // once decoded — it would be a false positive). See test/gaps/download-truncation.spec.ts.
        const data: DownloadResult = { blob: res.body as Blob };
        const filename =
            bareName(
                filenameFromDisposition(res.headers['content-disposition']),
            ) ?? bareName(filenameFromUrl(res.url));
        if (filename !== undefined) data.filename = filename;
        return { ok: true, data };
    },
};

/** download members bound to a seam. `stitch(config)` creates a download member of `seam`; `seam`
 *  is the underlying handle for lifecycle/principal (`.as`/`.flush`/`.close`). */
export interface DownloadSeamApi {
    readonly stitch: <
        const C extends Partial<StitchConfig> = Partial<StitchConfig>,
    >(
        config: C &
            NoUnknownConfigKeys<C> &
            NoUnknownNestedKeys<C> &
            OneEndpointSpelling<C> &
            NoCacheOnPaginate<C> &
            NoRequestShapeOnDownload<C> &
            NoKindOnDownload<C>,
    ) => Stitch<DownloadResult, InputOf<C>>;
    readonly seam: Seam;
}

// Standalone download stitch: the call argument is inferred from `config.input`, the result fixed
// to `{ blob, filename }`. The `as` retypes the loose `makeStitch` result (`Stitch<…, StitchInput>`)
// to the declared `InputOf<C>` call-arg type: now that `InputOf` reads `extends`-fragment schemas
// (#76) it is no longer a clean supertype of `StitchInput` under an unresolved `C`, so this loose
// body needs the same retype `stitch()`/`bind` get for free from their inferring overloads. Sound —
// the runtime stitch is byte-identical; only the static call-arg richness is restored (the type
// tests check every concrete config).
const downloadStitch = <
    const C extends Partial<StitchConfig> = Partial<StitchConfig>,
>(
    // The surface is download by construction here, so the guards apply unconditionally rather
    // than keying off `kind` the way `stitch`'s `RequestShapeFixedByDownload` must. `kind` is that
    // construction — spread in from `config` and overwritten on the next line — so authoring one is
    // dead config, and `NoKindOnDownload` is separate from its sibling precisely because the
    // `stitch({ kind: downloadSurface })` path that shares the sibling needs `kind` to be legal.
    config: C &
        NoUnknownConfigKeys<C> &
        NoUnknownNestedKeys<C> &
        OneEndpointSpelling<C> &
        NoCacheOnPaginate<C> &
        NoRequestShapeOnDownload<C> &
        NoKindOnDownload<C>,
): Stitch<DownloadResult, InputOf<C>> =>
    makeStitch<DownloadResult>({
        ...config,
        kind: downloadSurface,
    }) as unknown as Stitch<DownloadResult, InputOf<C>>;

// Bind download members to a seam through the seam's surface-agnostic `stitch({ kind })`.
function bindSeam(s: Seam): DownloadSeamApi {
    // Implemented loose and `as`-cast to the declared member type — the `Seam['graphql']` idiom in
    // seam.ts. A generic impl whose parameter carries the same guard intersection cannot be checked
    // against a member of that same shape: TypeScript instantiates the impl's `C` with the target's
    // whole intersection, so the two `InputOf<C>` return types stop matching. The cast is also what
    // gives this member the guards for free — they live on `DownloadSeamApi['stitch']`, which is the
    // type callers see. Sound — the runtime is one `s.stitch` call, and the type tests pin every
    // concrete config.
    const stitch = ((config: Partial<StitchConfig>) =>
        s.stitch<DownloadResult>({
            ...config,
            kind: downloadSurface,
        })) as DownloadSeamApi['stitch'];
    return { stitch, seam: s };
}

/**
 * The download surface's authoring helper — callable for the terse form (`download(config)`) plus:
 * - `download.stitch(config)` — a standalone download stitch (alias of the callable).
 * - `download.bind(existingSeam)` — bind download members to an existing seam.
 * - `download.bind(options)` — a new seam whose members default to download.
 * - `download.surface` — the download {@link Surface} identity.
 */
export const download = Object.assign(downloadStitch, {
    surface: downloadSurface,
    stitch: downloadStitch,
    bind: (arg: Seam | SeamConfig): DownloadSeamApi =>
        bindSeam(isSeam(arg) ? arg : makeSeam(arg)),
});
