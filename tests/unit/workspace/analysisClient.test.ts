import { EventEmitter } from 'events';
import type { Worker } from 'worker_threads';
import { WorkspaceAnalysisClient } from '../../../src/workspace/analysisClient';

class FakeWorker extends EventEmitter {
    ref = jest.fn();
    unref = jest.fn();
    terminate = jest.fn().mockResolvedValue(0);
    postMessage = jest.fn();
}
describe('workspace parser isolation', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    it('evicts an idle worker that fails after returning a result', async () => {
        const first = new FakeWorker();
        const second = new FakeWorker();
        const factory = jest.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
        const client = new WorkspaceAnalysisClient(factory);
        const result = { definitions: [], references: [], queries: [], warnings: [] };
        try {
            const pending = client.analyze('SELECT 1', 'one.sql', 'MySQL');
            first.emit('message', { result });
            await pending;

            expect(() => first.emit('error', new Error('idle worker failed'))).not.toThrow();
            expect(jest.getTimerCount()).toBe(0);
            const next = client.analyze('SELECT 2', 'two.sql', 'MySQL');
            second.emit('message', { result });
            await expect(next).resolves.toEqual(result);
            expect(factory).toHaveBeenCalledTimes(2);
        } finally { client.dispose(); }
    });

    it('replaces an idle worker that exits before the next file', async () => {
        const first = new FakeWorker();
        const second = new FakeWorker();
        const factory = jest.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
        const client = new WorkspaceAnalysisClient(factory);
        const result = { definitions: [], references: [], queries: [], warnings: [] };
        try {
            const pending = client.analyze('SELECT 1', 'one.sql', 'MySQL');
            first.emit('message', { result });
            await pending;
            first.emit('exit', 1);
            expect(jest.getTimerCount()).toBe(0);

            const next = client.analyze('SELECT 2', 'two.sql', 'MySQL');
            second.emit('message', { result });
            await expect(next).resolves.toEqual(result);
            expect(first.postMessage).toHaveBeenCalledTimes(1);
        } finally { client.dispose(); }
    });

    it('rejects active requests immediately on disposal without waiting for worker exit', async () => {
        const worker = new FakeWorker();
        const client = new WorkspaceAnalysisClient(() => worker as unknown as Worker);
        const pending = expect(client.analyze('SELECT 1', 'one.sql', 'MySQL')).rejects.toThrow('cancelled');
        client.dispose();
        expect(jest.getTimerCount()).toBe(0);
        await pending;
        await expect(client.analyze('SELECT 2', 'two.sql', 'MySQL')).rejects.toThrow('cancelled');
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(() => worker.emit('error', new Error('late termination error'))).not.toThrow();
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it.each([null, {}, { result: { definitions: [] } }])('rejects malformed responses and replaces the worker: %j', async response => {
        const first = new FakeWorker();
        const second = new FakeWorker();
        const factory = jest.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
        const client = new WorkspaceAnalysisClient(factory);
        try {
            const pending = expect(client.analyze('SELECT 1', 'one.sql', 'MySQL')).rejects.toThrow('Invalid workspace parser response');
            first.emit('message', response);
            await pending;
            expect(first.terminate).toHaveBeenCalledTimes(1);
            const result = { definitions: [], references: [], queries: [], warnings: [] };
            const next = client.analyze('SELECT 2', 'two.sql', 'MySQL');
            second.emit('message', { result });
            await expect(next).resolves.toEqual(result);
        } finally { client.dispose(); }
    });

    it('reuses a healthy worker without accumulating request listeners', async () => {
        const worker = new FakeWorker();
        const factory = jest.fn(() => worker as unknown as Worker);
        const client = new WorkspaceAnalysisClient(factory);
        const result = { definitions: [], references: [], queries: [], warnings: [] };
        try {
            for (let index = 0; index < 10; index++) {
                const pending = client.analyze('SELECT 1', `${index}.sql`, 'MySQL');
                worker.emit('message', { result });
                await pending;
                expect(worker.listenerCount('message')).toBe(0);
                expect(worker.listenerCount('error')).toBe(1);
                expect(worker.listenerCount('exit')).toBe(1);
                expect(jest.getTimerCount()).toBe(1);
            }
            expect(factory).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(30_000);
            expect(worker.terminate).toHaveBeenCalledTimes(1);
            expect(jest.getTimerCount()).toBe(0);
        } finally { client.dispose(); }
    });

    it('terminates a timed-out parser and replaces it for the next file', async () => {
        const first = new FakeWorker();
        const second = new FakeWorker();
        const factory = jest.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
        const client = new WorkspaceAnalysisClient(factory, 100);
        const pending = client.analyze('SELECT 1', 'one.sql', 'MySQL');
        const assertion = expect(pending).rejects.toThrow('exceeded');
        jest.advanceTimersByTime(101);
        await assertion;
        expect(first.terminate).toHaveBeenCalledTimes(1);
        const next = client.analyze('SELECT 2', 'two.sql', 'MySQL');
        second.emit('message', {result: {definitions: [], references: [], queries: [], warnings: []}});
        await expect(next).resolves.toHaveProperty('references', []);
        client.dispose();
    });
    it('terminates parsing when the workspace scan is cancelled', async () => {
        const worker = new FakeWorker();
        const client = new WorkspaceAnalysisClient(() => worker as unknown as Worker);
        const token = {isCancellationRequested: false};
        const pending = client.analyze('SELECT 1', 'one.sql', 'MySQL', token);
        const assertion = expect(pending).rejects.toThrow('cancelled');
        token.isCancellationRequested = true;
        jest.advanceTimersByTime(50);
        await assertion;
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
        client.dispose();
    });
});
