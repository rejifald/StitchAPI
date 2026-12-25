// @stitchapi/react — React bindings for StitchAPI.
//
// These hooks are a THIN layer over `@stitchapi/query-core`: that package owns
// the reactive store (subscribe / getSnapshot / refetch / cancel), and React's
// `useSyncExternalStore` reads it tearing-free. Because all the behaviour lives
// in the framework-agnostic core, Vue / Svelte / Solid bindings are the same few
// lines against their own external-store primitive.
//
// - `useStitch`       — the unary request/response hook.
// - `useStitchStream` — the streaming hook: re-renders as `delta` chunks arrive.
//                       This is the differentiator over plain request/response
//                       query libraries.
// - `stitchQueryOptions` — an OPTIONAL TanStack Query adapter, re-exported from
//                       `@stitchapi/query-core` (returns a plain POJO, so it needs
//                       no import of `@tanstack/react-query`; named with the
//                       `stitch` prefix because TanStack exports its own
//                       `queryOptions`, see ADR 0012).
import {
    type CreateStitchQueryOptions,
    type QueryInput,
    type QueryOutput,
    type StitchLike,
    type StitchQuery,
    type StitchQueryResult,
    changeKey,
    createStitchQuery,
    stitchKey,
} from '@stitchapi/query-core';
import { useCallback, useInsertionEffect, useMemo, useRef } from 'react';
import { useSyncExternalStore } from 'react';
import { compact } from 'stitchapi';

export type {
    QueryInput,
    QueryOutput,
    StitchLike,
    StitchQueryOptions,
    StitchQueryResult,
} from '@stitchapi/query-core';

// The TanStack Query adapter and its key derivation live in
// `@stitchapi/query-core` — ONE shared implementation across every framework
// binding, so the key format (and its secret-redaction guarantees) cannot drift
// between frameworks. Re-exported here so React apps import everything from
// `@stitchapi/react`.
//
// The derivation is ONE namespace — `stitchKey.of` / `.name` / `.input` — not the
// three verb-prefixed functions it replaced (`deriveQueryKey`/`nameOf`/`keyInputFor`),
// which were three names on five barrels for one key. Named `stitchKey` and not a
// bare `queryKey` for the same reason the adapter is `stitchQueryOptions` and not
// `queryOptions`: TanStack Query owns both words (ADR 0012).
export { stitchKey, stitchQueryOptions } from '@stitchapi/query-core';

// ---------------------------------------------------------------------------
// Hook options & result
// ---------------------------------------------------------------------------

/**
 * Options accepted by {@link useStitch} / {@link useStitchStream}.
 *
 * The store's `streaming` flag is deliberately OMITTED: each hook hard-sets it
 * (`useStitch` → unary, `useStitchStream` → streaming), so passing it would be
 * silently ignored — the type forbids it instead.
 */
export interface UseStitchOptions<T> extends Omit<
    CreateStitchQueryOptions<T>,
    'streaming'
> {
    /** Explicit re-create trigger. When provided, the handle is re-created only
     * when one of these changes (by `Object.is`), instead of the default
     * structural key of `input`. */
    deps?: readonly unknown[];
}

/** What `useStitch` / `useStitchStream` return: the reactive state plus the
 * imperative `refetch` / `cancel` handles. */
export interface UseStitchResult<T> extends StitchQueryResult<T> {
    /** Run again (aborting a run in flight), keeping the current `data` on display meanwhile. */
    refetch: () => void;
    /** Abort the in-flight run, if any, and settle as `error` with an `AbortError`. */
    cancel: () => void;
}

// ---------------------------------------------------------------------------
// Shared driver
// ---------------------------------------------------------------------------

// `deps` lets the caller control when the query handle is re-created. By default
// we derive a stable identity from the stitch + a structural key of the input, so
// `{ id: 1 }` !== `{ id: 2 }` re-fetches but a re-render with an equal-shaped
// literal does not. A caller who keys differently passes explicit `deps`.
//
// That structural key is query-core's `changeKey`. It holds RAW SECRET VALUES, so it
// stays a dependency in memory: never returned, never logged, never re-exported and
// never in a query key.
function useStitchInternal<T>(
    stitch: StitchLike<T>,
    input: unknown,
    options: UseStitchOptions<T> & { streaming: boolean },
): UseStitchResult<T> {
    const { deps, streaming, mode, enabled, onSuccess, onError } = options;

    // Hold the latest `stitch` in a ref. A caller who passes an INLINE stitch
    // (`useStitch(() => stitch(...), ...)`) hands us a fresh function identity on
    // every render — that must NOT re-create the handle (it would loop: a new run
    // notifies, which re-renders, which makes another stitch). The store always
    // calls through this stable wrapper, so the live function is used without its
    // identity entering the dep key.
    const stitchRef = useRef(stitch);
    stitchRef.current = stitch;
    const stableStitch = useRef<StitchLike<T>>((input?: unknown) =>
        stitchRef.current(input),
    ).current;

    // The dependency list that triggers a fresh handle (and re-fetch). Default: a
    // structural key of the input + a stable name for the stitch (NOT its function
    // identity; via query-core's `stitchKey.name`, so two nameless stitches on different
    // paths, or members of two `seam.as(id)`, don't share a dep key) + the streaming
    // flags. The input key covers what `.with()` bound. Pass `options.deps` to override.
    const depKey = deps
        ? deps
        : [
              stitchKey.name(stitch),
              changeKey(input, stitch),
              streaming,
              mode,
              enabled,
          ];

    const query: StitchQuery<T> = useMemo(
        () =>
            createStitchQuery<T>(
                stableStitch,
                input,
                compact({
                    streaming,
                    mode,
                    enabled,
                    onSuccess,
                    onError,
                }),
            ),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        depKey,
    );

    // The callbacks of the last COMMITTED render, handed over before anything can
    // settle against the older ones. An insertion effect, because it runs inside the
    // commit and does not warn in a server render, where a layout effect does (React 18).
    useInsertionEffect(() => {
        query.setCallbacks({ onSuccess, onError });
    }, [query, onSuccess, onError]);

    // Subscribing is the whole lifecycle: React subscribes on mount, which starts the
    // run, and unsubscribes on unmount or when a new handle takes over, which aborts it.
    // StrictMode and `<Activity>` do that repeatedly on one handle, so there is
    // deliberately no `destroy()` here.
    const subscribe = useCallback(
        (listener: () => void) => query.subscribe(listener),
        [query],
    );
    const getSnapshot = useCallback(() => query.getSnapshot(), [query]);

    const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

    const refetch = useCallback(() => {
        query.refetch();
    }, [query]);
    const cancel = useCallback(() => {
        query.cancel();
    }, [query]);

    return useMemo(
        () => ({ ...state, refetch, cancel }),
        [state, refetch, cancel],
    );
}

// ---------------------------------------------------------------------------
// useStitch — unary
// ---------------------------------------------------------------------------

/**
 * Run a stitch as a request/response query and re-render on its transitions.
 *
 * The query handle is re-created (and re-fetched) when a structural key of
 * `input` changes, or the stitch does: its name or the request it describes, the
 * principal of `seam.as(id)`, the input bound with `.with()`. Which credential `auth`
 * holds is not seen; pass `options.deps` to control the trigger explicitly. An inline
 * stitch is safe — its function identity does NOT trigger a re-create. The in-flight run is aborted on unmount, and
 * mounting again (StrictMode, `<Activity>`) starts a new one. The latest
 * `onSuccess` / `onError` are always the ones called.
 *
 * @example
 * ```tsx
 * const { data, isPending, isError, refetch } = useStitch(getUser, { params: { id } });
 * if (isPending) return <Spinner />;
 * if (isError) return <Error onRetry={refetch} />;
 * return <Profile user={data} />;
 * ```
 */
export function useStitch<S extends StitchLike<unknown, never>>(
    stitch: S,
    input: QueryInput<S>,
    options?: UseStitchOptions<QueryOutput<S>>,
): UseStitchResult<QueryOutput<S>>;
export function useStitch<T, Input = unknown>(
    stitch: StitchLike<T, Input>,
    input: Input,
    options?: UseStitchOptions<T>,
): UseStitchResult<T>;
export function useStitch<T>(
    stitch: StitchLike<T>,
    input: unknown,
    options: UseStitchOptions<T> = {},
): UseStitchResult<T> {
    return useStitchInternal<T>(stitch, input, {
        ...options,
        streaming: false,
    });
}

// ---------------------------------------------------------------------------
// useStitchStream — streaming
// ---------------------------------------------------------------------------

/**
 * Run a streaming stitch (an `sse` / `stream` surface) and re-render as each
 * `delta` chunk arrives. Same result shape as {@link useStitch}; `data` is the
 * accumulated chunks (`mode: 'append'`, default) or the latest chunk
 * (`mode: 'replace'`), and `chunks` is the running list. `status` is
 * `'streaming'` until the terminal `result`, then `'success'`.
 *
 * @example
 * ```tsx
 * const { chunks, isStreaming } = useStitchStream(chat, { body: { prompt } });
 * return <Tokens chunks={chunks} live={isStreaming} />;
 * ```
 */
export function useStitchStream<S extends StitchLike<unknown, never>>(
    stitch: S,
    input: QueryInput<S>,
    options?: UseStitchOptions<QueryOutput<S>>,
): UseStitchResult<QueryOutput<S>>;
export function useStitchStream<T, Input = unknown>(
    stitch: StitchLike<T, Input>,
    input: Input,
    options?: UseStitchOptions<T>,
): UseStitchResult<T>;
export function useStitchStream<T>(
    stitch: StitchLike<T>,
    input: unknown,
    options: UseStitchOptions<T> = {},
): UseStitchResult<T> {
    return useStitchInternal<T>(stitch, input, { ...options, streaming: true });
}
