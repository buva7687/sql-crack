import { getExportDefaultUri } from './exportPaths';
import * as vscode from 'vscode';
import { logger } from './logger';
import type { SqlFlowWebviewMessage, SqlFlowHostMessage } from './shared/messages';
import type { SqlFlowRuntimeConfig, ViewLocation } from './shared/messages/sqlFlowRuntimeConfig';
import type { ColorblindMode } from './shared/theme';
import { randomUUID } from 'crypto';
import { normalizeDialect } from './shared/dialect';
import { normalizeAdvancedLimit } from './shared/limits';
import { escapeForInlineScriptValue } from './shared/stringUtils';
import { createCspNonce } from './nonce';
import type { SqlDialect as WorkspaceSqlDialect } from './workspace';

interface VisualizationOptions {
    dialect: string;
    fileName: string;
    documentUri?: vscode.Uri; // Store the document URI for navigation
    /** Original editor range when the visualization was opened from a selection. */
    sourceRange?: vscode.Range;
    /** Mutable character offsets backing sourceRange across document edits. */
    sourceOffsets?: SelectionOffsets;
    /**
     * Zero-based line in the source document where this SQL starts, for panels
     * showing one statement cut from a larger file (pinned snapshots).
     */
    lineOffset?: number;
}

/** Limits for pinned snapshots kept in workspace state. */
const MAX_PINNED_TABS = 50;
const MAX_PINNED_TABS_BYTES = 4 * 1024 * 1024;

/** Zero-based line in the source document where a panel's SQL starts. */
function getSourceLineOffset(options: Pick<VisualizationOptions, 'sourceRange' | 'lineOffset'>): number {
    return options.sourceRange?.start.line ?? normalizeLineOffset(options.lineOffset);
}

function normalizeLineOffset(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export interface SelectionOffsets {
    start: number;
    end: number;
}

interface OffsetTextChange {
    rangeOffset: number;
    rangeLength: number;
    text: string;
}

/**
 * Transform saved selection offsets through a VS Code document-change batch.
 * Change offsets refer to the same pre-change document, so boundaries are
 * mapped against the sorted original changes rather than updated sequentially.
 */
export function transformSelectionOffsets(
    selection: SelectionOffsets,
    changes: readonly OffsetTextChange[]
): SelectionOffsets {
    const sortedChanges = [...changes].sort((left, right) => left.rangeOffset - right.rangeOffset);

    const transformBoundary = (offset: number, affinity: 'start' | 'end'): number => {
        let delta = 0;

        for (const change of sortedChanges) {
            const changeStart = change.rangeOffset;
            const changeEnd = changeStart + change.rangeLength;
            const replacementLength = change.text.length;

            if (offset < changeStart) {
                break;
            }
            if (offset > changeEnd || (offset === changeEnd && change.rangeLength > 0)) {
                delta += replacementLength - change.rangeLength;
                continue;
            }
            if (change.rangeLength === 0 && offset === changeStart) {
                if (affinity === 'end') {
                    delta += replacementLength;
                    continue;
                }
                return offset + delta;
            }

            // A replacement overlaps this boundary. Keep a start boundary at
            // the replacement start; an end boundary inside the replacement
            // follows the replacement text.
            return changeStart + delta + (
                affinity === 'end' && offset > changeStart ? replacementLength : 0
            );
        }

        return offset + delta;
    };

    const start = Math.max(0, transformBoundary(selection.start, 'start'));
    const end = Math.max(start, transformBoundary(selection.end, 'end'));
    return { start, end };
}

export type { ViewLocation };

interface PinnedVisualization {
    id: string;
    name: string;
    sql: string;
    dialect: string;
    timestamp: number;
    sourceDocumentUri?: string;
    /** Zero-based line in the source document where the pinned SQL starts. */
    lineOffset?: number;
}

export class VisualizationPanel {
    public static currentPanel: VisualizationPanel | undefined;
    public static readonly viewType = 'sqlCrackVisualization';
    public static pinnedPanels: Map<string, VisualizationPanel> = new Map();
    private static readonly _uiStateStoreKey = 'sqlFlow.panelUiStateByKey';

    private static _context: vscode.ExtensionContext | undefined;

    private readonly _panel: vscode.WebviewPanel;
    private readonly _extensionUri: vscode.Uri;
    private _disposables: vscode.Disposable[] = [];
    private _currentSql: string = '';
    private _currentOptions: VisualizationOptions;
    private _isPinned: boolean = false;
    private _pinId: string | undefined;
    private _sourceDocumentUri: vscode.Uri | undefined; // Track source document for navigation
    /**
     * UI-state keys of documents this panel showed recently, by the webview's
     * documentKey. Switching documents updates the panel before the old page
     * (or an in-flight save) stops persisting, so saves name their document.
     */
    private readonly _uiStateKeysByDocument = new Map<string, string>();
    private _disposed: boolean = false;
    // One-shot first-run flag, resolved (and persisted) once at construction so
    // the first-run state is computed without mutating globalState during render.
    private _pendingFirstRun: boolean = false;

    private static _createUiStateKey(
        options: { documentUri?: vscode.Uri; isPinned: boolean; pinId?: string; fileName?: string }
    ): string | null {
        if (options.isPinned && options.pinId) {
            return `pin:${options.pinId}`;
        }
        if (options.documentUri) {
            return `doc:${options.documentUri.toString()}`;
        }
        if (options.fileName) {
            return `file:${options.fileName}`;
        }
        return null;
    }

    private static _getPersistedUiState(
        options: { documentUri?: vscode.Uri; isPinned: boolean; pinId?: string; fileName?: string }
    ): unknown {
        if (!VisualizationPanel._context) { return null; }
        const key = VisualizationPanel._createUiStateKey(options);
        if (!key) { return null; }
        const store = VisualizationPanel._context.workspaceState.get<Record<string, unknown>>(VisualizationPanel._uiStateStoreKey) || {};
        return store[key] ?? null;
    }

    private static _persistUiState(key: string | null, state: unknown): void {
        if (!VisualizationPanel._context) { return; }
        if (!key) { return; }
        if (Buffer.byteLength(JSON.stringify(state) || '', 'utf8') > 4 * 1024 * 1024) {return;}
        const store = VisualizationPanel._context.workspaceState.get<Record<string, unknown>>(VisualizationPanel._uiStateStoreKey) || {};
        delete store[key];
        store[key] = state;
        // Cap workspace persistence; object insertion order gives recent writes priority.
        while (Object.keys(store).length > 100 || Buffer.byteLength(JSON.stringify(store), 'utf8') > 4 * 1024 * 1024) {
            delete store[Object.keys(store)[0]];
        }
        void VisualizationPanel._context.workspaceState.update(VisualizationPanel._uiStateStoreKey, store);
    }

    public static setContext(context: vscode.ExtensionContext) {
        VisualizationPanel._context = context;
        // Restore pinned tabs on activation
        VisualizationPanel.restorePinnedTabs();
    }

    /** Pure read: has the user launched a panel before? No side effects. */
    private static _readFirstRun(): boolean {
        if (!VisualizationPanel._context) { return false; }
        return !VisualizationPanel._context.globalState.get<boolean>('sqlCrack.hasLaunched');
    }

    /** Persist that a panel has now been launched. Kept out of HTML rendering. */
    private static _markLaunched(): void {
        VisualizationPanel._context?.globalState.update('sqlCrack.hasLaunched', true);
    }

    private static getViewColumn(): vscode.ViewColumn {
        const config = vscode.workspace.getConfiguration('sqlCrack');
        const location = config.get<ViewLocation>('viewLocation') || 'tab';

        switch (location) {
            case 'tab':
                return vscode.ViewColumn.Active;
            case 'beside':
            default:
                // Note: VS Code doesn't support programmatic panel placement in secondary sidebar.
                // The 'beside' option opens the panel next to the SQL file in the editor area.
                return vscode.ViewColumn.Beside;
        }
    }

    public static createOrShow(extensionUri: vscode.Uri, sqlCode: string, options: VisualizationOptions) {
        const viewColumn = VisualizationPanel.getViewColumn();

        // If we already have a panel, update it
        if (VisualizationPanel.currentPanel) {
            VisualizationPanel.currentPanel._panel.reveal(viewColumn);
            const current = VisualizationPanel.currentPanel;
            const oldKey = current._currentOptions.documentUri?.toString() || current._currentOptions.fileName;
            const newKey = options.documentUri?.toString() || options.fileName;
            if (oldKey === newKey) {VisualizationPanel.refresh(sqlCode, options);}
            else {current._update(sqlCode, options);}
            return;
        }

        // Otherwise, create a new panel
        const panel = vscode.window.createWebviewPanel(
            VisualizationPanel.viewType,
            'SQL Flow',
            viewColumn,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(extensionUri, 'dist')
                ]
            }
        );

        const newPanel = new VisualizationPanel(panel, extensionUri, sqlCode, options, false);
        newPanel._sourceDocumentUri = options.documentUri;
        VisualizationPanel.currentPanel = newPanel;
    }

    public static createPinnedPanel(extensionUri: vscode.Uri, sqlCode: string, options: VisualizationOptions, pinId?: string): string | null {
        const id = pinId || 'pin-' + randomUUID();
        const name = options.fileName.replace('.sql', '') || `Pinned Query`;
        const existingPin = VisualizationPanel.getPinnedTabs().find(pin => pin.id === id);
        const newPin: PinnedVisualization | undefined = existingPin ? undefined : {
            id,
            name,
            sql: sqlCode,
            dialect: options.dialect,
            timestamp: Date.now(),
            sourceDocumentUri: options.documentUri?.toString(),
            lineOffset: normalizeLineOffset(options.lineOffset)
        };
        // Refuse a new pin that would push workspace state past its limits
        // rather than dropping pins the user made earlier.
        if (newPin && !VisualizationPanel.canStorePinnedTab(newPin)) {
            return null;
        }

        // Create panel as a new tab
        const panel = vscode.window.createWebviewPanel(
            VisualizationPanel.viewType + '.pinned',
            `[Pinned] ${name}`,
            vscode.ViewColumn.Active,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(extensionUri, 'dist')
                ]
            }
        );

        const pinnedPanel = new VisualizationPanel(panel, extensionUri, sqlCode, options, true, id);
        pinnedPanel._sourceDocumentUri = options.documentUri;
        VisualizationPanel.pinnedPanels.set(id, pinnedPanel);

        // Reopening a stored pin keeps its record (and "Pinned at" time) as is.
        if (newPin) {
            VisualizationPanel.savePinnedTab(newPin);
        }

        return id;
    }

    private static canStorePinnedTab(pin: PinnedVisualization): boolean {
        const pinnedTabs = VisualizationPanel.getPinnedTabs();
        if (pinnedTabs.length >= MAX_PINNED_TABS) {
            return false;
        }
        return Buffer.byteLength(JSON.stringify([...pinnedTabs, pin]), 'utf8') <= MAX_PINNED_TABS_BYTES;
    }

    private static savePinnedTab(pin: PinnedVisualization) {
        if (!VisualizationPanel._context) {return;}

        const pinnedTabs = VisualizationPanel._context.workspaceState.get<PinnedVisualization[]>('pinnedTabs') || [];
        const existingIndex = pinnedTabs.findIndex(t => t.id === pin.id);

        if (existingIndex >= 0) {
            pinnedTabs[existingIndex] = pin;
        } else {
            pinnedTabs.push(pin);
        }

        VisualizationPanel._context.workspaceState.update('pinnedTabs', pinnedTabs);
    }

    private static removePinnedTab(pinId: string) {
        if (!VisualizationPanel._context) {return;}

        const pinnedTabs = VisualizationPanel._context.workspaceState.get<PinnedVisualization[]>('pinnedTabs') || [];
        const filtered = pinnedTabs.filter(t => t.id !== pinId);
        VisualizationPanel._context.workspaceState.update('pinnedTabs', filtered);
    }

    private static restorePinnedTabs() {
        // Don't auto-restore on activation - let user reopen manually or use a command
        // This prevents opening many tabs unexpectedly
        // Data is persisted via workspaceState and accessed via getPinnedTabs()
    }

    public static getPinnedTabs(): PinnedVisualization[] {
        if (!VisualizationPanel._context) {return [];}
        return VisualizationPanel._context.workspaceState.get<PinnedVisualization[]>('pinnedTabs') || [];
    }

    public static openPinnedTab(pinId: string, extensionUri: vscode.Uri) {
        const pinnedTabs = VisualizationPanel.getPinnedTabs();
        const pin = pinnedTabs.find(t => t.id === pinId);

        if (pin) {
            // Check if already open
            if (VisualizationPanel.pinnedPanels.has(pinId)) {
                VisualizationPanel.pinnedPanels.get(pinId)?._panel.reveal();
                return;
            }

            let restoredDocumentUri: vscode.Uri | undefined;
            if (pin.sourceDocumentUri) {
                try {
                    restoredDocumentUri = vscode.Uri.parse(pin.sourceDocumentUri);
                } catch {
                    restoredDocumentUri = undefined;
                }
            }
            VisualizationPanel.createPinnedPanel(extensionUri, pin.sql, {
                dialect: pin.dialect,
                fileName: pin.name,
                documentUri: restoredDocumentUri,
                lineOffset: normalizeLineOffset(pin.lineOffset)
            }, pin.id);
        }
    }

    public static refresh(sqlCode: string, options: VisualizationOptions) {
        if (VisualizationPanel.currentPanel) {
            VisualizationPanel.currentPanel._postMessage({
                command: 'refresh',
                sql: sqlCode,
                options: options,
                // Lets the webview keep the selected query across refreshes of
                // the same document while resetting it for a different one.
                documentKey: options.documentUri?.toString() ?? options.fileName ?? null
            });
            VisualizationPanel.currentPanel._currentSql = sqlCode;
            VisualizationPanel.currentPanel._currentOptions = options;
            VisualizationPanel.currentPanel._rememberUiStateKey();
            VisualizationPanel.currentPanel._sourceDocumentUri = options.documentUri;
        }
    }

    public static sendCursorPosition(line: number) {
        const panel = VisualizationPanel.currentPanel;
        if (panel) {
            const range = panel._currentOptions.sourceRange;
            if (range && (line <= range.start.line
                || line > range.end.line + (range.end.character > 0 ? 1 : 0))) {
                return;
            }
            panel._postMessage({
                command: 'cursorPosition',
                line: range ? line - range.start.line : line
            });
        }
    }

    public static markAsStale(refreshPending = true) {
        if (VisualizationPanel.currentPanel) {
            VisualizationPanel.currentPanel._postMessage({
                command: 'markStale',
                refreshPending
            });
        }
    }

    public static setActiveEditorActivity(isSqlLikeActiveEditor: boolean) {
        if (VisualizationPanel.currentPanel) {
            VisualizationPanel.currentPanel._postMessage({
                command: 'setEditorActivity',
                isSqlLikeActiveEditor
            });
        }
    }

    public static get sourceDocumentUri(): vscode.Uri | undefined {
        return VisualizationPanel.currentPanel?._sourceDocumentUri;
    }

    public static get sourceRange(): vscode.Range | undefined {
        return VisualizationPanel.currentPanel?._currentOptions.sourceRange;
    }

    public static get sourceOffsets(): SelectionOffsets | undefined {
        return VisualizationPanel.currentPanel?._currentOptions.sourceOffsets;
    }

    public static applySourceDocumentChanges(
        document: vscode.TextDocument,
        changes: readonly vscode.TextDocumentContentChangeEvent[]
    ): void {
        const panel = VisualizationPanel.currentPanel;
        const offsets = panel?._currentOptions.sourceOffsets;
        if (!panel || !offsets || changes.length === 0) {
            return;
        }

        const updated = transformSelectionOffsets(offsets, changes);
        panel._currentOptions.sourceOffsets = updated;
        panel._currentOptions.sourceRange = new vscode.Range(
            document.positionAt(updated.start),
            document.positionAt(updated.end)
        );
    }

    /**
     * Send the current pin list to every open SQL Flow page. Each page keeps
     * its own copy for the Compare baseline, and pinned pages would otherwise
     * keep the list captured when they were built.
     */
    public static broadcastPinnedTabs() {
        const config = vscode.workspace.getConfiguration('sqlCrack');
        const location = config.get<ViewLocation>('viewLocation') || 'tab';
        const pinnedTabs = VisualizationPanel.getPinnedTabs();
        const panels = new Set<VisualizationPanel>(VisualizationPanel.pinnedPanels.values());
        if (VisualizationPanel.currentPanel) {
            panels.add(VisualizationPanel.currentPanel);
        }
        for (const panel of panels) {
            panel._postMessage({ command: 'viewLocationOptions', currentLocation: location, pinnedTabs });
        }
    }

    private constructor(
        panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        sqlCode: string,
        options: VisualizationOptions,
        isPinned: boolean,
        pinId?: string
    ) {
        this._panel = panel;
        this._extensionUri = extensionUri;
        this._currentSql = sqlCode;
        this._currentOptions = options;
        this._isPinned = isPinned;
        this._pinId = pinId;
        this._rememberUiStateKey();

        // Resolve first-run state once, here, and persist it — so HTML rendering
        // stays a pure read of this instance flag rather than a globalState write.
        this._pendingFirstRun = VisualizationPanel._readFirstRun();
        if (this._pendingFirstRun) {
            VisualizationPanel._markLaunched();
        }

        // Set the webview's initial html content
        this._update(sqlCode, options);

        // Listen for when the panel is disposed
        this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

        // Refresh the webview when VS Code theme changes so the panel reflects the active theme immediately.
        vscode.window.onDidChangeActiveColorTheme(() => {
            this._postRuntimeConfigUpdate('theme');
        }, null, this._disposables);

        // Refresh when SQL Crack settings change so runtime config updates apply without reopening the panel.
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (!event.affectsConfiguration('sqlCrack')) {
                return;
            }
            this._postRuntimeConfigUpdate('config');
        }, null, this._disposables);

        // Handle messages from the webview
        this._panel.webview.onDidReceiveMessage(
            (message: SqlFlowWebviewMessage) => {
                switch (message.command) {
                    case 'requestRefresh':
                        this._handleRefreshRequest();
                        return;
                    case 'goToLine':
                        this._goToLine(message.line);
                        return;
                    case 'traceInWorkspaceLineage':
                        this._traceInWorkspaceLineage(message.tableName, message.nodeType).catch(error => {
                            logger.warn(`[VisualizationPanel] Failed to trace in workspace lineage: ${error instanceof Error ? error.message : String(error)}`);
                        });
                        return;
                    case 'requestFullscreen':
                        // VS Code doesn't support programmatic fullscreen, but we can maximize the panel
                        if (message.enable) {
                            this._panel.reveal(vscode.ViewColumn.Active, true);
                        }
                        return;
                    case 'pinVisualization':
                        // Create a new pinned panel
                        if (VisualizationPanel._context) {
                            const pinId = VisualizationPanel.createPinnedPanel(
                                this._extensionUri,
                                message.sql || this._currentSql,
                                {
                                    dialect: message.dialect || this._currentOptions.dialect,
                                    fileName: message.name || this._currentOptions.fileName,
                                    documentUri: this._sourceDocumentUri,
                                    // The page reports where the statement starts in
                                    // the SQL it was given; add where that SQL starts
                                    // in the source document.
                                    lineOffset: normalizeLineOffset(message.lineOffset) + getSourceLineOffset(this._currentOptions)
                                }
                            );
                            if (!pinId) {
                                vscode.window.showWarningMessage(`Cannot pin: the limit of ${MAX_PINNED_TABS} pinned tabs (or their total size) has been reached. Unpin a tab first.`);
                                return;
                            }
                            this._postMessage({
                                command: 'pinCreated',
                                pinId: pinId,
                                pinnedTabs: VisualizationPanel.getPinnedTabs()
                            });
                            VisualizationPanel.broadcastPinnedTabs();
                            vscode.window.showInformationMessage(`Pinned: ${message.name || this._currentOptions.fileName}`);
                        } else {
                            vscode.window.showErrorMessage('Cannot pin: extension context not available');
                        }
                        return;
                    case 'persistUiState':
                        VisualizationPanel._persistUiState(this._resolveUiStateKey(message.documentKey), message.state);
                        return;
                    case 'changeViewLocation':
                        this._changeViewLocation(message.location);
                        return;
                    case 'openPinnedTab':
                        if (VisualizationPanel._context) {
                            VisualizationPanel.openPinnedTab(message.pinId, this._extensionUri);
                        } else {
                            vscode.window.showErrorMessage('Cannot open pinned tab: extension context not available');
                        }
                        return;
                    case 'unpinTab':
                        if (message.pinId) {
                            VisualizationPanel.removePinnedTab(message.pinId);
                            // Close the panel if it's open
                            const pinnedPanel = VisualizationPanel.pinnedPanels.get(message.pinId);
                            if (pinnedPanel) {
                                pinnedPanel.dispose();
                            }
                            VisualizationPanel.broadcastPinnedTabs();
                        }
                        return;
                    case 'savePng':
                        this._savePngFile(message.data, message.filename);
                        return;
                    case 'saveSvg':
                        this._saveSvgFile(message.data, message.filename);
                        return;
                    case 'savePdf':
                        this._savePdfFile(message.data, message.filename);
                        return;
                    case 'saveMermaid':
                        this._saveMermaidFile(message.data, message.filename);
                        return;
                }
            },
            null,
            this._disposables
        );
    }

    private _handleRefreshRequest(): void {
        if (!this._isPinned) {
            void vscode.commands.executeCommand('sql-crack.refresh');
            return;
        }

        // A pinned panel is an intentional SQL snapshot. Reparse that snapshot in
        // the panel that emitted the request instead of routing through the global
        // refresh command, which targets only the mutable main panel.
        this._postMessage({
            command: 'refresh',
            sql: this._currentSql,
            options: {
                dialect: this._currentOptions.dialect,
                fileName: this._currentOptions.fileName,
            },
            // Same key the page was built with, so the refresh is not mistaken
            // for a different document and UI-state saves keep their key.
            documentKey: this._currentOptions.documentUri?.toString() ?? this._currentOptions.fileName ?? null,
        });
    }

    private async _changeViewLocation(location: ViewLocation) {
        if (!['tab', 'beside'].includes(location)) { return; }
        const config = vscode.workspace.getConfiguration('sqlCrack');
        // Writing to the Workspace target fails in an empty window (no workspace),
        // so fall back to the Global (user) target there. Update failures must not
        // crash the message handler.
        const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
        const target = hasWorkspace
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
        try {
            await config.update('viewLocation', location, target);
            vscode.window.showInformationMessage(`View location changed to: ${location}`);
        } catch (error) {
            logger.error('Failed to update viewLocation setting', error);
            vscode.window.showErrorMessage(`Could not change view location to "${location}".`);
        }
    }

    /**
     * Phase 1 Feature: Click Node → Jump to SQL
     * Navigate to the specified line in the source SQL document.
     * Uses the tracked source document URI to ensure navigation to the correct file,
     * even if the user has switched to a different editor.
     * 
     * @param line - Line number (1-indexed) to navigate to
     */
    private async _goToLine(line: number) {
        // Validate the incoming (webview-provided) line: it must be a finite
        // integer. Clamp to the first line so a non-finite or out-of-range value
        // can't produce an invalid vscode.Position.
        if (!Number.isFinite(line)) {
            logger.warn(`Ignoring goToLine with non-finite line: ${line}`);
            return;
        }
        const safeLine = Math.max(1, Math.floor(line)); // 1-indexed, never below 1
        const zeroBasedLine = safeLine - 1 + getSourceLineOffset(this._currentOptions);

        // Try to use the source document URI if available (preferred method)
        const targetUri = this._sourceDocumentUri;

        if (targetUri) {
            // Open the document and navigate to the line
            try {
                const document = await vscode.workspace.openTextDocument(targetUri);
                const editor = await vscode.window.showTextDocument(document, vscode.ViewColumn.One);
                const position = new vscode.Position(zeroBasedLine, 0);
                editor.selection = new vscode.Selection(position, position);
                editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
                return;
            } catch (error) {
                logger.error('Failed to open document', error);
            }
        }

        // Fallback to active editor if source document URI is not available
        const editor = vscode.window.activeTextEditor;
        if (editor) {
            const position = new vscode.Position(zeroBasedLine, 0);
            editor.selection = new vscode.Selection(position, position);
            editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
        } else {
            logger.warn(`No active editor found, cannot navigate to line ${safeLine}`);
            vscode.window.showWarningMessage(`Could not navigate to line ${safeLine}. Please open the SQL file first.`);
        }
    }

    private resolveWorkspaceScopeUri(): vscode.Uri | undefined {
        const sourceUri = this._sourceDocumentUri;
        if (sourceUri) {
            return vscode.workspace.getWorkspaceFolder(sourceUri)?.uri;
        }

        const activeUri = vscode.window.activeTextEditor?.document.uri;
        if (activeUri) {
            return vscode.workspace.getWorkspaceFolder(activeUri)?.uri;
        }

        return undefined;
    }

    private normalizeWorkspaceDialect(dialect: string): WorkspaceSqlDialect {
        // Same alias mapping as the shared normalizer, typed for the workspace.
        return normalizeDialect(dialect) as WorkspaceSqlDialect;
    }

    private async _traceInWorkspaceLineage(tableName: string, nodeType: 'table' | 'view'): Promise<void> {
        if (!VisualizationPanel._context) {
            vscode.window.showErrorMessage('Cannot trace in workspace: extension context not available');
            return;
        }

        const { WorkspacePanel } = await import('./workspace');

        await WorkspacePanel.createOrShow(
            this._extensionUri,
            VisualizationPanel._context,
            this.normalizeWorkspaceDialect(this._currentOptions.dialect),
            this.resolveWorkspaceScopeUri()
        );

        const workspacePanel = WorkspacePanel.currentPanel;
        if (!workspacePanel) {
            vscode.window.showErrorMessage('Could not open Workspace Dependencies panel');
            return;
        }

        await workspacePanel.traceTableInLineage(tableName, nodeType);
    }

    private _postMessage(message: SqlFlowHostMessage) {
        if (this._disposed) { return; }
        this._panel.webview.postMessage(message);
    }

    /**
     * Save PNG data to file using VS Code's save dialog
     */
    private async _savePngFile(base64Data: string, suggestedFilename: string) {
        try {
            const uri = await vscode.window.showSaveDialog({
                defaultUri: getExportDefaultUri(suggestedFilename, this._sourceDocumentUri),
                filters: {
                    'PNG Images': ['png']
                },
                saveLabel: 'Save PNG'
            });

            if (uri) {
                const buffer = Buffer.from(base64Data, 'base64');
                await vscode.workspace.fs.writeFile(uri, buffer);
                vscode.window.showInformationMessage(`Saved: ${uri.fsPath}`);
            }
        } catch (error) {
            logger.error('Failed to save PNG', error);
            vscode.window.showErrorMessage('Failed to save PNG file');
        }
    }

    private async _saveSvgFile(svgData: string, suggestedFilename: string) {
        try {
            const uri = await vscode.window.showSaveDialog({
                defaultUri: getExportDefaultUri(suggestedFilename, this._sourceDocumentUri),
                filters: {
                    'SVG Images': ['svg']
                },
                saveLabel: 'Save SVG'
            });

            if (uri) {
                await vscode.workspace.fs.writeFile(uri, Buffer.from(svgData, 'utf8'));
                vscode.window.showInformationMessage(`Saved: ${uri.fsPath}`);
            }
        } catch (error) {
            logger.error('Failed to save SVG', error);
            vscode.window.showErrorMessage('Failed to save SVG file');
        }
    }

    private async _saveMermaidFile(markdown: string, suggestedFilename: string) {
        try {
            const uri = await vscode.window.showSaveDialog({
                defaultUri: getExportDefaultUri(suggestedFilename, this._sourceDocumentUri),
                filters: {
                    'Markdown': ['md']
                },
                saveLabel: 'Save Mermaid'
            });

            if (uri) {
                await vscode.workspace.fs.writeFile(uri, Buffer.from(markdown, 'utf8'));
                vscode.window.showInformationMessage(`Saved: ${uri.fsPath}`);
            }
        } catch (error) {
            logger.error('Failed to save Mermaid diagram', error);
            vscode.window.showErrorMessage('Failed to save Mermaid file');
        }
    }

    private async _savePdfFile(base64Data: string, suggestedFilename: string) {
        try {
            const uri = await vscode.window.showSaveDialog({
                defaultUri: getExportDefaultUri(suggestedFilename, this._sourceDocumentUri),
                filters: {
                    'PDF Documents': ['pdf']
                },
                saveLabel: 'Save PDF'
            });

            if (uri) {
                const buffer = Buffer.from(base64Data, 'base64');
                await vscode.workspace.fs.writeFile(uri, buffer);
                vscode.window.showInformationMessage(`Saved: ${uri.fsPath}`);
            }
        } catch (error) {
            logger.error('Failed to save PDF', error);
            vscode.window.showErrorMessage('Failed to save PDF file');
        }
    }

    private _update(sqlCode: string, options: VisualizationOptions) {
        this._currentSql = sqlCode;
        this._currentOptions = options;
        this._rememberUiStateKey();
        this._sourceDocumentUri = options.documentUri;
        const webview = this._panel.webview;
        this._panel.webview.html = this._getHtmlForWebview(webview, sqlCode, options);
    }

    /** Record the UI-state key for the document this panel now shows. */
    private _rememberUiStateKey(): void {
        const options = this._currentOptions;
        // Mirrors the documentKey the page receives (see _getHtmlForWebview and refresh()).
        const documentKey = options.documentUri?.toString() ?? options.fileName ?? null;
        const key = VisualizationPanel._createUiStateKey({
            documentUri: options.documentUri,
            isPinned: this._isPinned,
            pinId: this._pinId,
            fileName: options.fileName,
        });
        if (!documentKey || !key) { return; }
        this._uiStateKeysByDocument.delete(documentKey);
        this._uiStateKeysByDocument.set(documentKey, key);
        // Only saves still in flight from recently shown documents need this.
        while (this._uiStateKeysByDocument.size > 8) {
            const oldest = this._uiStateKeysByDocument.keys().next().value as string;
            this._uiStateKeysByDocument.delete(oldest);
        }
    }

    /**
     * Storage key for a save from the page. A save that names its document is
     * filed under that document; one naming a document this panel no longer
     * tracks is dropped rather than written over the current document's state.
     */
    private _resolveUiStateKey(documentKey: unknown): string | null {
        if (typeof documentKey === 'string') {
            return this._uiStateKeysByDocument.get(documentKey) ?? null;
        }
        return VisualizationPanel._createUiStateKey({
            documentUri: this._sourceDocumentUri,
            isPinned: this._isPinned,
            pinId: this._pinId,
            fileName: this._currentOptions.fileName,
        });
    }

    private _readRuntimeConfig(options: VisualizationOptions): SqlFlowRuntimeConfig {
        const config = vscode.workspace.getConfiguration('sqlCrack');
        const themeKind = vscode.window.activeColorTheme.kind;
        const isHighContrast = themeKind === vscode.ColorThemeKind.HighContrast || themeKind === vscode.ColorThemeKind.HighContrastLight;

        const themePreference = config.get<string>('advanced.defaultTheme', 'auto');
        let vscodeTheme: 'light' | 'dark';
        if (themePreference === 'light') {
            vscodeTheme = 'light';
        } else if (themePreference === 'dark') {
            vscodeTheme = 'dark';
        } else {
            // 'auto' - match VS Code theme
            vscodeTheme = themeKind === vscode.ColorThemeKind.Light || themeKind === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
        }

        const viewLocation = config.get<ViewLocation>('viewLocation') || 'tab';
        const defaultLayout = config.get<string>('defaultLayout') || 'vertical';
        const autoDetectDialect = config.get<boolean>('autoDetectDialect') !== false;
        const showDeadColumnHints = config.get<boolean>('advanced.showDeadColumnHints') !== false;
        const combineDdlStatements = config.get<boolean>('advanced.combineDdlStatements') === true;
        const gridStyle = config.get<string>('gridStyle') || 'lines';
        const nodeAccentPosition = config.get<string>('nodeAccentPosition') || 'left';
        const showMinimap = config.get<string>('showMinimap') || 'auto';
        const colorblindModeRaw = config.get<string>('colorblindMode') || 'off';
        const colorblindMode: ColorblindMode =
            colorblindModeRaw === 'deuteranopia' ||
            colorblindModeRaw === 'protanopia' ||
            colorblindModeRaw === 'tritanopia'
                ? colorblindModeRaw
                : 'off';
        const maxFileSizeKB = normalizeAdvancedLimit(config.get<number>('advanced.maxFileSizeKB', 100), 100, 10, 10000);
        const maxStatements = normalizeAdvancedLimit(config.get<number>('advanced.maxStatements', 50), 50, 1, 500);
        const deferredQueryThreshold = normalizeAdvancedLimit(config.get<number>('advanced.deferredQueryThreshold', 50), 50, 1, 500);
        const parseTimeoutSeconds = normalizeAdvancedLimit(config.get<number>('advanced.parseTimeoutSeconds', 5), 5, 1, 60);
        const debugLogging = config.get<boolean>('advanced.debugLogging', false);

        // Mutable panels follow the live default setting. A pinned snapshot
        // keeps its saved dialect across theme and settings updates.
        const configuredDefaultDialect = normalizeDialect(this._isPinned
            ? options.dialect
            : (config.get<string>('defaultDialect') || options.dialect || 'MySQL'));

        return {
            vscodeTheme,
            isHighContrast,
            defaultDialect: configuredDefaultDialect,
            autoDetectDialect,
            viewLocation,
            defaultLayout,
            showDeadColumnHints,
            combineDdlStatements,
            gridStyle,
            nodeAccentPosition,
            showMinimap,
            colorblindMode,
            maxFileSizeKB,
            maxStatements,
            deferredQueryThreshold,
            parseTimeoutSeconds,
            debugLogging,
            customAggregateFunctions: config.get<string[]>('customAggregateFunctions') || [],
            customWindowFunctions: config.get<string[]>('customWindowFunctions') || [],
        };
    }

    private _postRuntimeConfigUpdate(trigger: 'theme' | 'config'): void {
        if (this._disposed) {
            return;
        }
        const runtimeConfig = this._readRuntimeConfig(this._currentOptions);
        this._postMessage({
            command: 'runtimeConfig',
            trigger,
            config: runtimeConfig,
        });
    }

    /**
     * Safely escape a string for embedding in an inline script tag.
     * Uses JSON.stringify for base escaping, then handles HTML-specific sequences
     * that could break out of the script context.
     */
    private _escapeForInlineScript(value: unknown): string {
        return escapeForInlineScriptValue(value);
    }

    private _getHtmlForWebview(webview: vscode.Webview, sqlCode: string, options: VisualizationOptions) {
        const scriptUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview.js')
        );
        const parserWorkerUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'dist', 'parser.worker.js')
        );

        const nonce = getNonce();
        const runtimeConfig = this._readRuntimeConfig(options);
        // Consume the one-shot first-run flag: show the overlay on the first render
        // only, without any persistent state mutation here.
        const isFirstRun = this._pendingFirstRun;
        this._pendingFirstRun = false;
        const pinnedTabs = VisualizationPanel.getPinnedTabs();
        const initialUiState = VisualizationPanel._getPersistedUiState({
            documentUri: this._sourceDocumentUri,
            isPinned: this._isPinned,
            pinId: this._pinId,
            fileName: this._currentOptions.fileName
        });

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <!-- CSP: img-src data:/blob: enables PNG export and clipboard copy; connect-src lets the page fetch its own parser worker script, which must be started from a blob URL -->
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; worker-src ${webview.cspSource} blob:; connect-src ${webview.cspSource}; img-src data: blob:;">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>SQL Visualization</title>
    <style>
        body, html {
            margin: 0;
            padding: 0;
            width: 100%;
            height: 100vh;
            overflow: hidden;
        }
        #root {
            width: 100%;
            height: 100%;
        }
    </style>
</head>
<body>
    <div id="root"></div>
    <script nonce="${nonce}">
        // Ensure webpack chunk loading uses the CSP nonce
        window.__webpack_nonce__ = ${this._escapeForInlineScript(nonce)};

        // Typed bootstrap contract (kept alongside legacy window.* fields for compatibility).
        window.sqlCrackConfig = {
            customAggregateFunctions: ${this._escapeForInlineScript(runtimeConfig.customAggregateFunctions)},
            customWindowFunctions: ${this._escapeForInlineScript(runtimeConfig.customWindowFunctions)},
            initialSqlCode: ${this._escapeForInlineScript(sqlCode)},
            vscodeTheme: ${this._escapeForInlineScript(runtimeConfig.vscodeTheme)},
            isHighContrast: ${this._escapeForInlineScript(runtimeConfig.isHighContrast)},
            defaultDialect: ${this._escapeForInlineScript(options.dialect)},
            autoDetectDialect: ${this._escapeForInlineScript(runtimeConfig.autoDetectDialect)},
            fileName: ${this._escapeForInlineScript(options.fileName)},
            isPinnedView: ${this._escapeForInlineScript(this._isPinned)},
            pinId: ${this._escapeForInlineScript(this._pinId || null)},
            viewLocation: ${this._escapeForInlineScript(runtimeConfig.viewLocation)},
            defaultLayout: ${this._escapeForInlineScript(runtimeConfig.defaultLayout)},
            parserWorkerUri: ${this._escapeForInlineScript(parserWorkerUri.toString())},
            flowDirection: ${this._escapeForInlineScript('top-down')},
            persistedPinnedTabs: ${this._escapeForInlineScript(pinnedTabs)},
            initialUiState: ${this._escapeForInlineScript(initialUiState)},
            showDeadColumnHints: ${this._escapeForInlineScript(runtimeConfig.showDeadColumnHints)},
            combineDdlStatements: ${this._escapeForInlineScript(runtimeConfig.combineDdlStatements)},
            gridStyle: ${this._escapeForInlineScript(runtimeConfig.gridStyle)},
            nodeAccentPosition: ${this._escapeForInlineScript(runtimeConfig.nodeAccentPosition)},
            showMinimap: ${this._escapeForInlineScript(runtimeConfig.showMinimap)},
            colorblindMode: ${this._escapeForInlineScript(runtimeConfig.colorblindMode)},
            maxFileSizeKB: ${this._escapeForInlineScript(runtimeConfig.maxFileSizeKB)},
            maxStatements: ${this._escapeForInlineScript(runtimeConfig.maxStatements)},
            deferredQueryThreshold: ${this._escapeForInlineScript(runtimeConfig.deferredQueryThreshold)},
            parseTimeoutSeconds: ${this._escapeForInlineScript(runtimeConfig.parseTimeoutSeconds)},
            isFirstRun: ${this._escapeForInlineScript(isFirstRun)},
            debugLogging: ${this._escapeForInlineScript(runtimeConfig.debugLogging)}
        };

        // Legacy consumers receive the same config without duplicating SQL/pins.
        Object.assign(window, window.sqlCrackConfig);
        window.documentKey = ${this._escapeForInlineScript(options.documentUri?.toString() ?? options.fileName ?? null)};

        // VS Code API for messaging
        const vscode = acquireVsCodeApi();
        window.vscodeApi = vscode;
    </script>
    <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
    }

    public dispose() {
        if (this._disposed) { return; }
        this._disposed = true;

        if (this._isPinned && this._pinId) {
            VisualizationPanel.pinnedPanels.delete(this._pinId);
        } else {
            VisualizationPanel.currentPanel = undefined;
        }

        // Dispose listeners before the panel to prevent callbacks
        // firing on an already-disposed panel
        while (this._disposables.length) {
            const x = this._disposables.pop();
            if (x) {
                x.dispose();
            }
        }

        this._panel.dispose();
    }
}

function getNonce() {
    return createCspNonce();
}
