// Golden tokens for the TypeBox fingerprint strategy (StitchAPI ADR 0004, CONTRACT P28).
//
// Tokens are cache keys. This file pins the exact token each representative schema
// hashes to today, so a walker change that moves ANY token fails here until the
// `tbfp1` tag in `src/index.ts` is bumped AND `golden.json` is regenerated
// (`UPDATE_GOLDEN=1 pnpm --filter @stitchapi/fingerprint-typebox test`). The tag is
// hashed into every token, so the pin covers the tag as well as the walker.
import { typeboxFingerprinter } from '../src';

import { Type } from '@sinclair/typebox';
import type { TSchema } from '@sinclair/typebox';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const goldenPath = fileURLToPath(new URL('./golden.json', import.meta.url));

function std<T extends TSchema>(tb: T): T {
    return Object.assign(tb, {
        '~standard': {
            version: 1,
            vendor: 'typebox',
            validate: (value: unknown) => ({ value }),
        },
    });
}

const schemas: Record<string, () => unknown> = {
    string: () => std(Type.String()),
    number: () => std(Type.Number()),
    'string-min2': () => std(Type.String({ minLength: 2 })),
    'string-min3': () => std(Type.String({ minLength: 3 })),
    user: () => std(Type.Object({ id: Type.Number(), name: Type.String() })),
    'user-name-optional': () =>
        std(
            Type.Object({
                id: Type.Number(),
                name: Type.Optional(Type.String()),
            }),
        ),
    union: () => std(Type.Union([Type.String(), Type.Number()])),
    array: () => std(Type.Array(Type.String())),
};

const token = (label: string): string | null =>
    typeboxFingerprinter.fingerprint(schemas[label]!() as never).token;

// Pairs that MUST keep separate tokens: a walker "fix" that merges them is a
// soundness regression (stale cache served for a changed schema).
const distinct: [string, string][] = [
    ['string-min2', 'string-min3'],
    ['user', 'user-name-optional'],
    ['string', 'number'],
];

describe('TypeBox golden tokens', () => {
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
