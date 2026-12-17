import type { FlowEdge, FlowNode } from '../types';

// Dagre's crossing minimization becomes expensive on large SQL graphs. Below
// these sizes it takes about a second at worst and draws a tidier graph.
export function needsFastLayout(nodes: FlowNode[], edges: FlowEdge[]): boolean {
    return nodes.length > 1000 || edges.length > 1000;
}

/** Linear-time ranking, with cycles condensed before assigning dependency levels. */
export function layoutGraphLayered(
    nodes: FlowNode[], edges: FlowEdge[],
    options: { horizontal?: boolean; bottomUp: boolean; nodesep: number; ranksep: number; margin: number }
): void {
    const byId = new Map(nodes.map((node, index) => [node.id, index]));
    const outgoing: number[][] = nodes.map(() => []);
    const incoming: number[][] = nodes.map(() => []);
    for (const edge of edges) {
        const source = byId.get(edge.source);
        const target = byId.get(edge.target);
        if (source === undefined || target === undefined) { continue; }
        outgoing[source].push(target);
        incoming[target].push(source);
    }

    // Iterative Kosaraju avoids a call-stack limit on long join/UNION chains.
    const visited = new Set<number>();
    const finished: number[] = [];
    for (let root = 0; root < nodes.length; root++) {
        if (visited.has(root)) { continue; }
        visited.add(root);
        const stack = [{ node: root, next: 0 }];
        while (stack.length) {
            const frame = stack[stack.length - 1];
            if (frame.next === outgoing[frame.node].length) {
                finished.push(frame.node);
                stack.pop();
            } else {
                const next = outgoing[frame.node][frame.next++];
                if (!visited.has(next)) {
                    visited.add(next);
                    stack.push({ node: next, next: 0 });
                }
            }
        }
    }
    const component = nodes.map(() => -1);
    let count = 0;
    for (let index = finished.length - 1; index >= 0; index--) {
        const root = finished[index];
        if (component[root] !== -1) { continue; }
        component[root] = count;
        const stack = [root];
        for (const current of stack) {
            for (const next of incoming[current]) {
                if (component[next] !== -1) { continue; }
                component[next] = count;
                stack.push(next);
            }
        }
        count++;
    }
    const successors = Array.from({ length: count }, () => new Set<number>());
    const indegree = Array<number>(count).fill(0);
    outgoing.forEach((targets, source) => {
        for (const target of targets) {
            const from = component[source], to = component[target];
            if (from === to || successors[from].has(to)) { continue; }
            successors[from].add(to);
            indegree[to]++;
        }
    });
    const ranks = Array<number>(count).fill(0);
    const queue = indegree.flatMap((degree, index) => degree === 0 ? [index] : []);
    for (const current of queue) {
        for (const next of successors[current]) {
            ranks[next] = Math.max(ranks[next], ranks[current] + 1);
            if (--indegree[next] === 0) { queue.push(next); }
        }
    }
    // Draw a source next to its first consumer. Left at rank 0, the last table of
    // a join chain would sit a whole graph away from its join.
    const inputCount = Array<number>(count).fill(0);
    successors.forEach(targets => targets.forEach(target => { inputCount[target]++; }));
    for (let index = queue.length - 1; index >= 0; index--) {
        const current = queue[index];
        if (inputCount[current] >= successors[current].size) { continue; }
        let nearest = Infinity;
        for (const next of successors[current]) { nearest = Math.min(nearest, ranks[next]); }
        ranks[current] = nearest - 1;
    }
    const layerIndexes: number[][] = [];
    nodes.forEach((_node, index) => {
        (layerIndexes[ranks[component[index]]] ??= []).push(index);
    });
    orderLayers(layerIndexes, incoming, outgoing);
    const layers = layerIndexes.map(layer => layer.map(index => nodes[index]));
    const horizontal = options.horizontal;
    const size = (node: FlowNode) => horizontal ? node.width : node.height;
    const crossSize = (node: FlowNode) => horizontal ? node.height : node.width;
    const widths = layers.map(layer => layer.reduce((sum, node) => sum + crossSize(node), 0) + (layer.length - 1) * options.nodesep);
    const heights = layers.map(layer => layer.reduce((max, node) => Math.max(max, size(node)), 0));
    const maxWidth = widths.reduce((max, width) => Math.max(max, width), 0);
    const totalHeight = heights.reduce((sum, height) => sum + height, 0) + Math.max(0, layers.length - 1) * options.ranksep;
    let along = options.margin;
    layers.forEach((layer, rank) => {
        let cross = options.margin + (maxWidth - widths[rank]) / 2;
        for (const node of layer) {
            const position = options.bottomUp ? 2 * options.margin + totalHeight - along - size(node) : along;
            node.x = horizontal ? position : cross;
            node.y = horizontal ? cross : position;
            cross += crossSize(node) + options.nodesep;
        }
        along += heights[rank] + options.ranksep;
    });
}

/** Sort each layer by the mean position of its neighbours, so related nodes line up. */
function orderLayers(layers: number[][], incoming: number[][], outgoing: number[][]): void {
    const position = new Map<number, number>();
    const place = (layer: number[]): void => layer.forEach((node, index) => position.set(node, index - (layer.length - 1) / 2));
    const sort = (layer: number[], neighbours: number[][]): void => {
        const weights = new Map(layer.map(node => {
            const near = neighbours[node];
            const weight = near.length === 0 ? position.get(node)!
                : near.reduce((sum, neighbour) => sum + position.get(neighbour)!, 0) / near.length;
            return [node, weight];
        }));
        layer.sort((left, right) => weights.get(left)! - weights.get(right)!);
        place(layer);
    };
    layers.forEach(place);
    for (let index = layers.length - 2; index >= 0; index--) { sort(layers[index], outgoing); }
    for (let index = 1; index < layers.length; index++) { sort(layers[index], incoming); }
}
