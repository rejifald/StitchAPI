// Every key Zod puts on a def is either read by the walker or listed here as
// irrelevant to what validates. A constraint kept outside `checks` and never read
// gives two different schemas one token, so a new key must fail this test.
import { zodFingerprinter } from '../src';

import { describe, expect, it } from 'vitest';
import { z } from 'zod/v3';
import * as z4 from 'zod/v4';

const IGNORED = new Set([
    // Error messages and descriptions.
    'errorMap',
    'description',
    // A discriminated union accepts what the plain union of its options does:
    // every option requires its own discriminator value.
    'discriminator',
    'optionsMap',
]);

// Fingerprint the schema through a def that records each key the walker touches.
function unread(schema: unknown): string[] {
    const s = schema as {
        _zod?: { def: object; traits: Set<string> };
        _def?: object;
    };
    const def = s._zod?.def ?? s._def!;
    const read = new Set<PropertyKey>();
    const spy = new Proxy(def, {
        get: (target, key): unknown => {
            read.add(key);
            return Reflect.get(target, key);
        },
    });
    const { token } = zodFingerprinter.fingerprint(
        (s._zod ? { _zod: { ...s._zod, def: spy } } : { _def: spy }) as never,
    );
    // An abstain makes no claim about the schema.
    if (token === null) return [];
    return Object.keys(def).filter((k) => !read.has(k) && !IGNORED.has(k));
}

const str = z.string();
const v3: unknown[] = [
    str,
    z.number(),
    z.bigint(),
    z.boolean(),
    z.date(),
    z.object({ a: str }),
    str.optional(),
    str.nullable(),
    z.array(str).min(1),
    z.tuple([str]).rest(str),
    z.record(str),
    z.map(str, str),
    z.set(str, { description: 'd' }),
    z.enum(['a']),
    z.literal('a'),
    z.union([str, z.number()]),
    z.discriminatedUnion('k', [z.object({ k: z.literal('a') })]),
    z.intersection(str, str),
    str.readonly(),
    str.brand(),
    z.null(),
    z.undefined(),
    z.any(),
    z.unknown(),
    z.never(),
    z.void(),
    z.nan(),
];

const s4 = z4.string();
const v4: unknown[] = [
    s4,
    z4.email(),
    z4.url({ hostname: /a/, protocol: /b/, normalize: true }),
    z4.jwt({ alg: 'HS256' }),
    z4.iso.datetime({ offset: true, precision: 3 }),
    z4.uuidv7(),
    z4.number(),
    z4.int32(),
    z4.bigint(),
    z4.int64(),
    z4.boolean(),
    z4.date(),
    z4.object({ a: s4 }),
    z4.looseObject({ a: s4 }),
    s4.optional(),
    s4.nullable(),
    s4.optional().nonoptional(),
    z4.array(s4).min(1),
    z4.tuple([s4], s4),
    z4.partialRecord(z4.enum(['a']), s4),
    z4.looseRecord(s4, s4),
    z4.map(s4, s4),
    z4.set(s4).min(1),
    z4.enum(['a']),
    z4.literal('a'),
    z4.xor([s4, z4.number()]),
    z4.discriminatedUnion('k', [z4.object({ k: z4.literal('a') })]),
    z4.intersection(s4, s4),
    s4.readonly(),
    z4.null(),
    z4.undefined(),
    z4.any(),
    z4.unknown(),
    z4.never(),
    z4.void(),
    z4.nan(),
];

describe.each([
    ['Zod 3', v3],
    ['Zod 4', v4],
])('%s def keys', (_major, schemas) => {
    it('reads or ignores every key of every def it accepts', () => {
        expect(
            schemas.flatMap((schema, i) =>
                unread(schema).map((key) => `#${i}: ${key}`),
            ),
        ).toEqual([]);
    });
});
