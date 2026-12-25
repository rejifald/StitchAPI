// When the plugin reads the principal: on the first read of `request.stitch` / `currentStitch()`,
// so an identity set by any earlier hook counts, wherever that hook was registered.
import { currentStitch, stitchPlugin } from '../src';

import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { seam } from 'stitchapi';
import { afterEach, describe, expect, test } from 'vitest';

declare module 'fastify' {
    interface FastifyRequest {
        user?: { id: string } | undefined;
    }
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** An app over a borrowed seam that records every principal bound on it. */
async function setup(
    principal: (req: FastifyRequest) => string | undefined = (req) =>
        req.user?.id,
) {
    const api = seam({
        baseUrl: 'https://api.test',
        adapter: () => Promise.resolve({ status: 200, headers: {}, body: {} }),
    });
    const bound: string[] = [];
    const as = api.as.bind(api);
    api.as = (id) => {
        bound.push(id);
        return as(id);
    };
    const app = Fastify();
    apps.push(app);
    app.decorateRequest('user');
    await app.register(stitchPlugin, { seam: api, principal });
    return { app, api, bound };
}

// Stands in for the app's session check.
const authenticate = (req: FastifyRequest): Promise<void> => {
    const session = String(req.headers.authorization);
    req.user = { id: session.replace('session-of-', '') };
    return Promise.resolve();
};
const signedIn = (id: string) => ({ authorization: `session-of-${id}` });

describe('the principal is resolved on the first read', () => {
    test.each(['onRequest', 'preValidation', 'preHandler'] as const)(
        'an identity set by a route-level %s hook is bound',
        async (hook) => {
            const { app, api, bound } = await setup();
            app.get('/me', { [hook]: authenticate }, async (request) => {
                const ambient = currentStitch();
                await Promise.resolve();
                return {
                    unbound: request.stitch === api,
                    same:
                        ambient === request.stitch &&
                        currentStitch() === request.stitch,
                };
            });

            const res = await app.inject({
                url: '/me',
                headers: signedIn('a'),
            });
            expect(res.json()).toEqual({ unbound: false, same: true });
            // One handle for the whole request, however often it is read.
            expect(bound).toEqual(['a']);
        },
    );

    test('an identity set by a global hook registered after the plugin is bound', async () => {
        const { app, bound } = await setup();
        app.addHook('onRequest', authenticate);
        app.get('/me', (request) => ({ ok: !('close' in request.stitch) }));

        const res = await app.inject({ url: '/me', headers: signedIn('a') });
        expect(res.json()).toEqual({ ok: true });
        expect(bound).toEqual(['a']);
    });

    test('a read before authentication gives the unbound seam and does not fix it', async () => {
        const { app, api, bound } = await setup();
        const early: boolean[] = [];
        app.addHook('onRequest', (request, _reply, done) => {
            early.push(request.stitch === api, currentStitch() === api);
            done();
        });
        app.addHook('preHandler', authenticate);
        app.get('/me', (request) => ({
            unbound: request.stitch === api,
            same: currentStitch() === request.stitch,
        }));

        const res = await app.inject({ url: '/me', headers: signedIn('a') });
        expect(early).toEqual([true, true]);
        expect(res.json()).toEqual({ unbound: false, same: true });
        expect(bound).toEqual(['a']);
    });

    test('a bound handle is kept when the identity changes later in the request', async () => {
        const { app, bound } = await setup();
        app.get('/me', { preHandler: authenticate }, (request) => {
            const first = request.stitch;
            request.user = { id: 'other' };
            return { same: first === request.stitch };
        });

        const res = await app.inject({ url: '/me', headers: signedIn('a') });
        expect(res.json()).toEqual({ same: true });
        expect(bound).toEqual(['a']);
    });

    test('requests in flight together each get their own principal', async () => {
        const { app } = await setup();
        const handles = new Map<string, unknown>();
        let release = (): void => undefined;
        const both = new Promise<void>((resolve) => {
            release = resolve;
        });
        app.get('/me', { preHandler: authenticate }, async (request) => {
            handles.set(request.user!.id, request.stitch);
            if (handles.size === 2) release();
            await both;
            return { own: currentStitch() === handles.get(request.user!.id) };
        });

        const [a, b] = await Promise.all(
            ['a', 'b'].map((id) =>
                app.inject({ url: '/me', headers: signedIn(id) }),
            ),
        );
        expect([a!.json(), b!.json()]).toEqual([{ own: true }, { own: true }]);
        expect(handles.get('a')).not.toBe(handles.get('b'));
    });

    test('a handle the app assigns is the one both reads give', async () => {
        const { app, api, bound } = await setup();
        app.get('/me', (request) => {
            const mine = api.as('assigned');
            request.stitch = mine;
            return {
                both: request.stitch === mine && currentStitch() === mine,
            };
        });
        const res = await app.inject({ url: '/me' });
        expect(res.json()).toEqual({ both: true });
        expect(bound).toEqual(['assigned']);
    });
});

describe('a resolver that throws', () => {
    const boom = (): never => {
        throw Object.assign(new Error('no session'), { statusCode: 401 });
    };

    test.each([
        ['request.stitch', (r: FastifyRequest) => r.stitch],
        ['currentStitch()', () => currentStitch()],
    ])('fails the request that reads %s', async (_name, read) => {
        const { app } = await setup(boom);
        app.get('/sync', (request) => ({ read: typeof read(request) }));
        app.get('/async', async (request) => {
            await Promise.resolve();
            return { read: typeof read(request) };
        });
        app.get(
            '/hook',
            {
                preHandler: (request, _reply, done) => {
                    read(request);
                    done();
                },
            },
            () => ({}),
        );
        app.get('/health', () => ({ ok: true }));

        for (const url of ['/sync', '/async', '/hook']) {
            const res = await app.inject({ url });
            expect([url, res.statusCode]).toEqual([url, 401]);
        }
        // Nothing read the handle here, so the resolver did not run.
        expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    });
});
