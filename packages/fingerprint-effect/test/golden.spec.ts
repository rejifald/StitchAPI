// Golden tokens for the Effect Schema fingerprint strategy (StitchAPI ADR 0004, CONTRACT P28).
//
// Tokens are cache keys. This file pins the exact token each representative schema
// hashes to today, so a walker change that moves ANY token fails here until the
// `efp1` tag in `src/index.ts` is bumped AND `golden.json` is regenerated
// (`UPDATE_GOLDEN=1 pnpm --filter @stitchapi/fingerprint-effect test`). The tag is
// hashed into every token, so the pin covers the tag as well as the walker.
import { effectFingerprinter } from '../src';

import * as S from 'effect/Schema';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const goldenPath = fileURLToPath(new URL('./golden.json', import.meta.url));

const std = (build: () => unknown) => () =>
    S.toStandardSchemaV1(build() as never);

const schemas: Record<string, () => unknown> = {
    string: std(() => S.String),
    number: std(() => S.Number),
    'refined-abstains': std(() => S.String.check(S.isMinLength(2))),
    'literal-a': std(() => S.Literal('a')),
    'literal-b': std(() => S.Literal('b')),
    user: std(() => S.Struct({ id: S.Number, name: S.String })),
    'user-name-optional': std(() =>
        S.Struct({ id: S.Number, name: S.optional(S.String) }),
    ),
    union: std(() => S.Union([S.String, S.Number])),
};

const token = (label: string): string | null =>
    effectFingerprinter.fingerprint(schemas[label]!() as never).token;

// Pairs that MUST keep separate tokens: a walker "fix" that merges them is a
// soundness regression (stale cache served for a changed schema).
const distinct: [string, string][] = [
    ['literal-a', 'literal-b'],
    ['user', 'user-name-optional'],
    ['string', 'number'],
];

describe('Effect Schema golden tokens', () => {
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
