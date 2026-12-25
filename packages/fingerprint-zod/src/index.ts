// Standard Schema fingerprint strategy for Zod (StitchAPI ADR 0004).
//
// Walks Zod's internal representation — `_def`/`typeName` on Zod 3, `_zod.def`/
// `type` on Zod 4 — building a canonical structural descriptor that is hashed
// into an opaque token. The walker is an ALLOWLIST: it only emits a fingerprint
// for constructs whose validation/shape semantics it fully captures, and ABSTAINS
// (returns `token: null`) on anything else — opaque `.refine`/`.transform`/
// `.default`/custom checks, unrepresentable literals, or any unknown node. Abstain
// is sound: the response is then not cached by default (or is re-validated on
// hit, when the caller opts in), rather than trusted to a token that might
// collide across semantically-different schemas.
//
// `zod` is a PEER dependency and is never imported here — the strategy reads the
// schema instance it is handed, so it works against whichever Zod the app ships.
import { type SchemaFingerprinter, hash } from 'stitchapi/fingerprint';

// Thrown the moment a construct can't be soundly captured; caught at the top and
// turned into an abstain. A symbol keeps it distinct from real errors.
const ABSTAIN = Symbol('abstain');

type AnyRec = Record<string, unknown>;
/* eslint-disable @typescript-eslint/no-explicit-any -- foreign untyped internals */

// A function is logic, and a class instance (a nested schema, an `Intl.Locale`)
// keeps state its own keys don't show. Only plain data can be written out.
function isOpaque(value: unknown): boolean {
    if (typeof value === 'function') return true;
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value) || value instanceof RegExp) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto !== Object.prototype && proto !== null;
}

// Canonical JSON for check params / literals: sort keys, encode RegExp/bigint,
// and ABSTAIN on any function value (i.e. opaque logic hiding in a "check").
function stableJson(value: unknown): string {
    const out = JSON.stringify(value, (_k, v: unknown) => {
        if (isOpaque(v)) throw ABSTAIN;
        if (v instanceof RegExp) return `re:${v.source}/${v.flags}`;
        if (typeof v === 'bigint') return `bi:${v.toString()}`;
        // JSON writes `Infinity`, `-Infinity` and `NaN` all as `null`.
        if (typeof v === 'number' && !Number.isFinite(v))
            return `num:${String(v)}`;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
            const o = v as AnyRec;
            const sorted: AnyRec = {};
            for (const k of Object.keys(o).sort()) sorted[k] = o[k];
            return sorted;
        }
        return v;
    });
    // `undefined`/symbol at the root yields `undefined` from JSON.stringify.
    if (out === undefined) throw ABSTAIN;
    return out;
}

function literal(v: unknown): string {
    if (v === null) return 'null';
    const t = typeof v;
    if (typeof v === 'number' && !Number.isFinite(v)) return `num:${String(v)}`;
    if (t === 'string' || t === 'number' || t === 'boolean')
        return JSON.stringify(v);
    if (t === 'bigint') return `bi:${(v as bigint).toString()}`;
    throw ABSTAIN;
}

const key = (k: string): string => JSON.stringify(k);

// Both majors expose coercion as `def.coerce` on the primitive node. It changes
// what inputs are accepted and what comes out — `z.coerce.number()` parses `"1"`,
// `z.number()` rejects it — so it MUST fold into the descriptor.
const coerceTag = (def: any): string => (def.coerce ? ';coerce' : '');

// ---- Zod 3 (`_def` + `typeName`) ------------------------------------------

// Zod 3 checks that change the value they are given.
const REWRITING_CHECKS = new Set<unknown>([
    'trim',
    'toLowerCase',
    'toUpperCase',
]);

function v3Checks(checks: unknown): string {
    const arr = (checks as any[] | undefined) ?? [];
    const out = arr.map((c: any) => {
        const rest = { ...(c as AnyRec) };
        delete rest['message']; // error message doesn't change what's valid
        return stableJson(rest);
    });
    // Some Zod 3 "checks" rewrite the value, so the ones after them see the
    // result: with one present, the written order is part of the contract.
    const rewrites = arr.some((c) =>
        REWRITING_CHECKS.has((c as AnyRec)['kind']),
    );
    return (rewrites ? out : out.sort()).join(',');
}

// Array lengths and set sizes sit on the def as `{ value, message }`, not in
// `checks`. The message doesn't change what's valid.
const bound = (b: unknown): string =>
    b == null ? '' : String((b as { value: unknown }).value);

function v3(def: any): string {
    switch (def.typeName) {
        case 'ZodObject': {
            const shape =
                typeof def.shape === 'function' ? def.shape() : def.shape;
            const fields = Object.keys(shape as AnyRec)
                .sort()
                .map((k) => `${key(k)}:${describe((shape as AnyRec)[k])}`);
            const catchall =
                def.catchall && def.catchall._def?.typeName !== 'ZodNever'
                    ? describe(def.catchall)
                    : '';
            return `obj{${fields.join(',')};unk=${String(def.unknownKeys ?? '')};cat=${catchall}}[${v3Checks(def.checks)}]`;
        }
        case 'ZodString':
            return `str[${v3Checks(def.checks)}${def.coerce ? ';coerce' : ''}]`;
        case 'ZodNumber':
            return `num[${v3Checks(def.checks)}${def.coerce ? ';coerce' : ''}]`;
        case 'ZodBigInt':
            return `bigint[${v3Checks(def.checks)}${coerceTag(def)}]`;
        case 'ZodBoolean':
            return `bool${def.coerce ? '[coerce]' : ''}`;
        case 'ZodDate':
            return `date[${v3Checks(def.checks)}${coerceTag(def)}]`;
        case 'ZodOptional':
            return `opt(${describe(def.innerType)})[${v3Checks(def.checks)}]`;
        case 'ZodNullable':
            return `nul(${describe(def.innerType)})[${v3Checks(def.checks)}]`;
        case 'ZodArray':
            return `arr(${describe(def.type)})[min=${bound(def.minLength)},max=${bound(def.maxLength)},exact=${bound(def.exactLength)}]`;
        case 'ZodTuple':
            return `tup[${(def.items as unknown[]).map(describe).join(',')}${def.rest ? ';rest=' + describe(def.rest) : ''}][${v3Checks(def.checks)}]`;
        case 'ZodRecord':
            return `rec(${describe(def.keyType)},${describe(def.valueType)})[${v3Checks(def.checks)}]`;
        case 'ZodMap':
            return `map(${describe(def.keyType)},${describe(def.valueType)})[${v3Checks(def.checks)}]`;
        case 'ZodSet': {
            const d = def as AnyRec;
            const min = bound(d['minSize']);
            const max = bound(d['maxSize']);
            // Empty when unbounded, which is what an unchecked Zod 4 set emits.
            const size = min || max ? `min=${min},max=${max}` : '';
            return `set(${describe(def.valueType)})[${size}]`;
        }
        case 'ZodEnum':
            return `enum{${[...(def.values as unknown[])].map(literal).sort().join(',')}}`;
        case 'ZodLiteral':
            return `lit(${literal(def.value)})`;
        case 'ZodUnion':
        case 'ZodDiscriminatedUnion':
            // The first matching option decides the output, so order counts.
            return `union{${(def.options as unknown[]).map(describe).join('|')}}[${v3Checks(def.checks)}]`;
        case 'ZodIntersection':
            return `and(${describe(def.left)},${describe(def.right)})[${v3Checks(def.checks)}]`;
        case 'ZodReadonly':
            return `ro(${describe(def.innerType)})[${v3Checks(def.checks)}]`;
        case 'ZodBranded':
            return `brand(${describe(def.type)})`;
        case 'ZodNull':
            return 'null';
        case 'ZodUndefined':
            return 'undef';
        case 'ZodAny':
            return 'any';
        case 'ZodUnknown':
            return 'unknown';
        case 'ZodNever':
            return 'never';
        case 'ZodVoid':
            return 'void';
        case 'ZodNaN':
            return 'nan';
        // ZodEffects (.refine/.transform/.preprocess), ZodDefault, ZodCatch,
        // ZodPipeline, ZodLazy, ZodPromise, ZodFunction, ZodNativeEnum, … → abstain.
        default:
            throw ABSTAIN;
    }
}

// ---- Zod 4 (`_zod.def` + `type`) ------------------------------------------

function v4Checks(checks: unknown): string {
    const arr = (checks as any[] | undefined) ?? [];
    return arr
        .map((c: any) => {
            const d = c?._zod?.def;
            if (!d) throw ABSTAIN;
            if (d.check === 'custom') throw ABSTAIN; // .refine / custom predicate
            const rest = { ...(d as AnyRec) };
            // Drop noise + the structural checks' `when`/`error` functions; any
            // OTHER function left in `rest` makes stableJson abstain.
            delete rest['when'];
            delete rest['error'];
            delete rest['abort'];
            return stableJson(rest);
        })
        .sort()
        .join(',');
}

// Zod 4 makes a format its own node: `z.email()`, `z.url()` and `z.int32()` are
// `string` or `number` nodes that carry `format` and its parameters (`pattern`,
// `hostname`, `alg`, …) on the def itself, NOT in `def.checks`. Take every key
// the caller doesn't handle, so a new parameter can't slip through. A function
// (`z.stringFormat`'s predicate) makes stableJson abstain.
function v4Format(def: unknown): string {
    // The node's kind and checks are described by the caller; `coerce` by
    // coerceTag. The others shape the error, not what's valid.
    const handled = ['type', 'checks', 'coerce', 'check', 'error', 'abort'];
    const rest = Object.entries(def as AnyRec).filter(
        ([k]) => !handled.includes(k),
    );
    return rest.length ? `;${stableJson(Object.fromEntries(rest))}` : '';
}

// `.refine` and friends land in `def.checks` on ANY node. For the nodes whose
// descriptor has no check list of its own.
function v4Refined(def: unknown): string {
    const { checks } = def as { checks?: unknown[] };
    return checks?.length ? `[${v4Checks(checks)}]` : '';
}

// Canonical members of a Zod 4 enum. `def.entries` is a name→value record, but a
// numeric TS enum is BIDIRECTIONAL (`{0:'Red','Red':0,…}`); the reverse keys must
// be dropped or `Object.values` double-counts. What validation actually gates on
// is the set of accepted VALUES, so encode those — type-preservingly (`literal`,
// not `String`, so `1` and `'1'` differ), which also keeps a string-member enum
// identical to the v3 value-list form (cross-version stability).
function enumMembers(entries: AnyRec): string {
    const reverse = new Set(
        Object.values(entries).filter((v) => typeof v === 'number'),
    );
    const values: unknown[] = [];
    for (const [k, v] of Object.entries(entries)) {
        // Skip the reverse-mapping entry a numeric member adds: a numeric-string
        // key whose value is another member's name.
        if (reverse.has(Number(k)) && typeof v === 'string' && v in entries)
            continue;
        values.push(v);
    }
    return values.map(literal).sort().join(',');
}

function v4(def: any): string {
    switch (def.type) {
        case 'object': {
            const shape = def.shape as AnyRec;
            const fields = Object.keys(shape)
                .sort()
                .map((k) => `${key(k)}:${describe(shape[k])}`);
            const catchall = def.catchall ? describe(def.catchall) : '';
            return `obj{${fields.join(',')};cat=${catchall}}[${v4Checks(def.checks)}]`;
        }
        case 'string':
            return `str[${v4Checks(def.checks)}${v4Format(def)}${coerceTag(def)}]`;
        case 'number':
            return `num[${v4Checks(def.checks)}${v4Format(def)}${coerceTag(def)}]`;
        case 'bigint':
            return `bigint[${v4Checks(def.checks)}${v4Format(def)}${coerceTag(def)}]`;
        case 'boolean':
            return `bool[${v4Checks(def.checks)}${coerceTag(def)}]`;
        case 'date':
            return `date[${v4Checks(def.checks)}${coerceTag(def)}]`;
        case 'optional':
            return `opt(${describe(def.innerType)})[${v4Checks(def.checks)}]`;
        case 'nullable':
            return `nul(${describe(def.innerType)})[${v4Checks(def.checks)}]`;
        case 'nonoptional':
            return `req(${describe(def.innerType)})[${v4Checks(def.checks)}]`;
        case 'array':
            return `arr(${describe(def.element)})[${v4Checks(def.checks)}]`;
        case 'tuple':
            return `tup[${(def.items as unknown[]).map(describe).join(',')}${def.rest ? ';rest=' + describe(def.rest) : ''}][${v4Checks(def.checks)}]`;
        case 'record': {
            // `z.partialRecord` and `z.looseRecord` differ from `z.record` only here.
            const { partial, mode } = def as AnyRec;
            const variant = `${partial ? ';partial' : ''}${mode ? `;mode=${String(mode)}` : ''}`;
            return `rec(${describe(def.keyType)},${describe(def.valueType)}${variant})[${v4Checks(def.checks)}]`;
        }
        case 'map':
            return `map(${describe(def.keyType)},${describe(def.valueType)})[${v4Checks(def.checks)}]`;
        case 'set':
            return `set(${describe(def.valueType)})[${v4Checks(def.checks)}]`;
        case 'enum':
            return `enum{${enumMembers(def.entries as AnyRec)}}${v4Refined(def)}`;
        case 'literal':
            return `lit{${(def.values as unknown[]).map(literal).sort().join('|')}}[${v4Checks(def.checks)}]`;
        case 'union': {
            // `z.xor` rejects a value two options match, where `z.union` takes
            // it. A discriminated union is also `inclusive: false`, but its
            // options can't both match.
            const { inclusive, discriminator } = def as AnyRec;
            const xor =
                inclusive === false && discriminator === undefined ? 'x' : '';
            // The first matching option decides the output, so order counts;
            // under `xor` only one can match.
            const options = (def.options as unknown[]).map(describe);
            if (xor) options.sort();
            return `${xor}union{${options.join('|')}}[${v4Checks(def.checks)}]`;
        }
        case 'intersection':
            return `and(${describe(def.left)},${describe(def.right)})[${v4Checks(def.checks)}]`;
        case 'readonly':
            return `ro(${describe(def.innerType)})[${v4Checks(def.checks)}]`;
        case 'null':
        case 'any':
        case 'unknown':
        case 'never':
        case 'void':
        case 'nan':
            return `${String(def.type)}${v4Refined(def)}`;
        case 'undefined':
            return `undef${v4Refined(def)}`;
        // 'pipe' (.transform), 'default', 'prefault', 'catch', 'lazy', 'promise',
        // 'custom', 'transform', 'success', 'template_literal', … → abstain.
        default:
            throw ABSTAIN;
    }
}

function describe(schema: unknown): string {
    if (!schema || typeof schema !== 'object') throw ABSTAIN;
    const s = schema as any;
    const zod = s._zod as { def?: unknown; traits?: Set<string> } | undefined;
    if (zod?.def) {
        // `z.exactOptional` has the def of `.optional()`; only its traits say
        // that it rejects an explicit `undefined`.
        const exact = zod.traits?.has('$ZodExactOptional') ? 'exact-' : '';
        return exact + v4(zod.def);
    }
    if (s._def) return v3(s._def);
    throw ABSTAIN;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * Fingerprint strategy for Zod schemas. Register it once at startup:
 *
 * ```ts
 * import { fingerprinters } from 'stitchapi/fingerprint';
 * import { zodFingerprinter } from '@stitchapi/fingerprint-zod';
 * fingerprinters.register(zodFingerprinter);
 * ```
 */
export const zodFingerprinter: SchemaFingerprinter = {
    vendor: 'zod',
    range: '^3.24.0 || ^4.0.0',
    fingerprint(schema) {
        try {
            // `zfp2` tags the descriptor format: bump it to force a one-time,
            // safe re-fingerprint if the descriptor scheme ever changes.
            const token = hash(`zfp2|${describe(schema)}`);
            return { token, strength: 'strong' };
        } catch {
            // ABSTAIN sentinel or any unexpected introspection failure → abstain.
            return { token: null, strength: 'strong' };
        }
    },
};
