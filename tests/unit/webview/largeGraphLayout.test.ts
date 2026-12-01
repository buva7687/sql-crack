import { layoutGraph } from '../../../src/webview/parser/layout';
import type { FlowEdge, FlowNode } from '../../../src/webview/types';

const node = (id: string): FlowNode => ({ id, type: 'table', label: id, x: 0, y: 0, width: 120, height: 60 });
const edge = (source: string, target: string): FlowEdge => ({ id: `${source}-${target}`, source, target });

describe('large layered graphs', () => {
    it('handles deep chains, cycles, parallel edges, disconnected nodes and missing endpoints deterministically', () => {
        const nodes = Array.from({ length: 6000 }, (_, i) => ({ ...node(`n${i}`), width: 80 + i % 5 * 40, height: 50 + i % 3 * 20 }));
        const edges = nodes.slice(1, -2).map((n, i) => edge(nodes[i].id, n.id));
        edges.push(edge('n100', 'n99'), edge('n100', 'n101'), edge('n0', 'n0'), edge('missing', 'n0'));
        const start = performance.now();
        layoutGraph(nodes, edges);
        expect(performance.now() - start).toBeLessThan(1000);
        expect(nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
        expect(nodes[99].y).toBe(nodes[100].y);
        expect(nodes[99].x + nodes[99].width).toBeLessThan(nodes[100].x);
        expect(nodes[101].y).toBeGreaterThan(nodes[100].y + nodes[100].height);
        const positions = nodes.map(n => [n.x, n.y]);
        layoutGraph(nodes, edges);
        expect(nodes.map(n => [n.x, n.y])).toEqual(positions);
        layoutGraph(nodes, edges, true);
        expect(nodes[101].y + nodes[101].height).toBeLessThan(nodes[100].y);
    });

    it('lays out a 2,000-source union within the parse budget without losing nodes or edges', () => {
        const nodes = [...Array.from({ length: 2000 }, (_, i) => node(`source${i}`)), node('result')];
        const edges = nodes.slice(0, -1).map(n => edge(n.id, 'result'));
        const originalEdges = JSON.stringify(edges);
        const start = performance.now();
        layoutGraph(nodes, edges);
        expect(performance.now() - start).toBeLessThan(1000);
        expect(new Set(nodes.map(n => `${n.x},${n.y}`)).size).toBe(nodes.length);
        expect(nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
        expect(nodes.slice(0, -1).every(n => n.y + n.height < nodes[2000].y)).toBe(true);
        expect(JSON.stringify(edges)).toBe(originalEdges);
    });
});
