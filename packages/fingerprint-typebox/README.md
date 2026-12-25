# @stitchapi/fingerprint-typebox

[![npm](https://img.shields.io/npm/v/@stitchapi/fingerprint-typebox?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/fingerprint-typebox)

> **Experimental.** `@stitchapi/fingerprint-typebox` ships in the 1.x line but may change shape or behaviour in a minor release, with each change and its migration listed in the changelog. [Stability](https://stitchapi.dev/docs/reference/stability) says what that means and how a surface graduates.

A [Standard Schema](https://standardschema.dev) fingerprint strategy for
**TypeBox**, for StitchAPI's response-cache invalidation (ADR 0004).

A TypeBox schema _is_ a JSON Schema object, so this strategy canonical-hashes it
(recursively sorted keys; the `required` set sorted), with the kind of each node,
into an opaque, synchronous token. The token changes iff the schema's
validation/shape semantics change. The order of union members is part of it, because
`Value.Clean` and `Value.Parse` use the first member that matches. It is an
**allowlist**: it abstains (returns `token: null`) on anything it can't soundly
capture:

- a `Type.Transform` codec, at any depth. It is invisible to `JSON.stringify`.
- opaque or user-registered kinds (`Function`, `Constructor`, `Unsafe`, a
  `TypeRegistry` kind, …).
- a `format`: the check is the function `FormatRegistry` holds under that name. Use
  `pattern` to keep the token.
- a `$ref` to a schema that isn't inside the one being read. `Type.Recursive` and
  `Type.Module` keep their token.
- a default or another option that isn't plain data, such as a `Date`.

An abstain means **the response is not cached** by default: every call goes to
the server. To cache it anyway, set `cache.fingerprint` to a version string that
you bump when the schema changes, or to `{ fallback: 'revalidate' }`, which
re-validates each hit against the current schema. Either way, a cache hit does
not replay soft drift findings.

> **Caveat:** TypeBox 0.34 schemas do not expose `~standard`, so the StitchAPI
> registry cannot dispatch a raw TypeBox schema to this strategy. Surface the
> schema as a Standard Schema with `~standard.vendor === 'typebox'` (a thin
> wrapper today, or a future TypeBox release) for dispatch to work. The token
> describes the schema, not the wrapper: give every schema the same `validate`. This
> package proves the fingerprint logic itself.

`@sinclair/typebox` is a **peer dependency**.

```ts
import { typeboxFingerprinter } from '@stitchapi/fingerprint-typebox';
import { fingerprinters } from 'stitchapi/fingerprint';

fingerprinters.register(typeboxFingerprinter);
```

Compliance is proven against `conformance.fingerprint` from `stitchapi/testing`.

## Token stability

Tokens are cache keys, so a walker change that moves any token must bump this package's `fpN` tag. A golden test (`test/golden.spec.ts`) pins the tokens; see [CONTRACT P28](../../docs/CONTRACT.md#p28--a-fingerprint-tokens-tag-is-pinned-by-a-golden-test).

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
