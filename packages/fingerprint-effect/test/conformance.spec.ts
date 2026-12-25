// Conformance proof for the Effect Schema fingerprint strategy.
//
// A raw Effect schema is not a Standard Schema, so every fixture wraps its schema
// with `S.toStandardSchemaV1(...)` — that object carries `~standard.vendor ===
// 'effect'` (which the kit enforces) and keeps the `.ast` the strategy reads.
import { effectFingerprinter } from '../src';

import * as Effect from 'effect/Effect';
import * as S from 'effect/Schema';
import * as SchemaTransformation from 'effect/SchemaTransformation';
import { conformance } from 'stitchapi/testing';
import type { FingerprintFixtures } from 'stitchapi/testing';
import { describe, expect, it } from 'vitest';

// Helper: wrap a raw Effect schema as the Standard Schema users actually pass.
const std = (build: () => unknown) => () =>
    S.toStandardSchemaV1(build() as never);

const fixtures: FingerprintFixtures = {
    stable: [
        {
            label: 'user',
            schema: std(() => S.Struct({ id: S.Number, name: S.String })),
        },
        { label: 'string', schema: std(() => S.String) },
        { label: 'union', schema: std(() => S.Union([S.String, S.Number])) },
    ],
    equivalent: [
        {
            // Permuted key order must hash equal — the walker sorts object keys.
            label: 'key-order',
            a: std(() => S.Struct({ id: S.Number, name: S.String })),
            b: std(() => S.Struct({ name: S.String, id: S.Number })),
        },
    ],
    distinct: [
        { label: 'string', schema: std(() => S.String) },
        { label: 'number', schema: std(() => S.Number) },
        { label: 'boolean', schema: std(() => S.Boolean) },
        { label: 'obj-id', schema: std(() => S.Struct({ id: S.Number })) },
        {
            label: 'obj-id-name', // field added
            schema: std(() => S.Struct({ id: S.Number, name: S.String })),
        },
        {
            label: 'obj-id-string', // field type changed
            schema: std(() => S.Struct({ id: S.String })),
        },
        {
            label: 'obj-id-optional', // optional vs required
            schema: std(() => S.Struct({ id: S.optional(S.Number) })),
        },
        {
            label: 'obj-id-nullable', // nullable
            schema: std(() => S.Struct({ id: S.NullOr(S.Number) })),
        },
        { label: 'union-sn', schema: std(() => S.Union([S.String, S.Number])) },
        { label: 'literal-x', schema: std(() => S.Literal('x')) }, // literal value
        { label: 'literal-y', schema: std(() => S.Literal('y')) },
        { label: 'array-string', schema: std(() => S.Array(S.String)) },
        { label: 'array-number', schema: std(() => S.Array(S.Number)) },
        { label: 'tuple-sn', schema: std(() => S.Tuple([S.String, S.Number])) },
        { label: 'enum-ab', schema: std(() => S.Enum({ A: 'a', B: 'b' })) }, // enum variants
        {
            label: 'enum-abc',
            schema: std(() => S.Enum({ A: 'a', B: 'b', C: 'c' })),
        },
        {
            label: 'record-sn', // a Record must not collide with a struct
            schema: std(() => S.Record(S.String, S.Number)),
        },
        { label: 'empty-struct', schema: std(() => S.Struct({})) },
        // Keyword AST tags the original battery omitted — each exercises a
        // distinct case and must hash to a unique value.
        { label: 'bigint', schema: std(() => S.BigInt) },
        { label: 'symbol', schema: std(() => S.Symbol) },
        { label: 'undefined', schema: std(() => S.Undefined) },
        { label: 'void', schema: std(() => S.Void) },
        { label: 'unknown', schema: std(() => S.Unknown) },
        { label: 'any', schema: std(() => S.Any) },
        { label: 'object', schema: std(() => S.ObjectKeyword) },
        { label: 'never', schema: std(() => S.Never) },
    ],
    abstain: [
        {
            label: 'transform',
            schema: std(() =>
                S.String.pipe(
                    S.decodeTo(
                        S.Number,
                        SchemaTransformation.transform({
                            decode: (s: string) => s.length,
                            encode: (n: number) => String(n),
                        }),
                    ),
                ),
            ),
        },
        {
            // An opaque predicate (isMinLength) → a check on the node → abstain.
            label: 'refinement',
            schema: std(() => S.String.check(S.isMinLength(2))),
        },
        {
            label: 'suspend',
            schema: std(() => S.suspend(() => S.String)),
        },
        {
            // An applied decoding default puts an encoding on the field → abstain.
            label: 'default',
            schema: std(() =>
                S.Struct({
                    a: S.String.pipe(
                        S.optional,
                        S.withDecodingDefault(Effect.succeed('x')),
                    ),
                }),
            ),
        },
    ],
};

describe('@stitchapi/fingerprint-effect', () => {
    it('passes the fingerprint conformance contract', () => {
        const report = conformance.fingerprint(effectFingerprinter, fixtures);
        expect(report.violations).toEqual([]);
        expect(report.ok).toBe(true);
        expect(() => {
            conformance.assert(report);
        }).not.toThrow();
    });

    it('declares the effect vendor and a supported range', () => {
        expect(effectFingerprinter.vendor).toBe('effect');
        expect(effectFingerprinter.range).toBe('^4.0.0');
    });

    // The first matching member decides which keys survive the decode.
    it('separates the order of overlapping union members', () => {
        const token = (schema: unknown): string | null =>
            effectFingerprinter.fingerprint(std(() => schema)()).token;
        const a = S.Struct({ a: S.String });
        const b = S.Struct({ a: S.String, b: S.String });
        expect(token(S.Union([a, b]))).not.toBeNull();
        expect(token(S.Union([b, a]))).not.toBe(token(S.Union([a, b])));
    });

    it('abstains (null) on an opaque refinement but fingerprints its base type', () => {
        const base = effectFingerprinter.fingerprint(
            S.toStandardSchemaV1(S.String) as never,
        );
        const refined = effectFingerprinter.fingerprint(
            S.toStandardSchemaV1(S.String.check(S.isMinLength(2))) as never,
        );
        expect(base.token).not.toBeNull();
        expect(refined.token).toBeNull();
    });
});
