/**
 * ImpactAnalyzer Tests
 *
 * Tests for impact analysis: table changes, column changes, severity, suggestions.
 * Uses real FlowAnalyzer wrapping mock graphs.
 */

import { ImpactAnalyzer, ChangeType } from '../../../../src/workspace/lineage/impactAnalyzer';
import { FlowAnalyzer } from '../../../../src/workspace/lineage/flowAnalyzer';
import { LineageGraph, LineageNode, LineageEdge, ColumnLineageEdge } from '../../../../src/workspace/lineage/types';

// --- Helpers ---

function makeNode(id: string, type: LineageNode['type'] = 'table', name?: string, extra?: Partial<LineageNode>): LineageNode {
    return { id, type, name: name ?? id, metadata: {}, ...extra };
}

function makeEdge(sourceId: string, targetId: string, type: LineageEdge['type'] = 'direct', metadata?: Record<string, any>): LineageEdge {
    return { id: `${sourceId}->${targetId}`, sourceId, targetId, type, metadata: metadata ?? {} };
}

function createMockGraph(
    nodes: LineageNode[],
    edges: LineageEdge[],
    columnEdges: ColumnLineageEdge[] = []
): LineageGraph {
    const nodeMap = new Map<string, LineageNode>();
    for (const n of nodes) { nodeMap.set(n.id, n); }
    return {
        nodes: nodeMap,
        edges,
        columnEdges,
        getUpstream: () => [],
        getDownstream: () => [],
        getColumnLineage: () => []
    };
}

function makeAnalyzer(
    nodes: LineageNode[],
    edges: LineageEdge[],
    columnEdges: ColumnLineageEdge[] = []
): { graph: LineageGraph; analyzer: ImpactAnalyzer } {
    const graph = createMockGraph(nodes, edges, columnEdges);
    const flow = new FlowAnalyzer(graph);
    const analyzer = new ImpactAnalyzer(graph, flow);
    return { graph, analyzer };
}

// --- Tests ---

describe('ImpactAnalyzer', () => {
    it('keeps node metadata precedence and the first incident edge when resolving locations', () => {
        const nodes = [
            makeNode('table:root', 'table', 'root'),
            makeNode('view:edge_only', 'view', 'edge_only'),
            makeNode('view:defined', 'view', 'defined', { metadata: { filePath: 'definition.sql', lineNumber: 7 } }),
        ];
        const edges = [
            makeEdge('table:root', 'view:edge_only'),
            makeEdge('table:root', 'view:edge_only', 'direct', { filePath: 'first.sql', lineNumber: 3 }),
            makeEdge('view:edge_only', 'view:defined', 'direct', { filePath: 'later.sql', lineNumber: 4 }),
        ];
        const { analyzer } = makeAnalyzer(nodes, edges);
        const report = analyzer.analyzeTableChange('root');

        expect(report.directImpacts[0]).toMatchObject({ filePath: 'first.sql', lineNumber: 3 });
        expect(report.transitiveImpacts[0]).toMatchObject({ filePath: 'definition.sql', lineNumber: 7 });
    });

    it('resolves edge-only locations in linear work across a large impact report', () => {
        const count = 300;
        const nodes = Array.from({ length: count }, (_, index) => makeNode(`table:n${index}`, 'table', `n${index}`));
        let endpointReads = 0;
        const edges = nodes.slice(1).map((node, index) => {
            const edge = makeEdge(nodes[index].id, node.id, 'direct', { filePath: `${index}.sql`, lineNumber: index + 1 });
            const sourceId = edge.sourceId;
            Object.defineProperty(edge, 'sourceId', { get: () => { endpointReads++; return sourceId; } });
            return edge;
        });
        const { analyzer } = makeAnalyzer(nodes, edges);

        const report = analyzer.analyzeTableChange('n0');
        expect(report.summary.totalAffected).toBe(count - 1);
        expect(report.transitiveImpacts.at(-1)).toMatchObject({ filePath: '298.sql', lineNumber: 299 });
        // Count actual edge accesses, independent of hardware or wall-clock noise.
        expect(endpointReads).toBeLessThan(count * 10);
    });

    describe('analyzeTableChange', () => {
        it('returns not-found report for unknown table', () => {
            const { analyzer } = makeAnalyzer([], []);
            const report = analyzer.analyzeTableChange('nonexistent');
            expect(report.severity).toBe('low');
            expect(report.summary.totalAffected).toBe(0);
            expect(report.suggestions.some(s => s.includes('not found'))).toBe(true);
        });

        it('identifies direct impacts', () => {
            const nodes = [
                makeNode('table:orders', 'table', 'orders'),
                makeNode('table:report', 'table', 'report', { filePath: 'report.sql' })
            ];
            const edges = [makeEdge('table:orders', 'table:report')];
            const { analyzer } = makeAnalyzer(nodes, edges);

            const report = analyzer.analyzeTableChange('orders');
            expect(report.directImpacts).toHaveLength(1);
            expect(report.directImpacts[0].node.id).toBe('table:report');
            expect(report.directImpacts[0].impactType).toBe('direct');
        });

        it('uses the selected case-sensitive node identity for impact analysis', () => {
            const nodes = [
                makeNode('table:Users', 'table', 'Users'),
                makeNode('table:users', 'table', 'users'),
                makeNode('view:upper_report', 'view', 'upper_report'),
                makeNode('view:lower_report', 'view', 'lower_report'),
            ];
            const edges = [
                makeEdge('table:Users', 'view:upper_report'),
                makeEdge('table:users', 'view:lower_report'),
            ];
            const { analyzer } = makeAnalyzer(nodes, edges);

            const report = analyzer.analyzeTableChange('Users', 'modify', 'table', 'table:Users');

            expect(report.target.nodeId).toBe('table:Users');
            expect(report.directImpacts.map(impact => impact.node.id)).toEqual(['view:upper_report']);
        });

        it('resolves view targets when requested type is view', () => {
            const nodes = [
                makeNode('view:daily_orders', 'view', 'daily_orders'),
                makeNode('table:consumer', 'table', 'consumer', { filePath: 'consumer.sql' }),
            ];
            const edges = [makeEdge('view:daily_orders', 'table:consumer')];
            const { analyzer } = makeAnalyzer(nodes, edges);

            const report = analyzer.analyzeTableChange('daily_orders', 'modify', 'view');
            expect(report.target.type).toBe('view');
            expect(report.target.name).toBe('daily_orders');
            expect(report.directImpacts).toHaveLength(1);
            expect(report.directImpacts[0].node.id).toBe('table:consumer');
        });

        it('returns view-specific not-found report when requested type is view', () => {
            const { analyzer } = makeAnalyzer([], []);
            const report = analyzer.analyzeTableChange('missing_view', 'modify', 'view');
            expect(report.target.type).toBe('view');
            expect(report.suggestions.some(s => s.includes("view 'missing_view' not found"))).toBe(true);
        });

        it('identifies transitive impacts across independent definition files', () => {
            const nodes = [
                makeNode('table:orders', 'table', 'orders', {
                    filePath: 'orders.sql',
                    metadata: { definitionFiles: ['orders.sql'] }
                }),
                makeNode('table:staging', 'table', 'staging', {
                    filePath: 'staging.sql',
                    metadata: { definitionFiles: ['staging.sql'] }
                }),
                makeNode('table:report', 'table', 'report', {
                    filePath: 'report.sql',
                    metadata: { definitionFiles: ['report.sql'] }
                })
            ];
            const edges = [
                makeEdge('table:orders', 'table:staging', 'direct', { filePath: 'staging.sql' }),
                makeEdge('table:staging', 'table:report', 'direct', { filePath: 'report.sql' })
            ];
            const { analyzer } = makeAnalyzer(nodes, edges);

            const report = analyzer.analyzeTableChange('orders');
            expect(report.directImpacts).toHaveLength(1);
            expect(report.transitiveImpacts.map(impact => impact.node.id)).toContain('table:report');
        });

        it('counts unique affected statements instead of affected graph nodes', () => {
            const nodes = [
                makeNode('table:orders', 'table', 'orders'),
                makeNode('table:staging', 'table', 'staging', { filePath: 'pipeline.sql' }),
                makeNode('table:audit', 'table', 'audit', { filePath: 'pipeline.sql' }),
                makeNode('view:report', 'view', 'report', { filePath: 'report.sql' }),
                makeNode('table:unrelated', 'table', 'unrelated'),
            ];
            const edges = [
                makeEdge('table:orders', 'table:staging', 'direct', { filePath: 'pipeline.sql', statementIndex: 0 }),
                makeEdge('table:orders', 'table:audit', 'direct', { filePath: 'pipeline.sql', statementIndex: 0 }),
                makeEdge('table:staging', 'view:report', 'direct', { filePath: 'report.sql', statementIndex: 0 }),
                // This statement also writes an affected node, but it is not on a path from orders.
                makeEdge('table:unrelated', 'view:report', 'direct', { filePath: 'other.sql', statementIndex: 0 }),
            ];
            const { analyzer } = makeAnalyzer(nodes, edges);

            const report = analyzer.analyzeTableChange('orders');

            expect(report.summary.totalAffected).toBe(3);
            expect(report.summary.queriesAffected).toBe(2);
        });

        it('does not guess a query count when statement identity is unavailable', () => {
            const nodes = [
                makeNode('table:orders', 'table', 'orders'),
                makeNode('view:report', 'view', 'report', { filePath: 'report.sql' }),
            ];
            const edges = [makeEdge('table:orders', 'view:report')];
            const { analyzer } = makeAnalyzer(nodes, edges);

            const report = analyzer.analyzeTableChange('orders');

            expect(report.summary.totalAffected).toBe(1);
            expect(report.summary.queriesAffected).toBe(0);
        });

        it('respects changeType in report', () => {
            const nodes = [makeNode('table:orders', 'table', 'orders')];
            const { analyzer } = makeAnalyzer(nodes, []);
            const report = analyzer.analyzeTableChange('orders', 'drop');
            expect(report.changeType).toBe('drop');
        });

        it('generates drop suggestions when changeType is drop', () => {
            const nodes = [makeNode('table:orders', 'table', 'orders')];
            const { analyzer } = makeAnalyzer(nodes, []);
            const report = analyzer.analyzeTableChange('orders', 'drop');
            expect(report.suggestions.some(s => s.includes('deprecated'))).toBe(true);
        });

        it('generates rename suggestions when changeType is rename', () => {
            const nodes = [makeNode('table:orders', 'table', 'orders')];
            const { analyzer } = makeAnalyzer(nodes, []);
            const report = analyzer.analyzeTableChange('orders', 'rename');
            expect(report.suggestions.some(s => s.includes('references') || s.includes('alias'))).toBe(true);
        });

        it('skips own column nodes from impacts', () => {
            const nodes = [
                makeNode('table:orders', 'table', 'orders'),
                makeNode('column:orders.id', 'column', 'id', { parentId: 'table:orders' })
            ];
            const edges = [
                makeEdge('table:orders', 'column:orders.id', 'direct', { relationship: 'contains' })
            ];
            const { analyzer } = makeAnalyzer(nodes, edges);
            const report = analyzer.analyzeTableChange('orders');
            expect(report.directImpacts).toHaveLength(0);
        });

        it('uses safe table names for orphan foreign-key columns without parentId', () => {
            const nodes = [
                makeNode('table:customers', 'table', 'customers'),
                makeNode('column:unknown.customer_id', 'column', 'customer_id', {
                    columnInfo: {
                        name: 'customer_id',
                        dataType: 'INTEGER',
                        nullable: false,
                        primaryKey: false,
                        foreignKey: {
                            referencedTable: 'customers',
                            referencedColumn: 'id'
                        }
                    }
                })
            ];
            const { analyzer } = makeAnalyzer(nodes, []);

            const report = analyzer.analyzeTableChange('customers');
            const reasons = report.transitiveImpacts.map(i => i.reason);

            expect(reasons.some(reason => reason.includes('null.'))).toBe(false);
            expect(reasons.some(reason => reason.endsWith('.customer_id'))).toBe(true);
        });
    });

    describe('analyzeColumnChange', () => {
        it('returns a safe report when table name is missing', () => {
            const { analyzer } = makeAnalyzer([], []);
            const report = analyzer.analyzeColumnChange(undefined, 'amount');

            expect(report.target.type).toBe('column');
            expect(report.target.name).toBe('amount');
            expect(report.summary.totalAffected).toBe(0);
            expect(report.suggestions).toContain('Table name is required for column impact analysis.');
        });

        it('falls back to table-level when column node not found', () => {
            const nodes = [makeNode('table:orders', 'table', 'orders')];
            const { analyzer } = makeAnalyzer(nodes, []);
            const report = analyzer.analyzeColumnChange('orders', 'missing_col');
            // Falls back to analyzeTableChange
            expect(report.target.type).toBe('table');
        });

        it('finds downstream impacts of a column', () => {
            const nodes = [
                makeNode('column:orders.amount', 'column', 'amount'),
                makeNode('column:report.total', 'column', 'total', { filePath: 'report.sql' })
            ];
            const edges = [makeEdge('column:orders.amount', 'column:report.total')];
            const { analyzer } = makeAnalyzer(nodes, edges);

            const report = analyzer.analyzeColumnChange('orders', 'amount');
            expect(report.target.type).toBe('column');
            expect(report.directImpacts).toHaveLength(1);
        });
    });

    describe('calculateSeverity', () => {
        it('returns low for 0-2 affected', () => {
            const { analyzer } = makeAnalyzer([], []);
            expect(analyzer.calculateSeverity({
                summary: { totalAffected: 0, tablesAffected: 0, viewsAffected: 0, queriesAffected: 0, filesAffected: 0 }
            })).toBe('low');
            expect(analyzer.calculateSeverity({
                summary: { totalAffected: 2, tablesAffected: 1, viewsAffected: 0, queriesAffected: 2, filesAffected: 1 }
            })).toBe('low');
        });

        it('returns medium for 3-9 affected', () => {
            const { analyzer } = makeAnalyzer([], []);
            expect(analyzer.calculateSeverity({
                summary: { totalAffected: 5, tablesAffected: 3, viewsAffected: 0, queriesAffected: 5, filesAffected: 2 }
            })).toBe('medium');
        });

        it('returns high for 10-19 affected', () => {
            const { analyzer } = makeAnalyzer([], []);
            expect(analyzer.calculateSeverity({
                summary: { totalAffected: 15, tablesAffected: 10, viewsAffected: 2, queriesAffected: 15, filesAffected: 5 }
            })).toBe('high');
        });

        it('returns critical for 20+ affected', () => {
            const { analyzer } = makeAnalyzer([], []);
            expect(analyzer.calculateSeverity({
                summary: { totalAffected: 25, tablesAffected: 15, viewsAffected: 5, queriesAffected: 25, filesAffected: 8 }
            })).toBe('critical');
        });
    });

    describe('analyzeRename', () => {
        it('delegates table rename to analyzeTableChange', () => {
            const nodes = [makeNode('table:orders', 'table', 'orders')];
            const { analyzer } = makeAnalyzer(nodes, []);
            const report = analyzer.analyzeRename('table', 'orders', 'orders_v2');
            expect(report.changeType).toBe('rename');
            expect(report.target.name).toBe('orders');
        });

        it('delegates column rename to analyzeColumnChange', () => {
            const nodes = [
                makeNode('table:orders', 'table', 'orders'),
                makeNode('column:orders.amount', 'column', 'amount')
            ];
            const { analyzer } = makeAnalyzer(nodes, []);
            const report = analyzer.analyzeRename('column', 'amount', 'total', 'orders');
            expect(report.changeType).toBe('rename');
        });
    });

    describe('analyzeDrop', () => {
        it('delegates table drop to analyzeTableChange', () => {
            const nodes = [makeNode('table:orders', 'table', 'orders')];
            const { analyzer } = makeAnalyzer(nodes, []);
            const report = analyzer.analyzeDrop('table', 'orders');
            expect(report.changeType).toBe('drop');
        });

        it('delegates column drop to analyzeColumnChange', () => {
            const nodes = [
                makeNode('table:orders', 'table', 'orders'),
                makeNode('column:orders.amount', 'column', 'amount')
            ];
            const { analyzer } = makeAnalyzer(nodes, []);
            const report = analyzer.analyzeDrop('column', 'amount', 'orders');
            expect(report.changeType).toBe('drop');
        });
    });

    describe('addColumn suggestions', () => {
        it('generates SELECT * warning for addColumn change type', () => {
            const nodes = [makeNode('table:orders', 'table', 'orders')];
            const { analyzer } = makeAnalyzer(nodes, []);
            const report = analyzer.analyzeTableChange('orders', 'addColumn');
            expect(report.suggestions.some(s => s.includes('SELECT *'))).toBe(true);
        });
    });

    describe('high severity suggestions', () => {
        it('includes maintenance window suggestion when severity is high or critical', () => {
            // Build a graph with 20+ downstream nodes to trigger critical severity
            const nodes: LineageNode[] = [makeNode('table:core', 'table', 'core')];
            const edges: LineageEdge[] = [];
            for (let i = 0; i < 25; i++) {
                const id = `table:dep${i}`;
                nodes.push(makeNode(id, 'table', `dep${i}`, { filePath: 'same.sql' }));
                edges.push(makeEdge('table:core', id));
            }
            // Set the core node's filePath so the cross-file filter doesn't exclude deps
            nodes[0].filePath = 'same.sql';
            const { analyzer } = makeAnalyzer(nodes, edges);
            const report = analyzer.analyzeTableChange('core');
            expect(report.suggestions.some(s => s.includes('maintenance window') || s.includes('rollback'))).toBe(true);
        });
    });

    describe('edge lookup scaling', () => {
        it('resolves column nodes from constructor indexes without scanning every graph node', () => {
            const nodes = [
                makeNode('table:orders', 'table', 'orders'),
                makeNode('column:orders.Amount', 'column', 'Amount', { parentId: 'table:orders' }),
            ];
            const { graph, analyzer } = makeAnalyzer(nodes, []);
            const valuesSpy = jest.spyOn(graph.nodes, 'values');

            expect((analyzer as any).resolveColumnNodeId('table:orders', 'amount'))
                .toBe('column:orders.Amount');
            expect(valuesSpy).not.toHaveBeenCalled();
        });

        it('indexes graph and column edges instead of repeatedly scanning them per downstream node', () => {
            const nodes = [
                makeNode('table:orders', 'table', 'orders', { filePath: 'shared.sql' }),
                makeNode('column:report.total', 'column', 'total', {
                    parentId: 'table:report',
                    filePath: 'shared.sql'
                }),
                makeNode('table:report', 'table', 'report', { filePath: 'shared.sql' })
            ];
            const edges = [
                makeEdge('table:orders', 'column:report.total'),
                makeEdge('column:report.total', 'table:report')
            ];
            const columnEdges: ColumnLineageEdge[] = [{
                id: 'orders.amount->report.total',
                sourceTableId: 'table:orders',
                sourceColumnName: 'amount',
                targetTableId: 'table:report',
                targetColumnName: 'total',
                transformationType: 'direct',
                filePath: 'shared.sql',
                lineNumber: 1
            }];
            const { graph, analyzer } = makeAnalyzer(nodes, edges, columnEdges);
            const graphSomeSpy = jest.spyOn(graph.edges, 'some');
            const columnFindSpy = jest.spyOn(graph.columnEdges, 'find');

            const report = analyzer.analyzeTableChange('orders');

            expect(report.summary.totalAffected).toBeGreaterThan(0);
            expect(graphSomeSpy).not.toHaveBeenCalled();
            expect(columnFindSpy).not.toHaveBeenCalled();
        });

        it('indexes direct column targets once', () => {
            const nodes = [
                makeNode('column:orders.amount', 'column', 'amount'),
                makeNode('column:report.total', 'column', 'total', { filePath: 'report.sql' })
            ];
            const edges = [makeEdge('column:orders.amount', 'column:report.total')];
            const { graph, analyzer } = makeAnalyzer(nodes, edges);
            const graphSomeSpy = jest.spyOn(graph.edges, 'some');

            const report = analyzer.analyzeColumnChange('orders', 'amount');

            expect(report.directImpacts).toHaveLength(1);
            expect(graphSomeSpy).not.toHaveBeenCalled();
        });
    });
});
