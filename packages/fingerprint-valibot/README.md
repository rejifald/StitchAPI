# @stitchapi/fingerprint-valibot

[![npm](https://img.shields.io/npm/v/@stitchapi/fingerprint-valibot?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/fingerprint-valibot)

Stable [Standard Schema](https://standardschema.dev) fingerprint strategy for
**Valibot**, for StitchAPI's response-cache invalidation (ADR 0004).

It walks Valibot's plain-object representation — `.type`, `.entries`, and the
`.pipe` action chain — into a canonical structural descriptor hashed into an
opaque, synchronous token. The token changes iff the schema's validation/shape
semantics change. It is an **allowlist**: it abstains (returns `token: null`) on
anything it can't soundly capture:

- transformations, `check`, `custom` and `raw_*` actions, and a requirement that is a
  function.
- a default made by a function. A default that is plain data is part of the token.
- `v.fallback`, `v.fallbackAsync` and `v.cache`.
- a schema type, a schema key or an action this version of the package doesn't know.

An abstain means **the response is not cached** by default: every call goes to
the server. To cache it anyway, set `cache.fingerprint` to a version string that
you bump when the schema changes, or to `{ fallback: 'revalidate' }`, which
re-validates each hit against the current schema. Either way, a cache hit does
not replay soft drift findings.

`valibot` is a **peer dependency**.

```ts
import { valibotFingerprinter } from '@stitchapi/fingerprint-valibot';
import { fingerprinters } from 'stitchapi/fingerprint';

fingerprinters.register(valibotFingerprinter);
```

Compliance is proven against `conformance.fingerprint` from `stitchapi/testing`.

## Token stability

Tokens are cache keys, so a walker change that moves any token must bump this package's `fpN` tag. A golden test (`test/golden.spec.ts`) pins the tokens; see [CONTRACT P28](../../docs/CONTRACT.md#p28--a-fingerprint-tokens-tag-is-pinned-by-a-golden-test).

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
