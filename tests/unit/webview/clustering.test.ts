/**
 * Tests for clustering utilities
 */

import {
    createClusters,
    toggleCluster,
    shouldCluster,
    getClusterForNode,
    setClusteringConfig,
    NodeCluster
} from '../../../src/webview/clustering';
import { FlowNode, FlowEdge } from '../../../src/webview/types';

describe('clustering', () => {
    // Reset config before each test
    beforeEach(() => {
        setClusteringConfig({
            minNodesForClustering: 100,
            enabled: true,
            defaultExpanded: false
        });
    });

    const createMockNode = (id: string, type: FlowNode['type'], x: number, y: number): FlowNode => ({
        id,
        type,
        label: `Node ${id}`,
        x,
        y,
        width: 180,
        height: 60
    });

    describe('createClusters', () => {
        it('should return empty array for small graphs', () => {
            const nodes = Array.from({ length: 20 }, (_, i) =>
                createMockNode(`n${i}`, 'table', i * 200, 0)
            );

            const clusters = createClusters(nodes);

            expect(clusters).toHaveLength(0);
        });

        it('should create clusters by node type', () => {
            const nodes: FlowNode[] = [
                createMockNode('t1', 'table', 0, 0),
                createMockNode('t2', 'table', 200, 0),
                createMockNode('j1', 'join', 100, 100),
                createMockNode('a1', 'aggregate', 300, 100),
                createMockNode('f1', 'filter', 150, 200)
            ];

            // Increase temp threshold for this test
            setClusteringConfig({ minNodesForClustering: 5 });
            const clusters = createClusters(nodes);

            expect(clusters.length).toBeGreaterThan(0);
            expect(clusters.some(c => c.type === 'tables')).toBe(true);
            expect(clusters.some(c => c.type === 'joins')).toBe(true);
            expect(clusters.some(c => c.type === 'aggregates')).toBe(true);
        });

        it('should group nodes by type correctly', () => {
            const nodes: FlowNode[] = [
                createMockNode('t1', 'table', 0, 0),
                createMockNode('t2', 'table', 200, 0),
                createMockNode('t3', 'table', 400, 0)
            ];

            setClusteringConfig({ minNodesForClustering: 3 });
            const clusters = createClusters(nodes);

            const tableCluster = clusters.find(c => c.type === 'tables');
            expect(tableCluster).toBeDefined();
            expect(tableCluster?.nodeIds).toEqual(['t1', 't2', 't3']);
            expect(tableCluster?.label).toBe('Tables (3)');
        });

        it('should calculate cluster bounds correctly', () => {
            const nodes: FlowNode[] = [
                createMockNode('t1', 'table', 100, 100),
                createMockNode('t2', 'table', 500, 100)
            ];

            setClusteringConfig({ minNodesForClustering: 2 });
            const clusters = createClusters(nodes);

            const tableCluster = clusters.find(c => c.type === 'tables');
            expect(tableCluster?.x).toBe(100);
            expect(tableCluster?.y).toBe(100);
            expect(tableCluster?.width).toBeGreaterThan(400); // Should span both nodes
        });

        it('should respect enabled config', () => {
            setClusteringConfig({ enabled: false });

            const nodes = Array.from({ length: 50 }, (_, i) =>
                createMockNode(`n${i}`, 'table', i * 200, 0)
            );

            const clusters = createClusters(nodes);

            expect(clusters).toHaveLength(0);
        });

        it('should handle multiple node types', () => {
            const nodes: FlowNode[] = [
                createMockNode('t1', 'table', 0, 0),
                createMockNode('t2', 'table', 200, 0),
                createMockNode('j1', 'join', 100, 100),
                createMockNode('j2', 'join', 300, 100),
                createMockNode('a1', 'aggregate', 200, 200),
                createMockNode('f1', 'filter', 100, 300),
                createMockNode('s1', 'sort', 300, 300)
            ];

            setClusteringConfig({ minNodesForClustering: 3 });
            const clusters = createClusters(nodes);

            expect(clusters.length).toBeGreaterThanOrEqual(4); // tables, joins, aggregates, filters, sorts
        });
    });

    describe('toggleCluster', () => {
        it('should toggle cluster expansion', () => {
            const clusters: NodeCluster[] = [
                {
                    id: 'c1',
                    label: 'Cluster 1',
                    type: 'tables',
                    nodeIds: ['n1', 'n2'],
                    expanded: false,
                    x: 0,
                    y: 0,
                    width: 200,
                    height: 100
                }
            ];

            const toggled = toggleCluster(clusters[0], clusters);

            expect(toggled[0].expanded).toBe(true);
        });

        it('should not affect other clusters', () => {
            const clusters: NodeCluster[] = [
                {
                    id: 'c1',
                    label: 'Cluster 1',
                    type: 'tables',
                    nodeIds: ['n1', 'n2'],
                    expanded: false,
                    x: 0,
                    y: 0,
                    width: 200,
                    height: 100
                },
                {
                    id: 'c2',
                    label: 'Cluster 2',
                    type: 'joins',
                    nodeIds: ['n3', 'n4'],
                    expanded: false,
                    x: 200,
                    y: 0,
                    width: 200,
                    height: 100
                }
            ];

            const toggled = toggleCluster(clusters[0], clusters);

            expect(toggled[0].expanded).toBe(true);
            expect(toggled[1].expanded).toBe(false);
        });
    });

    describe('shouldCluster', () => {
        it('should return false for small graphs', () => {
            expect(shouldCluster(20)).toBe(false);
            expect(shouldCluster(99)).toBe(false);
        });

        it('should return true for large graphs', () => {
            expect(shouldCluster(100)).toBe(true);
            expect(shouldCluster(101)).toBe(true);
        });

        it('should respect config threshold', () => {
            setClusteringConfig({ minNodesForClustering: 50 });

            expect(shouldCluster(30)).toBe(false);
            expect(shouldCluster(49)).toBe(false);
            expect(shouldCluster(50)).toBe(true);
        });

        it('should return false when disabled', () => {
            setClusteringConfig({ enabled: false });

            expect(shouldCluster(100)).toBe(false);
        });
    });

    describe('getClusterForNode', () => {
        it('should return cluster containing node', () => {
            const clusters: NodeCluster[] = [
                {
                    id: 'c1',
                    label: 'Cluster 1',
                    type: 'tables',
                    nodeIds: ['n1', 'n2', 'n3'],
                    expanded: false,
                    x: 0,
                    y: 0,
                    width: 200,
                    height: 100
                }
            ];

            const cluster = getClusterForNode('n2', clusters);

            expect(cluster).toBeDefined();
            expect(cluster?.id).toBe('c1');
        });

        it('should return undefined for node not in any cluster', () => {
            const clusters: NodeCluster[] = [
                {
                    id: 'c1',
                    label: 'Cluster 1',
                    type: 'tables',
                    nodeIds: ['n1', 'n2'],
                    expanded: false,
                    x: 0,
                    y: 0,
                    width: 200,
                    height: 100
                }
            ];

            const cluster = getClusterForNode('n3', clusters);

            expect(cluster).toBeUndefined();
        });
    });
});
