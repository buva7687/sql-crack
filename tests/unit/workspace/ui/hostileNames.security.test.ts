import { FlowAnalyzer } from '../../../../src/workspace/lineage/flowAnalyzer';
import type { ImpactReport } from '../../../../src/workspace/lineage/impactAnalyzer';
import type { LineageEdge, LineageGraph, LineageNode } from '../../../../src/workspace/lineage/types';
import { ImpactView } from '../../../../src/workspace/ui/impactView';
import { LineageView } from '../../../../src/workspace/ui/lineageView';
import { TableExplorer } from '../../../../src/workspace/ui/tableExplorer';
import { createIssuesPageHtml } from '../../../../src/workspace/panel/issuesPage';
import { createErrorHtml } from '../../../../src/workspace/panel/statePages';
import { buildWorkspaceGraphSvg } from '../../../../src/workspace/panel/graphExportBuilders';
import { escapeHtml } from '../../../../src/shared/stringUtils';
import { HOSTILE_NAMES, findInjectedMarkup, readTags } from '../../../helpers/htmlInjection';

// Table, column, CTE and file names come from whatever repository is open, so
// every view must render them as text.

function createGraph(payload: string): { graph: LineageGraph; center: LineageNode } {
    const filePath = `/repo/${payload}.sql`;
    const nodes = new Map<string, LineageNode>();
    const add = (id: string, type: LineageNode['type'], extra: Partial<LineageNode> = {}): LineageNode => {
        const node = { id, type, name: `${payload} ${type}`, filePath, lineNumber: 3, metadata: {}, ...extra } as LineageNode;
        nodes.set(id, node);
        return node;
    };
    const center = add(`table:${payload}`, 'table');
    add(`view:${payload}`, 'view');
    add(`cte:${payload}`, 'cte');
    add(`external:${payload}`, 'external');
    add(`column:${payload}`, 'column', {
        parentId: center.id,
        columnInfo: { name: payload, dataType: payload, nullable: true, primaryKey: false } as any,
    });
    const edge = (sourceId: string, targetId: string): LineageEdge => ({
        id: `${sourceId}->${targetId}`, sourceId, targetId, type: 'direct', transformation: payload,
        metadata: { filePath, lineNumber: 1, tables: [payload], context: payload },
    } as unknown as LineageEdge);
    const edges = [
        edge(`external:${payload}`, center.id),
        edge(center.id, `view:${payload}`),
        edge(`cte:${payload}`, center.id),
    ];
    const graph = {
        nodes, edges, columnEdges: [],
        getUpstream: () => [], getDownstream: () => [], findPath: () => null, getColumnLineage: () => [],
    } as unknown as LineageGraph;
    return { graph, center };
}

function createReport(payload: string, graph: LineageGraph): ImpactReport {
    const items = [...graph.nodes.values()].map(node => ({
        node, impactType: 'direct', reason: payload, filePath: node.filePath, lineNumber: 2, severity: 'high',
    }));
    return {
        changeType: 'drop',
        target: { type: 'column', name: payload, tableName: payload, nodeId: payload },
        directImpacts: items, transitiveImpacts: items, affectedFiles: [`/repo/${payload}.sql`],
        summary: { totalAffected: 2, tablesAffected: 1, viewsAffected: 1, queriesAffected: 1, filesAffected: 1 },
        severity: 'high', suggestions: [payload],
    } as unknown as ImpactReport;
}

function renderViews(payload: string): Record<string, string> {
    const { graph, center } = createGraph(payload);
    const flow = new FlowAnalyzer(graph).getUpstream(center.id);
    const downstream = new FlowAnalyzer(graph).getDownstream(center.id);
    const lineage = new LineageView();
    const explorer = new TableExplorer();
    const impact = new ImpactView();
    const path = { nodes: [...graph.nodes.values()], edges: graph.edges, depth: 2 };
    const detail = { name: payload, type: 'table', filePath: `/repo/${payload}.sql`, lineNumber: 1 };
    return {
        lineageSearch: lineage.generateLineageSearchView(graph),
        lineageGraph: lineage.generateLineageGraphView(graph, center.id, { expandedNodes: new Set([center.id]) }),
        lineageMissingNode: lineage.generateLineageGraphView(graph, payload, { displayLabel: payload }),
        lineagePath: lineage.generateLineageView(path as any, { showColumns: true }),
        columnLineage: lineage.generateColumnLineageView({ upstream: [path as any], downstream: [path as any] }),
        flowDiagram: lineage.generateFlowDiagram(flow),
        tableList: explorer.generateTableList(graph),
        tableView: explorer.generateTableView({
            table: center, upstream: flow, downstream, graph,
            columns: [{ name: payload, dataType: payload, nullable: false, primaryKey: true }],
            columnLineage: new Map([[payload, [path]]]),
        } as any),
        impactForm: impact.generateImpactForm(graph),
        impactReport: impact.generateImpactReport(createReport(payload, graph)),
        errorPage: createErrorHtml({ nonce: 'n', isDarkTheme: true, message: payload, detail: payload, statusLine: payload }),
        issuesPage: createIssuesPageHtml({
            nonce: 'n', styles: '', script: '', totalIssues: 4, escapeHtml,
            detailedStats: {
                orphanedDetails: [detail],
                missingDetails: [{ tableName: payload, referenceCount: 1, references: [{ filePath: detail.filePath, lineNumber: 1, context: payload }], referencingFiles: [detail.filePath] }],
                parseErrorDetails: [{ filePath: detail.filePath, fileName: payload, error: payload }],
                parseWarningDetails: [{ filePath: detail.filePath, fileName: payload, warnings: [payload] }],
            } as any,
        }),
        svgExport: buildWorkspaceGraphSvg({
            nodes: [{ id: payload, label: payload, type: 'table', filePath: detail.filePath, x: 0, y: 0, width: 100, height: 40 },
                { id: 'b', label: payload, type: 'file', x: 0, y: 90, width: 100, height: 40 }],
            edges: [{ id: payload, source: payload, target: 'b', referenceType: 'select', count: 1, tables: [payload] }],
            stats: {},
        } as any, true, escapeHtml),
    };
}

describe('workspace views render hostile names as text', () => {
    it.each(HOSTILE_NAMES)('%s', payload => {
        for (const [view, html] of Object.entries(renderViews(payload))) {
            expect({ view, injected: findInjectedMarkup(html) }).toEqual({ view, injected: [] });
        }
    });

    it('puts the name on every view, so the check above is not vacuous', () => {
        const views = renderViews('zz_marker_zz');
        const missing = Object.entries(views).filter(([, html]) => !html.includes('zz_marker_zz')).map(([view]) => view);
        expect(missing).toEqual([]);
        expect(Object.keys(views)).toHaveLength(13);
    });

    it('detects break-outs from text, quoted attributes and unquoted attributes', () => {
        expect(findInjectedMarkup('<p><pwned-text></p>')).toEqual(['<pwned-text>']);
        expect(findInjectedMarkup('<p title="" onpwned="1">x</p>')).toEqual(['<p onpwned>']);
        expect(findInjectedMarkup("<p title='' onpwned='1'>x</p>")).toEqual(['<p onpwned>']);
        expect(findInjectedMarkup('<p title="&quot; onpwned=&quot;1">&lt;pwned-text&gt;</p>')).toEqual([]);
        expect(readTags('<a data-x="1 > 0" data-y=2>')).toEqual([
            { name: 'a', attributes: [{ name: 'data-x', value: '1 > 0' }, { name: 'data-y', value: '2' }] },
        ]);
    });
});
