// Standard Schema fingerprint strategy for Valibot (StitchAPI ADR 0004).
//
// Walks Valibot's internal representation — a schema is a plain object with a
// `.kind` of `'schema'`, a `.type` discriminator (`'object'`/`'string'`/…), and
// type-specific children (`.entries`, `.wrapped`, `.item`, `.options`, …). A
// PIPED schema (`v.pipe(v.string(), v.minLength(2))`) carries a `.pipe` array of
// `[baseSchema, ...actions]`, each action a `{ kind, type, requirement }` record.
//
// The walker is an ALLOWLIST: it only emits a fingerprint for constructs whose
// validation/shape semantics it fully captures, and ABSTAINS (`token: null`) on
// anything else — opaque `check`/`custom`/`transform`/`brand` pipe actions, any
// action whose `requirement` is a function (hidden, unserialisable logic), a
// `default` made by a function, a `fallback`, or any node, schema key or action it
// doesn't know. Abstain is sound: the
// response is then not cached by default (or is re-validated on hit, when the
// caller opts in), rather than trusted to a token that might collide across
// semantically-different schemas.
//
// `valibot` is a PEER dependency and is never imported here — the strategy reads
// the schema instance it is handed, so it works against whichever Valibot the
// app ships.
import { type SchemaFingerprinter, hash } from 'stitchapi/fingerprint';

// Thrown the moment a construct can't be soundly captured; caught at the top and
// turned into an abstain. A single shared instance: nothing reads its stack.
const ABSTAIN = new Error('abstain');

type AnyRec = Record<string, unknown>;

const key = (k: string): string => JSON.stringify(k);

function literal(v: unknown): string {
    if (v === null) return 'null';
    const t = typeof v;
    if (typeof v === 'number' && !Number.isFinite(v)) return `num:${String(v)}`;
    if (t === 'string' || t === 'number' || t === 'boolean')
        return JSON.stringify(v);
    if (t === 'bigint') return `bi:${(v as bigint).toString()}`;
    throw ABSTAIN;
}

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

// The validation actions whose type and parameters say all they do. Any other keeps
// its logic in a function, or is one this file doesn't know.
const DATA_ACTIONS = new Set(
    (
        'base64 bic bytes code_points cuid2 decimal digits domain email emoji empty ' +
        'ends_with entries excludes graphemes gt_value hash hex_color hexadecimal ' +
        'includes ip ipv4 ipv6 iso_date iso_date_time iso_date_time_second iso_time ' +
        'iso_time_second iso_timestamp iso_week isrc jws_compact ksuid length ' +
        'lt_value mac mac48 mac64 max_bytes max_code_points max_entries ' +
        'max_graphemes max_length max_size max_value max_words mime_type min_bytes ' +
        'min_code_points min_entries min_graphemes min_length min_size min_value ' +
        'min_words multiple_of nanoid non_empty non_trimmed not_bytes ' +
        'not_code_points not_entries not_graphemes not_length not_size not_value ' +
        'not_values not_words octal regex rfc_email size slug starts_with trimmed ' +
        'ulid uuid value values words'
    ).split(' '),
);

// The keys of an action that `action` reads by name, or that don't decide what is
// valid (`expects` and `message` word the error; `async` and `~run` carry it out).
const ACTION_KEYS = new Set([
    'kind',
    'type',
    'reference',
    'async',
    'expects',
    'message',
    'requirement',
    '~run',
]);

// Describe one pipe ACTION (a validation/transformation step). Abstains on any
// transformation, any action not known to be plain data, or a function-valued
// requirement (canon throws on one).
function action(a: unknown): string {
    if (!a || typeof a !== 'object') throw ABSTAIN;
    const act = a as AnyRec;
    const type = act['type'];
    // A transformation mutates the value, and a nested 'schema' guard or a
    // 'metadata' item isn't a check at all: only a validation is described here.
    if (act['kind'] !== 'validation') throw ABSTAIN;
    if (typeof type !== 'string' || !DATA_ACTIONS.has(type)) throw ABSTAIN;
    const req = 'requirement' in act ? `=${canon(act['requirement'])}` : '';
    // Some actions take a parameter beside `requirement` (`locales` on the word
    // actions). Fold in every other key, so a new one can't slip through.
    const rest = Object.entries(act).filter(([k]) => !ACTION_KEYS.has(k));
    const params = rest.length ? `;${canon(Object.fromEntries(rest))}` : '';
    return `${type}${req}${params}`;
}

// The schema keys that don't decide what is valid, and those each type is described
// from. A key the table doesn't list for a type would go unseen, so it abstains.
const NOISE_KEYS =
    'kind type reference expects async message pipe ~standard ~run'.split(' ');
const SCHEMA_KEYS = new Map(
    Object.entries({
        object: 'entries',
        strict_object: 'entries',
        loose_object: 'entries',
        object_with_rest: 'entries rest',
        optional: 'wrapped default',
        exact_optional: 'wrapped default',
        nullable: 'wrapped default',
        nullish: 'wrapped default',
        non_optional: 'wrapped',
        non_nullable: 'wrapped',
        non_nullish: 'wrapped',
        array: 'item',
        tuple: 'items',
        strict_tuple: 'items',
        loose_tuple: 'items',
        tuple_with_rest: 'items rest',
        record: 'key value',
        map: 'key value',
        set: 'value',
        literal: 'literal',
        picklist: 'options',
        // `options` are the values it accepts, `enum` is where they came from.
        enum: 'options enum',
        union: 'options',
        variant: 'options key',
        intersect: 'options',
    }),
);

function assertKnown(s: AnyRec, type: string): void {
    const read = SCHEMA_KEYS.get(type)?.split(' ') ?? [];
    for (const k of Object.keys(s))
        if (!NOISE_KEYS.includes(k) && !read.includes(k)) throw ABSTAIN;
}

// A wrapper (optional/nullable/nullish/exact_optional) carries a `default` property
// even when none was supplied — its VALUE is `undefined` then. A plain value is part
// of the contract; canon abstains on a function that makes one.
const defaultOf = (s: AnyRec): string =>
    s['default'] === undefined ? '' : `;=${canon(s['default'])}`;

function schemaBody(s: AnyRec, type: string): string {
    switch (type) {
        case 'object':
        case 'strict_object':
        case 'loose_object':
        case 'object_with_rest': {
            const entries = (s['entries'] as AnyRec) ?? {};
            const fields = Object.keys(entries)
                .sort()
                .map((k) => `${key(k)}:${describe(entries[k])}`);
            const rest =
                'rest' in s && s['rest'] ? `;rest=${describe(s['rest'])}` : '';
            return `${type}{${fields.join(',')}${rest}}`;
        }
        case 'string':
            return 'str';
        case 'number':
            return 'num';
        case 'bigint':
            return 'bigint';
        case 'boolean':
            return 'bool';
        case 'date':
            return 'date';
        case 'symbol':
            return 'symbol';
        case 'null':
            return 'null';
        case 'undefined':
            return 'undef';
        case 'void':
            return 'void';
        case 'nan':
            return 'nan';
        case 'any':
            return 'any';
        case 'unknown':
            return 'unknown';
        case 'never':
            return 'never';
        case 'optional':
            return `opt(${describe(s['wrapped'])}${defaultOf(s)})`;
        case 'exact_optional':
            return `xopt(${describe(s['wrapped'])}${defaultOf(s)})`;
        case 'nullable':
            return `nul(${describe(s['wrapped'])}${defaultOf(s)})`;
        case 'nullish':
            return `nullish(${describe(s['wrapped'])}${defaultOf(s)})`;
        case 'non_optional':
            return `nonopt(${describe(s['wrapped'])})`;
        case 'non_nullable':
            return `nonnul(${describe(s['wrapped'])})`;
        case 'non_nullish':
            return `nonnullish(${describe(s['wrapped'])})`;
        case 'array':
            return `arr(${describe(s['item'])})`;
        case 'tuple':
        case 'strict_tuple':
        case 'loose_tuple': {
            const items = (s['items'] as readonly unknown[]) ?? [];
            const rest =
                'rest' in s && s['rest'] ? `;rest=${describe(s['rest'])}` : '';
            return `${type}[${items.map(describe).join(',')}${rest}]`;
        }
        case 'tuple_with_rest':
            return `tupr[${((s['items'] as readonly unknown[]) ?? [])
                .map(describe)
                .join(',')};rest=${describe(s['rest'])}]`;
        case 'record':
            return `rec(${describe(s['key'])},${describe(s['value'])})`;
        case 'map':
            return `map(${describe(s['key'])},${describe(s['value'])})`;
        case 'set':
            return `set(${describe(s['value'])})`;
        case 'literal':
            return `lit(${literal(s['literal'])})`;
        case 'picklist': {
            const opts = (s['options'] as readonly unknown[]) ?? [];
            return `pick{${opts.map(literal).sort().join('|')}}`;
        }
        case 'enum': {
            // The accepted values. A numeric TS enum also maps each value back to
            // its name, which Valibot leaves out of `options`.
            const values = s['options'] as readonly unknown[];
            return `enum{${values.map(literal).sort().join('|')}}`;
        }
        case 'union':
        case 'variant': {
            const opts = (s['options'] as readonly unknown[]) ?? [];
            const tag =
                type === 'variant' && typeof s['key'] === 'string'
                    ? `key=${key(s['key'])};`
                    : '';
            // The first matching option decides the output, so order counts.
            return `union{${tag}${opts.map(describe).join('|')}}`;
        }
        case 'intersect':
            return `and{${((s['options'] as readonly unknown[]) ?? [])
                .map(describe)
                .sort()
                .join('&')}}`;
        // 'pipe'-only constructs, lazy, custom, instance, promise, file, blob,
        // and anything unrecognised → abstain via the default arm.
        default:
            throw ABSTAIN;
    }
}

// The base of a schema, and the actions of its pipe. A piped schema copies the keys
// of `pipe[0]`, but what runs is `pipe[0]` itself, then the actions — so describe
// that one, which can be piped too (`v.pipe(v.pipe(a, b), c)`).
function parts(schema: unknown): { base: string; actions: string[] } {
    if (!schema || typeof schema !== 'object') throw ABSTAIN;
    const s = schema as AnyRec;
    const type = s['type'];
    if (s['kind'] !== 'schema' || typeof type !== 'string') throw ABSTAIN;
    // This also abstains on `v.fallback`, which replaces a failing value with its
    // own, as Zod's `.catch` does.
    assertKnown(s, type);
    const pipe = s['pipe'];
    if (!Array.isArray(pipe)) return { base: schemaBody(s, type), actions: [] };
    const [first, ...rest] = pipe as unknown[];
    const inner = parts(first);
    return {
        base: inner.base,
        actions: [...inner.actions, ...rest.map(action)],
    };
}

function describe(schema: unknown): string {
    const { base, actions } = parts(schema);
    // Sorted, so the order actions were written in does not matter.
    return actions.length ? `${base}|p[${actions.sort().join(',')}]` : base;
}

/**
 * Fingerprint strategy for Valibot schemas. Register it once at startup:
 *
 * ```ts
 * import { fingerprinters } from 'stitchapi/fingerprint';
 * import { valibotFingerprinter } from '@stitchapi/fingerprint-valibot';
 * fingerprinters.register(valibotFingerprinter);
 * ```
 */
export const valibotFingerprinter: SchemaFingerprinter = {
    vendor: 'valibot',
    range: '^1.0.0',
    fingerprint(schema) {
        try {
            // `vfp3` tags the descriptor format: bump it to force a one-time,
            // safe re-fingerprint if the descriptor scheme ever changes.
            const token = hash(`vfp3|${describe(schema)}`);
            return { token, strength: 'strong' };
        } catch {
            // ABSTAIN sentinel or any unexpected introspection failure → abstain.
            return { token: null, strength: 'strong' };
        }
    },
};
