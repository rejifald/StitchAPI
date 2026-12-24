// `seam`: a long-lived entity that stitches BELONG to (ADR 0002). Unlike a plain config fragment
// or factory (which shares config only), a seam shares **runtime**: one `store`, one `vault`, one
// trace sink, and one throttle bucket, plus a registry/lifecycle (`flush`/`close`). Its decisive
// job is the trusted principal boundary: `seam.as(req.user.id)` binds identity in the closure, so
// a caller can never name another principal (the principal is never in `StitchInput`). Auth is
// principal-scoped (separate sessions, no bleed); throttle stays shared (one bucket).
import { processWide } from './process-wide';
import {
    type Fragment,
    type SharedRuntime,
    compose,
    makeStitch,
    redactConfig,
    resolveTrace,
} from './stitch';
import {
    type Throttle,
    chainThrottle,
    createStoreThrottle,
    memoryStore,
    vaultView,
} from './store';
import { graphqlSurface } from './surface';
import type {
    Clock,
    PrincipalSeam,
    RedactedStitchConfig,
    Seam,
    SeamConfig,
    Stitch,
    StitchConfig,
    StitchStore,
    ThrottleOptions,
    TraceSink,
} from './types';
import { envelope, systemClock } from './util';

// Per-seam id so the shared bucket's store-counter key never collides across seams sharing a store.
// Process-wide: a process can hold two copies of `seam` (the CJS and ESM builds side by side, or two
// installed versions), and a counter per copy would hand two seams that share a store the same id.
// See `processWide`.
const seamIds = (): Set<string> =>
    processWide('stitchapi.seamIds/1', Set<string>);

// The seam builds throttles from the RAW authoring config (before `compose` runs for the member),
// so expand the P12 rate-string shorthand here: `'2/s'` ≡ `{ rate: '2/s' }`.
const throttleOptions = (
    t: StitchConfig['throttle'],
): ThrottleOptions | undefined => envelope(t, 'rate');

/**
 * The seam's shared throttle bucket. Member stitches all acquire it under ONE seam-stable key, so
 * the budget (rate + in-process concurrency) pools across every stitch — "one shared bucket"
 * (ADR 0002 §3). `pool: 'host'` keeps the engine's per-host key instead (pools per host).
 */
function seamBucket(
    opts: ThrottleOptions | undefined,
    store: StitchStore,
    seamId: string,
    clock: Clock,
): Throttle {
    const inner = createStoreThrottle(opts, store, clock);
    if (opts?.pool === 'host') return inner; // host key already pools across the seam
    const key = `seam:${seamId}`;
    return {
        // Re-key every acquire onto the one seam-stable key, forwarding the acquire options (e.g.
        // `rateOnly` for streaming members — ADR 0005 Decision 12) so the bucket charges rate
        // without taking a concurrency slot for a stream.
        acquire: (_key, opts) => inner.acquire(key, opts),
        release: () => {
            inner.release(key);
        },
    };
}

// The runtime + registry shared by a seam and all the principal handles derived from it.
interface SharedSeam {
    fragment: Partial<StitchConfig>;
    store: StitchStore;
    vault: StitchStore; // the namespaced view; its backend is `fragment.vault ?? store`
    trace: TraceSink;
    throttle: Throttle;
    clock: Clock;
    stitches: Stitch[]; // registry of root-created stitches (lifecycle/introspection)
}

// The member-builder, closed over the seam's shared runtime and the bound `principal` (undefined
// for the root). Shared by the root and every principal handle so a member is constructed the same
// way regardless of which handle created it.
function makeBuild(shared: SharedSeam, principal: string | undefined) {
    return <T>(
        config: string | Partial<StitchConfig>,
        isGql = false,
    ): Stitch<T> => {
        // A bare string is the `path` shorthand; either way copy, so the mutations below never
        // reach into the caller's own config object.
        const own: Partial<StitchConfig> = { ...envelope(config, 'path') };
        // A member's OWN throttle STACKS on the seam bucket (tighten-only, ADR 0002 §5): the engine
        // keys it per-stitch, so it limits just this stitch ON TOP OF the shared budget — it can
        // add a stricter gate but never replace or escape the seam's.
        const local = own.throttle
            ? createStoreThrottle(
                  throttleOptions(own.throttle),
                  shared.store,
                  shared.clock,
              )
            : undefined;
        const throttle = local
            ? chainThrottle([shared.throttle, local])
            : shared.throttle;

        // A member's `extends` may be the single-fragment shorthand (P7) — fold it into the list.
        const ownExtends =
            own.extends === undefined
                ? []
                : Array.isArray(own.extends)
                  ? own.extends
                  : [own.extends];
        const cfg: Partial<StitchConfig> = {
            ...own,
            // `extends` is `AtLeastOne<StitchConfig>`-based because P20 bans an empty object in a
            // slot a CONSUMER writes down. `shared.fragment` is not written down by anyone: it is
            // the layer this seam assembled from its own `SeamConfig`, and `seam()` with no options
            // legitimately assembles an empty one. The cast asserts that provenance — it is the one
            // site that puts an internally built partial into the authored-layer slot.
            extends: [shared.fragment as Fragment, ...ownExtends],
        };
        if (isGql) {
            cfg.kind = graphqlSurface;
            cfg.pick = own.pick ?? 'data';
            // Default the endpoint to `/graphql` when the member gives neither `url` nor `path`
            // (method/body shaping is the surface's).
            if (own.url === undefined && own.path === undefined)
                cfg.path = '/graphql';
        }

        const runtime: SharedRuntime = {
            store: shared.store,
            vault: shared.vault,
            trace: shared.trace,
            throttle,
            clock: shared.clock,
        };
        if (principal !== undefined) runtime.principal = principal;
        // Only the root seam accrues a registry; per-principal handles are ephemeral (one per
        // request), so they don't retain their stitches — that would grow unbounded.
        if (principal === undefined)
            runtime.register = (s) => {
                shared.stitches.push(s);
            };
        return makeStitch<T>(cfg, runtime);
    };
}

// The shared fragment, redacted (no live store/vault/auth/adapter) — exfil-at-rest (§4/§6).
function sharedConfig(shared: SharedSeam): RedactedStitchConfig {
    return redactConfig(compose(shared.fragment));
}

// A principal-bound handle: creates members carrying the principal, can re-bind via `as`, but is
// deliberately **lifecycle-free**. `flush` / `close` / `invalidate` act on the runtime EVERY
// principal shares, so they belong to the root seam alone — handing them on a per-request handle
// would let the least-trusted caller tear down (or cache-bust) the shared surface (ADR 0002 §2).
function principalHandle(shared: SharedSeam, principal: string): PrincipalSeam {
    const build = makeBuild(shared, principal);
    return {
        // `build` is generic at runtime; the inferring overloads come from the interface the object
        // literal is checked against (the function return type). `stitch` satisfies its loose
        // fallback overload (`stitch<T>(config: string | Partial<StitchConfig>)`) as-is. `graphql`
        // has ONLY the single inferring `InputOf<C>` overload, and after #76 widened `InputOf` (it
        // now reads `extends`-fragment schemas) the loose `build` body is no longer a clean supertype
        // of that return under an unresolved `C` — so `graphql` needs the `as`. Sound — runtime is
        // identical; only the static call-arg richness is restored.
        stitch: (config: string | Partial<StitchConfig>) => build(config),
        graphql: ((config: Partial<StitchConfig> & { document: string }) =>
            build(config, true)) as PrincipalSeam['graphql'],
        as: (p) => principalHandle(shared, p),
        get __config() {
            return sharedConfig(shared);
        },
        __seam: true,
    };
}

// The root seam: the member-builder PLUS the shared-runtime levers (`invalidate` / `flush` /
// `close`) over the runtime it owns.
function rootHandle(shared: SharedSeam): Seam {
    const build = makeBuild(shared, undefined);
    return {
        // See `principalHandle`: only `graphql` (single inferring overload) needs the `as` to
        // restore its rich `InputOf<C>` return after #76 widened `InputOf`; `stitch` satisfies its
        // loose fallback overload as-is.
        stitch: (config: string | Partial<StitchConfig>) => build(config),
        graphql: ((config: Partial<StitchConfig> & { document: string }) =>
            build(config, true)) as Seam['graphql'],
        as: (p) => principalHandle(shared, p),
        // Bulk cache invalidation over the seam's shared store (ADR 0003 §8). No argument bumps
        // the cache-wide generation; a member `stitch` bumps just that stitch's generation. The
        // cache engine is reached lazily — a seam with no cached members never loads it.
        async invalidate(stitch?: Stitch) {
            const m = await import('./cache');
            // The id the engine namespaces this stitch's entries under comes from the RAW config
            // (`cacheStitchId(cfg)` — a string-form stitch's id IS its URL, query secrets and
            // all). The public `__config` scrubs that path for display, so reading it here would
            // bump a generation no entry lives under and silently invalidate nothing. A stub
            // (`test-stub`) has no `__rawConfig`; its `__config` is all there is.
            const cfg = (stitch as { __rawConfig?: StitchConfig } | undefined)
                ?.__rawConfig;
            await m.bumpCacheGeneration(
                shared.store,
                stitch ? m.cacheStitchId(cfg ?? stitch.__config) : undefined,
            );
        },
        async flush() {
            await shared.trace.flush?.();
        },
        async close() {
            try {
                await shared.trace.flush?.();
            } finally {
                // A trace sink that cannot flush must not leave the connections open.
                await shared.store.close?.();
                // A separate vault backend is a second connection the seam opened, so it closes
                // too; the default vault is a lens over `store`, already closed above.
                const backend = shared.fragment.vault;
                if (backend && backend !== shared.store)
                    await backend.close?.();
                shared.stitches.length = 0;
            }
        },
        get __config() {
            return sharedConfig(shared);
        },
        __seam: true,
    };
}

/**
 * Create a seam — the primitive for any **shared surface** (a third-party API, an internal
 * service). Pass the shared defaults its stitches inherit (baseUrl, headers, throttle, retry,
 * auth, sink, and a `vault` backend when the secrets want hardening). Members are created with
 * `.stitch()` / `.graphql()`; bind a principal with `.as(id)`; flush/close via the lifecycle.
 */
// NOTE: deliberately NOT generic. `MultipartOnlyOnMultipartBody` needs to capture the argument
// type, and capturing it here would suppress excess-property checking on the object literal — which
// is the ONLY thing enforcing that a seam fragment cannot declare `input`/`output` (`SeamConfig`
// Omits both; see `extends-inference.test-d.ts` §8). That structural guarantee is worth more than
// catching a dead `multipart` on the seam fragment, which every member surface still catches.
export function seam(options: SeamConfig = {}): Seam {
    const fragment = options as Partial<StitchConfig>;
    const store = fragment.store ?? memoryStore();
    const clock = fragment.clock ?? systemClock;
    // ONE vault view for the whole seam, so every member's sessions land in the same namespace
    // over the same backend — the engine's per-stitch fallback (`cfg.vault ?? store`) never runs
    // for a member, because the seam injects this on the shared runtime.
    const vault = vaultView(fragment.vault ?? store);
    const trace = resolveTrace(fragment.trace);
    const seamId = `s${seamIds().size + 1}`;
    seamIds().add(seamId);
    const shared: SharedSeam = {
        fragment,
        store,
        clock,
        vault,
        trace,
        throttle: seamBucket(
            throttleOptions(fragment.throttle),
            store,
            seamId,
            clock,
        ),
        stitches: [],
    };
    return rootHandle(shared);
}
