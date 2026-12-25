// Small dependency-free helpers shared across the prototype.
import { processWide } from './process-wide';
import type {
    AdapterRequest,
    ArrayFormat,
    Clock,
    RunContext,
    StitchInput,
} from './types';

export const now = (): number => Date.now();

// ---- run identity (ADR 0007) ----------------------------------------------
// Browser-safe random hex ids for the OTLP-aligned span tree: crypto.getRandomValues
// where available, else Math.random (ids need to be unique-ish, not secret). 16 bytes
// → a 32-hex traceId, 8 bytes → a 16-hex spanId. The lone minter, shared by the
// engine (run identity) and the OTLP sink (its fallback when fed events by hand).
export function hex(bytes: number): string {
    const buf = new Uint8Array(bytes);
    const c = globalThis.crypto as Crypto | undefined;
    if (c?.getRandomValues) c.getRandomValues(buf);
    else
        for (let i = 0; i < buf.length; i++)
            buf[i] = Math.floor(Math.random() * 256);
    return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Mint a {@link RunContext} for one logical call (ADR 0007). A root run gets a fresh
 * 32-hex `traceId` and a 16-hex `spanId`; a child run (a `cookieSession` login, a `linked`
 * step) passes its caller's context to **inherit** the `traceId` and set `parentSpanId` to the
 * caller's `spanId`, so runs form one OTLP span tree. Ids are engine-minted, never supplied
 * by a caller (a caller-named id would spoof correlation — ADR 0002 §2 reasoning).
 */
export function newRunContext(parent?: {
    traceId: string;
    spanId: string;
}): RunContext {
    return {
        traceId: parent?.traceId ?? hex(16),
        spanId: hex(8),
        ...(parent ? { parentSpanId: parent.spanId } : {}),
    };
}

/** The longest delay `setTimeout` takes; past it, it fires after **1ms**. */
const MAX_DELAY = 2_147_483_647;

/**
 * `setTimeout` for any delay: one past {@link MAX_DELAY} (a `Retry-After` of a month, a `'30d'`
 * timeout) is waited out in steps instead of firing at once. Returns the function that stops it.
 */
export function startTimer(fn: () => void, ms: number): () => void {
    let t: ReturnType<typeof setTimeout>;
    const arm = (left: number): void => {
        t = setTimeout(
            () => {
                if (left > MAX_DELAY) arm(left - MAX_DELAY);
                else fn();
            },
            Math.min(left, MAX_DELAY),
        );
    };
    arm(ms);
    return () => {
        clearTimeout(t);
    };
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(abortReason(signal));
            return;
        }
        const onAbort = (): void => {
            stop();
            if (signal) reject(abortReason(signal));
        };
        // A sleep that ends on time takes its listener with it: one signal outlives many sleeps
        // (every poll of a lease wait, every backoff on a caller's long-lived signal).
        const stop = startTimer(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * The Error an aborted wait rejects with: the signal's own `reason` when that is an Error (the
 * default AbortError, or a caller-supplied `abort(reason)`), else a generic abort Error. The one
 * spelling of "which error does an abort surface?" — shared by {@link sleep}, the engine's abort
 * paths, and `withTimeout`'s signal link, so a caller's custom reason survives no matter where in
 * the resilience chain the abort lands.
 */
export function abortReason(signal: AbortSignal): Error {
    const reason: unknown = signal.reason;
    return reason instanceof Error
        ? reason
        : new Error('the operation was aborted');
}

/**
 * The default {@link Clock}: wall-clock time and the platform's global timers. The behaviour the
 * engine has always had — injecting a different `Clock` (e.g. `manualClock()`) is opt-in.
 */
export const systemClock: Clock = {
    now: () => Date.now(),
    sleep: (ms, signal) => sleep(ms, signal),
    setTimer: startTimer,
    clearTimer: (stop) => {
        (stop as () => void)();
    },
};

// ---- house token grammars (CONTRACT.md P17/P25, ADR 0023) ------------------
// Three dimensions a consumer can author as a token — a duration, a size, a rate — each
// exposed as one namespace with a `parse`/`format` pair rather than a bare parser. The
// shape is `bytes`'s (`bytes.parse` / `bytes.format`): one name per dimension, the
// direction named at the call site. Both directions are public because a peer package
// that takes an authored value should parse it the way core does instead of mirroring
// the grammar and drifting from it, and a tool that shows one back — a CLI table, a
// config round-trip, an error message quoting the cap it enforced — should print it in
// the same grammar the consumer wrote.
//
// **`format` is the exact inverse of `parse`, never an approximation.** For every value
// each `parse` can produce, `parse(format(v))` returns that value unchanged — pinned as a
// property in `parsers-properties.spec.ts`. This is where the house pair departs from
// `ms`, whose `ms(90_000)` rounds to `'2m'` and does not survive a round-trip: a lossy
// encode is fine for a log line and wrong for anything that writes a value back, and P25's
// "a typo can never widen a cap" only holds if the encode direction cannot widen one either.
//
// Exactness alone would still allow unreadable output — `1537 / 1024` is `1.5009765625`,
// which multiplies back exactly and is useless to a reader. So a unit is used only when the
// quotient is BOTH exact and short (at most `MAX_UNIT_DECIMALS` decimal places); otherwise
// the next smaller unit is tried, down to the base unit (`ms` / `b`), where the quotient is
// the value itself and both tests always pass. `1537` formats as `'1537b'`, not `'1.5009765625kb'`.

/** Decimal places a unit-scaled quotient may carry before the next smaller unit is preferred. */
const MAX_UNIT_DECIMALS = 2;

/** Decimal places in a number's canonical string form; `0` for an integer or exponential form. */
function decimals(n: number): number {
    const s = String(n);
    const dot = s.indexOf('.');
    return dot === -1 ? 0 : s.length - dot - 1;
}

/**
 * The shared encode step for the two magnitude grammars. Walks `units` largest-scale first and
 * returns the first `<quotient><unit>` whose quotient is short enough to read, re-parses to the
 * exact input under `rescale` (the arithmetic that grammar's `parse` performs — a plain multiply
 * for durations, a multiply-then-floor for sizes), and matches the `\d+(\.\d+)?` the grammar
 * accepts. That last test is what keeps exponential forms out: `String(1e-7)` is `'1e-7'`, which
 * no unit pattern matches.
 *
 * Returns `undefined` when no unit fits, which happens only for a negative value (no grammar's
 * unit pattern admits a sign) or an exponential-form magnitude. Callers fall back to the bare
 * numeric token both grammars accept — with `0` carved out, since `Number('0') || undefined` is
 * `undefined` and a bare `'0'` is the one integer that does NOT survive the round-trip.
 */
function formatScaled(
    n: number,
    units: readonly (readonly [string, number])[],
    rescale: (q: number, scale: number) => number,
): string | undefined {
    for (const [unit, scale] of units) {
        if (n < scale) continue;
        const q = n / scale;
        if (decimals(q) > MAX_UNIT_DECIMALS) continue;
        const s = String(q);
        if (!/^\d+(?:\.\d+)?$/.test(s)) continue;
        if (rescale(q, scale) !== n) continue;
        return `${s}${unit}`;
    }
    return undefined;
}

// The decode-side scale lookup. Its encode-side counterpart — the same numbers as an ordered
// largest-first list — lives INSIDE `formatDuration` rather than beside this, and the duplication
// is deliberate: measured, the tidier arrangements both cost bundle size on the parse-only path
// that every consumer of `stitch` is on. Deriving one from the other (`Object.fromEntries`) welds
// them into one live reference; declaring them as adjacent module-scope tables lets the minifier
// merge them into a single `var` statement, where this lookup being live pins the encoder's table
// too. Split across a function boundary, neither reaches a bundle that never formats. Same shape
// of trade ADR 0024's budget note records for the throttle's wait/sleep tail — the repetition is
// the cheaper half, and it is measured rather than assumed.
//
// Hoisted out of the function body, though: the `parseDuration` this replaced rebuilt its scale
// object on every single call, and unlike `format`, `parse` is on the hot path.
const DURATION_SCALE: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
};

/** Decode half of {@link duration}; the namespace carries the contract. Internal — the
 * barrel exports the pair, not this. */
export function parseDuration(
    d: number | string | undefined,
): number | undefined {
    if (d == null) return undefined;
    if (typeof d === 'number') return d;
    const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(d.trim());
    if (!m) return Number(d) || undefined;
    const n = parseFloat(m[1] ?? '');
    return n * (DURATION_SCALE[m[2] ?? ''] ?? 1);
}

/** Encode half of {@link duration}; the namespace carries the contract. Internal — the
 * barrel exports the pair, not this. */
export function formatDuration(ms: number): string {
    if (!Number.isFinite(ms))
        throw new TypeError(`bad duration: ${ms} is not a finite number of ms`);
    if (ms === 0) return '0ms';
    // Declared HERE, not at module scope. Minified, adjacent module-scope tables merge into one
    // `var` statement, and one used declarator in it (the parse-side lookup, which every consumer
    // of `stitch` reaches) pins the rest — so a parse-only bundle was carrying both unit tables.
    // Inside the function they exist only when the encoder does. `format` is a display path, not
    // a hot one, so the per-call literal costs nothing that matters.
    const units = [
        ['d', 86_400_000],
        ['h', 3_600_000],
        ['m', 60_000],
        ['s', 1000],
        ['ms', 1],
    ] as const;
    // A duration's `parse` multiplies and nothing else, so the exactness test is the multiply.
    return formatScaled(ms, units, (q, scale) => q * scale) ?? String(ms);
}

/**
 * The one house duration grammar (CONTRACT.md P17), in both directions.
 *
 * `duration.parse` takes a number (already ms), a numeric string (`'1500'` → 1500), or
 * `<number><unit>` with unit `ms` | `s` | `m` | `h` | `d` (`'500ms'`, `'30s'`, `'2m'`, `'1h'`,
 * `'2d'`; fractions like `'1.5s'` allowed). Anything else → `undefined`, which lands the field
 * on its default — a typo can never widen a cap to "unbounded".
 *
 * `duration.format` is its exact inverse: `duration.parse(duration.format(ms)) === ms` for every
 * finite `ms`. It picks the largest unit that stays exact and readable, so `90_000` is `'1.5m'`
 * and `90_001` — which no unit divides cleanly — is `'90001ms'` rather than a rounded `'2m'`.
 *
 * **Encoding is for values a consumer will read or re-author, not for emitted ones.** P17's
 * complement holds: a duration core *produces* — a `StitchEvent` field, a `*Result`, a value
 * passed into a consumer-implemented contract — stays a raw-ms `number` and never grows a string
 * arm. Formatting one for a CLI table or an error message is display; writing one into an emitted
 * field is a P17 violation this pair cannot see and will not stop.
 */
export const duration = {
    parse: parseDuration,
    format: formatDuration,
} as const;

/** Decode half of {@link size}; the namespace carries the contract. Internal — the
 * barrel exports the pair, not this. */
export function parseBytes(s: number | string | undefined): number | undefined {
    if (s == null) return undefined;
    if (typeof s === 'number') return s;
    const m = /^(\d+(?:\.\d+)?)\s*(?:([kmgt])i?)?b$/i.exec(s.trim());
    if (!m) return Number(s) || undefined;
    // Index in `bkmgt` IS the power of 1024: `b`→0, `k`→1, `m`→2… The `i` spellings collapse
    // onto the same index (`kib` and `kb` are both 1024). A cap is a whole number of bytes, so
    // a fractional token floors — never rounds up past what the caller asked for.
    const pow = 'bkmgt'.indexOf(m[2]?.toLowerCase() ?? 'b');
    return Math.floor(parseFloat(m[1] ?? '') * 1024 ** pow);
}

/** Encode half of {@link size}; the namespace carries the contract. Internal — the
 * barrel exports the pair, not this. */
export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes))
        throw new TypeError(
            `bad size: ${bytes} is not a finite number of bytes`,
        );
    if (bytes === 0) return '0b';
    // A size's `parse` floors after scaling, so the exactness test must floor too — otherwise
    // a quotient that scales back to `n + 0.0000001` would pass here and parse back to `n`
    // anyway, and one that scales to `n - 0.0000001` would pass here and parse back to `n - 1`.
    const units = [
        ['tb', 1024 ** 4],
        ['gb', 1024 ** 3],
        ['mb', 1024 ** 2],
        ['kb', 1024],
        ['b', 1],
    ] as const;
    return (
        formatScaled(bytes, units, (q, scale) => Math.floor(q * scale)) ??
        String(bytes)
    );
}

/**
 * The size analogue (CONTRACT.md P25), in both directions.
 *
 * `size.parse` takes a number (already bytes), a numeric string (`'4096'` → 4096), or
 * `<number><unit>` with unit `b` | `kb` | `mb` | `gb` | `tb` (`'512b'`, `'64kb'`, `'1mb'`,
 * `'1.5gb'`; case-insensitive, fractions allowed). Anything else → `undefined`.
 *
 * Units are **powers of 1024** — `'1mb'` is 1_048_576, the npm-`bytes` convention every Node
 * config parser in the ecosystem already speaks (CONTRACT.md P22) and the base the house
 * defaults are written in (`10 * 1024 * 1024`). The IEC spellings `kib` | `mib` | `gib` | `tib`
 * are accepted for the same values, for callers who want the base explicit; `format` emits the
 * short spelling, since the two denote the same number and one canonical output beats a choice.
 *
 * `size.format` is the exact inverse: `size.parse(size.format(b)) === b` for every finite `b`.
 * `1536` is `'1.5kb'`; `1537`, whose kb quotient is the unreadable-but-exact `1.5009765625`, is
 * `'1537b'`.
 *
 * Only for fields that count **bytes**. The `Chars` family (`stream.buffer.chars`,
 * `trace.body.chars`) counts UTF-16 code units of decoded text, where a byte token would be a
 * category error — that distinction is what the `Bytes`/`Chars` suffixes carry (P1), and it is
 * the one hazard this name no longer spells out the way the old `parseBytes` did.
 */
export const size = {
    parse: parseBytes,
    format: formatBytes,
} as const;

/**
 * The longest spacing a rate may declare: the ceiling `setTimeout` takes, which an injected
 * {@link Clock} may be built straight on — past it the limiter would run *unlimited* instead of
 * very slowly. Rejected at the grammar (see {@link rate}) rather than clamped: clamping would
 * silently pace FASTER than asked, which is the direction that hurts.
 */
const MAX_SPACING = MAX_DELAY;

/** The `{ count, per }` a rate token denotes: grants per window, window length in ms. */
export interface Rate {
    count: number;
    per: number;
}

/** Decode half of {@link rate}; the namespace carries the contract. Internal — the
 * barrel exports the pair, not this. */
export function parseRate(r: string): Rate {
    // Split on the first slash by hand rather than matching the whole token in one regex. A
    // single pattern for both halves wants `\s*\/\s*(.+)$`, whose trailing `\s*` and `.+` both
    // match a space — the overlap `js/polynomial-redos` flags on caller-supplied input.
    //
    // That alert is a pattern match, not a measured blowup: `(.+)$` succeeds as soon as one
    // character remains, so the engine never enumerates the splits, and the one-regex form
    // measured LINEAR on every shape tried (including the `'1/' + ' '.repeat(n)` the alert
    // names). It is replaced rather than dismissed because the hand-rolled form is structurally
    // free of the pattern and no harder to read — the same trade {@link stripTrailingSlashes}
    // takes one function below, where the quadratic behaviour IS real. Each half is now checked
    // by an anchored pattern over a bounded slice with nothing to backtrack across; `indexOf` +
    // `slice` are linear, and `duration.parse` owns the denominator.
    const t = r.trim();
    const slash = t.indexOf('/');
    if (slash === -1) throw new Error(`bad rate: ${r}`);
    const head = t.slice(0, slash).trim();
    if (!/^[1-9]\d*$/.test(head)) throw new Error(`bad rate: ${r}`);
    const count = parseInt(head, 10);
    const denom = t.slice(slash + 1).trim();
    // A bare unit is the one-unit token: `'s'` ≡ `'1s'`. Anything else goes to `duration.parse`
    // as written, so `'500ms'`, `'15m'` and the raw-ms `'500'` all mean what they mean everywhere.
    const per = duration.parse(
        /^(?:ms|s|m|h|d)$/.test(denom) ? `1${denom}` : denom,
    );
    // `duration.parse` resolves a bad token to `undefined`, but also parses `'0s'` to a real 0 and
    // `'-500'` through its numeric-string arm — both of which would disable pacing rather than
    // fail, so the window is checked here rather than trusted.
    if (per === undefined || !Number.isFinite(per) || per <= 0)
        throw new Error(`bad rate: ${r}`);
    if (per / count > MAX_SPACING)
        throw new Error(
            `bad rate: ${r} — a spacing of ${per / count}ms is past the ${MAX_SPACING}ms timer ceiling`,
        );
    return { count, per };
}

/** Encode half of {@link rate}; the namespace carries the contract. Internal — the
 * barrel exports the pair, not this. */
export function formatRate(r: Rate): string {
    const { count, per } = r;
    if (!Number.isInteger(count) || count < 1)
        throw new Error(
            `bad rate: a count of ${count} is not a positive integer`,
        );
    if (!Number.isFinite(per) || per <= 0)
        throw new Error(`bad rate: a window of ${per}ms is not positive`);
    if (per / count > MAX_SPACING)
        throw new Error(
            `bad rate: a spacing of ${per / count}ms is past the ${MAX_SPACING}ms timer ceiling`,
        );
    // The denominator is a duration token, so the one duration encoder writes it. A window of
    // exactly one unit drops the `1` — `parse` reads a bare unit as its one-unit token, so
    // `'2/s'` and `'2/1s'` are the same rate and the shorter is the one the docs and the house
    // defaults are written in.
    const window = duration.format(per);
    return `${count}/${window.replace(/^1(?=[a-z])/, '')}`;
}

/**
 * The third house token grammar, in both directions: a rate as `{ count, per }` — the number of
 * grants and the window length in ms.
 *
 * `rate.parse` takes `<count>/<duration>` with a POSITIVE INTEGER count and a {@link duration}
 * token for the denominator, where a **bare unit is its one-unit token** (`'2/s'` ≡ `'2/1s'`); so
 * `'2/s'`, `'10/m'`, `'1000/h'`, `'100/15m'` and `'2/500ms'` all parse, and whitespace around the
 * slash is tolerated. Public for the same reason as the two above — a peer package that takes an
 * authored rate (a distributed limiter) parses it the way core does.
 *
 * The denominator is a duration, so it uses the one house duration grammar (CONTRACT.md P17)
 * rather than a scale table of its own — which is what the old `ms|s|m` was, a hand-copied
 * subset that left the value space with holes. An ordinary 1000/hour quota is a 3600ms spacing,
 * and before ADR 0023 Decision 3 **no legal token denoted it**: `60000/count = 3600` needs a
 * fractional count, and counts are integers.
 *
 * **`'2/500ms'` ≡ `'4/s'` ≡ `'240/m'`, and that is the design, not an approximation.** A rate
 * declares a minimum spacing, not a bucket — there is no capacity parameter for the window
 * length to set — so any two rates with the same ratio ARE the same limiter, in-process and
 * store-backed alike. Pinned across three window lengths in `store.spec.ts`.
 *
 * `rate.format` is the exact inverse of the *pair*, not of the spacing: it returns the token for
 * the `{ count, per }` it was handed, so `rate.parse(rate.format(r))` deep-equals `r`. It does
 * **not** reduce the ratio to a canonical member of the equivalence class above — `{ count: 2,
 * per: 500 }` formats as `'2/500ms'`, never as the equivalent `'4/s'`. Reducing would be a
 * defensible other choice, but it would make the round-trip hold only up to equivalence, and
 * `count` is the number the consumer wrote and the one an error message should quote back.
 *
 * **Unlike the two grammars above, an unparseable token THROWS rather than resolving to
 * `undefined`.** The divergence is deliberate, and it runs in the same direction as their
 * fallback rather than against it. For a cap, falling back to the field's default is the SAFE
 * failure — the ceiling stays where it was, which is why CONTRACT.md P25 can say a typo never
 * widens a cap to "unbounded". A rate has no safe fallback: `undefined` here means *no rate limit
 * at all*, so the quiet path is the unbounded one, and a fallback would let a typo silently
 * REMOVE the limit instead of narrowing it. Same goal, opposite mechanism, because the two
 * value-spaces fail in opposite directions. Both callers guard with a presence check, so an
 * omitted `rate` never reaches here — only a non-empty token that could not be read.
 *
 * **Failing loud is necessary and was not sufficient.** Three values sit inside what a looser
 * grammar would ACCEPT and each would silently mean *no limit at all* — the unbounded quiet
 * path reached through the accepting branch rather than the rejecting one — so each is rejected
 * explicitly:
 * - a **zero count** (`'0/s'`, once legal under `\d+`) → spacing `per / 0` = `Infinity`, which
 *   `setTimeout` clamps to 1ms: it read as "block everything" under an injected {@link Clock},
 *   where the test suite sees it, and was unlimited on the system clock;
 * - a **non-positive or non-finite window** (`'2/0s'`, `'2/-500'`) → `duration.parse` returns a
 *   real `0` / `-500` for those rather than `undefined`, and both limiters read `spacing <= 0`
 *   as "no pacing configured";
 * - a spacing past {@link MAX_SPACING} (`'1/30d'`) → the same `setTimeout` clamp as the first.
 *
 * `format` enforces the same three, so a `{ count, per }` that could not have come from `parse`
 * is rejected at the encode step instead of producing a token that would throw on the way back in.
 *
 * A rate is a string and only a string (no `number | string` widening): it is two quantities,
 * not a magnitude, so a bare `2` would have to invent a default window to denote anything. See
 * CONTRACT.md P17/P25, which widen a magnitude that already carries a house unit — this has none.
 */
export const rate = {
    parse: parseRate,
    format: formatRate,
} as const;

/**
 * Strip any trailing `/` from a base URL. Done by hand rather than with `replace(/\/+$/, '')`:
 * the anchored `\/+$` backtracks quadratically on a string of many slashes that doesn't end the
 * match (a polynomial-ReDoS trap), whereas this single backward scan is linear.
 */
export function stripTrailingSlashes(s: string): string {
    let end = s.length;
    while (end > 0 && s.charCodeAt(end - 1) === 47 /* '/' */) end--;
    return end === s.length ? s : s.slice(0, end);
}

// ---- HTTP method classification -------------------------------------------
// RFC 9110 §9.2.1's safe set — "essentially read-only", so a server may treat the request as
// having no side effect — plus QUERY (draft-ietf-httpbis-safe-method-w-body: "QUERY requests
// are safe with regard to the target resource"). QUERY is the reason this set exists as a named
// predicate rather than a fourth inline `=== 'GET' || === 'HEAD'`: it is a **read that carries a
// request body**, so "safe" and "GET-shaped" stopped being the same question.
//
// This answers exactly one question — *is this request a read?* — and is deliberately NOT used
// for the other two method tests in the transport, which look alike and are not:
//   • `encodeRequestBody` drops the body on GET/HEAD only. That is a fetch/XHR constraint (a
//     GET with a body is a TypeError), not a safety rule — routing it through here would delete
//     the body of every QUERY, i.e. the one thing that already worked.
//   • `followRedirects` exempts GET/HEAD/QUERY from the 301/302 downgrade-to-GET. That is the
//     draft's explicit carve-out from a HISTORICAL POST exception, not a safety rule — OPTIONS
//     and TRACE are safe and are not exempted by any spec text.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE', 'QUERY']);

/**
 * Is `method` **safe** (RFC 9110 §9.2.1) — a read, requesting no change to the target resource?
 * Safe methods are also idempotent, so this is the predicate for "the engine must not treat this
 * as a write". Case-insensitive; an unknown verb is assumed unsafe (fail closed).
 */
export const isSafeMethod = (method: string): boolean =>
    SAFE_METHODS.has(method.toUpperCase());

export const isObj = (x: unknown): x is Record<string, unknown> =>
    !!x && typeof x === 'object' && !Array.isArray(x);

/**
 * The envelope member of a shorthand union — the plain-object form, with every bare spelling
 * (scalar, function, array) removed. `EnvelopeOf<number | RetryOptions>` is `RetryOptions`.
 */
export type EnvelopeOf<T> = Exclude<
    T,
    | string
    | number
    | boolean
    | bigint
    | symbol
    | null
    | undefined
    | ((...a: never[]) => unknown)
    | readonly unknown[]
>;

/** The bare (shorthand) member of the union — everything `EnvelopeOf` took out. */
type ShorthandOf<T> = Exclude<T, EnvelopeOf<T> | undefined>;

/**
 * The envelope's fields the bare form could fold into: those whose type the shorthand actually
 * has. This is CONTRACT.md P12/P14's "dominant field" as a type — `number | RetryOptions` may
 * fold into `attempts` (a `number`) but not `backoff` (a `string`), so a mis-picked key is a
 * compile error rather than a slot the engine silently never reads.
 *
 * One gap to know about: in an in-place `cfg.x = envelope(cfg.x, 'k')` the assignment's own
 * contextual type steers `T`, and the *field-type* half of the check stops biting (a key that
 * isn't on the envelope at all is still rejected). In every contextless position — the adapter
 * `const o = envelope(opts.delta, 'data')` form — both halves hold.
 */
type DominantKey<T> = {
    [K in keyof EnvelopeOf<T>]-?: [ShorthandOf<T>] extends [
        NonNullable<EnvelopeOf<T>[K]>,
    ]
        ? K
        : never;
}[keyof EnvelopeOf<T>];

/**
 * Fold a bare dominant-field value into its envelope — CONTRACT.md P12/P14's scalar shorthand,
 * in one place instead of one hand-written ternary per slot: `retry: 3` ≡ `{ attempts: 3 }`,
 * `throttle: '2/s'` ≡ `{ rate: '2/s' }`, `delta: (c) => …` ≡ `{ data: (c) => … }`.
 *
 * The test is "is it already the envelope?", not a list of the scalar types a slot happens to
 * accept today: anything that is not a plain object IS the bare form (every shorthand we offer is
 * a scalar or a function), so widening a slot's shorthand — `timeout: 5000` gaining `'5s'` — needs
 * no change here. A plain object passes through **by reference**; `undefined` stays `undefined`,
 * so an absent slot stays absent under `exactOptionalPropertyTypes`.
 */
// eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- `{}` is the intentional identity of the intersection here
export function envelope<T extends NonNullable<unknown>>(
    value: T,
    key: DominantKey<T> & string,
): EnvelopeOf<T>;
export function envelope<T>(
    value: T,
    key: DominantKey<T> & string,
): EnvelopeOf<T> | undefined;
export function envelope<T>(value: T, key: string): EnvelopeOf<T> | undefined {
    if (value === undefined) return undefined;
    return isObj(value)
        ? (value as EnvelopeOf<T>)
        : ({ [key]: value } as EnvelopeOf<T>);
}

// Only literal objects merge key-by-key. A class instance (a Zod 4.6+ schema keeps its methods on
// the prototype) would lose them to `{ ...a }` and stop being a schema, so it wins whole instead.
const isPlain = (x: unknown): x is Record<string, unknown> => {
    if (!isObj(x)) return false;
    const proto: unknown = Object.getPrototypeOf(x);
    return proto === Object.prototype || proto === null;
};

export function deepMerge<T>(a: T, b: T): T {
    if (b === undefined) return a;
    if (a === undefined) return b;
    if (Array.isArray(a) && Array.isArray(b)) return b;
    if (isPlain(a) && isPlain(b)) {
        const out: Record<string, unknown> = { ...a };
        for (const k of Object.keys(b)) {
            out[k] =
                k in a
                    ? deepMerge(
                          (a as Record<string, unknown>)[k],
                          (b as Record<string, unknown>)[k],
                      )
                    : (b as Record<string, unknown>)[k];
        }
        return out as T;
    }
    return b;
}

export function getPath(obj: unknown, path: string): unknown {
    if (!path) return obj;
    return path
        .split('.')
        .reduce<unknown>(
            (acc, k) =>
                acc == null ? acc : (acc as Record<string, unknown>)[k],
            obj,
        );
}

// ---- RFC 6570 URI Template expansion --------------------------------------
// A dependency-free port of the `url-template` (v3) algorithm, covering RFC 6570
// through Level 4: the operators `+ # . / ; ? &`, the explode (`*`) and prefix
// (`:n`) modifiers, and list/object values. Plain `{id}` interpolation is the common
// case; the operators make reserved, path, label, and query expansion available too.
const TEMPLATE_OPERATORS = ['+', '#', '.', '/', ';', '?', '&'];

// Coerce a leaf value to its string form for URL encoding. Template/query leaves are
// expected to be primitives; a stray object is JSON-encoded rather than emitted as the
// useless '[object Object]'.
function stringifyLeaf(value: unknown): string {
    if (typeof value === 'string') return value;
    if (
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        typeof value === 'bigint'
    )
        return String(value);
    if (value === null || value === undefined) return '';
    return JSON.stringify(value);
}

// Percent-encode everything outside RFC 6570 *unreserved* — i.e. `encodeURIComponent`
// plus the extra characters it leaves alone (`! ' ( ) *`).
function encodeUnreserved(str: string): string {
    return encodeURIComponent(str).replace(
        /[!'()*]/g,
        (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
    );
}

// Percent-encode but leave *reserved* characters — and existing `%XX` triples —
// intact. Used by the `+` and `#` operators, where reserved characters pass through.
function encodeReserved(str: string): string {
    return str
        .split(/(%[0-9A-Fa-f]{2})/g)
        .map((part) =>
            /%[0-9A-Fa-f]{2}/.test(part)
                ? part
                : encodeURI(part).replace(/%5B/g, '[').replace(/%5D/g, ']'),
        )
        .join('');
}

const isKeyOperator = (op: string | null): boolean =>
    op === ';' || op === '&' || op === '?';

function encodeTemplateValue(
    op: string | null,
    value: string,
    key?: string,
): string {
    const v =
        op === '+' || op === '#'
            ? encodeReserved(value)
            : encodeUnreserved(value);
    return key !== undefined ? encodeUnreserved(key) + '=' + v : v;
}

// Expand one variable (the `getValues` step of RFC 6570 §3.2.1) into its rendered pieces.
function expandTemplateVar(
    vars: Record<string, unknown>,
    op: string | null,
    key: string,
    modifier: string | undefined,
): string[] {
    const value = vars[key];
    const out: string[] = [];
    const defined = value !== undefined && value !== null;
    if (defined && value !== '') {
        if (
            typeof value === 'string' ||
            typeof value === 'number' ||
            typeof value === 'boolean' ||
            typeof value === 'bigint'
        ) {
            // `bigint` belongs with the other scalars, not in the object arm below: it has no
            // enumerable entries, so `Object.entries(1n)` is `[]` and the var would expand to
            // NOTHING — `/things/{id}` silently becoming `/things/`, a collection request where
            // an item was meant. Matches `stringifyLeaf`, which the list/object arms already use.
            let s = String(value);
            if (modifier && modifier !== '*')
                s = s.substring(0, parseInt(modifier, 10));
            out.push(
                encodeTemplateValue(op, s, isKeyOperator(op) ? key : undefined),
            );
        } else if (modifier === '*') {
            // explode: each list item / each object pair becomes its own piece
            if (Array.isArray(value)) {
                for (const item of value)
                    if (item != null)
                        out.push(
                            encodeTemplateValue(
                                op,
                                String(item),
                                isKeyOperator(op) ? key : undefined,
                            ),
                        );
            } else {
                for (const [k, v] of Object.entries(
                    value as Record<string, unknown>,
                ))
                    if (v != null)
                        out.push(encodeTemplateValue(op, stringifyLeaf(v), k));
            }
        } else {
            // no explode: collapse the list/object into one comma-joined piece
            const tmp: string[] = [];
            if (Array.isArray(value)) {
                for (const item of value)
                    if (item != null)
                        tmp.push(encodeTemplateValue(op, String(item)));
            } else {
                for (const [k, v] of Object.entries(
                    value as Record<string, unknown>,
                ))
                    if (v != null) {
                        tmp.push(encodeUnreserved(k));
                        tmp.push(encodeTemplateValue(op, stringifyLeaf(v)));
                    }
            }
            if (isKeyOperator(op))
                out.push(encodeUnreserved(key) + '=' + tmp.join(','));
            else if (tmp.length) out.push(tmp.join(','));
        }
    } else if (op === ';') {
        if (defined) out.push(encodeUnreserved(key)); // empty string → bare `;name`
    } else if (value === '' && (op === '&' || op === '?')) {
        out.push(encodeUnreserved(key) + '='); // empty string → `name=`
    } else if (value === '') {
        out.push('');
    }
    return out;
}

/** Expand an RFC 6570 template (`/users/{id}`, `/files{/path*}`, `{?q,sort}`, …) against `params`. */
export function expandPath(
    tpl: string,
    params: Record<string, unknown> = {},
): string {
    return tpl.replace(
        /\{([^{}]+)\}|([^{}]+)/g,
        (_m, expr: string | undefined, literal: string | undefined) => {
            if (expr === undefined) return encodeReserved(literal ?? '');
            let body = expr;
            let op: string | null = null;
            if (TEMPLATE_OPERATORS.includes(body.charAt(0))) {
                op = body.charAt(0);
                body = body.slice(1);
            }
            const values: string[] = [];
            for (const varspec of body.split(',')) {
                const m = /([^:*]*)(?::(\d+)|(\*))?/.exec(varspec);
                if (!m) continue;
                values.push(
                    ...expandTemplateVar(params, op, m[1] ?? '', m[2] ?? m[3]),
                );
            }
            if (op && op !== '+') {
                const sep = op === '?' ? '&' : op === '#' ? ',' : op;
                return (values.length ? op : '') + values.join(sep);
            }
            return values.join(',');
        },
    );
}

// ---- urlencoded serialisation ---------------------------------------------
// One walker flattens a possibly-nested object into `application/x-www-form-urlencoded`
// key/value pairs, `qs`-style: nested objects expand to `a[b]=c`. `null`/`undefined` are
// skipped; empty objects/arrays add nothing. Shared by BOTH urlencoded surfaces — the query
// string (`buildQuery`) and the `bodyType: 'form'` request body (`encodeRequestBody`) — so one
// `arrayFormat` governs both (ADR 0005 Decision 6, extended to the form arm).
//
// Array serialisation is controlled by `arrayFormat` (default 'indices'):
//   'indices'  → a[0]=x&a[1]=y  (numeric subscripts)
//   'brackets' → a[]=x&a[]=y    (empty bracket suffix, no index)
//   'repeat'   → a=x&a=y        (bare repeated keys, no brackets)

/**
 * Flatten a possibly-nested object into DECODED `[key, value]` pairs. Percent-encoding is the
 * caller's job, because the two urlencoded surfaces spell a space differently: the query string
 * uses `encodeURIComponent` (`%20`), a form body uses `URLSearchParams` (`+`). Both are valid and
 * both round-trip, so each keeps the spelling it already had on the wire.
 */
export function flattenParams(
    obj: Record<string, unknown> | undefined,
    arrayFormat: ArrayFormat = 'indices',
): [string, string][] {
    if (!obj) return [];
    const out: [string, string][] = [];
    for (const [k, v] of Object.entries(obj))
        appendParam(k, v, out, arrayFormat);
    return out;
}

// Built by concatenation rather than map+join: `flattenParams` already defaults `arrayFormat`, and
// the entry bundle is budget-gated, so the closure and the intermediate array both come out.
export function buildQuery(
    q: Record<string, unknown> | undefined,
    arrayFormat?: ArrayFormat,
): string {
    let qs = '';
    for (const [k, v] of flattenParams(q, arrayFormat))
        qs += `${qs ? '&' : '?'}${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    // `encodeURIComponent` keeps `'`, which text around a URL reads as a closing quote. A URL parser
    // writes it as `%27` in a query too, so the request is the same.
    return qs.replace(/'/g, '%27');
}

function appendParam(
    key: string,
    value: unknown,
    out: [string, string][],
    arrayFormat: ArrayFormat,
): void {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
        value.forEach((item, i) => {
            if (arrayFormat === 'repeat') {
                appendParam(key, item, out, arrayFormat);
            } else if (arrayFormat === 'brackets') {
                appendParam(`${key}[]`, item, out, arrayFormat);
            } else {
                // 'indices' — default
                appendParam(`${key}[${i}]`, item, out, arrayFormat);
            }
        });
    } else if (value instanceof Date) {
        out.push([key, value.toISOString()]);
    } else if (typeof value === 'object') {
        for (const [k, v] of Object.entries(value as Record<string, unknown>))
            appendParam(`${key}[${k}]`, v, out, arrayFormat);
    } else {
        out.push([key, stringifyLeaf(value)]);
    }
}

// How `baseUrl` and `path` become one endpoint. One rule, read by the engine for the request it
// sends and by `config-summary` for the request it names.
export function joinUrl(base: string, path: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    if (!base) return path;
    // Strip trailing slashes from base with a linear scan rather than a regex.
    // `/\/+$/` backtracks polynomially on an all-slashes string (js/polynomial-redos);
    // this loop is O(n) and behaviourally identical (drops the whole trailing run).
    let end = base.length;
    while (end > 0 && base[end - 1] === '/') end--;
    return base.slice(0, end) + (path.startsWith('/') ? path : '/' + path);
}

/**
 * Index of the first `?` that is *not* inside an RFC 6570 `{…}` expression, so a `{?x}`
 * query operator in a template isn't mistaken for the predefined-query delimiter.
 */
export function topLevelQueryIndex(raw: string): number {
    let depth = 0;
    for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (c === '{') depth++;
        else if (c === '}') depth = Math.max(0, depth - 1);
        else if (c === '?' && depth === 0) return i;
    }
    return -1;
}

/**
 * Append an already-built query string (`?a=b`, or `''`) onto a URL that may already
 * carry a query (e.g. from a `{?x}` template operator), switching the leading `?` to `&`
 * as needed. A trailing `#fragment` (from a `{#…}` operator) is preserved at the end.
 */
export function appendQueryString(url: string, qs: string): string {
    if (!qs) return url;
    const hashIdx = url.indexOf('#');
    const head = hashIdx === -1 ? url : url.slice(0, hashIdx);
    const tail = hashIdx === -1 ? '' : url.slice(hashIdx);
    return head + (head.includes('?') ? '&' + qs.slice(1) : qs) + tail;
}

/**
 * Does a drift path (e.g. `data[].headline`) match a user pattern?
 * Supports: exact match, `*` (single segment wildcard), and prefix match
 * (pattern `data` matches `data[].id`).
 */
export function matchPath(pattern: string, path: string): boolean {
    // One anchored pattern for all three forms: the path IS the pattern (`$`), or continues it
    // as a child (`.`) or an element (`[`). A bare `*` segment is the wildcard; the rest is literal.
    return new RegExp(
        '^' +
            pattern
                .split('.')
                .map((s) =>
                    s === '*'
                        ? '[^.]+'
                        : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
                )
                .join('\\.') +
            '($|\\.|\\[)',
    ).test(path);
}

export function matchAny(
    patterns: string[] | undefined,
    path: string,
): boolean {
    return !!patterns && patterns.some((p) => matchPath(p, path));
}

// ---- platform seam ---------------------------------------------------------
// Browser-safe access to Node facilities (GAP-AUDIT §1.5). Importing the library
// must never evaluate `node:*` or assume `process` exists: Node builtins load
// lazily through `process.getBuiltinModule`, so a browser bundle contains no
// `node:` specifier at all, and both helpers return undefined off Node — the
// file-based features treat that as an explicit no-op, never a crash.

interface PlatformGlobals {
    process?: {
        env?: Record<string, string | undefined>;
        getBuiltinModule?: (id: string) => unknown;
    };
}

/** Read an environment variable; undefined where `process` doesn't exist (browser). */
export function readEnv(name: string): string | undefined {
    return (globalThis as PlatformGlobals).process?.env?.[name];
}

/** The slice of node:fs the file-based features use (trace JSONL, drift snapshots, secrets). */
export interface NodeFs {
    existsSync(path: string): boolean;
    readFileSync(path: string, encoding: 'utf8'): string;
    writeFileSync(path: string, data: string): void;
    appendFileSync(
        path: string,
        data: string,
        options?: { mode: number },
    ): void;
    mkdirSync(
        path: string,
        options: { recursive: true; mode?: number },
    ): string | undefined;
}

/** Lazily load node:fs (Node ≥ 20.16 / 22.3); undefined in the browser. */
export function nodeFs(): NodeFs | undefined {
    const proc = (globalThis as PlatformGlobals).process;
    return proc?.getBuiltinModule?.('node:fs') as NodeFs | undefined;
}

/** Directory part of a file path (either separator) — node:path's dirname, browser-safe. */
export function dirnameOf(path: string): string {
    const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    if (i < 0) return '.';
    return i === 0 ? path.slice(0, 1) : path.slice(0, i);
}

// THE rule for what a secret is called — every output reads it, through `isSecretKey` (a name in a
// URL query or an object), `isSecretHeader` (a name→value map, which adds the header rules) or
// `isSecretPayloadKey` (a body, which spares a few words that are data there). A name matches if
// (case-insensitively) it IS one of the short words, or CONTAINS one of the stems — so
// `access_token`, `client_secret`, `x-amz-signature` and `apikey` are all caught without listing
// every vendor spelling. The short words match whole, so `author`, `monkey`, `compass` and `pinned`
// do not. Over-matching a benign name is the safe direction here. (Fixed words and no nested
// quantifier, so no backtracking blow-up.)
const SECRET_KEYS =
    /^(key|sig|(x[-_])?auth|pwd|pass|passcode|pin|otp|code|sas|access[-_]?key)$|token|secret|password|passwd|passphrase|signature|credential|(api|private)[-_]?key|jwt|assertion$|(^|[-_])authorization$/;
const URL_REDACTED = 'REDACTED';

// A query spells a nested field in brackets (`filter[token]`, `sig[0]`), where an object nests it:
// the name is judged whole and by each of its parts, so both spellings get one answer.
const someName = (name: string, is: (part: string) => boolean): boolean => {
    const k = name.toLowerCase();
    return is(k) || (k.includes('[') && k.split(/[[\]]+/).some(is));
};

// Caller-registered query-param names that carry a secret value — the escape hatch for a
// credential whose param name the built-in set/stems don't catch. `apiKey({ in: 'query', name })`
// registers its configured `name` here at construction, so a key placed in the URL is redacted in
// every trace sink (the JSONL/console `start.url` via `scrubUrl`, the OTLP `url.full`, and the
// structured `input.query` via `redactKeys`) without listing every vendor spelling. The
// default `api_key` already matches a stem; this covers an arbitrary configured name too.
// Lower-cased on insert so the membership test in `isSecretKey` stays case-insensitive.
//
// Process-wide, not module-local: a key registered through one copy of this module must be honoured
// by every other copy in the process (the CJS and ESM builds side by side, or two installed
// versions), the engine and the OTLP sink included (#898). See `processWide`.
const registeredSecretKeys = (): Set<string> =>
    processWide('stitchapi.secretKeys/1', Set<string>);

/**
 * Widen half of {@link secrets}; the namespace carries the contract. Internal — the
 * barrel exports the namespace, not this.
 *
 * Register an additional key name whose value is a secret (a query-param name, a body
 * field, …), so the trace URL/query scrubbers redact it. Additive and process-wide
 * (mirroring the built-in denylist): names can be widened but never un-redacted.
 * Idempotent — registering the same name twice is a no-op.
 */
export function registerSecretKey(name: string): void {
    registeredSecretKeys().add(name.toLowerCase());
}

/**
 * Predicate half of {@link secrets}; the namespace carries the contract. Internal — the
 * barrel exports the namespace, not this.
 *
 * True when a key name (a query-param name, a response-body object key, or any
 * key in the same family — a `start` event's `input.query`) carries a secret value:
 * matched case-insensitively against the secret key set above, by containing one of
 * the secret stems, or because a caller registered it via
 * {@link registerSecretKey} (e.g. `apiKey({ in: 'query', name })`).
 */
export function isSecretKey(key: string): boolean {
    return someName(key, (k) => SECRET_KEYS.test(k) || isRegistered(k));
}
const isRegistered = (k: string): boolean => registeredSecretKeys().has(k);

/**
 * Scrub half of {@link secrets}; the namespace carries the contract. Internal — the
 * barrel exports the namespace, not this.
 *
 * Deep-clone `value` and replace any object key that matches {@link isSecretKey}
 * (or the caller's `extra` name/path patterns via {@link matchPath}) with the
 * `'REDACTED'` sentinel. A string is read as well: a URL in it loses its credentials
 * ({@link scrubUrl}), and form or JSON text loses the values of its secret names.
 * Returns a new value — the input is **never mutated**.
 * Walks arrays and plain objects recursively; leaves primitives as-is unless they
 * sit under a redacted key. Used by `.inspect({ redact })` to scrub `raw` before
 * the caller logs or forwards it.
 *
 * @param value - the value to deep-clone and scrub.
 * @param extra - optional extra key-name/path patterns (reuses the {@link matchPath}
 *   grammar: exact, `*` wildcard, or prefix). An array element is `[]`, as in a drift
 *   finding's `path` (`contacts[].email`), or its index (`contacts[1].email`). Added on
 *   top of the shared denylist; the denylist is always applied.
 */
export function redactSecretsDeep(value: unknown, extra?: string[]): unknown {
    return redactDeep(
        value,
        (k, _v, path) =>
            isSecretKey(k) ||
            matchAny(extra, k) ||
            matchAny(extra, path) ||
            matchAny(extra, path.replace(/\[\d+\]/g, '[]')),
        () => URL_REDACTED,
    );
}

// The ONE deep walker behind every secret scrub ({@link redactSecretsDeep}, {@link redactKeys} and
// {@link scrubText}): clone `value`, treating each entry `flag(key, value, path)` flags in one of two
// ways. By default the entry's whole value becomes `mark(value)`. With `taint` (`false` at the root —
// the caller's opt-in) a flagged entry instead TAINTS what is beneath it: every non-empty string
// there, at any depth and whatever its own key — an array element included — is marked, while
// numbers, booleans and `null` stay readable (a number that IS a secret, a `pin` or an `otp`, is
// marked too). Any other string is read by `redactText`. Walks arrays and objects — a class instance
// (a DTO, a model) by its own enumerable fields, as `JSON.stringify` would — but not a `Date`, which
// has none and would come out as `{}`. `path` is where in the tree `value` sits (`a.b[0].c`), so a
// caller's pattern can match full paths; at the root a key IS its own path.
export function redactDeep(
    value: unknown,
    flag: (key: string, value: unknown, path: string) => boolean,
    mark: (value: unknown) => unknown,
    path?: string,
    taint?: boolean,
): unknown {
    const walk = (v: unknown, at = path, t = taint): unknown =>
        redactDeep(v, flag, mark, at, t);
    if (typeof value === 'string')
        return taint && value ? mark(value) : redactText(value, walk);
    if (Array.isArray(value))
        return value.map((v, i) => walk(v, `${path ?? ''}[${i}]`));
    if (!isObj(value) || value instanceof Date) return value;
    return Object.fromEntries(
        Object.entries(value).map(([k, v]) => {
            const at = path === undefined ? k : `${path}.${k}`;
            const hit = flag(k, v, at);
            return [
                k,
                hit &&
                (taint === undefined ||
                    (typeof v === 'number' &&
                        /^(pin|otp|pass(code|word)?)$/i.test(k)))
                    ? mark(v)
                    : walk(v, at, taint === undefined ? taint : taint || hit),
            ];
        }),
    );
}

// A string inside a value. A body often arrives already encoded: JSON text is walked like the object
// it spells, and a string that is wholly `name=value` text is read as a query. Anything else is text
// that may quote a URL. Text with nothing to hide comes back as it was written.
function redactText(text: string, walk: (value: unknown) => unknown): string {
    if (/^\s*[[{]/.test(text))
        try {
            const value: unknown = JSON.parse(text);
            const safe = JSON.stringify(walk(value));
            return safe === JSON.stringify(value) ? text : safe;
        } catch {
            /* not JSON, or cut short: read it as text */
        }
    return /^[^\s=&?#;{}\\]+=\S*\s*$/.test(text)
        ? scrubUrl(`&${text}`).slice(1)
        : scrubUrl(text);
}

/**
 * `text` that someone else wrote about a request (a transport's message, a vendor's error), without
 * the credentials it may quote: every URL is scrubbed, and every value the request holds under a
 * secret name reads `REDACTED` wherever the text repeats it. `input` is what the caller passed,
 * `req` what was sent, and `base` the request before auth ran: a header auth added or changed is a
 * credential whatever its name. A value shorter than four characters is left: too much ordinary
 * text would match it.
 */
export function scrubText(
    text: string,
    input: StitchInput = {},
    req?: AdapterRequest,
    base = req,
): string {
    const held = new Set<string>();
    const hold = (value: unknown): unknown => {
        // Also without its scheme word (`Bearer …`), and as a one-line message shows it.
        const v = String(value).trim();
        for (const s of [v, v.replace(/^\S+\s+/, '')]) {
            if (s.length < 4) continue;
            held.add(s).add(oneLine(s));
            try {
                held.add(encodeUnreserved(s)); // as a path or a query spells it
            } catch {
                /* half a surrogate pair: no URL can hold it */
            }
        }
        return value;
    };
    redactDeep(
        [input.headers, input.query, req?.headers],
        (k, v) =>
            isSecretHeader(k) || (!!req?.headers[k] && v !== base?.headers[k]),
        hold,
        undefined,
        false,
    );
    redactDeep(
        [input.params, input.body, input.variables, req?.body],
        isSecretPayloadKey,
        hold,
        undefined,
        false,
    );
    // One pass, longest first: a value that contains another is replaced whole.
    const values = [...held]
        .sort((a, b) => b.length - a.length)
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return scrubUrl(
        values.length
            ? text.replace(new RegExp(values.join('|'), 'g'), URL_REDACTED)
            : text,
    );
}

/**
 * `text` on one line: a control character (a line break, a terminal escape sequence) is written as
 * its escape, so text from outside cannot start a line of its own or drive a terminal.
 */
export const oneLine = (text: string): string =>
    text.replace(/[\p{Cc}\u2028\u2029]/gu, (c) =>
        c === '\n'
            ? '\\n'
            : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );

/**
 * The trace-redaction escape hatch — one namespace for one denylist (ADR 0018; ADR 0021
 * keeps it on the ROOT rather than moving it to `stitchapi/auth` with the strategies that
 * register into it). The shape is the token grammars’: one name per dimension, the verb
 * named at the call site, rather than three verb-prefixed functions for one decision.
 *
 * Before an event reaches a sink, the value of any secret-bearing key is replaced with
 * `REDACTED` — matched by exact name (`key`, `sig`, `pass`, `pin`, `otp`, `access_key`) or by
 * a contained stem (`token`, `secret`, `password`, `signature`, `credential`, `api_key`,
 * `private_key`, `jwt`), which is how `access_token`, `client_secret` and `x-amz-signature`
 * are all caught without listing every vendor spelling. A credential riding under a name
 * neither rule catches is named by the host:
 *
 * - `secrets.register(name)` widens the denylist, so that name is scrubbed in every trace
 *   sink (the JSONL/console `start.url`, the OTLP `url.full`, the structured `input.query`,
 *   and the traced payloads — `code`, `key` and `auth` too, which a payload otherwise keeps
 *   readable). `apiKey({ in: 'query', name })` calls it automatically at
 *   construction, so this is the manual hook for a credential core never placed.
 * - `secrets.has(name)` is the matching predicate — audit which of your query params and
 *   body keys the scrubbers already cover before deciding what is left to register.
 * - `secrets.redact(value, extra?)` scrubs a plain value against that denylist, deep and
 *   without mutating its input; a string is scrubbed as text that may quote a URL. It is
 *   what `.inspect({ redact })` hands the caller.
 *
 * **Not the whole answer for a header.** All three answer about query params and body keys. A
 * header name is matched by this rule and by more of its own (`cookie`, a name that ends in
 * `-key`, one that names a session), so `secrets.has('cookie')` is `false` even though every
 * built-in sink redacts that header. `redactHeaders` widens the header list for one sink.
 */
export const secrets = {
    register: registerSecretKey,
    has: isSecretKey,
    redact: redactSecretsDeep,
} as const;

// The name in a `k=v` query pair, decoded so the denylist sees `api_key` in `api%5Fkey` (and through
// the second encoding a URL inside a URL has); a stray `%` stops it at the spelling it has reached.
function decodeKey(key: string): string {
    try {
        for (let i = 0; i < 4 && key.includes('%'); i++)
            key = decodeURIComponent(key);
    } catch {
        /* as far as it decodes */
    }
    return key;
}

/**
 * Strip credentials from a URL — or from free text that quotes URLs — before it reaches an output
 * documented as safe to show: a trace sink, the public `__config`, an error's JSON, an error
 * message, an MCP tool result. Removes userinfo (`https://user:pass@host` → `https://host`) and
 * replaces the VALUE of every secret-bearing query pair (`api_key`, `access_token`, `signature`, …,
 * by the rule a `headers` or `query` map is redacted by, so the URL and the map never disagree)
 * with `REDACTED`, while keeping benign pairs (`page`, `sort`) intact for observability.
 *
 * Textual, not parsed: the string is rewritten in place, so ONE function covers every shape a
 * config or an error message holds — absolute, protocol-relative (`//u:p@h/x`), relative
 * (`/a?api_key=K`), RFC 6570 templated (`/a{?page,token}`, `/a/{id}`), one the WHATWG parser
 * rejects (`Failed to parse URL from http://h:99999/?api_key=K`), or a whole sentence of prose or
 * JSON around any of those — and text with nothing to scrub comes back byte-for-byte. A `{template}`
 * slot is a parameter name, never a literal credential, so a pair or a userinfo with a brace in it
 * is left alone: `paramNamesOf` and the OpenAPI path still read the slots. Nothing here keys on a
 * `scheme://`, so the scheme is never inspected either.
 *
 * What it reaches, beyond a well-formed `https://u:p@h/x?k=v`:
 * - a schemeless or relative URL (`//u:p@h/x`, `/v1?api_key=K`);
 * - a URL nested in a benign value (`next=https://o/?token=…`): the scan goes on inside a benign
 *   value, so the nested pairs are read as pairs, while a secret value runs through a raw `?`;
 * - that nested URL percent-encoded, up to four times (`next=https%3A%2F%2Fo%2F%3Ftoken%3D…`, which is
 *   how the engine writes a query): its separators are matched in their encoded spelling, and the
 *   rest of the text stays as it is;
 * - a raw `/`, `?` or `#` in a userinfo password (base64), unless what follows the colon is a port
 *   (`host:8080/@pkg`) — so a password of only digits is not told from one and is left;
 * - `;` separators, a JSON-escaped `https:\/\/…` and the escaped ampersand Go's JSON encoder writes
 *   (backslash, `u0026`) between pairs;
 * - a pair after `?`, `&`, `;` or `#` (a fragment carries an OAuth `#access_token=`).
 *
 * Where a value ends. It runs to whitespace, a double quote or a backtick, `<` `>`, a backslash,
 * `&`, `#` or `}` (a `}` is the end of the text around the URL — `{u: https://h/x?token=S}` keeps its brace; a `{` opens a
 * template slot and leaves the pair alone), and a `;` that begins another pair (`;k=`). Only a
 * TRAILING run of `) ] , . ;` is cut off: punctuation that ends a sentence or closes a bracket
 * around the URL is not part of it, so `(…?key=K), retry` keeps its `), retry`; but a credential
 * can hold those characters inside (a JWT is dotted), and leaving the tail of a secret in the clear
 * is worse than eating the comma after it. An apostrophe is legal in a URL, so it ends a value or a
 * userinfo only where it closes a quotation: before whitespace, punctuation or the end.
 *
 * Not reached, a known limit: a secret that contains a raw `;k=`.
 * Idempotent: a scrubbed string scrubs to itself.
 *
 * Linear on untrusted text (a transport's message, a vendor's error body): every pattern starts at a
 * fixed marker (`//` after a non-word character, or `?` `&` `#` `;`, raw or encoded) and its character
 * classes exclude the markers, so a scan runs to the next one and no further; the trailing run is
 * found by backing off from the end of ONE value, not by retrying from every position. None matches a
 * scheme — the quadratic shape a `/[a-z][a-z\d+.-]*:\/\/…/g` sweep has on a long run of letters.
 */
export function scrubUrl(text: string): string {
    return scrubPairs(
        text
            // Userinfo, after a `//` that opens an authority (`://`, a leading `//`, JSON's
            // `:\/\/`). Per the WHATWG parser it runs to the LAST `@` before the authority ends
            // (`/ ? #`); failing that, a `user:password` whose password holds a raw `/ ? #` (base64)
            // runs to the first `@` — unless the text after the colon is a port (`host:8080/@pkg`).
            // A `{` ends the match: a templated userinfo is a param slot.
            .replace(
                /((?:^|[^\w/])(?:\\?\/){2})(?:[^\s/?#\\{"<>`']*(?:'(?![\s)\]},.;:"<>`]|$)[^\s/?#\\{"<>`']*)*|[^\s/?#\\{"<>`@:']*(?:'(?![\s)\]},.;:"<>`]|$)[^\s/?#\\{"<>`@:']*)*:(?!\d+(?!\w))[^\s\\{"<>`@:']*(?:'(?![\s)\]},.;:"<>`]|$)[^\s\\{"<>`@:']*)*)@/g,
                '$1',
            )
            // The same, percent-encoded. The group is how often: none for `%2F`, `25` for `%252F`.
            .replace(
                /(%((?:25){0,3})2f%\2(?:2f))[^\s/?#&"'<>`\\{}%]*(?:%(?!\2(?:2f|3f|23))[^\s/?#&"'<>`\\{}%]*)*%\2(?:40)/gi,
                '$1',
            ),
    );
}

// The start of a `k=v` pair, up to its value: a separator (`?`, `&`, `;`, `#`, or the six characters
// `\` `u` `0` `0` `2` `6`, how Go's JSON encoder writes `&`), the name, and `=`. A URL encoded into
// another spells its separators `%3F`, `%26`…, or `%253F` when encoded twice; the group is the `25`s.
const PAIR =
    /(?:[?&#;]|\\u0026|%((?:25){0,3})(?:3f|26|23|3b))([^\s=&#?;{}\\%]*(?:%(?!(?:25){0,3}(?:3f|26|23|3b))[^\s=&#?;{}\\%]*)*)(?:=|%\1(?:3d))/gi;

// Take the value out of every secret pair. After a benign name the scan goes on INSIDE its value, so
// a URL nested there is read as the pairs it holds; a secret value goes whole, a raw `?` included.
function scrubPairs(text: string): string {
    const pair = new RegExp(PAIR);
    let out = '';
    let from = 0;
    for (let m = pair.exec(text); m; m = pair.exec(text)) {
        const [, level, key = ''] = m;
        if (!isSecretHeader(decodeKey(key))) continue;
        // The value runs to a character no value holds, a `;` that begins another pair, a `'` that
        // closes a quotation, or the next `&` or `#` in this pair's own spelling. Then it gives back
        // closing punctuation. (A search and a step back, not one pattern: nothing to backtrack.)
        const stop = new RegExp(
            `[\\s&#"<>\`\\\\{}]|;(?=[^\\s=&#?;{}\\\\]+=)|'(?=[\\s)\\]},.;:"<>\`]|$)` +
                (level === undefined ? '' : `|%${level}2[36]`),
            'g',
        );
        const at = (stop.lastIndex = pair.lastIndex);
        let end = stop.exec(text)?.index ?? text.length;
        // A `{` opens a template slot: a param's name, not a literal credential.
        if (text[end] === '{') continue;
        while (end > at && `').,;]`.includes(text.charAt(end - 1))) end--;
        out += text.slice(from, at) + URL_REDACTED;
        from = pair.lastIndex = end;
    }
    return out + text.slice(from);
}

// Header names whose values are secrets — the built-in header denylist every output that echoes
// headers applies (the JSONL/console sinks, the `serve` SSE `start` frame, `stitch run`, and the
// literal `headers` on the public `__config`). Matched case-insensitively.
export const SECRET_HEADERS = [
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
];

// A header NAME the {@link SECRET_HEADERS} denylist does not list but that carries a secret value:
// one ending in `-key` (`api-key`, `Ocp-Apim-Subscription-Key`, `X-RapidAPI-Key`, `x-goog-api-key`
// — the dashes defeat the `api_key` / `apikey` stems), one naming a session (`x-session-id`), or
// anything {@link isSecretKey} catches (`x-auth-token`, `x-client-secret`, `x-amz-signature`, a
// `secrets.register`ed name; a `-token` / `-secret` suffix needs no rule of its own — those are
// stems). A few `-key` headers are not credentials — `Idempotency-Key` (a dedupe token worth
// reading while debugging), `Sec-WebSocket-Key` (a handshake nonce), `Surrogate-Key` and
// `X-Cache-Key` (CDN tags) — and are exempt. `@stitchapi/query-core` and `@stitchapi/swr` mirror
// this rule set (`secrets.has` is their handle on the stems), each pinned by the same name table
// in its spec. The name of a `k=v` pair in a URL is judged by it too (`scrubUrl`), so a URL and the
// `query` map beside it read the same.
export const isSecretHeader = (name: string): boolean =>
    someName(
        name,
        (k) =>
            SECRET_HEADERS.includes(k) ||
            /^(?!.*(?:idempotency|websocket|surrogate|cache)-key$).*-key$|session/.test(
                k,
            ),
    ) || isSecretKey(name);

/** `params` with every secret-named value replaced, or `undefined` when there is none to replace. */
export function redactParams(
    params: Record<string, unknown> = {},
    mark = URL_REDACTED,
): Record<string, unknown> | undefined {
    return Object.keys(params).some(isSecretPayloadKey)
        ? Object.fromEntries(
              Object.entries(params).map(([k, v]) => [
                  k,
                  v != null && isSecretPayloadKey(k) ? mark : v,
              ]),
          )
        : undefined;
}

// The exact names `isSecretKey` over-matches in a PAYLOAD — a status or entity `code`, a cache or
// sort `key`, an `auth` block — and which stay secret in a URL query, where `code` / `key` /
// `auth` ARE credentials. A string under a stem match (`next_page_token`, `tokenizer`) stays
// redacted: over-matching a string is the safe direction, and a count or flag under one is spared
// because only STRINGS are redacted. A host that registers one of the three means it.
const PAYLOAD_EXEMPT = /^(code|key|auth)$/;
export const isSecretPayloadKey = (key: string): boolean =>
    someName(
        key,
        (k) =>
            isRegistered(k) || (SECRET_KEYS.test(k) && !PAYLOAD_EXEMPT.test(k)),
    );

/**
 * Deep-clone `value`, replacing the value of every secret-bearing key with `[REDACTED]`. Two
 * grammars, because a name→value map and a payload are different things:
 *
 * - a flat map of request metadata (the default — `headers`, `query`): a key is secret when the
 *   `denylist` lists it, or it is a header name the header rules catch (`api-key`, `x-session-id`,
 *   `x-auth-token`, …) — a superset of {@link isSecretKey}, so a URL param named `code` or `key`
 *   is covered — whatever its value;
 * - a payload (`payload: true` — a request body, a response `data`, a streamed `chunk`, the whole
 *   trace record): a key {@link isSecretKey} catches, minus the over-matches in `PAYLOAD_EXEMPT`,
 *   taints what is beneath it, and every NON-EMPTY STRING there is redacted, at any depth and
 *   whatever its own key — `api_keys: ['A1']`, `credentials: { pass: 'P1', key: 'K1' }` and
 *   `apiKeys: [{ key: 'sk-…' }]` all go. Counts and flags under such a key are not secrets and
 *   stay readable (`usage.output_tokens: 12`, `max_tokens: 1000`, `signature_valid: true`), except a
 *   numeric `pin`, `otp` or `passcode`.
 *
 * `denylist` (lower-case names — {@link SECRET_HEADERS}, possibly widened by `redactHeaders`)
 * redacts a matching key in both. Non-mutating: the live value keeps its secrets; only the copy a
 * trace record or the public `__config` carries is scrubbed. Walks arrays and objects (a `Date`
 * passes through as itself — see `redactDeep`).
 */
export function redactKeys(
    value: unknown,
    denylist: readonly string[] = SECRET_HEADERS,
    payload = false,
): unknown {
    const secretName = payload ? isSecretPayloadKey : isSecretHeader;
    return redactDeep(
        value,
        (k, v) =>
            (denylist.includes(k.toLowerCase()) || secretName(k)) &&
            (payload || v !== ''),
        () => '[REDACTED]',
        undefined,
        payload ? false : undefined,
    );
}

/**
 * What a run that ended in this error said of it: its text and URL without the secrets only that run
 * could recognise. Keyed by the error a transport threw, or by the `StitchError` itself. Internal.
 */
export const safeErrors = /* @__PURE__ */ new WeakMap<
    object,
    { message: string; url?: string }
>();
