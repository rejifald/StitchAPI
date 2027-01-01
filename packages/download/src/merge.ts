import { resolveStr, resolveTarget } from './target';
import type { DownloadId } from './types';

import type { AuthStrategy, StitchConfig } from 'stitchapi';
import { download } from 'stitchapi/download';

// How an item's config meets the batch's shared `defaults`: which of the shared credentials go with
// it, and whether two items ask for the same thing.

/**
 * `cfg` with its `extends` fragments folded in, so that an endpoint or a credential that lives in a
 * fragment is seen too. Core composes; a stitch carries the full composed config on `__rawConfig`
 * (`__config` is the redacted view). Composing drops a field set to `undefined`, which here means
 * "without the shared one", so those fields are put back.
 */
export const flatConfig = (
    cfg: Partial<StitchConfig>,
): Partial<StitchConfig> =>
    cfg.extends === undefined
        ? cfg
        : {
              ...Object.fromEntries(
                  Object.entries<unknown>(cfg).filter(
                      ([, v]) => v === undefined,
                  ),
              ),
              ...(
                  download(cfg) as unknown as {
                      __rawConfig: Partial<StitchConfig>;
                  }
              ).__rawConfig,
          };

/** Scheme, host and port of a URL; `undefined` when it has no host. */
const originOf = (url: string): string | undefined => {
    try {
        const { protocol, host } = new URL(url);
        return host ? `${protocol}//${host}` : undefined;
    } catch {
        return undefined;
    }
};

// The request headers a browser forwards across origins; core's redirect rule keeps the same four.
const PORTABLE = /^(accept|accept-language|content-language|content-type)$/i;

/** The names of the headers in `cfg` that stay on their own origin, lower-case. */
const boundHeaders = ({ headers = {} }: Partial<StitchConfig>): string[] =>
    Object.keys(headers)
        .filter((name) => !PORTABLE.test(name))
        .map((name) => name.toLowerCase());

/** Say at construction what would otherwise only show up as a `401` on every item. */
export function checkShared(
    shared: Partial<StitchConfig>,
    trusted?: string | string[],
): void {
    const list = [trusted ?? []].flat();
    for (const url of list)
        // No origin, or one with a wildcard, which would match nothing.
        if (originOf(url)?.includes('*') !== false)
            throw new TypeError(
                `bad trusted: ${JSON.stringify(url)} is not an origin like 'https://cdn.example.com'`,
            );
    const base = shared.url ?? shared.baseUrl ?? '';
    if (
        (shared.auth ?? boundHeaders(shared)[0]) !== undefined &&
        list.length === 0 &&
        typeof base === 'string' &&
        originOf(base) === undefined
    )
        console.warn(
            '@stitchapi/download: `defaults` sets `auth` or `headers` but no absolute `baseUrl`, so they ' +
                'are sent to no origin. Set `defaults.baseUrl`, or list the origins in `trusted`.',
        );
}

/**
 * The `auth` slot that keeps the credentials of `shared` on the origins they are meant for: the one
 * of the shared endpoint, and `trusted`. For a request to any other origin the shared headers come
 * off and the shared strategy does not run. What the item brought itself is left alone.
 *
 * It is an auth strategy because that is where the engine hands over the finished request: the check
 * reads the very URL that is about to be fetched, not a second guess at how it will be built.
 */
export function guardShared(
    shared: Partial<StitchConfig>,
    own: Partial<StitchConfig>,
    trusted: string | string[] = [],
): { auth?: AuthStrategy } {
    // An item's own `headers` and `auth` replace the shared ones, also when they are `undefined`.
    const names = 'headers' in own ? [] : boundHeaders(shared);
    const auth = 'auth' in own ? own.auth : shared.auth;
    if (names.length === 0 && auth === own.auth) return {};

    let applies = true;
    return {
        auth: {
            ...auth,
            apply: async (req, ctx) => {
                const home = [
                    resolveStr(shared.url ?? shared.baseUrl),
                    ...[trusted].flat(),
                ].map(originOf);
                const origin = originOf(req.url);
                const kept = origin !== undefined && home.includes(origin);
                applies = kept || 'auth' in own;
                if (!kept)
                    req.headers = Object.fromEntries(
                        Object.entries(req.headers).filter(
                            ([name]) => !names.includes(name),
                        ),
                    );
                if (applies) await auth?.apply(req, ctx);
            },
            shouldRefresh: (res) =>
                applies &&
                auth?.refresh !== undefined &&
                auth.shouldRefresh?.(res) === true,
            refresh: (ctx) => auth?.refresh?.(ctx),
        },
    };
}

// Fields that do not take part in "the same request?". The endpoint is compared resolved, and the
// rest say how hard to try, not what to ask for. Anything else, a field added later included, is
// compared, so an unknown difference costs a second request and never hands over another item's file.
const NOT_COMPARED =
    /^(url|baseUrl|path|kind|name|retry|timeout|throttle|circuit)$/;

const refs = new WeakMap<object, number>();
let refCount = 0;

const tokenOf = (field: string, value: unknown): unknown => {
    if (field === 'headers' && value !== undefined)
        // Folded to one spelling per name, the later one winning, as the engine folds them.
        return Object.entries(
            Object.fromEntries(
                Object.entries(value as Record<string, string>).map(
                    ([name, v]) => [name.toLowerCase(), v],
                ),
            ),
        ).sort();
    if (
        (typeof value !== 'object' && typeof value !== 'function') ||
        value === null
    )
        return value;
    if (!refs.has(value)) refs.set(value, ++refCount);
    return [refs.get(value)];
};

/**
 * The dedupe key of an item: the `id` its caller wrote, or else its resolved target, plus its own
 * config. `shared` is the same for the whole batch, so only what the item adds can differ.
 * `undefined` when the item names no endpoint or one that cannot be resolved: it is not shared.
 *
 * Computed at admission, not at `add()`: a thunked `baseUrl`/`url` is read here, so it is read as
 * close to the request as the batch can manage (and never at all when `dedupe` is off).
 */
export function shareKey(
    shared: Partial<StitchConfig>,
    config: Partial<StitchConfig>,
    explicitId: DownloadId | undefined,
): string | undefined {
    try {
        const own = flatConfig(config);
        const target =
            explicitId === undefined && resolveTarget({ ...shared, ...own });
        if (target === '') return undefined;
        const fields: [string, unknown][] = Object.entries(own);
        return JSON.stringify([
            // Tagged by kind: an id is never equal to a URL, nor the id 1 to the id '1'.
            target === false ? { id: explicitId } : target,
            fields
                .filter(
                    // `undefined` counts where it turns a shared field off.
                    ([field, v]) =>
                        (v !== undefined || field in shared) &&
                        !NOT_COMPARED.test(field),
                )
                .map(([field, v]) => [field, tokenOf(field, v)])
                .sort(),
        ]);
    } catch {
        // The request reads the same config next, and reports the problem as this item's failure.
        return undefined;
    }
}
