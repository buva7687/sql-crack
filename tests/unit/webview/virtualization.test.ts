/**
 * Tests for virtualization utilities
 */

import { throttle } from '../../../src/webview/virtualization';

// Viewport, visibility and threshold behaviour is covered in rendering/virtualization.test.ts.
describe('virtualization', () => {
    describe('throttle', () => {
        beforeEach(() => {
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.runOnlyPendingTimers();
            jest.useRealTimers();
        });

        it('should execute immediately on first call', () => {
            const fn = jest.fn();
            const throttled = throttle(fn, 100);

            throttled();
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it('should throttle subsequent calls', () => {
            const fn = jest.fn();
            const throttled = throttle(fn, 100);

            throttled();
            throttled();
            throttled();

            expect(fn).toHaveBeenCalledTimes(1);
        });

        it('should execute after interval', () => {
            const fn = jest.fn();
            const throttled = throttle(fn, 100);

            throttled();
            jest.advanceTimersByTime(100);
            throttled();

            expect(fn).toHaveBeenCalledTimes(2);
        });
    });
});
