// Flow Analyzer - Analyze upstream/downstream data flow

import { LineageGraph, LineageNode, LineagePath, LineageEdge } from './types';

const MAX_CACHED_FLOWS = 128;
const MAX_CACHED_FLOW_ITEMS = 50_000;

/**
 * Options for flow analysis
 */
export interface FlowOptions {
    maxDepth?: number;         // Limit traversal depth
    includeColumns?: boolean;  // Include column-level nodes
    filterTypes?: string[];    // Filter by node type
    excludeExternal?: boolean; // Exclude external tables
}

/**
 * Result of flow analysis
 */
export interface FlowResult {
    nodes: LineageNode[];
    edges: any[];
    paths: LineagePath[];
    depth: number;
}

/**
 * Analyzes directional data flow through the lineage graph
 */
export class FlowAnalyzer {
    private readonly incomingEdgesByNodeId: Map<string, LineageEdge[]>;
    private readonly outgoingEdgesByNodeId: Map<string, LineageEdge[]>;
    private readonly directionalFlowCache = new Map<string, { result: FlowResult; weight: number }>();
    private cachedFlowItems = 0;

    constructor(private graph: LineageGraph) {
        this.incomingEdgesByNodeId = this.buildEdgeIndex('targetId');
        this.outgoingEdgesByNodeId = this.buildEdgeIndex('sourceId');
    }

    private buildEdgeIndex(direction: 'sourceId' | 'targetId'): Map<string, LineageEdge[]> {
        const index = new Map<string, LineageEdge[]>();

        for (const edge of this.graph.edges) {
            const key = edge[direction];
            const bucket = index.get(key);
            if (bucket) {
                bucket.push(edge);
            } else {
                index.set(key, [edge]);
            }
        }

        return index;
    }

    private getIncomingEdges(nodeId: string): LineageEdge[] {
        return this.incomingEdgesByNodeId.get(nodeId) || [];
    }

    private getOutgoingEdges(nodeId: string): LineageEdge[] {
        return this.outgoingEdgesByNodeId.get(nodeId) || [];
    }

    private getFlowCacheKey(
        nodeId: string,
        direction: 'upstream' | 'downstream',
        options: FlowOptions
    ): string {
        return JSON.stringify([
            direction,
            nodeId,
            options.maxDepth ?? -1,
            options.includeColumns ?? false,
            options.excludeExternal ?? false,
            [...(options.filterTypes || [])].sort(),
        ]);
    }

    private cloneFlowResult(result: FlowResult): FlowResult {
        return {
            nodes: [...result.nodes],
            edges: [...result.edges],
            paths: [...result.paths],
            depth: result.depth,
        };
    }

    private getCachedFlow(key: string): FlowResult | undefined {
        const cached = this.directionalFlowCache.get(key);
        if (!cached) { return undefined; }
        this.directionalFlowCache.delete(key);
        this.directionalFlowCache.set(key, cached);
        return this.cloneFlowResult(cached.result);
    }

    private cacheFlow(key: string, result: FlowResult): void {
        // The overview traverses every table. Limit both request count and
        // retained graph items so dense/unlimited traversals cannot accumulate
        // quadratic storage. Large results remain complete, but are not cached.
        const weight = result.nodes.length + result.edges.length + result.paths.length;
        if (weight > MAX_CACHED_FLOW_ITEMS) { return; }
        this.directionalFlowCache.set(key, { result, weight });
        this.cachedFlowItems += weight;
        while (this.directionalFlowCache.size > MAX_CACHED_FLOWS || this.cachedFlowItems > MAX_CACHED_FLOW_ITEMS) {
            const oldestKey = this.directionalFlowCache.keys().next().value!;
            this.cachedFlowItems -= this.directionalFlowCache.get(oldestKey)!.weight;
            this.directionalFlowCache.delete(oldestKey);
        }
    }

    private collectDirectionalFlow(
        nodeId: string,
        direction: 'upstream' | 'downstream',
        options: FlowOptions
    ): FlowResult {
        const {
            maxDepth = -1,
            filterTypes,
            excludeExternal = false
        } = options;

        const visited = new Set<string>([nodeId]);
        const resultNodes: LineageNode[] = [];
        const resultEdges: LineageEdge[] = [];
        let reachedDepth = 0;
        const queue: Array<{ currentId: string; currentDepth: number }> = [{
            currentId: nodeId,
            currentDepth: 0,
        }];

        for (let queueIndex = 0; queueIndex < queue.length; queueIndex++) {
            const current = queue[queueIndex];
            if (maxDepth !== -1 && current.currentDepth >= maxDepth) {
                continue;
            }
            const edges = direction === 'upstream'
                ? this.getIncomingEdges(current.currentId)
                : this.getOutgoingEdges(current.currentId);

            for (const edge of edges) {

                const nextId = direction === 'upstream' ? edge.sourceId : edge.targetId;
                const nextNode = this.graph.nodes.get(nextId);

                if (!nextNode) {continue;}
                if (excludeExternal && nextNode.type === 'external') {continue;}
                if (filterTypes && !filterTypes.includes(nextNode.type)) {continue;}
                // Reaching an existing node still represents a real dependency
                // (converging branches, parallel edges, or cycle closures).
                resultEdges.push(edge);
                if (visited.has(nextNode.id)) {continue;}

                visited.add(nextNode.id);
                const nextDepth = current.currentDepth + 1;
                resultNodes.push(nextNode);
                reachedDepth = Math.max(reachedDepth, nextDepth);
                queue.push({
                    currentId: nextNode.id,
                    currentDepth: nextDepth,
                });
            }
        }

        return {
            nodes: resultNodes,
            edges: resultEdges,
            paths: this.buildPathsFromEdges(resultEdges),
            depth: reachedDepth
        };
    }

    /**
     * Get all nodes upstream of a target (data sources)
     */
    getUpstream(nodeId: string, options: FlowOptions = {}): FlowResult {
        const key = this.getFlowCacheKey(nodeId, 'upstream', options);
        const cached = this.getCachedFlow(key);
        if (cached) {
            return cached;
        }
        const result = this.collectDirectionalFlow(nodeId, 'upstream', options);
        this.cacheFlow(key, result);
        return this.cloneFlowResult(result);
    }

    /**
     * Get all nodes downstream of a source (data consumers)
     */
    getDownstream(nodeId: string, options: FlowOptions = {}): FlowResult {
        const key = this.getFlowCacheKey(nodeId, 'downstream', options);
        const cached = this.getCachedFlow(key);
        if (cached) {
            return cached;
        }
        const result = this.collectDirectionalFlow(nodeId, 'downstream', options);
        this.cacheFlow(key, result);
        return this.cloneFlowResult(result);
    }

    /**
     * Get the complete data flow path between two nodes
     */
    getPathBetween(sourceId: string, targetId: string): LineagePath[] {
        const paths: LineagePath[] = [];
        const visited = new Set<string>();

        const dfs = (currentId: string, currentPath: LineageNode[], currentEdges: LineageEdge[]): void => {
            if (currentId === targetId) {
                paths.push({
                    nodes: [...currentPath],
                    edges: [...currentEdges],
                    depth: currentPath.length
                });
                return;
            }

            visited.add(currentId);

            for (const edge of this.getOutgoingEdges(currentId)) {
                if (visited.has(edge.targetId)) {continue;}

                const targetNode = this.graph.nodes.get(edge.targetId);
                if (!targetNode) {continue;}

                dfs(
                    edge.targetId,
                    [...currentPath, targetNode],
                    [...currentEdges, edge]
                );
            }

            visited.delete(currentId);
        };

        const sourceNode = this.graph.nodes.get(sourceId);
        if (sourceNode) {
            dfs(sourceId, [sourceNode], []);
        }

        return paths;
    }

    /**
     * Find root sources (tables with no upstream dependencies)
     */
    findRootSources(): LineageNode[] {
        const roots: LineageNode[] = [];

        for (const [id, node] of this.graph.nodes) {
            if (node.type === 'external') {continue;}

            if (this.getIncomingEdges(id).length === 0) {
                roots.push(node);
            }
        }

        return roots;
    }

    /**
     * Find terminal nodes (tables with no downstream consumers)
     */
    findTerminalNodes(): LineageNode[] {
        const terminals: LineageNode[] = [];

        for (const [id, node] of this.graph.nodes) {
            if (node.type === 'external') {continue;}

            if (this.getOutgoingEdges(id).length === 0) {
                terminals.push(node);
            }
        }

        return terminals;
    }

    /**
     * Detect circular dependencies
     */
    detectCycles(): LineagePath[] {
        const cycles: LineagePath[] = [];
        const visited = new Set<string>();
        const recStack = new Set<string>();

        const dfs = (nodeId: string, path: LineageNode[], edges: LineageEdge[]): void => {
            visited.add(nodeId);
            recStack.add(nodeId);

            for (const edge of this.getOutgoingEdges(nodeId)) {
                const targetNode = this.graph.nodes.get(edge.targetId);
                if (!targetNode) {continue;}

                if (recStack.has(edge.targetId)) {
                    // Found a cycle
                    const cycleStart = path.findIndex(n => n.id === edge.targetId);
                    const cycleNodes = path.slice(cycleStart);
                    cycles.push({
                        nodes: [...cycleNodes, targetNode],
                        edges: [...edges, edge],
                        depth: cycleNodes.length + 1
                    });
                } else if (!visited.has(edge.targetId)) {
                    dfs(
                        edge.targetId,
                        [...path, targetNode],
                        [...edges, edge]
                    );
                }
            }

            recStack.delete(nodeId);
        };

        for (const [id] of this.graph.nodes) {
            if (!visited.has(id)) {
                const node = this.graph.nodes.get(id);
                if (node) {
                    dfs(id, [node], []);
                }
            }
        }

        return cycles;
    }

    /**
     * Build paths from edges for flow result
     */
    private buildPathsFromEdges(edges: LineageEdge[]): LineagePath[] {
        const paths: LineagePath[] = [];
        const processed = new Set<string>();

        for (const edge of edges) {
            const pathKey = `${edge.sourceId}->${edge.targetId}`;
            if (processed.has(pathKey)) {continue;}

            const sourceNode = this.graph.nodes.get(edge.sourceId);
            const targetNode = this.graph.nodes.get(edge.targetId);

            if (sourceNode && targetNode) {
                paths.push({
                    nodes: [sourceNode, targetNode],
                    edges: [edge],
                    depth: 1
                });
                processed.add(pathKey);
            }
        }

        return paths;
    }

}
