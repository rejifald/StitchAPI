// Standard Schema fingerprint strategy for ArkType (StitchAPI ADR 0004).
//
// ArkType exposes a canonical JSON representation of every type on `t.json`. It
// already normalises the parts that matter for structural identity — object keys
// are emitted in a stable order and union branches are pre-sorted — so the bulk
// of the work is reading that surface, then ABSTAINING (returning `token: null`)
// the moment it contains something that can't be soundly captured:
//
//   - morphs (`.pipe`) surface as `morphs: ["$ark.fn10"]` and narrows (`.narrow`)
//     as `predicate: ["$ark.fn12"]`. But ArkType also references its BUILT-IN
//     parsers/predicates the same way — `morphs: ["$ark.parseJson"]` for
//     `string.json.parse`, `morphs: ["$ark.morphs11"]` for `string.numeric.parse`,
//     `predicate: [{ predicate: "$ark.isParsableDate" }]` for `string.date`, and
//     so on. Every such `$ark.<name>` string is opaque (the closure body is
//     invisible) and often non-deterministic (`$ark.fn<n>`/`$ark.morphs<n>` use a
//     global counter, so the number changes per construction). Its presence
//     anywhere forces an abstain — matching the whole `$ark.` namespace, not just
//     the literal `$ark.fn`, so no built-in morph/predicate slips through with a
//     token.
//   - an `onFail` handler can turn a rejected value into an accepted one, and the
//     JSON doesn't mention one set on the scope.
//   - a tuple element's default, and any reference this file can't resolve.
//
// Two things the JSON leaves out are read from the type's nodes instead:
//
//   - a cyclic alias appears as a bare `$<alias>` (e.g. `"$node"`), so the token
//     adds what each alias it names resolves to;
//   - `5n`, `"5n"`, a `Date` and its ISO string are written alike, so the token
//     adds the type of the value behind the text.
//
// This is an ALLOWLIST in spirit: only schemas whose JSON is fully deterministic
// and value-preserving get a token; for everything else the response is not
// cached by default (or is re-validated on hit, when the caller opts in).
// A false-negative (same token for different contracts) is the only unsafe outcome,
// so abstaining is always the safe choice.
//
// `arktype` is a PEER dependency and is never imported here — the strategy reads
// the schema instance it is handed via the `~standard`/`.json` surface, so it
// works against whichever ArkType the app ships.
import { type SchemaFingerprinter, hash } from 'stitchapi/fingerprint';

// Thrown the moment a construct can't be soundly captured; caught at the top and
// turned into an abstain. A single shared instance: nothing reads its stack.
const ABSTAIN = new Error('abstain');

// Namespace prefix ArkType uses for EVERY opaque function reference in its JSON:
// user `.pipe` morphs / `.narrow` predicates (`$ark.fn<n>`) AND built-in
// morph/predicate keywords (`$ark.parseJson`, `$ark.morphs<n>`,
// `$ark.isParsableDate`, `$ark.isParsableUrl`, `$ark.isLuhnValid`, …). Any of
// these is opaque and value-transforming, so its presence anywhere in the JSON is
// disqualifying. Matching the prefix (not the exact `$ark.fn`) is deliberately
// broad so no built-in slips through — and it's the SAFE direction: a false
// abstain only costs the cache unless the caller versions it or opts in.
const ARK_REF = '$ark.';

type AnyRec = Record<string, unknown>;

// The part of an ArkType node the walker reads, declared here because `arktype` is
// never imported. A type is the node at its root.
interface ArkNode {
    readonly json?: unknown;
    /** Every node this one is built of, itself included. */
    readonly references?: readonly ArkNode[];
    readonly onFail?: unknown;
    readonly kind: string;
    /** The values the node was made from, before they were written as JSON. */
    readonly inner: AnyRec;
}
interface ArkAlias extends ArkNode {
    readonly reference: string;
    readonly resolution: ArkNode;
}

const isAlias = (node: ArkNode): node is ArkAlias => node.kind === 'alias';

// The keys of ArkType's JSON that hold text. A string anywhere else names a domain,
// a class or, with a leading `$`, something defined elsewhere.
const TEXT_KEYS = ['key', 'pattern', 'rule', 'flags', 'meta'];

// The keys that hold one literal value, which the JSON writes as text whenever JSON
// has no form for it.
const VALUE_KEYS = ['unit', 'default'];

// What the JSON of one type leaves out, from the nodes the type is built of.
interface Unwritten {
    /** Every alias node, by the name the JSON gives it. */
    aliases: Map<string, ArkAlias[]>;
    /** The types of the literal values behind one JSON text. */
    values: Map<string, Set<string>>;
}

function typeOf(value: unknown): string {
    if (value instanceof Date) return 'date';
    const t = typeof value;
    // A symbol or an object is identity, not data.
    return t === 'symbol' || t === 'object' || t === 'function' ? 'opaque' : t;
}

function unwritten(type: ArkNode): Unwritten {
    const aliases = new Map<string, ArkAlias[]>();
    const values = new Map<string, Set<string>>();
    if (!type.references) throw ABSTAIN;
    for (const node of type.references) {
        if (isAlias(node)) {
            const same = aliases.get(node.reference) ?? [];
            aliases.set(node.reference, [...same, node]);
        }
        for (const k of VALUE_KEYS) {
            const text: unknown = (node.json as AnyRec | undefined)?.[k];
            if (typeof text !== 'string') continue;
            const types = values.get(text) ?? new Set<string>();
            values.set(text, types.add(typeOf(node.inner[k])));
        }
    }
    return { aliases, values };
}

function describe(schema: unknown): string {
    // ArkType type instances are CALLABLE validators, so a schema is `function`
    // (not `object`) — accept both, reject everything else.
    if (!schema || (typeof schema !== 'object' && typeof schema !== 'function'))
        throw ABSTAIN;
    const root = schema as ArkNode;
    if (root.onFail) throw ABSTAIN;

    // Every alias met so far: its JSON, then its canonical form.
    const resolved = new Map<string, { json: string; text: string }>();

    // An alias stands for a type defined elsewhere, so describe that type too, once
    // per name. One name for two types (from two scopes) is ambiguous → abstain.
    const resolve = (name: string, { aliases }: Unwritten): void => {
        const nodes = aliases.get(name);
        if (!nodes) throw ABSTAIN;
        for (const node of nodes) {
            const type = node.resolution;
            const json = JSON.stringify(type.json);
            const known = resolved.get(name);
            if (known && known.json !== json) throw ABSTAIN;
            if (known) continue;
            const entry = { json, text: '' };
            resolved.set(name, entry);
            entry.text = canon(type.json, unwritten(type));
        }
    };

    // Recursively canonicalise the JSON of one type into a stable string: object
    // keys are sorted, and arrays keep their order (union branches are pre-sorted by
    // ArkType, and tuple `prefix`/`sequence` arrays are ORDER-SIGNIFICANT —
    // reordering them would conflate `[string, number]` with `[number, string]`).
    // `at` is the key the node sits under.
    const canon = (node: unknown, from: Unwritten, at = ''): string => {
        if (typeof node === 'string') {
            if (node.includes(ARK_REF)) throw ABSTAIN;
            if (VALUE_KEYS.includes(at)) {
                const [type, ...others] = from.values.get(node) ?? [];
                if (!type || type === 'opaque' || others.length) throw ABSTAIN;
                return `${type}:${JSON.stringify(node)}`;
            }
            if (node.startsWith('$') && !TEXT_KEYS.includes(at))
                resolve(node, from);
            return JSON.stringify(node);
        }
        if (Array.isArray(node))
            return `[${node.map((n) => canon(n, from, at)).join(',')}]`;
        if (node && typeof node === 'object') {
            const o = node as AnyRec;
            if ('defaultables' in o) throw ABSTAIN;
            const parts = Object.keys(o)
                .sort()
                .map((k) => {
                    if (k.includes(ARK_REF)) throw ABSTAIN;
                    const under = at === 'meta' ? at : k;
                    return `${JSON.stringify(k)}:${canon(o[k], from, under)}`;
                });
            return `{${parts.join(',')}}`;
        }
        if (
            node === null ||
            typeof node === 'boolean' ||
            (typeof node === 'number' && Number.isFinite(node))
        )
            return JSON.stringify(node);
        // ArkType's JSON holds nothing else for representable types.
        throw ABSTAIN;
    };

    const text = canon(root.json, unwritten(root));
    const aliases = [...resolved]
        .map(([name, type]) => `${JSON.stringify(name)}=${type.text}`)
        .sort();
    return [text, ...aliases].join('|');
}

/**
 * Fingerprint strategy for ArkType schemas. Register it once at startup:
 *
 * ```ts
 * import { fingerprinters } from 'stitchapi/fingerprint';
 * import { arktypeFingerprinter } from '@stitchapi/fingerprint-arktype';
 * fingerprinters.register(arktypeFingerprinter);
 * ```
 */
export const arktypeFingerprinter: SchemaFingerprinter = {
    vendor: 'arktype',
    range: '^2.0.0',
    fingerprint(schema) {
        try {
            // `afp2` tags the descriptor format: bump it to force a one-time,
            // safe re-fingerprint if the descriptor scheme ever changes.
            const token = hash(`afp2|${describe(schema)}`);
            return { token, strength: 'strong' };
        } catch {
            // ABSTAIN sentinel or any unexpected introspection failure → abstain.
            return { token: null, strength: 'strong' };
        }
    },
};
