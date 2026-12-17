import { createColumnFlowIndex, traceColumnFlow } from '../../../../src/workspace/lineage/columnFlow';
import type { LineageGraph } from '../../../../src/workspace/lineage';

describe('column-flow adjacency snapshots', () => {
    it('reuses both directions without rescanning edges and retains cycles and parallel flows', () => {
        const graph: Pick<LineageGraph, 'nodes' | 'edges' | 'columnEdges'> = {
            nodes: new Map(['a', 'b', 'c', 'table'].map(id => [id, { id, type: id === 'table' ? 'table' : 'column', name: id, metadata: {} }])),
            edges: [
                { id: 'contains', sourceId: 'table', targetId: 'a', type: 'direct', metadata: { relationship: 'contains' } },
                { id: 'ab', sourceId: 'a', targetId: 'b', type: 'direct', metadata: {} },
                { id: 'parallel', sourceId: 'a', targetId: 'b', type: 'transform', metadata: {} },
                { id: 'ca', sourceId: 'c', targetId: 'a', type: 'direct', metadata: {} },
            ],
            columnEdges: [{
                id: 'bc', sourceTableId: 'table', targetTableId: 'table', sourceColumnName: 'b', targetColumnName: 'c',
                sourceColumnId: 'b', targetColumnId: 'c', transformationType: 'aggregate', expression: 'SUM(b)', filePath: '/query.sql', lineNumber: 3,
            }],
        };
        const index = createColumnFlowIndex(graph);
        const scan = jest.spyOn(graph.edges, Symbol.iterator);
        const columns = jest.spyOn(graph.columnEdges, Symbol.iterator);
        for (let i = 0; i < 20; i++) {
            const downstream = traceColumnFlow(graph, 'a', 'downstream', index);
            expect(downstream.nodes.map(n => n.id)).toEqual(['b', 'c']);
            expect(downstream.edges.map(e => e.id)).toEqual(['ab', 'parallel', 'bc', 'ca']);
            expect(downstream.distances.get('c')).toBe(2);
            expect(downstream.edges.find(e => e.id === 'bc')).toMatchObject({ type: 'aggregate', transformation: 'SUM(b)', metadata: { filePath: '/query.sql', lineNumber: 3 } });
            expect(traceColumnFlow(graph, 'c', 'upstream', index).nodes.map(n => n.id)).toEqual(['b', 'a']);
        }
        expect(scan).not.toHaveBeenCalled();
        expect(columns).not.toHaveBeenCalled();
    });
});
