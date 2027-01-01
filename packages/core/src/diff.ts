// Pure, zero-dependency structural diff (microdiff-style) used by drift detection.

export type DiffOp = 'create' | 'remove' | 'change';

export interface Diff {
    op: DiffOp;
    path: (string | number)[];
    value?: unknown; // set for 'create' and 'change'
    oldValue?: unknown; // set for 'remove' and 'change'
    unlisted?: number; // stands for this many differences recorded without a path or a value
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

// Characters of path the recorded differences of one comparison may hold together. A body can make a
// path long (a deep one, a long key) and then differ under it many times over, so what is bounded is
// the product; differences at ordinary paths fit by the hundred thousand.
const MAX_PATH_CHARS = 4_000_000;

/**
 * The differences between two values. Every node is visited once and a path is written down only for a
 * difference that is recorded, so the cost follows the size of the body, whatever its shape. The
 * differences whose path no longer fits {@link MAX_PATH_CHARS} share one entry per `op`, which holds
 * their number (`unlisted`) and an empty path.
 */
export function diff(before: unknown, after: unknown): Diff[] {
    const out: Diff[] = [];
    const path: Key[] = []; // one stack for the whole walk
    const rest: Partial<Record<DiffOp, Diff & { unlisted: number }>> = {};
    let left = MAX_PATH_CHARS;

    // `chars` is the length of the path to here.
    const record = (
        op: DiffOp,
        chars: number,
        oldValue?: unknown,
        value?: unknown,
    ): void => {
        const more = rest[op];
        if (chars <= left) {
            left -= chars;
            out.push({ op, path: [...path], oldValue, value });
        } else if (more) more.unlisted++;
        else out.push((rest[op] = { op, path: [], unlisted: 1 }));
    };

    const walk = (before: unknown, after: unknown, chars: number): void => {
        // A part of the body the schema passes through is the same object on both sides.
        if (Object.is(before, after)) return;
        // A changed leaf, or mismatched kinds (object↔array, object↔primitive, null↔anything, etc.):
        // always a change — do NOT recurse.
        if (
            before === null ||
            typeof before !== 'object' ||
            kindOf(before) !== kindOf(after)
        ) {
            record('change', chars, before, after);
            return;
        }
        const b = before as Container;
        const a = after as Container;
        const keys: Iterable<Key> = Array.isArray(before)
            ? Array(Math.max(before.length, a['length'] as number)).keys()
            : new Set([...Object.keys(b), ...Object.keys(a)]);
        for (const key of keys) {
            const next = chars + `${key}`.length + 1;
            path.push(key);
            if (!has(a, key)) record('remove', next, b[key]);
            else if (!has(b, key)) record('create', next, undefined, a[key]);
            else walk(b[key], a[key], next);
            path.pop();
        }
    };

    walk(before, after, 0);
    return out;
}
