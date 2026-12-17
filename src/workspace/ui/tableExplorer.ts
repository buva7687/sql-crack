// Table Explorer - Table-centric exploration view

import * as path from 'path';
import { LineageGraph, LineageNode } from '../lineage/types';
import { ColumnLineageTracker } from '../lineage/columnLineage';
import { FlowAnalyzer } from '../lineage/flowAnalyzer';
import { TableExplorerData } from './types';
import { getWorkspaceNodeIcon } from '../../shared';
import { escapeHtml } from '../../shared/stringUtils';

/**
 * Generates HTML for table-centric exploration
 */
export class TableExplorer {
    private traversalDepth = 10;

    setTraversalDepth(depth: number): void {
        const numeric = Number(depth);
        if (!Number.isFinite(numeric)) {
            return;
        }
        const normalized = Math.floor(numeric);
        if (normalized < 1) {
            return;
        }
        this.traversalDepth = normalized;
    }

    /**
     * Get icon for node type
     */
    private getTypeIcon(type: string): string {
        return getWorkspaceNodeIcon(type);
    }

    /**
     * Generate table view HTML
     */
    generateTableView(data: TableExplorerData): string {
        const { table, graph } = data;

        let html = `
            <div class="table-explorer">
                <div class="explorer-header">
                    <h2>${escapeHtml(table.name)}</h2>
                    <span class="node-type">${table.type}</span>
                    <div class="cross-link-actions">
                        <button type="button"
                                class="cross-link-btn"
                                data-action="cross-view-lineage"
                                data-table="${escapeHtml(table.name)}"
                                data-node-id="${escapeHtml(table.id)}"
                                data-node-type="${table.type}"
                                aria-label="View lineage for ${escapeHtml(table.name)}"
                                title="View lineage for ${escapeHtml(table.name)}">
                            View Lineage
                        </button>
                        <button type="button"
                                class="cross-link-btn"
                                data-action="cross-view-impact"
                                data-table="${escapeHtml(table.name)}"
                                data-node-id="${escapeHtml(table.id)}"
                                data-node-type="${table.type}"
                                aria-label="Analyze impact for ${escapeHtml(table.name)}"
                                title="Analyze impact for ${escapeHtml(table.name)}">
                            Analyze Impact
                        </button>
                    </div>
                </div>
        `;

        // Add column list
        if (table.columnInfo) {
            html += this.generateColumnList([table.columnInfo]);
        }

        // Add upstream panel - get all nodes including external in single call
        const flowAnalyzer = new FlowAnalyzer(graph);
        const upstream = flowAnalyzer.getUpstream(table.id, { maxDepth: this.traversalDepth, excludeExternal: false });

        if (upstream.nodes.length > 0) {
            html += this.generateFlowPanel('upstream', upstream, table.id, graph);
        }

        // Add downstream panel - get all nodes including external in single call
        const downstream = flowAnalyzer.getDownstream(table.id, { maxDepth: this.traversalDepth, excludeExternal: false });

        if (downstream.nodes.length > 0) {
            html += this.generateFlowPanel('downstream', downstream, table.id, graph);
        }

        html += `</div>`;
        return html;
    }

    /**
     * Generate column list with lineage indicators
     */
    generateColumnList(columns: any[], lineage?: ColumnLineageTracker): string {
        let html = `
            <div class="column-list">
                <h3>Columns (${columns.length})</h3>
                <div class="columns-grid">
        `;

        for (const column of columns) {
            html += `
                <div class="column-item">
                    <span class="column-name">${escapeHtml(column.name)}</span>
                    <span class="column-type">${escapeHtml(column.dataType)}</span>
                    ${column.primaryKey ? '<span class="badge-primary">PK</span>' : ''}
                    ${column.nullable === false ? '<span class="badge-not-null">NOT NULL</span>' : ''}
                </div>
            `;
        }

        html += `
                </div>
            </div>
        `;

        return html;
    }

    /**
     * Generate a single flow panel with deduplicated and organized nodes
     */
    private generateFlowPanel(direction: 'upstream' | 'downstream', flow: any, targetNodeId: string, graph: LineageGraph): string {
        const title = direction === 'upstream' ? 'Data Sources' : 'Data Consumers';
        const icon = direction === 'upstream'
            ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 19V5M5 12l7-7 7 7"/></svg>'
            : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12l7 7 7-7"/></svg>';

        // Build a map of node ID to edges (to show which file creates the relationship)
        const nodeToEdges = new Map<string, any[]>();
        for (const edge of flow.edges) {
            const nodeId = direction === 'upstream' ? edge.sourceId : edge.targetId;
            if (!nodeToEdges.has(nodeId)) {
                nodeToEdges.set(nodeId, []);
            }
            nodeToEdges.get(nodeId)!.push(edge);
        }

        // Deduplicate nodes by ID and separate internal vs external
        // Only include tables, views, CTEs - skip column nodes
        const internalNodes: Array<{ node: LineageNode; edges: any[] }> = [];
        const externalMap = new Map<string, any[]>(); // name -> edges
        const seenIds = new Set<string>();

        for (const node of flow.nodes) {
            if (seenIds.has(node.id)) {continue;}
            seenIds.add(node.id);

            // Skip column nodes - only show tables, views, CTEs, external
            if (node.type === 'column') {continue;}

            const edges = nodeToEdges.get(node.id) || [];

            if (node.type === 'external') {
                const nameKey = node.name.toLowerCase();
                if (!externalMap.has(nameKey)) {
                    externalMap.set(nameKey, []);
                }
                externalMap.get(nameKey)!.push(...edges);
            } else {
                internalNodes.push({ node, edges });
            }
        }

        // Sort internal nodes by type then name
        internalNodes.sort((a, b) => {
            if (a.node.type !== b.node.type) {return a.node.type.localeCompare(b.node.type);}
            return a.node.name.localeCompare(b.node.name);
        });

        const internalCount = internalNodes.length;
        const externalCount = externalMap.size;
        const totalCount = internalCount + externalCount;

        let html = `
            <div class="flow-panel flow-${direction}">
                <h3><span class="flow-panel-icon">${icon}</span>${title} (${totalCount})</h3>
        `;

        // Show internal tables/views first
        if (internalNodes.length > 0) {
            html += `
                <div class="flow-section">
                    <div class="flow-section-header">
                        <div class="flow-section-title">
                            <span>${this.getTypeIcon('table')} Defined in Workspace (${internalCount})</span>
                        </div>
                        <div class="flow-section-desc">
                            These tables/views have CREATE TABLE or CREATE VIEW statements in your workspace SQL files.
                        </div>
                    </div>
                    <div class="flow-list">
            `;
            for (const { node, edges } of internalNodes) {
                const typeLabel = node.type === 'table' ? 'table' : node.type === 'view' ? 'view' : node.type;
                // Get file paths from edges (where the relationship is defined)
                const filePaths = new Set<string>();
                for (const edge of edges) {
                    if (edge.metadata?.filePath) {
                        filePaths.add(edge.metadata.filePath);
                    }
                }
                // Fallback to node's filePath if no edge metadata
                if (filePaths.size === 0 && node.filePath) {
                    filePaths.add(node.filePath);
                }
                const filePathList = Array.from(filePaths);
                const filePathDisplay = filePathList.length > 0 ? path.basename(filePathList[0]) : '';
                const filePathTooltip = filePathList.length > 1 
                    ? `Used in: ${filePathList.map(f => path.basename(f)).join(', ')}`
                    : filePathList.length === 1 
                        ? `Relationship defined in: ${filePathList[0]}`
                        : '';
                
                html += `
                    <div class="flow-item flow-item-internal" data-action="explore-table" data-node-id="${escapeHtml(node.id)}" data-table="${escapeHtml(node.name)}" role="button" tabindex="0" aria-label="Explore ${escapeHtml(typeLabel)} ${escapeHtml(node.name)}">
                        <span class="flow-node-icon">${this.getTypeIcon(node.type)}</span>
                        <span class="flow-node-name">${escapeHtml(node.name)}</span>
                        <span class="flow-node-type">${typeLabel}</span>
                        ${filePathDisplay ? `<span class="flow-node-file" title="${escapeHtml(filePathTooltip)}">${escapeHtml(filePathDisplay)}${filePathList.length > 1 ? ` +${filePathList.length - 1}` : ''}</span>` : ''}
                    </div>
                `;
            }
            html += `
                    </div>
                </div>
            `;
        }

        // Show external references if any
        if (externalMap.size > 0) {
            const externalList = Array.from(externalMap.entries()).sort((a, b) => a[0].localeCompare(b[0]));
            html += `
                <div class="flow-section">
                    <div class="flow-section-header">
                        <div class="flow-section-title">
                            <span>${this.getTypeIcon('external')} Referenced but Not Defined in Workspace (${externalMap.size})</span>
                            <svg class="info-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" title="These tables are referenced in your SQL queries (SELECT, JOIN, etc.) but their CREATE TABLE statements are not found in any .sql file in your workspace. They may exist in other databases, schemas, or repositories.">
                                <circle cx="12" cy="12" r="10"/>
                                <path d="M12 16v-4M12 8h.01"/>
                            </svg>
                        </div>
                        <div class="flow-section-desc">
                            These tables are used in your SQL queries, but their table definitions (CREATE TABLE statements) are not in your workspace files. They may be from other databases, schemas, or projects.
                        </div>
                    </div>
                    <div class="flow-list">
            `;
            for (const [name, edges] of externalList) {
                // Get file paths from edges (where the relationship is defined)
                const filePaths = new Set<string>();
                for (const edge of edges) {
                    if (edge.metadata?.filePath) {
                        filePaths.add(edge.metadata.filePath);
                    }
                }
                const filePathList = Array.from(filePaths);
                const filePathDisplay = filePathList.length > 0 ? path.basename(filePathList[0]) : '';
                const filePathTooltip = filePathList.length > 1 
                    ? `Referenced in: ${filePathList.map(f => path.basename(f)).join(', ')}`
                    : filePathList.length === 1 
                        ? `Referenced in: ${filePathList[0]}`
                        : 'Referenced in your SQL queries';
                
                html += `
                    <div class="flow-item flow-item-external" title="${escapeHtml(filePathTooltip)}">
                        <span class="flow-node-icon">${this.getTypeIcon('external')}</span>
                        <span class="flow-node-name">${escapeHtml(name)}</span>
                        <span class="flow-node-type external">external</span>
                        ${filePathDisplay ? `<span class="flow-node-file" title="${escapeHtml(filePathTooltip)}">${escapeHtml(filePathDisplay)}${filePathList.length > 1 ? ` +${filePathList.length - 1}` : ''}</span>` : ''}
                    </div>
                `;
            }
            html += `
                    </div>
                </div>
            `;
        }

        html += `
            </div>
        `;

        return html;
    }

}
