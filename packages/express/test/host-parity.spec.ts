// Express's run of the shared host table (packages/core/test/support/host-parity.ts), on a real app
// and a real socket.
import {
    describeFailureParity,
    describeGone,
    describeSseParity,
    visitGoneNode,
    visitNode,
} from '../../core/test/support/host-parity';
import { stitchError, streamStitchSse } from '../src';

import express from 'express';
import { expect, test, vi } from 'vitest';

describeFailureParity(async (err, options) => {
    const app = express();
    app.get('/', () => {
        throw err;
    });
    app.use(stitchError.handler(options));
    return (await visitNode(app)).response;
});

describeSseParity((source, options) => {
    const app = express();
    app.get('/', (req, res) =>
        streamStitchSse(res, source, { ...options, req }),
    );
    return visitNode(app);
});

describeGone((source) =>
    visitGoneNode(
        (req, res) =>
            new Promise((resolve) => {
                const app = express();
                app.get('/', (_req, reply) => {
                    resolve(streamStitchSse(reply, source));
                });
                app(req, res);
            }),
    ),
);

test('any other throw stays with Express, which answers 500', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = express();
    app.get('/', () => {
        throw new Error('not a stitch failure');
    });
    app.use(stitchError.handler());
    const { response } = await visitNode(app);
    expect(response.status).toBe(500);
    log.mockRestore();
});

// A request whose body has been read emits `close` while its client is still listening.
test('`req` closing once its body is read does not end the stream', async () => {
    const app = express();
    app.use(express.json());
    app.post('/', (req, res) =>
        streamStitchSse(
            res,
            (async function* () {
                yield { type: 'delta', chunk: 'a', at: 0 } as const;
                await new Promise((r) => setTimeout(r, 20));
                yield { type: 'delta', chunk: 'b', at: 1 } as const;
            })(),
            { req },
        ),
    );
    const { response } = await visitNode(app, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"q":1}',
    });
    expect(await response.text()).toBe(
        'data: a\n\ndata: b\n\nevent: done\ndata: {}\n\n',
    );
});
