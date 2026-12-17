import { getExportDefaultUri } from '../../exportPaths';
// Message Handler - Handles all webview messages for workspace panel
// Extracted from workspacePanel.ts for modularity

import * as vscode from 'vscode';
import * as path from 'path';
import { realpath } from 'fs/promises';
import { SearchFilter, GraphMode, WorkspaceDependencyGraph } from '../types';
import { getQualifiedKey } from '../identifiers';
import {
    LineageGraph,
    FlowAnalyzer,
    ImpactAnalyzer,
    ImpactReport,
    ColumnLineageTracker
} from '../lineage';
import { TableExplorer } from '../ui/tableExplorer';
import { LineageView } from '../ui/lineageView';
import { ImpactView } from '../ui/impactView';
import { ViewMode } from '../ui/types';
import { logger } from '../../logger';
import { preparePortableWorkspaceExport } from '../exportPrivacy';
import type {
    WorkspaceWebviewMessage,
    WorkspaceHostMessage,
    WorkspaceUxMetricMetadata
} from '../../shared/messages';
import {
    attachWorkspaceRequestId,
    getWorkspaceRequestId,
    inferMissingDataReason,
} from './messageMetadata';
import { toImpactReportResult } from './impactPayload';
import {
    findSimilarTableNames,
    resolveLineageNodeId,
    resolveRequestedLineageNodeId,
} from './lineageNodeResolution';

/**
 * Context interface for message handler
 * Provides access to panel state and dependencies without direct coupling
 */
export interface MessageHandlerContext {
    // Webview panel
    panel: vscode.WebviewPanel;

    // State accessors
    getCurrentGraph: () => WorkspaceDependencyGraph | null;
    getCurrentView: () => ViewMode | 'graph' | 'issues';
    setCurrentView: (view: ViewMode | 'graph' | 'issues') => void;
    setCurrentSearchFilter: (filter: SearchFilter) => void;
    getCurrentGraphMode: () => GraphMode;
    setCurrentGraphMode: (mode: GraphMode) => void;

    // Lineage state accessors
    getLineageGraph: () => LineageGraph | null;
    getFlowAnalyzer: () => FlowAnalyzer | null;
    getImpactAnalyzer: () => ImpactAnalyzer | null;
    getColumnLineageTracker: () => ColumnLineageTracker | null;
    getCurrentImpactReport: () => ImpactReport | null;
    setCurrentImpactReport: (report: ImpactReport | null) => void;
    setLineageLegendVisible: (visible: boolean) => void;
    setLineageDetailNodeId: (nodeId: string | null) => void;
    setLineageDetailDirection: (direction: 'both' | 'upstream' | 'downstream') => void;
    setLineageDetailExpandedNodes: (nodes: string[]) => void;

    // UI generators
    getTableExplorer: () => TableExplorer;
    getLineageView: () => LineageView;
    getImpactView: () => ImpactView;
    getDefaultLineageDepth: () => number;

    // Theme state
    getIsDarkTheme: () => boolean;
    setIsDarkTheme: (dark: boolean) => void;

    // Rebuild state
    getHasPendingIndexChanges: () => boolean;

    // Callbacks
    renderCurrentView: () => void;
    getThemeCss: (isDark: boolean) => string;
    buildIndexWithProgress: () => Promise<void>;
    rebuildAndRenderGraph: () => Promise<void>;
    buildLineageGraph: () => Promise<void>;
    handleExport: (format: string) => Promise<void>;
    savePngToFile: (base64Data: string, suggestedFilename: string) => Promise<void>;
    trackUxEvent: (event: string, metadata?: WorkspaceUxMetricMetadata) => void;
}

/**
 * Message handler class for workspace panel webview messages
 */
function createEmptyLineageGraph(): LineageGraph {
    return {
        nodes: new Map(),
        edges: [],
        columnEdges: [],
        getUpstream: () => [],
        getDownstream: () => [],
        getColumnLineage: () => []
    };
}

// These commands replace the active content/root. Nested Impact analysis must
// leave its form request valid, so it uses a separate generation below.
const NAVIGATION_COMMANDS = new Set<WorkspaceWebviewMessage['command']>([
    'switchView', 'switchGraphMode', 'showInGraph', 'showFileTables', 'refresh',
    'switchToLineageView', 'switchToImpactView', 'getUpstream',
    'getDownstream', 'getLineageGraph', 'exploreTable',
]);

export class MessageHandler {
    private _context: MessageHandlerContext;
    private _disposed = false;
    private _navigationVersion = 0;
    private _impactVersion = 0;

    constructor(context: MessageHandlerContext) {
        this._context = context;
    }

    public markDisposed(): void {
        this._disposed = true;
    }

    private isCurrentNavigation(version: number): boolean {
        return !this._disposed && version === this._navigationVersion;
    }

    private resolveRequestedDepth(depth: unknown): number {
        const fallbackDepth = this._context.getDefaultLineageDepth();
        const numeric = Number(depth);
        if (!Number.isFinite(numeric)) {
            return fallbackDepth;
        }
        if (numeric === -1) {
            return -1;
        }
        const normalized = Math.floor(numeric);
        if (normalized < 1) {
            return fallbackDepth;
        }
        return Math.min(20, normalized);
    }

    private normalizePathForComparison(filePath: string): string {
        const normalized = path.resolve(filePath);
        return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    }

    private async resolveCanonicalPath(filePath: string): Promise<string | null> {
        try {
            const resolvedPath = await realpath(filePath);
            return this.normalizePathForComparison(resolvedPath);
        } catch {
            return null;
        }
    }

    private async isFilePathAllowed(filePath: string): Promise<boolean> {
        if (!filePath || filePath.trim().length === 0) {
            return false;
        }

        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            // Workspace panel is only available with workspace folders,
            // but keep behavior safe if state is unexpectedly unavailable.
            return false;
        }

        const candidate = await this.resolveCanonicalPath(filePath);
        if (!candidate) {
            return false;
        }

        const rootCandidates = await Promise.all(workspaceFolders.map(async (folder) => {
            const canonicalRoot = await this.resolveCanonicalPath(folder.uri.fsPath);
            return canonicalRoot || this.normalizePathForComparison(folder.uri.fsPath);
        }));

        return rootCandidates.some((root) => {
            // A drive or filesystem root (D:\ or /) already ends with a separator.
            const prefix = root.endsWith(path.sep) ? root : root + path.sep;
            return candidate === root || candidate.startsWith(prefix);
        });
    }

    /**
     * Main message router - dispatches messages to appropriate handlers
     */
    private postMessage(msg: WorkspaceHostMessage): void {
        if (this._disposed) {
            return;
        }
        this._context.panel.webview.postMessage(msg);
    }

    private postRequestMessage(msg: WorkspaceHostMessage, requestId?: number): void {
        this.postMessage(attachWorkspaceRequestId(msg, requestId));
    }

    public async handleMessage(message: WorkspaceWebviewMessage): Promise<void> {
        if (this._disposed) {
            return;
        }
        if (NAVIGATION_COMMANDS.has(message.command)) {
            this._navigationVersion++;
        }
        if (message.command === 'analyzeImpact') {
            this._impactVersion++;
        }
        try {
            switch (message.command) {
                case 'switchView':
                    this.handleSwitchView(message.view);
                    break;

                case 'refresh':
                    await this.handleRefresh();
                    break;

                case 'switchGraphMode':
                    await this.handleSwitchGraphMode(message.mode);
                    break;

                case 'search':
                    this.handleSearch(message.filter);
                    break;

                case 'clearSearch':
                    this.handleClearSearch();
                    break;

                case 'trackUxEvent':
                    this.handleTrackUxEvent(message.event, message.metadata);
                    break;

                case 'toggleTheme':
                    this.handleToggleTheme();
                    break;

                case 'export':
                    await this._context.handleExport(message.format);
                    break;

                case 'openFile':
                    await this.handleOpenFile(message.filePath);
                    break;

                case 'openFileAtLine':
                    await this.handleOpenFileAtLine(message.filePath, message.line);
                    break;

                case 'showInGraph':
                    this.handleShowInGraph(message.query, message.nodeType);
                    break;

                case 'showFileTables':
                    await this.handleShowFileTables(message.filePath);
                    break;

                case 'visualizeFile':
                    await this.handleVisualizeFile(message.filePath);
                    break;

                // ========== Lineage Commands ==========
                case 'switchToLineageView':
                    await this.handleSwitchToLineageView(getWorkspaceRequestId(message));
                    break;

                case 'switchToImpactView':
                    await this.handleSwitchToImpactView(message.resetForm === true, getWorkspaceRequestId(message));
                    break;

                case 'analyzeImpact':
                    await this.handleAnalyzeImpact(
                        message.type,
                        message.name,
                        message.tableName,
                        message.changeType,
                        message.nodeId,
                        getWorkspaceRequestId(message)
                    );
                    break;

                case 'exploreTable':
                    await this.handleExploreTable(message.tableName, message.nodeId, getWorkspaceRequestId(message));
                    break;

                case 'getUpstream':
                    await this.handleGetUpstream(
                        message.nodeId,
                        this.resolveRequestedDepth(message.depth),
                        message.nodeType,
                        message.filePath,
                        getWorkspaceRequestId(message)
                    );
                    break;

                case 'getDownstream':
                    await this.handleGetDownstream(
                        message.nodeId,
                        this.resolveRequestedDepth(message.depth),
                        message.nodeType,
                        message.filePath,
                        getWorkspaceRequestId(message)
                    );
                    break;

                // ========== Visual Lineage Graph Commands ==========
                case 'getLineageGraph':
                    await this.handleGetLineageGraph(
                        message.nodeId,
                        this.resolveRequestedDepth(message.depth),
                        message.direction || 'both',
                        message.expandedNodes,
                        message.nodeLabel,
                        message.nodeType,
                        getWorkspaceRequestId(message)
                    );
                    break;

                case 'expandNodeColumns':
                    await this.handleExpandNodeColumns(message.nodeId);
                    break;

                case 'collapseNodeColumns':
                    this.handleCollapseNodeColumns(message.nodeId);
                    break;

                case 'setLineageLegendVisibility':
                    this._context.setLineageLegendVisible(message.visible);
                    break;

                case 'selectColumn':
                    await this.handleSelectColumn(message.tableId, message.columnName, getWorkspaceRequestId(message));
                    break;

                case 'savePng':
                    await this._context.savePngToFile(message.data, message.filename);
                    break;

                case 'exportPngError':
                    vscode.window.showErrorMessage(message.error || 'PNG export failed.');
                    break;

                case 'exportNodeLineage':
                    await this.handleExportNodeLineage(
                        message.nodeId,
                        message.nodeLabel,
                        message.nodeType
                    );
                    break;

                default:
                    logger.warn(`Unknown message command: ${(message as { command: string }).command}`);
            }
        } catch (error) {
            const command = (message as { command?: string })?.command || 'unknown';
            logger.error(`[Workspace] Failed to handle message command "${command}"`, error);
        }
    }

    // ========== Basic View Commands ==========

    private handleSwitchView(view: ViewMode | 'graph' | 'issues'): void {
        const previousView = this._context.getCurrentView();
        this._context.setCurrentView(view);
        // Graph, lineage, and impact share one live webview document. Replacing
        // that document when the client returns to Graph discards its saved
        // zoom/pan state before restoreViewState can apply it. The standalone
        // Issues document still requires a host render in either direction.
        if (view !== 'graph' || previousView === 'issues') {
            this._context.renderCurrentView();
        }
    }

    private handleShowInGraph(query: string, nodeType?: 'table' | 'view' | 'external' | 'file'): void {
        const trimmedQuery = (query || '').trim();
        const previousView = this._context.getCurrentView();
        const filter: SearchFilter = {
            query: trimmedQuery,
            nodeTypes: undefined,
            useRegex: false,
            caseSensitive: false
        };

        this._context.setCurrentSearchFilter(filter);
        this._context.setCurrentView('graph');
        this._context.trackUxEvent('workspace_show_in_graph', {
            queryLength: trimmedQuery.length,
            nodeType: nodeType || 'unknown'
        });

        const graph = this._context.getCurrentGraph();
        if (graph && previousView !== 'issues') {
            this.postMessage({
                command: 'showInGraphResult',
                data: { query: trimmedQuery }
            });
            return;
        }
        this._context.renderCurrentView();
    }

    private async handleShowFileTables(filePath: string): Promise<void> {
        // Webview paths can originate from a remote/Windows extension host even
        // when tests or the UI process run on POSIX, so normalize both separators.
        const query = path.posix.basename((filePath || '').replace(/\\/g, '/')).trim();
        if (!query) {
            return;
        }

        const fromMode = this._context.getCurrentGraphMode();
        this._context.setCurrentGraphMode('tables');
        this._context.setCurrentSearchFilter({
            query,
            nodeTypes: undefined,
            useRegex: false,
            caseSensitive: false
        });
        this._context.setCurrentView('graph');
        this._context.trackUxEvent('graph_show_file_tables', { fromMode });
        await this._context.rebuildAndRenderGraph();
    }

    private async handleRefresh(): Promise<void> {
        await this._context.buildIndexWithProgress();
        await this._context.rebuildAndRenderGraph();
    }

    /**
     * Handle graph mode switch (Files/Tables).
     * Validates mode and rebuilds graph with new mode.
     * Ensures view stays on Graph tab (not Lineage/Tables/Impact).
     */
    private async handleSwitchGraphMode(mode: string): Promise<void> {
        const valid: GraphMode[] = ['files', 'tables'];
        const m = valid.includes(mode as GraphMode) ? (mode as GraphMode) : 'tables';
        this._context.setCurrentGraphMode(m);
        // Clear search filter — previous search terms may not apply to the new mode
        this._context.setCurrentSearchFilter({
            query: '',
            nodeTypes: undefined,
            useRegex: false,
            caseSensitive: false
        });
        // Ensure we're on Graph view when switching modes (not Lineage/Tables/Impact)
        this._context.setCurrentView('graph');
        await this._context.rebuildAndRenderGraph();
    }

    private handleSearch(filter: SearchFilter): void {
        this._context.setCurrentSearchFilter(filter);
    }

    private handleClearSearch(): void {
        const clearFilter: SearchFilter = {
            query: '',
            nodeTypes: undefined,
            useRegex: false,
            caseSensitive: false
        };
        this._context.setCurrentSearchFilter(clearFilter);
    }

    private handleTrackUxEvent(event: string, metadata?: WorkspaceUxMetricMetadata): void {
        if (typeof event !== 'string' || event.trim().length === 0) {
            return;
        }
        this._context.trackUxEvent(event, metadata);
    }

    private handleToggleTheme(): void {
        const currentTheme = this._context.getIsDarkTheme();
        const newDark = !currentTheme;
        this._context.setIsDarkTheme(newDark);
        // Send CSS swap to webview instead of full HTML rebuild to avoid flicker
        const css = this._context.getThemeCss(newDark);
        this.postMessage({ command: 'themeChanged', css, isDark: newDark });
    }

    // ========== File Operations ==========

    private async handleOpenFile(filePath: string): Promise<void> {
        try {
            if (!(await this.isFilePathAllowed(filePath))) {
                logger.warn(`Blocked openFile outside workspace: ${filePath}`);
                vscode.window.showWarningMessage('Blocked opening file outside workspace.');
                return;
            }
            const uri = vscode.Uri.file(filePath);
            const doc = await vscode.workspace.openTextDocument(uri);
            await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
        } catch (error) {
            vscode.window.showErrorMessage(`Could not open file: ${filePath}`);
        }
    }

    private async handleOpenFileAtLine(filePath: string, line: number): Promise<void> {
        try {
            if (!(await this.isFilePathAllowed(filePath))) {
                logger.warn(`Blocked openFileAtLine outside workspace: ${filePath}`);
                vscode.window.showWarningMessage('Blocked opening file outside workspace.');
                return;
            }
            const fileUri = vscode.Uri.file(filePath);
            const document = await vscode.workspace.openTextDocument(fileUri);
            const editor = await vscode.window.showTextDocument(document, vscode.ViewColumn.One);
            const safeLine = Number.isFinite(line) ? Math.max(0, Math.floor(line) - 1) : 0;
            const position = new vscode.Position(safeLine, 0);
            editor.selection = new vscode.Selection(position, position);
            editor.revealRange(
                new vscode.Range(position, position),
                vscode.TextEditorRevealType.InCenter
            );
        } catch (error) {
            vscode.window.showErrorMessage(`Could not open file: ${filePath}`);
        }
    }

    private async handleVisualizeFile(filePath: string): Promise<void> {
        try {
            if (!(await this.isFilePathAllowed(filePath))) {
                logger.warn(`Blocked visualizeFile outside workspace: ${filePath}`);
                vscode.window.showWarningMessage('Blocked opening file outside workspace.');
                return;
            }
            const uri = vscode.Uri.file(filePath);
            const doc = await vscode.workspace.openTextDocument(uri);
            await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
            await vscode.commands.executeCommand('sql-crack.visualize');
        } catch (error) {
            vscode.window.showErrorMessage(`Could not visualize file: ${filePath}`);
        }
    }

    // ========== Lineage View Switching ==========

    private async handleSwitchToLineageView(requestId?: number): Promise<void> {
        this._context.setCurrentView('lineage');
        // Switching to overview clears detail state
        this._context.setLineageDetailNodeId(null);
        const navigationVersion = this._navigationVersion;
        await this._context.buildLineageGraph();
        if (!this.isCurrentNavigation(navigationVersion)) { return; }

        const lineageGraph = this._context.getLineageGraph();
        const graph = lineageGraph || createEmptyLineageGraph();
        const html = this._context.getLineageView().generateLineageSearchView(graph, {
            depth: this._context.getDefaultLineageDepth()
        });

        this.postRequestMessage({
            command: 'lineageOverviewResult',
            data: { html }
        }, requestId);
    }

    private async handleSwitchToImpactView(resetForm: boolean, requestId?: number): Promise<void> {
        this._context.setCurrentView('impact');
        this._context.setLineageDetailNodeId(null);
        if (resetForm) {
            this._context.setCurrentImpactReport(null);
        }
        const navigationVersion = this._navigationVersion;
        await this._context.buildLineageGraph();
        if (!this.isCurrentNavigation(navigationVersion)) { return; }

        const currentImpactReport = resetForm ? null : this._context.getCurrentImpactReport();
        if (currentImpactReport) {
            this.postRequestMessage({
                command: 'impactResult',
                data: {
                    report: toImpactReportResult(currentImpactReport),
                    html: this._context.getImpactView().generateImpactReport(currentImpactReport)
                }
            }, requestId);
            return;
        }

        const lineageGraph = this._context.getLineageGraph();
        if (lineageGraph) {
            const html = this._context.getImpactView().generateImpactForm(lineageGraph);
            this.postRequestMessage({
                command: 'impactFormResult',
                data: { html }
            }, requestId);
        } else {
            const html = this._context.getImpactView().generateImpactForm(null);
            this.postRequestMessage({
                command: 'impactFormResult',
                data: { html }
            }, requestId);
        }
    }

    // ========== Lineage Analysis ==========

    private async handleAnalyzeImpact(
        type: 'table' | 'view' | 'column',
        name: string,
        tableName?: string,
        changeType: 'modify' | 'rename' | 'drop' | 'addColumn' = 'modify',
        nodeId?: string,
        requestId?: number
    ): Promise<void> {
        const trimmedName = name?.trim() || '';
        if (!trimmedName) {
            this.postRequestMessage({
                command: 'impactResult',
                data: { error: 'Impact target name is required.' }
            }, requestId);
            return;
        }

        if (type === 'column' && (!tableName || tableName.trim().length === 0)) {
            this.postRequestMessage({
                command: 'impactResult',
                data: { error: 'Table name is required for column impact analysis.' }
            }, requestId);
            return;
        }

        const navigationVersion = this._navigationVersion;
        const impactVersion = this._impactVersion;
        await this._context.buildLineageGraph();
        if (!this.isCurrentNavigation(navigationVersion) || impactVersion !== this._impactVersion) { return; }

        const impactAnalyzer = this._context.getImpactAnalyzer();

        if (!impactAnalyzer) {return;}

        let report: ImpactReport;
        if (type === 'column') {
            report = impactAnalyzer.analyzeColumnChange(tableName!.trim(), trimmedName, changeType);
        } else {
            const targetType = type === 'view' ? 'view' : 'table';
            report = nodeId
                ? impactAnalyzer.analyzeTableChange(trimmedName, changeType, targetType, nodeId)
                : impactAnalyzer.analyzeTableChange(trimmedName, changeType, targetType);
        }

        this._context.setCurrentImpactReport(report);

        // Send result to webview
        this.postRequestMessage({
            command: 'impactResult',
            data: {
                report: toImpactReportResult(report),
                html: this._context.getImpactView().generateImpactReport(report)
            }
        }, requestId);
    }

    private async handleExploreTable(tableName: string, providedNodeId?: string, requestId?: number): Promise<void> {
        const navigationVersion = this._navigationVersion;
        await this._context.buildLineageGraph();
        if (!this.isCurrentNavigation(navigationVersion)) { return; }

        const lineageGraph = this._context.getLineageGraph();

        if (!lineageGraph) {return;}

        // Use provided nodeId if available, otherwise try to find the node
        let node = providedNodeId ? lineageGraph.nodes.get(providedNodeId) : null;

        // Fallback: try different node types if not found
        if (!node) {
            const exactName = tableName.trim();
            const nameLower = exactName.toLowerCase();
            node = lineageGraph.nodes.get(`table:${exactName}`) ||
                   lineageGraph.nodes.get(`view:${exactName}`) ||
                   lineageGraph.nodes.get(`cte:${exactName}`) ||
                   lineageGraph.nodes.get(`table:${nameLower}`) ||
                   lineageGraph.nodes.get(`view:${nameLower}`) ||
                   lineageGraph.nodes.get(`cte:${nameLower}`);
        }

        if (!node) {
            const suggestions = findSimilarTableNames(lineageGraph, tableName);
            let errorMsg = `Table "${tableName}" not found in the lineage graph.`;
            if (suggestions.length > 0) {
                errorMsg += ` Did you mean: ${suggestions.map(s => `"${s}"`).join(', ')}?`;
            } else {
                errorMsg += ' Make sure the table exists in your SQL files and the workspace index is up to date.';
            }
            this.postRequestMessage({
                command: 'tableDetailResult',
                data: {
                    error: errorMsg,
                    reason: inferMissingDataReason({
                        changesSinceIndex: this._context.getHasPendingIndexChanges() ? 1 : 0,
                        parseErrorCount: this._context.getCurrentGraph()?.stats.parseErrors || 0,
                        requestedNodeType: providedNodeId ? undefined : 'table'
                    })
                }
            }, requestId);
            return;
        }

        const html = this._context.getTableExplorer().generateTableView({
            table: node,
            graph: lineageGraph
        });

        this.postRequestMessage({
            command: 'tableDetailResult',
            data: {
                table: {
                    id: node.id,
                    name: node.name,
                    type: node.type,
                    filePath: node.filePath,
                    lineNumber: node.lineNumber
                },
                html
            }
        }, requestId);
    }

    private resolveGraphLineageId(lineageGraph: LineageGraph, nodeId: string, label?: string, type?: string): string {
        if (lineageGraph.nodes.has(nodeId)) { return nodeId; }

        const graphNode = this._context.getCurrentGraph()?.nodes.find(node => node.id === nodeId);
        const definition = graphNode?.definitions?.[0];
        if (definition && graphNode?.type !== 'file') {
            return `${definition.type}:${getQualifiedKey(definition.name, definition.schema, definition)}`;
        }
        const reference = graphNode?.type === 'external' ? graphNode.references?.[0] : undefined;
        if (reference) {
            return `external:${getQualifiedKey(reference.tableName, reference.schema, reference)}`;
        }
        return resolveRequestedLineageNodeId(lineageGraph, nodeId, label, type);
    }

    private async handleGetUpstream(
        nodeId: string | undefined,
        depth: number = -1,
        nodeType?: string,
        filePath?: string,
        requestId?: number
    ): Promise<void> {
        const navigationVersion = this._navigationVersion;
        await this._context.buildLineageGraph();
        if (!this.isCurrentNavigation(navigationVersion)) { return; }

        const lineageGraph = this._context.getLineageGraph();
        const flowAnalyzer = this._context.getFlowAnalyzer();

        if (!flowAnalyzer || !lineageGraph) {return;}

        // For file nodes, aggregate upstream for all displayable nodes defined in the file.
        const nodeIds = new Set<string>();
        if (nodeType === 'file' && filePath) {
            const normalizedPath = this.normalizePathForComparison(filePath);
            for (const [id, node] of lineageGraph.nodes) {
                const isDisplayable = node.type === 'table' || node.type === 'view' || node.type === 'cte';
                if (isDisplayable && node.filePath && this.normalizePathForComparison(node.filePath) === normalizedPath) {
                    nodeIds.add(id);
                }
            }
        } else if (nodeId) {
            nodeIds.add(this.resolveGraphLineageId(lineageGraph, nodeId));
        }

        if (nodeIds.size === 0) {
            this.postRequestMessage({
                command: 'upstreamResult',
                data: { nodeId: nodeId || filePath, nodes: [], depth: 0 }
            }, requestId);
            return;
        }

        // Aggregate results from all nodes
        const allNodes = new Map<string, { id: string; name: string; type: string; filePath?: string; lineNumber?: number }>();
        let maxDepth = 0;

        for (const nid of nodeIds) {
            const result = flowAnalyzer.getUpstream(nid, { maxDepth: depth, excludeExternal: true });
            for (const n of result.nodes) {
                if (!allNodes.has(n.id)) {
                    allNodes.set(n.id, {
                        id: n.id,
                        name: n.name,
                        type: n.type,
                        filePath: n.filePath,
                        lineNumber: n.lineNumber
                    });
                }
            }
            maxDepth = Math.max(maxDepth, result.depth);
        }

        this.postRequestMessage({
            command: 'upstreamResult',
            data: {
                nodeId: nodeId || filePath,
                nodes: Array.from(allNodes.values()),
                depth: maxDepth
            }
        }, requestId);
    }

    private async handleGetDownstream(
        nodeId: string | undefined,
        depth: number = -1,
        nodeType?: string,
        filePath?: string,
        requestId?: number
    ): Promise<void> {
        const navigationVersion = this._navigationVersion;
        await this._context.buildLineageGraph();
        if (!this.isCurrentNavigation(navigationVersion)) { return; }

        const lineageGraph = this._context.getLineageGraph();
        const flowAnalyzer = this._context.getFlowAnalyzer();

        if (!flowAnalyzer || !lineageGraph) {return;}

        // For file nodes, aggregate downstream for all displayable nodes defined in the file.
        const nodeIds = new Set<string>();
        if (nodeType === 'file' && filePath) {
            const normalizedPath = this.normalizePathForComparison(filePath);
            for (const [id, node] of lineageGraph.nodes) {
                const isDisplayable = node.type === 'table' || node.type === 'view' || node.type === 'cte';
                if (isDisplayable && node.filePath && this.normalizePathForComparison(node.filePath) === normalizedPath) {
                    nodeIds.add(id);
                }
            }
        } else if (nodeId) {
            nodeIds.add(this.resolveGraphLineageId(lineageGraph, nodeId));
        }

        if (nodeIds.size === 0) {
            this.postRequestMessage({
                command: 'downstreamResult',
                data: { nodeId: nodeId || filePath, nodes: [], depth: 0 }
            }, requestId);
            return;
        }

        // Aggregate results from all nodes
        const allNodes = new Map<string, { id: string; name: string; type: string; filePath?: string; lineNumber?: number }>();
        let maxDepth = 0;

        for (const nid of nodeIds) {
            const result = flowAnalyzer.getDownstream(nid, { maxDepth: depth, excludeExternal: true });
            for (const n of result.nodes) {
                if (!allNodes.has(n.id)) {
                    allNodes.set(n.id, {
                        id: n.id,
                        name: n.name,
                        type: n.type,
                        filePath: n.filePath,
                        lineNumber: n.lineNumber
                    });
                }
            }
            maxDepth = Math.max(maxDepth, result.depth);
        }

        this.postRequestMessage({
            command: 'downstreamResult',
            data: {
                nodeId: nodeId || filePath,
                nodes: Array.from(allNodes.values()),
                depth: maxDepth
            }
        }, requestId);
    }

    // ========== Visual Lineage Graph Commands ==========

    private async handleGetLineageGraph(
        nodeId: string,
        depth: number,
        direction: 'both' | 'upstream' | 'downstream',
        expandedNodes?: string[],
        nodeLabel?: string,
        nodeType?: string,
        requestId?: number
    ): Promise<void> {
        const navigationVersion = this._navigationVersion;
        await this._context.buildLineageGraph();
        if (!this.isCurrentNavigation(navigationVersion)) { return; }

        const lineageGraph = this._context.getLineageGraph();

        if (!lineageGraph) {
            this.postRequestMessage({
                command: 'lineageGraphResult',
                data: {
                    error: 'No lineage graph available. Open SQL files in your workspace and click Refresh to build the dependency index.',
                    reason: inferMissingDataReason({
                        changesSinceIndex: this._context.getHasPendingIndexChanges() ? 1 : 0,
                        parseErrorCount: this._context.getCurrentGraph()?.stats.parseErrors || 0
                    })
                }
            }, requestId);
            return;
        }

        const resolvedNodeId = this.resolveGraphLineageId(lineageGraph, nodeId, nodeLabel, nodeType);

        // Generate HTML using the lineage view
        const html = this._context.getLineageView().generateLineageGraphView(
            lineageGraph,
            resolvedNodeId,
            {
                depth,
                direction,
                expandedNodes: new Set(expandedNodes || []),
                displayLabel: nodeLabel
            }
        );

        // Persist detail state so it survives webview rebuilds (theme change, refresh)
        this._context.setLineageDetailNodeId(resolvedNodeId);
        this._context.setLineageDetailDirection(direction);
        this._context.setLineageDetailExpandedNodes(expandedNodes || []);

        this.postRequestMessage({
            command: 'lineageGraphResult',
            data: { html, nodeId: resolvedNodeId, direction, expandedNodes: expandedNodes || [] }
        }, requestId);
    }

    private async handleExpandNodeColumns(nodeId: string): Promise<void> {
        const navigationVersion = this._navigationVersion;
        await this._context.buildLineageGraph();
        if (!this.isCurrentNavigation(navigationVersion)) { return; }

        const lineageGraph = this._context.getLineageGraph();

        if (!lineageGraph) {return;}

        const node = lineageGraph.nodes.get(nodeId);
        if (!node) {return;}

        // Send confirmation - webview will request graph re-render with this node expanded
        this.postMessage({
            command: 'nodeColumnsResult',
            data: { nodeId }
        });
    }

    private handleCollapseNodeColumns(nodeId: string): void {
        // Collapse node - send confirmation to webview
        this.postMessage({
            command: 'nodeCollapsedResult',
            data: { nodeId }
        });
    }

    private async handleSelectColumn(tableId: string, columnName: string, requestId?: number): Promise<void> {
        const navigationVersion = this._navigationVersion;
        await this._context.buildLineageGraph();
        if (!this.isCurrentNavigation(navigationVersion)) { return; }

        const lineageGraph = this._context.getLineageGraph();
        const columnLineageTracker = this._context.getColumnLineageTracker();

        if (!lineageGraph || !columnLineageTracker) {
            return;
        }

        const selectedTable = lineageGraph.nodes.get(tableId);
        if (!selectedTable) {
            this.postRequestMessage({
                command: 'columnLineageResult',
                data: {
                    ...this.buildColumnLineageResultPayload(
                        tableId,
                        this.getColumnLineageTableLabel(tableId),
                        columnName,
                        [],
                        [],
                        ''
                    ),
                    warning: 'This table is not available in the lineage index yet. Refresh and retry column tracing.',
                    warningReason: inferMissingDataReason({
                        changesSinceIndex: this._context.getHasPendingIndexChanges() ? 1 : 0,
                        parseErrorCount: this._context.getCurrentGraph()?.stats.parseErrors || 0
                    })
                }
            }, requestId);
            return;
        }

        const lineage = columnLineageTracker.getFullColumnLineage(
            lineageGraph,
            tableId,
            columnName
        );

        const html = this._context.getLineageView().generateColumnLineageView(lineage);

        // Send result back to webview
        this.postRequestMessage({
            command: 'columnLineageResult',
            data: this.buildColumnLineageResultPayload(
                tableId,
                selectedTable.name,
                columnName,
                lineage.upstream,
                lineage.downstream,
                html
            )
        }, requestId);
    }

    private buildColumnLineageResultPayload(
        tableId: string,
        tableName: string,
        columnName: string,
        upstream: unknown[],
        downstream: unknown[],
        html: string
    ): {
        tableId: string;
        tableName: string;
        columnName: string;
        upstream: unknown[];
        downstream: unknown[];
        html: string;
    } {
        return {
            tableId,
            tableName,
            columnName,
            upstream,
            downstream,
            html
        };
    }

    private getColumnLineageTableLabel(tableId: string): string {
        const separatorIndex = tableId.indexOf(':');
        return separatorIndex >= 0 ? tableId.slice(separatorIndex + 1) : tableId;
    }

    private async handleExportNodeLineage(
        nodeId: string,
        nodeLabel: string,
        nodeType: string
    ): Promise<void> {
        await this._context.buildLineageGraph();
        const flowAnalyzer = this._context.getFlowAnalyzer();
        const lineageGraph = this._context.getLineageGraph();

        if (!flowAnalyzer || !lineageGraph) {
            vscode.window.showErrorMessage('No lineage data available. Refresh the index first.');
            return;
        }

        const resolvedId = resolveLineageNodeId(lineageGraph, nodeId, nodeLabel, nodeType);
        const node = resolvedId ? lineageGraph.nodes.get(resolvedId) : undefined;

        // Some workspace graph nodes (especially unresolved external refs) may not
        // exist in the lineage graph. Export should still succeed with an empty flow.
        const upstream = resolvedId
            ? flowAnalyzer.getUpstream(resolvedId, { maxDepth: -1, excludeExternal: false })
            : { nodes: [], edges: [], paths: [], depth: 0 };
        const downstream = resolvedId
            ? flowAnalyzer.getDownstream(resolvedId, { maxDepth: -1, excludeExternal: false })
            : { nodes: [], edges: [], paths: [], depth: 0 };

        const safeLabel = nodeLabel
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            || 'node';

        const payload = {
            exportedAt: new Date().toISOString(),
            node: {
                id: nodeId,
                lineageNodeId: resolvedId || null,
                name: nodeLabel,
                type: nodeType,
                filePath: node?.filePath
            },
            upstream: upstream.nodes.map(n => ({ id: n.id, name: n.name, type: n.type, filePath: n.filePath })),
            downstream: downstream.nodes.map(n => ({ id: n.id, name: n.name, type: n.type, filePath: n.filePath })),
            summary: {
                upstreamCount: upstream.nodes.length,
                downstreamCount: downstream.nodes.length,
                upstreamDepth: upstream.depth,
                downstreamDepth: downstream.depth,
                lineageNodeResolved: Boolean(resolvedId)
            }
        };

        const uri = await vscode.window.showSaveDialog({
            defaultUri: getExportDefaultUri(`lineage-${safeLabel}.json`),
            filters: { 'JSON': ['json'] }
        });

        if (!uri) { return; }

        await vscode.workspace.fs.writeFile(uri, Buffer.from(preparePortableWorkspaceExport(JSON.stringify(payload), 'json')));
        const resolutionNote = resolvedId ? '' : ' (exported without lineage links)';
        vscode.window.showInformationMessage(`Exported lineage for "${nodeLabel}" to ${uri.fsPath}${resolutionNote}`);
    }
}
