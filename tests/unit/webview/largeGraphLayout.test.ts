import { layoutGraph } from '../../../src/webview/parser/layout';
import { needsFastLayout } from '../../../src/webview/parser/layeredLayout';
import type { FlowEdge, FlowNode } from '../../../src/webview/types';
import { growthAt8x, LINEAR_GROWTH_LIMIT } from '../../helpers/workBounds';

const node = (id: string): FlowNode => ({ id, type: 'table', label: id, x: 0, y: 0, width: 120, height: 60 });
const edge = (source: string, target: string): FlowEdge => ({ id: `${source}-${target}`, source, target });

// Both sizes stay above the 1,000-node threshold so they take the same (fast) layout path.
const FAST_LAYOUT_MIN_NODES = 1001;

/** A chain with a cycle, a parallel edge, a self-loop, a missing endpoint and two disconnected nodes. */
function mixedChain(count: number): { nodes: FlowNode[]; edges: FlowEdge[] } {
    const nodes = Array.from({ length: count }, (_, i) => ({ ...node(`n${i}`), width: 80 + i % 5 * 40, height: 50 + i % 3 * 20 }));
    const edges = nodes.slice(1, -2).map((n, i) => edge(nodes[i].id, n.id));
    edges.push(edge('n100', 'n99'), edge('n100', 'n101'), edge('n0', 'n0'), edge('missing', 'n0'));
    return { nodes, edges };
}

function union(sources: number): { nodes: FlowNode[]; edges: FlowEdge[] } {
    const nodes = [...Array.from({ length: sources }, (_, i) => node(`source${i}`)), node('result')];
    return { nodes, edges: nodes.slice(0, -1).map(n => edge(n.id, 'result')) };
}

describe('large layered graphs', () => {
    it('keeps the detailed layout up to 1,000 nodes and 1,000 edges', () => {
        const nodes = (count: number) => Array.from({ length: count }, (_, i) => node(`n${i}`));
        const edges = (count: number) => Array.from({ length: count }, () => edge('n0', 'n1'));
        expect(needsFastLayout(nodes(1000), edges(1000))).toBe(false);
        expect(needsFastLayout(nodes(1001), [])).toBe(true);
        expect(needsFastLayout(nodes(2), edges(1001))).toBe(true);
    });

    it('handles deep chains, cycles, parallel edges, disconnected nodes and missing endpoints deterministically', () => {
        const { nodes, edges } = mixedChain(6000);
        layoutGraph(nodes, edges);
        expect(nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
        expect(nodes[99].y).toBe(nodes[100].y);
        expect(nodes[99].x + nodes[99].width).toBeLessThan(nodes[100].x);
        expect(nodes[101].y).toBeGreaterThan(nodes[100].y + nodes[100].height);
        const positions = nodes.map(n => [n.x, n.y]);
        layoutGraph(nodes, edges);
        expect(nodes.map(n => [n.x, n.y])).toEqual(positions);
        layoutGraph(nodes, edges, true);
        expect(nodes[101].y + nodes[101].height).toBeLessThan(nodes[100].y);
        expect(growthAt8x(FAST_LAYOUT_MIN_NODES, mixedChain, graph => layoutGraph(graph.nodes, graph.edges))).toBeLessThan(LINEAR_GROWTH_LIMIT);
    });

    it('lays out a 2,000-source union in linear time without losing nodes or edges', () => {
        const { nodes, edges } = union(2000);
        const originalEdges = JSON.stringify(edges);
        layoutGraph(nodes, edges);
        expect(new Set(nodes.map(n => `${n.x},${n.y}`)).size).toBe(nodes.length);
        expect(nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
        expect(nodes.slice(0, -1).every(n => n.y + n.height < nodes[2000].y)).toBe(true);
        expect(JSON.stringify(edges)).toBe(originalEdges);
        expect(growthAt8x(FAST_LAYOUT_MIN_NODES, union, graph => layoutGraph(graph.nodes, graph.edges))).toBeLessThan(LINEAR_GROWTH_LIMIT);
    });

    /** `count` tables joined one after another, the shape of a long FROM clause. */
    function joinChain(count: number): { nodes: FlowNode[]; edges: FlowEdge[] } {
        const tables = Array.from({ length: count }, (_, i) => node(`table${i}`));
        const joins = Array.from({ length: count }, (_, i) => node(`join${i}`));
        const edges = tables.map((table, i) => edge(table.id, joins[i].id));
        joins.slice(1).forEach((join, i) => edges.push(edge(joins[i].id, join.id)));
        return { nodes: [...tables, ...joins], edges };
    }

    function meanEdgeLength(nodes: FlowNode[], edges: FlowEdge[]): number {
        const byId = new Map(nodes.map(n => [n.id, n]));
        return edges.reduce((sum, e) => {
            const [a, b] = [byId.get(e.source)!, byId.get(e.target)!];
            return sum + Math.hypot(a.x - b.x, a.y - b.y);
        }, 0) / edges.length;
    }

    it.each([400, 700, 1500])('draws each of %i joined tables next to its join', count => {
        const { nodes, edges } = joinChain(count);
        layoutGraph(nodes, edges);
        expect(meanEdgeLength(nodes, edges)).toBeLessThan(400);
        const byId = new Map(nodes.map(n => [n.id, n]));
        for (const e of edges) { expect(byId.get(e.source)!.y).toBeLessThan(byId.get(e.target)!.y); }
    });

    it('does not move the only node on a level, so no level is left empty', () => {
        const { nodes, edges } = joinChain(1200);
        layoutGraph(nodes, edges);
        const levels = [...new Set(nodes.map(n => n.y))].sort((a, b) => a - b);
        const gaps = levels.slice(1).map((y, i) => y - levels[i]);
        expect(new Set(gaps).size).toBe(1);
    });

    it('keeps the nodes of one branch together instead of interleaving branches', () => {
        // 300 branches of three sources each, listed in an interleaved order.
        const nodes: FlowNode[] = [];
        const edges: FlowEdge[] = [];
        for (let i = 0; i < 900; i++) { nodes.push(node(`s${i}`)); edges.push(edge(`s${i}`, `g${i % 300}`)); }
        for (let i = 0; i < 300; i++) { nodes.push(node(`g${i}`)); edges.push(edge(`g${i}`, 'root')); }
        nodes.push(node('root'));
        layoutGraph(nodes, edges);
        const byId = new Map(nodes.map(n => [n.id, n]));
        const spread = (group: number): number => {
            const xs = [0, 1, 2].map(k => byId.get(`s${group + k * 300}`)!.x);
            return Math.max(...xs) - Math.min(...xs);
        };
        for (let group = 0; group < 300; group++) { expect(spread(group)).toBeLessThan(600); }
    });
});
