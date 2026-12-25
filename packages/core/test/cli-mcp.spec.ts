// `stitch mcp --max-result` through `main()`: a limit that cannot be read must stop the command,
// never start a server with no limit (#990).
import { main } from '../src/cli';

async function mcp(
    ...flags: string[]
): Promise<{ code: number; stderr: string }> {
    let stderr = '';
    const code = await main(['mcp', '--module', 'x', ...flags], {
        load: () => Promise.resolve({}),
        writeErr: (s) => {
            stderr += s;
        },
    });
    return { code, stderr };
}

test.each([['--max-result', '64k'], ['--max-result=lots'], ['--max-result']])(
    '%s exits 1 and says why',
    async (...flags) => {
        const out = await mcp(...flags);
        expect(out.code).toBe(1);
        expect(out.stderr).toContain('stitch mcp: bad result.max');
    },
);
