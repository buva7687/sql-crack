// UI Types - Interfaces for UI components

import { LineageGraph, LineageNode } from '../lineage/types';

/**
 * UI view mode
 */
export type ViewMode = 'graph' | 'lineage' | 'impact';

/**
 * Table explorer data
 */
export interface TableExplorerData {
    table: LineageNode;
    graph: LineageGraph;
    upstream?: LineageNode[];
    downstream?: LineageNode[];
}

/**
 * Lineage view options
 */
export interface LineageViewOptions {
    showColumns: boolean;
    showTransformations: boolean;
    highlightPath: string[];
    direction: 'horizontal' | 'vertical';
}
