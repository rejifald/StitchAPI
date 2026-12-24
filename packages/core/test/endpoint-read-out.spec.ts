// The read-out of what a stitch calls (src/config-summary.ts) against what it really sends. Each row
// goes through a recording adapter; the label, the OpenAPI export and the MCP listing must then name
// the same method and URL as the request that left.
import { stitch } from '../src';
import { paramNamesOf } from '../src/cli';
import {
    endpointLabel,
    endpointTarget,
    templateVariables,
    wireMethod,
} from '../src/config-summary';
import { download, downloadSurface } from '../src/download';
import { llm, openai } from '../src/llm';
import { createMcpServer } from '../src/mcp';
import { toOpenApi } from '../src/openapi';
import { postMessageSurface } from '../src/postmessage';
import { sse } from '../src/sse';
import { graphql } from '../src/stitch';
import { stream } from '../src/stream';
import type { Adapter, AdapterRequest, Stitch } from '../src/types';
import { expandPath } from '../src/util';

const PARAMS = { id: '7', q: 'x', p: 'a' };

// `adapter` in, stitch out: every row records its own request.
type Make = (adapter: Adapter) => unknown;

const H = 'https://h.test';

const ROWS: [string, Make][] = [
    ['no slashes', (adapter) => stitch({ baseUrl: H, path: 'a', adapter })],
    [
        'slashes on both sides',
        (adapter) => stitch({ baseUrl: `${H}//`, path: '/a', adapter }),
    ],
    [
        'base with a path prefix',
        (adapter) => stitch({ baseUrl: `${H}/v1/`, path: 'a', adapter }),
    ],
    [
        'absolute path over baseUrl',
        (adapter) =>
            stitch({
                baseUrl: 'https://other.test',
                path: `${H}/a`,
                adapter,
            }),
    ],
    ['baseUrl alone', (adapter) => stitch({ baseUrl: `${H}/v1`, adapter })],
    [
        'string form',
        (adapter) => stitch({ extends: [`${H}/a`], adapter } as never),
    ],
    ['url', (adapter) => stitch({ url: `${H}/a`, adapter })],
    [
        'url over baseUrl',
        (adapter) =>
            stitch({
                extends: [{ baseUrl: 'https://other.test' }],
                url: `${H}/a`,
                adapter,
            }),
    ],
    [
        'explicit method',
        (adapter) => stitch({ url: `${H}/a`, method: 'DELETE', adapter }),
    ],
    [
        'path variable',
        (adapter) => stitch({ baseUrl: H, path: 'users/{id}', adapter }),
    ],
    [
        'reserved and query operators',
        (adapter) => stitch({ baseUrl: H, path: '/f/{+p}{?q}', adapter }),
    ],
    [
        'graphql',
        (adapter) => graphql({ baseUrl: `${H}/`, document: '{ a }', adapter }),
    ],
    [
        'graphql with a method',
        (adapter) =>
            graphql({
                url: `${H}/graphql`,
                document: '{ a }',
                method: 'PUT',
                adapter,
            }),
    ],
    ['llm', (adapter) => llm({ provider: openai, url: `${H}/chat`, adapter })],
    [
        'llm over an inherited method',
        (adapter) =>
            llm({
                extends: [{ method: 'PUT' }],
                provider: openai,
                url: `${H}/chat`,
                adapter,
            }),
    ],
    ['download', (adapter) => download({ url: `${H}/f`, adapter })],
    [
        'download over an inherited method',
        (adapter) =>
            stitch({
                extends: [{ method: 'PUT' }],
                url: `${H}/f`,
                kind: downloadSurface,
                adapter,
            } as never),
    ],
    ['sse', (adapter) => sse({ url: `${H}/events`, adapter })],
    ['stream', (adapter) => stream({ url: `${H}/bytes`, adapter })],
    [
        'postmessage identity',
        (adapter) =>
            stitch({ url: `${H}/w`, kind: postMessageSurface, adapter }),
    ],
];

// Send one call and keep the request that reached the transport. The reply's shape does not matter
// (a streaming surface rejects `{}`), so the outcome is read through `.safe()`.
async function send(make: Make) {
    let sent: AdapterRequest | undefined;
    const s = make((req) => {
        sent = req;
        return Promise.resolve({ status: 200, headers: {}, body: {} });
    }) as Stitch;
    await s.safe({ params: PARAMS, body: { messages: [] } });
    if (!sent) throw new Error('nothing was sent');
    return { s, sent };
}

const noQuery = (url: string) => url.replace(/\?(?![^{}]*\}).*$/, '');

test.each(ROWS)('%s: the read-out names what was sent', async (_name, make) => {
    const { s, sent } = await send(make);
    const cfg = s.__config;
    const url = noQuery(sent.url);

    expect(wireMethod(cfg)).toBe(sent.method);
    expect(noQuery(expandPath(endpointTarget(cfg), PARAMS))).toBe(url);
    expect(endpointLabel(cfg)).toBe(`${sent.method} ${endpointTarget(cfg)}`);

    const { document } = toOpenApi({ x: s });
    const [path, item] = Object.entries(document.paths)[0] ?? ['', {}];
    const server = document.servers?.[0]?.url ?? '';
    expect(Object.keys(item)).toEqual([sent.method.toLowerCase()]);
    expect(
        server +
            path.replace(
                /\{(\w+)\}/g,
                (_m, n: keyof typeof PARAMS) => PARAMS[n],
            ),
    ).toBe(url);

    const res = await createMcpServer({ x: s }).handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_stitches' },
    });
    const [listed] = JSON.parse(
        (res?.result as { content: { text: string }[] }).content[0]!.text,
    ) as { method: string; endpoint: string }[];
    expect(listed?.method).toBe(sent.method);
    expect(noQuery(expandPath(listed!.endpoint, PARAMS))).toBe(url);
});

test('no endpoint: a placeholder, a warning and nothing exported', async () => {
    const { s, sent } = await send((adapter) => stitch({ adapter }));
    expect(sent.url).toBe('');
    expect(endpointLabel(s.__config)).toBe('GET (no endpoint)');
    const { document, warnings } = toOpenApi({ x: s });
    expect(document.paths).toEqual({});
    expect(warnings[0]).toContain('no static url/baseUrl/path');
});

test('a graphql operation meeting a POST on the same path is a duplicate', () => {
    const { document, warnings } = toOpenApi({
        create: stitch({ url: `${H}/graphql`, method: 'POST' }),
        query: graphql({ url: `${H}/graphql`, document: '{ a }' }),
    });
    expect(Object.keys(document.paths['/graphql'] ?? {})).toEqual(['post']);
    expect(warnings).toEqual([
        'skipped "query": duplicate POST /graphql (already mapped)',
    ]);
});

test('templateVariables says where each variable sits', () => {
    const s = stitch({ url: `${H}/u/{id}/{+p*}{?q,sort}{&page:3}?key={k}` });
    expect(templateVariables(s.__config)).toEqual([
        { name: 'id', in: 'path' },
        { name: 'p', in: 'path' },
        { name: 'q', in: 'query' },
        { name: 'sort', in: 'query' },
        { name: 'page', in: 'query' },
        { name: 'k', in: 'query' },
    ]);
});

test('paramNamesOf reads the endpoint that is called: url wins over path', () => {
    const s = stitch({
        extends: [{ path: '/ignored/{nope}' }],
        url: `${H}/u/{id}`,
    });
    expect(paramNamesOf(s)).toEqual(['id']);
});
