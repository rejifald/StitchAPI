import { createHash } from 'node:crypto';

/** Whether `bytes` have the digest: `sha256:<hex>`, or `blob:<hex>` for a git blob id. */
export function matchesDigest(bytes: Uint8Array, digest: string): boolean {
    const [kind, expected] = digest.split(':');
    const hash =
        kind === 'sha256'
            ? createHash('sha256')
            : createHash('sha1').update(`blob ${bytes.byteLength}\0`);
    return hash.update(bytes).digest('hex') === expected;
}
