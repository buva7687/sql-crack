jest.mock('../../../src/workspace/analysisClient', () => require('../../__mocks__/workspaceAnalysisClient'));
/**
 * Phase 1 Regression Tests — Review Bugs & Security Fixes
 *
 * Tests for:
 * 1. Edge attribute consistency (renderWorkspaceGraphSvg must use data-source/data-target)
 * 2. HTML escaping in clientScripts.ts lineage rendering
 * 3. File watcher respecting custom extensions
 * 4. Concurrency guard on buildIndex()
 */

import * as path from 'path';
import * as vscode from 'vscode';
import { IndexManager } from '../../../src/workspace/indexManager';
import { WorkspaceScanner } from '../../../src/workspace/scanner';
import { FileAnalysis, SchemaDefinition, TableReference } from '../../../src/workspace/types';
import {
    createMockExtensionContext,
    __resetStorage,
    __setMockConfig,
    __resetMockConfig,
    __getFileSystemWatcher,
    ExtensionContext
} from '../../__mocks__/vscode';
import { renderWorkspaceGraphSvg } from '../../../src/workspace/panel/graphSvg';
import { escapeHtmlText } from '../../../src/workspace/panel/text';
import { getWebviewScript } from '../../../src/workspace/ui/clientScripts';

jest.mock('vscode');
jest.mock('../../../src/workspace/scanner');

// =========================================================================
// 1. Edge Attribute Consistency
// =========================================================================

describe('Edge attribute consistency (active workspace graph SVG)', () => {
    // Migrated from the removed generateGraphBody() to the production renderer
    // renderWorkspaceGraphSvg(), which is what the workspace panel actually uses.
    const buildGraph = (nodes: any[], edges: any[]) => ({
        nodes: nodes.map(n => ({ width: 160, height: 60, ...n })),
        edges: edges.map(e => ({ id: `${e.source}->${e.target}`, referenceType: 'select', count: 1, tables: [], references: [], ...e })),
        stats: { orphanedDefinitions: [], missingDefinitions: [] },
    }) as any;

    it('should render edges with data-source and data-target (not data-source-id)', () => {
        const html = renderWorkspaceGraphSvg({
            graph: buildGraph(
                [
                    { id: 'node1', label: 'users', type: 'table', filePath: '/a.sql', x: 0, y: 0 },
                    { id: 'node2', label: 'orders', type: 'table', filePath: '/b.sql', x: 100, y: 100 },
                ],
                [{ source: 'node1', target: 'node2' }],
            ),
            isDarkTheme: false,
            escapeHtml: escapeHtmlText,
        });

        // Should use data-source and data-target (matching clientScripts.ts reads)
        expect(html).toContain('data-source="node1"');
        expect(html).toContain('data-target="node2"');
        // Should NOT use data-source-id / data-target-id
        expect(html).not.toContain('data-source-id=');
        expect(html).not.toContain('data-target-id=');
    });

    it('should HTML-escape edge source and target IDs', () => {
        const html = renderWorkspaceGraphSvg({
            graph: buildGraph(
                [
                    { id: '<script>alert(1)</script>', label: 'evil', type: 'table', filePath: '/a.sql', x: 0, y: 0 },
                    { id: 'node2', label: 'safe', type: 'table', filePath: '/b.sql', x: 100, y: 100 },
                ],
                [{ source: '<script>alert(1)</script>', target: 'node2' }],
            ),
            isDarkTheme: false,
            escapeHtml: escapeHtmlText,
        });

        expect(html).toContain('data-source="&lt;script&gt;alert(1)&lt;/script&gt;"');
        expect(html).not.toContain('data-source="<script>');
    });
});

// =========================================================================
// 2. HTML Escaping in Lineage Result Rendering
// =========================================================================

describe('HTML escaping in clientScripts.ts', () => {
    it('should include escapeHtmlSafe function in the generated script', () => {
        const script = getWebviewScript({
            nonce: 'test-nonce',
            graphData: '{"nodes":[]}',
            searchFilterQuery: ''
        });

        // The escapeHtmlSafe function should be defined in the script output
        expect(script).toContain('function escapeHtmlSafe(text)');
        expect(script).toContain('.replace(/&/g');
        expect(script).toContain('.replace(/</g');
        expect(script).toContain('.replace(/>/g');
    });

    it('should use escapeHtmlSafe for lineage result node names', () => {
        const script = getWebviewScript({
            nonce: 'test-nonce',
            graphData: '{"nodes":[]}',
            searchFilterQuery: ''
        });

        // The lineage result rendering should escape n.name, n.type, and n.filePath
        expect(script).toContain('escapeHtmlSafe(n.name)');
        expect(script).toContain('escapeHtmlSafe(n.type)');
        expect(script).toContain('escapeHtmlSafe(n.filePath');
    });

    it('should use escapeHtmlSafe for error messages', () => {
        const script = getWebviewScript({
            nonce: 'test-nonce',
            graphData: '{"nodes":[]}',
            searchFilterQuery: ''
        });

        // Error messages should be escaped before being inserted into alert cards
        expect(script).toContain('const safeMessage = escapeHtml(message || \'\')');
        expect(script).toContain('showWorkspaceAlert(lineageContent, message.data.error, message.data.reason, \'Lineage graph unavailable\');');
    });

    it('should NOT have unescaped n.name or n.type in lineage result HTML', () => {
        const script = getWebviewScript({
            nonce: 'test-nonce',
            graphData: '{"nodes":[]}',
            searchFilterQuery: ''
        });

        // These raw patterns should not appear in the lineage rendering section
        // (The regex checks for the specific unescaped pattern in the HTML concat)
        const sectionStart = script.indexOf("case 'upstreamResult'");
        expect(sectionStart).toBeGreaterThan(-1);
        const lineageSection = script.substring(sectionStart, script.indexOf("case 'impactResult'"));
        expect(lineageSection).toContain('escapeHtmlSafe(n.name)');

        // Raw n.name/n.type in HTML concat should not exist
        expect(lineageSection).not.toMatch(/\+ n\.name \+ '</);
        expect(lineageSection).not.toMatch(/\+ n\.type \+ /);
    });

    it('should use CSS.escape when restoring selected graph node selector', () => {
        const script = getWebviewScript({
            nonce: 'test-nonce',
            graphData: '{"nodes":[]}',
            searchFilterQuery: ''
        });

        expect(script).toContain("typeof CSS !== 'undefined' && typeof CSS.escape === 'function'");
        expect(script).toContain('CSS.escape(graphState.selectedNodeId)');
    });

    it('should compute search match count from query-only graph search', () => {
        const script = getWebviewScript({
            nonce: 'test-nonce',
            graphData: '{"nodes":[]}',
            searchFilterQuery: ''
        });

        expect(script).not.toContain('const normalizedTypeFilter = Array.isArray(typeFilter) ? typeFilter[0] : typeFilter;');
        expect(script).toContain('function getSearchMatchNodes(query)');
        expect(script).toContain("const matched = searchMatchNodeIds.length;");
    });
});

// =========================================================================
// 3. File Watcher Custom Extensions
// =========================================================================

describe('File watcher custom extensions', () => {
    let indexManager: IndexManager;
    let mockContext: ExtensionContext;
    let mockScanner: jest.Mocked<WorkspaceScanner>;

    const createMockAnalysis = (filePath: string, definitions: Partial<SchemaDefinition>[] = []): FileAnalysis => ({
        filePath,
        fileName: path.basename(filePath),
        lastModified: Date.now(),
        contentHash: `hash-${filePath}`,
        definitions: definitions.map(d => ({
            name: d.name || 'unknown',
            type: d.type || 'table',
            filePath: d.filePath || filePath,
            lineNumber: d.lineNumber || 1,
            schema: d.schema,
            columns: d.columns || []
        })) as SchemaDefinition[],
        references: [] as TableReference[]
    });

    beforeEach(() => {
        jest.clearAllMocks();
        __resetStorage();
        __resetMockConfig();

        mockContext = createMockExtensionContext();
        mockScanner = {
            getFileCount: jest.fn().mockResolvedValue(0),
            analyzeWorkspace: jest.fn().mockResolvedValue([]),
            analyzeFile: jest.fn().mockResolvedValue(createMockAnalysis('/test.sql')),
            dispose: jest.fn(),
            setDialect: jest.fn(),
            getDialect: jest.fn().mockReturnValue('MySQL'),
            findSqlFiles: jest.fn(async () => Array.from({ length: await mockScanner.getFileCount() },
                (_, index) => vscode.Uri.file(`/audit/file-${index}.sql`)))
        } as unknown as jest.Mocked<WorkspaceScanner>;

        (WorkspaceScanner as jest.MockedClass<typeof WorkspaceScanner>)
            .mockImplementation(() => mockScanner);
    });

    afterEach(() => {
        indexManager?.dispose();
    });

    it('should use default **/*.sql glob when no additional extensions', async () => {
        indexManager = new IndexManager(mockContext as vscode.ExtensionContext);
        mockScanner.getFileCount.mockResolvedValue(5);
        mockScanner.analyzeWorkspace.mockResolvedValue([]);

        await indexManager.initialize();

        expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith('**/*.sql');
    });

    it('should include additional extensions in watcher glob', async () => {
        __setMockConfig('sqlCrack', {
            additionalFileExtensions: ['.hql', 'bteq', '.tpt']
        });

        indexManager = new IndexManager(mockContext as vscode.ExtensionContext);
        mockScanner.getFileCount.mockResolvedValue(5);
        mockScanner.analyzeWorkspace.mockResolvedValue([]);

        await indexManager.initialize();

        expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith(
            '**/*.{sql,hql,bteq,tpt}'
        );
    });

    it('should register config change listener for extension updates', async () => {
        indexManager = new IndexManager(mockContext as vscode.ExtensionContext);
        mockScanner.getFileCount.mockResolvedValue(5);
        mockScanner.analyzeWorkspace.mockResolvedValue([]);

        await indexManager.initialize();

        expect(vscode.workspace.onDidChangeConfiguration).toHaveBeenCalled();
    });

    it('should dispose config listener on dispose', async () => {
        indexManager = new IndexManager(mockContext as vscode.ExtensionContext);
        mockScanner.getFileCount.mockResolvedValue(5);
        mockScanner.analyzeWorkspace.mockResolvedValue([]);

        await indexManager.initialize();

        // Dispose should not throw
        indexManager.dispose();
    });
});

// =========================================================================
// 4. Concurrency Guard on buildIndex()
// =========================================================================

describe('buildIndex concurrency guard', () => {
    let indexManager: IndexManager;
    let mockContext: ExtensionContext;
    let mockScanner: jest.Mocked<WorkspaceScanner>;
    let analyzeCallCount: number;

    const createMockAnalysis = (filePath: string): FileAnalysis => ({
        filePath,
        fileName: path.basename(filePath),
        lastModified: Date.now(),
        contentHash: `hash-${filePath}`,
        definitions: [{ name: 'users', type: 'table' as const, filePath, lineNumber: 1, columns: [], sql: 'CREATE TABLE users' }] as SchemaDefinition[],
        references: [] as TableReference[]
    });

    beforeEach(() => {
        jest.clearAllMocks();
        __resetStorage();
        __resetMockConfig();
        analyzeCallCount = 0;

        mockContext = createMockExtensionContext();
        mockScanner = {
            getFileCount: jest.fn().mockResolvedValue(0),
            analyzeWorkspace: jest.fn().mockImplementation(async () => {
                analyzeCallCount++;
                // Simulate slow analysis
                await new Promise(resolve => setTimeout(resolve, 50));
                return [createMockAnalysis('/test.sql')];
            }),
            analyzeFile: jest.fn().mockResolvedValue(createMockAnalysis('/test.sql')),
            dispose: jest.fn(),
            setDialect: jest.fn(),
            getDialect: jest.fn().mockReturnValue('MySQL'),
            findSqlFiles: jest.fn(async () => Array.from({ length: await mockScanner.getFileCount() },
                (_, index) => vscode.Uri.file(`/audit/file-${index}.sql`)))
        } as unknown as jest.Mocked<WorkspaceScanner>;

        (WorkspaceScanner as jest.MockedClass<typeof WorkspaceScanner>)
            .mockImplementation(() => mockScanner);

        indexManager = new IndexManager(mockContext as vscode.ExtensionContext);
    });

    afterEach(() => {
        indexManager.dispose();
    });

    it('should return same promise for concurrent buildIndex calls', async () => {
        // Fire two builds concurrently
        const build1 = indexManager.buildIndex();
        const build2 = indexManager.buildIndex();

        const [result1, result2] = await Promise.all([build1, build2]);

        // Both should return the same index object
        expect(result1).toBe(result2);
        // Scanner should only be called once
        expect(analyzeCallCount).toBe(1);
    });

    it('should allow new build after previous completes', async () => {
        await indexManager.buildIndex();
        await indexManager.buildIndex();

        // Two separate builds should call scanner twice
        expect(analyzeCallCount).toBe(2);
    });

    it('should clear build promise even if build fails', async () => {
        mockScanner.analyzeWorkspace
            .mockRejectedValueOnce(new Error('scan failed'))
            .mockResolvedValueOnce([createMockAnalysis('/test.sql')]);

        // First build fails
        await expect(indexManager.buildIndex()).rejects.toThrow('scan failed');

        // Second build should work (promise cleared after failure)
        const result = await indexManager.buildIndex();
        expect(result).toBeDefined();
        expect(result.fileCount).toBe(1);
    });
});
