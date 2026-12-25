// A tiny adapter that makes validation flexible: a `Validator` can be backed by
// Zod (`safeParse`), any Standard Schema (`~standard`), or a plain predicate.
// This is how we honour "Zod-first projects keep Zod" while also accepting Valibot/ArkType.
import { compact } from './compact';
import { isStandardSchema } from './standard-schema';

export interface Issue {
    path: (string | number)[];
    /** The validator's own text. It can quote the value that failed. */
    message: string;
    /**
     * Which check failed, without the value: `invalid_type: expected string`, `too_small`, `email`.
     * Built from the fields a validator sets beside its text: `code` or `type` where it is one short
     * word, `expected` or `format` where it names a type. A drift finding's `detail` starts with it.
     * Absent when the validator sets none of them.
     */
    rule?: string;
}

// How validators spell a type: `string`, `a string`, `(string | null)`. These are the only words (types
// and common formats) repeated from an issue. `expected` can hold anything a schema's author wrote, a
// literal of the data included, so it is used only when all of it is on this list.
const TYPES =
    /^\(*(?:(?:an?|or|string|number|int(?:eger)?|bigint|boolean|null|undefined|object|array|tuple|record|map|set|date(?:time)?|function|email|url|uuid)\b[\s|,()]*)+$/;

/**
 * Which check failed, in words a sink may show: the rule where it is one short word, the type it
 * `expected` where that names one, and the type that arrived (`received`, from the library itself).
 */
export function ruleOf(
    code: unknown,
    expected: unknown,
    received?: string,
): string | undefined {
    const text = typeof expected === 'string' ? expected.toLowerCase() : '';
    const types =
        TYPES.test(text) && text.match(/\b(?!(?:an?|or)\b)\w+/g)?.join(' | ');
    const facts = [
        types && `expected ${types}`,
        received && `received ${received}`,
    ].filter(Boolean);
    const rule =
        typeof code === 'string' && /^[\w.-]{1,64}$/.test(code) && code;
    return [rule, facts.join(', ')].filter(Boolean).join(': ') || undefined;
}

function toIssue(issue: {
    message: string;
    path?: readonly (PropertyKey | { key: PropertyKey })[] | undefined;
}): Issue {
    const i = issue as typeof issue &
        Partial<Record<'code' | 'type' | 'expected' | 'format', unknown>>;
    return compact({
        // Not `path.map`: ArkType's path is an `Array` subclass whose empty copy has an element.
        path: Array.from(
            i.path ?? [],
            (p) => (typeof p === 'object' ? p.key : p) as string | number,
        ),
        message: i.message,
        rule: ruleOf(i.code ?? i.type, i.expected ?? i.format),
    });
}

export type ValidationResult<T> =
    { ok: true; value: T } | { ok: false; issues: Issue[] };

export interface Validator<T = unknown> {
    validate(value: unknown): Promise<ValidationResult<T>>;
    /**
     * The raw schema this validator wraps (Zod / Valibot / ArkType / any Standard Schema /
     * predicate), attached non-enumerably by {@link toValidator}. The response cache reads it to
     * fingerprint the output contract (ADR 0004): the wrapper itself hides the original
     * `~standard.vendor` the fingerprint strategy dispatches on. Non-enumerable, so it never lands
     * in `__config`, JSON, or trace payloads.
     *
     * Named `schema`, not `source`: `Inspection.source` is data PROVENANCE
     * (`'live' | 'cache' | 'stream'`), and one word may not carry two concepts and two
     * value-spaces across the surface (CONTRACT.md P1). Both are exported from the `stitchapi`
     * root barrel, so the collision was reachable in a single import.
     */
    readonly schema?: unknown;
}

// Attach the raw schema to a wrapper non-enumerably, so the cache can fingerprint the output
// contract (ADR 0004) without the schema leaking through enumerable copies into `__config`/traces.
function withSchema(validator: Validator, schema: unknown): Validator {
    return Object.defineProperty(validator, 'schema', {
        value: schema,
        enumerable: false,
    });
}

/** Coerce a Zod schema | Standard Schema | Validator | undefined into a Validator. */
export function toValidator(schema: unknown): Validator | undefined {
    if (schema == null) return undefined;

    // Already a Validator
    if (
        typeof (schema as Validator).validate === 'function' &&
        !isStandardSchema(schema)
    ) {
        // Zod also has `.parse`, distinguish by checking for safeParse below first.
        if (
            typeof (schema as { safeParse?: unknown }).safeParse !== 'function'
        ) {
            return schema as Validator;
        }
    }

    // Zod (v3): has safeParse
    const zodLike = schema as { safeParse?: (v: unknown) => ZodResult };
    const { safeParse } = zodLike;
    if (typeof safeParse === 'function') {
        return withSchema(
            {
                async validate(value) {
                    const r = safeParse(value);
                    if (r.success) return { ok: true, value: r.data };
                    return {
                        ok: false,
                        issues: (r.error?.issues ?? []).map(toIssue),
                    };
                },
            },
            schema,
        );
    }

    // Standard Schema
    if (isStandardSchema(schema)) {
        return withSchema(
            {
                async validate(value) {
                    const r = await schema['~standard'].validate(value);
                    if ('issues' in r && r.issues) {
                        return {
                            ok: false,
                            issues: r.issues.map(toIssue),
                        };
                    }
                    return { ok: true, value: (r as { value: unknown }).value };
                },
            },
            schema,
        );
    }

    // Plain predicate: (value: unknown) => boolean
    if (typeof schema === 'function') {
        const predicate = schema as (v: unknown) => boolean;
        return withSchema(
            {
                async validate(value) {
                    if (predicate(value)) return { ok: true, value };
                    return {
                        ok: false,
                        issues: [
                            {
                                path: [],
                                message: 'Predicate returned false',
                                rule: 'predicate',
                            },
                        ],
                    };
                },
            },
            schema,
        );
    }

    throw new Error(
        `Unsupported schema passed to toValidator(): received ${typeof schema}. Fix: pass a Standard Schema, a Zod-style {parse}, a {validate} object, or a (value)=>boolean predicate.`,
    );
}

interface ZodResult {
    success: boolean;
    data?: unknown;
    error?: { issues?: { path?: (string | number)[]; message: string }[] };
}
