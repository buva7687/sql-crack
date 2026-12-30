// UI module - Re-exports all UI components

export {
    createToolbar,
    updateAutoDetectIndicator,
    updateHintsSummaryBadge,
    showKeyboardShortcutsHelp,
    markRefreshButtonStale,
    markRefreshButtonInactive,
    clearRefreshButtonStale,
    updateErrorBadge,
    clearErrorBadge,
    setErrorBadgeClickHandler,
    ToolbarCallbacks,
    ToolbarCleanup
} from './toolbar';

export {
    createBatchTabs,
    updateBatchTabs,
    disposeBatchTabs,
    getScopedAdjacentQueryIndex
} from './batchTabs';

export { createLegendBar, toggleLegendBar, isLegendBarVisible, getLegendBarHeight, disposeLegendBar } from './legendBar';

export {
    createCommandBar,
    hideCommandBar,
    toggleCommandBar,
    isCommandBarVisible,
    registerCommandBarActions,
    disposeCommandBar
} from './commandBar';

export {
    createBreadcrumbBar,
    addBreadcrumbSegment,
    removeBreadcrumbSegment,
    clearBreadcrumbBar,
    disposeBreadcrumbBar
} from './breadcrumbBar';

export { showFirstRunOverlay } from './firstRunOverlay';

export {
    showCompareView,
    hideCompareView,
    isCompareViewActive
} from './compareView';
