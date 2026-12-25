// Conformance proof for the Valibot fingerprint strategy (StitchAPI ADR 0004).
import { valibotFingerprinter } from '../src';

import { conformance } from 'stitchapi/testing';
import type { FingerprintFixtures } from 'stitchapi/testing';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

const rawCheck = v.rawCheck<string>(() => undefined);

const fixtures: FingerprintFixtures = {
    stable: [
        {
            label: 'user',
            schema: () => v.object({ id: v.number(), name: v.string() }),
        },
        {
            label: 'string-min2',
            schema: () => v.pipe(v.string(), v.minLength(2)),
        },
        { label: 'enum-ab', schema: () => v.picklist(['a', 'b']) },
        {
            label: 'nested',
            schema: () =>
                v.object({
                    tags: v.array(v.string()),
                    age: v.optional(v.number()),
                }),
        },
    ],
    equivalent: [
        // Permuted KEY ORDER must hash equal (the walker sorts object keys).
        {
            label: 'key-order',
            a: () => v.object({ id: v.number(), name: v.string() }),
            b: () => v.object({ name: v.string(), id: v.number() }),
        },
        // Permuted ACTION ORDER must hash equal (the walker sorts pipe actions).
        {
            label: 'action-order',
            a: () => v.pipe(v.string(), v.minLength(2), v.maxLength(8)),
            b: () => v.pipe(v.string(), v.maxLength(8), v.minLength(2)),
        },
        // Re-ordered picklist members describe the same set.
        {
            label: 'picklist-order',
            a: () => v.picklist(['a', 'b', 'c']),
            b: () => v.picklist(['c', 'a', 'b']),
        },
    ],
    distinct: [
        { label: 'string', schema: () => v.string() },
        {
            label: 'string-min2',
            schema: () => v.pipe(v.string(), v.minLength(2)),
        },
        // CONSTRAINT VALUE changed: min 2 vs min 3.
        {
            label: 'string-min3',
            schema: () => v.pipe(v.string(), v.minLength(3)),
        },
        { label: 'number', schema: () => v.number() },
        // CONSTRAINT VALUE changed on a numeric bound.
        {
            label: 'number-min5',
            schema: () => v.pipe(v.number(), v.minValue(5)),
        },
        { label: 'boolean', schema: () => v.boolean() },
        { label: 'obj-id', schema: () => v.object({ id: v.number() }) },
        // FIELD ADDED.
        {
            label: 'obj-id-name',
            schema: () => v.object({ id: v.number(), name: v.string() }),
        },
        // FIELD TYPE CHANGED.
        { label: 'obj-id-string', schema: () => v.object({ id: v.string() }) },
        // OPTIONAL vs required.
        {
            label: 'obj-id-optional',
            schema: () => v.object({ id: v.optional(v.number()) }),
        },
        // NULLABLE.
        {
            label: 'obj-id-nullable',
            schema: () => v.object({ id: v.nullable(v.number()) }),
        },
        // ENUM / picklist variants.
        { label: 'pick-ab', schema: () => v.picklist(['a', 'b']) },
        { label: 'pick-abc', schema: () => v.picklist(['a', 'b', 'c']) },
        // LITERAL value.
        { label: 'literal-x', schema: () => v.literal('x') },
        { label: 'literal-y', schema: () => v.literal('y') },
        { label: 'array-string', schema: () => v.array(v.string()) },
        // UNION variants.
        { label: 'union-sn', schema: () => v.union([v.string(), v.number()]) },
        {
            label: 'union-snb',
            schema: () => v.union([v.string(), v.number(), v.boolean()]),
        },
        // Less-common Valibot types the original battery omitted — each exercises
        // a distinct type-dispatch branch and must fingerprint to a unique value.
        { label: 'bigint', schema: () => v.bigint() },
        { label: 'date', schema: () => v.date() },
        { label: 'symbol', schema: () => v.symbol() },
        { label: 'null', schema: () => v.null_() },
        { label: 'undefined', schema: () => v.undefined_() },
        { label: 'void', schema: () => v.void_() },
        { label: 'nan', schema: () => v.nan() },
        { label: 'any', schema: () => v.any() },
        { label: 'unknown', schema: () => v.unknown() },
        { label: 'never', schema: () => v.never() },
        { label: 'nullable', schema: () => v.nullable(v.string()) },
        { label: 'nullish', schema: () => v.nullish(v.string()) },
        {
            label: 'tuple',
            schema: () => v.tuple([v.string(), v.number()]),
        },
        {
            label: 'record',
            schema: () => v.record(v.string(), v.number()),
        },
        { label: 'map', schema: () => v.map(v.string(), v.number()) },
        { label: 'set', schema: () => v.set(v.number()) },
        { label: 'enum', schema: () => v.enum_({ A: 'x', B: 'y' }) },
        {
            label: 'variant',
            schema: () =>
                v.variant('t', [
                    v.object({ t: v.literal('a') }),
                    v.object({ t: v.literal('b') }),
                ]),
        },
        {
            label: 'intersect',
            schema: () =>
                v.intersect([
                    v.object({ a: v.number() }),
                    v.object({ b: v.string() }),
                ]),
        },
        {
            label: 'strict-object',
            schema: () => v.strictObject({ id: v.number() }),
        },
        {
            label: 'loose-object',
            schema: () => v.looseObject({ id: v.number() }),
        },
        // A plain default is part of the contract.
        {
            label: 'optional-string',
            schema: () => v.optional(v.string()),
        },
        {
            label: 'optional-default-x',
            schema: () => v.optional(v.string(), 'x'),
        },
        {
            label: 'optional-default-y',
            schema: () => v.optional(v.string(), 'y'),
        },
        {
            label: 'nullable-default-x',
            schema: () => v.nullable(v.string(), 'x'),
        },
    ],
    abstain: [
        // Opaque predicate (check) → cannot capture the logic.
        {
            label: 'check',
            schema: () =>
                v.pipe(
                    v.string(),
                    v.check((x) => x.length > 0),
                ),
        },
        // Value-mutating transform → not captured by shape.
        {
            label: 'transform',
            schema: () =>
                v.pipe(
                    v.string(),
                    v.transform((x) => x.length),
                ),
        },
        // Function-valued requirement (integer's requirement is a predicate fn).
        {
            label: 'integer-fn-requirement',
            schema: () => v.pipe(v.number(), v.integer()),
        },
        // A default made by a function → opaque value injection.
        {
            label: 'optional-default-function',
            schema: () => v.optional(v.string(), () => 'fallback'),
        },
        // Actions and wrappers the walker doesn't know.
        {
            label: 'custom-action',
            schema: () =>
                v.pipe(v.number(), {
                    ...v.minValue(1),
                    type: 'even',
                } as never),
        },
        { label: 'raw-check', schema: () => v.pipe(v.string(), rawCheck) },
        {
            label: 'cached',
            schema: () => v.cache(v.string()),
        },
        // A fallback replaces a failing value, the way Zod's `.catch` does.
        // Whatever it is set to, the schema no longer says what comes out.
        {
            label: 'fallback-value',
            schema: () => v.fallback(v.string(), 'x'),
        },
        {
            label: 'fallback-function',
            schema: () => v.fallback(v.string(), () => 'x'),
        },
        {
            label: 'fallback-undefined',
            schema: () => v.fallback(v.optional(v.string()), undefined),
        },
        {
            label: 'fallback-async',
            schema: () => v.fallbackAsync(v.string(), 'x'),
        },
        {
            label: 'fallback-field',
            schema: () => v.object({ a: v.fallback(v.string(), 'x') }),
        },
        {
            label: 'fallback-then-pipe',
            schema: () => v.pipe(v.fallback(v.string(), 'x'), v.minLength(1)),
        },
        // A transform inside a nested pipe is still a transform.
        {
            label: 'nested-pipe-transform',
            schema: () =>
                v.pipe(
                    v.pipe(
                        v.string(),
                        v.transform((x) => `${x}!`),
                    ),
                    v.maxLength(9),
                ),
        },
        // Branding is a transformation action → abstain.
        {
            label: 'brand',
            schema: () => v.pipe(v.string(), v.brand('UserId')),
        },
        // Lazy / recursive schema is not soundly walkable → abstain.
        {
            label: 'lazy',
            schema: () => v.lazy(() => v.string()),
        },
    ],
};

const token = (schema: unknown): string | null =>
    valibotFingerprinter.fingerprint(schema as never).token;

describe('@stitchapi/fingerprint-valibot', () => {
    it('passes the fingerprint conformance contract', () => {
        const report = conformance.fingerprint(valibotFingerprinter, fixtures);
        expect(report.violations).toEqual([]);
        expect(report.ok).toBe(true);
        expect(() => {
            conformance.assert(report);
        }).not.toThrow();
    });

    it('gives an ordinary nested schema a stable token', () => {
        const make = (): unknown =>
            v.object({
                id: v.pipe(v.string(), v.uuid()),
                role: v.picklist(['admin', 'user']),
                tags: v.array(v.pipe(v.string(), v.nonEmpty(), v.trimmed())),
                nick: v.optional(v.nullable(v.string())),
                limit: v.optional(v.number(), 10),
                range: v.optional(v.object({ from: v.number() }), { from: 0 }),
                contact: v.union([
                    v.object({ email: v.pipe(v.string(), v.email()) }),
                    v.object({ phone: v.string() }),
                ]),
                address: v.object({ geo: v.tuple([v.number(), v.number()]) }),
            });
        expect(token(make())).not.toBeNull();
        expect(token(make())).toBe(token(make()));
    });

    // Valibot leaves the reverse names of a numeric enum out of what it accepts.
    it('reads the accepted values of an enum, not its entries', () => {
        enum Color {
            Red,
            Green,
        }
        expect(v.safeParse(v.enum(Color), 'Red').success).toBe(false);
        expect(token(v.enum(Color))).toBe(token(v.enum({ a: 0, b: 1 })));
        expect(token(v.enum({ 0: 'Red', Red: 0 }))).not.toBe(
            token(v.enum({ A: 'Red', B: 0 })),
        );
    });

    it('separates values that JSON writes alike', () => {
        const at = new Date('2020-01-01T00:00:00.000Z');
        const value = (x: unknown): string | null =>
            token(v.pipe(v.any(), v.value(x as never)));
        expect(value(at)).not.toBeNull();
        expect(value(at)).not.toBe(value(at.toISOString()));
        expect(value(5n)).not.toBe(value('bi:5'));
        expect(value(Infinity)).not.toBe(value('num:Infinity'));
    });

    it('describes what a pipe runs, not the keys it copied', () => {
        const piped = v.pipe(v.object({ a: v.string() }), v.minEntries(1));
        const altered = { ...piped, entries: { b: v.string() } };
        expect(v.safeParse(altered, { a: 'x' }).success).toBe(true);
        expect(token(altered)).toBe(token(piped));
    });

    it('never ignores a schema key it does not know', () => {
        for (const schema of [v.string(), v.object({}), v.array(v.string())])
            expect(token({ ...schema, newConstraint: 1 })).toBeNull();
    });

    it('declares the valibot vendor and a supported range', () => {
        expect(valibotFingerprinter.vendor).toBe('valibot');
        expect(valibotFingerprinter.range).toBe('^1.0.0');
    });

    // The word actions keep their locale beside `requirement`.
    it.each([
        ['words', v.words],
        ['minWords', v.minWords],
        ['maxWords', v.maxWords],
        ['notWords', v.notWords],
    ])('separates `%s` by locale', (_name, action) => {
        const token = (locale: string): string | null =>
            valibotFingerprinter.fingerprint(
                v.pipe(
                    v.string(),
                    (action as typeof v.words)(locale, 2),
                ) as never,
            ).token;
        expect(token('en')).not.toBeNull();
        expect(token('ja')).not.toBe(token('en'));
    });

    it('abstains (null) on a parameter that is a class instance', () => {
        for (const locale of ['en', 'ja']) {
            const schema = v.pipe(
                v.string(),
                v.words(new Intl.Locale(locale), 2),
            );
            expect(
                valibotFingerprinter.fingerprint(schema as never).token,
            ).toBeNull();
        }
    });

    it('separates infinite bounds and literals', () => {
        const token = (schema: unknown): string | null =>
            valibotFingerprinter.fingerprint(schema as never).token;
        for (const [a, b] of [
            [
                v.pipe(v.number(), v.maxValue(Infinity)),
                v.pipe(v.number(), v.maxValue(-Infinity)),
            ],
            [v.literal(Infinity), v.literal(-Infinity)],
        ]) {
            expect(token(a)).not.toBeNull();
            expect(token(b)).not.toBe(token(a));
        }
    });

    // The first matching option decides which keys survive the parse.
    it('separates the order of overlapping union options', () => {
        const token = (schema: unknown): string | null =>
            valibotFingerprinter.fingerprint(schema as never).token;
        const a = v.object({ a: v.string() });
        const b = v.object({ a: v.string(), b: v.string() });
        expect(token(v.union([a, b]))).not.toBeNull();
        expect(token(v.union([b, a]))).not.toBe(token(v.union([a, b])));
    });

    it('reads the actions of a nested pipe', () => {
        const token = (schema: unknown): string | null =>
            valibotFingerprinter.fingerprint(schema as never).token;
        const nested = v.pipe(
            v.pipe(v.string(), v.minLength(2)),
            v.maxLength(5),
        );
        expect(token(nested)).toBe(
            token(v.pipe(v.string(), v.minLength(2), v.maxLength(5))),
        );
        expect(token(nested)).not.toBe(
            token(v.pipe(v.string(), v.maxLength(5))),
        );
    });

    it('abstains (null) on an opaque check but fingerprints its base shape', () => {
        const base = valibotFingerprinter.fingerprint(v.string() as never);
        const checked = valibotFingerprinter.fingerprint(
            v.pipe(
                v.string(),
                v.check((x) => x.length > 0),
            ) as never,
        );
        expect(base.token).not.toBeNull();
        expect(checked.token).toBeNull();
    });
});
