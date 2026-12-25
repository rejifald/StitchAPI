import { type AjvLike, JsonSchema, type JsonSchemaCheck } from '../src/index';

import Ajv from 'ajv';
import { compile, validate } from 'stitchapi';

// A JSON Schema you obtained at runtime — the shape a discovery hands you.
const toolSchema = {
    type: 'object',
    properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
    },
    required: ['query'],
    additionalProperties: false,
};

// The engine is supplied by the caller — this stands in for your app's configured Ajv.
const ajv = new Ajv({ allErrors: true, strict: false });

describe('JsonSchema.adapt (caller-supplied Ajv instance)', () => {
    it('passes valid args through unchanged', async () => {
        const validator = JsonSchema.adapt(toolSchema, { ajv });
        const result = await validator['~standard'].validate({
            query: 'shoes',
            limit: 5,
        });
        expect(result).toEqual({ value: { query: 'shoes', limit: 5 } });
    });

    it('maps a type mismatch to an issue with a path', async () => {
        const validator = JsonSchema.adapt(toolSchema, { ajv });
        const result = await validator['~standard'].validate({ query: 42 });
        expect(result.issues).toBeDefined();
        if (result.issues) {
            expect(result.issues).toContainEqual(
                expect.objectContaining({ path: ['query'] }),
            );
        }
    });

    it('reports a missing required argument', async () => {
        const validator = JsonSchema.adapt(toolSchema, { ajv });
        const result = await validator['~standard'].validate({ limit: 3 });
        expect(result.issues).toBeDefined();
    });

    it('rejects arguments the schema did not declare', async () => {
        const validator = JsonSchema.adapt(toolSchema, { ajv });
        const result = await validator['~standard'].validate({
            query: 'x',
            rogue: true,
        });
        expect(result.issues).toBeDefined();
    });

    it('flags a nested array index in the path', async () => {
        const listSchema = {
            type: 'object',
            properties: { tags: { type: 'array', items: { type: 'string' } } },
        };
        const validator = JsonSchema.adapt(listSchema, { ajv });
        const result = await validator['~standard'].validate({
            tags: ['ok', 7],
        });
        expect(result.issues).toBeDefined();
        if (result.issues) {
            expect(result.issues).toContainEqual(
                expect.objectContaining({ path: ['tags', 1] }),
            );
        }
    });
});

describe('JsonSchema.adapt (bring-your-own check)', () => {
    it('wraps any engine that yields a JSON Pointer + message', async () => {
        const check: JsonSchemaCheck = () => ({
            valid: false,
            issues: [{ pointer: '/limit', message: 'must be <= 50' }],
        });
        const validator = JsonSchema.adapt(toolSchema, { check });
        const result = await validator['~standard'].validate({
            query: 'x',
            limit: 99,
        });
        expect(result).toEqual({
            issues: [{ message: 'must be <= 50', path: ['limit'] }],
        });
    });

    it('passes when the injected check reports valid', async () => {
        const check: JsonSchemaCheck = () => ({ valid: true, issues: [] });
        const validator = JsonSchema.adapt<{ query: string }>(toolSchema, {
            check,
        });
        const result = await validator['~standard'].validate({ query: 'x' });
        expect(result).toEqual({ value: { query: 'x' } });
    });
});

// P23 — one schema intake: the adapted schema enters core through the same `SchemaLike`
// intake as any Standard Schema and yields core's `ValidationResult` shape
// (`{ ok: true, value } | { ok: false, issues }`), with issues nominally matching core's
// `Issue` (`{ message, path }`). Verified through the workspace dev-dependency; this
// package's runtime still depends on nothing from core.
describe('JsonSchema.adapt feeds core validate/compile (P23)', () => {
    it('validate() returns { ok: true, value } for a conforming payload', async () => {
        const schema = JsonSchema.adapt(toolSchema, { ajv });
        const result = await validate(schema, { query: 'shoes', limit: 5 });
        expect(result).toEqual({
            ok: true,
            value: { query: 'shoes', limit: 5 },
        });
    });

    it('compile() returns { ok: false, issues } with { message, path } per failure', async () => {
        const check = compile(JsonSchema.adapt(toolSchema, { ajv }));
        const result = await check({ query: 42 });
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.issues).toContainEqual({
                message: expect.any(String),
                path: ['query'],
            });
        }
    });
});

const order = (type: string) => ({
    $id: 'https://schemas.example/order',
    type: 'object',
    properties: { id: { type } },
});

async function accepts(
    schema: ReturnType<typeof JsonSchema.adapt>,
    value: unknown,
): Promise<boolean> {
    return (await validate(schema, value)).ok;
}

describe('JsonSchema.adapt leaves the Ajv instance as it found it', () => {
    it('adapts two schemas that share an $id, each with its own rules', async () => {
        const shared = new Ajv();
        const text = JsonSchema.adapt(order('string'), { ajv: shared });
        const count = JsonSchema.adapt(order('number'), { ajv: shared });
        expect(await accepts(text, { id: 'a' })).toBe(true);
        expect(await accepts(text, { id: 1 })).toBe(false);
        expect(await accepts(count, { id: 1 })).toBe(true);
        expect(await accepts(count, { id: 'a' })).toBe(false);
    });

    it('does not resolve a $ref to a schema adapted earlier', () => {
        const shared = new Ajv();
        JsonSchema.adapt(order('string'), { ajv: shared });
        expect(() =>
            JsonSchema.adapt(
                { $ref: 'https://schemas.example/order' },
                { ajv: shared },
            ),
        ).toThrow(/can't resolve reference/);
    });

    it('frees an $id nested inside the schema', () => {
        const shared = new Ajv();
        JsonSchema.adapt(
            { definitions: { o: order('string') } },
            { ajv: shared },
        );
        expect(() =>
            JsonSchema.adapt(order('number'), { ajv: shared }),
        ).not.toThrow();
    });

    it('restores the registry after a compile, whether it succeeds or throws', () => {
        const shared = new Ajv();
        shared.addSchema({
            $id: 'https://schemas.example/app',
            definitions: { o: order('string') },
        });
        const refs = { ...shared.refs };
        const schemas = { ...shared.schemas };

        JsonSchema.adapt({ type: 'string' }, { ajv: shared });
        JsonSchema.adapt(
            {
                $id: 'https://schemas.example/other',
                definitions: { o: order('number') },
            },
            { ajv: shared },
        );
        expect(() =>
            JsonSchema.adapt(
                { $id: 'https://schemas.example/broken', $ref: 'missing' },
                { ajv: shared },
            ),
        ).toThrow(/can't resolve reference/);

        expect(shared.refs).toEqual(refs);
        expect(shared.schemas).toEqual(schemas);
    });

    it('keeps a schema the caller registered, and lets others $ref it', async () => {
        const shared = new Ajv();
        const own = order('string');
        shared.addSchema(own);

        const direct = JsonSchema.adapt(own, { ajv: shared });
        const viaRef = JsonSchema.adapt({ $ref: own.$id }, { ajv: shared });
        expect(() =>
            JsonSchema.adapt(order('number'), { ajv: shared }),
        ).toThrow(/already exists/);

        expect(await accepts(direct, { id: 1 })).toBe(false);
        expect(await accepts(viaRef, { id: 1 })).toBe(false);
        expect(shared.getSchema(own.$id)?.({ id: 'a' })).toBe(true);
    });

    it("keeps a schema the caller compiled in Ajv's cache", () => {
        const shared = new Ajv();
        const own = { type: 'string' };
        const validateOwn = shared.compile(own);
        shared.compile({ type: 'number' });

        JsonSchema.adapt(own, { ajv: shared });
        expect(shared.compile(own)).toBe(validateOwn);
    });

    it('refuses an $id the caller registered, on every attempt', () => {
        const shared = new Ajv();
        shared.addSchema(order('string'));
        const duplicate = order('number');
        for (let attempt = 0; attempt < 2; attempt++)
            expect(() => JsonSchema.adapt(duplicate, { ajv: shared })).toThrow(
                /already exists/,
            );
    });

    it('frees nested ids when the instance has `addUsedSchema: false`', async () => {
        const shared = new Ajv({ addUsedSchema: false });
        for (const type of ['string', 'number'])
            JsonSchema.adapt(
                { definitions: { o: order(type) } },
                { ajv: shared },
            );
        const text = JsonSchema.adapt(order('string'), { ajv: shared });
        expect(await accepts(text, { id: 1 })).toBe(false);
        expect(shared.refs['https://schemas.example/order']).toBeUndefined();
    });

    it('compiles a schema object once per instance', () => {
        const shared = new Ajv();
        const compileSpy = vi.spyOn(shared, 'compile');
        const schema = order('string');
        JsonSchema.adapt(schema, { ajv: shared });
        JsonSchema.adapt(schema, { ajv: shared });
        expect(compileSpy).toHaveBeenCalledTimes(1);

        const other = new Ajv({ allErrors: true });
        const otherSpy = vi.spyOn(other, 'compile');
        JsonSchema.adapt(schema, { ajv: other });
        expect(otherSpy).toHaveBeenCalledTimes(1);
    });

    it('still validates a schema that refers to itself', async () => {
        const tree = JsonSchema.adapt(
            {
                $id: 'https://schemas.example/tree',
                type: 'object',
                properties: {
                    children: { type: 'array', items: { $ref: '#' } },
                },
            },
            { ajv: new Ajv() },
        );
        expect(await accepts(tree, { children: [{ children: [] }] })).toBe(
            true,
        );
        expect(await accepts(tree, { children: [{ children: [1] }] })).toBe(
            false,
        );
    });

    it('accepts a boolean schema', async () => {
        const never = JsonSchema.adapt(
            false as unknown as Record<string, unknown>,
            { ajv: new Ajv() },
        );
        expect(await accepts(never, 1)).toBe(false);
    });

    it('works with an engine that has only compile()', async () => {
        const inner = new Ajv();
        const minimal: AjvLike = { compile: (schema) => inner.compile(schema) };
        const schema = JsonSchema.adapt({ type: 'string' }, { ajv: minimal });
        expect(await accepts(schema, 'a')).toBe(true);
        expect(await accepts(schema, 1)).toBe(false);
    });
});

describe('JsonSchema.adapt and asynchronous schemas', () => {
    it('refuses `$async: true` when the schema is adapted', () => {
        expect(() =>
            JsonSchema.adapt(
                { $async: true, type: 'string' },
                { ajv: new Ajv() },
            ),
        ).toThrow(/asynchronous schemas/);
    });

    it('refuses an asynchronous schema nested in, or referenced by, a synchronous one', () => {
        const shared = new Ajv();
        shared.addSchema({ $id: 'async', $async: true, type: 'string' });
        for (const schema of [
            { $ref: 'async' },
            { properties: { a: { $async: true, type: 'string' } } },
        ])
            expect(() => JsonSchema.adapt(schema, { ajv: shared })).toThrow(
                /async schema/,
            );
    });

    it('accepts `$async: false`', async () => {
        const schema = JsonSchema.adapt(
            { $async: false, type: 'string' },
            { ajv: new Ajv() },
        );
        expect(await accepts(schema, 'a')).toBe(true);
        expect(await accepts(schema, 1)).toBe(false);
    });
});

describe('JsonSchema.adapt and `pattern`', () => {
    it('runs patterns on the engine set in `code.regExp`', async () => {
        const seen: string[] = [];
        const regExp = Object.assign(
            (pattern: string, flags: string) => {
                seen.push(pattern);
                return new RegExp(pattern, flags);
            },
            { code: 'new RegExp' },
        );
        const schema = JsonSchema.adapt(
            {
                type: 'object',
                properties: { sku: { type: 'string', pattern: '^[A-Z]+$' } },
                patternProperties: { '^x-': { type: 'string' } },
            },
            { ajv: new Ajv({ code: { regExp } }) },
        );
        expect(seen).toEqual(expect.arrayContaining(['^[A-Z]+$', '^x-']));
        expect(await accepts(schema, { sku: 'AB' })).toBe(true);
        expect(await accepts(schema, { sku: 'ab' })).toBe(false);
    });
});

function deepFreeze<V>(value: V): V {
    if (typeof value === 'object' && value !== null) {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }
    return value;
}

describe('JsonSchema.adapt never changes its input', () => {
    const line = {
        type: 'object',
        properties: {
            sku: { type: 'string' },
            count: { type: 'integer', default: 1 },
        },
        additionalProperties: false,
    };
    const lines = {
        type: 'object',
        properties: { lines: { type: 'array', items: line } },
    };

    it.each([
        [
            'useDefaults',
            { useDefaults: true },
            { sku: 'a' },
            { sku: 'a', count: 1 },
        ],
        [
            'removeAdditional',
            { removeAdditional: true },
            { sku: 'a', count: 2, extra: true },
            { sku: 'a', count: 2 },
        ],
        [
            'coerceTypes',
            { coerceTypes: true },
            { sku: 7, count: '2' },
            { sku: '7', count: 2 },
        ],
    ])(
        '%s edits the result, at any depth, and not the input',
        async (_option, options, before, after) => {
            const schema = JsonSchema.adapt(lines, { ajv: new Ajv(options) });
            const input = deepFreeze({ lines: [before] });
            const snapshot = JSON.stringify(input);
            expect(await validate(schema, input)).toEqual({
                ok: true,
                value: { lines: [after] },
            });
            expect(JSON.stringify(input)).toBe(snapshot);
        },
    );

    it('leaves the input as it was when validation fails', async () => {
        const schema = JsonSchema.adapt(
            { ...lines, required: ['id'] },
            { ajv: new Ajv({ useDefaults: true, allErrors: true }) },
        );
        const input = { lines: [{ sku: 'a' }] };
        expect((await validate(schema, input)).ok).toBe(false);
        expect(input).toEqual({ lines: [{ sku: 'a' }] });
    });

    it('holds for a custom keyword and for a custom check', async () => {
        const stamp = (data: unknown): boolean => {
            (data as Record<string, unknown>)['stamped'] = true;
            return true;
        };
        const custom = new Ajv();
        custom.addKeyword({
            keyword: 'stamp',
            validate: (_: unknown, data: unknown) => stamp(data),
        });
        const input = deepFreeze({ id: 1 });
        for (const schema of [
            JsonSchema.adapt({ stamp: true }, { ajv: custom }),
            JsonSchema.adapt(
                {},
                { check: (value) => ({ valid: stamp(value), issues: [] }) },
            ),
        ])
            expect(await validate(schema, input)).toEqual({
                ok: true,
                value: { id: 1, stamped: true },
            });
    });

    it('keeps values that are not plain data', async () => {
        class Money {
            constructor(readonly amount: number) {}
        }
        class Tags extends Array<string> {}
        const input = {
            at: new Date(0),
            bytes: new Uint8Array([1, 2]),
            price: new Money(5),
            tags: Tags.from(['a']),
            missing: undefined,
            bare: Object.assign(Object.create(null) as object, { a: 1 }),
        };
        const result = await validate(
            JsonSchema.adapt({}, { ajv: new Ajv() }),
            input,
        );
        const value = (result as unknown as { value: typeof input }).value;
        expect(value).not.toBe(input);
        expect(value).toStrictEqual(input);
        for (const key of ['at', 'bytes', 'price', 'tags'] as const)
            expect(value[key]).toBe(input[key]);
        expect(Object.getPrototypeOf(value.bare)).toBeNull();
    });

    it('keeps a `__proto__` key, shared and circular references, and deep nesting', async () => {
        const schema = JsonSchema.adapt({}, { ajv: new Ajv() });
        const run = async (input: unknown): Promise<unknown> =>
            ((await validate(schema, input)) as { value?: unknown }).value;

        const text = '{"__proto__":{"a":{"b":1}}}';
        const parsed = await run(JSON.parse(text));
        expect(JSON.stringify(parsed)).toBe(text);
        expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);

        const node: Record<string, unknown> = {};
        node['self'] = node;
        const loop = (await run({ a: node, b: node })) as Record<
            string,
            Record<string, unknown>
        >;
        expect(loop['a']).not.toBe(node);
        expect(loop['a']).toBe(loop['b']);
        expect(loop['a']?.['self']).toBe(loop['a']);

        let deep: unknown = 1;
        for (let depth = 0; depth < 100_000; depth++) deep = [deep];
        expect(Array.isArray(await run(deep))).toBe(true);
    });
});
