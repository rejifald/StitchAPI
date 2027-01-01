# @stitchapi/fingerprint-arktype

[![npm](https://img.shields.io/npm/v/@stitchapi/fingerprint-arktype?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/fingerprint-arktype)

Stable [Standard Schema](https://standardschema.dev) fingerprint strategy for
**ArkType**, for StitchAPI's response-cache invalidation (ADR 0004).

It reads ArkType's canonical `t.json` representation, with every alias a cyclic type
names, and hashes a canonicalised form into an opaque, synchronous token. The token changes iff the schema's
validation/shape semantics change. It is an **allowlist**: it abstains (returns
`token: null`) on anything it can't soundly capture:

- morphs (`.pipe`), narrows (`.narrow`) and class instances, which ArkType emits as
  opaque `$ark…` references.
- a default made by a function, and a default inside a tuple. A property default that
  is a plain value is part of the token.
- an `onFail` handler, and an alias it can't resolve to one type.

An abstain means **the response is not cached** by default: every call goes to
the server. To cache it anyway, set `cache.fingerprint` to a version string that
you bump when the schema changes, or to `{ fallback: 'revalidate' }`, which
re-validates each hit against the current schema. Either way, a cache hit does
not replay soft drift findings.

`arktype` is a **peer dependency**.

```ts
import { arktypeFingerprinter } from '@stitchapi/fingerprint-arktype';
import { fingerprinters } from 'stitchapi/fingerprint';

fingerprinters.register(arktypeFingerprinter);
```

Compliance is proven against `conformance.fingerprint` from `stitchapi/testing`.

## Token stability

Tokens are cache keys, so a walker change that moves any token must bump this package's `fpN` tag. A golden test (`test/golden.spec.ts`) pins the tokens; see [CONTRACT P28](../../docs/CONTRACT.md#p28--a-fingerprint-tokens-tag-is-pinned-by-a-golden-test).

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
