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
    CreateStitchQueryOptions,
    QueryInput,
    QueryOutput,
    StitchLike,
    StitchQuery,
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
    readonly isPending: ComputedRef<boolean>;
    readonly isError: ComputedRef<boolean>;
    readonly isSuccess: ComputedRef<boolean>;
    readonly isStreaming: ComputedRef<boolean>;
    /** Abort the in-flight run and re-run from scratch. */
    refetch: () => void;
    /** Abort the in-flight run, if any. */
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

// A structural key of the input so an equal-shaped literal does not re-create the
// handle, but `{ id: 1 }` → `{ id: 2 }` does. Mirrors `@stitchapi/react`.
//
// The CHANGE KEY: a string that differs whenever the input differs, so the handle is re-created
// (and the call re-run) exactly when it should be. It is NOT the query key, and the difference is
// the point: `stitchKey.input` digests every secret for a key that is persisted and shown in
// devtools, while this one keeps the raw values so a changed `Authorization` header is a change.
// So it never leaves this module — not returned, not logged, not exported, never in a query key —
// and lives only as a dependency in memory. `@stitchapi/react` carries the same private copy.
//
// Deterministic for every input: the runtime-only `signal` / `onProgress` are dropped (an inline
// `onProgress` is a fresh function each render and would loop), record keys are sorted, a `bigint`
// is written as its digits plus `n` (`JSON.stringify` throws on it, and the old fallback — a
// random key — refetched on every render), a function or `undefined` as a bare `u`, and a cycle
// as a `[Circular]` marker rather than an exception.
function changeKey(input: unknown): string {
    if (input === null || input === undefined) return 'null';
    if (typeof input !== 'object' || Array.isArray(input))
        return serialise(input, []);
    const {
        signal: _signal,
        onProgress: _onProgress,
        ...rest
    } = input as { signal?: unknown; onProgress?: unknown } & Record<
        string,
        unknown
    >;
    return serialise(rest, []);
}

function serialise(value: unknown, ancestors: object[]): string {
    if (typeof value === 'bigint') return `${value.toString()}n`;
    if (
        value === undefined ||
        typeof value === 'function' ||
        typeof value === 'symbol'
    )
        return 'u';
    if (typeof value !== 'object' || value === null)
        return JSON.stringify(value);
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function')
        return JSON.stringify(value);
    if (ancestors.includes(value)) return '"[Circular]"';
    ancestors.push(value);
    const out = Array.isArray(value)
        ? `[${value.map((v) => serialise(v, ancestors)).join(',')}]`
        : `{${Object.keys(value)
              .sort()
              .map(
                  (k) =>
                      `${JSON.stringify(k)}:${serialise((value as Record<string, unknown>)[k], ancestors)}`,
              )
              .join(',')}}`;
    ancestors.pop();
    return out;
}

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
        // Seed with a synchronous read below once the first handle exists; this
        // placeholder is replaced before any consumer can observe it.
        undefined as unknown as StitchQueryResult<T>,
    );

    let query: StitchQuery<T> | undefined;
    let unsubscribe: (() => void) | undefined;

    // (Re)build the handle for the current input/options. Tears down the previous
    // one first so a superseded run can't keep publishing.
    function build(): void {
        unsubscribe?.();
        query?.destroy();

        const opts = toValue(options);
        const resolvedInput = toValue(input);
        query = createStitchQuery<T>(
            stitch,
            resolvedInput,
            compact({
                streaming,
                mode: opts.mode,
                enabled: opts.enabled,
                onSuccess: opts.onSuccess,
                onError: opts.onError,
            }),
        );

        // Seed synchronously (the store may already be `pending`), then track.
        snapshot.value = query.getSnapshot();
        unsubscribe = query.subscribe(() => {
            // `query` is non-null here — the listener can only fire while the
            // handle that registered it is live.
            snapshot.value = query!.getSnapshot();
        });
    }

    build();

    // Re-create the handle (and re-fetch) when a structural key of the input or
    // the streaming-relevant options change. A stable name for the stitch (via
    // `stitchKey.name`, NOT the raw `name` — so two nameless stitches on different paths
    // don't share a dep key) joins the key so two stitches with the same input
    // still differ.
    const name = stitchKey.name(stitch);
    const depKey = (): string => {
        const opts = toValue(options);
        return JSON.stringify([
            name,
            changeKey(toValue(input)),
            streaming,
            opts.mode ?? null,
            opts.enabled ?? null,
        ]);
    };
    watch(depKey, () => build());

    // Drop listeners and abort the run when the owning scope (component / manual
    // `effectScope`) is disposed.
    onScopeDispose(() => {
        unsubscribe?.();
        query?.destroy();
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
        isPending: field('isPending'),
        isError: field('isError'),
        isSuccess: field('isSuccess'),
        isStreaming: field('isStreaming'),
        refetch: () => query?.refetch(),
        cancel: () => query?.cancel(),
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
 * shifts. The in-flight run is aborted when the scope is disposed.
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
