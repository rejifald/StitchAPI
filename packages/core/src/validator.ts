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
     * Built from the fields a validator sets beside its text (`code` or `type`, `expected` or
     * `format`), so it is what a drift finding's `detail` and an input error's message carry. Absent
     * when the validator sets none of them.
     */
    rule?: string;
}

// Only a single short word is read: a validator is free to build `expected` as a sentence, and a
// sentence can quote the value.
const word = (v: unknown): string | undefined =>
    typeof v === 'string' && /^[\w.-]{1,64}$/.test(v) ? v : undefined;

function toIssue(path: Issue['path'], issue: { message: string }): Issue {
    const i = issue as Partial<
        Record<'code' | 'type' | 'expected' | 'format', unknown>
    >;
    const code = word(i.code ?? i.type);
    const expected = word(i.expected ?? i.format);
    return compact({
        path,
        message: issue.message,
        rule: code && (expected ? `${code}: expected ${expected}` : code),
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
                        issues: (r.error?.issues ?? []).map((i) =>
                            toIssue(i.path ?? [], i),
                        ),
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
                            issues: r.issues.map((i) =>
                                toIssue(
                                    (i.path ?? []).map((p) =>
                                        typeof p === 'object'
                                            ? (p.key as string | number)
                                            : (p as string | number),
                                    ),
                                    i,
                                ),
                            ),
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
