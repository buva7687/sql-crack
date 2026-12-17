/**
 * Pure computation functions extracted from DOM-dependent rendering modules.
 *
 * These functions perform geometry, layout, and scoring calculations with
 * zero DOM access — they can be tested directly in Jest without mocking.
 */

import { FlowEdge, FlowNode, LayoutType } from '../types';
import {
    EXPANDABLE_CLOUD_GAP,
    EXPANDABLE_CLOUD_HEADER_HEIGHT,
    EXPANDABLE_CLOUD_PADDING,
} from './expandableNodeConstants';

// ============================================================
// Edge Path Calculation  (from edgeRenderer.ts)
// ============================================================

/**
 * Calculate SVG path `d` attribute for an edge between two nodes.
 *
 * Layout-aware: horizontal uses horizontal Bézier, vertical/compact uses
 * vertical Bézier, force/radial uses angle-based quadratic curve.
 */
export function calculateEdgePath(sourceNode: FlowNode, targetNode: FlowNode, layoutType: LayoutType): string {
    if (layoutType === 'horizontal') {
        const sx = sourceNode.x + sourceNode.width;
        const sy = sourceNode.y + sourceNode.height / 2;
        const tx = targetNode.x;
        const ty = targetNode.y + targetNode.height / 2;
        const midX = (sx + tx) / 2;
        return `M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`;
    } else if (layoutType === 'force' || layoutType === 'radial') {
        const sourceCenterX = sourceNode.x + sourceNode.width / 2;
        const sourceCenterY = sourceNode.y + sourceNode.height / 2;
        const targetCenterX = targetNode.x + targetNode.width / 2;
        const targetCenterY = targetNode.y + targetNode.height / 2;

        const angle = Math.atan2(targetCenterY - sourceCenterY, targetCenterX - sourceCenterX);

        let sx: number, sy: number, tx: number, ty: number;

        if (Math.abs(angle) < Math.PI / 4) {
            sx = sourceNode.x + sourceNode.width;
            sy = sourceCenterY;
            tx = targetNode.x;
            ty = targetCenterY;
        } else if (Math.abs(angle) > 3 * Math.PI / 4) {
            sx = sourceNode.x;
            sy = sourceCenterY;
            tx = targetNode.x + targetNode.width;
            ty = targetCenterY;
        } else if (angle > 0) {
            sx = sourceCenterX;
            sy = sourceNode.y + sourceNode.height;
            tx = targetCenterX;
            ty = targetNode.y;
        } else {
            sx = sourceCenterX;
            sy = sourceNode.y;
            tx = targetCenterX;
            ty = targetNode.y + targetNode.height;
        }

        const dx = tx - sx;
        const dy = ty - sy;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const curvature = Math.min(dist * 0.3, 50);

        const midX = (sx + tx) / 2;
        const midY = (sy + ty) / 2;
        const perpX = -dy / dist * curvature;
        const perpY = dx / dist * curvature;

        return `M ${sx} ${sy} Q ${midX + perpX} ${midY + perpY}, ${tx} ${ty}`;
    } else {
        // Vertical/compact
        const sx = sourceNode.x + sourceNode.width / 2;
        const sy = sourceNode.y + sourceNode.height;
        const tx = targetNode.x + targetNode.width / 2;
        const ty = targetNode.y;
        const midY = (sy + ty) / 2;
        return `M ${sx} ${sy} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${ty}`;
    }
}

// ============================================================
// Stacked Cloud Offsets  (from cloudPositioning.ts)
// ============================================================

export interface CloudOffsetInfo {
    nodeId: string;
    offsetX: number;
    offsetY: number;
}

export interface CalculateStackedCloudOffsetsOptions {
    expandableNodes: FlowNode[];
    currentEdges: FlowEdge[];
    layoutSubflowNodesVertical: (children: FlowNode[], edges: FlowEdge[]) => { width: number; height: number };
}

/**
 * Calculate stacked cloud offsets to prevent overlap when expanding all.
 *
 * Pure geometry: computes non-overlapping (offsetX, offsetY) for each
 * expandable node's cloud container, placing clouds above nodes with
 * horizontal gap separation.
 */
export function calculateStackedCloudOffsets(
    options: CalculateStackedCloudOffsetsOptions
): CloudOffsetInfo[] {
    const { expandableNodes, layoutSubflowNodesVertical } = options;
    if (expandableNodes.length === 0) {
        return [];
    }

    const cloudPadding = EXPANDABLE_CLOUD_PADDING;
    const verticalGap = 80;
    const horizontalGap = EXPANDABLE_CLOUD_GAP;

    interface CloudInfo {
        node: FlowNode;
        width: number;
        height: number;
        x: number;
    }

    const cloudInfos: CloudInfo[] = [];
    for (const node of expandableNodes) {
        const childEdges = node.childEdges || [];
        const layoutSize = layoutSubflowNodesVertical(node.children || [], childEdges);
        const width = layoutSize.width + cloudPadding * 2;
        const height = layoutSize.height + cloudPadding * 2 + EXPANDABLE_CLOUD_HEADER_HEIGHT;
        const cloudCenterX = node.x + node.width / 2;
        const x = cloudCenterX - width / 2;
        cloudInfos.push({ node, width, height, x });
    }

    cloudInfos.sort((a, b) => a.x - b.x);

    for (let i = 1; i < cloudInfos.length; i++) {
        const previous = cloudInfos[i - 1];
        const current = cloudInfos[i];
        const previousRight = previous.x + previous.width;
        const minX = previousRight + horizontalGap;
        if (current.x < minX) {
            current.x = minX;
        }
    }

    const minNodeY = Math.min(...expandableNodes.map(node => node.y));
    const cloudBottomY = minNodeY - verticalGap;

    return cloudInfos.map(cloud => {
        const cloudY = cloudBottomY - cloud.height;
        return {
            nodeId: cloud.node.id,
            offsetX: cloud.x - cloud.node.x,
            offsetY: cloudY - cloud.node.y,
        };
    });
}
