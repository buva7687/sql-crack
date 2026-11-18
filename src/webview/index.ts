// Polyfill for process (required by node-sql-parser)
import process from 'process/browser';
(window as unknown as { process: typeof process }).process = process;

import { configureCustomFunctions, configureParseTimeout, isCancelledBatchParseResult, parseAsync, parseBatchAsync, terminateWorker } from './parserClient';
import { setMinimapMode, MinimapMode } from './minimapVisibility';
import { detectDialect } from './sqlParser';
import { getComponentUiColors, setHighContrastMode } from './constants';
import { installCompactPanelLayout } from './ui/compactPanelLayout';
import { BatchParseResult, LayoutType, ParseError, ParseResult, QueryLineRange, SqlDialect } from './types';
import {
    initRenderer,
    cleanupRenderer,
    render,
    zoomIn,
    zoomOut,
    resetView,
    getZoomLevel,
    getViewState,
    setViewState,
    TabViewState,
    undoLayoutChange,
    redoLayoutChange,
    canUndoLayoutChanges,
    canRedoLayoutChanges,
    clearUndoHistory,
    exportToPng,
    exportToSvg,
    openExportPreview,
    exportToMermaid,
    copyToClipboard,
    setSearchBox,
    nextSearchResult,
    prevSearchResult,
    toggleLegend,
    toggleFocusMode,
    setFocusMode,
    getFocusMode,
    toggleSqlPreview,
    toggleColumnFlows,
    toggleHints,
    toggleFullscreen,
    toggleLayout,
    switchLayout,
    getCurrentLayout,
    isLegendVisible,
    isHintsVisible,
    isSqlPreviewVisible,
    isColumnFlowsVisible,
    isFocusModeEnabled,
    isFullscreen,
    toggleTheme,
    isDarkTheme,
    getKeyboardShortcuts,
    highlightNodeAtLine,
    copyMermaidToClipboard,
    showGlobalLoading,
    hideGlobalLoading,
    getLayoutHistoryState,
    restoreLayoutHistoryState,
    LayoutHistoryStateSnapshot,
    setColorblindMode as setRendererColorblindMode,
    updateMinimap,
} from './renderer';
import {
    emptyLayoutHistory,
    isValidDialect,
    isValidFocusMode,
    isValidLayoutType,
    isValidQueryIndex,
    isValidTabViewState,
    sanitizeLayoutHistory,
    toBoolean,
} from './state/persistedViewState';
import type { ColorblindMode } from '../shared/theme';
import type { SqlFlowRuntimeConfig, ViewLocation } from '../shared/messages/sqlFlowRuntimeConfig';
import { stripSqlComments } from '../shared/stringUtils';
import { normalizeAdvancedLimit } from '../shared/limits';
import { shouldSyncRuntimeDefaultDialect } from '../shared/dialect';
import { preprocessJinjaTemplates } from './parser/dialects/jinjaPreprocessor';

import {
    createToolbar,
    markRefreshButtonStale,
    markRefreshButtonInactive,
    clearRefreshButtonStale,
    updateErrorBadge,
    clearErrorBadge,
    updateAutoDetectIndicator,
    setErrorBadgeClickHandler,
    createBatchTabs,
    updateBatchTabs,
    getScopedAdjacentQueryIndex,
    showFirstRunOverlay,
    showCompareView,
    hideCompareView,
    isCompareViewActive,
    ToolbarCallbacks,
    ToolbarCleanup
} from './ui';
import {
    HINT_ACTION_EVENT_NAME,
    HintActionEventDetail,
    parseHintActionCommand,
} from './hintActions';
import { applyLineOffsetToResult } from './state/lineOffsets';

type HostPostMessagePayload = { command: string; [key: string]: unknown };

interface SqlCrackWebviewBootstrapConfig {
    customAggregateFunctions?: string[];
    customWindowFunctions?: string[];
    initialSqlCode: string;
    vscodeTheme: string;
    isHighContrast: boolean;
    defaultDialect: string;
    autoDetectDialect: boolean;
    fileName: string;
    isPinnedView: boolean;
    pinId: string | null;
    viewLocation: string;
    defaultLayout: string;
    parserWorkerUri: string;
    persistedPinnedTabs: Array<{ id: string; name: string; sql: string; dialect: string; timestamp: number; sourceDocumentUri?: string }>;
    initialUiState: unknown;
    showDeadColumnHints: boolean;
    combineDdlStatements: boolean;
    gridStyle: string;
    nodeAccentPosition: string;
    showMinimap: string;
    colorblindMode: ColorblindMode;
    maxFileSizeKB: number;
    maxStatements: number;
    deferredQueryThreshold: number;
    parseTimeoutSeconds: number;
    isFirstRun: boolean;
    debugLogging: boolean;
}

type SqlCrackRuntimeConfigUpdate = SqlFlowRuntimeConfig;

// Global type declarations
declare global {
    interface Window {
        initialSqlCode: string;
        vscodeTheme?: string;
        isHighContrast?: boolean;
        defaultDialect?: string;
        autoDetectDialect?: boolean;
        fileName?: string;
        /** Source document identity (URI, else file name) for the current SQL. */
        documentKey?: string | null;
        isPinnedView?: boolean;
        pinId?: string | null;
        viewLocation?: string;
        defaultLayout?: string;
        parserWorkerUri?: string;
        flowDirection?: string;
        showDeadColumnHints?: boolean;
        combineDdlStatements?: boolean;
        gridStyle?: string;
        nodeAccentPosition?: string;
        showMinimap?: string;
        colorblindMode?: ColorblindMode;
        maxFileSizeKB?: number;
        maxStatements?: number;
        deferredQueryThreshold?: number;
        parseTimeoutSeconds?: number;
        isFirstRun?: boolean;
        persistedPinnedTabs?: Array<{ id: string; name: string; sql: string; dialect: string; timestamp: number; sourceDocumentUri?: string }>;
        initialUiState?: unknown;
        debugLogging?: boolean;
        sqlCrackConfig?: Partial<SqlCrackWebviewBootstrapConfig>;
        vscodeApi?: {
            postMessage: (message: HostPostMessagePayload) => void;
        };
    }
}

/** Debug log helper - only outputs when debugLogging is enabled */
function debugLog(...args: unknown[]): void {
    if (window.debugLogging) {
        console.log(...args);
    }
}

// Current state
let currentDialect: SqlDialect =
    (window.sqlCrackConfig?.defaultDialect as SqlDialect) ||
    (window.defaultDialect as SqlDialect) ||
    'MySQL';
let batchResult: BatchParseResult | null = null;
let currentQueryIndex = 0;
let isStale: boolean = false;
let staleRefreshPending = false;
let toolbarCleanup: ToolbarCleanup | null = null;
let parseRequestId = 0;
let renderedParseRequestId = 0;
let pendingCursorLine: number | undefined;
let queryLoadingToken = 0;
let queryLoadingVisible = false;
// Monotonic token guarding async cursor-follow query switches. Rapid cursor
// movement can fire overlapping switches; only the latest token may complete
// the highlight, so stale switches don't fight the user's current position.
let cursorFollowToken = 0;
let userExplicitlySetDialect = false;
let lastParsedDialect: SqlDialect | null = null;
let compareModeActive = false;
let compareRequestId = 0;
let comparePending = false;
let isInactiveEditor = false;
let persistStateIntervalId: number | null = null;
let persistStateDebounceId: number | null = null;
let persistStateDirty = false;
/**
 * Document whose parse result is on screen. A refresh switches
 * window.documentKey before the new parse finishes, and the page being
 * replaced can still save; the host files each save under this key.
 */
let renderedDocumentKey: string | null = window.documentKey ?? window.fileName ?? null;
let applyInitialStatePending = true;
let dialectResyncAttempted = false;
let renderedQueryIndex = 0;
let cleanupDialectSuggestion: (() => void) | null = null;
let hintActionListenerRegistered = false;
const deferredQueryIndexes: Set<number> = new Set();
const hydrationPromises: Map<number, Promise<void>> = new Map();
const querySwitchPromises: Map<number, Promise<void>> = new Map();
const DEFERRED_QUERY_THRESHOLD = 50;

function beginQueryLoading(): number {
    const token = ++queryLoadingToken;
    queryLoadingVisible = true;
    showGlobalLoading('Loading query details...');
    return token;
}

function endQueryLoading(token: number): void {
    if (token !== queryLoadingToken) {
        return;
    }
    queryLoadingVisible = false;
    hideGlobalLoading();
}

function cancelQueryLoading(): void {
    queryLoadingToken++;
    if (queryLoadingVisible) {
        queryLoadingVisible = false;
        hideGlobalLoading();
    }
}

// Store view state per query index for zoom/pan persistence
const queryViewStates: Map<number, TabViewState> = new Map();

interface PersistedRendererUiState {
    viewState: TabViewState;
    layout: LayoutType;
    legendVisible: boolean;
    hintsVisible: boolean;
    sqlPreviewVisible: boolean;
    columnFlowsVisible: boolean;
    focusMode: ReturnType<typeof getFocusMode>;
    focusModeEnabled: boolean;
    layoutHistory: LayoutHistoryStateSnapshot;
}

interface PersistedWebviewState {
    version: 1;
    currentDialect: SqlDialect;
    currentQueryIndex: number;
    userExplicitlySetDialect: boolean;
    compareModeActive: boolean;
    queryViewStates: Array<{ queryIndex: number; viewState: TabViewState }>;
    renderer: PersistedRendererUiState;
}

function hasExecutableSql(sql: string): boolean {
    const { rewritten } = preprocessJinjaTemplates(sql);
    return stripSqlComments(rewritten, { preserveHashTempIdentifiers: false }).trim().length > 0;
}


function normalizeRuntimeConfig(): { maxFileSizeKB: number; maxStatements: number; deferredQueryThreshold: number; parseTimeoutSeconds: number } {
    const maxFileSizeKB = normalizeAdvancedLimit(window.sqlCrackConfig?.maxFileSizeKB ?? window.maxFileSizeKB, 100, 10, 10000);
    const maxStatements = normalizeAdvancedLimit(window.sqlCrackConfig?.maxStatements ?? window.maxStatements, 50, 1, 500);
    const deferredQueryThreshold = normalizeAdvancedLimit(window.sqlCrackConfig?.deferredQueryThreshold ?? window.deferredQueryThreshold, DEFERRED_QUERY_THRESHOLD, 1, 500);
    const parseTimeoutSeconds = normalizeAdvancedLimit(window.sqlCrackConfig?.parseTimeoutSeconds ?? window.parseTimeoutSeconds, 5, 1, 60);

    window.maxFileSizeKB = maxFileSizeKB;
    window.maxStatements = maxStatements;
    window.deferredQueryThreshold = deferredQueryThreshold;
    window.parseTimeoutSeconds = parseTimeoutSeconds;

    return { maxFileSizeKB, maxStatements, deferredQueryThreshold, parseTimeoutSeconds };
}

function normalizeRuntimeConfigUpdate(raw: unknown): SqlCrackRuntimeConfigUpdate | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }

    const payload = raw as Record<string, unknown>;
    const normalizeBool = (value: unknown, fallback: boolean): boolean =>
        typeof value === 'boolean' ? value : fallback;
    const normalizeEnum = (value: unknown, allowed: string[], fallback: string): string =>
        typeof value === 'string' && allowed.includes(value) ? value : fallback;

    return {
        vscodeTheme: normalizeEnum(payload.vscodeTheme, ['light', 'dark'], (window.vscodeTheme || 'dark')) as 'light' | 'dark',
        isHighContrast: normalizeBool(payload.isHighContrast, window.isHighContrast === true),
        defaultDialect: typeof payload.defaultDialect === 'string'
            ? payload.defaultDialect
            : (window.defaultDialect || 'MySQL'),
        autoDetectDialect: normalizeBool(payload.autoDetectDialect, (window.autoDetectDialect ?? true) !== false),
        viewLocation: normalizeEnum(payload.viewLocation, ['beside', 'tab'], window.viewLocation || 'tab') as ViewLocation,
        defaultLayout: normalizeEnum(payload.defaultLayout, ['vertical', 'horizontal', 'compact', 'force', 'radial'], window.defaultLayout || 'vertical'),
        showDeadColumnHints: normalizeBool(payload.showDeadColumnHints, (window.showDeadColumnHints ?? true) !== false),
        combineDdlStatements: normalizeBool(payload.combineDdlStatements, window.combineDdlStatements === true),
        gridStyle: normalizeEnum(payload.gridStyle, ['dots', 'lines', 'none'], window.gridStyle || 'lines'),
        nodeAccentPosition: normalizeEnum(payload.nodeAccentPosition, ['left', 'bottom'], window.nodeAccentPosition || 'left'),
        showMinimap: normalizeEnum(payload.showMinimap, ['auto', 'always', 'never'], window.showMinimap || 'auto'),
        colorblindMode: normalizeEnum(
            payload.colorblindMode,
            ['off', 'deuteranopia', 'protanopia', 'tritanopia'],
            (window.colorblindMode || 'off')
        ) as ColorblindMode,
        maxFileSizeKB: normalizeAdvancedLimit(payload.maxFileSizeKB, window.maxFileSizeKB || 100, 10, 10000),
        maxStatements: normalizeAdvancedLimit(payload.maxStatements, window.maxStatements || 50, 1, 500),
        deferredQueryThreshold: normalizeAdvancedLimit(payload.deferredQueryThreshold, window.deferredQueryThreshold || DEFERRED_QUERY_THRESHOLD, 1, 500),
        parseTimeoutSeconds: normalizeAdvancedLimit(payload.parseTimeoutSeconds, window.parseTimeoutSeconds || 5, 1, 60),
        debugLogging: normalizeBool(payload.debugLogging, window.debugLogging === true),
        customAggregateFunctions: Array.isArray(payload.customAggregateFunctions) ? payload.customAggregateFunctions.filter((value): value is string => typeof value === 'string') : (window.sqlCrackConfig?.customAggregateFunctions || []),
        customWindowFunctions: Array.isArray(payload.customWindowFunctions) ? payload.customWindowFunctions.filter((value): value is string => typeof value === 'string') : (window.sqlCrackConfig?.customWindowFunctions || []),
    };
}

function applyRuntimeConfigUpdate(rawConfig: unknown): void {
    const config = normalizeRuntimeConfigUpdate(rawConfig);
    if (!config) {
        return;
    }

    const previous = {
        customAggregateFunctions: JSON.stringify(window.sqlCrackConfig?.customAggregateFunctions || []),
        customWindowFunctions: JSON.stringify(window.sqlCrackConfig?.customWindowFunctions || []),
        vscodeTheme: window.vscodeTheme || 'dark',
        isHighContrast: window.isHighContrast === true,
        autoDetectDialect: (window.autoDetectDialect ?? true) !== false,
        defaultDialect: window.defaultDialect || currentDialect,
        showDeadColumnHints: (window.showDeadColumnHints ?? true) !== false,
        combineDdlStatements: window.combineDdlStatements === true,
        gridStyle: window.gridStyle || 'lines',
        nodeAccentPosition: window.nodeAccentPosition || 'left',
        showMinimap: window.showMinimap || 'auto',
        maxFileSizeKB: window.maxFileSizeKB || 100,
        maxStatements: window.maxStatements || 50,
        deferredQueryThreshold: window.deferredQueryThreshold || DEFERRED_QUERY_THRESHOLD,
    };

    window.sqlCrackConfig = {
        ...(window.sqlCrackConfig || {}),
        ...config,
    };
    window.vscodeTheme = config.vscodeTheme;
    window.isHighContrast = config.isHighContrast;
    setHighContrastMode(config.isHighContrast);
    window.defaultDialect = config.defaultDialect;
    window.autoDetectDialect = config.autoDetectDialect;
    window.viewLocation = config.viewLocation;
    window.defaultLayout = config.defaultLayout;
    window.showDeadColumnHints = config.showDeadColumnHints;
    window.combineDdlStatements = config.combineDdlStatements;
    window.gridStyle = config.gridStyle;
    window.nodeAccentPosition = config.nodeAccentPosition;
    window.showMinimap = config.showMinimap;
    window.colorblindMode = config.colorblindMode;
    window.maxFileSizeKB = config.maxFileSizeKB;
    window.maxStatements = config.maxStatements;
    window.deferredQueryThreshold = config.deferredQueryThreshold;
    window.parseTimeoutSeconds = config.parseTimeoutSeconds;
    window.debugLogging = config.debugLogging;

    setMinimapMode(config.showMinimap as MinimapMode);
    if (previous.showMinimap !== config.showMinimap) {
        updateMinimap();
    }
    configureParseTimeout(config.parseTimeoutSeconds * 1000);
    configureCustomFunctions(config.customAggregateFunctions || [], config.customWindowFunctions || []);
    setRendererColorblindMode(config.colorblindMode);

    const requestedDefaultDialect = normalizeSqlDialect(config.defaultDialect);
    const defaultDialectChanged = previous.defaultDialect !== config.defaultDialect;
    const autoDetectChanged = previous.autoDetectDialect !== config.autoDetectDialect;
    if (
        requestedDefaultDialect &&
        shouldSyncRuntimeDefaultDialect(
            previous.defaultDialect,
            requestedDefaultDialect,
            currentDialect,
            config.autoDetectDialect,
            userExplicitlySetDialect
        )
    ) {
        currentDialect = requestedDefaultDialect;
        const dialectSelect = document.getElementById('dialect-select') as HTMLSelectElement | null;
        if (dialectSelect) {
            dialectSelect.value = currentDialect;
        }
    }
    if (!config.autoDetectDialect || defaultDialectChanged || autoDetectChanged) {
        updateAutoDetectIndicator(null);
    }

    const isDark = config.vscodeTheme !== 'light';
    if (previous.vscodeTheme !== config.vscodeTheme || previous.isHighContrast !== config.isHighContrast) {
        toggleTheme(isDark);
    } else if (previous.gridStyle !== config.gridStyle || previous.nodeAccentPosition !== config.nodeAccentPosition) {
        // Re-apply existing theme to refresh style-dependent visuals without changing theme mode.
        toggleTheme(isDarkTheme());
    }

    const requiresRevisualize =
        autoDetectChanged ||
        defaultDialectChanged ||
        previous.customAggregateFunctions !== JSON.stringify(config.customAggregateFunctions || []) ||
        previous.customWindowFunctions !== JSON.stringify(config.customWindowFunctions || []) ||
        previous.showDeadColumnHints !== config.showDeadColumnHints ||
        previous.combineDdlStatements !== config.combineDdlStatements ||
        previous.maxFileSizeKB !== config.maxFileSizeKB ||
        previous.maxStatements !== config.maxStatements ||
        previous.deferredQueryThreshold !== config.deferredQueryThreshold;

    if (requiresRevisualize) {
        const sql = window.initialSqlCode || '';
        if (sql) {
            void visualize(sql);
        }
    }
}

function isDialectAutoDetectionEnabled(): boolean {
    return (window.sqlCrackConfig?.autoDetectDialect ?? window.autoDetectDialect) !== false;
}

function syncRefreshButtonState(): void {
    if (isInactiveEditor) {
        markRefreshButtonInactive();
        return;
    }
    if (isStale) {
        markRefreshButtonStale();
        return;
    }
    clearRefreshButtonStale();
}

function buildFallbackQueryErrorResult(sql: string, message: string) {
    return {
        nodes: [],
        edges: [],
        stats: {
            tables: 0,
            joins: 0,
            subqueries: 0,
            ctes: 0,
            aggregations: 0,
            windowFunctions: 0,
            unions: 0,
            conditions: 0,
            complexity: 'Simple' as const,
            complexityScore: 0,
        },
        hints: [],
        sql,
        columnLineage: [],
        columnFlows: [],
        tableUsage: new Map<string, number>(),
        error: message,
    };
}

function normalizeSqlDialect(token: string): SqlDialect | null {
    const normalized = token.trim().toLowerCase();
    const map: Record<string, SqlDialect> = {
        mysql: 'MySQL',
        postgresql: 'PostgreSQL',
        postgres: 'PostgreSQL',
        transactsql: 'TransactSQL',
        'sql server': 'TransactSQL',
        sqlserver: 'TransactSQL',
        snowflake: 'Snowflake',
        bigquery: 'BigQuery',
        redshift: 'Redshift',
        hive: 'Hive',
        databricks: 'Databricks',
        spark: 'Databricks',
        sparksql: 'Databricks',
        'spark sql': 'Databricks',
        delta: 'Databricks',
        athena: 'Athena',
        trino: 'Trino',
        mariadb: 'MariaDB',
        sqlite: 'SQLite',
        oracle: 'Oracle',
        teradata: 'Teradata',
    };
    return map[normalized] ?? null;
}

function setDialectAndVisualize(dialect: SqlDialect): void {
    if (currentDialect === dialect) {
        return;
    }
    userExplicitlySetDialect = true;
    currentDialect = dialect;
    updateAutoDetectIndicator(null);
    const dialectSelect = document.getElementById('dialect-select') as HTMLSelectElement | null;
    if (dialectSelect) {
        dialectSelect.value = dialect;
    }
    const sql = window.initialSqlCode || '';
    if (sql) {
        void visualize(sql);
    }
}

function getSuggestedDialectFromMessage(message: string): SqlDialect | null {
    const candidates = [
        ...Array.from(message.matchAll(/try\s+([a-zA-Z ]+?)\s+dialect/gi)).map(match => match[1]),
        ...Array.from(message.matchAll(/try\s+([a-zA-Z ]+?)\s+or\s+([a-zA-Z ]+?)\s+dialect/gi)).flatMap(match => [match[1], match[2]]),
    ];
    for (const candidate of candidates) {
        const dialect = normalizeSqlDialect(candidate);
        if (dialect) {
            return dialect;
        }
    }
    return null;
}

function clearDialectSwitchSuggestion(): void {
    cleanupDialectSuggestion?.();
    cleanupDialectSuggestion = null;
}

function applyDialectSwitchSuggestionTheme(card: HTMLElement, button: HTMLButtonElement, dark: boolean): void {
    const theme = getComponentUiColors(dark);
    card.style.background = theme.surfaceElevated;
    card.style.borderColor = theme.border;
    card.style.color = theme.textBright;
    card.style.boxShadow = theme.shadow;
    button.style.background = theme.accentBg;
    button.style.borderColor = theme.accent;
    button.style.color = theme.textBright;
}

function showDialectSwitchSuggestion(dialect: SqlDialect, sql: string): void {
    clearDialectSwitchSuggestion();
    const root = document.getElementById('root');
    if (!root) {
        return;
    }

    const card = document.createElement('div');
    card.id = 'dialect-switch-suggestion';
    card.style.cssText = `
        position: absolute;
        top: 56px;
        right: 12px;
        z-index: 3000;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 8px 10px;
        border-radius: 8px;
        font-size: 12px;
        border: 1px solid transparent;
    `;

    const message = document.createElement('span');
    message.textContent = `Parser hint: switch to ${dialect}?`;
    card.appendChild(message);

    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `Switch to ${dialect}`;
    button.style.cssText = `
        border: 1px solid transparent;
        border-radius: 6px;
        padding: 4px 8px;
        cursor: pointer;
        font-size: 11px;
        font-weight: 600;
    `;
    card.appendChild(button);

    const updateTheme = (dark: boolean): void => {
        applyDialectSwitchSuggestionTheme(card, button, dark);
    };
    updateTheme(isDarkTheme());

    const onClick = (): void => {
        clearDialectSwitchSuggestion();
        setDialectAndVisualize(dialect);
    };
    button.addEventListener('click', onClick);

    const onMouseEnter = (): void => {
        const theme = getComponentUiColors(isDarkTheme());
        button.style.background = theme.accentBgStrong;
    };
    const onMouseLeave = (): void => {
        const theme = getComponentUiColors(isDarkTheme());
        button.style.background = theme.accentBg;
    };
    button.addEventListener('mouseenter', onMouseEnter);
    button.addEventListener('mouseleave', onMouseLeave);

    const themeChangeHandler = ((event: CustomEvent<{ dark: boolean }>) => {
        updateTheme(Boolean(event.detail?.dark));
    }) as EventListener;
    document.addEventListener('theme-change', themeChangeHandler);

    root.appendChild(card);

    cleanupDialectSuggestion = () => {
        button.removeEventListener('click', onClick);
        button.removeEventListener('mouseenter', onMouseEnter);
        button.removeEventListener('mouseleave', onMouseLeave);
        document.removeEventListener('theme-change', themeChangeHandler);
        card.remove();
    };
}

function capturePersistedState(): PersistedWebviewState {
    const persistedQueryViewStates = new Map(queryViewStates);
    // The renderer may still show the previous query while a deferred target is
    // hydrating. Record the live viewport under the query actually on screen.
    persistedQueryViewStates.set(renderedQueryIndex, getViewState());
    return {
        version: 1,
        currentDialect,
        currentQueryIndex,
        userExplicitlySetDialect,
        compareModeActive,
        queryViewStates: Array.from(persistedQueryViewStates.entries()).map(([queryIndex, viewState]) => ({ queryIndex, viewState })),
        renderer: {
            viewState: getViewState(),
            layout: getCurrentLayout(),
            legendVisible: isLegendVisible(),
            hintsVisible: isHintsVisible(),
            sqlPreviewVisible: isSqlPreviewVisible(),
            columnFlowsVisible: isColumnFlowsVisible(),
            focusMode: getFocusMode(),
            focusModeEnabled: isFocusModeEnabled(),
            layoutHistory: getLayoutHistoryState(),
        },
    };
}

/**
 * Whether the on-screen state may be saved. Until the saved state is restored
 * the page shows defaults, and while a refresh loads another document the
 * state is already reset for it but still shows the previous document's
 * result; saving either would overwrite a document's real state.
 */
function canPersistUiState(): boolean {
    return !applyInitialStatePending
        && renderedDocumentKey === (window.documentKey ?? window.fileName ?? null);
}

/** Returns false when saving is deferred (see canPersistUiState). */
function persistUiStateNow(): boolean {
    if (!window.vscodeApi || !canPersistUiState()) {
        return false;
    }
    window.vscodeApi.postMessage({
        command: 'persistUiState',
        state: capturePersistedState(),
        documentKey: renderedDocumentKey,
    });
    return true;
}

function schedulePersistUiState(delayMs = 150): void {
    if (!window.vscodeApi) {
        return;
    }
    persistStateDirty = true;
    if (persistStateDebounceId !== null) {
        window.clearTimeout(persistStateDebounceId);
    }
    persistStateDebounceId = window.setTimeout(() => {
        persistStateDebounceId = null;
        if (persistUiStateNow()) {
            persistStateDirty = false;
        }
    }, delayMs);
}

function parseInitialUiState(raw: unknown): PersistedWebviewState | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const candidate = raw as Partial<PersistedWebviewState>;
    if (candidate.version !== 1 || !candidate.renderer || !Array.isArray(candidate.queryViewStates)) {
        return null;
    }
    if (!isValidTabViewState(candidate.renderer.viewState)) {
        // The blob's own viewport is corrupt; treat the whole record as
        // untrustworthy rather than restoring it piecemeal.
        return null;
    }
    // A non-integer index clamps to NaN downstream and slips past the range
    // guard in performSwitchToQueryIndex.
    if (!isValidQueryIndex(candidate.currentQueryIndex)) {
        return null;
    }
    // currentDialect reaches the parser via visualize(); renderer.layout is
    // handed to switchLayout() and drives edge geometry; renderer.focusMode is
    // handed to setFocusMode(). All three are restored outside the
    // layout-history snapshot and so need the same checks applied there.
    if (!isValidDialect(candidate.currentDialect)
        || !isValidLayoutType(candidate.renderer.layout)
        || !isValidFocusMode(candidate.renderer.focusMode)) {
        return null;
    }
    const sanitized = candidate as PersistedWebviewState;
    // Cosmetic toggles are read in boolean position only, so coerce them
    // instead of discarding an otherwise-valid record.
    sanitized.userExplicitlySetDialect = toBoolean(sanitized.userExplicitlySetDialect);
    sanitized.compareModeActive = toBoolean(sanitized.compareModeActive);
    sanitized.renderer.legendVisible = toBoolean(sanitized.renderer.legendVisible);
    sanitized.renderer.hintsVisible = toBoolean(sanitized.renderer.hintsVisible);
    sanitized.renderer.sqlPreviewVisible = toBoolean(sanitized.renderer.sqlPreviewVisible);
    sanitized.renderer.columnFlowsVisible = toBoolean(sanitized.renderer.columnFlowsVisible);
    sanitized.renderer.focusModeEnabled = toBoolean(sanitized.renderer.focusModeEnabled);
    sanitized.queryViewStates = sanitized.queryViewStates.filter(entry => isValidTabViewState(entry?.viewState));
    sanitized.renderer.layoutHistory =
        (sanitizeLayoutHistory(sanitized.renderer.layoutHistory) as LayoutHistoryStateSnapshot | null)
        ?? (emptyLayoutHistory() as LayoutHistoryStateSnapshot);
    return sanitized;
}

async function applyInitialUiStateIfAvailable(): Promise<void> {
    if (!applyInitialStatePending || !batchResult) {
        return;
    }
    const state = parseInitialUiState(window.initialUiState);
    if (!state) {
        // Nothing (valid) to restore, so saving can start.
        applyInitialStatePending = false;
        return;
    }
    if (batchResult.queries.length === 0) {
        return;
    }

    userExplicitlySetDialect = state.userExplicitlySetDialect;

    // If the restored dialect differs from the dialect used for the current parse,
    // re-visualize with the restored dialect instead of applying stale view state
    if (state.userExplicitlySetDialect
        && !dialectResyncAttempted
        && state.currentDialect !== lastParsedDialect
        && lastParsedDialect !== null) {
        dialectResyncAttempted = true;
        currentDialect = state.currentDialect;
        const dialectSelect = document.getElementById('dialect-select') as HTMLSelectElement | null;
        if (dialectSelect) {
            dialectSelect.value = currentDialect;
        }
        const sql = window.initialSqlCode || '';
        if (sql) {
            void visualize(sql);
        }
        return;
    }

    currentDialect = state.userExplicitlySetDialect
        ? state.currentDialect
        : (lastParsedDialect || currentDialect);
    const dialectSelect = document.getElementById('dialect-select') as HTMLSelectElement | null;
    if (dialectSelect) {
        dialectSelect.value = currentDialect;
    }

    queryViewStates.clear();
    for (const entry of state.queryViewStates) {
        if (entry.queryIndex >= 0 && entry.queryIndex < batchResult.queries.length) {
            queryViewStates.set(entry.queryIndex, entry.viewState);
        }
    }

    const targetIndex = Math.max(0, Math.min(state.currentQueryIndex, batchResult.queries.length - 1));
    if (targetIndex !== currentQueryIndex) {
        await switchToQueryIndex(targetIndex, { skipSaveCurrent: true });
    }

    const activeQueryViewState = queryViewStates.get(currentQueryIndex) || state.renderer.viewState;
    if (activeQueryViewState) {
        setViewState(activeQueryViewState);
    }

    const restoreHistory = () => {
        restoreLayoutHistoryState(state.renderer.layoutHistory);
        // The history snapshot carries the viewport of the last recorded
        // layout change. Wheel zoom and pan are not recorded, so the persisted
        // viewport is newer; apply it last.
        if (activeQueryViewState) {
            setViewState(activeQueryViewState);
        }
        applyInitialStatePending = false;
        if (persistStateDirty) {
            schedulePersistUiState();
        }
    };
    if (state.renderer.layout !== getCurrentLayout()) {
        switchLayout(state.renderer.layout, { recordHistory: false, onComplete: restoreHistory });
    } else {
        restoreHistory();
    }
    toggleLegend(state.renderer.legendVisible);
    toggleHints(state.renderer.hintsVisible);
    toggleSqlPreview(state.renderer.sqlPreviewVisible);
    toggleColumnFlows(state.renderer.columnFlowsVisible);
    if (state.renderer.focusModeEnabled) {
        setFocusMode(state.renderer.focusMode);
        toggleFocusMode(true);
    } else {
        toggleFocusMode(false);
    }
}

function clearDeferredQueryState(): void {
    deferredQueryIndexes.clear();
    hydrationPromises.clear();
    querySwitchPromises.clear();
}

function compactBatchResultMemory(result: BatchParseResult, activeIndex: number, deferredQueryThreshold: number = DEFERRED_QUERY_THRESHOLD): void {
    clearDeferredQueryState();
    if (result.queries.length <= deferredQueryThreshold) {
        return;
    }

    result.queries.forEach((query, index) => {
        if (index === activeIndex || query.error) {
            return;
        }

        const compacted: ParseResult = {
            ...query,
            nodes: [],
            edges: [],
            hints: [],
            columnLineage: [],
            columnFlows: [],
            tableUsage: new Map<string, number>(),
        };
        result.queries[index] = compacted;
        deferredQueryIndexes.add(index);
    });
}

async function hydrateQueryIfNeeded(queryIndex: number): Promise<void> {
    if (!batchResult || !deferredQueryIndexes.has(queryIndex)) {
        return;
    }

    await reparseStoredQuery(queryIndex, 'Failed to hydrate deferred query');
}

async function reparseStoredQuery(queryIndex: number, fallbackMessage: string): Promise<void> {
    if (!batchResult) {
        return;
    }

    const existingPromise = hydrationPromises.get(queryIndex);
    if (existingPromise) {
        await existingPromise;
        return;
    }

    const parseToken = parseRequestId;
    // visualize() bumps parseRequestId before the new result replaces
    // batchResult, so the token alone cannot tell a hydration started during
    // a refresh apart from one for the new result. Pin the owning batch.
    const owningBatch = batchResult;
    const query = owningBatch.queries[queryIndex];
    const querySql = query?.sql;
    if (!querySql) {
        deferredQueryIndexes.delete(queryIndex);
        return;
    }

    const hydrationPromise = (async () => {
        const runtimeConfig = normalizeRuntimeConfig();
        const hydrated = await parseBatchAsync(
            querySql,
            currentDialect,
            {
                maxSqlSizeBytes: Math.max(runtimeConfig.maxFileSizeKB * 1024, querySql.length + 1024),
                maxQueryCount: Number.POSITIVE_INFINITY,
            },
            {
                combineDdlStatements: window.combineDdlStatements === true,
                allowDialectFallback: isDialectAutoDetectionEnabled(),
            },
            'independent'
        );

        if (batchResult !== owningBatch || parseToken !== parseRequestId) {
            return;
        }
        // A newer full parse/interaction may intentionally cancel this
        // background hydration. Keep the compacted query deferred so a later
        // visit can retry it; never cache the cancellation sentinel as a query
        // parse error.
        if (isCancelledBatchParseResult(hydrated)) {
            return;
        }

        let hydratedQuery = hydrated.queries[0] || buildFallbackQueryErrorResult(querySql, fallbackMessage);
        if (!hydratedQuery.error && hydratedQuery.nodes.length === 0 && hasExecutableSql(querySql)) {
            hydratedQuery = buildFallbackQueryErrorResult(querySql, fallbackMessage);
        }
        hydratedQuery.sql = querySql;
        if (query.partial) {
            hydratedQuery.partial = true;
        }
        if (query.error && !hydratedQuery.error) {
            hydratedQuery.error = query.error;
        }

        const lineRange = owningBatch.queryLineRanges?.[queryIndex];
        if (lineRange?.startLine && lineRange.startLine > 0) {
            const lineOffset = lineRange.startLine - 1;
            applyLineOffsetToResult(hydratedQuery, lineOffset);
        }

        replaceQueryResult(owningBatch, queryIndex, hydratedQuery);
        deferredQueryIndexes.delete(queryIndex);
    })();

    hydrationPromises.set(queryIndex, hydrationPromise);
    try {
        await hydrationPromise;
    } finally {
        // A newer batch may have started its own hydration for this index.
        if (hydrationPromises.get(queryIndex) === hydrationPromise) {
            hydrationPromises.delete(queryIndex);
        }
    }
}

/** Apply presentation settings to every accepted result, including deferred reparses. */
function applyQuerySettings(query: ParseResult): void {
    if (window.showDeadColumnHints !== false) { return; }
    query.hints = query.hints.filter(hint => !hint.message.toLowerCase().includes('dead column'));
    const filterWarnings = (nodes: ParseResult['nodes']): void => {
        for (const node of nodes) {
            if (node.warnings) {
                node.warnings = node.warnings.filter(warning => warning.type !== 'dead-column');
            }
            if (node.children) { filterWarnings(node.children); }
        }
    };
    filterWarnings(query.nodes);
}

/**
 * Replace one query's result in place (hydration, recovery) and keep the
 * batch's error totals and the toolbar error badge in step with it, using the
 * same definitions as parseSqlBatch: a query with `error` is failed.
 */
function replaceQueryResult(batch: BatchParseResult, queryIndex: number, result: ParseResult): void {
    applyQuerySettings(result);
    batch.queries[queryIndex] = result;
    const otherErrors = (batch.parseErrors || []).filter(error => error.queryIndex !== queryIndex);
    if (result.error) {
        const existing = batch.parseErrors?.find(error => error.queryIndex === queryIndex);
        const querySql = result.sql || '';
        otherErrors.push(existing ?? {
            queryIndex,
            line: batch.queryLineRanges?.[queryIndex]?.startLine,
            message: result.error,
            sql: querySql.substring(0, 500) + (querySql.length > 500 ? '...' : ''),
        });
        otherErrors.sort((a, b) => a.queryIndex - b.queryIndex);
    }
    batch.parseErrors = otherErrors.length > 0 ? otherErrors : undefined;
    batch.errorCount = batch.queries.filter(query => query.error).length;
    batch.successCount = batch.queries.length - batch.errorCount;
    if (batch === batchResult) {
        syncErrorBadge();
        // A background hydration can settle after the user switches away;
        // its switch then skips rendering, but the tab status still changed.
        updateBatchTabsUI();
    }
}

function syncErrorBadge(): void {
    const owningBatch = batchResult;
    if (!owningBatch || !owningBatch.errorCount) {
        clearErrorBadge();
        return;
    }
    const errorDetails = (owningBatch.parseErrors || []).map(e => {
        const lineRange = owningBatch.queryLineRanges?.[e.queryIndex];
        const sourceLine = extractSourceLineFromParseError(e, lineRange);
        return {
            queryIndex: e.queryIndex,
            message: e.message.length > 100 ? e.message.substring(0, 100) + '...' : e.message,
            line: e.line,
            sourceLine
        };
    });
    updateErrorBadge(owningBatch.errorCount, errorDetails);
}

function recoverQueryVisualization(queryIndex: number): void {
    if (!batchResult) {
        return;
    }

    const recoverToken = parseRequestId;
    const owningBatch = batchResult;
    const querySql = owningBatch.queries[queryIndex]?.sql || '';
    const fallbackMessage = deferredQueryIndexes.has(queryIndex)
        ? 'Failed to hydrate deferred query'
        : 'Failed to recover query visualization';

    const loadingToken = beginQueryLoading();
    void reparseStoredQuery(queryIndex, fallbackMessage)
        .catch((error) => {
            if (batchResult !== owningBatch || parseRequestId !== recoverToken) {
                return;
            }
            const message = error instanceof Error ? error.message : fallbackMessage;
            replaceQueryResult(owningBatch, queryIndex, buildFallbackQueryErrorResult(querySql, message));
            deferredQueryIndexes.delete(queryIndex);
        })
        .finally(() => {
            if (batchResult !== owningBatch || parseRequestId !== recoverToken || currentQueryIndex !== queryIndex) {
                return;
            }
            endQueryLoading(loadingToken);
            updateBatchTabsUI();
            renderCurrentQuery();
        });
}

function truncateSourceLine(line: string, maxLength = 120): string {
    return line.length > maxLength ? `${line.substring(0, maxLength)}...` : line;
}

function extractSourceLineFromParseError(parseError: ParseError, lineRange?: QueryLineRange): string | undefined {
    if (!parseError.sql) {
        return undefined;
    }

    const lines = parseError.sql.split('\n');
    const candidateLines: number[] = [];

    if (Number.isFinite(parseError.line)) {
        const errorLine = parseError.line as number;
        candidateLines.push(errorLine);

        // parseSqlBatch offsets to absolute file lines; convert to statement-relative when possible.
        if (lineRange?.startLine && lineRange.startLine > 0) {
            candidateLines.push(errorLine - lineRange.startLine + 1);
        }
    }

    for (const candidate of candidateLines) {
        if (candidate >= 1 && candidate <= lines.length) {
            const raw = lines[candidate - 1]?.trim();
            if (raw) {
                return truncateSourceLine(raw);
            }
        }
    }

    const firstNonEmpty = lines.find(line => line.trim().length > 0)?.trim();
    return firstNonEmpty ? truncateSourceLine(firstNonEmpty) : undefined;
}

function handleHintActionCommand(command: string): void {
    const parsedAction = parseHintActionCommand(command, normalizeSqlDialect);
    if (parsedAction.type !== 'switchDialect') {
        return;
    }
    setDialectAndVisualize(parsedAction.dialect);
}

function setupHintActionListener(): void {
    if (hintActionListenerRegistered) {
        return;
    }
    hintActionListenerRegistered = true;

    document.addEventListener(HINT_ACTION_EVENT_NAME, (event: Event) => {
        const detail = (event as CustomEvent<HintActionEventDetail>).detail;
        handleHintActionCommand(detail?.command || '');
    });
}

// Initialize when DOM is ready (guard against cached webview where DOMContentLoaded already fired)
function setup(): void {
    setupHintActionListener();
    init();
    setupVSCodeMessageListener();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setup);
} else {
    setup();
}

// ============================================================
// VS Code Message Handling
// ============================================================

function setupVSCodeMessageListener(): void {
    window.addEventListener('message', (event) => {
        try {
            const message = event.data;
            switch (message.command) {
                case 'refresh':
                    handleRefresh(message.sql, message.options, message.documentKey);
                    break;
                case 'cursorPosition':
                    void handleCursorPosition(message.line);
                    break;
                case 'switchToQuery':
                    handleSwitchToQuery(message.queryIndex);
                    break;
                case 'runtimeConfig':
                    applyRuntimeConfigUpdate(message.config);
                    break;
                case 'markStale':
                    markAsStale(message.refreshPending !== false);
                    break;
                case 'setEditorActivity':
                    isInactiveEditor = message.isSqlLikeActiveEditor !== true;
                    syncRefreshButtonState();
                    break;
                case 'viewLocationOptions':
                case 'pinCreated':
                    // The host sends the current pin list after pin/unpin so
                    // Compare picks its baseline from real pins, not the list
                    // captured when this page was built.
                    if (Array.isArray(message.pinnedTabs)) {
                        window.persistedPinnedTabs = message.pinnedTabs;
                        document.dispatchEvent(new CustomEvent('pinned-tabs-changed', {
                            detail: { pins: message.pinnedTabs },
                        }));
                    }
                    break;
            }
        } catch (err) {
            console.error('[SQL Flow] Message handler error:', err);
        }
    });
}

function handleRefresh(
    sql: string,
    options: { dialect: string; fileName: string },
    documentKey?: string | null
): void {
    window.initialSqlCode = sql;
    // Refreshes of the same document keep the selected query (visualize()
    // clamps it to the new statement count); a different document starts at Q1.
    const nextDocumentKey = documentKey ?? options.fileName ?? null;
    if (nextDocumentKey !== (window.documentKey ?? window.fileName ?? null)) {
        // Save the outgoing document's state before resetting it for the new
        // one; saves then pause until the new document's result is on screen.
        if (persistStateDebounceId !== null) {
            window.clearTimeout(persistStateDebounceId);
            persistStateDebounceId = null;
        }
        persistUiStateNow();
        currentQueryIndex = 0;
        pendingCursorLine = undefined;
    }
    window.documentKey = nextDocumentKey;
    window.fileName = options.fileName;
    if (!userExplicitlySetDialect) {
        currentDialect = options.dialect as SqlDialect;
    }
    updateAutoDetectIndicator(null);

    const dialectSelect = document.getElementById('dialect-select') as HTMLSelectElement;
    if (dialectSelect) {
        dialectSelect.value = currentDialect;
    }

    hideCompareView();
    setCompareModeState(false);
    void visualize(sql);
    clearStaleIndicator();
    schedulePersistUiState();
}

/**
 * Map an editor cursor line to the query that owns it using the parser's
 * authoritative line ranges, then (if needed) switch to that query before
 * highlighting the matching node. Guarded by a request token so a fast burst of
 * cursor moves resolves to only the latest target.
 */
function findQueryIndexForLine(line: number): number | null {
    const ranges = batchResult?.queryLineRanges;
    if (!ranges) {
        return null;
    }

    for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i];
        if (range && line >= range.startLine && line <= range.endLine) {
            return i;
        }
    }

    return null;
}

async function handleCursorPosition(line: number): Promise<void> {
    const token = ++cursorFollowToken;
    if ((isStale && staleRefreshPending) || renderedParseRequestId !== parseRequestId) {
        pendingCursorLine = line;
        return;
    }
    pendingCursorLine = undefined;
    const targetIndex = findQueryIndexForLine(line);
    const hasValidTarget = targetIndex !== null &&
        batchResult &&
        targetIndex >= 0 &&
        targetIndex < batchResult.queries.length;

    if (hasValidTarget) {
        if (targetIndex !== currentQueryIndex) {
            await switchToQueryIndex(targetIndex);
        } else {
            // switchToQueryIndex updates currentQueryIndex before deferred query
            // hydration finishes. A newer cursor event in that same query must
            // await the in-flight render instead of highlighting the previous graph.
            const inFlightSwitch = querySwitchPromises.get(targetIndex);
            if (inFlightSwitch) {
                await inFlightSwitch;
            }
        }

        // A newer cursor event or a manual query switch superseded this one while
        // it awaited hydration. Do not highlight against the wrong rendered graph.
        if (token !== cursorFollowToken) {
            return;
        }
        if (currentQueryIndex !== targetIndex) {
            return;
        }
    }

    highlightNodeAtLine(line);
}

function handleSwitchToQuery(queryIndex: number): void {
    if (!batchResult || queryIndex < 0 || queryIndex >= batchResult.queries.length) {
        return;
    }

    if (currentQueryIndex !== queryIndex) {
        void switchToQueryIndex(queryIndex);
    }
}

function markAsStale(refreshPending = true): void {
    ++cursorFollowToken;
    isStale = true;
    // With auto-refresh off no new ranges are coming, so cursor follow keeps
    // using the rendered ones instead of waiting for a refresh.
    staleRefreshPending = refreshPending;
    syncRefreshButtonState();
}

function clearStaleIndicator(): void {
    isStale = false;
    staleRefreshPending = false;
    syncRefreshButtonState();
}

// ============================================================
// Initialization
// ============================================================

function init(): void {
    const container = document.getElementById('root');
    if (!container) { return; }
    const runtimeConfig = normalizeRuntimeConfig();
    setHighContrastMode(window.isHighContrast === true);

    // Setup container styles
    container.style.cssText = `
        width: 100%;
        height: 100vh;
        position: relative;
        overflow: hidden;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    `;

    // Initialize SVG renderer
    initRenderer(container);
    const cleanupCompactPanelLayout = installCompactPanelLayout(container);
    setRendererColorblindMode((window.colorblindMode as ColorblindMode) || 'off');

    // R key / command bar trigger a full re-visualize (same as toolbar refresh).
    // Fit-to-view (Escape, ⊡) is handled in the renderer and never re-parses.
    document.addEventListener('sql-crack-refresh-visualization', () => {
        if (window.vscodeApi) {
            window.vscodeApi.postMessage({ command: 'requestRefresh' });
        } else {
            const sql = window.initialSqlCode || '';
            if (sql) {
                void visualize(sql);
                clearStaleIndicator();
            }
        }
    });

    // Apply minimap mode from settings
    const minimapMode = (window.showMinimap as MinimapMode) || 'auto';
    setMinimapMode(minimapMode);

    // Apply configurable parse timeout
    configureParseTimeout(runtimeConfig.parseTimeoutSeconds * 1000);
    configureCustomFunctions(window.sqlCrackConfig?.customAggregateFunctions || [], window.sqlCrackConfig?.customWindowFunctions || []);

    // Create toolbar with callbacks
    const toolbarResult = createToolbar(container, createToolbarCallbacks(), {
        currentDialect,
        isPinnedView: window.isPinnedView || false,
        pinId: window.pinId || null,
        viewLocation: window.viewLocation || 'tab',
        persistedPinnedTabs: window.persistedPinnedTabs || [],
        isFirstRun: window.isFirstRun || false
    });
    toolbarCleanup = toolbarResult.cleanup;
    syncRefreshButtonState();

    // Create batch tabs
    createBatchTabs(container, {
        onQuerySelect: (index: number) => {
            void switchToQueryIndex(index);
        },
        isDarkTheme
    });

    // Wire error badge click to switch to the errored query
    setErrorBadgeClickHandler((queryIndex: number) => {
        void switchToQueryIndex(queryIndex);
    });

    // Keyboard shortcuts for query navigation
    document.addEventListener('keydown', (e) => {
        // Don't trigger when typing in input fields
        const activeElement = document.activeElement as HTMLElement | null;
        const isMenuFocused = typeof activeElement?.closest === 'function'
            && activeElement.closest('[role="menu"], [role="listbox"]') !== null;
        const isInputFocused = activeElement?.tagName === 'INPUT'
            || activeElement?.tagName === 'TEXTAREA'
            || activeElement?.tagName === 'SELECT'
            || activeElement?.isContentEditable === true
            || isMenuFocused;
        if (isInputFocused) { return; }

        // Skip if modifier keys are pressed (except for these shortcuts)
        if (e.metaKey || e.ctrlKey || e.altKey) { return; }

        // [ for previous query
        if (e.key === '[') {
            e.preventDefault();
            const prevIndex = getScopedAdjacentQueryIndex(batchResult, currentQueryIndex, 'prev');
            if (prevIndex !== null) {
                void switchToQueryIndex(prevIndex);
            }
        }
        // ] for next query
        if (e.key === ']') {
            e.preventDefault();
            const nextIndex = getScopedAdjacentQueryIndex(batchResult, currentQueryIndex, 'next');
            if (nextIndex !== null) {
                void switchToQueryIndex(nextIndex);
            }
        }
    });

    // Parse and render initial SQL
    const sql = window.initialSqlCode || '';
    if (sql) {
        void visualize(sql);
    }

    if (persistStateIntervalId !== null) {
        window.clearInterval(persistStateIntervalId);
    }
    persistStateIntervalId = window.setInterval(() => {
        if (batchResult && persistStateDirty && persistUiStateNow()) {
            persistStateDirty = false;
        }
    }, 1500);

    // Mark persist dirty when renderer-side keyboard shortcuts mutate view state directly.
    document.addEventListener('layout-state-changed', () => {
        persistStateDirty = true;
    });
    // Wheel zoom, pan, and pinch change the viewport without a layout change;
    // the interval above saves them instead of waiting for beforeunload.
    document.addEventListener('view-state-changed', () => {
        persistStateDirty = true;
    });

    window.addEventListener('beforeunload', () => {
        cleanupCompactPanelLayout();
        if (persistStateIntervalId !== null) {
            window.clearInterval(persistStateIntervalId);
            persistStateIntervalId = null;
        }
        if (persistStateDebounceId !== null) {
            window.clearTimeout(persistStateDebounceId);
            persistStateDebounceId = null;
        }
        clearDialectSwitchSuggestion();
        persistUiStateNow();
        toolbarCleanup?.();
        toolbarCleanup = null;
        terminateWorker();
        cleanupRenderer();
    });

    // Show first-run onboarding overlay
    if (window.isFirstRun) {
        requestAnimationFrame(() => {
            showFirstRunOverlay(container, {
                isDarkTheme,
                onDismiss: () => {},
            });
        });
    }
}

function setCompareModeState(active: boolean): void {
    compareModeActive = active;
    document.dispatchEvent(new CustomEvent('compare-mode-state', {
        detail: { active: compareModeActive },
    }));
}

function resolveCompareBaseline(): { label: string; sql: string; dialect: SqlDialect } | null {
    const currentSql = getCurrentQuerySql().sql.trim();
    const pinned = (window.persistedPinnedTabs || [])
        .filter(pin => pin.sql?.trim() && pin.sql.trim() !== currentSql)
        .sort((a, b) => b.timestamp - a.timestamp);

    if (pinned.length > 0) {
        const baseline = pinned[0];
        return {
            label: `Pinned • ${baseline.name}`,
            sql: baseline.sql,
            dialect: (baseline.dialect as SqlDialect) || currentDialect,
        };
    }

    if (batchResult && batchResult.queries.length > 1) {
        const fallbackIndex = currentQueryIndex > 0 ? currentQueryIndex - 1 : 1;
        const baselineQuery = batchResult.queries[fallbackIndex];
        if (baselineQuery?.sql && baselineQuery.sql.trim() !== currentSql) {
            return {
                label: `Query ${fallbackIndex + 1}`,
                sql: baselineQuery.sql,
                dialect: currentDialect,
            };
        }
    }

    return null;
}

async function toggleCompareMode(): Promise<void> {
    if (comparePending) {
        // A second click cancels the in-flight baseline parse.
        compareRequestId++;
        comparePending = false;
        return;
    }
    if (isCompareViewActive()) {
        hideCompareView();
        setCompareModeState(false);
        return;
    }

    if (!batchResult || batchResult.queries.length === 0) {
        return;
    }

    const baseline = resolveCompareBaseline();
    if (!baseline) {
        alert('No baseline available. Baseline is the newest pinned query (if any), otherwise another query in this file. Pin another query first, or open a multi-query file.');
        return;
    }

    const root = document.getElementById('root');
    if (!root) {
        return;
    }

    const compareToken = ++compareRequestId;
    const parseToken = parseRequestId;
    const compareQueryIndex = currentQueryIndex;
    const owningBatch = batchResult;
    comparePending = true;
    try {
        // The visible query can still be a deferred placeholder. Wait for its
        // existing hydration before capturing the graph to diff.
        if (deferredQueryIndexes.has(compareQueryIndex) || querySwitchPromises.has(compareQueryIndex)) {
            await switchToQueryIndex(compareQueryIndex);
        }
        if (batchResult !== owningBatch || parseToken !== parseRequestId
            || currentQueryIndex !== compareQueryIndex || compareToken !== compareRequestId) {
            return;
        }
        const currentQuery = owningBatch.queries[compareQueryIndex];
        if (!currentQuery?.sql) {
            return;
        }

        const baselineResult = await parseAsync(baseline.sql, baseline.dialect, {
            allowDialectFallback: isDialectAutoDetectionEnabled(),
        }, 'independent');
        if (batchResult !== owningBatch || parseToken !== parseRequestId
            || currentQueryIndex !== compareQueryIndex || compareToken !== compareRequestId) {
            return;
        }
        applyQuerySettings(baselineResult);
        const currentTitle = owningBatch.queries.length > 1
            ? `Current • Q${compareQueryIndex + 1}`
            : (window.fileName || 'Current query');

        showCompareView({
            container: root,
            left: { label: baseline.label, result: baselineResult },
            right: { label: currentTitle, result: currentQuery },
            isDarkTheme: isDarkTheme(),
            onClose: () => { setCompareModeState(false); },
        });
        setCompareModeState(true);
    } finally {
        if (compareToken === compareRequestId) {
            comparePending = false;
        }
    }
}

function createToolbarCallbacks(): ToolbarCallbacks {
    return {
        onUndo: () => {
            undoLayoutChange();
            schedulePersistUiState();
        },
        onRedo: () => {
            redoLayoutChange();
            schedulePersistUiState();
        },
        canUndo: canUndoLayoutChanges,
        canRedo: canRedoLayoutChanges,
        onZoomIn: () => {
            zoomIn();
            schedulePersistUiState();
        },
        onZoomOut: () => {
            zoomOut();
            schedulePersistUiState();
        },
        onResetView: resetView,
        getZoomLevel: getZoomLevel,
        onExportPng: exportToPng,
        onExportSvg: exportToSvg,
        onOpenExportPreview: openExportPreview,
        onExportMermaid: exportToMermaid,
        onCopyToClipboard: copyToClipboard,
        onCopyMermaidToClipboard: copyMermaidToClipboard,
        onToggleLegend: (show?: boolean) => {
            toggleLegend(show);
            schedulePersistUiState();
        },
        onToggleFocusMode: (enable?: boolean) => {
            toggleFocusMode(enable);
            schedulePersistUiState();
        },
        onFocusModeChange: (mode) => {
            setFocusMode(mode);
            schedulePersistUiState();
        },
        getFocusMode: getFocusMode,
        onToggleSqlPreview: (show?: boolean) => {
            toggleSqlPreview(show);
            schedulePersistUiState();
        },
        onToggleColumnFlows: (show?: boolean) => {
            toggleColumnFlows(show);
            schedulePersistUiState();
        },
        isFocusModeEnabled,
        isColumnFlowsVisible,
        onToggleHints: (show?: boolean) => {
            toggleHints(show);
            schedulePersistUiState();
        },
        onToggleLayout: () => {
            toggleLayout();
            schedulePersistUiState();
        },
        onLayoutChange: (layout: LayoutType) => {
            switchLayout(layout);
            schedulePersistUiState();
        },
        getCurrentLayout: getCurrentLayout,
        onToggleTheme: toggleTheme,
        onToggleFullscreen: toggleFullscreen,
        onSearchBoxReady: setSearchBox,
        onNextSearchResult: nextSearchResult,
        onPrevSearchResult: prevSearchResult,
        onDialectChange: (dialect: SqlDialect) => {
            setDialectAndVisualize(dialect);
        },
        onRefresh: () => {
            if (window.vscodeApi) {
                window.vscodeApi.postMessage({ command: 'requestRefresh' });
            } else {
                const sql = window.initialSqlCode || '';
                if (sql) {
                    void visualize(sql);
                    clearStaleIndicator();
                }
            }
        },
        onPinVisualization: (sql: string, dialect: SqlDialect, name: string) => {
            if (window.vscodeApi) {
                const { sql: querySql, name: queryName, lineOffset } = getCurrentQuerySql();
                window.vscodeApi.postMessage({
                    command: 'pinVisualization',
                    sql: querySql,
                    dialect: currentDialect,
                    name: queryName,
                    lineOffset
                });
            }
        },
        onToggleCompareMode: () => {
            void toggleCompareMode();
        },
        isCompareMode: () => compareModeActive,
        getCompareBaselineLabel: () => resolveCompareBaseline()?.label || null,
        onChangeViewLocation: (location: string) => {
            if (window.vscodeApi) {
                window.vscodeApi.postMessage({
                    command: 'changeViewLocation',
                    location
                });
            }
        },
        onOpenPinnedTab: (pinId: string) => {
            if (window.vscodeApi) {
                window.vscodeApi.postMessage({
                    command: 'openPinnedTab',
                    pinId
                });
            }
        },
        onUnpinTab: (pinId: string) => {
            window.persistedPinnedTabs = (window.persistedPinnedTabs || []).filter(pin => pin.id !== pinId);
            if (window.vscodeApi) {
                window.vscodeApi.postMessage({
                    command: 'unpinTab',
                    pinId
                });
            }
        },
        isDarkTheme,
        isFullscreen,
        getKeyboardShortcuts,
        getCurrentQuerySql
    };
}

// ============================================================
// Query Visualization
// ============================================================

async function visualize(sql: string): Promise<void> {
    const requestId = ++parseRequestId;
    ++cursorFollowToken;
    const documentKeyForParse = window.documentKey ?? window.fileName ?? null;
    const preserveInteractionState = batchResult !== null && renderedDocumentKey === documentKeyForParse;
    // Error and empty results below have a single entry, so they fall back to Q1.
    let retainedQueryIndex = 0;
    cancelQueryLoading();

    // Clear view states when loading new SQL
    hideCompareView();
    setCompareModeState(false);
    queryViewStates.clear();
    clearUndoHistory();
    clearDialectSwitchSuggestion();
    clearDeferredQueryState();

    if (!hasExecutableSql(sql)) {
        const message = 'No executable SQL found. File appears to contain only comments or whitespace.';
        updateErrorBadge(1, [{ queryIndex: 0, message }]);
        batchResult = {
            queries: [buildFallbackQueryErrorResult(sql, message)],
            errorCount: 1,
            parseErrors: [{ queryIndex: 0, message, sql }],
            totalStats: {
                tables: 0,
                joins: 0,
                subqueries: 0,
                ctes: 0,
                aggregations: 0,
                windowFunctions: 0,
                unions: 0,
                conditions: 0,
                complexity: 'Simple',
                complexityScore: 0
            }
        };
        renderedDocumentKey = documentKeyForParse;
        renderedParseRequestId = requestId;
        pendingCursorLine = undefined;
        currentQueryIndex = 0;
        updateBatchTabsUI();
        renderCurrentQuery();
        schedulePersistUiState();
        hideGlobalLoading();
        return;
    }

    const autoDetectDialect = isDialectAutoDetectionEnabled();
    if (autoDetectDialect && !userExplicitlySetDialect) {
        const detection = detectDialect(sql);
        const detectedDialect = detection.confidence === 'high' ? detection.dialect : null;
        updateAutoDetectIndicator(detectedDialect);
        if (detectedDialect && detectedDialect !== currentDialect) {
            currentDialect = detectedDialect;
            const dialectSelect = document.getElementById('dialect-select') as HTMLSelectElement | null;
            if (dialectSelect) {
                dialectSelect.value = currentDialect;
            }
        }
    } else {
        updateAutoDetectIndicator(null);
    }

    // Capture dialect before yielding — handleRefresh may reset currentDialect during the await
    const dialectForParse = currentDialect;

    showGlobalLoading('Parsing SQL...');
    await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
            requestAnimationFrame(() => resolve());
        });
    });

    try {
        const t0 = performance.now();
        const runtimeConfig = normalizeRuntimeConfig();
        const customLimits = {
            maxSqlSizeBytes: runtimeConfig.maxFileSizeKB * 1024,
            maxQueryCount: runtimeConfig.maxStatements,
        };
        const result = await parseBatchAsync(
            sql,
            dialectForParse,
            customLimits,
            {
                combineDdlStatements: window.combineDdlStatements === true,
                allowDialectFallback: autoDetectDialect,
            }
        );
        if (isCancelledBatchParseResult(result)) {
            return;
        }
        const t1 = performance.now();
        debugLog(`[SQL Crack] Parse completed in ${(t1 - t0).toFixed(1)}ms (${result.queries.length} queries, dialect: ${dialectForParse})`);
        if (requestId !== parseRequestId) {
            return;
        }
        // Keep the query the user is on (including a switch made while this
        // parse ran), clamped to the new statement count.
        retainedQueryIndex = clampQueryIndex(currentQueryIndex, result.queries.length);
        compactBatchResultMemory(result, retainedQueryIndex, runtimeConfig.deferredQueryThreshold);
        batchResult = result;
    } catch (error) {
        if (requestId !== parseRequestId) {
            return;
        }
        const message = error instanceof Error ? error.message : 'Failed to parse SQL';
        updateErrorBadge(1, [{ queryIndex: 0, message }]);
        batchResult = {
            queries: [buildFallbackQueryErrorResult(sql, message)],
            errorCount: 1,
            parseErrors: [{ queryIndex: 0, message, sql }],
            totalStats: {
                tables: 0,
                joins: 0,
                subqueries: 0,
                ctes: 0,
                aggregations: 0,
                windowFunctions: 0,
                unions: 0,
                conditions: 0,
                complexity: 'Simple',
                complexityScore: 0
            }
        };
    } finally {
        if (requestId === parseRequestId) {
            lastParsedDialect = dialectForParse;
            hideGlobalLoading();
        }
    }
    // Stale and cancelled parses returned above, so this result is on screen.
    renderedDocumentKey = documentKeyForParse;
    renderedParseRequestId = requestId;

    batchResult?.queries.forEach(applyQuerySettings);

    if (!batchResult) {
        return;
    }

    if (batchResult.queries.length === 0) {
        const message = hasExecutableSql(sql)
            ? 'No SQL statements could be parsed from this input.'
            : 'No executable SQL found. File appears to contain only comments or whitespace.';
        // Drop the previous result's tabs; they would stay clickable and
        // report "N ok" beside this error.
        currentQueryIndex = 0;
        updateBatchTabsUI();
        updateErrorBadge(1, [{ queryIndex: 0, message }]);
        render(buildFallbackQueryErrorResult(sql, message), { dialect: currentDialect });
        pendingCursorLine = undefined;
        schedulePersistUiState();
        return;
    }

    // Update error badge in toolbar if there are parse errors
    syncErrorBadge();
    if (batchResult && batchResult.errorCount && batchResult.errorCount > 0) {
        const suggestedDialect = batchResult.parseErrors
            ?.map(error => getSuggestedDialectFromMessage(error.message))
            .find((dialect): dialect is SqlDialect => Boolean(dialect)) ?? null;
        if (suggestedDialect && suggestedDialect !== currentDialect) {
            showDialectSwitchSuggestion(suggestedDialect, sql);
        }
    } else {
        clearDialectSwitchSuggestion();
    }

    currentQueryIndex = clampQueryIndex(retainedQueryIndex, batchResult?.queries.length ?? 0);
    updateBatchTabsUI();
    renderCurrentQuery(preserveInteractionState);
    await applyInitialUiStateIfAvailable();
    if (requestId === parseRequestId && pendingCursorLine !== undefined) {
        await handleCursorPosition(pendingCursorLine);
    }
    schedulePersistUiState();
}

function clampQueryIndex(index: number, queryCount: number): number {
    if (!Number.isInteger(index) || index < 0 || queryCount <= 0) {
        return 0;
    }
    return Math.min(index, queryCount - 1);
}

function renderCurrentQuery(preserveInteractionState = false): void {
    if (!batchResult || batchResult.queries.length === 0) { return; }

    const query = batchResult.queries[currentQueryIndex];

    if (!query.error && query.nodes.length === 0 && hasExecutableSql(query.sql)) {
        recoverQueryVisualization(currentQueryIndex);
        return;
    }

    // If this query has a parse error, attach the source line for the renderer's error overlay
    if (query.error && batchResult.parseErrors) {
        const parseError = batchResult.parseErrors.find(e => e.queryIndex === currentQueryIndex);
        if (parseError) {
            const lineRange = batchResult.queryLineRanges?.[currentQueryIndex];
            query.errorSourceLine = extractSourceLineFromParseError(parseError, lineRange);
        }
    }

    render(query, {
        preserveInteractionState: preserveInteractionState && renderedQueryIndex === currentQueryIndex,
        dialect: currentDialect,
    });
    renderedQueryIndex = currentQueryIndex;
    schedulePersistUiState();
}

/**
 * Switch to a different query index, preserving view state
 */
async function switchToQueryIndex(newIndex: number, options: { skipSaveCurrent?: boolean } = {}): Promise<void> {
    const existingSwitch = querySwitchPromises.get(newIndex);
    if (existingSwitch) {
        // The query is still hydrating from an earlier request. Make it current
        // again now, as a fresh switch would, so the in-flight switch renders it
        // when hydration settles. Re-rendering after the await instead would
        // override any newer switch the user made in the meantime.
        if (currentQueryIndex !== newIndex) {
            enterQueryIndex(newIndex, options);
            updateBatchTabsUI();
            const loadingToken = beginQueryLoading();
            try {
                await existingSwitch;
            } finally {
                endQueryLoading(loadingToken);
            }
            return;
        }
        await existingSwitch;
        return;
    }

    const switchPromise = performSwitchToQueryIndex(newIndex, options);
    querySwitchPromises.set(newIndex, switchPromise);
    try {
        await switchPromise;
    } finally {
        if (querySwitchPromises.get(newIndex) === switchPromise) {
            querySwitchPromises.delete(newIndex);
        }
    }
}

/** Leave the current query and make `newIndex` current, before any rendering. */
function enterQueryIndex(newIndex: number, options: { skipSaveCurrent?: boolean }): void {
    if (newIndex !== currentQueryIndex && comparePending) {
        compareRequestId++;
        comparePending = false;
    }

    // Save the viewport under the query actually rendered while hydration is pending.
    if (!options.skipSaveCurrent) {
        queryViewStates.set(renderedQueryIndex, getViewState());
    }

    currentQueryIndex = newIndex;
    hideCompareView();
    setCompareModeState(false);
    clearUndoHistory();
}

async function performSwitchToQueryIndex(newIndex: number, options: { skipSaveCurrent?: boolean } = {}): Promise<void> {
    // Number.isInteger also rejects NaN, which would otherwise slip past both
    // range comparisons (every NaN comparison is false) and leave
    // currentQueryIndex as NaN, crashing the next renderCurrentQuery().
    if (!batchResult || !Number.isInteger(newIndex) || newIndex < 0 || newIndex >= batchResult.queries.length) {
        return;
    }
    enterQueryIndex(newIndex, options);

    if (deferredQueryIndexes.has(newIndex)) {
        const loadingToken = beginQueryLoading();
        const hydrateToken = parseRequestId;
        const owningBatch = batchResult;
        try {
            await hydrateQueryIfNeeded(newIndex);
        } catch (error) {
            // Only mutate if this is still the same parse cycle and result
            if (batchResult === owningBatch && parseRequestId === hydrateToken) {
                const querySql = owningBatch.queries[newIndex]?.sql || '';
                const msg = error instanceof Error ? error.message : 'Failed to load query details';
                replaceQueryResult(owningBatch, newIndex, buildFallbackQueryErrorResult(querySql, msg));
                deferredQueryIndexes.delete(newIndex);
            }
        } finally {
            endQueryLoading(loadingToken);
        }
        // A refresh replaced the result while this query was loading; the
        // new result's visualize() owns rendering from here.
        if (currentQueryIndex !== newIndex || batchResult !== owningBatch) {
            return;
        }
    } else {
        cancelQueryLoading();
    }

    renderCurrentQuery();
    updateBatchTabsUI();

    // Restore view state for the new query if we have one
    const savedState = queryViewStates.get(newIndex);
    if (savedState) {
        // Use requestAnimationFrame to ensure render completes first
        requestAnimationFrame(() => {
            if (currentQueryIndex !== newIndex) { return; }
            setViewState(savedState);
            schedulePersistUiState();
        });
    }
    schedulePersistUiState();
}

function updateBatchTabsUI(): void {
    updateBatchTabs(batchResult, currentQueryIndex, {
        onQuerySelect: (index: number) => {
            void switchToQueryIndex(index);
        },
        isDarkTheme
    });
}

function getCurrentQuerySql(): { sql: string; name: string; lineOffset: number } {
    let sqlToPin = window.initialSqlCode || '';
    let queryName = window.fileName || 'Query';
    // Node lines are relative to the pinned statement once it is parsed alone,
    // so report how many lines precede it in the SQL this page was given.
    let lineOffset = 0;
    const statementStartLine = (index: number): number =>
        Math.max(0, (batchResult?.queryLineRanges?.[index]?.startLine ?? 1) - 1);

    if (batchResult && batchResult.queries.length > 1) {
        const currentQuery = batchResult.queries[currentQueryIndex];
        if (currentQuery && currentQuery.sql) {
            sqlToPin = currentQuery.sql;
            queryName = `${(window.fileName || 'Query').replace('.sql', '')} Q${currentQueryIndex + 1}`;
            lineOffset = statementStartLine(currentQueryIndex);
        }
    } else if (batchResult && batchResult.queries.length === 1) {
        const currentQuery = batchResult.queries[0];
        if (currentQuery && currentQuery.sql) {
            sqlToPin = currentQuery.sql;
            lineOffset = statementStartLine(0);
        }
    }

    return { sql: sqlToPin, name: queryName, lineOffset };
}
