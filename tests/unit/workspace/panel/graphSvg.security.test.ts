import { renderWorkspaceGraphSvg } from '../../../../src/workspace/panel/graphSvg';
import { escapeHtml } from '../../../../src/shared/stringUtils';
import type { WorkspaceDependencyGraph } from '../../../../src/workspace/types';

describe('workspace SVG hostile SQL and path handling', () => {
    it.each([false, true])('escapes labels, identifiers, paths, and decoded tooltips (dark=%s)', isDarkTheme => {
        const payload = '\"><script>alert(1)</script><img src=x onerror="alert(2)">&\'';
        const filePath = `/repo/${payload}.sql`;
        const reference = { tableName: payload, filePath, lineNumber: 2, context: 'FROM' };
        const graph = {
            nodes: [
                { id: payload, label: payload, filePath, type: 'file', x: 0, y: 0, width: 120, height: 60,
                    definitions: [{ name: payload, type: 'table', columns: [{ name: payload, dataType: payload }] }],
                    references: [reference] },
                { id: 'target', label: 'target', type: 'table', x: 0, y: 100, width: 120, height: 60 },
            ],
            edges: [{ id: payload, source: payload, target: 'target', referenceType: 'select', count: 1,
                tables: [payload], references: [reference] }],
        } as unknown as WorkspaceDependencyGraph;

        const svg = renderWorkspaceGraphSvg({ graph, isDarkTheme, escapeHtml });
        expect(svg).toContain(`data-id="${escapeHtml(payload)}"`);
        expect(svg).toContain(`data-filepath="${escapeHtml(filePath)}"`);
        expect(svg).toContain(`data-source-label="${escapeHtml(payload)}"`);
        const tooltipMatches = [...svg.matchAll(/data-tooltip="([^"]+)"/g)];
        expect(tooltipMatches).toHaveLength(3);
        const tooltips = tooltipMatches.map(match => Buffer.from(match[1], 'base64').toString('utf8'));
        expect(tooltips.join('\n')).toContain(escapeHtml(payload));
        for (const markup of [svg, ...tooltips]) {
            expect(markup).not.toContain('<script>');
            expect(markup).not.toContain('<img');
            expect(markup).not.toContain('onerror="');
        }
    });
});
