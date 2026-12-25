import { EMBED_FILES } from '../lib/search-index/config';
import { matchesDigest } from '../lib/search-index/file-digest';

import { describe, expect, it } from 'vitest';

const hello = Buffer.from('hello\n');

describe('embedding model digests', () => {
    it('reads a git blob id and a sha256', () => {
        expect(
            matchesDigest(
                hello,
                'blob:ce013625030ba8dba906f756967f9e9ca394464a',
            ),
        ).toBe(true);
        expect(
            matchesDigest(
                hello,
                'sha256:5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03',
            ),
        ).toBe(true);
    });

    it('refuses other bytes and an unknown digest', () => {
        for (const digest of Object.values(EMBED_FILES))
            expect(matchesDigest(hello, digest)).toBe(false);
        expect(matchesDigest(hello, '')).toBe(false);
    });
});
