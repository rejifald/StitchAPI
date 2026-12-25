// Standard Schema fingerprint strategy for Zod (StitchAPI ADR 0004).
//
// Walks Zod's internal representation — `_def`/`typeName` on Zod 3, `_zod.def`/
// `type` on Zod 4 — building a canonical structural descriptor that is hashed
// into an opaque token. The walker is an ALLOWLIST: it only emits a fingerprint
// for constructs whose validation/shape semantics it fully captures, and ABSTAINS
// (returns `token: null`) on anything else — opaque `.refine`/`.transform`/
// `.default`/custom checks, unrepresentable literals, or any node, def key, check or
// trait it doesn't know. Abstain
// is sound: the response is then not cached by default (or is re-validated on
// hit, when the caller opts in), rather than trusted to a token that might
// collide across semantically-different schemas.
//
// `zod` is a PEER dependency and is never imported here — the strategy reads the
// schema instance it is handed, so it works against whichever Zod the app ships.
import { type SchemaFingerprinter, hash } from 'stitchapi/fingerprint';

// Thrown the moment a construct can't be soundly captured; caught at the top and
// turned into an abstain. A single shared instance: nothing reads its stack.
const ABSTAIN = new Error('abstain');

type AnyRec = Record<string, unknown>;
/* eslint-disable @typescript-eslint/no-explicit-any -- foreign untyped internals */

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

// Canonical text of a check parameter: keys sorted, and every kind of value written
// its own way, so `5n`, `"5n"` and a `Date` never read alike. A function, a symbol
// or a class instance (a nested schema, an `Intl.Locale`) keeps state that can't be
// written out → ABSTAIN.
function canon(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
    if (value && typeof value === 'object') {
        const proto: unknown = Object.getPrototypeOf(value);
        if (proto === RegExp.prototype) {
            const { source, flags } = value as RegExp;
            return `re:${key(source)}/${flags}`;
        }
        if (proto === Date.prototype)
            return `date:${String((value as Date).getTime())}`;
        if (proto !== Object.prototype && proto !== null) throw ABSTAIN;
        const o = value as AnyRec;
        const parts = Object.keys(o)
            .filter((k) => o[k] !== undefined)
            .sort()
            .map((k) => `${key(k)}:${canon(o[k])}`);
        return `{${parts.join(',')}}`;
    }
    return value === undefined ? 'undef' : literal(value);
}

// Def keys that name the node or word its error, on either major.
const WORDING = ['type', 'typeName', 'error', 'errorMap', 'description'];

// Look the node type up in the table of def keys its branch below reads. A type the
// table lacks abstains, and so does a key it doesn't list for the type (a constraint
// a later Zod adds), which would otherwise go unseen.
function assertKnown(
    def: AnyRec,
    type: unknown,
    table: ReadonlyMap<unknown, string>,
): void {
    const read = table.get(type)?.split(' ');
    if (!read) throw ABSTAIN;
    // `*`: the branch writes out every key.
    if (read[0] === '*') return;
    for (const k of Object.keys(def)) {
        const known = read.includes(k) || WORDING.includes(k);
        if (!known && def[k] !== undefined) throw ABSTAIN;
    }
}

// Both majors expose coercion as `def.coerce` on the primitive node. It changes
// what inputs are accepted and what comes out — `z.coerce.number()` parses `"1"`,
// `z.number()` rejects it — so it MUST fold into the descriptor.
const coerceTag = (def: any): string => (def.coerce ? ';coerce' : '');

// ---- Zod 3 (`_def` + `typeName`) ------------------------------------------

const V3_KEYS = new Map(
    Object.entries({
        ZodObject: 'shape unknownKeys catchall',
        ZodString: 'checks coerce',
        ZodNumber: 'checks coerce',
        ZodBigInt: 'checks coerce',
        ZodBoolean: 'coerce',
        ZodDate: 'checks coerce',
        ZodOptional: 'innerType',
        ZodNullable: 'innerType',
        ZodReadonly: 'innerType',
        ZodArray: 'minLength maxLength exactLength',
        ZodTuple: 'items rest',
        ZodRecord: 'keyType valueType',
        ZodMap: 'keyType valueType',
        ZodSet: 'valueType minSize maxSize',
        ZodEnum: 'values',
        ZodLiteral: 'value',
        ZodUnion: 'options',
        // Accepts what the plain union of its options does: every option requires its
        // own discriminator value.
        ZodDiscriminatedUnion: 'options discriminator optionsMap',
        ZodIntersection: 'left right',
        ZodBranded: '',
        ZodNull: '',
        ZodUndefined: '',
        ZodAny: '',
        ZodUnknown: '',
        ZodNever: '',
        ZodVoid: '',
        ZodNaN: '',
    }),
);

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
        return canon(rest);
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
    assertKnown(def as AnyRec, def.typeName, V3_KEYS);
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
        // ZodPipeline, ZodLazy, ZodPromise, ZodFunction, ZodNativeEnum, … never get
        // here: V3_KEYS lacks them.
        default:
            throw ABSTAIN;
    }
}

// ---- Zod 4 (`_zod.def` + `type`) ------------------------------------------

const V4_KEYS = new Map(
    Object.entries({
        string: '*',
        number: '*',
        bigint: '*',
        object: 'checks shape catchall',
        boolean: 'checks coerce',
        date: 'checks coerce',
        optional: 'checks innerType',
        nullable: 'checks innerType',
        nonoptional: 'checks innerType',
        readonly: 'checks innerType',
        array: 'checks element',
        tuple: 'checks items rest',
        record: 'checks keyType valueType partial mode',
        map: 'checks keyType valueType',
        set: 'checks valueType',
        enum: 'checks entries',
        literal: 'checks values',
        union: 'checks options inclusive discriminator unionFallback',
        intersection: 'checks left right',
        null: 'checks',
        undefined: 'checks',
        any: 'checks',
        unknown: 'checks',
        never: 'checks',
        void: 'checks',
        nan: 'checks',
    }),
);

// The checks whose def says all they do. Any other (`custom` from `.refine`, one
// made with `z.core.$constructor`) keeps its logic in a function the def may not
// even mention.
const SIZE_CHECKS =
    'max_size min_size size_equals max_length min_length length_equals'.split(
        ' ',
    );
const DATA_CHECKS = new Set<unknown>([
    ...SIZE_CHECKS,
    ...(
        'less_than greater_than multiple_of number_format bigint_format ' +
        'string_format mime_type describe meta'
    ).split(' '),
]);

interface SizeCheck {
    readonly _zod: {
        readonly def: AnyRec;
        readonly constr: new (def: AnyRec) => SizeCheck;
    };
}

// A size check always has a `when`: Zod's own, unless the caller gave one. Compare it with
// the `when` of a bare check from the same constructor. Later releases share one function;
// earlier ones make a new one per check, with the same text, and set it after every other
// key, where a caller's comes before the limit.
function hasOwnWhen(check: SizeCheck): boolean {
    const { constr: Check, def } = check._zod;
    const { when, ...params } = def;
    const plain = new Check(params)._zod.def['when'];
    if (when === plain) return false;
    return String(when) !== String(plain) || Object.keys(def).pop() !== 'when';
}

function v4Checks(checks: unknown): string {
    const arr = (checks as any[] | undefined) ?? [];
    return arr
        .map((c: any) => {
            const d = c?._zod?.def;
            if (!d || !DATA_CHECKS.has(d.check)) throw ABSTAIN;
            const rest = { ...(d as AnyRec) };
            delete rest['error'];
            delete rest['abort'];
            // A `when` left in `rest` is the caller's: like any function, it makes
            // canon abstain.
            if (
                SIZE_CHECKS.includes(d.check as string) &&
                !hasOwnWhen(c as SizeCheck)
            )
                delete rest['when'];
            return canon(rest);
        })
        .sort()
        .join(',');
}

// Zod 4 makes a format its own node: `z.email()`, `z.url()` and `z.int32()` are
// `string` or `number` nodes that carry `format` and its parameters (`pattern`,
// `hostname`, `alg`, …) on the def itself, NOT in `def.checks`. Take every key
// the caller doesn't handle, so a new parameter can't slip through. A function
// (`z.stringFormat`'s predicate) makes canon abstain.
function v4Format(def: unknown): string {
    // The node's kind and checks are described by the caller; `coerce` by
    // coerceTag. The others shape the error, not what's valid.
    const handled = ['checks', 'coerce', 'check', 'abort', ...WORDING];
    const rest = Object.entries(def as AnyRec).filter(
        ([k, v]) => !handled.includes(k) && v !== undefined,
    );
    return rest.length ? `;${canon(Object.fromEntries(rest))}` : '';
}

// `.refine` and friends land in `def.checks` on ANY node. For the nodes whose
// descriptor has no check list of its own.
function v4Refined(def: unknown): string {
    const { checks } = def as { checks?: unknown[] };
    return checks?.length ? `[${v4Checks(checks)}]` : '';
}

// Canonical members of a Zod 4 enum. A numeric TS enum is BIDIRECTIONAL
// (`{0:'Red','Red':0,…}`), so Zod drops every entry whose KEY is one of the numeric
// values; do the same, or a reverse name reads as an accepted value. Encode the
// values type-preservingly (`literal`, not `String`, so `1` and `'1'` differ).
function enumMembers(entries: AnyRec): string {
    const numeric = Object.values(entries).filter((v) => typeof v === 'number');
    return Object.entries(entries)
        .filter(([k]) => !numeric.includes(+k))
        .map(([, v]) => literal(v))
        .sort()
        .join(',');
}

function v4(def: any): string {
    assertKnown(def as AnyRec, def.type, V4_KEYS);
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
            // A key schema with a fixed set of values makes each of them required,
            // unless the record is partial: `def.partial`, or in earlier Zod 4
            // releases a key schema whose `values` were taken away.
            const { keyType, valueType, partial, mode } = def as AnyRec;
            const { values } = (keyType as { _zod: { values?: unknown } })._zod;
            const required = values && !partial;
            const variant = `${required ? ';required' : ''}${mode ? `;mode=${String(mode)}` : ''}`;
            return `rec(${describe(keyType)},${describe(valueType)}${variant})[${v4Checks(def.checks)}]`;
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
            const { inclusive, discriminator, unionFallback } = def as AnyRec;
            const xor =
                inclusive === false && discriminator === undefined ? 'x' : '';
            // The first matching option decides the output, so order counts;
            // under `xor` only one can match.
            const options = (def.options as unknown[]).map(describe);
            if (xor) options.sort();
            const fallback = unionFallback ? ';fallback' : '';
            return `${xor}union{${options.join('|')}${fallback}}[${v4Checks(def.checks)}]`;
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
        // 'custom', 'transform', 'success', 'template_literal', … never get here:
        // V4_KEYS lacks them.
        default:
            throw ABSTAIN;
    }
}

// The variants of a node type that Zod gives a trait of its own. Except for
// `exactoptional`, the def tells them apart as well.
const VARIANTS = ['type', 'objectjit', 'xor', 'discriminatedunion'];

// A trait names each constructor that built the instance (`$ZodOptional`, `ZodType`,
// `ZodMiniOptional`). One this file doesn't know can validate in its own way behind
// a familiar def, so it abstains; so does a subclass. A string or number format has
// a trait each, and v4Format writes its def out whole.
function v4Variant(schema: object, zod: ZodInternals): string {
    const { traits, constr, def } = zod;
    if (constr && Object.getPrototypeOf(schema) !== constr.prototype)
        throw ABSTAIN;
    let exact = '';
    for (const trait of traits) {
        const name = /^[$_]?Zod(?:Mini(?=.))?(.+)$/.exec(trait)?.[1];
        if (!name) throw ABSTAIN;
        const variant = name.toLowerCase();
        // `z.exactOptional` has the def of `.optional()`, but rejects an explicit
        // `undefined`.
        if (variant === 'exactoptional') exact = 'exact-';
        else if (
            variant !== def['type'] &&
            !VARIANTS.includes(variant) &&
            V4_KEYS.get(def['type'] as string) !== '*'
        )
            throw ABSTAIN;
    }
    return exact;
}

// The part of a schema instance the walker starts from.
interface ZodInternals {
    readonly def: AnyRec;
    readonly traits: ReadonlySet<string>;
    readonly constr?: { readonly prototype: unknown };
}
interface ZodInstance {
    readonly _zod?: ZodInternals;
    readonly _def?: unknown;
}

// Every Zod 3 class extends `ZodType` itself, so a longer prototype chain is a subclass,
// which can validate in its own way.
function assertShipped(schema: object): void {
    let depth = 0;
    let proto: unknown = Object.getPrototypeOf(schema);
    for (; proto; proto = Object.getPrototypeOf(proto)) depth++;
    // The class, `ZodType`, `Object`.
    if (depth !== 3) throw ABSTAIN;
}

function describe(schema: unknown): string {
    if (!schema || typeof schema !== 'object') throw ABSTAIN;
    const { _zod, _def } = schema as ZodInstance;
    if (_zod) return v4Variant(schema, _zod) + v4(_zod.def);
    if (_def) {
        assertShipped(schema);
        return v3(_def);
    }
    throw ABSTAIN;
}

// The majors read some equal-looking schemas differently (`z.record` over an enum,
// an infinite number, a tuple with an optional tail), so they never share a token.
function describeRoot(schema: unknown): string {
    const major = (schema as ZodInstance)._zod ? 'v4' : 'v3';
    return `${major}|${describe(schema)}`;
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
            // `zfp3` tags the descriptor format: bump it to force a one-time,
            // safe re-fingerprint if the descriptor scheme ever changes.
            const token = hash(`zfp3|${describeRoot(schema)}`);
            return { token, strength: 'strong' };
        } catch {
            // ABSTAIN sentinel or any unexpected introspection failure → abstain.
            return { token: null, strength: 'strong' };
        }
    },
};
