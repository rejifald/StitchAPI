// The walker reads every key Zod puts on a def, and abstains on one it doesn't know,
// so a constraint a later Zod adds can never go unseen. An abstain turns caching off,
// so this file also pins that every schema below keeps its token.
import { zodFingerprinter } from '../src';

import { describe, expect, it } from 'vitest';
import * as m from 'zod/mini';
import { z } from 'zod/v3';
import * as z4 from 'zod/v4';

const token = (schema: unknown): string | null =>
    zodFingerprinter.fingerprint(schema as never).token;

interface Internals {
    def: Record<string, unknown>;
    traits: Set<string>;
}
const internals = (schema: unknown): Internals =>
    (schema as { _zod: Internals })._zod;
const defOf = (schema: unknown): Record<string, unknown> =>
    (schema as { _zod?: Internals })._zod?.def ??
    (schema as { _def: Record<string, unknown> })._def;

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
    it('gives every schema a stable token', () => {
        for (const [i, schema] of schemas.entries()) {
            expect(token(schema), `#${i}`).not.toBeNull();
            expect(token(schema), `#${i}`).toBe(token(schema));
        }
    });

    it('never ignores a def key it does not know', () => {
        for (const [i, schema] of schemas.entries()) {
            const before = token(schema);
            const def = defOf(schema);
            def['newConstraint'] = 1;
            const after = token(schema);
            delete def['newConstraint'];
            expect(after, `#${i}`).not.toBe(before);
        }
    });
});

describe('Zod 4 constructors', () => {
    it('gives Zod Mini the token of the same classic schema', () => {
        const mini = m.object({ a: m.optional(m.string()), b: m.int() });
        const classic = z4.object({ a: z4.string().optional(), b: z4.int() });
        expect(token(mini)).not.toBeNull();
        expect(token(mini)).toBe(token(classic));
    });

    it('abstains on a constructor or a subclass Zod does not ship', () => {
        const Even = z4.core.$constructor(
            'Even',
            (inst: z4.ZodNumber, def: z4.core.$ZodNumberDef) => {
                z4.ZodNumber.init(inst, def);
            },
        );
        expect(
            token(new Even({ type: 'number', checks: [] } as never)),
        ).toBeNull();

        const variant = z4.string().optional();
        internals(variant).traits.add('$ZodStrictOptional');
        expect(token(variant)).toBeNull();

        class Sub extends z4.ZodString {}
        expect(token(new Sub({ type: 'string' } as never))).toBeNull();
    });

    it('abstains on a check it does not know', () => {
        const check = new z4.core.$ZodCheck({ check: 'even' });
        check._zod.check = () => undefined;
        expect(token(z4.number().check(check as never))).toBeNull();
    });
});
