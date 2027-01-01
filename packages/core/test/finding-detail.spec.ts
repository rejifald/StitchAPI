// What the `detail` of a hard drift finding says (`invalid_type: expected string, received null`):
// the rule, the type it expected and the type that arrived, for each way a validator reports an issue.
// It never holds a value, a key's name, the validator's text or an `expected` that is not a type.
import { type SchemaLike, drift, stitch } from '../src';

import { describe, expect, test } from 'vitest';
import { z as zod3 } from 'zod/v3';
import { z as zod4 } from 'zod/v4';

// Every value that must not show starts with this.
const MARK = 'zq7';

/** `path|detail` of each finding of one call that answers with `body`. */
async function details(output: SchemaLike, body: unknown): Promise<string[]> {
    const { findings } = await stitch({
        url: 'https://api.test/order',
        trace: false,
        adapter: () => Promise.resolve({ status: 200, headers: {}, body }),
        output: drift(output),
    }).inspect();
    return findings.map((f) => `${f.path}|${String(f.detail)}`);
}

/** A Standard Schema that rejects everything with `issue`. */
const rejecting = (issue: Record<string, unknown>): SchemaLike => ({
    '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => ({ issues: [{ message: `${MARK} text`, ...issue }] }),
    },
});

describe.each([
    ['Zod 3', zod3.object({ id: zod3.number(), name: zod3.string() })],
    ['Zod 4', zod4.object({ id: zod4.number(), name: zod4.string() })],
])('%s', (_, schema) => {
    test.each([
        ['retyped', { id: '7', name: 'a' }, 'id', 'number', 'string'],
        ['null', { id: null, name: 'a' }, 'id', 'number', 'null'],
        ['removed', { id: 7 }, 'name', 'string', 'undefined'],
        ['an array', { id: 7, name: ['a'] }, 'name', 'string', 'array'],
        ['an object', { id: 7, name: {} }, 'name', 'string', 'object'],
    ])('%s', async (_what, body, path, expected, received) => {
        expect(await details(schema, body)).toEqual([
            `${path}|invalid_type: expected ${expected}, received ${received}`,
        ]);
    });

    test('the whole body', async () => {
        expect(await details(schema, null)).toEqual([
            '|invalid_type: expected object, received null',
        ]);
    });
});

describe('other validators', () => {
    test.each([
        // Valibot: `type` is the name of the check, a path is a list of `{ key }`.
        [
            { type: 'string', expected: 'string', path: [{ key: 'id' }] },
            'string: expected string, received null',
        ],
        [
            { type: 'nullable', expected: '(string | number)' },
            'nullable: expected string | number, received object',
        ],
        // ArkType: `expected` is a phrase.
        [
            { code: 'domain', expected: 'a string', path: ['id'] },
            'domain: expected string, received null',
        ],
        [
            { code: 'proto', expected: 'an array' },
            'proto: expected array, received object',
        ],
        [
            { code: 'union', expected: 'a number or null' },
            'union: expected number | null, received object',
        ],
        [
            { code: 'type', expected: 'string | integer', path: ['id'] },
            'type: expected string | integer, received null',
        ],
        [
            { code: 'invalid_format', format: 'email', path: ['name'] },
            'invalid_format: expected email, received string',
        ],
        [{ code: 'custom', path: ['id'] }, 'custom: received null'],
        [
            { expected: 'string', path: ['id'] },
            'expected string, received null',
        ],
        [{ path: ['id'] }, 'received null'],
        [{}, 'received object'],
    ])('%j → %s', async (issue, detail) => {
        const [found] = await details(rejecting(issue), {
            id: null,
            name: 'a',
        });
        expect(found?.split('|').slice(1).join('|')).toBe(detail);
    });

    test('a path of an `Array` subclass keeps its elements', async () => {
        // Its `map` builds the copy with the subclass's own constructor.
        class Path extends Array<PropertyKey> {
            static override get [Symbol.species]() {
                return class extends Array<PropertyKey> {
                    constructor() {
                        super(1);
                    }
                } as unknown as ArrayConstructor;
            }
        }
        expect(
            await details(rejecting({ code: 'domain', path: new Path() }), 1),
        ).toEqual(['|domain: received number']);
    });

    test('a hand-written validator', async () => {
        const output = {
            validate: () =>
                Promise.resolve({
                    ok: false as const,
                    issues: [{ path: ['id'], message: `${MARK} text` }],
                }),
        };
        expect(await details(output, { id: [1] })).toEqual([
            'id|received array',
        ]);
    });
});

describe('what a detail never holds', () => {
    const value = `${MARK}-value`;

    test.each([
        ['a literal', { code: 'invalid_literal', expected: value }],
        ['a quoted literal', { type: 'picklist', expected: `"${value}"` }],
        [
            'a literal in a union',
            { type: 'union', expected: `string | ${value}` },
        ],
        ['a list', { code: 'enum', expected: ['string', value] }],
        ['a phrase', { code: 'predicate', expected: `a string like ${value}` }],
        ['an object', { code: 'custom', expected: { value } }],
        [
            'an object with no text',
            { code: 'custom', expected: Object.create(null) as unknown },
        ],
        ['a format', { code: 'invalid_format', format: value }],
        ['a sentence as the code', { code: `got ${value}` }],
        ['the received the issue claims', { code: 'custom', received: value }],
        ['the message', { code: 'custom', message: `got ${value}` }],
    ])('%s', async (_, issue) => {
        const [found] = await details(rejecting({ ...issue, path: ['id'] }), {
            id: value,
        });
        expect(found).toMatch(/^id\|(\w+: )?received string$/);
    });

    test('the name of a key', async () => {
        const strict = zod4.strictObject({ id: zod4.string() });
        expect(await details(strict, { id: 'a', [value]: value })).toEqual([
            '|unrecognized_keys: received object',
        ]);
    });

    test('a rule that a validator wrote itself', async () => {
        const output = {
            validate: () =>
                Promise.resolve({
                    ok: false as const,
                    issues: [
                        `got ${value}`,
                        `${value} here: expected ${value}`,
                        `custom: expected ${value}`,
                        `custom: expected string, received ${value}`,
                    ].map((rule) => ({ path: ['id'], message: '', rule })),
                }),
        };
        expect(await details(output, { id: value })).toEqual([
            'id|received string',
            'id|received string',
            'id|custom: received string',
            'id|custom: received string',
        ]);
    });
});
