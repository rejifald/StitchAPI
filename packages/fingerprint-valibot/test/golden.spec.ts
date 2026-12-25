// Golden tokens for the Valibot fingerprint strategy (StitchAPI ADR 0004, CONTRACT P28).
//
// Tokens are cache keys. This file pins the exact token each representative schema
// hashes to today, so a walker change that moves ANY token fails here until the
// `vfp2` tag in `src/index.ts` is bumped AND `golden.json` is regenerated
// (`UPDATE_GOLDEN=1 pnpm --filter @stitchapi/fingerprint-valibot test`). The tag is
// hashed into every token, so the pin covers the tag as well as the walker.
import { valibotFingerprinter } from '../src';

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

const goldenPath = fileURLToPath(new URL('./golden.json', import.meta.url));

const schemas: Record<string, () => unknown> = {
    string: () => v.string(),
    number: () => v.number(),
    'string-min2': () => v.pipe(v.string(), v.minLength(2)),
    'string-min3': () => v.pipe(v.string(), v.minLength(3)),
    user: () => v.object({ id: v.number(), name: v.string() }),
    'user-name-optional': () =>
        v.object({ id: v.number(), name: v.optional(v.string()) }),
    picklist: () => v.picklist(['a', 'b']),
    array: () => v.array(v.string()),
    'string-max5': () => v.pipe(v.string(), v.maxLength(5)),
    'string-nested-min2-max5': () =>
        v.pipe(v.pipe(v.string(), v.minLength(2)), v.maxLength(5)),
};

const token = (label: string): string | null =>
    valibotFingerprinter.fingerprint(schemas[label]!() as never).token;

// Pairs that MUST keep separate tokens: a walker "fix" that merges them is a
// soundness regression (stale cache served for a changed schema).
const distinct: [string, string][] = [
    ['string-min2', 'string-min3'],
    ['user', 'user-name-optional'],
    ['string', 'number'],
    ['string-max5', 'string-nested-min2-max5'],
];

describe('Valibot golden tokens', () => {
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
