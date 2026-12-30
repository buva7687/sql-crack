import { ImpactReport } from '../../../../src/workspace/lineage/impactAnalyzer';
import { LineageGraph } from '../../../../src/workspace/lineage/types';
import { getWebviewScript } from '../../../../src/workspace/ui/clientScripts';
import { ImpactView } from '../../../../src/workspace/ui/impactView';
import { LineageView } from '../../../../src/workspace/ui/lineageView';
import { getWebviewStyles } from '../../../../src/workspace/ui/sharedStyles';
import { TableExplorer } from '../../../../src/workspace/ui/tableExplorer';

function createGraph(): LineageGraph {
    return {
        nodes: new Map([
            ['table:orders', { id: 'table:orders', type: 'table', name: 'orders', metadata: {} }],
            ['view:daily_orders', { id: 'view:daily_orders', type: 'view', name: 'daily_orders', metadata: {} }],
        ]),
        edges: [
            {
                id: 'edge:orders-daily',
                sourceId: 'table:orders',
                targetId: 'view:daily_orders',
                type: 'direct',
                metadata: {},
            },
        ],
        columnEdges: [],
        getUpstream: () => [],
        getDownstream: () => [],
        getColumnLineage: () => [],
    };
}

describe('workspace cross-view linking', () => {
    it('renders cross-view action buttons in table, lineage, and impact detail views', () => {
        const graph = createGraph();
        const table = graph.nodes.get('table:orders')!;
        const tableHtml = new TableExplorer().generateTableView({ table, graph });
        const lineageHtml = new LineageView().generateLineageGraphView(graph, 'table:orders');
        const report: ImpactReport = {
            changeType: 'modify',
            target: { type: 'table', name: 'orders' },
            directImpacts: [],
            transitiveImpacts: [],
            summary: {
                totalAffected: 0,
                tablesAffected: 0,
                viewsAffected: 0,
                queriesAffected: 0,
                filesAffected: 0,
            },
            severity: 'low',
            suggestions: [],
        };
        const impactHtml = new ImpactView().generateImpactReport(report);

        expect(tableHtml).toContain('data-action="cross-view-lineage"');
        expect(tableHtml).toContain('data-action="cross-view-impact"');
        expect(lineageHtml).toContain('data-action="cross-view-detail"');
        expect(lineageHtml).toContain('data-action="cross-view-impact"');
        expect(impactHtml).toContain('data-action="cross-view-lineage"');
        expect(impactHtml).toContain('data-action="cross-view-detail"');

        const exportButtons = impactHtml.match(/<button[^>]*data-action="export-impact-report"[^>]*>/g) ?? [];
        expect(exportButtons.map(button => /data-format="(\w+)"/.exec(button)?.[1])).toEqual(['markdown', 'json']);
        exportButtons.forEach(button => expect(button).toContain('class="cross-link-btn"'));
    });

    it('adds accessible labels to table explorer interactive actions', () => {
        const graph = createGraph();
        const table = graph.nodes.get('table:orders')!;
        const explorer = new TableExplorer();
        const tableHtml = explorer.generateTableView({ table, graph });

        expect(tableHtml).toContain('aria-label="View lineage for orders"');
        expect(tableHtml).toContain('aria-label="Analyze impact for orders"');
        expect(tableHtml).toContain('title="View lineage for orders"');
        expect(tableHtml).toContain('title="Analyze impact for orders"');
        expect(tableHtml).toContain('class="flow-item flow-item-internal"');
        expect(tableHtml).toContain('aria-label="Explore view daily_orders"');
    });

    it('uses the analyzed node identity in impact cross-view actions', () => {
        const report: ImpactReport = {
            changeType: 'modify',
            target: { type: 'table', name: 'Users', nodeId: 'table:Users' },
            directImpacts: [],
            transitiveImpacts: [],
            summary: {
                totalAffected: 0,
                tablesAffected: 0,
                viewsAffected: 0,
                queriesAffected: 0,
                filesAffected: 0,
            },
            severity: 'low',
            suggestions: [],
        };

        const html = new ImpactView().generateImpactReport(report);

        expect(html).toContain('data-node-id="table:Users"');
        expect(html).not.toContain('data-node-id="table:users"');
    });

    it('handles cross-view actions through delegated client script logic', () => {
        const script = getWebviewScript({
            nonce: 'test',
            graphData: '{"nodes":[]}',
            searchFilterQuery: '',
            initialView: 'graph',
            currentGraphMode: 'tables',
        });
        const css = getWebviewStyles(true);

        expect(script).toContain("action.indexOf('cross-view-') === 0");
        expect(script).toContain('openImpactFormForTarget(tableName, inferredNodeId, nodeType)');
        expect(script).toContain("switchToView('lineage'");
        expect(script).toContain("action === 'cross-view-detail'");
        expect(script).not.toContain('cross-view-table-explorer');
        expect(script).not.toContain("switchToView('tableExplorer'");
        expect(script).toContain("switchToView('impact'");
        expect(script).toContain("lineageContent.addEventListener('keydown'");
        expect(script).toContain("if (e.key !== 'Enter' && e.key !== ' ')");
        expect(script).toContain("const target = e.target.closest('[data-action]');");
        expect(css).toContain('.cross-link-actions');
        expect(css).toContain('.cross-link-btn');
    });
});
