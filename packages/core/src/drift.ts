// Leveled drift — schema-anchored, diff-based (ADR 0015).
//
// Drift is the diagnostic layer over consumer-contract validation. Validation owns the HARD signal:
// a missing-required field or an incompatible value throws (`validationErrors` → `invalid`/`error`).
// Drift owns the SOFT signal: with the response validated (coerced / defaulted / stripped) into a
// value that matches the contract, the *difference between the raw body and that validated value* is
// the drift — computed by the in-house structural `diff` (no snapshot, no schema introspection):
//
//   - `remove` (a key the schema stripped)              -> `undeclared` (a field you don't model)
//   - `change` (a value the schema coerced, "42"->42)   -> `coerced` (a hidden wire-type shift)
//   - `create` (a `.default()` fired, field was absent) -> `defaulted`
//
// Soft drift is always non-fatal (`warn` / `info` / `verbose`) — fatality is the schema's job. Levels
// are per-kind (defaults below), overridable/filterable via `DriftOptions.level`, and any path can
// be acknowledged-and-silenced with `DriftOptions.ignore` without touching the typed schema.
//
// One word for the concept, everywhere (CONTRACT.md P1): it is `level` on the option, on the
// finding, and in every helper below. `severity` used to name the authoring half and `level` the
// read-back half, which made one knob read as two.
import { type Diff, diff, kindOf } from './diff';
import type {
    DriftFinding,
    DriftLevel,
    DriftOptions,
    SoftDriftChange,
} from './types';
import { matchAny } from './util';
import type { Issue } from './validator';

/**
 * Render a diff/issue path into the drift grammar: object keys join with `.`, an array index → `[]`.
 * With `concrete` the index stays (`items[3].x`). Used for `sample`: array summaries (ADR 0017) and
 * hard findings.
 */
function renderPath(path: (string | number)[], concrete?: boolean): string {
    let out = '';
    for (const seg of path) {
        if (typeof seg === 'number') out += `[${concrete ? seg : ''}]`;
        else out += out ? `.${seg}` : seg;
    }
    return out;
}

/**
 * A hard validation failure → `error` / `invalid` findings (one per issue). Not leveled or
 * suppressible: a contract violation fails the call. The engine throws on any of these.
 */
export function validationErrors(issues: Issue[]): DriftFinding[] {
    return issues.map((iss) => {
        const path = renderPath(iss.path);
        const sample = renderPath(iss.path, true);
        return {
            level: 'error',
            path,
            change: 'invalid',
            detail: iss.message,
            // The two renderings differ only on a path through an array.
            ...(path !== sample && { sample }),
        };
    });
}

const OP_CHANGE: Record<Diff['op'], SoftDriftChange> = {
    remove: 'undeclared',
    change: 'coerced',
    create: 'defaulted',
};

/** The non-fatal half of {@link DriftLevel} — derived, never re-listed. */
type SoftDriftLevel = Exclude<DriftLevel, 'error'>;

const DEFAULT_LEVEL: Record<SoftDriftChange, SoftDriftLevel> = {
    undeclared: 'info',
    coerced: 'warn',
    defaulted: 'verbose',
};

function detailFor(d: Diff): string {
    if (d.unlisted) return `differences not listed: ${d.unlisted}`;
    if (d.op === 'change') return `${kindOf(d.oldValue)} -> ${kindOf(d.value)}`;
    if (d.op === 'remove') return `undeclared field (${kindOf(d.oldValue)})`;
    return 'default applied';
}

/**
 * Soft drift: classify the difference between the raw body and the validated value into leveled
 * findings. Array-element paths collapse to the `[]` grammar and dedupe (a stripped field on every
 * element is one finding), `ignore` suppresses acknowledged paths, and `level` levels/filters.
 *
 * ADR 0017: uses group-then-summarize instead of first-wins dedup. Diffs are grouped by
 * `change|path`; array groups branch on detail homogeneity: homogeneous → one summary finding with
 * `all N elements: <detail>` and a `sample` coordinate; heterogeneous → one finding per distinct
 * detail variant (each with its own count and sample).
 */
export function classifyDiff(
    raw: unknown,
    validated: unknown,
    opts: DriftOptions = {},
): DriftFinding[] {
    // P7: a bare string is shorthand for a one-element list, for `ignore` and for `level`.
    const ignore = [opts.ignore ?? []].flat();
    // A `level` map re-levels each kind and surfaces all of them; a string or a list has no such
    // keys, and allows only the levels it `includes`.
    const byKind = (opts.level ?? {}) as Partial<
        Record<SoftDriftChange, SoftDriftLevel>
    >;
    const allow = byKind as { includes?: (level: string) => boolean };

    // Group diffs by `change|path` (the collapse key).
    const groups = new Map<
        string,
        { change: SoftDriftChange; path: string; diffs: Diff[] }
    >();
    for (const d of diff(raw, validated)) {
        const change = OP_CHANGE[d.op];
        const path = renderPath(d.path);
        const key = `${change}|${path}`;
        let group = groups.get(key);
        if (!group) groups.set(key, (group = { change, path, diffs: [] }));
        group.diffs.push(d);
    }

    const findings: DriftFinding[] = [];
    for (const { change, path, diffs } of groups.values()) {
        // Apply ignore (path-based) after grouping — all elements share the same [] path.
        const level = byKind[change] ?? DEFAULT_LEVEL[change];
        if (matchAny(ignore, path) || allow.includes?.(level) === false)
            continue;

        // Group by detail string (the homogeneity test).
        const byDetail = new Map<string, Diff[]>();
        for (const d of diffs) {
            const detail = detailFor(d);
            let slot = byDetail.get(detail);
            if (!slot) byDetail.set(detail, (slot = []));
            slot.push(d);
        }

        // A scalar path holds one diff: one finding, and no `sample`. On an array path: homogeneous
        // (one distinct detail) → one summary `all N elements: …`; heterogeneous → one finding per
        // distinct detail variant (`N element(s): …`). Either way `sample` is the concrete index of
        // the first occurrence, so the per-element value stays recoverable from `raw`. It is not
        // `all` when some differences of this kind were only counted: those have an empty path.
        for (const [detail, grp] of byDetail) {
            const finding: DriftFinding = { level, path, change, detail };
            findings.push(finding);
            const [head] = grp;
            if (!head || !path.includes('[]')) continue;
            const n = grp.length;
            const all =
                n > 1 && byDetail.size === 1 && !groups.has(`${change}|`);
            finding.detail = `${all ? 'all ' : ''}${n} element${n > 1 ? 's' : ''}: ${detail}`;
            finding.sample = renderPath(head.path, true);
        }
    }

    return findings;
}
