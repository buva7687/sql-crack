jest.mock('../../../src/workspace/analysisClient', () => require('../../__mocks__/workspaceAnalysisClient'));
/**
 * IndexManager Unit Tests
 *
 * IndexManager is more complex than WorkspaceScanner because it:
 * 1. Maintains an in-memory index of all SQL definitions/references
 * 2. Persists the index to VSCode workspace state (like a local database)
 * 3. Watches files for changes and updates incrementally
 * 4. Provides query methods for finding definitions/references
 *
 * TESTING STRATEGY:
 * -----------------
 * We mock both vscode APIs AND the WorkspaceScanner (which IndexManager uses).
 * This lets us control exactly what "files" exist and what they "contain".
 */

import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { IndexManager } from '../../../src/workspace/indexManager';
import { WorkspaceScanner } from '../../../src/workspace/scanner';
import { FileAnalysis, SchemaDefinition, TableReference } from '../../../src/workspace/types';
import {
    createMockExtensionContext,
    __resetStorage,
    __getWorkspaceState,
    __setMockConfig,
    __resetMockConfig,
    __getFileSystemWatcher,
    __resetFileSystemWatcherMock,
    ExtensionContext
} from '../../__mocks__/vscode';

jest.mock('vscode');

// Mock WorkspaceScanner so we control what "files" are found
jest.mock('../../../src/workspace/scanner');

/** Drain the microtask queue so pending promise continuations execute. */
const flushPromises = (): Promise<void> => new Promise(resolve => process.nextTick(resolve));
const MOCK_MTIME = 1_700_000_000_000;
const hashSql = (sql: string): string => crypto.createHash('sha256').update(sql, 'utf8').digest('hex');

describe('IndexManager', () => {
    let indexManager: IndexManager;
    let mockContext: ExtensionContext;
    let mockScanner: jest.Mocked<WorkspaceScanner>;

    // Helper: Create a mock file analysis
    const createMockAnalysis = (
        filePath: string,
        definitions: Partial<SchemaDefinition>[] = [],
        references: Partial<TableReference>[] = []
    ): FileAnalysis => ({
        filePath,
        fileName: path.basename(filePath),
        lastModified: MOCK_MTIME,
        // Default mocked file bytes are empty. Keeping the synthetic analysis
        // hash aligned with those bytes lets cache tests exercise real hash
        // verification rather than relying on mtime shortcuts.
        contentHash: hashSql(''),
        definitions: definitions.map(d => ({
            name: d.name || 'unknown',
            type: d.type || 'table',
            filePath: d.filePath || filePath,
            lineNumber: d.lineNumber || 1,
            schema: d.schema,
            catalog: d.catalog,
            nameQuoted: d.nameQuoted,
            schemaQuoted: d.schemaQuoted,
            catalogQuoted: d.catalogQuoted,
            columns: d.columns || []
        })) as SchemaDefinition[],
        references: references.map(r => ({
            tableName: r.tableName || 'unknown',
            filePath: r.filePath || filePath,
            lineNumber: r.lineNumber || 1,
            referenceType: r.referenceType || 'select',
            schema: r.schema,
            catalog: r.catalog,
            nameQuoted: r.nameQuoted,
            schemaQuoted: r.schemaQuoted,
            catalogQuoted: r.catalogQuoted,
        })) as TableReference[]
    });

    beforeEach(() => {
        jest.clearAllMocks();
        __resetStorage();
        __resetMockConfig();
        __resetFileSystemWatcherMock();
        (vscode.workspace.fs.stat as jest.Mock).mockResolvedValue({
            type: 1,
            ctime: MOCK_MTIME,
            mtime: MOCK_MTIME,
            size: 1024
        });
        (vscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(new Uint8Array());

        // Create fresh mock context (simulates extension activation)
        mockContext = createMockExtensionContext();

        // Setup scanner mock
        mockScanner = {
            getFileCount: jest.fn().mockResolvedValue(0),
            analyzeWorkspace: jest.fn().mockResolvedValue([]),
            analyzeFile: jest.fn().mockResolvedValue(createMockAnalysis('/test.sql')),
            dispose: jest.fn(),
            setDialect: jest.fn(),
            getDialect: jest.fn().mockReturnValue('MySQL'),
            findSqlFiles: jest.fn(async () => {
                const count = await mockScanner.getFileCount();
                const cached = mockContext.workspaceState.get<{ filesArray?: [string, FileAnalysis][] }>('sqlWorkspaceIndex');
                return Array.from({ length: count }, (_, index) =>
                    vscode.Uri.file(cached?.filesArray?.[index]?.[0] || `/enumerated-${index}.sql`));
            })
        } as unknown as jest.Mocked<WorkspaceScanner>;

        // Make WorkspaceScanner constructor return our mock
        (WorkspaceScanner as jest.MockedClass<typeof WorkspaceScanner>)
            .mockImplementation(() => mockScanner);

        // Create IndexManager instance
        indexManager = new IndexManager(mockContext as vscode.ExtensionContext, 'MySQL');
    });

    afterEach(() => {
        indexManager.dispose();
    });

    // =========================================================================
    // Initialization Tests
    // =========================================================================

    describe('initialization', () => {
        it('should create index manager with default dialect', () => {
            const manager = new IndexManager(mockContext as vscode.ExtensionContext);
            expect(WorkspaceScanner).toHaveBeenCalledWith('MySQL', undefined, undefined);
            manager.dispose();
        });

        it('should create index manager with specified dialect', () => {
            const manager = new IndexManager(mockContext as vscode.ExtensionContext, 'PostgreSQL');
            expect(WorkspaceScanner).toHaveBeenCalledWith('PostgreSQL', undefined, undefined);
            manager.dispose();
        });

        it('should pass scopeUri to WorkspaceScanner', () => {
            const scopeUri = vscode.Uri.file('/workspace/subfolder');
            const manager = new IndexManager(mockContext as vscode.ExtensionContext, 'MySQL', scopeUri);
            expect(WorkspaceScanner).toHaveBeenCalledWith('MySQL', undefined, scopeUri);
            manager.dispose();
        });

        it('should auto-index small workspaces', async () => {
            // Small workspace: 10 files (under default threshold of 50)
            mockScanner.getFileCount.mockResolvedValue(10);
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/file1.sql', [{ name: 'users' }])
            ]);

            const result = await indexManager.initialize();

            expect(result.autoIndexed).toBe(true);
            expect(result.fileCount).toBe(10);
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
        });

        it('should NOT auto-index large workspaces', async () => {
            // Large workspace: 100 files (over threshold)
            mockScanner.getFileCount.mockResolvedValue(100);

            const result = await indexManager.initialize();

            expect(result.autoIndexed).toBe(false);
            expect(result.fileCount).toBe(100);
            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
            expect(vscode.workspace.createFileSystemWatcher).not.toHaveBeenCalled();
        });

        it('should NOT auto-index empty workspaces', async () => {
            mockScanner.getFileCount.mockResolvedValue(0);

            const result = await indexManager.initialize();

            expect(result.autoIndexed).toBe(false);
            expect(result.fileCount).toBe(0);
        });

        it('should respect custom auto-index threshold', async () => {
            mockScanner.getFileCount.mockResolvedValue(30);
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            // Threshold of 20 means 30 files should NOT auto-index
            const result = await indexManager.initialize(20);

            expect(result.autoIndexed).toBe(false);
        });

        it('should setup file watcher on initialize', async () => {
            mockScanner.getFileCount.mockResolvedValue(5);
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            await indexManager.initialize();

            expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith('**/*.sql');
        });
    });

    // =========================================================================
    // Index Building Tests
    // =========================================================================

    describe('buildIndex', () => {
        it('does not build a declined index from a queued watcher update', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/queued.sql', [{ name: 'queued_table' }])
            ]);
            (indexManager as any).updateQueue.add('/queued.sql');

            await expect((indexManager as any).processUpdateQueue()).resolves.toBeUndefined();

            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
            expect(indexManager.getIndex()).toBeNull();
            expect((indexManager as any).updateQueue.size).toBe(0);
        });

        it('should build index from workspace analysis', async () => {
            const analyses = [
                createMockAnalysis('/tables.sql', [
                    { name: 'users', type: 'table' },
                    { name: 'orders', type: 'table' }
                ]),
                createMockAnalysis('/queries.sql', [], [
                    { tableName: 'users', referenceType: 'select' },
                    { tableName: 'orders', referenceType: 'select' }
                ])
            ];
            mockScanner.analyzeWorkspace.mockResolvedValue(analyses);

            const index = await indexManager.buildIndex();

            expect(index.fileCount).toBe(2);
            expect(index.definitionMap.size).toBe(2);
            expect(index.referenceMap.size).toBe(2);
        });

        it('queues edits made during the first explicit build', async () => {
            mockScanner.getFileCount.mockResolvedValue(100);
            await indexManager.initialize();
            expect(__getFileSystemWatcher()).toBeNull();

            let resolveScan!: (analyses: FileAnalysis[]) => void;
            mockScanner.analyzeWorkspace.mockImplementationOnce(() => new Promise(resolve => {
                resolveScan = resolve;
            }));
            mockScanner.analyzeFile.mockResolvedValue(
                createMockAnalysis('/changed-during-build.sql', [{ name: 'fresh_table' }])
            );
            (indexManager as any).updateDebounceMs = 0;

            const buildPromise = indexManager.buildIndex();
            await Promise.resolve();
            const watcher = __getFileSystemWatcher();
            expect(watcher).not.toBeNull();
            watcher?.__triggerChange(vscode.Uri.file('/changed-during-build.sql'));

            resolveScan([createMockAnalysis('/seed.sql', [{ name: 'seed_table' }])]);
            await buildPromise;
            await new Promise(resolve => setTimeout(resolve, 0));
            await (indexManager as any)._queueProcessingPromise;

            expect(mockScanner.analyzeFile).toHaveBeenCalledWith(
                expect.objectContaining({ fsPath: '/changed-during-build.sql' })
            );
            expect(indexManager.findDefinition('fresh_table')).toBeDefined();
        });

        it('should call progress callback during build', async () => {
            mockScanner.analyzeWorkspace.mockImplementation(async (progressCb) => {
                // Simulate scanner calling progress
                if (progressCb) {
                    progressCb(1, 3, 'file1.sql');
                    progressCb(2, 3, 'file2.sql');
                    progressCb(3, 3, 'file3.sql');
                }
                return [];
            });

            const progressCalls: Array<{ current: number; total: number; fileName: string }> = [];
            await indexManager.buildIndex((current, total, fileName) => {
                progressCalls.push({ current, total, fileName });
            });

            expect(progressCalls).toHaveLength(3);
        });

        it('should support cancellation during build', async () => {
            const token = { isCancellationRequested: false };

            mockScanner.analyzeWorkspace.mockImplementation(async (_progress, cancellation) => {
                // Simulate checking cancellation
                expect(cancellation?.isCancellationRequested).toBe(false);
                return [];
            });

            await indexManager.buildIndex(undefined, token);

            expect(mockScanner.analyzeWorkspace).toHaveBeenCalledWith(
                undefined,
                expect.objectContaining({ isCancellationRequested: false })
            );
        });

        it('cancels an in-flight scan and does not publish its index after disposal', async () => {
            let releaseScan!: () => void;
            const scanReleased = new Promise<void>(resolve => { releaseScan = resolve; });
            let observedToken: { readonly isCancellationRequested: boolean } | undefined;
            mockScanner.analyzeWorkspace.mockImplementation(async (_progress, cancellation) => {
                observedToken = cancellation;
                await scanReleased;
                return [createMockAnalysis('/late.sql', [{ name: 'late_table', type: 'table' }])];
            });

            const build = indexManager.buildIndex();
            await Promise.resolve();
            indexManager.dispose();
            expect(observedToken?.isCancellationRequested).toBe(true);
            releaseScan();
            await build;

            expect(indexManager.getIndex()).toBeNull();
        });

        it('should persist index after building', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/test.sql', [{ name: 'users' }])
            ]);

            await indexManager.buildIndex();

            // Check that workspace state was updated
            const savedState = __getWorkspaceState();
            expect(savedState['sqlWorkspaceIndex']).toBeDefined();
        });

        it('should notify listeners after building', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            const callback = jest.fn();
            indexManager.setOnIndexUpdated(callback);

            await indexManager.buildIndex();

            expect(callback).toHaveBeenCalled();
        });

        it('waits for in-flight queued updates before starting a full rebuild', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValueOnce([
                createMockAnalysis('/baseline.sql', [{ name: 'baseline' }]),
            ]);
            await indexManager.buildIndex();
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalledTimes(1);

            let releaseAnalyzeFile: ((analysis: FileAnalysis) => void) | undefined;
            const analyzeFileGate = new Promise<FileAnalysis>(resolve => {
                releaseAnalyzeFile = resolve;
            });
            mockScanner.analyzeFile.mockImplementation(() => analyzeFileGate);
            mockScanner.analyzeWorkspace.mockResolvedValueOnce([
                createMockAnalysis('/rebuilt.sql', [{ name: 'rebuilt' }]),
            ]);

            (indexManager as any).updateQueue.add('/queued.sql');
            const queueRun = (indexManager as any).processUpdateQueue();
            await flushPromises();

            const rebuildPromise = indexManager.buildIndex();
            await flushPromises();
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalledTimes(1);

            if (!releaseAnalyzeFile) {
                throw new Error('Expected queued analyzeFile gate to be created');
            }
            releaseAnalyzeFile(createMockAnalysis('/queued.sql', [{ name: 'queued' }]));

            await queueRun;
            await rebuildPromise;
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalledTimes(2);
        });

        it('does not resurrect a file deleted while a full rebuild is analyzing it', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValueOnce([
                createMockAnalysis('/deleted.sql', [{ name: 'deleted_table' }]),
                createMockAnalysis('/keep.sql', [{ name: 'keep_table' }]),
            ]);
            await indexManager.buildIndex();

            let finishRebuild!: (analyses: FileAnalysis[]) => void;
            mockScanner.analyzeWorkspace.mockImplementationOnce(() => new Promise(resolve => {
                finishRebuild = resolve;
            }));

            const rebuild = indexManager.buildIndex();
            await flushPromises();
            await indexManager.removeFile(vscode.Uri.file('/deleted.sql'));

            finishRebuild([
                createMockAnalysis('/deleted.sql', [{ name: 'deleted_table' }]),
                createMockAnalysis('/keep.sql', [{ name: 'keep_table' }]),
            ]);
            await rebuild;

            expect(indexManager.getIndex()?.files.has('/deleted.sql')).toBe(false);
            expect(indexManager.getIndex()?.fileCount).toBe(1);
            expect(indexManager.findDefinition('deleted_table')).toBeUndefined();
            expect(indexManager.findDefinition('keep_table')).toBeDefined();
        });

        it('preserves last-known-good dependencies on a transient read failure during a full rebuild', async () => {
            const original = createMockAnalysis(
                '/orders.sql',
                [{ name: 'orders' }],
                [{ tableName: 'customers' }]
            );
            mockScanner.analyzeWorkspace.mockResolvedValueOnce([original]);
            await indexManager.buildIndex();

            mockScanner.analyzeWorkspace.mockResolvedValueOnce([{
                filePath: '/orders.sql',
                fileName: 'orders.sql',
                lastModified: MOCK_MTIME + 1,
                contentHash: '',
                definitions: [],
                references: [],
                parseError: 'Provider unavailable',
                readError: 'Provider unavailable',
            }]);
            await indexManager.buildIndex();

            expect(indexManager.findDefinition('orders')).toBeDefined();
            expect(indexManager.findReferences('customers')).toHaveLength(1);
            expect(indexManager.getIndex()?.files.get('/orders.sql')).toMatchObject({
                parseError: 'Provider unavailable',
                readError: 'Provider unavailable',
            });
        });

        it('does not replace a complete index with partial results from a cancelled rebuild', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValueOnce([
                createMockAnalysis('/orders.sql', [{ name: 'orders' }]),
            ]);
            const originalIndex = await indexManager.buildIndex();
            const token = { isCancellationRequested: false };
            mockScanner.analyzeWorkspace.mockImplementationOnce(async () => {
                token.isCancellationRequested = true;
                return [];
            });

            const result = await indexManager.buildIndex(undefined, token);

            expect(result).toBe(originalIndex);
            expect(indexManager.findDefinition('orders')).toBeDefined();
        });
    });

    // =========================================================================
    // Index Query Tests
    // =========================================================================

    describe('getIndex / hasIndex', () => {
        it('should return null before building', () => {
            expect(indexManager.getIndex()).toBeNull();
            expect(indexManager.hasIndex()).toBe(false);
        });

        it('should return index after building', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/test.sql', [{ name: 'users' }])
            ]);

            await indexManager.buildIndex();

            expect(indexManager.getIndex()).not.toBeNull();
            expect(indexManager.hasIndex()).toBe(true);
        });

        it('should return false for empty index', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            await indexManager.buildIndex();

            // Index exists but has no files
            expect(indexManager.hasIndex()).toBe(false);
        });
    });

    // =========================================================================
    // Find Definition Tests
    // =========================================================================

    describe('findDefinition', () => {
        beforeEach(async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/schema.sql', [
                    { name: 'users', type: 'table', schema: 'public' },
                    { name: 'orders', type: 'table' },
                    { name: 'user_view', type: 'view' }
                ])
            ]);
            await indexManager.buildIndex();
        });

        it('should find definition by name', () => {
            const def = indexManager.findDefinition('orders');

            expect(def).toBeDefined();
            expect(def?.name).toBe('orders');
            expect(def?.type).toBe('table');
        });

        it('should find definition by qualified name', () => {
            const def = indexManager.findDefinition('users', 'public');

            expect(def).toBeDefined();
            expect(def?.name).toBe('users');
            expect(def?.schema).toBe('public');
        });

        it('should return undefined for non-existent table', () => {
            const def = indexManager.findDefinition('nonexistent');

            expect(def).toBeUndefined();
        });

        it('should be case-insensitive', () => {
            const def = indexManager.findDefinition('ORDERS');

            expect(def).toBeDefined();
            expect(def?.name).toBe('orders');
        });

        it('indexes quoted case and catalog-schema identities independently', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/quoted.sql', [
                    { name: 'Users', type: 'table', nameQuoted: true },
                    { name: 'users', type: 'table', nameQuoted: true },
                    {
                        name: 'orders',
                        type: 'table',
                        catalog: 'db1',
                        schema: 'sales',
                        catalogQuoted: true,
                        schemaQuoted: true,
                        nameQuoted: true,
                    },
                    {
                        name: 'orders',
                        type: 'table',
                        catalog: 'db1',
                        schema: 'finance',
                        catalogQuoted: true,
                        schemaQuoted: true,
                        nameQuoted: true,
                    },
                ])
            ]);

            await indexManager.buildIndex();

            expect(indexManager.getDefinedTables()).toEqual(expect.arrayContaining([
                'Users',
                'users',
                'db1.sales.orders',
                'db1.finance.orders',
            ]));
            expect(indexManager.findDefinition('Users', undefined, { nameQuoted: true })?.name).toBe('Users');
            expect(indexManager.findDefinition('users', undefined, { nameQuoted: true })?.name).toBe('users');
            expect(indexManager.findDefinition('orders', 'sales', {
                catalog: 'db1',
                catalogQuoted: true,
                schemaQuoted: true,
                nameQuoted: true,
            })?.schema).toBe('sales');
            expect(indexManager.findDefinition('orders', 'finance', {
                catalog: 'db1',
                catalogQuoted: true,
                schemaQuoted: true,
                nameQuoted: true,
            })?.schema).toBe('finance');
        });

        it('should return undefined when no index exists', () => {
            const emptyManager = new IndexManager(mockContext as vscode.ExtensionContext);
            const def = emptyManager.findDefinition('users');

            expect(def).toBeUndefined();
            emptyManager.dispose();
        });
    });

    // =========================================================================
    // Find References Tests
    // =========================================================================

    describe('findReferences', () => {
        beforeEach(async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/queries.sql', [], [
                    { tableName: 'users', referenceType: 'select', lineNumber: 10 },
                    { tableName: 'users', referenceType: 'join', lineNumber: 15 },
                    { tableName: 'orders', referenceType: 'select', lineNumber: 20 }
                ]),
                createMockAnalysis('/reports.sql', [], [
                    { tableName: 'users', referenceType: 'select', lineNumber: 5 }
                ])
            ]);
            await indexManager.buildIndex();
        });

        it('should find all references to a table', () => {
            const refs = indexManager.findReferences('users');

            expect(refs).toHaveLength(3);
            expect(refs.every(r => r.tableName === 'users')).toBe(true);
        });

        it('should return empty array for unreferenced table', () => {
            const refs = indexManager.findReferences('nonexistent');

            expect(refs).toHaveLength(0);
        });

        it('should be case-insensitive', () => {
            const refs = indexManager.findReferences('USERS');

            expect(refs).toHaveLength(3);
        });

        it('should return empty array when no index exists', () => {
            const emptyManager = new IndexManager(mockContext as vscode.ExtensionContext);
            const refs = emptyManager.findReferences('users');

            expect(refs).toHaveLength(0);
            emptyManager.dispose();
        });
    });

    // =========================================================================
    // External References Tests
    // =========================================================================

    describe('getExternalReferences', () => {
        beforeEach(async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/file.sql',
                    [{ name: 'local_table' }],  // Definition
                    [
                        { tableName: 'local_table' },   // Internal ref
                        { tableName: 'external_table' } // External ref
                    ]
                )
            ]);
            await indexManager.buildIndex();
        });

        it('should return only external references', () => {
            const refs = indexManager.getExternalReferences('/file.sql');

            expect(refs).toHaveLength(1);
            expect(refs[0].tableName).toBe('external_table');
        });

        it('should return empty for non-existent file', () => {
            const refs = indexManager.getExternalReferences('/nonexistent.sql');

            expect(refs).toHaveLength(0);
        });
    });

    // =========================================================================
    // Dependent Files Tests
    // =========================================================================

    describe('getDependentFiles', () => {
        beforeEach(async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/file1.sql', [], [{ tableName: 'users' }]),
                createMockAnalysis('/file2.sql', [], [{ tableName: 'users' }]),
                createMockAnalysis('/file3.sql', [], [{ tableName: 'orders' }])
            ]);
            await indexManager.buildIndex();
        });

        it('should return files that reference a table', () => {
            const files = indexManager.getDependentFiles('users');

            expect(files).toHaveLength(2);
            expect(files).toContain('/file1.sql');
            expect(files).toContain('/file2.sql');
        });

        it('should return empty for unreferenced table', () => {
            const files = indexManager.getDependentFiles('nonexistent');

            expect(files).toHaveLength(0);
        });
    });

    // =========================================================================
    // Table List Tests
    // =========================================================================

    describe('getDefinedTables / getReferencedTables', () => {
        beforeEach(async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/schema.sql', [
                    { name: 'users' },
                    { name: 'orders' }
                ]),
                createMockAnalysis('/queries.sql', [], [
                    { tableName: 'users' },
                    { tableName: 'external_api' }
                ])
            ]);
            await indexManager.buildIndex();
        });

        it('should return all defined table names', () => {
            const tables = indexManager.getDefinedTables();

            expect(tables).toHaveLength(2);
            expect(tables).toContain('users');
            expect(tables).toContain('orders');
        });

        it('should return all referenced table names', () => {
            const tables = indexManager.getReferencedTables();

            expect(tables).toHaveLength(2);
            expect(tables).toContain('users');
            expect(tables).toContain('external_api');
        });
    });

    // =========================================================================
    // Missing/Orphaned Definitions Tests
    // =========================================================================

    describe('getMissingDefinitions / getOrphanedDefinitions', () => {
        beforeEach(async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/schema.sql', [
                    { name: 'users' },
                    { name: 'orphaned_table' }  // Never referenced
                ]),
                createMockAnalysis('/queries.sql', [], [
                    { tableName: 'users' },
                    { tableName: 'missing_table' }  // Never defined
                ])
            ]);
            await indexManager.buildIndex();
        });

        it('should return tables that are referenced but not defined', () => {
            const missing = indexManager.getMissingDefinitions();

            expect(missing).toContain('missing_table');
            expect(missing).not.toContain('users');
        });

        it('should return tables that are defined but never referenced', () => {
            const orphaned = indexManager.getOrphanedDefinitions();

            expect(orphaned).toContain('orphaned_table');
            expect(orphaned).not.toContain('users');
        });
    });

    // =========================================================================
    // File Update Tests
    // =========================================================================

    describe('updateFile', () => {
        it('should build index if none exists', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            await indexManager.updateFile(vscode.Uri.file('/test.sql'));

            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
        });

        it('should update existing file in index', async () => {
            // Initial build
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/test.sql', [{ name: 'old_table' }])
            ]);
            await indexManager.buildIndex();

            // Update with new content (different hash triggers update)
            const newAnalysis = createMockAnalysis('/test.sql', [{ name: 'new_table' }]);
            newAnalysis.contentHash = 'different-hash'; // Must be different to trigger update
            mockScanner.analyzeFile.mockResolvedValue(newAnalysis);

            await indexManager.updateFile(vscode.Uri.file('/test.sql'));

            // Should have new definition
            expect(indexManager.findDefinition('new_table')).toBeDefined();
            // Old definition should be gone
            expect(indexManager.findDefinition('old_table')).toBeUndefined();
        });

        it('preserves the last-known-good analysis when an incremental read fails', async () => {
            const original = createMockAnalysis(
                '/test.sql',
                [{ name: 'orders' }],
                [{ tableName: 'customers' }]
            );
            mockScanner.analyzeWorkspace.mockResolvedValue([original]);
            await indexManager.buildIndex();

            mockScanner.analyzeFile.mockResolvedValue({
                filePath: '/test.sql',
                fileName: 'test.sql',
                lastModified: MOCK_MTIME + 1,
                contentHash: '',
                definitions: [],
                references: [],
                parseError: 'EIO: transient read failure',
                readError: 'EIO: transient read failure'
            });

            await indexManager.updateFile(vscode.Uri.file('/test.sql'));

            expect(indexManager.findDefinition('orders')).toBeDefined();
            expect(indexManager.findReferences('customers')).toHaveLength(1);
            expect(indexManager.getIndex()?.fileHashes.get('/test.sql')).toBe(original.contentHash);
            expect(indexManager.getIndex()?.files.get('/test.sql')).toMatchObject({
                parseError: 'EIO: transient read failure',
                readError: 'EIO: transient read failure'
            });
        });

        it('removes an indexed file when analysis reports FileNotFound', async () => {
            const original = createMockAnalysis('/test.sql', [{ name: 'orders' }]);
            mockScanner.analyzeWorkspace.mockResolvedValue([original]);
            await indexManager.buildIndex();
            mockScanner.analyzeFile.mockResolvedValue({
                filePath: '/test.sql',
                fileName: 'test.sql',
                lastModified: MOCK_MTIME + 1,
                contentHash: '',
                definitions: [],
                references: [],
                parseError: 'File not found',
                readError: 'File not found',
                readErrorCode: 'FileNotFound',
            });

            await indexManager.updateFile(vscode.Uri.file('/test.sql'));

            expect(indexManager.findDefinition('orders')).toBeUndefined();
            expect(indexManager.getIndex()?.files.has('/test.sql')).toBe(false);
        });

        it('clears a preserved read error after recovery even when content is unchanged', async () => {
            const original = createMockAnalysis('/test.sql', [{ name: 'orders' }]);
            mockScanner.analyzeWorkspace.mockResolvedValue([original]);
            await indexManager.buildIndex();

            mockScanner.analyzeFile.mockResolvedValueOnce({
                filePath: '/test.sql',
                fileName: 'test.sql',
                lastModified: MOCK_MTIME + 1,
                contentHash: '',
                definitions: [],
                references: [],
                parseError: 'Permission denied',
                readError: 'Permission denied'
            });
            await indexManager.updateFile(vscode.Uri.file('/test.sql'));

            mockScanner.analyzeFile.mockResolvedValueOnce(original);
            await indexManager.updateFile(vscode.Uri.file('/test.sql'));

            expect(indexManager.findDefinition('orders')).toBeDefined();
            expect(indexManager.getIndex()?.files.get('/test.sql')?.parseError).toBeUndefined();
            expect(indexManager.getIndex()?.files.get('/test.sql')?.readError).toBeUndefined();
        });

        it('should skip update if content hash unchanged', async () => {
            const analysis = createMockAnalysis('/test.sql', [{ name: 'users' }]);

            mockScanner.analyzeWorkspace.mockResolvedValue([analysis]);
            await indexManager.buildIndex();

            // Same hash = no change
            mockScanner.analyzeFile.mockResolvedValue(analysis);

            const callback = jest.fn();
            indexManager.setOnIndexUpdated(callback);
            callback.mockClear(); // Clear call from buildIndex

            await indexManager.updateFile(vscode.Uri.file('/test.sql'));

            // Callback should NOT be called since nothing changed
            expect(callback).not.toHaveBeenCalled();
        });

        it('should notify listeners on update', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/test.sql', [], [], )
            ]);
            await indexManager.buildIndex();

            // Change content hash to trigger update
            mockScanner.analyzeFile.mockResolvedValue({
                ...createMockAnalysis('/test.sql'),
                contentHash: 'new-hash'
            });

            const callback = jest.fn();
            indexManager.setOnIndexUpdated(callback);

            await indexManager.updateFile(vscode.Uri.file('/test.sql'));

            expect(callback).toHaveBeenCalled();
        });

        it('coalesces rapid updateFile persists via debounce', async () => {
            jest.useFakeTimers();
            try {
                mockScanner.analyzeWorkspace.mockResolvedValue([
                    createMockAnalysis('/test.sql', [{ name: 'seed_table' }])
                ]);
                await indexManager.buildIndex();

                const workspaceUpdate = mockContext.workspaceState.update as unknown as jest.Mock;
                workspaceUpdate.mockClear();

                const update1 = createMockAnalysis('/test.sql', [{ name: 'users_v1' }]);
                update1.contentHash = 'hash-v1';
                const update2 = createMockAnalysis('/test.sql', [{ name: 'users_v2' }]);
                update2.contentHash = 'hash-v2';
                mockScanner.analyzeFile
                    .mockResolvedValueOnce(update1)
                    .mockResolvedValueOnce(update2);

                await indexManager.updateFile(vscode.Uri.file('/test.sql'));
                await indexManager.updateFile(vscode.Uri.file('/test.sql'));

                expect(workspaceUpdate).not.toHaveBeenCalled();

                jest.advanceTimersByTime(999);
                expect(workspaceUpdate).not.toHaveBeenCalled();

                jest.advanceTimersByTime(1);
                await Promise.resolve();
                expect(workspaceUpdate).toHaveBeenCalledTimes(1);
            } finally {
                jest.useRealTimers();
            }
        });

        it('flushes pending debounced persist via flushPersist()', async () => {
            jest.useFakeTimers();
            try {
                mockScanner.analyzeWorkspace.mockResolvedValue([
                    createMockAnalysis('/test.sql', [{ name: 'seed_table' }])
                ]);
                await indexManager.buildIndex();

                const workspaceUpdate = mockContext.workspaceState.update as unknown as jest.Mock;
                workspaceUpdate.mockClear();

                const update = createMockAnalysis('/test.sql', [{ name: 'users_after_dispose' }]);
                update.contentHash = 'hash-dispose';
                mockScanner.analyzeFile.mockResolvedValue(update);

                await indexManager.updateFile(vscode.Uri.file('/test.sql'));
                expect(workspaceUpdate).not.toHaveBeenCalled();

                // flushPersist should clear the timer and persist immediately
                await indexManager.flushPersist();
                expect(workspaceUpdate).toHaveBeenCalledTimes(1);

                indexManager.dispose();

                // Prevent double-dispose in afterEach for this test.
                indexManager = new IndexManager(mockContext as vscode.ExtensionContext, 'MySQL');
            } finally {
                jest.useRealTimers();
            }
        });
    });

    // =========================================================================
    // File Remove Tests
    // =========================================================================

    describe('removeFile', () => {
        beforeEach(async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/keep.sql', [{ name: 'keep_table' }]),
                createMockAnalysis('/remove.sql', [{ name: 'remove_table' }])
            ]);
            await indexManager.buildIndex();
        });

        it('should remove file from index', async () => {
            await indexManager.removeFile(vscode.Uri.file('/remove.sql'));

            expect(indexManager.findDefinition('remove_table')).toBeUndefined();
            expect(indexManager.findDefinition('keep_table')).toBeDefined();
        });

        it('should update file count', async () => {
            await indexManager.removeFile(vscode.Uri.file('/remove.sql'));

            expect(indexManager.getIndex()?.fileCount).toBe(1);
        });

        it('should notify listeners on remove', async () => {
            const callback = jest.fn();
            indexManager.setOnIndexUpdated(callback);

            await indexManager.removeFile(vscode.Uri.file('/remove.sql'));

            expect(callback).toHaveBeenCalled();
        });

        it('should handle removing non-existent file', async () => {
            // Should not throw
            await indexManager.removeFile(vscode.Uri.file('/nonexistent.sql'));

            // Index unchanged
            expect(indexManager.getIndex()?.fileCount).toBe(2);
        });

        it('should do nothing if no index exists', async () => {
            const emptyManager = new IndexManager(mockContext as vscode.ExtensionContext);

            // Should not throw
            await emptyManager.removeFile(vscode.Uri.file('/test.sql'));

            emptyManager.dispose();
        });
    });

    // =========================================================================
    // Cache Tests
    // =========================================================================

    describe('caching', () => {
        it('restores an index larger than workspace state from extension storage without parsing again', async () => {
            const disk = new Map<string, Uint8Array>();
            const storagePrefix = mockContext.storageUri!.toString();
            (vscode.workspace.fs.writeFile as jest.Mock).mockImplementation(async (uri: vscode.Uri, data: Uint8Array) => {
                disk.set(uri.toString(), data);
            });
            (vscode.workspace.fs.rename as jest.Mock).mockImplementation(async (from: vscode.Uri, to: vscode.Uri) => {
                disk.set(to.toString(), disk.get(from.toString())!);
                disk.delete(from.toString());
            });
            (vscode.workspace.fs.readFile as jest.Mock).mockImplementation(async (uri: vscode.Uri) => {
                return uri.toString().startsWith(storagePrefix) ? disk.get(uri.toString())! : new Uint8Array();
            });
            const analysis = createMockAnalysis('/large-cache.sql', [{ name: 'cached_table' }]);
            mockScanner.findSqlFiles.mockResolvedValue([vscode.Uri.file(analysis.filePath)]);
            analysis.parseError = 'x'.repeat(4 * 1024 * 1024);
            mockScanner.getFileCount.mockResolvedValue(1);
            mockScanner.analyzeWorkspace.mockResolvedValue([analysis]);
            await indexManager.buildIndex();
            expect(mockContext.workspaceState.get<{ disk?: boolean }>('sqlWorkspaceIndex')?.disk).toBe(true);
            expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();

            const restored = new IndexManager(mockContext as vscode.ExtensionContext, 'MySQL');
            mockScanner.analyzeWorkspace.mockClear();
            try {
                const result = await restored.initialize(0);
                expect(result.cacheState).toBe('valid');
                expect(restored.findDefinition('cached_table')).toBeDefined();
                expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
            } finally {
                restored.dispose();
            }
        });

        it('treats a corrupt disk cache as missing without installing a partial index', async () => {
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                version: 17, identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                disk: true, lastUpdated: Date.now(), fileCount: 1,
                filesArray: [], fileHashesArray: [], definitionArray: [], referenceArray: [],
            });
            mockScanner.getFileCount.mockResolvedValue(1);
            (vscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(Buffer.from('broken gzip'));
            const result = await indexManager.initialize(0);
            expect(result.cacheState).toBe('missing');
            expect(result.hasValidIndex).toBe(false);
            expect(indexManager.getIndex()).toBeNull();
        });

        it('keeps a later cache clear authoritative when a queued disk write fails', async () => {
            const analysis = createMockAnalysis('/large-cache.sql', [{ name: 'cached_table' }]);
            analysis.parseError = 'x'.repeat(4 * 1024 * 1024);
            mockScanner.analyzeWorkspace.mockResolvedValue([analysis]);
            let failWrite!: (error: Error) => void;
            let started!: () => void;
            const writing = new Promise<void>(resolve => { started = resolve; });
            (vscode.workspace.fs.writeFile as jest.Mock).mockImplementationOnce(() => {
                started();
                return new Promise<void>((_resolve, reject) => { failWrite = reject; });
            });
            const build = indexManager.buildIndex();
            await writing;
            const clear = indexManager.clearCache();
            failWrite(new Error('Disk full'));
            await Promise.all([build, clear]);
            expect(mockContext.workspaceState.get('sqlWorkspaceIndex')).toBeUndefined();
            expect(indexManager.getIndex()).toBeNull();
            expect(vscode.window.showWarningMessage).toHaveBeenCalled();
        });

        it('rejects a cached index when dialect changes during filesystem validation', async () => {
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [['/cached.sql', createMockAnalysis('/cached.sql', [{ name: 'old_table' }])]],
                fileHashesArray: [['/cached.sql', hashSql('')]],
                definitionArray: [['old_table', [{ name: 'old_table', type: 'table', filePath: '/cached.sql', lineNumber: 1, columns: [] }]]],
                referenceArray: [],
            });
            mockScanner.getFileCount.mockResolvedValue(1);
            let completeValidation!: (current: boolean) => void;
            jest.spyOn(indexManager as any, 'isCachedIndexCurrent').mockImplementation(() => new Promise<boolean>(resolve => {
                completeValidation = resolve;
            }));

            const initialization = indexManager.initialize(0);
            await flushPromises();
            indexManager.setDialect('PostgreSQL');
            completeValidation(true);

            const result = await initialization;
            expect(result.cacheState).toBe('identity-mismatch');
            expect(result.hasValidIndex).toBe(false);
            expect(indexManager.findDefinition('old_table')).toBeUndefined();
        });

        it('should load cached index on initialize', async () => {
            // Pre-populate cache. The identity must match computeCacheIdentity()
            // for this manager (schema 5, no scope, MySQL dialect, no extra
            // extensions) or the cache is rejected as belonging to a different
            // scope/dialect/config.
            const cachedIndex = {
                version: 17, // Must match INDEX_VERSION
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [['/cached.sql', createMockAnalysis('/cached.sql', [{ name: 'cached_table' }])]],
                fileHashesArray: [['/cached.sql', hashSql('')]],
                definitionArray: [['cached_table', [{ name: 'cached_table', type: 'table', filePath: '/cached.sql', lineNumber: 1, columns: [] }]]],
                referenceArray: []
            };

            // Manually set workspace state (simulating previous session)
            await mockContext.workspaceState.update('sqlWorkspaceIndex', cachedIndex);

            // Disable auto-indexing for this test; a valid cache should still be reused.
            mockScanner.getFileCount.mockResolvedValue(1);

            await indexManager.initialize(0);

            // Should have loaded from cache
            expect(indexManager.findDefinition('cached_table')).toBeDefined();
            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
        });

        it('reuses a cache containing an unchanged intentionally oversized file', async () => {
            const oversizedSize = 15 * 1024 * 1024;
            const oversizedAnalysis: FileAnalysis = {
                ...createMockAnalysis('/large.sql'),
                lastModified: MOCK_MTIME,
                contentHash: '',
                fileSize: oversizedSize,
                parseError: 'File too large',
                skippedReason: 'tooLarge',
            };
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [['/large.sql', oversizedAnalysis]],
                fileHashesArray: [['/large.sql', '']],
                definitionArray: [],
                referenceArray: [],
            });
            mockScanner.getFileCount.mockResolvedValue(1);
            (vscode.workspace.fs.stat as jest.Mock).mockResolvedValue({
                type: 1,
                ctime: MOCK_MTIME,
                mtime: MOCK_MTIME,
                size: oversizedSize,
            });

            const result = await indexManager.initialize(0);

            expect(result.cacheState).toBe('valid');
            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
            expect(vscode.workspace.fs.readFile).not.toHaveBeenCalled();
        });

        it('validates a preserved read-error cache entry using its last-known-good hash', async () => {
            const preservedAnalysis: FileAnalysis = {
                ...createMockAnalysis('/preserved.sql', [{ name: 'orders' }]),
                parseError: 'Provider unavailable',
                readError: 'Provider unavailable',
            };
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [['/preserved.sql', preservedAnalysis]],
                fileHashesArray: [['/preserved.sql', preservedAnalysis.contentHash]],
                definitionArray: [['orders', preservedAnalysis.definitions]],
                referenceArray: [],
            });
            mockScanner.getFileCount.mockResolvedValue(1);
            (vscode.workspace.fs.stat as jest.Mock).mockRejectedValueOnce(
                Object.assign(new Error('Provider unavailable'), { code: 'Unavailable' })
            );

            const result = await indexManager.initialize(0);

            expect(result.cacheState).toBe('valid');
            expect(indexManager.findDefinition('orders')).toBeDefined();
            expect(indexManager.getIndex()?.files.get('/preserved.sql')?.readError).toBe('Provider unavailable');
            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
            expect(vscode.workspace.fs.readFile).not.toHaveBeenCalled();
        });

        it('rejects a preserved-error cache entry when the file is now missing', async () => {
            const preservedAnalysis: FileAnalysis = {
                ...createMockAnalysis('/deleted.sql', [{ name: 'orders' }]),
                parseError: 'Provider unavailable',
                readError: 'Provider unavailable',
            };
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [['/deleted.sql', preservedAnalysis]],
                fileHashesArray: [['/deleted.sql', preservedAnalysis.contentHash]],
                definitionArray: [['orders', preservedAnalysis.definitions]],
                referenceArray: [],
            });
            mockScanner.getFileCount.mockResolvedValue(1);
            mockScanner.analyzeWorkspace.mockResolvedValue([]);
            (vscode.workspace.fs.stat as jest.Mock).mockRejectedValueOnce(
                Object.assign(new Error('File not found'), { code: 'FileNotFound' })
            );

            const result = await indexManager.initialize(0);

            expect(result.cacheState).toBe('stale');
            expect(indexManager.findDefinition('orders')).toBeUndefined();
        });

        it('should ignore cache when a cached file changed while the extension was offline', async () => {
            const cachedIndex = {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [['/cached.sql', createMockAnalysis('/cached.sql', [{ name: 'cached_table' }])]],
                fileHashesArray: [['/cached.sql', 'old-content-hash']],
                definitionArray: [['cached_table', [{ name: 'cached_table', type: 'table', filePath: '/cached.sql', lineNumber: 1, columns: [] }]]],
                referenceArray: []
            };

            await mockContext.workspaceState.update('sqlWorkspaceIndex', cachedIndex);
            mockScanner.getFileCount.mockResolvedValue(1);
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/cached.sql', [{ name: 'fresh_table' }])
            ]);
            (vscode.workspace.fs.stat as jest.Mock).mockResolvedValue({
                type: 1,
                ctime: MOCK_MTIME,
                mtime: MOCK_MTIME + 1,
                size: 21
            });
            (vscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(
                new TextEncoder().encode('CREATE TABLE fresh_table (id INT);')
            );

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('stale');
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
            expect(indexManager.findDefinition('cached_table')).toBeUndefined();
            expect(indexManager.findDefinition('fresh_table')).toBeDefined();
        });

        it('should ignore cache when content changed but the file mtime was preserved', async () => {
            const cachedSql = 'CREATE TABLE cached_table (id INT);';
            const currentSql = 'CREATE TABLE fresh_table (id INT);';
            const cachedHash = hashSql(cachedSql);
            const cachedAnalysis = {
                ...createMockAnalysis('/cached.sql', [{ name: 'cached_table' }]),
                contentHash: cachedHash
            };
            const cachedIndex = {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [['/cached.sql', cachedAnalysis]],
                fileHashesArray: [['/cached.sql', cachedHash]],
                definitionArray: [['cached_table', [{ name: 'cached_table', type: 'table', filePath: '/cached.sql', lineNumber: 1, columns: [] }]]],
                referenceArray: []
            };

            await mockContext.workspaceState.update('sqlWorkspaceIndex', cachedIndex);
            mockScanner.getFileCount.mockResolvedValue(1);
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/cached.sql', [{ name: 'fresh_table' }])
            ]);
            (vscode.workspace.fs.stat as jest.Mock).mockResolvedValue({
                type: 1,
                ctime: MOCK_MTIME,
                mtime: MOCK_MTIME,
                size: currentSql.length
            });
            (vscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(
                new TextEncoder().encode(currentSql)
            );

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('stale');
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
            expect(indexManager.findDefinition('cached_table')).toBeUndefined();
            expect(indexManager.findDefinition('fresh_table')).toBeDefined();
        });

        it('should ignore cache when the workspace file count changed while offline', async () => {
            const cachedIndex = {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [['/cached.sql', createMockAnalysis('/cached.sql', [{ name: 'cached_table' }])]],
                fileHashesArray: [['/cached.sql', 'hash-/cached.sql']],
                definitionArray: [['cached_table', [{ name: 'cached_table', type: 'table', filePath: '/cached.sql', lineNumber: 1, columns: [] }]]],
                referenceArray: []
            };

            await mockContext.workspaceState.update('sqlWorkspaceIndex', cachedIndex);
            mockScanner.getFileCount.mockResolvedValue(2);
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/cached.sql', [{ name: 'cached_table' }]),
                createMockAnalysis('/added.sql', [{ name: 'added_table' }])
            ]);

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('stale');
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
            expect(indexManager.findDefinition('added_table')).toBeDefined();
        });

        it('should keep cache when only the mtime changed but the content hash still matches', async () => {
            const sql = 'CREATE TABLE cached_table (id INT);';
            const contentHash = hashSql(sql);
            const cachedAnalysis = {
                ...createMockAnalysis('/cached.sql', [{ name: 'cached_table' }]),
                contentHash
            };
            const cachedIndex = {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [['/cached.sql', cachedAnalysis]],
                fileHashesArray: [['/cached.sql', contentHash]],
                definitionArray: [['cached_table', [{ name: 'cached_table', type: 'table', filePath: '/cached.sql', lineNumber: 1, columns: [] }]]],
                referenceArray: []
            };

            await mockContext.workspaceState.update('sqlWorkspaceIndex', cachedIndex);
            mockScanner.getFileCount.mockResolvedValue(1);
            (vscode.workspace.fs.stat as jest.Mock).mockResolvedValue({
                type: 1,
                ctime: MOCK_MTIME,
                mtime: MOCK_MTIME + 1,
                size: sql.length
            });
            (vscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(new TextEncoder().encode(sql));

            const result = await indexManager.initialize(0);

            expect(result.cacheState).toBe('valid');
            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
            expect(indexManager.findDefinition('cached_table')).toBeDefined();
        });

        it('bounds concurrent content verification while validating a cache', async () => {
            const fileCount = 9;
            const emptyHash = hashSql('');
            const filesArray: [string, FileAnalysis][] = Array.from({ length: fileCount }, (_, index) => {
                const filePath = `/cached-${index}.sql`;
                return [filePath, createMockAnalysis(filePath)];
            });
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount,
                filesArray,
                fileHashesArray: filesArray.map(([filePath]) => [filePath, emptyHash]),
                definitionArray: [],
                referenceArray: []
            });
            mockScanner.getFileCount.mockResolvedValue(fileCount);

            let activeReads = 0;
            let peakReads = 0;
            (vscode.workspace.fs.readFile as jest.Mock).mockImplementation(async () => {
                activeReads++;
                peakReads = Math.max(peakReads, activeReads);
                await new Promise<void>(resolve => setImmediate(resolve));
                activeReads--;
                return new Uint8Array();
            });

            const result = await indexManager.initialize(0);

            expect(result.cacheState).toBe('valid');
            expect(vscode.workspace.fs.readFile).toHaveBeenCalledTimes(fileCount);
            expect(peakReads).toBeLessThanOrEqual(4);
        });

        it('should ignore cache with wrong version', async () => {
            const oldCache = {
                version: 1, // Old version
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [],
                fileHashesArray: [],
                definitionArray: [],
                referenceArray: []
            };

            await mockContext.workspaceState.update('sqlWorkspaceIndex', oldCache);
            mockScanner.getFileCount.mockResolvedValue(5);
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            await indexManager.initialize();

            // Should rebuild, not use old cache
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
        });

        it('should ignore cache built for a different identity (scope/dialect/config)', async () => {
            // Same schema version but an identity that does not match this manager
            // (e.g. a cache built for a different dialect). It must not be reused.
            const foreignCache = {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'PostgreSQL', extensions: [] }),
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [],
                fileHashesArray: [],
                definitionArray: [],
                referenceArray: []
            };

            await mockContext.workspaceState.update('sqlWorkspaceIndex', foreignCache);
            mockScanner.getFileCount.mockResolvedValue(5);
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            await indexManager.initialize();

            // Should rebuild, not serve a cache from a different identity
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
        });

        it('should reject a persisted cache when the workspace scope changes', async () => {
            const scopeA = vscode.Uri.file('/workspace/scope-a');
            const scopeB = vscode.Uri.file('/workspace/scope-b');
            const scopedManagerA = new IndexManager(
                mockContext as vscode.ExtensionContext,
                'MySQL',
                scopeA
            );
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/workspace/scope-a/cached.sql', [{ name: 'cached_table' }])
            ]);
            await scopedManagerA.buildIndex();
            scopedManagerA.dispose();

            mockScanner.analyzeWorkspace.mockClear();
            mockScanner.analyzeWorkspace.mockResolvedValue([]);
            mockScanner.getFileCount.mockResolvedValue(5);

            const scopedManagerB = new IndexManager(
                mockContext as vscode.ExtensionContext,
                'MySQL',
                scopeB
            );
            await scopedManagerB.initialize();

            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
            expect(scopedManagerB.findDefinition('cached_table')).toBeUndefined();
            scopedManagerB.dispose();
        });

        it('should reject a persisted cache when additional file extensions change', async () => {
            __setMockConfig('sqlCrack', {
                additionalFileExtensions: ['hql']
            });
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/workspace/cached.hql', [{ name: 'cached_table' }])
            ]);
            await indexManager.buildIndex();

            mockScanner.analyzeWorkspace.mockClear();
            mockScanner.analyzeWorkspace.mockResolvedValue([]);
            mockScanner.getFileCount.mockResolvedValue(5);
            __setMockConfig('sqlCrack', {
                additionalFileExtensions: ['bteq']
            });

            const reloadedManager = new IndexManager(mockContext as vscode.ExtensionContext, 'MySQL');
            await reloadedManager.initialize();

            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
            expect(reloadedManager.findDefinition('cached_table')).toBeUndefined();
            reloadedManager.dispose();
        });

        it('should reuse a cache when extension configuration is semantically equivalent', async () => {
            __setMockConfig('sqlCrack', {
                additionalFileExtensions: [' .HQL ', 'BTEQ']
            });
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/workspace/cached.hql', [{ name: 'cached_table' }])
            ]);
            await indexManager.buildIndex();

            mockScanner.analyzeWorkspace.mockClear();
            mockScanner.getFileCount.mockResolvedValue(1);
            __setMockConfig('sqlCrack', {
                additionalFileExtensions: ['bteq', 'hql']
            });

            const reloadedManager = new IndexManager(mockContext as vscode.ExtensionContext, 'MySQL');
            await reloadedManager.initialize(0);

            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
            expect(reloadedManager.findDefinition('cached_table')).toBeDefined();
            reloadedManager.dispose();
        });

        it('should ignore cache missing an identity fingerprint', async () => {
            // Caches persisted before identity tracking have no identity field and
            // must be rebuilt rather than served against an unknown scope/dialect.
            const legacyCache = {
                version: 17,
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [],
                fileHashesArray: [],
                definitionArray: [],
                referenceArray: []
            };

            await mockContext.workspaceState.update('sqlWorkspaceIndex', legacyCache);
            mockScanner.getFileCount.mockResolvedValue(5);
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            await indexManager.initialize();

            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
        });

        it('should ignore expired cache', async () => {
            const expiredCache = {
                version: 17,
                lastUpdated: Date.now() - (25 * 60 * 60 * 1000), // 25 hours ago (default TTL is 24h)
                fileCount: 1,
                filesArray: [],
                fileHashesArray: [],
                definitionArray: [],
                referenceArray: []
            };

            await mockContext.workspaceState.update('sqlWorkspaceIndex', expiredCache);
            mockScanner.getFileCount.mockResolvedValue(5);
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            await indexManager.initialize();

            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
        });


        it('should disable caching when TTL is 0', async () => {
            __setMockConfig('sqlCrack.advanced', {
                cacheTTLHours: 0
            });

            const cache = {
                version: 17,
                lastUpdated: Date.now(),
                fileCount: 1,
                filesArray: [],
                fileHashesArray: [],
                definitionArray: [],
                referenceArray: []
            };

            await mockContext.workspaceState.update('sqlWorkspaceIndex', cache);
            mockScanner.getFileCount.mockResolvedValue(5);
            mockScanner.analyzeWorkspace.mockResolvedValue([]);

            await indexManager.initialize();

            expect(mockScanner.analyzeWorkspace).toHaveBeenCalled();
        });

        // Defect PR1 (2026-11-30 deep dive): the index holds SQL text and is never
        // read back with TTL 0, so writing it stores that text for nothing.
        it('does not store SQL text when caching is turned off (TTL = 0)', async () => {
            __setMockConfig('sqlCrack.advanced', { cacheTTLHours: 0 });
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/secret.sql', [{ name: 'private_accounts' }])
            ]);

            await indexManager.buildIndex();
            await indexManager.flushPersist();

            expect(JSON.stringify(__getWorkspaceState()['sqlWorkspaceIndex'] ?? null)).not.toContain('private_accounts');
        });

        it('should clear cache manually', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/test.sql', [{ name: 'users' }])
            ]);
            await indexManager.buildIndex();

            expect(indexManager.hasIndex()).toBe(true);

            await indexManager.clearCache();

            expect(indexManager.getIndex()).toBeNull();
            expect(__getWorkspaceState()['sqlWorkspaceIndex']).toBeUndefined();
        });
    });

    // =========================================================================
    // Cache State Distinction Tests
    // =========================================================================

    describe('cache state distinction', () => {
        const validCache = () => ({
            version: 17,
            identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
            lastUpdated: Date.now(),
            fileCount: 1,
            filesArray: [['/cached.sql', createMockAnalysis('/cached.sql', [{ name: 'cached_table' }])]],
            fileHashesArray: [['/cached.sql', hashSql('')]],
            definitionArray: [['cached_table', [{ name: 'cached_table', type: 'table', filePath: '/cached.sql', lineNumber: 1, columns: [] }]]],
            referenceArray: []
        });

        it('reports a valid cache and a usable index without rebuilding', async () => {
            await mockContext.workspaceState.update('sqlWorkspaceIndex', validCache());
            mockScanner.getFileCount.mockResolvedValue(1);

            const result = await indexManager.initialize(0);

            expect(result.cacheState).toBe('valid');
            expect(result.hasValidIndex).toBe(true);
            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
        });

        it('reports a missing cache when none is stored', async () => {
            mockScanner.getFileCount.mockResolvedValue(100);

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('missing');
            expect(result.hasValidIndex).toBe(false);
        });

        it.each([1, 7, 12, 13])('reports version-mismatch for old cache version %s', async version => {
            await mockContext.workspaceState.update('sqlWorkspaceIndex', { ...validCache(), version });
            mockScanner.getFileCount.mockResolvedValue(100);

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('version-mismatch');
            expect(result.hasValidIndex).toBe(false);
        });

        it('reports identity-mismatch for a different dialect/scope/config', async () => {
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                ...validCache(),
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'PostgreSQL', extensions: [] }),
            });
            mockScanner.getFileCount.mockResolvedValue(100);

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('identity-mismatch');
            expect(result.hasValidIndex).toBe(false);
        });

        it('reports stale for a cache past its TTL', async () => {
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                ...validCache(),
                lastUpdated: Date.now() - (25 * 60 * 60 * 1000),
            });
            mockScanner.getFileCount.mockResolvedValue(100);

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('stale');
            expect(result.hasValidIndex).toBe(false);
        });

        it('reports disabled when caching is turned off (TTL = 0)', async () => {
            __setMockConfig('sqlCrack.advanced', { cacheTTLHours: 0 });
            await mockContext.workspaceState.update('sqlWorkspaceIndex', validCache());
            mockScanner.getFileCount.mockResolvedValue(100);

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('disabled');
            expect(result.hasValidIndex).toBe(false);
        });

        it('persists an oversized marker and reports oversized on next load', async () => {
            // Manually store an oversized marker (as persistIndex would on overflow).
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                oversized: true,
                lastUpdated: Date.now(),
                fileCount: 9999,
                filesArray: [],
                fileHashesArray: [],
                definitionArray: [],
                referenceArray: []
            });
            mockScanner.getFileCount.mockResolvedValue(100);

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('oversized');
            expect(result.hasValidIndex).toBe(false);
            // Oversized marker carries no payload, so no usable index is produced.
            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
        });

        it('reports an expired oversized marker as oversized rather than stale', async () => {
            await mockContext.workspaceState.update('sqlWorkspaceIndex', {
                version: 17,
                identity: JSON.stringify({ schema: 17, scope: '<workspace>', dialect: 'MySQL', extensions: [] }),
                oversized: true,
                lastUpdated: Date.now() - (25 * 60 * 60 * 1000),
                fileCount: 9999,
                filesArray: [],
                fileHashesArray: [],
                definitionArray: [],
                referenceArray: []
            });
            mockScanner.getFileCount.mockResolvedValue(100);

            const result = await indexManager.initialize();

            expect(result.cacheState).toBe('oversized');
            expect(result.hasValidIndex).toBe(false);
        });
    });

    // =========================================================================
    // File Watcher Tests
    // =========================================================================

    describe('file watcher', () => {
        const flushMicrotasks = async () => {
            for (let tick = 0; tick < 8; tick++) {
                await Promise.resolve();
            }
        };

        const flushWatcherDebounce = async () => {
            jest.advanceTimersByTime(1100);
            await flushMicrotasks();
        };

        beforeEach(() => {
            jest.useFakeTimers();
        });

        beforeEach(async () => {
            mockScanner.getFileCount.mockResolvedValue(5);
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/test.sql', [{ name: 'users' }])
            ]);
            await indexManager.initialize();
        });

        afterEach(() => {
            jest.runOnlyPendingTimers();
            jest.useRealTimers();
        });

        it('should trigger update on file change', async () => {
            const watcher = __getFileSystemWatcher();
            expect(watcher).not.toBeNull();

            mockScanner.analyzeFile.mockResolvedValue({
                ...createMockAnalysis('/test.sql', [{ name: 'updated_users' }]),
                contentHash: 'new-hash'
            });

            // Simulate file change
            watcher?.__triggerChange(vscode.Uri.file('/test.sql'));

            await flushWatcherDebounce();

            expect(mockScanner.analyzeFile).toHaveBeenCalled();
        });

        it('should trigger update on file create', async () => {
            const watcher = __getFileSystemWatcher();

            mockScanner.analyzeFile.mockResolvedValue(
                createMockAnalysis('/new.sql', [{ name: 'new_table' }])
            );

            watcher?.__triggerCreate(vscode.Uri.file('/new.sql'));

            await flushWatcherDebounce();

            expect(mockScanner.analyzeFile).toHaveBeenCalled();
        });

        it('tracks pending changes and clears the counter after queued updates are processed', async () => {
            const watcher = __getFileSystemWatcher();
            expect(indexManager.getChangesSinceIndex()).toBe(0);

            mockScanner.analyzeFile.mockResolvedValue({
                ...createMockAnalysis('/test.sql', [{ name: 'updated_users' }]),
                contentHash: 'updated-hash',
            });

            watcher?.__triggerChange(vscode.Uri.file('/test.sql'));
            expect(indexManager.getChangesSinceIndex()).toBe(1);

            await flushWatcherDebounce();
            expect(indexManager.getChangesSinceIndex()).toBe(0);
        });

        it('deduplicates queued updates for the same file when computing pending change count', async () => {
            const watcher = __getFileSystemWatcher();
            expect(indexManager.getChangesSinceIndex()).toBe(0);

            mockScanner.analyzeFile.mockResolvedValue({
                ...createMockAnalysis('/test.sql', [{ name: 'users' }]),
                contentHash: 'another-hash',
            });

            watcher?.__triggerChange(vscode.Uri.file('/test.sql'));
            watcher?.__triggerChange(vscode.Uri.file('/test.sql'));
            expect(indexManager.getChangesSinceIndex()).toBe(1);

            await flushWatcherDebounce();
            expect(indexManager.getChangesSinceIndex()).toBe(0);
        });

        it('notifies listeners once after a multi-file watcher queue drains', async () => {
            const watcher = __getFileSystemWatcher();
            const callback = jest.fn();
            indexManager.setOnIndexUpdated(callback);

            mockScanner.analyzeFile.mockImplementation(async (uri: vscode.Uri) => ({
                ...createMockAnalysis(uri.fsPath, [{ name: path.basename(uri.fsPath, '.sql') }]),
                contentHash: `changed-${uri.fsPath}`,
            }));

            watcher?.__triggerChange(vscode.Uri.file('/first.sql'));
            watcher?.__triggerChange(vscode.Uri.file('/second.sql'));
            await flushWatcherDebounce();
            await (indexManager as any)._queueProcessingPromise;

            expect(mockScanner.analyzeFile).toHaveBeenCalledTimes(2);
            expect(callback).toHaveBeenCalledTimes(1);
        });

        it('clears pending count even when file content hash is unchanged', async () => {
            const watcher = __getFileSystemWatcher();
            const unchanged = createMockAnalysis('/test.sql', [{ name: 'users' }]);
            mockScanner.analyzeFile.mockResolvedValue(unchanged);

            watcher?.__triggerChange(vscode.Uri.file('/test.sql'));
            expect(indexManager.getChangesSinceIndex()).toBe(1);

            await flushWatcherDebounce();
            expect(indexManager.getChangesSinceIndex()).toBe(0);
        });

        it('preserves indexed dependencies when the watcher preflight stat has a transient error', async () => {
            const watcher = __getFileSystemWatcher();
            (vscode.workspace.fs.stat as jest.Mock).mockRejectedValueOnce(
                Object.assign(new Error('Provider unavailable'), { code: 'Unavailable' })
            );
            mockScanner.analyzeFile.mockResolvedValue({
                filePath: '/test.sql',
                fileName: 'test.sql',
                lastModified: MOCK_MTIME + 1,
                contentHash: '',
                definitions: [],
                references: [],
                parseError: 'Provider unavailable',
                readError: 'Provider unavailable'
            });

            watcher?.__triggerChange(vscode.Uri.file('/test.sql'));
            await flushWatcherDebounce();

            expect(indexManager.findDefinition('users')).toBeDefined();
            expect(indexManager.getIndex()?.files.get('/test.sql')).toMatchObject({
                parseError: 'Provider unavailable',
                readError: 'Provider unavailable'
            });
            expect(indexManager.getChangesSinceIndex()).toBe(0);
        });

        it('removes a queued file only when preflight stat explicitly reports it missing', async () => {
            const watcher = __getFileSystemWatcher();
            (vscode.workspace.fs.stat as jest.Mock).mockRejectedValueOnce(
                Object.assign(new Error('File not found'), { code: 'FileNotFound' })
            );

            watcher?.__triggerChange(vscode.Uri.file('/test.sql'));
            await flushWatcherDebounce();

            expect(indexManager.findDefinition('users')).toBeUndefined();
            expect(mockScanner.analyzeFile).not.toHaveBeenCalled();
            expect(indexManager.getChangesSinceIndex()).toBe(0);
        });

        it('should remove file on delete', async () => {
            const watcher = __getFileSystemWatcher();

            // Add another file first
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/test.sql', [{ name: 'users' }]),
                createMockAnalysis('/delete.sql', [{ name: 'delete_table' }])
            ]);
            await indexManager.buildIndex();

            expect(indexManager.findDefinition('delete_table')).toBeDefined();

            // Simulate file deletion
            (vscode.workspace.fs.stat as jest.Mock).mockRejectedValueOnce(
                Object.assign(new Error('File not found'), { code: 'FileNotFound' })
            );
            watcher?.__triggerDelete(vscode.Uri.file('/delete.sql'));

            await flushWatcherDebounce();

            expect(indexManager.findDefinition('delete_table')).toBeUndefined();
            expect(indexManager.getChangesSinceIndex()).toBe(0);
        });

        it('should ignore updates from excluded directories', async () => {
            const watcher = __getFileSystemWatcher();

            watcher?.__triggerChange(vscode.Uri.file('/workspace/node_modules/ignored.sql'));
            watcher?.__triggerCreate(vscode.Uri.file('/workspace/dist/generated.sql'));

            await flushWatcherDebounce();

            expect(mockScanner.analyzeFile).not.toHaveBeenCalled();
        });

        it('should ignore deletes from excluded directories', async () => {
            const watcher = __getFileSystemWatcher();
            const removeSpy = jest.spyOn(indexManager, 'removeFile');

            watcher?.__triggerDelete(vscode.Uri.file('/workspace/.git/ignored.sql'));
            watcher?.__triggerDelete(vscode.Uri.file('/workspace/build/output.sql'));

            await flushMicrotasks();

            expect(removeSpy).not.toHaveBeenCalled();
        });

        it('should ignore updates from outside scopeUri', async () => {
            // Create a scoped IndexManager
            indexManager.dispose();
            const scopeUri = vscode.Uri.file('/workspace/subfolder');
            indexManager = new IndexManager(mockContext as vscode.ExtensionContext, 'MySQL', scopeUri);

            mockScanner.getFileCount.mockResolvedValue(3);
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/workspace/subfolder/q1.sql', [{ name: 'orders' }])
            ]);
            await indexManager.initialize();

            const watcher = __getFileSystemWatcher();

            // File outside scope — should be ignored
            watcher?.__triggerChange(vscode.Uri.file('/workspace/other_folder/query.sql'));

            await flushWatcherDebounce();

            // analyzeFile should NOT be called for the out-of-scope file
            // (it was called once during initialize for the in-scope file)
            expect(mockScanner.analyzeFile).not.toHaveBeenCalledWith(
                expect.objectContaining({ fsPath: '/workspace/other_folder/query.sql' })
            );
        });

        it('should reject sibling folder paths that share a scope prefix', async () => {
            indexManager.dispose();
            const scopeUri = vscode.Uri.file('/workspace/subfolder');
            indexManager = new IndexManager(mockContext as vscode.ExtensionContext, 'MySQL', scopeUri);

            mockScanner.getFileCount.mockResolvedValue(3);
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/workspace/subfolder/q1.sql', [{ name: 'orders' }])
            ]);
            await indexManager.initialize();

            const watcher = __getFileSystemWatcher();
            watcher?.__triggerChange(vscode.Uri.file('/workspace/subfolder_backup/query.sql'));

            await flushWatcherDebounce();

            expect(mockScanner.analyzeFile).not.toHaveBeenCalledWith(
                expect.objectContaining({ fsPath: '/workspace/subfolder_backup/query.sql' })
            );
        });

        it('should rebuild index when additional extensions configuration changes and dispose old watcher listeners', async () => {
            indexManager.dispose();
            jest.clearAllMocks();

            type ConfigChangeHandler = (event: { affectsConfiguration: (key: string) => boolean }) => void;
            let configChangeHandler: ConfigChangeHandler | undefined;
            class ControlledWatcher {
                private changeHandler: ((uri: vscode.Uri) => void) | null = null;
                private createHandler: ((uri: vscode.Uri) => void) | null = null;
                private deleteHandler: ((uri: vscode.Uri) => void) | null = null;
                readonly changeDisposable = { dispose: jest.fn(() => { this.changeHandler = null; }) };
                readonly createDisposable = { dispose: jest.fn(() => { this.createHandler = null; }) };
                readonly deleteDisposable = { dispose: jest.fn(() => { this.deleteHandler = null; }) };
                readonly dispose = jest.fn();

                readonly onDidChange = jest.fn((handler: (uri: vscode.Uri) => void) => {
                    this.changeHandler = handler;
                    return this.changeDisposable;
                });

                readonly onDidCreate = jest.fn((handler: (uri: vscode.Uri) => void) => {
                    this.createHandler = handler;
                    return this.createDisposable;
                });

                readonly onDidDelete = jest.fn((handler: (uri: vscode.Uri) => void) => {
                    this.deleteHandler = handler;
                    return this.deleteDisposable;
                });

                triggerChange(uri: vscode.Uri): void {
                    this.changeHandler?.(uri);
                }

                triggerCreate(uri: vscode.Uri): void {
                    this.createHandler?.(uri);
                }

                triggerDelete(uri: vscode.Uri): void {
                    this.deleteHandler?.(uri);
                }
            }

            const watchers: ControlledWatcher[] = [];
            (vscode.workspace.createFileSystemWatcher as jest.Mock).mockImplementation(() => {
                const watcher = new ControlledWatcher();
                watchers.push(watcher);
                return watcher;
            });
            (vscode.workspace.onDidChangeConfiguration as jest.Mock).mockImplementation((handler: ConfigChangeHandler) => {
                configChangeHandler = handler;
                return { dispose: jest.fn() };
            });

            mockScanner.getFileCount.mockResolvedValue(100); // avoid auto-index on initialize
            mockScanner.analyzeWorkspace.mockResolvedValue([]);
            mockScanner.analyzeFile.mockResolvedValue(
                createMockAnalysis('/fresh.sql', [{ name: 'fresh_table' }])
            );
            indexManager = new IndexManager(mockContext as vscode.ExtensionContext, 'MySQL');
            await indexManager.initialize();

            expect(mockScanner.analyzeWorkspace).not.toHaveBeenCalled();
            expect(watchers).toHaveLength(0);

            await indexManager.buildIndex();
            expect(watchers).toHaveLength(1);
            mockScanner.analyzeWorkspace.mockClear();

            __setMockConfig('sqlCrack', { additionalFileExtensions: ['hql'] });
            if (!configChangeHandler) {
                throw new Error('Expected configuration change handler to be registered');
            }
            configChangeHandler({
                affectsConfiguration: (key: string) => key === 'sqlCrack.additionalFileExtensions',
            });

            jest.advanceTimersByTime(0);
            await flushMicrotasks();

            expect(watchers).toHaveLength(2);
            expect(watchers[0].dispose).toHaveBeenCalled();
            expect(watchers[0].changeDisposable.dispose).toHaveBeenCalled();
            expect(watchers[0].createDisposable.dispose).toHaveBeenCalled();
            expect(watchers[0].deleteDisposable.dispose).toHaveBeenCalled();

            watchers[0].triggerChange(vscode.Uri.file('/stale.sql'));
            watchers[1].triggerChange(vscode.Uri.file('/fresh.sql'));
            await flushWatcherDebounce();

            expect(vscode.workspace.createFileSystemWatcher).toHaveBeenLastCalledWith('**/*.{sql,hql}');
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalledTimes(1);
            expect(mockScanner.analyzeFile).toHaveBeenCalledTimes(1);
            expect(mockScanner.analyzeFile).toHaveBeenCalledWith(
                expect.objectContaining({ fsPath: '/fresh.sql' })
            );
        });
    });

    // =========================================================================
    // Dialect Tests
    // =========================================================================

    describe('setDialect', () => {
        it('should no-op when dialect is unchanged', async () => {
            const buildSpy = jest.spyOn(indexManager, 'buildIndex');

            indexManager.setDialect('MySQL');
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(mockScanner.setDialect).not.toHaveBeenCalled();
            expect(buildSpy).not.toHaveBeenCalled();
        });

        it('should update scanner dialect', () => {
            indexManager.setDialect('PostgreSQL');

            expect(mockScanner.setDialect).toHaveBeenCalledWith('PostgreSQL');
        });

        it('should clear and rebuild index when dialect changes', async () => {
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/users.sql', [{ name: 'users' }]),
            ]);
            await indexManager.buildIndex();
            expect(indexManager.findDefinition('users')).toBeDefined();

            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/orders.sql', [{ name: 'orders' }]),
            ]);

            const clearSpy = jest.spyOn(indexManager, 'clearCache');
            const buildSpy = jest.spyOn(indexManager, 'buildIndex');

            indexManager.setDialect('PostgreSQL');
            await new Promise(resolve => setTimeout(resolve, 0));
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(mockScanner.setDialect).toHaveBeenCalledWith('PostgreSQL');
            expect(clearSpy).toHaveBeenCalled();
            expect(buildSpy).toHaveBeenCalled();
            expect(indexManager.findDefinition('users')).toBeUndefined();
            expect(indexManager.findDefinition('orders')).toBeDefined();
        });

        it('coalesces rapid dialect changes into one rebuild for the latest dialect', async () => {
            // Dialect rebuilds only apply once indexing has been authorized.
            mockScanner.analyzeWorkspace.mockResolvedValueOnce([
                createMockAnalysis('/users.sql', [{ name: 'users' }]),
            ]);
            await indexManager.buildIndex();
            mockScanner.analyzeWorkspace.mockResolvedValue([
                createMockAnalysis('/snowflake.sql', [{ name: 'snow_orders' }]),
            ]);

            indexManager.setDialect('PostgreSQL');
            indexManager.setDialect('Snowflake');

            await flushPromises();
            await flushPromises();

            expect(mockScanner.setDialect).toHaveBeenNthCalledWith(1, 'PostgreSQL');
            expect(mockScanner.setDialect).toHaveBeenNthCalledWith(2, 'Snowflake');
            expect(mockScanner.analyzeWorkspace).toHaveBeenCalledTimes(2);
            expect(indexManager.findDefinition('snow_orders')).toBeDefined();
        });

        it('runs at most one follow-up rebuild after an in-flight build when dialect changes rapidly', async () => {
            let resolveInitialBuild!: (analyses: FileAnalysis[]) => void;
            const initialBuildPromise = new Promise<FileAnalysis[]>((resolve) => {
                resolveInitialBuild = resolve;
            });

            mockScanner.analyzeWorkspace
                .mockImplementationOnce(() => initialBuildPromise)
                .mockResolvedValueOnce([
                    createMockAnalysis('/snowflake.sql', [{ name: 'snow_orders' }]),
                ]);

            const firstBuild = indexManager.buildIndex();

            indexManager.setDialect('PostgreSQL');
            indexManager.setDialect('Snowflake');

            resolveInitialBuild([
                createMockAnalysis('/users.sql', [{ name: 'users' }]),
            ]);

            await firstBuild;
            await flushPromises();
            await flushPromises();

            expect(mockScanner.analyzeWorkspace).toHaveBeenCalledTimes(2);
            expect(indexManager.findDefinition('users')).toBeUndefined();
            expect(indexManager.findDefinition('snow_orders')).toBeDefined();
        });
    });

    // =========================================================================
    // Dispose Tests
    // =========================================================================

    describe('dispose', () => {
        it('should dispose file watcher', async () => {
            mockScanner.getFileCount.mockResolvedValue(5);
            mockScanner.analyzeWorkspace.mockResolvedValue([]);
            await indexManager.initialize();

            const watcher = __getFileSystemWatcher();

            indexManager.dispose();

            expect(watcher?.dispose).toHaveBeenCalled();
        });

        it('should handle dispose without initialization', () => {
            // Should not throw
            indexManager.dispose();
        });
    });
});
