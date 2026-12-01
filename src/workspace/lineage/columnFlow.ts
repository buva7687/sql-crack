import type { LineageEdge, LineageGraph, LineageNode } from './types';

type ColumnGraph = Pick<LineageGraph, 'nodes' | 'edges' | 'columnEdges'>;
export interface ColumnFlowIndex {
    upstream: Map<string, LineageEdge[]>;
    downstream: Map<string, LineageEdge[]>;
}

/** Build once per graph snapshot; owners discard this index when rebuilding. */
export function createColumnFlowIndex(graph: ColumnGraph): ColumnFlowIndex {
    const index: ColumnFlowIndex = { upstream: new Map(), downstream: new Map() };
    const addEdge = (edge: LineageEdge): void => {
        if (graph.nodes.get(edge.sourceId)?.type !== 'column' || graph.nodes.get(edge.targetId)?.type !== 'column') { return; }
        for (const [map, key] of [[index.upstream, edge.targetId], [index.downstream, edge.sourceId]] as const) {
            const edges = map.get(key);
            if (edges) { edges.push(edge); }
            else { map.set(key, [edge]); }
        }
    };

    for (const edge of graph.columnEdges) {
        if (!edge.sourceColumnId || !edge.targetColumnId) { continue; }
        const type = edge.transformationType;
        addEdge({
            id: edge.id,
            sourceId: edge.sourceColumnId,
            targetId: edge.targetColumnId,
            type: type === 'direct' || type === 'aggregate' || type === 'join' || type === 'filter' ? type : 'transform',
            transformation: edge.expression,
            metadata: { ...edge.metadata, filePath: edge.filePath, lineNumber: edge.lineNumber },
        });
    }
    for (const edge of graph.edges) {
        if (edge.metadata?.relationship !== 'contains') { addEdge(edge); }
    }
    return index;
}

/** Follow resolved column data flow without traversing table containment edges. */
export function traceColumnFlow(
    graph: ColumnGraph,
    columnId: string,
    direction: 'upstream' | 'downstream',
    index = createColumnFlowIndex(graph)
) {
    const upstream = direction === 'upstream';
    const adjacency = index[direction];

    const distances = new Map([[columnId, 0]]);
    const queue = [{ id: columnId, distance: 0 }];
    const nodes: LineageNode[] = [];
    const edges: LineageEdge[] = [];
    let depth = 0;
    for (const { id, distance } of queue) {
        for (const edge of adjacency.get(id) ?? []) {
            const nextId = upstream ? edge.sourceId : edge.targetId;
            edges.push(edge);
            if (distances.has(nextId)) { continue; }
            depth = distance + 1;
            distances.set(nextId, depth);
            nodes.push(graph.nodes.get(nextId)!);
            queue.push({ id: nextId, distance: depth });
        }
    }
    return { nodes, edges, distances, depth };
}
