// Conformance proof for the Zod fingerprint strategy, run against BOTH Zod
// majors: `zod/v3` (v3 `_def`) and `zod/v4` (v4 `_zod.def`). Both subpaths are
// pinned explicitly rather than reading v3 off the bare `zod` specifier — that
// one tracks whichever major is installed (v3 on zod 3.25, v4 on zod 4), which
// would quietly collapse both halves of this suite onto the same major.
import { zodFingerprinter } from '../src';

import { conformance } from 'stitchapi/testing';
import type { FingerprintFixtures } from 'stitchapi/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v3';
import * as z4 from 'zod/v4';

const fixtures: FingerprintFixtures = {
    stable: [
        {
            label: 'v3-user',
            schema: () => z.object({ id: z.number(), name: z.string() }),
        },
        { label: 'v3-string-min2', schema: () => z.string().min(2) },
        {
            label: 'v4-user',
            schema: () => z4.object({ id: z4.number(), name: z4.string() }),
        },
    ],
    equivalent: [
        {
            label: 'v3-key-order',
            a: () => z.object({ id: z.number(), name: z.string() }),
            b: () => z.object({ name: z.string(), id: z.number() }),
        },
        {
            label: 'v4-key-order',
            a: () => z4.object({ id: z4.number(), name: z4.string() }),
            b: () => z4.object({ name: z4.string(), id: z4.number() }),
        },
    ],
    distinct: [
        { label: 'v3-string', schema: () => z.string() },
        { label: 'v3-string-min2', schema: () => z.string().min(2) },
        { label: 'v3-string-min3', schema: () => z.string().min(3) },
        { label: 'v3-number', schema: () => z.number() },
        { label: 'v3-number-int', schema: () => z.number().int() },
        { label: 'v3-boolean', schema: () => z.boolean() },
        { label: 'v3-obj-id', schema: () => z.object({ id: z.number() }) },
        {
            label: 'v3-obj-id-name',
            schema: () => z.object({ id: z.number(), name: z.string() }),
        },
        {
            label: 'v3-obj-id-string',
            schema: () => z.object({ id: z.string() }),
        },
        {
            label: 'v3-obj-id-optional',
            schema: () => z.object({ id: z.number().optional() }),
        },
        {
            label: 'v3-obj-id-nullable',
            schema: () => z.object({ id: z.number().nullable() }),
        },
        { label: 'v3-enum-ab', schema: () => z.enum(['a', 'b']) },
        { label: 'v3-enum-abc', schema: () => z.enum(['a', 'b', 'c']) },
        { label: 'v3-literal-x', schema: () => z.literal('x') },
        { label: 'v3-array-string', schema: () => z.array(z.string()) },
        {
            label: 'v3-union-sn',
            schema: () => z.union([z.string(), z.number()]),
        },
        { label: 'v4-obj-id', schema: () => z4.object({ id: z4.number() }) },
        {
            label: 'v4-obj-id-name',
            schema: () => z4.object({ id: z4.number(), name: z4.string() }),
        },
        { label: 'v4-string-min2', schema: () => z4.string().min(2) },
        { label: 'v4-enum-xy', schema: () => z4.enum(['x', 'y']) },
        // Less-common Zod types the original battery omitted — each exercises a
        // distinct type-dispatch branch and must fingerprint to a unique value.
        { label: 'v3-bigint', schema: () => z.bigint() },
        { label: 'v3-date', schema: () => z.date() },
        { label: 'v3-tuple', schema: () => z.tuple([z.string(), z.number()]) },
        { label: 'v3-record', schema: () => z.record(z.number()) },
        { label: 'v3-map', schema: () => z.map(z.string(), z.number()) },
        { label: 'v3-set', schema: () => z.set(z.number()) },
        {
            label: 'v3-intersection',
            schema: () =>
                z.intersection(
                    z.object({ a: z.number() }),
                    z.object({ b: z.string() }),
                ),
        },
        {
            label: 'v3-readonly',
            schema: () => z.object({ a: z.number() }).readonly(),
        },
        { label: 'v3-branded', schema: () => z.string().brand('UserId') },
        { label: 'v3-null', schema: () => z.null() },
        { label: 'v3-undefined', schema: () => z.undefined() },
        { label: 'v3-any', schema: () => z.any() },
        { label: 'v3-unknown', schema: () => z.unknown() },
        { label: 'v3-never', schema: () => z.never() },
        { label: 'v3-void', schema: () => z.void() },
        { label: 'v3-nan', schema: () => z.nan() },
    ],
    abstain: [
        {
            label: 'v3-refine',
            schema: () => z.string().refine((x) => x.length > 0),
        },
        {
            label: 'v3-transform',
            schema: () => z.string().transform((x) => x.length),
        },
        { label: 'v3-default', schema: () => z.string().default('x') },
        {
            label: 'v4-refine',
            schema: () => z4.string().refine((x) => x.length > 0),
        },
        {
            label: 'v4-transform',
            schema: () => z4.string().transform((x) => x.length),
        },
        { label: 'v4-default', schema: () => z4.string().default('x') },
        // A custom format is a predicate under a name.
        {
            label: 'v4-string-format',
            schema: () => z4.stringFormat('id', () => true),
        },
    ],
};

const token = (schema: unknown): string | null =>
    zodFingerprinter.fingerprint(schema as never).token;

describe('@stitchapi/fingerprint-zod', () => {
    it('abstains on a check that holds a nested schema', () => {
        for (const min of [1, 9]) {
            const schema = z4
                .object({ a: z4.string() })
                .check(z4.property('a', z4.string().min(min)));
            expect(
                zodFingerprinter.fingerprint(schema as never).token,
            ).toBeNull();
        }
    });

    it('passes the fingerprint conformance contract (Zod v3 + v4)', () => {
        const report = conformance.fingerprint(zodFingerprinter, fixtures);
        expect(report.violations).toEqual([]);
        expect(report.ok).toBe(true);
        expect(() => {
            conformance.assert(report);
        }).not.toThrow();
    });

    it('declares the zod vendor and a supported range', () => {
        expect(zodFingerprinter.vendor).toBe('zod');
        expect(zodFingerprinter.range).toContain('3.24');
    });

    it('separates a coercing date or bigint from a strict one', () => {
        for (const [strict, coercing] of [
            [z.date(), z.coerce.date()],
            [z.bigint(), z.coerce.bigint()],
            [z4.date(), z4.coerce.date()],
            [z4.bigint(), z4.coerce.bigint()],
        ]) {
            expect(token(coercing)).not.toBe(token(strict));
        }
    });

    // Constraints Zod keeps on the def itself, outside `checks`. Each pair accepts
    // or produces different values, so it must never share a token (an abstain,
    // `null`, is as good as a different token).
    it.each<[string, unknown, unknown]>([
        [
            'v3 array min',
            z.array(z.string()).min(1),
            z.array(z.string()).min(5),
        ],
        [
            'v3 array max',
            z.array(z.string()).max(1),
            z.array(z.string()).max(5),
        ],
        [
            'v3 array length',
            z.array(z.string()).length(1),
            z.array(z.string()).length(5),
        ],
        ['v3 set min', z.set(z.string()).min(1), z.set(z.string()).min(5)],
        ['v3 set max', z.set(z.string()).max(1), z.set(z.string()).max(5)],
        ['v3 set size', z.set(z.string()).size(1), z.set(z.string()).size(5)],
        ['int', z4.number(), z4.int()],
        ['int32', z4.int(), z4.int32()],
        ['uint32', z4.int32(), z4.uint32()],
        ['float32', z4.number(), z4.float32()],
        ['float64', z4.float32(), z4.float64()],
        ['int64', z4.bigint(), z4.int64()],
        ['uint64', z4.int64(), z4.uint64()],
        ['url hostname', z4.url(), z4.url({ hostname: /a/ })],
        ['url protocol', z4.url(), z4.url({ protocol: /^https$/ })],
        ['url normalize', z4.url(), z4.url({ normalize: true })],
        ['jwt alg', z4.jwt(), z4.jwt({ alg: 'HS256' })],
        [
            'partialRecord',
            z4.record(z4.enum(['a']), z4.string()),
            z4.partialRecord(z4.enum(['a']), z4.string()),
        ],
        [
            'looseRecord',
            z4.record(z4.string(), z4.string()),
            z4.looseRecord(z4.string(), z4.string()),
        ],
        [
            'xor',
            z4.union([z4.string(), z4.string()]),
            z4.xor([z4.string(), z4.string()]),
        ],
        [
            'exactOptional',
            z4.string().optional(),
            z4.exactOptional(z4.string()),
        ],
        [
            'v4 infinite bound',
            z4.number().max(Infinity),
            z4.number().max(-Infinity),
        ],
        [
            'v3 infinite bound',
            z.number().max(Infinity),
            z.number().max(-Infinity),
        ],
        ['v3 infinite literal', z.literal(Infinity), z.literal(-Infinity)],
        ['v4 infinite literal', z4.literal(Infinity), z4.literal(-Infinity)],
        ['v3 trim order', z.string().trim().min(3), z.string().min(3).trim()],
        // The first matching option decides which keys survive the parse.
        [
            'v3 union order',
            z.union([
                z.object({ a: z.string() }),
                z.object({ a: z.string(), b: z.string() }),
            ]),
            z.union([
                z.object({ a: z.string(), b: z.string() }),
                z.object({ a: z.string() }),
            ]),
        ],
        [
            'v4 union order',
            z4.union([
                z4.object({ a: z4.string() }),
                z4.object({ a: z4.string(), b: z4.string() }),
            ]),
            z4.union([
                z4.object({ a: z4.string(), b: z4.string() }),
                z4.object({ a: z4.string() }),
            ]),
        ],
        ...(
            [
                ['enum', z4.enum(['a'])],
                ['null', z4.null()],
                ['undefined', z4.undefined()],
                ['any', z4.any()],
                ['unknown', z4.unknown()],
                ['never', z4.never()],
                ['void', z4.void()],
                ['nan', z4.nan()],
            ] as const
        ).map(([name, schema]): [string, unknown, unknown] => [
            `refined ${name}`,
            schema,
            (schema as z4.ZodType).refine(() => false),
        ]),
    ])('separates %s', (_name, a, b) => {
        expect(token(a)).not.toBeNull();
        expect(token(b)).not.toBe(token(a));
    });

    // The majors validate some equal-looking schemas differently: `z.record` over an
    // enum needs every key on Zod 4 only, `z.number()` takes `Infinity` on Zod 3
    // only, and a tuple's optional tail may be absent on Zod 4 only.
    it.each<[string, unknown, unknown]>([
        ['enum', z.enum(['a', 'b']), z4.enum(['a', 'b'])],
        ['null', z.null(), z4.null()],
        ['undefined', z.undefined(), z4.undefined()],
        ['any', z.any(), z4.any()],
        ['unknown', z.unknown(), z4.unknown()],
        ['never', z.never(), z4.never()],
        ['void', z.void(), z4.void()],
        ['number', z.number(), z4.number()],
        ['bigint', z.bigint(), z4.bigint()],
        ['date', z.date(), z4.date()],
        ['set', z.set(z.string()), z4.set(z4.string())],
        [
            'tuple',
            z.tuple([z.string().optional()]),
            z4.tuple([z4.string().optional()]),
        ],
        [
            'record',
            z.record(z.enum(['a']), z.string()),
            z4.record(z4.enum(['a']), z4.string()),
        ],
    ])('gives Zod 3 and Zod 4 their own token for %s', (_name, a, b) => {
        expect(token(a)).not.toBeNull();
        expect(token(b)).not.toBeNull();
        expect(token(b)).not.toBe(token(a));
    });

    // Zod drops an entry whose key is one of the numeric values.
    it('reads the accepted values of an enum, not its entries', () => {
        enum Color {
            Red,
            Green,
        }
        expect(token(z4.enum(Color))).toBe(token(z4.enum({ a: 0, b: 1 })));
        const reverse = z4.enum({ 1: 'x', A: 1 });
        expect(reverse.safeParse('x').success).toBe(false);
        expect(token(reverse)).not.toBe(token(z4.enum({ B: 'x', A: 1 })));
        expect(token(reverse)).toBe(token(z4.enum({ A: 1 })));
    });

    it('reads a partial record that only its key schema marks', () => {
        const keys = z4.enum(['a']);
        const partial = z4.record(keys.clone(), z4.string());
        const { keyType } = partial._zod.def;
        Object.assign(keyType._zod, { values: undefined });
        expect(token(partial)).not.toBeNull();
        expect(token(partial)).toBe(token(z4.partialRecord(keys, z4.string())));
        expect(token(partial)).not.toBe(token(z4.record(keys, z4.string())));
    });

    it('gives `nonempty` and `min(1)` one token on a Zod 3 array', () => {
        expect(token(z.array(z.string()).nonempty())).toBe(
            token(z.array(z.string()).min(1)),
        );
    });

    it('abstains (null) on an opaque refine but fingerprints its base shape', () => {
        const base = zodFingerprinter.fingerprint(z.string() as never);
        const refined = zodFingerprinter.fingerprint(
            z.string().refine((x) => x.length > 0) as never,
        );
        expect(base.token).not.toBeNull();
        expect(refined.token).toBeNull();
    });
});
