// Nest's run of the shared host table (packages/core/test/support/host-parity.ts). The failure half
// runs the real filter over a stand-in HTTP adapter; the stream half goes through Nest's own SSE
// serializer, which owns the response headers and numbers every message that carries no id.
import {
    describeFailureParity,
    describeGone,
    describeSseParity,
} from '../../core/test/support/host-parity';
import { StitchExceptionFilter, streamStitchSse } from '../src';

import type { ArgumentsHost, HttpServer } from '@nestjs/common';
import { SseStream } from '@nestjs/core/router/sse-stream.js';
import { expect, test, vi } from 'vitest';

// What Nest's Express and Fastify adapters do for a filter, on a plain record.
function answer(
    err: Error,
    options?: ConstructorParameters<typeof StitchExceptionFilter>[1],
): Response {
    let sent: Response | undefined;
    const headers = new Headers();
    const adapter = {
        isHeadersSent: () => sent !== undefined,
        setHeader: (_res: unknown, name: string, value: string) => {
            headers.set(name, value);
        },
        reply: (_res: unknown, body: unknown, status: number) => {
            sent = new Response(JSON.stringify(body), { status, headers });
        },
    } as unknown as HttpServer;
    const host = { getArgByIndex: () => ({}) } as unknown as ArgumentsHost;
    new StitchExceptionFilter(adapter, options).catch(err, host);
    if (!sent) throw new Error('the filter did not answer');
    return sent;
}

describeFailureParity((err, options) => Promise.resolve(answer(err, options)));

describeSseParity(
    (source, options) => {
        const messages = streamStitchSse(source, options);
        const stream = new SseStream();
        let leave = (): void => undefined;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                stream.on('data', (chunk: Buffer | string) => {
                    // Nest's own numbering is not this package's output.
                    const text = String(chunk).replace(/^id: \d+\n/m, '');
                    controller.enqueue(new TextEncoder().encode(text));
                });
                const subscription = messages.subscribe({
                    next: (message) => {
                        stream.writeMessage(message, () => undefined);
                    },
                    complete: () =>
                        stream.end(() => {
                            controller.close();
                        }),
                });
                leave = () => {
                    subscription.unsubscribe();
                };
            },
        });
        return Promise.resolve({
            response: new Response(body),
            leave: () => {
                leave();
            },
        });
    },
    { headers: false },
);

// Nest subscribes only while the client is there, so the helper must do nothing until it does.
describeGone((source) => Promise.resolve(streamStitchSse(source)));

test('any other throw stays with Nest, which answers 500', async () => {
    const { BaseExceptionFilter } = await import('@nestjs/core');
    const log = vi
        .spyOn(
            (
                BaseExceptionFilter as unknown as {
                    logger: { error: () => void };
                }
            ).logger,
            'error',
        )
        .mockImplementation(() => undefined);
    expect(answer(new Error('not a stitch failure')).status).toBe(500);
    log.mockRestore();
});
