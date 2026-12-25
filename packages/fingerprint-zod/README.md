# @stitchapi/fingerprint-zod

[![npm](https://img.shields.io/npm/v/@stitchapi/fingerprint-zod?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/fingerprint-zod)

Stable [Standard Schema](https://standardschema.dev) fingerprint strategy for
**Zod**, for StitchAPI's response-cache invalidation (ADR 0004).

It walks Zod's internal representation — `_def`/`typeName` on Zod 3, `_zod.def`/
`type` on Zod 4 — into a canonical structural descriptor hashed into an opaque,
synchronous token. The token changes iff the schema's validation/shape semantics
change. It is an **allowlist**: it abstains (returns `token: null`) on anything
it can't soundly capture:

- `.refine`, `.transform`, `.catch`, a custom check or a custom string format: their
  logic is a function.
- `.default`: Zod 4 doesn't show whether the value is fixed or made by a function.
- a schema type, a definition key or a check this version of the package doesn't
  know, and a subclass of a Zod class.

Zod 3 and Zod 4 read some schemas that look the same differently, so a schema gets
another token when you move it between the two.

An abstain means **the response is not cached** by default: every call goes to
the server. To cache it anyway, set `cache.fingerprint` to a version string that
you bump when the schema changes, or to `{ fallback: 'revalidate' }`, which
re-validates each hit against the current schema. Either way, a cache hit does
not replay soft drift findings.

`zod` is a **peer dependency**.

```ts
import { zodFingerprinter } from '@stitchapi/fingerprint-zod';
import { fingerprinters } from 'stitchapi/fingerprint';

fingerprinters.register(zodFingerprinter);
```

Compliance is proven against `conformance.fingerprint` from `stitchapi/testing`.

## Token stability

Tokens are cache keys, so a walker change that moves any token must bump this package's `fpN` tag. A golden test (`test/golden.spec.ts`) pins the tokens; see [CONTRACT P28](../../docs/CONTRACT.md#p28--a-fingerprint-tokens-tag-is-pinned-by-a-golden-test).

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
