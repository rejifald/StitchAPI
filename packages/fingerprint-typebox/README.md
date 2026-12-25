# @stitchapi/fingerprint-typebox

[![npm](https://img.shields.io/npm/v/@stitchapi/fingerprint-typebox?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/fingerprint-typebox)

> **Experimental.** `@stitchapi/fingerprint-typebox` ships in the 1.x line but may change shape or behaviour in a minor release, with each change and its migration listed in the changelog. [Stability](https://stitchapi.dev/docs/reference/stability) says what that means and how a surface graduates.

A [Standard Schema](https://standardschema.dev) fingerprint strategy for
**TypeBox**, for StitchAPI's response-cache invalidation (ADR 0004).

A TypeBox schema _is_ a JSON Schema object, so this strategy canonical-hashes it
(recursively sorted keys; the `required` set sorted) into an opaque, synchronous
token. The token changes iff the schema's validation/shape semantics change. It is
an **allowlist**: it abstains (returns `token: null`) on anything it can't
soundly capture — a `Type.Transform`
codec (detected via its symbol, recursively, since it is invisible to
`JSON.stringify`) and opaque or user-registered kinds (`Function`/`Constructor`/`Unsafe`/a
`TypeRegistry` kind/…).

An abstain means **the response is not cached** by default: every call goes to
the server. To cache it anyway, set `cache.fingerprint` to a version string that
you bump when the schema changes, or to `{ fallback: 'revalidate' }`, which
re-validates each hit against the current schema. Either way, a cache hit does
not replay soft drift findings.

> **Caveat:** TypeBox 0.34 schemas do not expose `~standard`, so the StitchAPI
> registry cannot dispatch a raw TypeBox schema to this strategy. Surface the
> schema as a Standard Schema with `~standard.vendor === 'typebox'` (a thin
> wrapper today, or a future TypeBox release) for dispatch to work. This package
> proves the fingerprint logic itself.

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
