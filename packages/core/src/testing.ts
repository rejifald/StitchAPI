/**
 * Conformance kit for StitchAPI's pluggable seams — published as
 * `stitchapi/testing`.
 *
 * Every seam in the core is a contract, not a dependency: the transport
 * ({@link Adapter}), the state store ({@link StitchStore}), and the trace sink
 * ({@link TraceSink}) each have a small documented surface, core ships only
 * platform defaults for them, and vendor implementations live in their own
 * packages. ANY implementation that passes its seam's member of
 * {@link conformance} here is a valid seam implementation — third-party
 * authors run the kit in their own CI to prove compliance without depending on
 * StitchAPI internals.
 *
 * The seam is the dimension, so it is the name: `conformance.store`,
 * `conformance.adapter`, `conformance.sink`, `conformance.fingerprint`.
 *
 * Framework-agnostic and browser-safe by design: every verifier is a plain
 * function that RETURNS a {@link ContractReport} (no vitest/jest imports, no
 * `node:*` modules, no `process.env`), so it runs inside any test runner — or
 * a browser. Pair with {@link conformance.assert} for a one-line test body.
 */
import type { SchemaFingerprint, SchemaFingerprinter } from './fingerprint';
import { type StandardSchemaV1, isStandardSchema } from './standard-schema';
import type {
    Adapter,
    AdapterRequest,
    StitchEvent,
    StitchStore,
    TraceSink,
} from './types';
import { parseDuration, stripTrailingSlashes } from './util';

/**
 * The outcome of one {@link conformance} verifier run.
 *
 * Rules are checked independently — one violation never masks another — so a
 * failing report lists EVERY broken rule, each with a human-readable detail.
 */
export interface ContractReport {
    /**
     * Which seam was verified — `'store'`, `'adapter'`, `'sink'` or
     * `'fingerprint'`, one per {@link conformance} member. This is the
     * dimension the namespace is keyed by.
     */
    seam: string;
    /** `true` when every rule passed. */
    ok: boolean;
    /** Names of the rules that passed. */
    passed: string[];
    /** One entry per failed rule. Empty when `ok` is `true`. */
    violations: { rule: string; detail: string }[];
}

/**
 * Assert half of {@link conformance}; the namespace carries the contract.
 * Internal — the entry exports the namespace, not this.
 *
 * Throw one readable `Error` listing every violation in `report`; a no-op when
 * the report is clean. The one-liner for user test bodies:
 *
 * ```ts
 * conformance.assert(await conformance.store(() => myStore()));
 * ```
 */
function assertConformance(report: ContractReport): void {
    if (report.ok) return;
    const lines = report.violations
        .map((v) => `  - ${v.rule}: ${v.detail}`)
        .join('\n');
    throw new Error(
        `StitchAPI ${report.seam} contract: ${report.violations.length} violation(s), ` +
            `${report.passed.length} rule(s) passed\n${lines}`,
    );
}

// ---------------------------------------------------------------------------
// rule runner + tiny assertion helpers (no test framework)
// ---------------------------------------------------------------------------

type Rule = [name: string, run: () => void | Promise<void>];

// Run every rule, catching each independently so one violation cannot mask
// the others; a thrown Error's message becomes the violation detail.
async function runRules(seam: string, rules: Rule[]): Promise<ContractReport> {
    const passed: string[] = [];
    const violations: { rule: string; detail: string }[] = [];
    for (const [rule, run] of rules) {
        try {
            await run();
            passed.push(rule);
        } catch (error) {
            violations.push({ rule, detail: detailOf(error) });
        }
    }
    return { seam, ok: violations.length === 0, passed, violations };
}

const detailOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

function show(value: unknown): string {
    if (value === undefined) return 'undefined';
    try {
        return JSON.stringify(value);
    } catch {
        return '[unserializable value]';
    }
}

// Key-order-insensitive structural comparison via a stable JSON encoding.
function stable(value: unknown): string {
    return JSON.stringify(value, (_key, v: unknown) =>
        v !== null && typeof v === 'object' && !Array.isArray(v)
            ? Object.fromEntries(
                  Object.entries(v as Record<string, unknown>).sort(
                      ([a], [b]) => a.localeCompare(b),
                  ),
              )
            : v,
    );
}

function expectDeepEqual(
    actual: unknown,
    expected: unknown,
    label: string,
): void {
    if (stable(actual) !== stable(expected)) {
        throw new Error(
            `${label}: expected ${show(expected)}, got ${show(actual)}`,
        );
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Accept the documented AdapterResult body contract ("parsed JSON when
// possible, else text"): an already-parsed object, or raw JSON text.
function asJsonObject(body: unknown, label: string): Record<string, unknown> {
    let value = body;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch {
            /* fall through to the type check below */
        }
    }
    if (isRecord(value)) return value;
    throw new Error(`${label}: expected a JSON object, got ${show(body)}`);
}

// ---------------------------------------------------------------------------
// store contract
// ---------------------------------------------------------------------------

/**
 * Store seam of {@link conformance}; the namespace carries the contract.
 * Internal — the entry exports the namespace, not this.
 *
 * Verify that a {@link StitchStore} implementation honors the store contract
 * the engine relies on for throttle state, the response cache and auth/session
 * state. The rules come in four groups, one per capability, and a group runs
 * only when the store HAS that capability — only `get`/`set` are required, so
 * a store passes by honoring the groups it implements (#882):
 *
 * - **base** (always) — `set`/`get` round-trips a value, a safe integer
 *   included (it must come back as a `number`); a missing key resolves to
 *   `undefined`; a second `set` overwrites; `set(key, undefined)` deletes;
 *   writes are isolated by key. `set(key, value, ttl)` expires the
 *   value after `ttl` ms; a `set` without `ttl` does not expire.
 * - **counter** (`increment`) — initializes a missing key to 1, increments an
 *   existing counter, is ATOMIC within a process (20 concurrent calls return
 *   1..20 exactly), restarts at 1 once its TTL window lapses, and counters are
 *   isolated by key.
 * - **pacing** (`reserve`, ADR 0024) — the GCRA cell's arithmetic, atomicity
 *   and key isolation.
 * - **lease** (`lease` + `release`, ADR 0025) — the semaphore's cap, release,
 *   renewal, expiry, idempotent release, atomicity and key isolation, and that
 *   neither a shorter lease nor a release cuts another holder's lease short.
 *   Checked only when BOTH verbs are present, since the contract pairs them — a
 *   store with just one of the two is itself a violation.
 *
 * A missing group is not a violation, so the report alone does not tell you a
 * verb went missing: a store that ships a capability should also assert it is
 * there (`typeof store.increment === 'function'`) beside its conformance run.
 *
 * TTL rules use real timers with a small window (default 60ms); raise
 * `opts.ttl` for backends with coarser expiry. Keys are namespaced per run,
 * so reruns against a persistent backend (Redis, Postgres, ...) never collide.
 *
 * @param makeStore Factory for the store under test; awaited, so it may
 *   connect to a real backend.
 * @param opts `ttl` — the expiry window the TTL rules use, as ms or a
 *   duration string (`'250ms'`, `'1s'`). Default 60ms.
 */
async function verifyStoreContract(
    makeStore: () => StitchStore | Promise<StitchStore>,
    opts?: {
        /** Expiry window the TTL rules use — ms, or a duration string. Default 60ms. */
        ttl?: number | string;
    },
): Promise<ContractReport> {
    const ttlMs = parseDuration(opts?.ttl) ?? 60;
    const store = await makeStore();
    const ns = `stitch-conformance:${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2)}`;
    const k = (rule: string): string => `${ns}:${rule}`;

    const rules: Rule[] = [
        [
            'set/get: round-trips a value',
            async () => {
                await store.set(k('rt'), { kit: 'stitchapi', n: 7 });
                expectDeepEqual(
                    await store.get(k('rt')),
                    { kit: 'stitchapi', n: 7 },
                    'get after set',
                );
            },
        ],
        [
            // Bulk cache invalidation (cache.ts `bumpCacheGeneration`) writes a plain integer with
            // `set` and `asNum` reads it back, treating anything that is not a number as 0. A
            // store that stringifies numbers therefore turns `invalidate()` into a silent no-op,
            // so the value must come back as the number it went in as — not as `'4503599627370497'`.
            'set/get: a safe integer round-trips as a number',
            async () => {
                const wanted = 4_503_599_627_370_497; // 2^52 + 1, the top of a generation draw
                await store.set(k('int'), wanted);
                const got = await store.get(k('int'));
                if (got !== wanted)
                    throw new Error(
                        `expected the number ${wanted}, got ${show(got)} (${typeof got})`,
                    );
            },
        ],
        [
            'get: a missing key resolves to undefined',
            async () => {
                const value = await store.get(k('missing'));
                if (value !== undefined) {
                    throw new Error(`expected undefined, got ${show(value)}`);
                }
            },
        ],
        [
            'set: overwrite replaces the value',
            async () => {
                await store.set(k('ow'), 'first');
                await store.set(k('ow'), 'second');
                expectDeepEqual(
                    await store.get(k('ow')),
                    'second',
                    'get after overwrite',
                );
            },
        ],
        [
            // The response cache (ADR 0003 §8) does exact invalidation and LRU eviction with
            // `set(key, undefined)` — a delete that needs no contract extension. A conforming
            // store must drop the key, so a later `get` resolves to undefined.
            'set: set(key, undefined) deletes the entry',
            async () => {
                await store.set(k('del'), 'present');
                expectDeepEqual(
                    await store.get(k('del')),
                    'present',
                    'get before delete',
                );
                await store.set(k('del'), undefined);
                const after = await store.get(k('del'));
                if (after !== undefined) {
                    throw new Error(
                        `set(key, undefined) did not delete: got ${show(after)}`,
                    );
                }
            },
        ],
        [
            'set: a ttl entry expires',
            async () => {
                await store.set(k('ttl'), 'soon-gone', ttlMs);
                expectDeepEqual(
                    await store.get(k('ttl')),
                    'soon-gone',
                    'get before expiry',
                );
                await sleep(ttlMs + 50);
                const after = await store.get(k('ttl'));
                if (after !== undefined) {
                    throw new Error(
                        `value survived its ${ttlMs}ms TTL: got ${show(after)}`,
                    );
                }
            },
        ],
        [
            'set: no ttl means no expiry',
            async () => {
                await store.set(k('keep'), 'kept');
                await sleep(ttlMs + 50);
                expectDeepEqual(
                    await store.get(k('keep')),
                    'kept',
                    'get without ttl after a wait',
                );
            },
        ],
        [
            'keys: writes are isolated by key',
            async () => {
                await store.set(k('iso-a'), 'a');
                await store.set(k('iso-b'), 'b');
                expectDeepEqual(await store.get(k('iso-a')), 'a', 'iso-a');
                expectDeepEqual(await store.get(k('iso-b')), 'b', 'iso-b');
            },
        ],
    ];

    // The counter is OPTIONAL too (#882): nothing in core needs it but the throttle's counter
    // fallback, and a get/set-only backend (Workers KV) has no atomic read-modify-write to build
    // one from. Same rule as the two capabilities below — checked only when the store claims it,
    // and held to the same meaning by every store that does.
    if (store.increment) {
        const increment = store.increment.bind(store);
        rules.push(
            [
                'increment: initializes a missing key to 1',
                async () => {
                    const first = await increment(k('init'), 5_000);
                    if (first !== 1) {
                        throw new Error(`expected 1, got ${show(first)}`);
                    }
                },
            ],
            [
                'increment: increments an existing counter',
                async () => {
                    await increment(k('seq'), 5_000);
                    const second = await increment(k('seq'), 5_000);
                    if (second !== 2) {
                        throw new Error(`expected 2, got ${show(second)}`);
                    }
                },
            ],
            [
                'increment: 20 concurrent calls net exactly +20',
                async () => {
                    const results = await Promise.all(
                        Array.from({ length: 20 }, () =>
                            increment(k('atomic'), 5_000),
                        ),
                    );
                    const sorted = [...results].sort((a, b) => a - b);
                    const wanted = Array.from({ length: 20 }, (_, i) => i + 1);
                    expectDeepEqual(
                        sorted,
                        wanted,
                        'sorted results of 20 concurrent increments (non-atomic stores collide)',
                    );
                },
            ],
            [
                'increment: the counter expires after its ttl',
                async () => {
                    await increment(k('window'), ttlMs);
                    await sleep(ttlMs + 50);
                    const restarted = await increment(k('window'), ttlMs);
                    if (restarted !== 1) {
                        throw new Error(
                            `expected a fresh window to restart at 1, got ${show(restarted)}`,
                        );
                    }
                },
            ],
            [
                'increment: counters are isolated by key',
                async () => {
                    // Counters live under their own keys, never a shared one: iso-n's first
                    // increment lands at 1, an increment on a different key (iso-m) must not
                    // advance it, so iso-n's next increment is 2.
                    const isoN = await increment(k('iso-n'), 5_000);
                    if (isoN !== 1) {
                        throw new Error(
                            `expected iso-n to start at 1, got ${show(isoN)}`,
                        );
                    }
                    const isoM = await increment(k('iso-m'), 5_000);
                    if (isoM !== 1) {
                        throw new Error(
                            `expected iso-m to start at 1, got ${show(isoM)}`,
                        );
                    }
                    const isoNAgain = await increment(k('iso-n'), 5_000);
                    if (isoNAgain !== 2) {
                        throw new Error(
                            `increment on iso-m leaked into iso-n: expected 2, got ${show(isoNAgain)}`,
                        );
                    }
                },
            ],
        );
    }

    // `reserve` is OPTIONAL (ADR 0024) — an eventually-consistent backend has no atomic
    // read-compute-write to build the cell from, and a store without it is fully supported. So
    // these rules are ADDED only when the store claims the verb: a store that omits it is not
    // failing the contract, but one that ships it must mean the same thing by it as everyone else,
    // or the fleet-wide pacing it unlocks is worse than the fallback it replaced.
    if (store.reserve) {
        const reserve = store.reserve.bind(store);
        rules.push(
            [
                'reserve: a cold cursor grants at the instant asked for',
                async () => {
                    const at = await reserve(k('cold'), 1_000, 10_000, 60_000);
                    if (at !== 10_000)
                        throw new Error(
                            `expected a cold cursor to grant at now (10000), got ${show(at)}`,
                        );
                },
            ],
            [
                'reserve: successive grants advance by exactly one spacing',
                async () => {
                    const key = k('seq');
                    const first = await reserve(key, 500, 1_000, 60_000);
                    const second = await reserve(key, 500, 1_000, 60_000);
                    const third = await reserve(key, 500, 1_000, 60_000);
                    expectDeepEqual(
                        [first, second, third],
                        [1_000, 1_500, 2_000],
                        'three grants on one cursor, same `now`',
                    );
                },
            ],
            [
                'reserve: a `now` past the cursor moves it forward (idle reset)',
                async () => {
                    const key = k('idle');
                    await reserve(key, 500, 1_000, 60_000); // cell → 1500
                    const after = await reserve(key, 500, 9_000, 60_000);
                    if (after !== 9_000)
                        throw new Error(
                            `expected max(now, cell) = 9000 after an idle gap, got ${show(after)}`,
                        );
                },
            ],
            [
                'reserve: 20 concurrent grants are 20 distinct, evenly spaced instants',
                async () => {
                    // The atomicity rule, and the whole reason the verb exists: a non-atomic
                    // read-compute-write hands several callers the SAME instant, which is exactly
                    // the fleet-wide burst the cell is meant to remove.
                    const results = await Promise.all(
                        Array.from({ length: 20 }, () =>
                            reserve(k('atomic-cursor'), 100, 5_000, 60_000),
                        ),
                    );
                    const sorted = [...results].sort((a, b) => a - b);
                    const wanted = Array.from(
                        { length: 20 },
                        (_, i) => 5_000 + i * 100,
                    );
                    expectDeepEqual(
                        sorted,
                        wanted,
                        'sorted results of 20 concurrent reservations (a non-atomic cell collides)',
                    );
                },
            ],
            [
                'reserve: cursors are isolated by key',
                async () => {
                    await reserve(k('cur-a'), 500, 1_000, 60_000);
                    const b = await reserve(k('cur-b'), 500, 1_000, 60_000);
                    if (b !== 1_000)
                        throw new Error(
                            `a reservation on cur-a leaked into cur-b: expected 1000, got ${show(b)}`,
                        );
                },
            ],
        );
    }
    // The semaphore pair (ADR 0025) — optional, and checked only when BOTH are present, since the
    // contract says implement both or neither. A store that leases must mean the same thing by it
    // as everyone else, or a fleet-wide concurrency cap is worse than the per-process one.
    //
    // Half a pair is itself a violation, and the one the group below would never see: the
    // throttle needs both verbs and quietly falls back to a per-process semaphore without them,
    // so a store shipping only one would pass every other rule while never being fleet-wide.
    if (!store.lease !== !store.release)
        rules.push([
            'lease/release: the pair is implemented together or not at all',
            () => {
                const [has, lacks] = store.lease
                    ? ['lease', 'release']
                    : ['release', 'lease'];
                throw new Error(
                    `the store implements \`${has}\` without \`${lacks}\`; the throttle ignores a half pair`,
                );
            },
        ]);
    if (store.lease && store.release) {
        const lease = store.lease.bind(store);
        const free = store.release.bind(store);
        rules.push(
            [
                'lease: fills to the concurrency cap, then refuses',
                async () => {
                    const key = k('sem');
                    const got = [];
                    for (const t of ['a', 'b', 'c'])
                        got.push(await lease(key, t, 2, 60_000, 1_000));
                    expectDeepEqual(
                        got,
                        [true, true, false],
                        'three callers against a 2-slot semaphore',
                    );
                },
            ],
            [
                'lease: releasing frees a slot for the next caller',
                async () => {
                    const key = k('sem-free');
                    await lease(key, 'a', 1, 60_000, 1_000);
                    if (await lease(key, 'b', 1, 60_000, 1_000))
                        throw new Error(
                            'b took a slot while a held the only one',
                        );
                    await free(key, 'a');
                    if (!(await lease(key, 'b', 1, 60_000, 1_000)))
                        throw new Error("b did not get a's released slot");
                },
            ],
            [
                'lease: re-leasing the same token renews, it does not take a second slot',
                async () => {
                    const key = k('sem-renew');
                    await lease(key, 'a', 1, 60_000, 1_000);
                    if (!(await lease(key, 'a', 1, 60_000, 2_000)))
                        throw new Error('a could not renew its own lease');
                    // If the renewal had consumed the second slot, b would be refused below on a
                    // 2-slot semaphore.
                    const key2 = k('sem-renew2');
                    await lease(key2, 'a', 2, 60_000, 1_000);
                    await lease(key2, 'a', 2, 60_000, 2_000);
                    if (!(await lease(key2, 'b', 2, 60_000, 2_000)))
                        throw new Error(
                            'a renewal consumed a slot: b was refused on a 2-slot semaphore',
                        );
                },
            ],
            [
                'lease: a lapsed holder frees its slot without releasing',
                async () => {
                    // The reason leases exist: a holder that crashes never calls release, so the
                    // expiry is what returns its slot. `now` is a parameter, so this needs no
                    // sleeping — just ask again from a later instant.
                    const key = k('sem-lapse');
                    await lease(key, 'a', 1, 1_000, 1_000); // a holds until 2_000
                    if (await lease(key, 'b', 1, 1_000, 1_500))
                        throw new Error("b took a's slot before it lapsed");
                    if (!(await lease(key, 'b', 1, 1_000, 2_500)))
                        throw new Error("a's lapsed slot was not reclaimed");
                },
            ],
            [
                'release: releasing an unheld token is a no-op, not an error',
                async () => {
                    const key = k('sem-idem');
                    await free(key, 'never-held');
                    await lease(key, 'a', 1, 60_000, 1_000);
                    await free(key, 'a');
                    await free(key, 'a'); // twice
                    if (!(await lease(key, 'b', 1, 60_000, 1_000)))
                        throw new Error(
                            'a double release corrupted the semaphore',
                        );
                },
            ],
            [
                'lease: 20 concurrent callers, 5 slots — exactly 5 win',
                async () => {
                    // The atomicity rule. A non-atomic read-compute-write lets several callers
                    // each see room and all take the last slot, which is precisely the
                    // over-admission a fleet-wide cap exists to prevent.
                    const key = k('sem-atomic');
                    const results = await Promise.all(
                        Array.from({ length: 20 }, (_, i) =>
                            lease(key, `t${i}`, 5, 60_000, 1_000),
                        ),
                    );
                    const won = results.filter(Boolean).length;
                    if (won !== 5)
                        throw new Error(
                            `expected exactly 5 of 20 concurrent callers to win a slot, got ${won}`,
                        );
                },
            ],
            [
                'lease: a shorter lease on the key never frees a longer holder early',
                async () => {
                    // Stitches may share a key with different `throttle.lease` values, so a backend
                    // that expires the whole entry must size that expiry by its LONGEST holder,
                    // never by the last writer. Real time has to pass, because the entry lapses on
                    // the backend's clock: twice the short ttl, plus slack, since keeping an entry
                    // for `ttl * 2` is a common choice.
                    const granted = k('sem-mixed');
                    const refused = k('sem-mixed-full');
                    const later = 1_000 + ttlMs; // every short lease below has lapsed by then
                    await lease(granted, 'long', 2, 60_000, 1_000);
                    await lease(granted, 'short', 2, ttlMs, 1_000);
                    await lease(refused, 'long', 1, 60_000, 1_000);
                    await lease(refused, 'short', 1, ttlMs, 1_000);
                    await sleep(ttlMs * 2 + 50);
                    expectDeepEqual(
                        [
                            await lease(granted, 'c', 2, 60_000, later),
                            await lease(granted, 'd', 2, 60_000, later),
                        ],
                        [true, false],
                        'two callers after a short lease lapsed beside a live 60s holder',
                    );
                    if (await lease(refused, 'c', 1, 60_000, later))
                        throw new Error(
                            'a refused short lease cut a live 60s holder loose',
                        );
                },
            ],
            [
                'release: giving one slot back leaves the other holders in place',
                async () => {
                    // `now` here is far behind the wall clock, as it is under an injected `Clock`:
                    // an entry expiry worked out as `expiry - Date.now()` is already in the past.
                    const key = k('sem-rest');
                    await lease(key, 'a', 2, 60_000, 1_000);
                    await lease(key, 'b', 2, 60_000, 1_000);
                    await free(key, 'a');
                    await sleep(ttlMs + 50);
                    expectDeepEqual(
                        [
                            await lease(key, 'c', 2, 60_000, 1_000),
                            await lease(key, 'd', 2, 60_000, 1_000),
                        ],
                        [true, false],
                        'two callers after one of two holders released',
                    );
                },
            ],
            [
                'lease: semaphores are isolated by key',
                async () => {
                    await lease(k('sem-a'), 'a', 1, 60_000, 1_000);
                    if (!(await lease(k('sem-b'), 'a', 1, 60_000, 1_000)))
                        throw new Error('a lease on sem-a leaked into sem-b');
                },
            ],
        );
    }
    return runRules('store', rules);
}

// ---------------------------------------------------------------------------
// adapter contract
// ---------------------------------------------------------------------------

const TEXT_BODY = 'stitch-conformance-text';
const JSON_BODY = { kit: 'stitchapi', numbers: [1, 2, 3] };
const SLOW_DELAY_MS = 300;
const ABORT_AFTER_MS = 25;
const ABORT_PROMPT_MS = 200;

/** The request shape {@link conformance.fixture} consumes. */
export interface FixtureRequest {
    /** HTTP method, any case. */
    method: string;
    /** Path plus optional query string, e.g. `'/echo'` or `'/status/404?x=1'`. */
    path: string;
    /** Request headers with LOWERCASED names — the host lowercases them. */
    headers: Record<string, string>;
    /** Raw request body text, when there is one. */
    body?: string;
}

/** The result {@link conformance.fixture} produces — the response the host is to send. Named
 *  `*Result` per P3: a house-coined PRODUCED shape (it carries the house-only `delay`), so the
 *  `*Response` suffix is not available to it. */
export interface FixtureResult {
    status: number;
    /** Response headers (lowercased names). */
    headers: Record<string, string>;
    /** Raw response body text. */
    body: string;
    /** When set, the host MUST delay sending the response by this many ms. */
    delay?: number;
}

/**
 * Fixture half of {@link conformance}; the namespace carries the contract.
 * Internal — the entry exports the namespace, not this.
 *
 * The echo contract {@link conformance.adapter} verifies a transport
 * against, as a PURE function — request in, response out, no server — so you
 * can mount it on anything: `node:http`, hono, a service worker, ...
 *
 * Routes (matched after stripping any query string):
 *
 * - `GET /status/{code}` → that status, JSON body `{"status":code}`.
 * - ANY `/echo` → 200, JSON body `{ method, headers, body, json }` echoing
 *   the request as the server saw it (`json` is the request body parsed as
 *   JSON, or `null` when absent/unparseable).
 * - `GET /text` → 200 `text/plain` body `"stitch-conformance-text"` with the
 *   response header `x-stitch-echo: text`.
 * - `GET /json` → 200 `application/json` body
 *   `{"kit":"stitchapi","numbers":[1,2,3]}` with `x-stitch-echo: json`.
 * - `GET /slow` → 200 JSON `{"slow":true}` with `delay: 300`.
 * - anything else → 404 JSON `{"error":"not_found"}`.
 *
 * Host duties: lowercase request header names, hand over the raw request body
 * text, and honor `delay` (the in-flight abort rule depends on it).
 */
function adapterContractFixture(req: FixtureRequest): FixtureResult {
    const path = req.path.split('?', 1)[0] ?? req.path;
    const method = req.method.toUpperCase();

    const json = (
        status: number,
        value: unknown,
        headers: Record<string, string> = {},
    ): FixtureResult => ({
        status,
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(value),
    });

    if (path.startsWith('/status/')) {
        const code = Number(path.slice('/status/'.length));
        if (Number.isInteger(code) && code >= 100 && code <= 599) {
            return json(code, { status: code });
        }
    }
    if (path === '/echo') {
        let parsed: unknown = null;
        if (req.body !== undefined && req.body !== '') {
            try {
                parsed = JSON.parse(req.body);
            } catch {
                parsed = null;
            }
        }
        return json(200, {
            method,
            headers: req.headers,
            body: req.body ?? '',
            json: parsed,
        });
    }
    if (path === '/text' && method === 'GET') {
        return {
            status: 200,
            headers: {
                'content-type': 'text/plain; charset=utf-8',
                'x-stitch-echo': 'text',
            },
            body: TEXT_BODY,
        };
    }
    if (path === '/json' && method === 'GET') {
        return json(200, JSON_BODY, { 'x-stitch-echo': 'json' });
    }
    if (path === '/slow' && method === 'GET') {
        return { ...json(200, { slow: true }), delay: SLOW_DELAY_MS };
    }
    return json(404, { error: 'not_found' });
}

/**
 * Adapter seam of {@link conformance}; the namespace carries the contract.
 * Internal — the entry exports the namespace, not this.
 *
 * Verify that an {@link Adapter} implements the transport contract against a
 * host serving {@link conformance.fixture} at `opts.baseUrl`:
 *
 * - Status passthrough: 200/404/500 all RESOLVE — an adapter never throws on
 *   a non-2xx status; only network/abort errors reject.
 * - Request delivery: method, headers, and the JSON-encoded body reach the
 *   server intact.
 * - Response headers are readable using LOWERCASED names (the documented
 *   {@link AdapterResult} case convention).
 * - Body decoding: a `text/plain` body round-trips as a string; an
 *   `application/json` body round-trips as parsed data.
 * - Abort: a pre-aborted `AbortSignal` rejects, and an in-flight abort
 *   rejects promptly instead of waiting out the response.
 *
 * @param adapter The transport under test.
 * @param opts Origin of a server mounting the fixture — a bare string, or
 *   `{ baseUrl }`, e.g. `'http://127.0.0.1:4123'`.
 */
async function verifyAdapterContract(
    adapter: Adapter,
    opts: string | { baseUrl: string },
): Promise<ContractReport> {
    const base = stripTrailingSlashes(
        typeof opts === 'string' ? opts : opts.baseUrl,
    );
    const request = (
        method: string,
        path: string,
        extra?: Partial<AdapterRequest>,
    ): AdapterRequest => ({
        url: `${base}${path}`,
        method,
        headers: {},
        ...extra,
    });

    const expectStatus = async (code: number): Promise<void> => {
        const res = await adapter(request('GET', `/status/${code}`));
        if (res.status !== code) {
            throw new Error(`expected status ${code}, got ${show(res.status)}`);
        }
    };

    const rules: Rule[] = [
        ['status: 200 resolves with status 200', () => expectStatus(200)],
        ['status: 404 resolves without throwing', () => expectStatus(404)],
        ['status: 500 resolves without throwing', () => expectStatus(500)],
        [
            'request: method, headers, and body are delivered',
            async () => {
                const res = await adapter(
                    request('POST', '/echo', {
                        headers: { 'x-stitch-probe': 'alpha' },
                        body: { ping: 'pong', n: 7 },
                    }),
                );
                const echo = asJsonObject(res.body, 'echo response body');
                if (echo['method'] !== 'POST') {
                    throw new Error(
                        `server saw method ${show(echo['method'])}, expected "POST"`,
                    );
                }
                const headers = echo['headers'];
                const probe = isRecord(headers)
                    ? headers['x-stitch-probe']
                    : undefined;
                if (probe !== 'alpha') {
                    throw new Error(
                        `request header x-stitch-probe did not reach the server (saw ${show(probe)})`,
                    );
                }
                expectDeepEqual(
                    echo['json'],
                    { ping: 'pong', n: 7 },
                    'request body as the server saw it',
                );
            },
        ],
        [
            'response: headers are readable with lowercase names',
            async () => {
                const res = await adapter(request('GET', '/json'));
                if (res.headers['x-stitch-echo'] !== 'json') {
                    throw new Error(
                        `expected headers['x-stitch-echo'] === 'json', got ${show(
                            res.headers['x-stitch-echo'],
                        )} — AdapterResult headers must use lowercased names`,
                    );
                }
            },
        ],
        [
            'response: text body round-trips',
            async () => {
                const res = await adapter(request('GET', '/text'));
                expectDeepEqual(res.body, TEXT_BODY, 'text/plain body');
            },
        ],
        [
            'response: JSON body round-trips as parsed data',
            async () => {
                const res = await adapter(request('GET', '/json'));
                expectDeepEqual(res.body, JSON_BODY, 'application/json body');
            },
        ],
        [
            'abort: a pre-aborted signal rejects',
            async () => {
                const controller = new AbortController();
                controller.abort();
                let resolved = false;
                try {
                    await adapter(
                        request('GET', '/json', {
                            signal: controller.signal,
                        }),
                    );
                    resolved = true;
                } catch {
                    /* expected */
                }
                if (resolved) {
                    throw new Error(
                        'adapter resolved although the signal was already aborted',
                    );
                }
            },
        ],
        [
            'abort: an in-flight abort rejects promptly',
            async () => {
                const controller = new AbortController();
                const started = Date.now();
                const pending = adapter(
                    request('GET', '/slow', { signal: controller.signal }),
                );
                const timer = setTimeout(() => {
                    controller.abort();
                }, ABORT_AFTER_MS);
                let outcome: 'resolved' | 'rejected';
                try {
                    await pending;
                    outcome = 'resolved';
                } catch {
                    outcome = 'rejected';
                }
                clearTimeout(timer);
                const elapsed = Date.now() - started;
                if (outcome === 'resolved') {
                    throw new Error(
                        'adapter resolved a /slow request despite an in-flight abort ' +
                            '(is the host honoring the fixture delay?)',
                    );
                }
                if (elapsed > ABORT_PROMPT_MS) {
                    throw new Error(
                        `abort rejected only after ${elapsed}ms — the adapter waited ` +
                            'out the response instead of aborting',
                    );
                }
            },
        ],
    ];
    return runRules('adapter', rules);
}

// ---------------------------------------------------------------------------
// sink contract
// ---------------------------------------------------------------------------

const SINK_AT = 1_700_000_000_000;

// Canonical sequence covering EVERY StitchEvent variant — including 'delta'
// and 'info', which a conforming sink must tolerate even if it ignores them.
const SINK_EVENT_FIXTURES: readonly StitchEvent[] = [
    {
        type: 'start',
        name: 'conformance',
        method: 'GET',
        url: 'https://api.example.test/users?page=1',
        input: { query: { page: 1 } },
        at: SINK_AT,
    },
    {
        type: 'progress',
        phase: 'throttled',
        attempt: 1,
        detail: 'rate',
        waited: 12,
        at: SINK_AT + 1,
    },
    {
        type: 'info',
        topic: 'auth',
        detail: 'bearer from EXAMPLE_TOKEN',
        at: SINK_AT + 2,
    },
    {
        type: 'drift',
        finding: {
            level: 'warn',
            path: 'data[].name',
            change: 'coerced',
            detail: 'string -> number',
        },
        at: SINK_AT + 3,
    },
    { type: 'delta', chunk: { partial: true }, at: SINK_AT + 4 },
    {
        type: 'result',
        data: { users: [] },
        status: 200,
        attempts: 1,
        at: SINK_AT + 5,
    },
    {
        type: 'error',
        name: 'conformance',
        message: 'upstream 503',
        status: 503,
        attempts: 2,
        at: SINK_AT + 6,
    },
    {
        type: 'done',
        ok: true,
        elapsed: 34,
        attempts: 1,
        at: SINK_AT + 7,
    },
];

/**
 * Sink seam of {@link conformance}; the namespace carries the contract.
 * Internal — the entry exports the namespace, not this.
 *
 * Verify that a {@link TraceSink} implements the sink contract: `handle` must
 * accept a canonical fixture sequence covering ALL `StitchEvent` variants —
 * `start`, `progress`, `drift`, `delta`, `result`, `error`, `done` — without
 * throwing ('delta' is declared by the type ahead of engine support, so a
 * conforming sink must already tolerate it), and the optional `flush()` must
 * settle without throwing when present.
 *
 * @param makeSink Factory for the sink under test; awaited, so it may set up
 *   async state. One sink instance receives the whole sequence in order.
 */
async function verifySinkContract(
    makeSink: () => TraceSink | Promise<TraceSink>,
): Promise<ContractReport> {
    const sink = await makeSink();
    const ctx = { name: 'conformance' };
    const rules: Rule[] = SINK_EVENT_FIXTURES.map((event): Rule => [
        `handle: accepts a '${event.type}' event`,
        () => {
            sink.handle(event, ctx);
        },
    ]);
    rules.push([
        'flush: optional flush() settles without throwing',
        async () => {
            if (typeof sink.flush === 'function') await sink.flush();
        },
    ]);
    return runRules('sink', rules);
}

// ---------------------------------------------------------------------------
// fingerprint contract (ADR 0004)
// ---------------------------------------------------------------------------

type SyncRule = [name: string, run: () => void];

// Sync sibling of runRules — fingerprinting is synchronous (it derives the cache
// generation), so its verifier is too. Same independent-rule semantics.
function runRulesSync(seam: string, rules: SyncRule[]): ContractReport {
    const passed: string[] = [];
    const violations: { rule: string; detail: string }[] = [];
    for (const [rule, run] of rules) {
        try {
            run();
            passed.push(rule);
        } catch (error) {
            violations.push({ rule, detail: detailOf(error) });
        }
    }
    return { seam, ok: violations.length === 0, passed, violations };
}

/** One labelled schema fixture; the thunk builds a fresh instance per call. */
export interface SchemaFixture {
    readonly label: string;
    readonly schema: () => unknown;
}

/** One labelled pair of independently-built schemas that must share a fingerprint. */
export interface EquivalentSchemaPair {
    readonly label: string;
    readonly a: () => unknown;
    readonly b: () => unknown;
}

/** Fixtures a vendor package supplies to prove its fingerprint strategy. */
export interface FingerprintFixtures {
    /**
     * Schemas that must each produce a STABLE, non-null fingerprint: building the
     * schema twice (via the thunk) and fingerprinting both yields the same token.
     * Covers determinism + construction-independence.
     */
    readonly stable: readonly SchemaFixture[];
    /**
     * Pairs of independently-built but structurally-IDENTICAL schemas (e.g. the
     * same object with permuted key order) that must share a fingerprint.
     */
    readonly equivalent?: readonly EquivalentSchemaPair[];
    /**
     * Schemas that must all fingerprint to PAIRWISE-DISTINCT, non-null tokens —
     * typically a base schema plus one mutation each (field added, type changed,
     * constraint changed, …). Proves sensitivity to real semantic changes.
     */
    readonly distinct: readonly SchemaFixture[];
    /**
     * Schemas containing parts the strategy cannot soundly capture (opaque
     * `.refine`/`.transform`/`.brand`, unrepresentable types). The strategy MUST
     * ABSTAIN (`token === null`) rather than emit a possibly-colliding token.
     */
    readonly abstain?: readonly SchemaFixture[];
    /**
     * Optional committed snapshots (`label` → expected `token`) for schemas in
     * `stable`/`distinct`. Re-run under a new validator minor version in CI, a
     * drift means the introspection surface moved — the cross-version guard.
     */
    readonly snapshots?: Readonly<Record<string, string>>;
}

// Call fingerprint() and enforce the result-shape + sync rules; returns the result.
function callFingerprint(
    fingerprinter: SchemaFingerprinter,
    schema: unknown,
    label: string,
): SchemaFingerprint {
    // Treat the strategy's return as untrusted — we are validating a foreign
    // implementation, so its static type can't be assumed to hold at runtime.
    const result: unknown = fingerprinter.fingerprint(
        schema as StandardSchemaV1,
    );
    if (
        result != null &&
        typeof (result as { then?: unknown }).then === 'function'
    ) {
        throw new Error(`${label}: fingerprint() must be synchronous`);
    }
    const r = result as
        { token?: unknown; strength?: unknown } | null | undefined;
    // `null` is the ABSTAIN sentinel, so the shape check below is a presence check on `token`
    // (missing/`undefined` fails, `null` passes) rather than a truthiness one.
    const token = r?.token;
    if (
        !r ||
        (token !== null && typeof token !== 'string') ||
        (r.strength !== 'strong' && r.strength !== 'weak')
    ) {
        throw new Error(
            `${label}: expected { token: string|null, strength: 'strong'|'weak' }, got ${show(result)}`,
        );
    }
    return { token, strength: r.strength };
}

/**
 * Fingerprint seam of {@link conformance}; the namespace carries the contract.
 * Internal — the entry exports the namespace, not this.
 *
 * Verify a {@link SchemaFingerprinter} against the ADR 0004 contract:
 * vendor agreement, a sync/serialisable result shape, determinism + stability
 * (no false positives), sensitivity (no false negatives), soundness-or-abstain,
 * and — when provided — committed cross-version snapshots.
 *
 * Synchronous, framework-agnostic and browser-safe, like the other verifiers.
 * Pair with {@link conformance.assert}:
 *
 * ```ts
 * conformance.assert(conformance.fingerprint(zodFingerprinter, zodFixtures));
 * ```
 */
function verifyFingerprintContract(
    fingerprinter: SchemaFingerprinter,
    fixtures: FingerprintFixtures,
): ContractReport {
    const { stable, distinct, equivalent, abstain, snapshots } = fixtures;
    const rules: SyncRule[] = [];

    rules.push([
        'vendor: strategy.vendor matches every fixture schema',
        () => {
            const bad: string[] = [];
            const seen: SchemaFixture[] = [
                ...stable,
                ...distinct,
                ...(abstain ?? []),
                ...(equivalent ?? []).flatMap((e) => [
                    { label: `${e.label}.a`, schema: e.a },
                    { label: `${e.label}.b`, schema: e.b },
                ]),
            ];
            for (const { label, schema } of seen) {
                const s = schema();
                if (!isStandardSchema(s))
                    bad.push(`${label} (not a Standard Schema)`);
                else if (s['~standard'].vendor !== fingerprinter.vendor)
                    bad.push(`${label} (vendor '${s['~standard'].vendor}')`);
            }
            if (bad.length)
                throw new Error(
                    `expected vendor '${fingerprinter.vendor}': ${bad.join(', ')}`,
                );
        },
    ]);

    rules.push([
        'stable: identical builds → identical non-null fingerprint',
        () => {
            const fails: string[] = [];
            for (const { label, schema } of stable) {
                const a = callFingerprint(fingerprinter, schema(), label);
                const b = callFingerprint(fingerprinter, schema(), label);
                if (a.token === null) fails.push(`${label} (abstained)`);
                else if (a.token !== b.token)
                    fails.push(`${label} (${a.token} != ${b.token})`);
            }
            if (fails.length) throw new Error(`unstable: ${fails.join('; ')}`);
        },
    ]);

    if (equivalent?.length) {
        rules.push([
            'equivalent: structurally-identical schemas share a fingerprint',
            () => {
                const fails: string[] = [];
                for (const { label, a, b } of equivalent) {
                    const fa = callFingerprint(
                        fingerprinter,
                        a(),
                        `${label}.a`,
                    );
                    const fb = callFingerprint(
                        fingerprinter,
                        b(),
                        `${label}.b`,
                    );
                    if (fa.token === null || fb.token === null)
                        fails.push(`${label} (abstained)`);
                    else if (fa.token !== fb.token)
                        fails.push(`${label} (${fa.token} != ${fb.token})`);
                }
                if (fails.length)
                    throw new Error(`not equivalent: ${fails.join('; ')}`);
            },
        ]);
    }

    rules.push([
        'distinct: semantically-different schemas → distinct fingerprints',
        () => {
            const byToken = new Map<string, string>();
            const fails: string[] = [];
            for (const { label, schema } of distinct) {
                const f = callFingerprint(fingerprinter, schema(), label);
                if (f.token === null) {
                    fails.push(`${label} (abstained — cannot distinguish)`);
                    continue;
                }
                const prev = byToken.get(f.token);
                if (prev !== undefined)
                    fails.push(`${label} collides with ${prev} (${f.token})`);
                else byToken.set(f.token, label);
            }
            if (fails.length)
                throw new Error(`collisions: ${fails.join('; ')}`);
        },
    ]);

    if (abstain?.length) {
        rules.push([
            'abstain: opaque/unrepresentable schemas → null (soundness)',
            () => {
                const fails: string[] = [];
                for (const { label, schema } of abstain) {
                    const f = callFingerprint(fingerprinter, schema(), label);
                    if (f.token !== null)
                        fails.push(
                            `${label} (returned ${f.token}, expected null)`,
                        );
                }
                if (fails.length)
                    throw new Error(`failed to abstain: ${fails.join('; ')}`);
            },
        ]);
    }

    if (snapshots && Object.keys(snapshots).length) {
        rules.push([
            'snapshots: fingerprints match committed cross-version snapshots',
            () => {
                const byLabel = new Map<string, () => unknown>();
                for (const { label, schema } of [...stable, ...distinct])
                    byLabel.set(label, schema);
                const fails: string[] = [];
                for (const [label, expected] of Object.entries(snapshots)) {
                    const thunk = byLabel.get(label);
                    if (!thunk) {
                        fails.push(
                            `${label} (no such stable/distinct fixture)`,
                        );
                        continue;
                    }
                    const f = callFingerprint(fingerprinter, thunk(), label);
                    if (f.token !== expected)
                        fails.push(`${label} (${f.token} != ${expected})`);
                }
                if (fails.length)
                    throw new Error(`snapshot drift: ${fails.join('; ')}`);
            },
        ]);
    }

    return runRulesSync('fingerprint', rules);
}

/**
 * The conformance kit — one namespace over the four pluggable seams
 * ({@link ContractReport.seam} is the discriminator, and these are its four
 * values). Each verifier RETURNS a {@link ContractReport}; `assert` is what
 * turns one into a failing test.
 *
 * ```ts
 * conformance.assert(await conformance.store(() => myStore()));
 * ```
 *
 * The shape is the token grammars' and `secrets`': one name per dimension, the
 * dimension named at the call site, rather than four `verify<Seam>Contract`
 * functions plus a loose assert — six names on one entry for one decision, and
 * the seam already discriminates the report they all return.
 *
 * - `conformance.store(makeStore, opts?)` — the {@link StitchStore} contract
 *   the engine relies on for throttle counters and auth/session state.
 * - `conformance.adapter(adapter, baseUrl)` — the {@link Adapter} transport
 *   contract, against a host serving `conformance.fixture`.
 * - `conformance.sink(makeSink)` — the {@link TraceSink} contract, over a
 *   canonical fixture sequence covering every `StitchEvent` variant.
 * - `conformance.fingerprint(fingerprinter, fixtures)` — the
 *   {@link SchemaFingerprinter} contract (ADR 0004). Synchronous; the other
 *   three are async.
 * - `conformance.assert(report)` — throw one readable `Error` listing every
 *   violation, or no-op on a clean report.
 *
 * `conformance.fixture(req)` sits here rather than standing alone because it
 * is not an independent capability: it is the SERVER half of the adapter
 * contract, the pure request-in/response-out function `conformance.adapter`
 * verifies against, and it cannot be used apart from it. Same call the token
 * grammars made putting `format` beside `parse` — the other direction of one
 * contract belongs under one name, not loose beside it.
 *
 * Every member is framework-agnostic and browser-safe: no vitest/jest imports,
 * no `node:*` modules, no `process.env`, so the kit runs in any test runner —
 * or a browser. Third-party seam authors run it in their own CI to prove
 * compliance without depending on StitchAPI internals.
 */
export const conformance = {
    assert: assertConformance,
    store: verifyStoreContract,
    adapter: verifyAdapterContract,
    sink: verifySinkContract,
    fingerprint: verifyFingerprintContract,
    fixture: adapterContractFixture,
} as const;

// ---------------------------------------------------------------------------
// Mocking kit — for testing your own stitches and the code that calls them
// ---------------------------------------------------------------------------
// The `conformance` namespace above is for VENDORS proving a custom seam (store /
// adapter / sink / fingerprinter) complies. The exports below are for APP AUTHORS,
// the other audience: a mock transport to drive a stitch definition against canned
// responses, fake stitches to stand in for the real thing when testing calling
// code, builders for streaming bodies, and an event collector. All browser-safe.

export {
    mockAdapter,
    type MockAdapter,
    type MockAdapterOptions,
    type MockCall,
    type MockMatch,
    type MockResponder,
    type MockResponse,
    type MockRoute,
} from './test-mock';
export {
    gatedStream,
    sseStream,
    type SseFixtureEvent,
    streamAdapter,
    type StreamAdapterOptions,
    streamOf,
    streamThenError,
} from './test-stream';
export {
    collectStitchEvents,
    type CollectedEvents,
    type StitchEventSource,
} from './test-events';
export {
    failStitch,
    stubStitch,
    type StubImpl,
    type StubMatch,
    type StubSpy,
    type StubStitchOptions,
} from './test-stub';
// A manual Clock (ADR 0010): inject it as `clock` to drive retry/throttle/timeout/circuit timing by
// hand — `advance('30s')` instead of real waiting. The system clock is `systemClock` (main entry).
export { manualClock, type ManualClock } from './test-clock';
