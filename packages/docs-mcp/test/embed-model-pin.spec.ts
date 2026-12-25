// The bundled index and the query embedder must use one model at one commit.
import { EMBED_DTYPE, EMBED_MODEL, EMBED_REVISION } from '../src/config';

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const indexConfig = readFileSync(
    new URL('../../../apps/docs/lib/search-index/config.ts', import.meta.url),
    'utf8',
);

it.each([
    ['EMBED_MODEL', EMBED_MODEL],
    ['EMBED_REVISION', EMBED_REVISION],
    ['EMBED_DTYPE', EMBED_DTYPE],
])('%s equals the one the docs index is built with', (name, value) => {
    expect(indexConfig).toContain(`export const ${name} = '${value}'`);
});
