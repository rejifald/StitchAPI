// `forFeatureScoped` in a real Nest application, for the order Nest itself decides: middleware,
// then request-scoped providers, then guards. The HTTP layer is a stand-in that keeps the route
// handlers in a map, so the test needs no platform package.
import { StitchModule, defineStitch } from '../src';

import {
    type CanActivate,
    Controller,
    type ExecutionContext,
    Get,
    Inject,
    Logger,
    Module,
    type Type,
    UseGuards,
} from '@nestjs/common';
import { AbstractHttpAdapter, NestFactory } from '@nestjs/core';
import { type Seam, type Stitch, seam } from 'stitchapi';
import { afterEach, describe, expect, it } from 'vitest';

interface Req {
    session?: string;
    user?: { tenantId: string };
}
interface Res {
    status?: number;
    body?: unknown;
}
type Handler = (req: Req, res: Res, next: () => void) => Promise<void>;

const routes = new Map<string, Handler>();
const noop = (): void => undefined;

class MapAdapter extends AbstractHttpAdapter {
    override get(...args: unknown[]): void {
        routes.set(String(args[0]), args[1] as Handler);
    }
    override use = noop;
    override initHttpServer(): void {
        this.setHttpServer({ once: noop, on: noop, address: noop });
    }
    close = noop;
    useStaticAssets = noop;
    setViewEngine = noop;
    getRequestHostname = (): string => 'app.test';
    getRequestMethod = (): string => 'GET';
    getRequestUrl = (): string => '/';
    status(res: Res, code: number): void {
        res.status = code;
    }
    reply(res: Res, body: unknown, code?: number): void {
        res.body = body;
        if (code !== undefined) res.status = code;
    }
    end = noop;
    render = noop;
    redirect = noop;
    setErrorHandler = noop;
    setNotFoundHandler = noop;
    isHeadersSent = (): boolean => false;
    getHeader = noop;
    setHeader = noop;
    appendHeader = noop;
    registerParserMiddleware = noop;
    enableCors = noop;
    createMiddlewareFactory = () => noop;
    getType = (): string => 'map';
    applyVersionFilter(handler: (...args: unknown[]) => unknown) {
        return () => handler;
    }
}

const identify = (req: Req): void => {
    if (req.session) req.user = { tenantId: req.session };
};
class SessionGuard implements CanActivate {
    canActivate(context: ExecutionContext): boolean {
        identify(context.switchToHttp().getRequest<Req>());
        return true;
    }
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
    routes.clear();
    for (const close of closers.splice(0)) await close();
});

/** Boots an app with one scoped stitch; `get(req)` runs the route the way a platform would. */
async function boot(options: { anonymous?: boolean; guard?: boolean }) {
    const bound: string[] = [];
    const logged: unknown[] = [];
    const GetMe = defineStitch((host) =>
        host.stitch<{ ok: boolean }>({ path: '/me' }),
    );

    class MeController {
        constructor(private readonly me: Stitch<{ ok: boolean }>) {}
        async read() {
            return await this.me();
        }
    }
    // Applied by hand: a parameter decorator is not something every test transform accepts.
    Inject(GetMe.token)(MeController, undefined, 0);
    Get()(
        MeController.prototype,
        'read',
        Object.getOwnPropertyDescriptor(MeController.prototype, 'read')!,
    );
    if (options.guard) UseGuards(SessionGuard)(MeController);
    Controller('me')(MeController);

    class AppModule {
        readonly name = 'app';
    }
    Module({
        imports: [
            StitchModule.forRoot({
                baseUrl: 'https://api.test',
                logger: false,
                adapter: () =>
                    Promise.resolve({
                        status: 200,
                        headers: {},
                        body: { ok: true },
                    }),
            }),
            StitchModule.forFeatureScoped({
                stitches: [GetMe],
                principal: (req: Req) => {
                    const id = req.user?.tenantId;
                    bound.push(id ?? '(none)');
                    return id;
                },
                ...(options.anonymous !== undefined
                    ? { anonymous: options.anonymous }
                    : {}),
            }),
        ],
        controllers: [MeController as Type],
    })(AppModule);

    Logger.overrideLogger({
        log: noop,
        warn: noop,
        error: (message: unknown) => logged.push(message),
    });
    const app = await NestFactory.create(AppModule, new MapAdapter());
    closers.push(() => app.close());
    await app.init();
    const handler = [...routes.values()][0]!;
    return {
        bound,
        logged,
        get: async (req: Req): Promise<Res> => {
            const res: Res = {};
            await handler(req, res, noop);
            return res;
        },
    };
}

describe('forFeatureScoped inside a Nest application', () => {
    it('binds an identity that middleware set', async () => {
        const app = await boot({ guard: true });
        const req: Req = { session: 't1' };
        identify(req); // what the app's middleware does before Nest routes the request
        const res = await app.get(req);
        expect(res).toEqual({ status: 200, body: { ok: true } });
        expect(app.bound).toEqual(['t1']);
    });

    it('fails a request whose identity only a guard sets, and says why', async () => {
        const app = await boot({ guard: true });
        const res = await app.get({ session: 't1' });
        // The guard had not run when the provider was created.
        expect(app.bound).toEqual(['(none)']);
        expect(res.status).toBe(500);
        expect(JSON.stringify(res.body)).not.toContain('principal');
        const message = app.logged.map(String).join('\n');
        expect(message).toContain('middleware');
        expect(message).toContain('anonymous: true');
    });

    it('serves an anonymous request only when the module allows it', async () => {
        const strict = await boot({});
        expect((await strict.get({})).status).toBe(500);
        routes.clear();
        const open = await boot({ anonymous: true });
        expect(await open.get({})).toEqual({
            status: 200,
            body: { ok: true },
        });
    });
});

describe('the scoped principal provider', () => {
    const factory = (anonymous?: boolean) => {
        const TENANT = Symbol('tenant');
        const providers = StitchModule.forFeatureScoped({
            seam: { token: TENANT },
            stitches: [],
            principal: (req: Req) => req.user?.tenantId,
            ...(anonymous !== undefined ? { anonymous } : {}),
        }).providers as {
            provide: unknown;
            useFactory: (base: Seam, req: Req) => unknown;
        }[];
        return providers.find((p) => p.provide === TENANT)!.useFactory;
    };

    it.each([undefined, false])(
        'throws without a principal when anonymous is %s',
        (anonymous) => {
            const base = seam({ baseUrl: 'https://api.test' });
            expect(() => factory(anonymous)(base, {})).toThrow(
                /before guards run.*middleware.*`anonymous: true`/,
            );
        },
    );

    it('still binds a principal when anonymous requests are allowed', () => {
        const base = seam({ baseUrl: 'https://api.test' });
        const handle = factory(true)(base, { user: { tenantId: 't1' } });
        expect(handle).not.toBe(base);
    });
});
