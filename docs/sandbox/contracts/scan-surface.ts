/**
 * D1 — Static surface scan (SANDBOX.md §3).
 *
 * `scanSurface(code)` is a PURE, dependency-free heuristic over the pre-transpile
 * snippet source. It decides *routing* only — which tier (`browser` | `server`) a
 * snippet should run on — and is explicitly NOT a security control (SANDBOX.md §3:
 * "the scan is a heuristic for routing, not a security control"). Security comes
 * from the runtime's lack of network/ambient authority, never from this scan.
 *
 * ─── The conservative contract (SEC-46..48) ────────────────────────────────────
 *   - A CLEAR reference to a Node-only surface (called identifier, imported binding,
 *     or a member access `x.env`) →
 *     `tier:'server'` with the matched identifiers in `nodeOnlyHits`.
 *   - AMBIGUOUS / DYNAMIC access that cannot be statically resolved (computed member
 *     `core['e'+'nv']`, `eval`, a re-aliased import we cannot follow) →
 *     `ambiguous:true` and the SAFE DEFAULT `tier:'browser'`. We never route code we
 *     cannot resolve to the isolate — over-shimming (a false positive) is acceptable;
 *     a false `server` route on unresolved code is the one unsafe direction.
 *
 * ─── PRECEDENCE (proven in dispatch.test.ts) ───────────────────────────────────
 *   The safe default GOVERNS the tier. If a snippet has BOTH a clear Node-only hit
 *   AND any ambiguity, we still REPORT the hits in `nodeOnlyHits`, but `ambiguous`
 *   is true and `tier` stays `'browser'`. Ambiguity can only ever pull the tier
 *   toward `browser`, never toward `server` — there is no input that makes
 *   `ambiguous` route to `server` (SEC-47).
 *
 * ─── Fail-safe (SEC-48) ────────────────────────────────────────────────────────
 *   The function performs only string/regex scanning and never throws on arbitrary
 *   input; should some internal step ever throw, the catch-all returns the
 *   ambiguous browser default. Source over `MAX_SCAN_LENGTH` gets the same default,
 *   and every step is linear in the source length. The dispatcher additionally
 *   treats any throw here as browser-tier.
 */
import {
    NODE_ONLY_SURFACES,
    type NodeOnlySurface,
    type SurfaceScan,
} from './surface';

/**
 * Longest source the scan reads. It runs on the main thread, before the run's
 * time limit exists, so longer source takes the ambiguous browser default unread.
 */
export const MAX_SCAN_LENGTH = 64 * 1024;

/**
 * Set form of the frozen Node-only list, for O(1) membership checks. The list
 * lives in the dependency-free `./surface` leaf, so it is fully initialized
 * before this module evaluates — no import-cycle ordering hazard to dodge.
 */
const NODE_ONLY_SET: ReadonlySet<string> = new Set(NODE_ONLY_SURFACES);

/**
 * Patterns that signal dynamic / unresolvable access we cannot statically follow.
 * Any match forces the ambiguous safe default (browser). These are deliberately
 * broad: a false positive only over-shims (safe), per the §3 conservative rule.
 *   - `eval(` / `new Function(` — opaque code construction
 *   - dynamic `import(` / `require(` with a non-literal-looking argument
 * Computed member access (`core['…']`, `stitch[…]`) is {@link hasComputedAccess}.
 */
const DYNAMIC_PATTERNS: readonly RegExp[] = [
    // eval / Function constructor
    /\beval\s*\(/,
    /\bnew\s+Function\s*\(/,
    // dynamic import()/require() with a non-string-literal argument
    /\bimport\s*\(\s*(?!['"`])/,
    /\brequire\s*\(\s*(?!['"`])/,
];

/**
 * Strip line and block comments and string/template literals so that surface
 * names appearing inside them are not counted as references. Conservative and
 * intentionally simple — it does not need to be a real lexer; leftover noise only
 * risks a false positive (over-shim), never a false `server` route.
 */
function stripCommentsAndStrings(src: string): string {
    let out = '';
    let i = 0;
    const n = src.length;
    type Mode = 'code' | 'line' | 'block' | 'sq' | 'dq' | 'tpl';
    let mode: Mode = 'code';
    while (i < n) {
        const c = src[i];
        const c2 = i + 1 < n ? src[i + 1] : '';
        switch (mode) {
            case 'code':
                if (c === '/' && c2 === '/') {
                    mode = 'line';
                    i += 2;
                } else if (c === '/' && c2 === '*') {
                    mode = 'block';
                    i += 2;
                } else if (c === "'") {
                    mode = 'sq';
                    out += ' ';
                    i += 1;
                } else if (c === '"') {
                    mode = 'dq';
                    out += ' ';
                    i += 1;
                } else if (c === '`') {
                    mode = 'tpl';
                    out += ' ';
                    i += 1;
                } else {
                    out += c;
                    i += 1;
                }
                break;
            case 'line':
                if (c === '\n') {
                    mode = 'code';
                    out += c;
                }
                i += 1;
                break;
            case 'block':
                if (c === '*' && c2 === '/') {
                    mode = 'code';
                    i += 2;
                } else {
                    i += 1;
                }
                break;
            case 'sq':
                if (c === '\\') {
                    i += 2;
                } else if (c === "'") {
                    mode = 'code';
                    i += 1;
                } else {
                    i += 1;
                }
                break;
            case 'dq':
                if (c === '\\') {
                    i += 2;
                } else if (c === '"') {
                    mode = 'code';
                    i += 1;
                } else {
                    i += 1;
                }
                break;
            case 'tpl':
                // Note: we do not parse ${…} interpolations; their contents are
                // dropped along with the literal. Worst case that hides a real
                // reference, which only risks under-shimming a *browser* route —
                // and any computed access elsewhere still trips DYNAMIC_PATTERNS.
                if (c === '\\') {
                    i += 2;
                } else if (c === '`') {
                    mode = 'code';
                    i += 1;
                } else {
                    i += 1;
                }
                break;
        }
    }
    return out;
}

/** True if `name` is one of the frozen Node-only surfaces. */
function isNodeOnly(name: string): name is NodeOnlySurface {
    return NODE_ONLY_SET.has(name);
}

/**
 * Collect Node-only identifiers that are *clearly* referenced in the (de-strung)
 * source as one of:
 *   - a named import from a stitch module:  import { env } from 'stitchapi'
 *   - a called identifier:                  env(...)
 *   - a member access:                      core.env / x.serve
 *   - a bare word boundary occurrence       (catch-all; only over-shims)
 */
function collectHits(clean: string): string[] {
    const hits = new Set<string>();

    // Any occurrence of a Node-only identifier at a word boundary: an import, a
    // call, a member read. It deliberately over-matches (e.g. a local variable
    // literally named `env`) because a false positive only over-shims.
    for (const surface of NODE_ONLY_SURFACES) {
        // (^|[^.\w$])  — not part of a longer identifier; member access `.env` is
        // matched separately so we also allow a leading dot.
        const re = new RegExp(`(?:^|[^\\w$])\\.?${surface}(?![\\w$])`, 'm');
        if (re.test(clean)) hits.add(surface);
    }

    return [...hits].sort();
}

/**
 * True if the source has a computed member access: `something[ … ]`, where the
 * bracket holds an expression and not a plain index like `arr[0]`. One pass over
 * the brackets: a `[` with no `]` after it ends the scan.
 */
function hasComputedAccess(clean: string): boolean {
    let close = -1;
    for (
        let open = clean.indexOf('[');
        open !== -1;
        open = clean.indexOf('[', open + 1)
    ) {
        if (close < open) close = clean.indexOf(']', open);
        if (close === -1) return false;
        let before = open - 1;
        while (before >= 0 && /\s/.test(clean[before]!)) before -= 1;
        if (before < 0 || !/[\w$]/.test(clean[before]!)) continue;
        // `[` opens again before `]`: the outer bracket holds an expression.
        const nested = clean.indexOf('[', open + 1);
        if (nested !== -1 && nested < close) return true;
        if (!/^\d+\s*$/.test(clean.slice(open + 1, close))) return true;
    }
    return false;
}

/** True if the (de-strung) source contains any dynamic/unresolvable access. */
function hasDynamicAccess(clean: string): boolean {
    return (
        hasComputedAccess(clean) ||
        DYNAMIC_PATTERNS.some((re) => re.test(clean))
    );
}

/**
 * Static surface scan (SANDBOX.md §3). See the module header for the full
 * conservative contract and the ambiguity-governs-tier precedence.
 */
export function scanSurface(code: string): SurfaceScan {
    if (code.length > MAX_SCAN_LENGTH) {
        return { tier: 'browser', nodeOnlyHits: [], ambiguous: true };
    }
    try {
        const clean = stripCommentsAndStrings(code);
        const nodeOnlyHits = collectHits(clean);
        const ambiguous = hasDynamicAccess(clean);

        // PRECEDENCE: ambiguity governs the tier. It can only pull toward the
        // safe browser default — never toward server (SEC-47). Hits are still
        // reported when present so the UI can shim the right surface.
        if (ambiguous) {
            return { tier: 'browser', nodeOnlyHits, ambiguous: true };
        }
        if (nodeOnlyHits.length > 0) {
            return { tier: 'server', nodeOnlyHits, ambiguous: false };
        }
        return { tier: 'browser', nodeOnlyHits: [], ambiguous: false };
    } catch {
        // Fail-safe (SEC-48): never let a scan failure route code to the isolate.
        return { tier: 'browser', nodeOnlyHits: [], ambiguous: true };
    }
}
