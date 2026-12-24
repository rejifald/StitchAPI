// The shared query lifecycle suite (#879), driven through `injectStitch` in an injector that is
// destroyed the way a component's is.
import { describeLifecycle } from '../../query-core/test/support/lifecycle-suite';
import type { Thing } from '../../query-core/test/support/lifecycle-suite';
import { type InjectStitchResult, injectStitch } from '../src';

import {
    ApplicationRef,
    EnvironmentInjector,
    createEnvironmentInjector,
    runInInjectionContext,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach } from 'vitest';

afterEach(() => {
    TestBed.resetTestingModule();
});

describeLifecycle('angular', {
    async flush() {
        TestBed.inject(ApplicationRef).tick();
        await new Promise((r) => setTimeout(r, 0));
    },
    mount(stitch, input, initial) {
        let injector!: EnvironmentInjector;
        let result!: InjectStitchResult<Thing>;
        // The options are a plain object, so "new callbacks" means the object changed.
        const options = { ...initial };
        const enter = (): void => {
            injector = createEnvironmentInjector(
                [],
                TestBed.inject(EnvironmentInjector),
            );
            // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- an EnvironmentInjector IS an Injector; Angular types it as an abstract class
            result = runInInjectionContext(injector, () =>
                injectStitch(stitch, () => input, options),
            );
        };
        enter();
        return {
            read: () => result.state(),
            refetch: () => {
                result.refetch();
            },
            cancel: () => {
                result.cancel();
            },
            unmount: () => {
                injector.destroy();
            },
            remount: enter,
            setCallbacks: (next) => {
                Object.assign(options, next);
            },
        };
    },
});
