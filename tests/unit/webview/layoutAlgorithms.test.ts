import { layoutGraphCompact, layoutGraphForce, layoutGraphHorizontal, layoutGraphRadial } from '../../../src/webview/parser/forceLayout';
import type { FlowEdge, FlowNode } from '../../../src/webview/types';

// d3-force ships only ES modules, which Jest cannot load here. This stand-in
// records the links it was given and spreads the nodes over negative and
// positive coordinates, so the tests cover what layoutGraphForce itself does.
const mockLinks = jest.fn();
jest.mock('d3-force', () => {
    const force: any = new Proxy({}, { get: () => () => force });
    return {
        forceSimulation: (nodes: Array<{ x: number; y: number }>) => {
            const simulation: any = {
                force: () => simulation,
                stop: () => simulation,
                tick: () => nodes.forEach((n, i) => { n.x = -500 + i * 200; n.y = 300 - i * 150; }),
            };
            return simulation;
        },
        forceLink: (links: unknown) => { mockLinks(links); return force; },
        forceManyBody: () => force,
        forceCenter: () => force,
        forceCollide: () => force,
    };
});

const node = (id: string, width = 120, height = 60): FlowNode => ({ id, type: 'table', label: id, x: 0, y: 0, width, height } as FlowNode);
const edge = (source: string, target: string): FlowEdge => ({ id: `${source}-${target}`, source, target } as FlowEdge);
const centerOf = (n: FlowNode) => ({ x: n.x + n.width / 2, y: n.y + n.height / 2 });

function chain(ids: string[]): { nodes: FlowNode[]; edges: FlowEdge[]; byId: Record<string, FlowNode> } {
    const nodes = ids.map(id => node(id));
    const edges = ids.slice(1).map((id, index) => edge(ids[index], id));
    return { nodes, edges, byId: Object.fromEntries(nodes.map(n => [n.id, n])) };
}

const layouts: Array<[string, (nodes: FlowNode[], edges: FlowEdge[]) => void]> = [
    ['horizontal', layoutGraphHorizontal],
    ['compact', layoutGraphCompact],
    ['force', layoutGraphForce],
    ['radial', layoutGraphRadial],
];

describe.each(layouts)('%s layout', (_name, layout) => {
    it('accepts an empty graph', () => {
        expect(() => layout([], [])).not.toThrow();
    });

    it.each<[string, string[], Array<[string, string]>]>([
        ['one node', ['a'], []],
        ['disconnected nodes', ['a', 'b', 'c'], []],
        ['a cycle', ['a', 'b', 'c'], [['a', 'b'], ['b', 'c'], ['c', 'a']]],
        ['a self loop', ['a', 'b'], [['a', 'a'], ['a', 'b']]],
        ['parallel edges', ['a', 'b'], [['a', 'b'], ['a', 'b']]],
    ])('gives every node finite coordinates for %s', (_shape, ids, pairs) => {
        const nodes = ids.map(id => node(id));
        layout(nodes, pairs.map(([source, target]) => edge(source, target)));
        for (const n of nodes) {
            expect(Number.isFinite(n.x)).toBe(true);
            expect(Number.isFinite(n.y)).toBe(true);
        }
    });

    it('does not stack connected nodes on top of each other', () => {
        const { nodes, edges } = chain(['a', 'b', 'c', 'd']);
        layout(nodes, edges);
        const overlaps: string[] = [];
        nodes.forEach((a, i) => nodes.slice(i + 1).forEach(b => {
            if (Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1) { overlaps.push(`${a.id}/${b.id}`); }
        }));
        expect(overlaps).toEqual([]);
    });
});

describe('layout direction', () => {
    it.each([
        ['horizontal', layoutGraphHorizontal, 'x'], ['compact', layoutGraphCompact, 'y'],
    ] as const)('keeps the %s direction and node spacing for large graphs', (_name, layout, axis) => {
        const { nodes, edges } = chain(Array.from({ length: 1200 }, (_, i) => `n${i}`));
        layout(nodes, edges);
        expect(nodes[0][axis]).toBeLessThan(nodes[1199][axis]);
        const positions = nodes.map(n => [n.x, n.y]);
        layout(nodes, edges);
        expect(nodes.map(n => [n.x, n.y])).toEqual(positions);
        layout(nodes, edges, true);
        expect(nodes[0][axis]).toBeGreaterThan(nodes[1199][axis]);
    });

    it('runs left to right, and right to left when bottom-up', () => {
        const forward = chain(['a', 'b', 'c']);
        layoutGraphHorizontal(forward.nodes, forward.edges);
        expect(forward.byId.a.x).toBeLessThan(forward.byId.b.x);
        expect(forward.byId.b.x).toBeLessThan(forward.byId.c.x);

        const reversed = chain(['a', 'b', 'c']);
        layoutGraphHorizontal(reversed.nodes, reversed.edges, true);
        expect(reversed.byId.a.x).toBeGreaterThan(reversed.byId.b.x);
        expect(reversed.byId.b.x).toBeGreaterThan(reversed.byId.c.x);
    });

    it('runs top to bottom, and bottom to top when bottom-up', () => {
        const forward = chain(['a', 'b', 'c']);
        layoutGraphCompact(forward.nodes, forward.edges);
        expect(forward.byId.a.y).toBeLessThan(forward.byId.c.y);

        const reversed = chain(['a', 'b', 'c']);
        layoutGraphCompact(reversed.nodes, reversed.edges, true);
        expect(reversed.byId.a.y).toBeGreaterThan(reversed.byId.c.y);
    });

    it('positions nodes by their own size rather than their center', () => {
        const nodes = [node('wide', 400, 60), node('narrow', 40, 60)];
        layoutGraphCompact(nodes, [edge('wide', 'narrow')]);
        expect(centerOf(nodes[0]).x).toBeCloseTo(centerOf(nodes[1]).x, 5);
    });
});

describe('radial layout rings', () => {
    it('puts each BFS layer further from the root and unreachable cycles outside them', () => {
        const nodes = ['root', 'mid1', 'mid2', 'leaf', 'loop1', 'loop2'].map(id => node(id));
        const edges = [edge('root', 'mid1'), edge('root', 'mid2'), edge('mid1', 'leaf'), edge('loop1', 'loop2'), edge('loop2', 'loop1')];
        layoutGraphRadial(nodes, edges);
        const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
        const root = centerOf(byId.root);
        const distance = (id: string) => Math.hypot(centerOf(byId[id]).x - root.x, centerOf(byId[id]).y - root.y);
        expect(distance('mid1')).toBeCloseTo(distance('mid2'), 5);
        expect(distance('leaf')).toBeGreaterThan(distance('mid1'));
        expect(distance('loop1')).toBeGreaterThan(distance('leaf'));
        expect(distance('loop2')).toBeCloseTo(distance('loop1'), 5);
    });

    it('starts from the most connected node when every node has an incoming edge', () => {
        const nodes = ['hub', 'x', 'y'].map(id => node(id));
        layoutGraphRadial(nodes, [edge('hub', 'x'), edge('hub', 'y'), edge('x', 'hub'), edge('y', 'hub')]);
        const [hub, x, y] = nodes.map(centerOf);
        expect(Math.hypot(hub.x - x.x, hub.y - x.y)).toBeCloseTo(Math.hypot(hub.x - y.x, hub.y - y.y), 5);
    });
});

describe('position normalization', () => {
    it.each<[string, (nodes: FlowNode[], edges: FlowEdge[]) => void]>([
        ['force', layoutGraphForce],
        ['radial', layoutGraphRadial],
    ])('moves the %s layout into the positive quadrant with padding', (_name, layout) => {
        const { nodes, edges } = chain(['a', 'b', 'c', 'd', 'e']);
        layout(nodes, edges);
        expect(Math.min(...nodes.map(n => n.x))).toBeCloseTo(40, 5);
        expect(Math.min(...nodes.map(n => n.y))).toBeCloseTo(40, 5);
    });

    it('ignores force edges whose endpoints are not laid out', () => {
        mockLinks.mockClear();
        layoutGraphForce([node('a'), node('b')], [edge('a', 'missing'), edge('a', 'b'), edge('missing', 'b')]);
        expect(mockLinks).toHaveBeenCalledWith([{ source: 0, target: 1 }]);
    });
});
