// Pure, zero-dependency structural diff (microdiff-style) used by drift detection.

export type DiffOp = 'create' | 'remove' | 'change';

export interface Diff {
    op: DiffOp;
    path: (string | number)[];
    value?: unknown; // present for 'create' and 'change'
    oldValue?: unknown; // present for 'remove' and 'change'
}

type Key = string | number;
type Container = Record<Key, unknown>;

/** `typeof`, telling an array and `null` apart from an object. */
export function kindOf(v: unknown): string {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    return typeof v;
}

// An array has every index below its length, a hole included.
const has = (c: Container, key: Key): boolean =>
    Array.isArray(c)
        ? (key as number) < c.length
        : Object.prototype.hasOwnProperty.call(c, key);

// `path` is one stack for the whole walk, copied only where a difference is recorded: an equal node
// costs its visit, whatever its depth.
function walk(before: unknown, after: unknown, path: Key[], out: Diff[]): void {
    // A part of the body the schema passes through is the same object on both sides.
    if (Object.is(before, after)) return;
    const kind = kindOf(before);
    // A changed leaf, or mismatched kinds (object↔array, object↔primitive, null↔anything, etc.):
    // always a change — do NOT recurse.
    if ((kind !== 'object' && kind !== 'array') || kind !== kindOf(after)) {
        out.push({
            op: 'change',
            path: [...path],
            oldValue: before,
            value: after,
        });
        return;
    }
    const b = before as Container;
    const a = after as Container;
    const visit = (key: Key): void => {
        path.push(key);
        if (!has(a, key))
            out.push({ op: 'remove', path: [...path], oldValue: b[key] });
        else if (!has(b, key))
            out.push({ op: 'create', path: [...path], value: a[key] });
        else walk(b[key], a[key], path, out);
        path.pop();
    };
    if (kind === 'array') {
        for (let i = 0; has(b, i) || has(a, i); i++) visit(i);
        return;
    }
    for (const key of Object.keys(b)) visit(key);
    for (const key of Object.keys(a)) if (!has(b, key)) visit(key);
}

export function diff(before: unknown, after: unknown): Diff[] {
    const out: Diff[] = [];
    walk(before, after, [], out);
    return out;
}
