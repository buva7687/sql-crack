// Edge Renderer — Edge rendering, path calculation, highlighting
// Extracted from renderer.ts for modularity

import { FlowEdge, FlowNode, LayoutType } from '../types';
import { EDGE_COLORS, EDGE_DASH_PATTERNS, getEdgeDashPattern } from '../constants/colors';
import { EDGE_THEME } from '../../shared/themeTokens';
import { calculateEdgePath as calculateEdgePathPure } from './computations';

// ============================================================
// Edge Path Calculation  (delegates to pure computations module)
// ============================================================

/**
 * Calculate edge SVG path between two nodes based on layout type.
 */
export function calculateEdgePath(sourceNode: FlowNode, targetNode: FlowNode, layoutType: LayoutType): string {
    return calculateEdgePathPure(sourceNode, targetNode, layoutType);
}

// ============================================================
// Edge Rendering
// ============================================================

export interface RenderEdgeOptions {
    isDark: boolean;
    nodeMap: Map<string, FlowNode>;
    allNodes: FlowNode[];
    layoutType: LayoutType;
    onEdgeClick?: (edge: FlowEdge) => void;
}

/**
 * Render a single edge with new neutral theme styling.
 * Default: light neutral stroke. Hover: indigo highlight.
 */
export function renderEdge(edge: FlowEdge, parent: SVGGElement, options: RenderEdgeOptions): void {
    const sourceNode = options.nodeMap.get(edge.source) || options.allNodes.find(n => n.id === edge.source);
    const targetNode = options.nodeMap.get(edge.target) || options.allNodes.find(n => n.id === edge.target);

    if (!sourceNode || !targetNode) { return; }

    // Use theme-aware edge colors
    const theme = options.isDark ? EDGE_THEME.dark : EDGE_THEME.light;
    const defaultStroke = theme.default;
    const defaultWidth = theme.strokeWidth;

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', calculateEdgePath(sourceNode, targetNode, options.layoutType));
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', defaultStroke);
    path.setAttribute('stroke-width', String(defaultWidth));
    path.setAttribute('marker-end', 'url(#arrowhead)');
    path.setAttribute('class', 'edge');
    path.setAttribute('data-source', edge.source);
    path.setAttribute('data-target', edge.target);
    path.setAttribute('data-edge-id', edge.id);

    if (edge.sqlClause) {
        path.setAttribute('data-sql-clause', edge.sqlClause);
    }
    if (edge.clauseType) {
        path.setAttribute('data-clause-type', edge.clauseType);
    }
    if (edge.startLine) {
        path.setAttribute('data-start-line', String(edge.startLine));
    }

    // SQ edges always get dashed pattern regardless of colorblind mode
    const dashPattern = edge.clauseType === 'subquery_flow'
        ? EDGE_DASH_PATTERNS.subquery_flow
        : getEdgeDashPattern(edge.clauseType);
    if (dashPattern) {
        path.setAttribute('stroke-dasharray', dashPattern);
    }

    path.style.cursor = 'pointer';
    path.style.transition = 'stroke 0.15s, stroke-width 0.15s';

    // Click handler
    path.addEventListener('click', (e) => {
        e.stopPropagation();
        if (options.onEdgeClick) {
            options.onEdgeClick(edge);
        }
    });

    // Hover: indigo highlight
    path.addEventListener('mouseenter', () => {
        if (!path.getAttribute('data-highlighted')) {
            path.setAttribute('stroke', theme.hover);
            path.setAttribute('stroke-width', String(theme.hoverStrokeWidth));
            path.setAttribute('marker-end', 'url(#arrowhead-hover)');
        }
    });

    path.addEventListener('mouseleave', () => {
        if (!path.getAttribute('data-highlighted')) {
            path.setAttribute('stroke', defaultStroke);
            path.setAttribute('stroke-width', String(defaultWidth));
            path.setAttribute('marker-end', 'url(#arrowhead)');
            if (dashPattern) {
                path.setAttribute('stroke-dasharray', dashPattern);
            } else {
                path.removeAttribute('stroke-dasharray');
            }
        }
    });

    parent.appendChild(path);
}

// ============================================================
// Edge Highlighting
// ============================================================

/**
 * Highlight or dim all edges connected to a node.
 */
export function highlightConnectedEdges(
    nodeId: string,
    highlight: boolean,
    mainGroup: SVGGElement | null,
    isDark: boolean,
    edgeElementsById?: Map<string, SVGPathElement>,
    edgeIdsByNodeId?: Map<string, Set<string>>
): void {
    const theme = isDark ? EDGE_THEME.dark : EDGE_THEME.light;
    const applyDefaultState = (edge: Element): void => {
        edge.setAttribute('stroke', theme.default);
        edge.setAttribute('stroke-width', String(theme.strokeWidth));
        edge.setAttribute('marker-end', 'url(#arrowhead)');
        const clauseType = edge.getAttribute('data-clause-type') || undefined;
        const dashPattern = clauseType === 'subquery_flow'
            ? EDGE_DASH_PATTERNS.subquery_flow
            : getEdgeDashPattern(clauseType);
        if (dashPattern) {
            edge.setAttribute('stroke-dasharray', dashPattern);
        } else {
            edge.removeAttribute('stroke-dasharray');
        }
    };

    const cachedEdgeIds = edgeIdsByNodeId?.get(nodeId);
    const edges = cachedEdgeIds
        ? Array.from(cachedEdgeIds, (edgeId) => edgeElementsById?.get(edgeId)).filter((edge): edge is SVGPathElement => Boolean(edge))
        : Array.from(mainGroup?.querySelectorAll('.edge') || []);

    edges.forEach(edge => {
        if (!cachedEdgeIds) {
            const source = edge.getAttribute('data-source');
            const target = edge.getAttribute('data-target');
            if (source !== nodeId && target !== nodeId) {
                return;
            }
        }

        if (highlight) {
            edge.setAttribute('stroke', EDGE_COLORS.highlight);
            edge.setAttribute('stroke-width', '3');
            edge.setAttribute('marker-end', 'url(#arrowhead-highlight)');
            return;
        }

        applyDefaultState(edge);
    });
}
