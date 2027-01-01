// @stitchapi/vue — Vue 3 bindings for StitchAPI.
//
// These composables are a THIN layer over `@stitchapi/query-core`: that package
// owns the reactive store (subscribe / getSnapshot / refetch / cancel), and Vue's
// reactivity reads it through a single `shallowRef` holding the immutable
// snapshot. Because all the behaviour lives in the framework-agnostic core, the
// React / Svelte / Solid bindings are the same few lines against their own
// reactive primitive.
//
// - `useStitch`       — the unary request/response composable.
// - `useStitchStream` — the streaming composable: re-renders as `delta` chunks
//                       arrive. This is the differentiator over plain
//                       request/response query libraries.
// - `stitchQueryOptions` — an OPTIONAL TanStack Query adapter (a plain POJO, so
//                       it needs no import of `@tanstack/vue-query`). Implemented
//                       once in `@stitchapi/query-core` and re-exported here.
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
import { compact } from 'stitchapi';
import {
    type ComputedRef,
    type MaybeRefOrGetter,
    computed,
    onScopeDispose,
    shallowRef,
    toValue,
    watch,
} from 'vue';

export type {
    QueryInput,
    QueryOutput,
    StitchLike,
    StitchQueryOptions,
    StitchQueryResult,
} from '@stitchapi/query-core';

// The TanStack Query adapter is implemented once in `@stitchapi/query-core`
// (`stitchKey` + `stitchQueryOptions`) so a stitch keys identically in every
// framework binding. Re-exported here so Vue apps import from one place.
//
// The derivation is ONE namespace — `stitchKey.of` / `.name` / `.input` — not the
// three verb-prefixed functions it replaced (`deriveQueryKey`/`nameOf`/`keyInputFor`),
// which were three names on five barrels for one key. Named `stitchKey` and not a
// bare `queryKey` for the same reason the adapter is `stitchQueryOptions` and not
// `queryOptions`: TanStack Query owns both words (ADR 0012).
export { stitchKey, stitchQueryOptions } from '@stitchapi/query-core';

// ---------------------------------------------------------------------------
// Composable result
// ---------------------------------------------------------------------------

/**
 * What `useStitch` / `useStitchStream` return: each reactive state field as its
 * own `ComputedRef` (so the object stays destructurable WITHOUT losing
 * reactivity, the Vue idiom) plus the imperative `refetch` / `cancel` handles.
 *
 * **Framework-qualified** (CONTRACT.md P9, ADR 0012 rule 6). React's `useStitch` returns a
 * `UseStitchResult` carrying the RAW `StitchQueryResult` fields; wrapping each one in a
 * `ComputedRef` makes this shape unassignable to that one in either direction, so the two
 * cannot share a name — exactly the case `SolidStitchStore` / `SvelteStitchStore` are
 * qualified for. The divergent side takes the prefix; react keeps the bare name.
 */
export interface VueUseStitchResult<T> {
    readonly status: ComputedRef<StitchQueryResult<T>['status']>;
    /** The validated output (unary) or the latest streamed value (streaming). */
    readonly data: ComputedRef<T | undefined>;
    /** The thrown reason on failure. */
    readonly error: ComputedRef<unknown>;
    /** Accumulated `delta` chunks, in arrival order. */
    readonly chunks: ComputedRef<readonly unknown[]>;
    /** A run is in flight, a background refetch included. */
    readonly isFetching: ComputedRef<boolean>;
    readonly isPending: ComputedRef<boolean>;
    readonly isError: ComputedRef<boolean>;
    readonly isSuccess: ComputedRef<boolean>;
    readonly isStreaming: ComputedRef<boolean>;
    /** Run again (aborting a run in flight), keeping the current `data` on display meanwhile. */
    refetch: () => void;
    /** Abort the in-flight run, if any, and settle as `error` with an `AbortError`. */
    cancel: () => void;
}

// ---------------------------------------------------------------------------
// Composable options
// ---------------------------------------------------------------------------

/**
 * Options for {@link useStitch} / {@link useStitchStream}: the query-core
 * options minus `streaming` — which composable you call decides that
 * (`useStitch` is unary, `useStitchStream` streams).
 *
 * **Framework-qualified** (CONTRACT.md P9, ADR 0012 rule 6), for the same reason as
 * {@link VueUseStitchResult}. `@stitchapi/react` declares a bare `UseStitchOptions<T>`
 * that admits a react-only `deps` member — its explicit re-create trigger — and
 * `@stitchapi/react-native` and `@stitchapi/expo` republish that declaration verbatim
 * through `export *`, so the bare name already denotes react's contract on THREE
 * published packages. This composable has no `deps`: the re-create trigger is watched
 * off the reactive `input` / `options` themselves, so passing one here would be
 * silently ignored rather than honoured. One name, two contracts — so the divergent
 * side takes the prefix and react keeps the bare name as the reference declaration.
 */
export interface VueUseStitchOptions<T> extends Omit<
    CreateStitchQueryOptions<T>,
    'streaming'
> {}

// ---------------------------------------------------------------------------
// Shared driver
// ---------------------------------------------------------------------------

// The re-create trigger is query-core's `changeKey`: an equal-shaped literal does not
// re-create the handle, `{ id: 1 }` → `{ id: 2 }` does. It holds RAW SECRET VALUES, so it
// stays a dependency in memory: never returned, never logged, never re-exported and never
// in a query key.

/** How long an address has to read the same before it counts, in milliseconds. */
const STEADY = 5;

/** A key without the digest of the address that a function `url` / `baseUrl` returned. */
const callOf = (key: string): string =>
    key.replace(/ ?\baddress:[0-9a-f]{16}/, '');

// `input` and `options` may be passed as plain values, refs, or getters so a
// composable in a `<script setup>` re-runs the call when they change. `toValue`
// unwraps all three.
function useStitchInternal<T>(
    stitch: StitchLike<T>,
    input: MaybeRefOrGetter<unknown>,
    options: MaybeRefOrGetter<VueUseStitchOptions<T>>,
    streaming: boolean,
): VueUseStitchResult<T> {
    // The single reactive cell every consumer reads through. The core hands out a
    // NEW frozen snapshot only on a real change, so swapping the ref is cheap and
    // never tears. `shallowRef` is deliberate: the snapshot is already immutable,
    // so deep reactivity would only add overhead.
    const snapshot = shallowRef<StitchQueryResult<T>>(
        // Filled by the first `build()` below, before any consumer can observe it.
        undefined as unknown as StitchQueryResult<T>,
    );

    // Read when a run settles, so the callbacks are always the current ones, whether
    // `options` is a plain object, a ref or a getter.
    const callbacks = {
        get onSuccess() {
            return toValue(options).onSuccess;
        },
        get onError() {
            return toValue(options).onError;
        },
    };

    let query!: StitchQuery<T>;
    let unsubscribe: (() => void) | undefined;

    const mirror = (): void => {
        snapshot.value = query.getSnapshot();
    };

    // (Re)build the handle for the current input/options. Leaving the previous handle
    // aborts its run; subscribing to the new one starts the next.
    function build(): void {
        unsubscribe?.();
        const { mode, enabled } = toValue(options);
        query = createStitchQuery<T>(
            stitch,
            toValue(input),
            compact({ streaming, mode, enabled }),
        );
        query.setCallbacks(callbacks);
        unsubscribe = query.subscribe(mirror);
        mirror();
    }

    build();

    // Re-create the handle (and re-fetch) when a structural key of the input or
    // the streaming-relevant options change. The stitch itself is fixed for the scope,
    // but its `url` / `baseUrl` may be a function over reactive state (the tenant's
    // host, say), which `stitchKey.name` resolves: so it is read inside the getter.
    const depKey = (): string => {
        const opts = toValue(options);
        return JSON.stringify([
            stitchKey.name(stitch),
            changeKey(toValue(input)),
            streaming,
            opts.mode ?? null,
            opts.enabled ?? null,
        ]);
    };
    // When only the address moved, it counts once it reads the same again: a function that
    // returns another address on every read must not start the query over each time.
    let timer: ReturnType<typeof setTimeout> | undefined;
    watch(depKey, (now, before) => {
        clearTimeout(timer);
        if (callOf(now) !== callOf(before)) build();
        else
            timer = setTimeout(() => {
                if (depKey() === now) build();
            }, STEADY);
    });

    // Leaving aborts the run when the owning scope (component / manual `effectScope`)
    // is disposed. That publishes nothing, so take the settled state by hand.
    onScopeDispose(() => {
        clearTimeout(timer);
        unsubscribe?.();
        mirror();
    });

    const field = <K extends keyof StitchQueryResult<T>>(
        k: K,
    ): ComputedRef<StitchQueryResult<T>[K]> =>
        computed(() => snapshot.value[k]);

    return {
        status: field('status'),
        data: field('data'),
        error: field('error'),
        chunks: field('chunks'),
        isFetching: field('isFetching'),
        isPending: field('isPending'),
        isError: field('isError'),
        isSuccess: field('isSuccess'),
        isStreaming: field('isStreaming'),
        refetch: () => {
            query.refetch();
        },
        cancel: () => {
            query.cancel();
        },
    };
}

// ---------------------------------------------------------------------------
// useStitch — unary
// ---------------------------------------------------------------------------

/**
 * Run a stitch as a request/response query and re-render on its transitions.
 *
 * `input` and `options` accept a plain value, a `ref`, or a getter — change any
 * of them and the query is re-created (and re-fetched) when a structural key
 * shifts. The in-flight run is aborted when the scope is disposed. The latest
 * `onSuccess` / `onError` are always the ones called; changing them does not re-fetch.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * const { data, isPending, isError, refetch } = useStitch(getUser, () => ({
 *     params: { id: props.id },
 * }));
 * </script>
 *
 * <template>
 *   <Spinner v-if="isPending" />
 *   <Error v-else-if="isError" @retry="refetch" />
 *   <Profile v-else :user="data" />
 * </template>
 * ```
 */
export function useStitch<S extends StitchLike<unknown, never>>(
    stitch: S,
    input: MaybeRefOrGetter<QueryInput<S>>,
    options?: MaybeRefOrGetter<VueUseStitchOptions<QueryOutput<S>>>,
): VueUseStitchResult<QueryOutput<S>>;
export function useStitch<T, Input = unknown>(
    stitch: StitchLike<T, Input>,
    input: MaybeRefOrGetter<Input>,
    options?: MaybeRefOrGetter<VueUseStitchOptions<T>>,
): VueUseStitchResult<T>;
export function useStitch<T>(
    stitch: StitchLike<T>,
    input: MaybeRefOrGetter<unknown>,
    options: MaybeRefOrGetter<VueUseStitchOptions<T>> = {},
): VueUseStitchResult<T> {
    return useStitchInternal<T>(stitch, input, options, false);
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
 * ```vue
 * <script setup lang="ts">
 * const { chunks, isStreaming } = useStitchStream(chat, () => ({
 *     body: { prompt: props.prompt },
 * }));
 * </script>
 * ```
 */
export function useStitchStream<S extends StitchLike<unknown, never>>(
    stitch: S,
    input: MaybeRefOrGetter<QueryInput<S>>,
    options?: MaybeRefOrGetter<VueUseStitchOptions<QueryOutput<S>>>,
): VueUseStitchResult<QueryOutput<S>>;
export function useStitchStream<T, Input = unknown>(
    stitch: StitchLike<T, Input>,
    input: MaybeRefOrGetter<Input>,
    options?: MaybeRefOrGetter<VueUseStitchOptions<T>>,
): VueUseStitchResult<T>;
export function useStitchStream<T>(
    stitch: StitchLike<T>,
    input: MaybeRefOrGetter<unknown>,
    options: MaybeRefOrGetter<VueUseStitchOptions<T>> = {},
): VueUseStitchResult<T> {
    return useStitchInternal<T>(stitch, input, options, true);
}
