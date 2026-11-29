import type { LineageEdge, LineageGraph, LineageNode } from './types';

/** Follow resolved column data flow without traversing table containment edges. */
export function traceColumnFlow(
    graph: Pick<LineageGraph, 'nodes' | 'edges' | 'columnEdges'>,
    columnId: string,
    direction: 'upstream' | 'downstream'
) {
    const adjacency = new Map<string, LineageEdge[]>();
    const upstream = direction === 'upstream';
    const addEdge = (edge: LineageEdge): void => {
        if (graph.nodes.get(edge.sourceId)?.type !== 'column' || graph.nodes.get(edge.targetId)?.type !== 'column') { return; }
        const key = upstream ? edge.targetId : edge.sourceId;
        const edges = adjacency.get(key);
        if (edges) { edges.push(edge); }
        else { adjacency.set(key, [edge]); }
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
