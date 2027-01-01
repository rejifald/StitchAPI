# @stitchapi/fingerprint-effect

[![npm](https://img.shields.io/npm/v/@stitchapi/fingerprint-effect?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/fingerprint-effect)

Stable [Standard Schema](https://standardschema.dev) fingerprint strategy for
**Effect Schema**, for StitchAPI's response-cache invalidation (ADR 0004).

It walks Effect's `.ast` into a canonical structural descriptor hashed into an
opaque, synchronous token. The token changes iff the schema's validation/shape
semantics change. It is an **allowlist**: it abstains (returns `token: null`) on
anything it can't soundly capture:

- any node with an `encoding` (a transformation or decoding default) or `checks` (an
  opaque filter).
- `Suspend` and `Declaration` nodes, and a node or key this version of the package
  doesn't know.
- a property named by a symbol.
- a wrapper made with another `onExcessProperty` than the default `'ignore'`. The AST
  doesn't show that option, so the strategy finds it out by validating one sample
  value. A union whose first member takes any value, such as
  `S.Union([S.Unknown, S.Struct({ … })])`, abstains for the same reason.

An abstain means **the response is not cached** by default: every call goes to
the server. To cache it anyway, set `cache.fingerprint` to a version string that
you bump when the schema changes, or to `{ fallback: 'revalidate' }`, which
re-validates each hit against the current schema. Either way, a cache hit does
not replay soft drift findings.

A raw Effect schema is **not** a Standard Schema, so pass the wrapper that
`Schema.toStandardSchemaV1(...)` produces (it carries both `~standard` and the
underlying `.ast`):

```ts
import { effectFingerprinter } from '@stitchapi/fingerprint-effect';
import * as S from 'effect/Schema';
import { fingerprinters } from 'stitchapi/fingerprint';

fingerprinters.register(effectFingerprinter);

const output = S.toStandardSchemaV1(S.Struct({ id: S.Number }));
```

`effect` is a **peer dependency**, version 4 (`^4.0.0`); Effect 3's AST is a different shape and is not read. Compliance is proven against
`conformance.fingerprint` from `stitchapi/testing`.

## Token stability

Tokens are cache keys, so a walker change that moves any token must bump this package's `fpN` tag. A golden test (`test/golden.spec.ts`) pins the tokens; see [CONTRACT P28](../../docs/CONTRACT.md#p28--a-fingerprint-tokens-tag-is-pinned-by-a-golden-test).

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
