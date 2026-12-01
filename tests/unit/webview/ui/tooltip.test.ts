import { showTooltip, updateTooltipPosition, type ShowTooltipOptions } from '../../../../src/webview/ui/tooltip';
import { escapeHtml } from '../../../../src/shared/stringUtils';
import type { FlowNode } from '../../../../src/webview/types';
import { HOSTILE_NAMES, findInjectedMarkup } from '../../../helpers/htmlInjection';

function createElement(): HTMLDivElement {
    return { innerHTML: '', style: {} } as unknown as HTMLDivElement;
}

function createNode(overrides: Partial<FlowNode> = {}): FlowNode {
    return { id: 'n1', type: 'table', label: 'orders', x: 0, y: 0, width: 100, height: 40, ...overrides } as FlowNode;
}

function render(node: FlowNode, overrides: Partial<ShowTooltipOptions> = {}): { html: string; element: HTMLDivElement; position: jest.Mock } {
    const element = createElement();
    const position = jest.fn();
    showTooltip({
        badgeFunctionNameColor: '#fff', currentSql: '', escapeHtml, extractSqlSnippet: () => null,
        getNodeColor: () => '#123456', getNodeVisualIcon: () => 'ICON', getWarningColor: severity => `color-${severity}`,
        getWarningIcon: type => `icon-${type}`, isDarkTheme: true, monoFontStack: 'monospace', node, pinIcon: 'PIN',
        tooltipElement: element, updateTooltipPosition: position, ...overrides,
    }, {} as MouseEvent);
    return { html: element.innerHTML, element, position };
}

describe('SQL Flow node tooltip', () => {
    it('does nothing without a tooltip element', () => {
        const { position } = render(createNode(), { tooltipElement: null });
        expect(position).not.toHaveBeenCalled();
    });

    it('shows the type and label, becomes visible and is positioned', () => {
        const { html, element, position } = render(createNode({ description: 'Source table' }));
        expect(html).toContain('ICON TABLE');
        expect(html).toContain('>orders</div>');
        expect(html).toContain('>Source table</div>');
        expect(element.style.opacity).toBe('1');
        expect(position).toHaveBeenCalledTimes(1);
    });

    it('shows the SQL snippet for the lines of this node only when there is SQL', () => {
        const extractSqlSnippet = jest.fn(() => ({ snippet: 'SELECT a < b', lineLabel: 'Lines 2-3', truncated: true }));
        const { html } = render(createNode({ startLine: 2, endLine: 3 }), { currentSql: 'SQL', extractSqlSnippet });
        expect(extractSqlSnippet).toHaveBeenCalledWith('SQL', 2, 3);
        expect(html).toContain('SELECT a &lt; b');
        expect(html).toContain('Lines 2-3');
        expect(html).toContain('Press S for full SQL');

        const complete = render(createNode(), { currentSql: 'SQL', extractSqlSnippet: () => ({ snippet: 'x', lineLabel: 'Line 1', truncated: false }) });
        expect(complete.html).not.toContain('Press S for full SQL');

        const none = jest.fn(() => null);
        render(createNode(), { currentSql: '', extractSqlSnippet: none });
        expect(none).not.toHaveBeenCalled();
    });

    it.each(['join', 'filter'] as const)('shows the first detail of a %s as its condition', type => {
        const { html } = render(createNode({ type, details: ['a.id = b.id', 'second'] }));
        expect(html).toContain('a.id = b.id');
        expect(html).not.toContain('second');
    });

    it('does not show details of other node types as a condition', () => {
        expect(render(createNode({ type: 'sort', details: ['a DESC'] })).html).not.toContain('Condition:');
    });

    it('counts aggregate functions and lists GROUP BY columns', () => {
        const aggregateDetails = { functions: [{ name: 'SUM' }, { name: 'COUNT' }], groupBy: ['region', 'day'] };
        const { html } = render(createNode({ type: 'aggregate', aggregateDetails } as any));
        expect(html).toContain('2 aggregate function(s)');
        expect(html).toContain('Group by: region, day');
        const ungrouped = render(createNode({ type: 'aggregate', aggregateDetails: { functions: [{ name: 'SUM' }] } } as any));
        expect(ungrouped.html).not.toContain('Group by:');
    });

    it('lists at most three window functions with their partitions', () => {
        const functions = ['ROW_NUMBER', 'RANK', 'LAG', 'LEAD'].map(name => ({ name, partitionBy: name === 'RANK' ? ['dept', 'team'] : undefined }));
        const { html } = render(createNode({ type: 'window', windowDetails: { functions } } as any));
        expect(html).toContain('4 window function(s)');
        expect(html).toContain('RANK (PARTITION BY dept, team)');
        expect(html).toContain('LAG');
        expect(html).not.toContain('LEAD');
    });

    it('counts select columns and nested operations', () => {
        const { html } = render(createNode({ type: 'select', columns: [{ name: 'a' }, { name: 'b' }], children: [createNode()] } as any));
        expect(html).toMatch(/Columns:<\/strong> 2/);
        expect(html).toContain('Contains 1 operation(s)');
    });

    it('lists at most three warnings and counts the rest', () => {
        const warnings = [1, 2, 3, 4, 5].map(n => ({ type: 'unused', severity: 'high', message: `warning ${n}` }));
        const { html } = render(createNode({ warnings } as any));
        expect(html).toContain('warning 3');
        expect(html).not.toContain('warning 4');
        expect(html).toContain('+2 more warning(s)');
        expect(html).toContain('icon-unused <strong>HIGH:</strong>');
        expect(html).toContain('color-high');
    });

    it.each(HOSTILE_NAMES)('renders %s as text in every field taken from SQL', payload => {
        const details = [payload];
        const nodes = [
            createNode({ label: payload, description: payload, warnings: [{ type: 'unused', severity: 'high', message: payload }] } as any),
            createNode({ type: 'join', details }),
            createNode({ type: 'filter', details }),
            createNode({ type: 'aggregate', aggregateDetails: { functions: [], groupBy: [payload] } } as any),
            createNode({ type: 'window', windowDetails: { functions: [{ name: payload, partitionBy: [payload] }] } } as any),
        ];
        for (const node of nodes) {
            const { html } = render(node, { currentSql: payload, extractSqlSnippet: () => ({ snippet: payload, lineLabel: 'Line 1', truncated: false }) });
            expect(findInjectedMarkup(html)).toEqual([]);
            expect(html).toContain(escapeHtml(payload));
        }
    });
});

describe('SQL Flow tooltip position', () => {
    const originalWindow = (global as any).window;
    beforeEach(() => { (global as any).window = { innerWidth: 800, innerHeight: 600 }; });
    afterEach(() => { (global as any).window = originalWindow; });

    function place(clientX: number, clientY: number): { left: string; top: string } {
        const element = { style: {}, getBoundingClientRect: () => ({ width: 200, height: 100 }) } as unknown as HTMLDivElement;
        updateTooltipPosition(element, { clientX, clientY } as MouseEvent);
        return { left: element.style.left, top: element.style.top };
    }

    it('sits below and right of the pointer when it fits', () => {
        expect(place(100, 50)).toEqual({ left: '112px', top: '62px' });
    });

    it('flips to the other side at the right and bottom edges', () => {
        expect(place(700, 50)).toEqual({ left: '488px', top: '62px' });
        expect(place(100, 550)).toEqual({ left: '112px', top: '438px' });
        expect(place(790, 590)).toEqual({ left: '578px', top: '478px' });
    });

    it('ignores a missing element', () => {
        expect(() => updateTooltipPosition(null, {} as MouseEvent)).not.toThrow();
    });
});
