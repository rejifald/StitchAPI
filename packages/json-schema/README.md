# @stitchapi/json-schema

[![npm](https://img.shields.io/npm/v/@stitchapi/json-schema?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/json-schema)

Adapt a **runtime-discovered JSON Schema** — one you fetch, receive, or have registered by a
tenant, whatever delivered it — into a [Standard Schema](https://standardschema.dev) validator
that [StitchAPI](https://stitchapi.dev) (or any Standard-Schema consumer) accepts directly.

You can't generate TypeScript types for a schema that doesn't exist until runtime. You don't
type across that boundary — you validate at it.

## Install

```sh
pnpm add @stitchapi/json-schema@rc stitchapi@rc ajv re2
```

This package ships **no validation engine** — you bring your own. `ajv` is an optional peer (needed
only for the `{ ajv }` engine); `stitchapi` is a peer. The adapter emits a plain Standard Schema,
usable anywhere a Standard Schema is — not only with StitchAPI. `re2` is the regular-expression engine
the example gives Ajv; [Schemas from outside your app](#schemas-from-outside-your-app) says why.

## Use

```ts
import { JsonSchema } from '@stitchapi/json-schema';
import Ajv from 'ajv';
import RE2 from 're2';
import { validate } from 'stitchapi';

// Run `pattern` on RE2, which takes linear time whatever the expression.
const regExp = Object.assign(
    (pattern: string, flags: string) => new RE2(pattern, flags),
    { code: 'new RE2' }, // read by Ajv's standalone code generator
);
const ajv = new Ajv({ code: { regExp } }); // plus your formats, keywords, $refs, draft

// `discovered` is a JSON Schema you obtained at runtime.
const schema = JsonSchema.adapt(discovered, { ajv });

const result = await validate(schema, payload);
if (!result.ok) {
    // Structured, per-path — hand it back to the sender to correct.
    // [{ message: 'must be <= 50', path: ['limit'] }]
    return respondWithErrors(result.issues);
}
handle(result.value); // `unknown` — a runtime schema carries no static shape
```

The adapted schema is a plain Standard Schema: pass it to a stitch's `input`/`output`, to
`validate`/`compile`, or to any other Standard-Schema consumer — they all treat it identically.

`adapt` never changes its input: your engine works on a copy, and `result.value` is that copy with any
defaults, removals and conversions in it. A `Date`, bytes or any other class instance is passed through, not copied.

`JsonSchema.adapt<T>()` takes an optional type argument. Leave it `unknown` for a
runtime-obtained schema; pass `T` only when you already know the shape at authoring time.

## Schemas from outside your app

A schema that a tenant registers or a service sends decides what your process runs. Set up the
engine for that:

- **Give `pattern` a linear-time engine.** Ajv runs `pattern` and `patternProperties` on the native
  `RegExp` unless you set `code.regExp`, and a native expression can backtrack for a very long time
  on a short string. The [example](#use) passes [`re2`](https://www.npmjs.com/package/re2) instead. RE2 has
  no lookaheads or backreferences, so `adapt` throws on a schema that uses them. `re2` is a native
  Node addon; on another runtime, pass a linear-time engine that runs there. The setting does not
  reach a `format` you register, which runs its own expression.
- **Leave `allErrors` off.** Ajv then stops at the first failure, so `maxLength` or `maxItems` can
  end the check before the costlier keywords run.
- **Limit the size** of the schema before you adapt it, and of the payload before you validate it.
- **Use a separate Ajv instance** from the one that holds your own schemas. A schema can `$ref`
  anything registered in the instance that compiles it.
- **Keep the adapted schema, and drop the instance with it.** Ajv holds the code it compiled for as
  long as the instance lives. Adapting the same schema object again reuses that code; a freshly
  parsed copy compiles again. One instance per tenant, replaced when the tenant's schemas change,
  keeps memory bounded.

`adapt` registers nothing in the instance: a schema's `$id` stays free for the next one, and no
later schema can `$ref` it. To make a schema available to `$ref`, call `ajv.addSchema` yourself.

`adapt` throws when the schema does not compile, so catch it where the schema arrives. It also
throws a `TypeError` for a schema with `$async: true`: that validator returns a promise, and the
adapter reads the verdict synchronously.

## Why you pass the engine

Ajv configuration is stateful and app-specific — custom keywords, formats, `$ref` resolvers, the
draft you target. A vanilla engine this package instantiated itself would **throw or silently
mis-validate** a schema that relies on your setup: "works everywhere except through the adapter."
So the engine isn't optional and isn't hidden — you pass the instance you already use, and the
schema is checked with exactly those semantics. It also keeps `ajv` out of this package's bundle
and off your dependency tree unless you actually use it.

## Bring your own engine

Not on Ajv? Pass a compiled `check` instead — a Workers-safe validator, a draft-2020-12 engine, a
shared instance. Return `valid` plus a JSON Pointer + message per failure; the issue-path mapping
stays identical.

```ts
JsonSchema.adapt(discovered, {
    check: (value) => {
        const { valid, errors } = myEngine.validate(value);
        return {
            valid,
            issues: errors.map((e) => ({
                pointer: e.instanceLocation, // JSON Pointer, e.g. '/limit'
                message: e.message,
            })),
        };
    },
});
```

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md)
for local setup, the verify gate, and how to open a PR against `main`.
