// Standard Schema fingerprint strategy for Effect Schema (StitchAPI ADR 0004).
//
// A raw Effect schema (`S.Struct(...)`) is NOT a Standard Schema — users wrap it
// with `S.toStandardSchemaV1(schema)`, and THAT object both carries `~standard`
// (vendor `'effect'`) and keeps the underlying `.ast`. So this strategy reads
// the schema's `.ast` and walks Effect's AST by its `_tag`, building a canonical
// structural descriptor that is hashed into an opaque token.
//
// The walker is an ALLOWLIST: it only emits a fingerprint for AST nodes whose
// validation/shape semantics it fully captures, and ABSTAINS (returns
// `token: null`) on anything else — a node with an `encoding` (a transformation
// or applied default), a node with `checks` (opaque filters such as
// `isMinLength`), `Suspend` (lazy/recursive), `Declaration`, or any unknown
// `_tag` or key. It also abstains when `S.toStandardSchemaV1` was given parse options
// that change how excess properties are treated: they never reach the AST. Abstain is
// sound: the response is then not cached by default (or is
// re-validated on hit, when the caller opts in), rather than trusted to a token
// that might collide across semantically-different schemas. Soundness beats
// coverage.
//
// `effect` is a PEER dependency and is never imported here — the strategy reads
// the schema instance it is handed, so it works against whichever Effect the app
// ships.
import { type SchemaFingerprinter, hash } from 'stitchapi/fingerprint';

// Thrown the moment a construct can't be soundly captured; caught at the top and
// turned into an abstain. A single shared instance: nothing reads its stack.
const ABSTAIN = new Error('abstain');

// The part of Effect's AST the walker reads, declared here because `effect` is
// never imported. Children stay `unknown` until `describeAst` has checked them;
// `types` and `enums` are declared as the `Union` and `Enum` nodes carry them.
interface AstNode {
    readonly _tag: string;
    readonly checks?: unknown;
    readonly encoding?: unknown;
    readonly encodingChecks?: unknown;
    readonly context?: { readonly isOptional?: unknown };
    readonly literal?: unknown;
    readonly propertySignatures?: readonly {
        readonly name: PropertyKey;
        readonly type: unknown;
    }[];
    readonly indexSignatures?: readonly {
        readonly parameter: unknown;
        readonly type: unknown;
    }[];
    readonly options?: unknown;
    readonly types: readonly unknown[];
    readonly elements?: readonly unknown[];
    readonly rest?: readonly unknown[];
    readonly enums: readonly (readonly [string, string | number])[];
}

type StandardSchema = Parameters<SchemaFingerprinter['fingerprint']>[0];

const isAstNode = (value: unknown): value is AstNode =>
    typeof value === 'object' &&
    value !== null &&
    '_tag' in value &&
    typeof value._tag === 'string';

function key(k: PropertyKey): string {
    // Two symbols can share a description.
    if (typeof k === 'symbol') throw ABSTAIN;
    return JSON.stringify(String(k));
}

// The keys of any node, and those that each kind of node adds. A key that isn't here
// would go unseen, so `describeAst` abstains on it. Annotations word an error or
// document the schema; nothing that parses reads them.
const NODE_KEYS =
    '~effect/Schema _tag annotations checks encoding context'.split(' ');
const TAG_KEYS: Record<string, string> = {
    Objects: 'propertySignatures indexSignatures encodingChecks',
    Arrays: 'elements rest isMutable encodingChecks',
    Union: 'types options encodingChecks',
    Literal: 'literal',
    Enum: 'enums',
};

function assertKnown(
    node: object,
    known: readonly string[],
    more?: string,
): void {
    const more_ = more?.split(' ') ?? [];
    for (const [k, v] of Object.entries(node))
        if (v !== undefined && !known.includes(k) && !more_.includes(k))
            throw ABSTAIN;
}

const hasEntries = (checks: unknown): boolean =>
    Array.isArray(checks) && checks.length > 0;

// Effect 4 marks an optional struct key / tuple element on the node's context.
const isOptional = (node: unknown): boolean =>
    Boolean((node as AstNode).context?.isOptional);

// Canonical encoding of a `Literal` AST node's value. Effect literals are
// string/number/boolean/bigint/null; anything else (e.g. a symbol) abstains.
function literal(node: AstNode): string {
    const v: unknown = node.literal;
    if (v === null) return 'null';
    const t = typeof v;
    if (typeof v === 'number' && !Number.isFinite(v)) return `num:${String(v)}`;
    if (t === 'string' || t === 'number' || t === 'boolean')
        return JSON.stringify(v);
    if (t === 'bigint') return `bi:${(v as bigint).toString()}`;
    throw ABSTAIN;
}

// Walk one AST node into a canonical descriptor string. Recursion bottoms out on
// keyword leaves; keyed children are sorted so key order never affects the
// fingerprint, while union members keep their written order.
function describeAst(ast: unknown): string {
    if (!isAstNode(ast)) throw ABSTAIN;
    // Checks are opaque predicates and an encoding is a transformation: neither
    // is captured by the node's shape, so a bare shape token would collide.
    if (hasEntries(ast.checks) || ast.encoding) throw ABSTAIN;
    assertKnown(ast, NODE_KEYS, TAG_KEYS[ast._tag]);

    switch (ast._tag) {
        // ---- object / record ------------------------------------------------
        case 'Objects': {
            if (hasEntries(ast.encodingChecks)) throw ABSTAIN;
            const props = ast.propertySignatures ?? [];
            const fields = props
                .map(
                    (p) =>
                        `${key(p.name)}:${isOptional(p.type) ? '?' : ''}${describeAst(
                            p.type,
                        )}`,
                )
                .sort();
            // Index signatures (Record) — sorted so order is irrelevant. These
            // must be captured so a Record is never confused with an empty/other
            // struct: `S.Record({key,value})` has no propertySignatures.
            const idx = (ast.indexSignatures ?? [])
                .map((s) => {
                    assertKnown(s, ['parameter', 'type']);
                    return `${describeAst(s.parameter)}=>${describeAst(s.type)}`;
                })
                .sort();
            return `obj{${fields.join(',')};idx[${idx.join(',')}]}`;
        }

        // ---- keyword leaves -------------------------------------------------
        case 'String':
            return 'str';
        case 'Number':
            return 'num';
        case 'Boolean':
            return 'bool';
        case 'BigInt':
            return 'bigint';
        case 'Symbol':
            return 'symbol';
        case 'Undefined':
            return 'undef';
        case 'Void':
            return 'void';
        case 'Unknown':
            return 'unknown';
        case 'Any':
            return 'any';
        case 'ObjectKeyword':
            return 'object';
        case 'Null':
            return 'lit(null)';
        case 'Never':
            return 'never';

        // ---- literals -------------------------------------------------------
        case 'Literal':
            return `lit(${literal(ast)})`;

        // ---- composites -----------------------------------------------------
        case 'Union': {
            // `options` (anyOf/oneOf) changes which members match.
            if (ast.options || hasEntries(ast.encodingChecks)) throw ABSTAIN;
            // The first matching member decides the output, so order counts.
            const members = ast.types.map(describeAst);
            return `union{${members.join('|')}}`;
        }
        case 'Arrays': {
            // `S.Tuple` → elements only; `S.Array` → rest only; both land here.
            if (hasEntries(ast.encodingChecks)) throw ABSTAIN;
            const elements = ast.elements ?? [];
            const els = elements
                .map((e) => `${isOptional(e) ? '?' : ''}${describeAst(e)}`)
                .join(',');
            const rest = (ast.rest ?? []).map(describeAst).join(',');
            return `tup[${els};rest=${rest}]`;
        }
        case 'Enum': {
            // `enums` is an array of `[name, value]` pairs.
            const pairs = ast.enums
                .map(
                    ([k, v]) =>
                        `${key(k)}=${Number.isFinite(v) || typeof v === 'string' ? JSON.stringify(v) : `num:${String(v)}`}`,
                )
                .sort();
            return `enum{${pairs.join(',')}}`;
        }

        // ---- abstain --------------------------------------------------------
        // Suspend (lazy/recursive), Declaration (opaque custom), TemplateLiteral,
        // UniqueSymbol, and any unknown tag → not soundly capturable.
        default:
            throw ABSTAIN;
    }
}

// ---- parse options ---------------------------------------------------------

// Effect drops a property a struct doesn't declare, unless the wrapper was given
// `parseOptions: { onExcessProperty: … }`. No key of the schema shows that option, so
// find it out: validate a value that fits, with one property too many.
const EXCESS = '~stitchapi/excess';

// A value that fits a described node, with the excess property on every struct.
// `structs` counts them. No value fits a `Never`, so a struct that needs one fails the
// validation and abstains.
function sample(ast: AstNode, seen: { structs: number }): unknown {
    const of = (child: unknown): unknown => sample(child as AstNode, seen);
    switch (ast._tag) {
        case 'Objects': {
            const out: Record<PropertyKey, unknown> = {};
            const props = ast.propertySignatures ?? [];
            for (const p of props) out[String(p.name)] = of(p.type);
            for (const { parameter, type } of ast.indexSignatures ?? []) {
                const symbol = (parameter as AstNode)._tag === 'Symbol';
                // `0` is a string key and a number key.
                out[symbol ? Symbol('sample') : '0'] = of(type);
            }
            // On a record the property is an entry like any other, and an empty
            // struct takes any value as it is.
            if (props.length && !ast.indexSignatures?.length) {
                seen.structs++;
                out[EXCESS] = true;
            }
            return out;
        }
        case 'Arrays':
            return [...(ast.elements ?? []), ...(ast.rest ?? [])].map(of);
        case 'Union': {
            // The first member that holds a struct, or else the first one.
            const values: unknown[] = [];
            for (const member of ast.types) {
                const before = seen.structs;
                const value = of(member);
                if (seen.structs > before) return value;
                values.push(value);
            }
            return values[0];
        }
        case 'Literal':
            return ast.literal;
        case 'Enum':
            return ast.enums[0]?.[1];
        case 'String':
            return '';
        case 'Number':
            return 0;
        case 'Boolean':
            return false;
        case 'BigInt':
            return BigInt(0);
        case 'Symbol':
            return Symbol('sample');
        case 'ObjectKeyword':
            return {};
        case 'Undefined':
        case 'Void':
        case 'Never':
            return undefined;
        // Null, Any, Unknown
        default:
            return null;
    }
}

function assertDropsExcess(schema: StandardSchema, ast: AstNode): void {
    const seen = { structs: 0 };
    const value = sample(ast, seen);
    // Without a struct the option changes nothing.
    if (!seen.structs) return;
    const result = schema['~standard'].validate(value);
    if (!('value' in result)) throw ABSTAIN;
    JSON.stringify(result.value, (k, v: unknown) => {
        if (k === EXCESS) throw ABSTAIN;
        return typeof v === 'bigint' ? null : v;
    });
}

/**
 * Fingerprint strategy for Effect Schema. The schema handed in must be the
 * Standard Schema produced by `S.toStandardSchemaV1(...)` (it carries both
 * `~standard.vendor === 'effect'` and the underlying `.ast`). Register it once at
 * startup:
 *
 * ```ts
 * import { fingerprinters } from 'stitchapi/fingerprint';
 * import { effectFingerprinter } from '@stitchapi/fingerprint-effect';
 * fingerprinters.register(effectFingerprinter);
 * ```
 */
export const effectFingerprinter: SchemaFingerprinter = {
    vendor: 'effect',
    range: '^4.0.0',
    fingerprint(schema) {
        try {
            const ast = (schema as { ast?: unknown }).ast;
            const descriptor = describeAst(ast);
            assertDropsExcess(schema, ast as AstNode);
            // `efp3` tags the descriptor format: bump it to force a one-time,
            // safe re-fingerprint if the descriptor scheme ever changes.
            const token = hash(`efp3|${descriptor}`);
            return { token, strength: 'strong' };
        } catch {
            // ABSTAIN sentinel or any unexpected introspection failure → abstain.
            return { token: null, strength: 'strong' };
        }
    },
};
