// Standard Schema fingerprint strategy for TypeBox (StitchAPI ADR 0004).
//
// A TypeBox schema IS a plain JSON Schema object: `Type.Object({ id: Type.Number(),
// name: Type.String({ minLength: 2 }) })` is literally
// `{ type: 'object', required: ['id', 'name'], properties: { id: { type: 'number' },
// name: { minLength: 2, type: 'string' } } }` plus a `Symbol(TypeBox.Kind)` marker.
// So the descriptor is a canonical stringify of that JSON Schema with recursively
// SORTED keys, plus the kind of each node — two schemas with the same JSON Schema
// (modulo key order) hash equal. The members of a union keep their written order: the
// first one that matches decides what `Value.Clean` and `Value.Parse` keep.
//
// The walker is an ALLOWLIST. JSON.stringify silently ignores symbols, so the
// opaque parts of a schema are INVISIBLE to a naive stringify: a
// `Type.Transform(Type.String())...` serialises to exactly `{ type: 'string' }`,
// indistinguishable from a plain string. We therefore walk every nested node and
// ABSTAIN (return `token: null`) the moment we hit a part we cannot soundly
// capture: a transform codec (detected by `Symbol(TypeBox.Transform)`), an opaque
// or user-registered Kind (`Function`/`Unsafe`/a `TypeRegistry` kind/…), a `format`
// (a function in `FormatRegistry`), a `$ref` to a schema outside this one, or a
// node that carries no JSON-Schema discriminator at all (`Any`/`Unknown`/`Unsafe`,
// which all serialise to `{}`). Abstaining is always sound — the response is then not
// cached by default (or is re-validated on hit, when the caller opts in), rather
// than trusted to a token that might collide across semantically-different
// schemas. A false negative (same token, different contract)
// would be a correctness bug; coverage is the thing we trade away, never soundness.
//
// `@sinclair/typebox` is a PEER dependency and is never imported here — the
// strategy reads the schema instance it is handed, so it works against whichever
// TypeBox the app ships.
//
// NOTE: TypeBox 0.34 schemas do NOT expose `~standard` — they are plain JSON
// Schema objects keyed by `Symbol(TypeBox.Kind)`. For the registry to dispatch a
// TypeBox schema to this strategy, the schema must be surfaced as a Standard Schema
// with `~standard.vendor === 'typebox'` (via a thin wrapper today, or a future
// TypeBox release). The fingerprint LOGIC below is what this package proves; the
// conformance test attaches a minimal `~standard` to each fixture to exercise it.
// The wrapper's `validate` is a function this file can't read, so every schema must go
// through the same one: what the wrapper itself does is not part of the token.
import { type SchemaFingerprinter, hash } from 'stitchapi/fingerprint';

// Thrown the moment a construct can't be soundly captured; caught at the top and
// turned into an abstain. A single shared instance: nothing reads its stack.
const ABSTAIN = new Error('abstain');

const KIND = Symbol.for('TypeBox.Kind');
const TRANSFORM = Symbol.for('TypeBox.Transform');

// The built-in kinds whose JSON Schema captures their validation. A node of any
// other kind abstains:
//  - a kind registered in `TypeRegistry` is checked by the user's function, while
//    its JSON can look exactly like a built-in's;
//  - Function/Constructor: not real JSON Schema, so the callable contract isn't
//    structurally hashable;
//  - Unsafe: an escape hatch — arbitrary opaque shape;
//  - Undefined/Void: validate `undefined`/nothing; not a cache-relevant shape.
const KNOWN_KINDS = new Set(
    (
        'Any Array AsyncIterator BigInt Boolean Date Import Integer Intersect ' +
        'Iterator Literal Never Not Null Number Object Promise Record Ref ' +
        'RegExp String Symbol TemplateLiteral This Tuple Uint8Array Union Unknown'
    ).split(' '),
);

// A node must carry at least one JSON-Schema discriminator to be representable.
// `Any`/`Unknown`/`Unsafe` all serialise to `{}` (none of these present) → abstain.
const DISCRIMINATORS = ['type', 'enum', '$ref', 'anyOf', 'allOf', 'const'];

type AnyRec = Record<string, unknown>;

// True for a TypeBox *schema node* — an object marked with `Symbol(TypeBox.Kind)`.
// Nested schema nodes (object properties, array items, union members, …) all carry
// it, so this is how we find every node that must be soundness-checked.
function isSchemaNode(value: unknown): value is AnyRec {
    return (
        typeof value === 'object' &&
        value !== null &&
        (value as AnyRec)[KIND as unknown as string] !== undefined
    );
}

// The keywords that hold a schema, a list of schemas, or a map of them by name.
const SCHEMA_KEYWORDS = (
    'items item additionalItems additionalProperties unevaluatedProperties ' +
    'contains not anyOf allOf'
).split(' ');
const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs'];

// Soundness gate for a single schema node. Throws ABSTAIN on anything we can't
// fully capture; returns the node's kind when it is representable.
function representableKind(node: AnyRec): string {
    // A transform attaches an opaque Decode/Encode codec that is INVISIBLE to
    // JSON.stringify — its presence changes the parsed value without changing the
    // serialised JSON Schema, so it must abstain.
    if (node[TRANSFORM as unknown as string] !== undefined) throw ABSTAIN;
    const kind = node[KIND as unknown as string];
    if (typeof kind !== 'string' || !KNOWN_KINDS.has(kind)) throw ABSTAIN;
    // No JSON-Schema discriminator → nothing structural to hash (Any/Unknown/Unsafe).
    if (!DISCRIMINATORS.some((d) => d in node)) throw ABSTAIN;
    // The check behind a format is whatever function `FormatRegistry` holds.
    if (node['format'] !== undefined) throw ABSTAIN;
    return kind;
}

// Canonical text of plain data (a bound, a literal, a default), keys sorted. Only
// plain objects can be written out: a `Date` or a class instance has no keys to show
// what it holds, and a function is opaque logic.
function data(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(data).join(',')}]`;
    if (value && typeof value === 'object') {
        const rec = plain(value);
        const parts = Object.keys(rec)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${data(rec[k])}`);
        return `{${parts.join(',')}}`;
    }
    if (typeof value === 'function' || typeof value === 'symbol') throw ABSTAIN;
    if (typeof value === 'bigint') return `bi:${value.toString()}`;
    // JSON writes `Infinity`, `-Infinity` and `NaN` all as `null`.
    if (typeof value === 'number' && !Number.isFinite(value))
        return `num:${String(value)}`;
    // string | number | boolean | null → JSON-encoded scalar.
    return value === undefined ? 'undef' : JSON.stringify(value);
}

function plain(value: object): AnyRec {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw ABSTAIN;
    return value as AnyRec;
}

// Build a canonical descriptor of one schema node, soundness-checking every node it
// passes through — so a transform nested arbitrarily deep is still caught. `ids` are
// the `$id`s a `$ref` inside this node can name.
function describe(value: unknown, ids: ReadonlySet<unknown>): string {
    if (!isSchemaNode(value)) throw ABSTAIN;
    const node = plain(value);
    const kind = representableKind(node);

    const defs = node['$defs'] as Record<string, AnyRec> | undefined;
    const inner = new Set([
        ...ids,
        node['$id'],
        ...Object.values(defs ?? {}).map((d) => d['$id']),
    ]);
    // A module's import names one of its own `$defs`; any other reference names an
    // `$id`. One that isn't in sight is resolved from a list given to the validator.
    const ref = node['$ref'];
    if (ref !== undefined) {
        const found =
            kind === 'Import'
                ? Object.hasOwn(defs ?? {}, ref as string)
                : inner.has(ref);
        if (!found) throw ABSTAIN;
    }

    const child = (v: unknown): string =>
        typeof v === 'boolean' ? String(v) : describe(v, inner);
    const parts: string[] = [];
    for (const k of Object.keys(node).sort()) {
        // `~standard` is the test/registry wrapper, not part of the contract.
        if (k === '~standard') continue;
        const v = node[k];
        let text: string;
        if (v !== undefined && SCHEMA_KEYWORDS.includes(k)) {
            text = Array.isArray(v) ? `[${v.map(child).join(',')}]` : child(v);
        } else if (v !== undefined && SCHEMA_MAPS.includes(k)) {
            const map = plain(v as object);
            const entries = Object.keys(map)
                .sort()
                .map((name) => `${JSON.stringify(name)}:${child(map[name])}`);
            text = `{${entries.join(',')}}`;
        } else if (k === 'required' && Array.isArray(v)) {
            // `required` is a JSON-Schema SET keyword: its order follows property
            // declaration order, which is NOT semantic, so canonicalise by sorting.
            text = data([...(v as unknown[])].sort());
        } else text = data(v);
        parts.push(`${JSON.stringify(k)}:${text}`);
    }
    return `${kind}{${parts.join(',')}}`;
}

/**
 * Fingerprint strategy for TypeBox schemas. Register it once at startup:
 *
 * ```ts
 * import { fingerprinters } from 'stitchapi/fingerprint';
 * import { typeboxFingerprinter } from '@stitchapi/fingerprint-typebox';
 * fingerprinters.register(typeboxFingerprinter);
 * ```
 *
 * @experimental
 */
export const typeboxFingerprinter: SchemaFingerprinter = {
    vendor: 'typebox',
    range: '^0.34.0',
    fingerprint(schema) {
        try {
            // `tbfp3` tags the descriptor format: bump it to force a one-time,
            // safe re-fingerprint if the descriptor scheme ever changes.
            const token = hash(`tbfp3|${describe(schema, new Set())}`);
            return { token, strength: 'strong' };
        } catch {
            // ABSTAIN sentinel or any unexpected introspection failure → abstain.
            return { token: null, strength: 'strong' };
        }
    },
};
