import { Worker } from 'worker_threads';
import * as path from 'path';
import type { SqlDialect, SchemaDefinition, TableReference, IndexedQueryAnalysis } from './extraction/types';
import type { CancellationToken } from './types';

export interface WorkspaceAnalysisResult {
    definitions: SchemaDefinition[];
    references: TableReference[];
    queries: IndexedQueryAnalysis[];
    warnings: string[];
}
export class WorkspaceAnalysisError extends Error {}

/** Bounded parser workers keep CPU-heavy SQL analysis off the extension host. */
export class WorkspaceAnalysisClient {
    private idle: Worker[] = [];
    private active = new Map<Worker, () => void>();
    private idleTimers = new Map<Worker, ReturnType<typeof setTimeout>>();
    private retired = new WeakSet<Worker>();
    private disposed = false;
    constructor(
        private readonly createWorker = () => new Worker(path.join(__dirname, 'workspace.worker.js'), {resourceLimits: {maxOldGenerationSizeMb: 256}}),
        private readonly timeoutMs = 10_000
    ) {}

    analyze(sql: string, filePath: string, dialect: SqlDialect, token?: CancellationToken): Promise<WorkspaceAnalysisResult> {
        if (this.disposed || token?.isCancellationRequested) {
            return Promise.reject(new WorkspaceAnalysisError('Workspace analysis cancelled'));
        }
        return new Promise((resolve, reject) => {
            let worker: Worker;
            try {
                const idleWorker = this.idle.pop();
                if (idleWorker) { worker = idleWorker; }
                else {
                    worker = this.createWorker();
                    // Keep lifecycle listeners while idle and during termination:
                    // an EventEmitter error without a listener escapes the client.
                    worker.on('error', () => {
                        if (!this.active.has(worker)) { this.retireWorker(worker); }
                    });
                    worker.on('exit', () => {
                        this.removeIdleWorker(worker);
                        this.retired.add(worker);
                    });
                }
            }
            catch (error) {reject(new WorkspaceAnalysisError(error instanceof Error ? error.message : String(error))); return;}
            clearTimeout(this.idleTimers.get(worker));
            this.idleTimers.delete(worker);
            worker.ref();
            let settled = false;
            const finish = (error?: Error, result?: WorkspaceAnalysisResult) => {
                if (settled) {return;}
                settled = true;
                this.active.delete(worker);
                clearTimeout(timeout);
                clearInterval(cancellation);
                worker.removeListener('message', onMessage);
                worker.removeListener('error', onError);
                worker.removeListener('exit', onExit);
                if (error) {
                    this.retireWorker(worker);
                    reject(error);
                } else {
                    worker.unref();
                    if (this.idle.length < 4) {
                        this.idle.push(worker);
                        const retirement = setTimeout(() => {
                            this.retireWorker(worker);
                        }, 30_000);
                        retirement.unref();
                        this.idleTimers.set(worker, retirement);
                    }
                    else {this.retireWorker(worker);}
                    resolve(result!);
                }
            };
            const onMessage = (message: { result?: WorkspaceAnalysisResult; error?: string } | null) => {
                if (typeof message?.error === 'string') {
                    finish(new WorkspaceAnalysisError(message.error));
                    return;
                }
                const result = message?.result;
                if (!result || !Array.isArray(result.definitions) || !Array.isArray(result.references)
                    || !Array.isArray(result.queries) || !Array.isArray(result.warnings)) {
                    finish(new WorkspaceAnalysisError('Invalid workspace parser response'));
                    return;
                }
                finish(undefined, result);
            };
            const onError = (error: Error) => finish(new WorkspaceAnalysisError(error.message));
            const onExit = (code: number) => finish(new WorkspaceAnalysisError(`Workspace parser exited (${code})`));
            const timeout = setTimeout(() => finish(new WorkspaceAnalysisError(`Workspace analysis exceeded ${this.timeoutMs / 1000}s; file skipped`)), this.timeoutMs);
            const cancellation = setInterval(() => {
                if (token?.isCancellationRequested) {finish(new WorkspaceAnalysisError('Workspace analysis cancelled'));}
            }, 50);
            this.active.set(worker, () => finish(new WorkspaceAnalysisError('Workspace analysis cancelled')));
            worker.once('message', onMessage);
            worker.once('error', onError);
            worker.once('exit', onExit);
            try {worker.postMessage({ sql, filePath, dialect });}
            catch (error) {finish(new WorkspaceAnalysisError(error instanceof Error ? error.message : String(error)));}
        });
    }

    private removeIdleWorker(worker: Worker): void {
        clearTimeout(this.idleTimers.get(worker));
        this.idleTimers.delete(worker);
        this.idle = this.idle.filter(candidate => candidate !== worker);
    }

    private retireWorker(worker: Worker): void {
        this.removeIdleWorker(worker);
        if (!this.retired.has(worker)) {
            this.retired.add(worker);
            void worker.terminate();
        }
    }

    dispose(): void {
        this.disposed = true;
        for (const cancel of [...this.active.values()]) { cancel(); }
        for (const worker of [...this.idle]) { this.retireWorker(worker); }
    }
}
