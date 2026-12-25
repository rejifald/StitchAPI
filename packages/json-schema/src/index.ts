// @stitchapi/json-schema — adapt a runtime-discovered JSON Schema into a StitchSchema
// (a Standard Schema, https://standardschema.dev) that stitchapi accepts directly.
//
// The problem it solves: a validation schema is discovered at runtime — fetched, received, or
// registered by a tenant, whatever delivered it — and arrives as JSON Schema, unknown until it
// reaches you. You can't generate TypeScript types for a schema that doesn't exist when you write
// the code. So you don't type across that boundary; you validate at it.
//
// This package ships NO validation engine. You bring your own — a configured Ajv instance, or any
// compiled `check` — so the schema is validated with exactly the keywords, formats, `$ref`s and
// draft your app already uses everywhere else. A vanilla engine we instantiated ourselves would
// mis-handle a schema that relies on your custom keywords/formats, so we don't guess: you pass the
// engine. `JsonSchema.adapt(schema, engine)` wraps it into a StitchSchema whose `~standard.validate`
// reports structured issues (path + message) — the shape you hand back to whoever sent the data.
import type { StitchSchema } from 'stitchapi';

/** A JSON Schema document to validate against. */
export type JsonSchemaObject = Record<string, unknown>;

/** One failure from a validation engine, normalised to a JSON Pointer + a message. */
export interface JsonSchemaIssue {
    /** JSON Pointer to the offending value, e.g. `/limit`, or `` (empty) for the root. */
    readonly pointer: string;
    readonly message: string;
}

/**
 * A compiled JSON Schema check — the engine seam. Bring any engine that can answer "is this value
 * valid, and if not, which paths failed?"; the wrapping and issue-path mapping stay identical.
 */
export type JsonSchemaCheck = (value: unknown) => {
    readonly valid: boolean;
    readonly issues: readonly JsonSchemaIssue[];
};

/**
 * The slice of an Ajv instance we use. Declared structurally so this package imports nothing from
 * `ajv`: your configured instance satisfies it, and a `{ check }`-only consumer needs `ajv` neither
 * installed nor in their type graph. Member spellings mirror Ajv's own (`compile`, `errors`,
 * `instancePath`) so a real instance matches without translation.
 *
 * Only `compile` is required. The other three are Ajv's public registry; when all are present, the
 * adapter uses them to leave the registry as it found it.
 */
export interface AjvLike {
    compile(schema: JsonSchemaObject): AjvValidate;
    removeSchema?(schema: JsonSchemaObject): unknown;
    /** Schemas registered with `addSchema`, by key. */
    readonly schemas?: Record<string, unknown>;
    /** Every id a `$ref` can resolve to, including ids nested inside a schema. */
    readonly refs?: Record<string, unknown>;
}
interface AjvValidate {
    (value: unknown): boolean;
    errors?: readonly AjvError[] | null;
}
interface AjvError {
    readonly instancePath: string;
    readonly keyword: string;
    readonly message?: string;
    readonly params: Record<string, unknown>;
}

/**
 * The validation engine — required, because this package bundles none. Bring a configured Ajv
 * instance (we call `.compile()` on it, reusing its formats/keywords/`$ref`s/draft, and register
 * nothing in it), or a fully custom compiled `check` (a Workers-safe validator, a draft-2020-12 engine, a shared instance).
 */
export type JsonSchemaEngine =
    { readonly ajv: AjvLike } | { readonly check: JsonSchemaCheck };

/**
 * Adapt a JSON Schema into a {@link StitchSchema} — a Standard Schema (https://standardschema.dev)
 * a stitch's `input`/`output` accepts directly.
 *
 * ```ts
 * import Ajv from 'ajv';
 * import { validate } from 'stitchapi';
 * import { JsonSchema } from '@stitchapi/json-schema';
 *
 * // `regExp`: a linear-time engine for `pattern`; see "Schemas from outside your app" in the README.
 * const ajv = new Ajv({ code: { regExp } });           // plus your formats, keywords, $refs, draft
 * const schema = JsonSchema.adapt(discovered, { ajv });
 * const result = await validate(schema, payload);      // { ok: true, value } | { ok: false, issues }
 * if (!result.ok) repair(result.issues);               // [{ message: 'must be <= 50', path: ['limit'] }]
 * ```
 *
 * The output type is `T` (default `unknown`): a schema discovered at runtime carries no static
 * shape, so the honest result is `unknown` — validate it, don't pretend to type it. Pass `T`
 * explicitly only when you already know the shape at authoring time.
 *
 * The engine works on a copy, so the input never changes. The result's `value` is that copy, with
 * the defaults, removals and conversions the engine made. A `Date`, bytes or any other class
 * instance is passed through, not copied.
 *
 * With `{ ajv }`:
 * - The schema can `$ref` what you registered in the instance, but is not registered itself: its
 *   `$id`s stay free for the next schema. A schema you registered yourself stays registered.
 * - Adapting the same schema object again reuses the compiled validator.
 * - A schema with `$async: true` throws a `TypeError` here: its validator returns a promise, and
 *   this adapter reads the verdict synchronously.
 * - `pattern` runs on the instance's regular-expression engine. For schemas written outside your
 *   app, give Ajv a linear-time one through `code.regExp`; the README shows the settings.
 */
function adapt<T = unknown>(
    schema: JsonSchemaObject,
    engine: JsonSchemaEngine,
): StitchSchema<T, T> {
    const check =
        'check' in engine ? engine.check : ajvCheck(engine.ajv, schema);
    return {
        '~standard': {
            version: 1,
            vendor: 'stitchapi-json-schema',
            validate(input) {
                const value = copyData(input);
                const result = check(value);
                if (result.valid) return { value: value as T };
                return {
                    issues: result.issues.map((issue) => ({
                        message: issue.message,
                        path: pointerToPath(issue.pointer),
                    })),
                };
            },
        },
    };
}

/**
 * Operations on runtime-discovered JSON Schemas. `adapt` bridges a schema (+ your engine) into a
 * StitchSchema; the namespace leaves room for more verbs (`is`, `deref`) as they earn their place.
 */
export const JsonSchema = { adapt };

/**
 * Copy the plain objects and arrays in `value`; anything else (a primitive, a `Date`, bytes, a class
 * instance) is kept as it is. Always done: an engine does not show reliably whether it edits, since
 * a custom keyword can do so without declaring it. The queue (a `Map` visits what is added while it
 * is read) handles any depth and keeps shared and circular references as they were.
 */
function copyData(value: unknown): unknown {
    const copies = new Map<object, Record<string, unknown>>();
    const copyOf = (node: unknown): unknown => {
        if (!isPlain(node)) return node;
        let copy = copies.get(node);
        if (!copy) {
            copy = shallowCopy(node);
            copies.set(node, copy);
        }
        return copy;
    };
    const root = copyOf(value);
    for (const copy of copies.values())
        for (const key of Object.keys(copy)) copy[key] = copyOf(copy[key]);
    return root;
}

function shallowCopy(node: object): Record<string, unknown> {
    if (Array.isArray(node))
        return node.slice() as unknown as Record<string, unknown>;
    // Spread defines own keys, so a key named `__proto__` stays data.
    return Object.getPrototypeOf(node) === null
        ? { __proto__: null, ...node }
        : { ...node };
}

/** A plain object or array, from this realm or another; not an instance of a class. */
function isPlain(node: unknown): node is object {
    if (typeof node !== 'object' || node === null) return false;
    let proto = Object.getPrototypeOf(node) as object | null;
    if (Array.isArray(node) && proto)
        proto = Object.getPrototypeOf(proto) as object | null;
    return proto === null || Object.getPrototypeOf(proto) === null;
}

/** Decode a JSON Pointer (`/items/0/name`) into a Standard Schema path (`['items', 0, 'name']`). */
function pointerToPath(pointer: string): (string | number)[] {
    if (pointer === '' || pointer === '#') return [];
    return pointer
        .replace(/^#/, '')
        .split('/')
        .slice(1)
        .map((segment) => {
            const decoded = segment.replace(/~1/g, '/').replace(/~0/g, '~');
            return /^\d+$/.test(decoded) ? Number(decoded) : decoded;
        });
}

function ajvCheck(ajv: AjvLike, schema: JsonSchemaObject): JsonSchemaCheck {
    if (schema['$async']) {
        throw new TypeError(
            'JsonSchema.adapt: asynchronous schemas (`$async: true`) are not supported. Remove `$async`, or run the asynchronous checks separately.',
        );
    }
    const validate = compileUnregistered(ajv, schema);
    return (value) => {
        if (validate(value)) return { valid: true, issues: [] };
        const errors = validate.errors ?? [];
        return { valid: false, issues: errors.map(ajvError) };
    };
}

/** Validators this adapter compiled, per instance. Stands in for Ajv's cache entry, which we clear. */
const compiled = new WeakMap<AjvLike, WeakMap<JsonSchemaObject, AjvValidate>>();

/**
 * Compile `schema`, then put the instance's registry back as it was. Ajv registers a schema under
 * its `$id` and under each `$id` nested in it; restoring the registry keeps those ids free, so each
 * schema compiles on its own.
 */
function compileUnregistered(
    ajv: AjvLike,
    schema: JsonSchemaObject,
): AjvValidate {
    const { refs, schemas } = ajv;
    // `true` and `false` are JSON Schemas too, and have no id to register.
    if (!refs || !schemas || !ajv.removeSchema || typeof schema !== 'object')
        return ajv.compile(schema);

    const known = compiled.get(ajv)?.get(schema);
    if (known) return known;

    // Registered by the caller: theirs to keep, and Ajv already caches it.
    if ([schemas, refs].some((registry) => holds(registry, schema)))
        return ajv.compile(schema);

    const refsBefore = new Map(Object.entries(refs));
    const schemasBefore = new Map(Object.entries(schemas));
    // `removeSchema` drops Ajv's cache entry, but also whatever is registered under the same `$id`,
    // which may be the caller's. Restoring afterwards brings that back.
    const unregister = () => {
        ajv.removeSchema?.(schema);
        restore(refs, refsBefore);
        restore(schemas, schemasBefore);
    };

    let validate: AjvValidate;
    try {
        validate = ajv.compile(schema);
    } catch (error) {
        unregister();
        throw error;
    }
    // Nothing new in the registry: the caller compiled this schema before and Ajv served it from its
    // cache, or the instance registers nothing (`addUsedSchema: false`). Leave the cache alone.
    if (
        Object.entries(refs).every(
            ([key, entry]) => refsBefore.get(key) === entry,
        )
    )
        return validate;

    unregister();
    const perInstance = compiled.get(ajv) ?? new WeakMap();
    compiled.set(ajv, perInstance.set(schema, validate));
    return validate;
}

/** Whether an Ajv registry has an entry for this very schema object. */
function holds(
    registry: Record<string, unknown>,
    schema: JsonSchemaObject,
): boolean {
    return Object.values(registry).some(
        (entry) =>
            (entry as { schema?: unknown } | undefined)?.schema === schema,
    );
}

function restore(
    registry: Record<string, unknown>,
    before: ReadonlyMap<string, unknown>,
): void {
    for (const key of Object.keys(registry))
        if (!before.has(key)) Reflect.deleteProperty(registry, key);
    for (const [key, entry] of before) registry[key] = entry;
}

function ajvError(error: AjvError): JsonSchemaIssue {
    if (error.keyword === 'additionalProperties') {
        const extra = (error.params as { additionalProperty?: unknown })
            .additionalProperty;
        if (typeof extra === 'string') {
            return {
                pointer: error.instancePath,
                message: `must NOT have additional property '${extra}'`,
            };
        }
    }
    return { pointer: error.instancePath, message: error.message ?? 'invalid' };
}
