// Golden tokens for the Zod fingerprint strategy (StitchAPI ADR 0004, CONTRACT P28).
//
// Tokens are cache keys. This file pins the exact token each representative schema
// hashes to today, so a walker change that moves ANY token fails here until the
// `zfp2` tag in `src/index.ts` is bumped AND `golden.json` is regenerated
// (`UPDATE_GOLDEN=1 pnpm --filter @stitchapi/fingerprint-zod test`). The tag is
// hashed into every token, so the pin covers the tag as well as the walker.
import { zodFingerprinter } from '../src';

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z as z3 } from 'zod/v3';
import * as z from 'zod/v4';

const goldenPath = fileURLToPath(new URL('./golden.json', import.meta.url));

const schemas: Record<string, () => unknown> = {
    string: () => z.string(),
    number: () => z.number(),
    'string-min2': () => z.string().min(2),
    'string-min3': () => z.string().min(3),
    user: () => z.object({ id: z.number(), name: z.string() }),
    'user-name-optional': () =>
        z.object({ id: z.number(), name: z.string().optional() }),
    union: () => z.union([z.string(), z.number()]),
    tuple: () => z.tuple([z.string(), z.number()]),
    enum: () => z.enum(['a', 'b']),
    array: () => z.array(z.string()),
    date: () => z.date(),
    'date-coerce': () => z.coerce.date(),
    int: () => z.int(),
    int32: () => z.int32(),
    bigint: () => z.bigint(),
    int64: () => z.int64(),
    'v3-array-min1': () => z3.array(z3.string()).min(1),
    'v3-array-min5': () => z3.array(z3.string()).min(5),
    'refined-abstains': () => z.object({ a: z.number() }).refine(() => true),
};

const token = (label: string): string | null =>
    zodFingerprinter.fingerprint(schemas[label]!() as never).token;

// Pairs that MUST keep separate tokens: a walker "fix" that merges them is a
// soundness regression (stale cache served for a changed schema).
const distinct: [string, string][] = [
    ['string-min2', 'string-min3'],
    ['user', 'user-name-optional'],
    ['string', 'number'],
    ['date', 'date-coerce'],
    ['number', 'int'],
    ['int', 'int32'],
    ['bigint', 'int64'],
    ['v3-array-min1', 'v3-array-min5'],
];

describe('Zod golden tokens', () => {
    const actual = Object.fromEntries(
        Object.keys(schemas).map((label) => [label, token(label)]),
    );

    if (process.env['UPDATE_GOLDEN']) {
        writeFileSync(goldenPath, JSON.stringify(actual, null, 4) + '\n');
    }
    const golden = JSON.parse(readFileSync(goldenPath, 'utf8')) as Record<
        string,
        string | null
    >;

    it('every token matches golden.json (bump the tag + regenerate on change)', () => {
        expect(actual).toEqual(golden);
    });

    it.each(distinct)('%s and %s stay distinct', (a, b) => {
        expect(token(a)).not.toBeNull();
        expect(token(a)).not.toBe(token(b));
    });
});
