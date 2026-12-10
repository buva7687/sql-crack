/**
 * Tests for cloudRenderer using shared fake DOM helper.
 * Covers renderCloudSubflow.
 */

import {
    installFakeDocument,
    uninstallFakeDocument,
    createFakeElement,
    FakeElement,
} from '../../../helpers/fakeDom';
import type { FlowEdge, FlowNode } from '../../../../src/webview/types';
import {
    renderCloudSubflow,
    type RenderCloudSubflowOptions,
} from '../../../../src/webview/rendering/cloudRenderer';

// ============================================================
// Helpers
// ============================================================

function makeNode(overrides: Partial<FlowNode> = {}): FlowNode {
    return {
        id: 'n1',
        type: 'table',
        label: 'users',
        x: 10,
        y: 20,
        width: 120,
        height: 36,
        ...overrides,
    };
}

function fakeGroup(): SVGGElement {
    return createFakeElement('g', 'http://www.w3.org/2000/svg') as unknown as SVGGElement;
}

function makeCloudOptions(overrides: Partial<RenderCloudSubflowOptions> = {}): RenderCloudSubflowOptions {
    return {
        childEdges: [],
        children: [],
        group: fakeGroup(),
        isDarkTheme: true,
        offsetX: 0,
        offsetY: 0,
        getNodeIcon: () => 'T',
        hideTooltip: jest.fn(),
        selectNode: jest.fn(),
        showTooltip: jest.fn(),
        truncate: (v: string, max: number) => (v.length > max ? v.slice(0, max) + '...' : v),
        updateTooltipPosition: jest.fn(),
        ...overrides,
    };
}

// ============================================================
// renderCloudSubflow (DOM rendering)
// ============================================================

describe('renderCloudSubflow', () => {
    beforeEach(() => installFakeDocument());
    afterEach(() => uninstallFakeDocument());

    it('renders nothing into group when children and edges are empty', () => {
        const group = fakeGroup();
        renderCloudSubflow(makeCloudOptions({ group }));

        const fg = group as unknown as FakeElement;
        expect(fg.children.length).toBe(0);
    });

    it('renders edge paths between connected child nodes', () => {
        const children = [
            makeNode({ id: 'a', label: 'A', x: 0, y: 0, width: 100, height: 36 }),
            makeNode({ id: 'b', label: 'B', x: 200, y: 0, width: 100, height: 36 }),
        ];
        const childEdges: FlowEdge[] = [{ id: 'e1', source: 'a', target: 'b' }];
        const group = fakeGroup();

        renderCloudSubflow(makeCloudOptions({ group, children, childEdges }));

        const fg = group as unknown as FakeElement;
        // First child should be the edge path
        const pathEl = fg.children[0];
        expect(pathEl.tagName).toBe('path');
        expect(pathEl.attrs.get('fill')).toBe('none');
        expect(pathEl.attrs.get('stroke-width')).toBe('2');
        expect(pathEl.attrs.get('d')).toContain('M');
        expect(pathEl.attrs.get('d')).toContain('C');
    });

    it('skips edges with missing source or target nodes', () => {
        const children = [makeNode({ id: 'a', label: 'A' })];
        const childEdges: FlowEdge[] = [{ id: 'e1', source: 'a', target: 'missing' }];
        const group = fakeGroup();

        renderCloudSubflow(makeCloudOptions({ group, children, childEdges }));

        const fg = group as unknown as FakeElement;
        // No edge path, just the child node group
        const paths = fg.children.filter(c => c.tagName === 'path');
        expect(paths.length).toBe(0);
    });

    it('renders a group per child node with rect, accent strip, icon, and label', () => {
        const children = [makeNode({ id: 'n1', label: 'orders', type: 'table' })];
        const group = fakeGroup();

        renderCloudSubflow(makeCloudOptions({ group, children }));

        const fg = group as unknown as FakeElement;
        expect(fg.children.length).toBe(1); // one child group
        const childGroup = fg.children[0];
        expect(childGroup.tagName).toBe('g');
        expect(childGroup.attrs.get('class')).toBe('cloud-subflow-node');
        expect(childGroup.attrs.get('data-node-id')).toBe('n1');

        // rect, accent strip, icon text, label text
        expect(childGroup.children.length).toBeGreaterThanOrEqual(4);
        expect(childGroup.children[0].tagName).toBe('rect'); // main rect
        expect(childGroup.children[1].tagName).toBe('rect'); // accent strip
        expect(childGroup.children[1].attrs.get('width')).toBe('3');
        expect(childGroup.children[2].tagName).toBe('text'); // icon
        expect(childGroup.children[3].tagName).toBe('text'); // label
        expect(childGroup.children[3].textContent).toBe('orders');
    });

    it('renders description text when child.description is set', () => {
        const children = [makeNode({ id: 'n1', label: 'orders', description: 'Order table' })];
        const group = fakeGroup();

        renderCloudSubflow(makeCloudOptions({ group, children }));

        const childGroup = (group as unknown as FakeElement).children[0];
        // 5 children: rect, accent, icon, label, description
        expect(childGroup.children.length).toBe(5);
        const descText = childGroup.children[4];
        expect(descText.tagName).toBe('text');
        expect(descText.textContent).toBe('Order table');
    });

    it('truncates label and description via truncate callback', () => {
        const children = [makeNode({
            id: 'n1',
            label: 'very_long_table_name_here',
            description: 'This is a very long description text',
        })];
        const group = fakeGroup();
        const truncate = jest.fn((v: string, max: number) => v.length > max ? v.slice(0, max) + '...' : v);

        renderCloudSubflow(makeCloudOptions({ group, children, truncate }));

        expect(truncate).toHaveBeenCalledWith('very_long_table_name_here', 18);
        expect(truncate).toHaveBeenCalledWith('This is a very long description text', 22);
    });

    it('uses dark theme colors when isDarkTheme is true', () => {
        const children = [makeNode({ id: 'n1', label: 'A' })];
        const group = fakeGroup();

        renderCloudSubflow(makeCloudOptions({ group, children, isDarkTheme: true }));

        const fg = group as unknown as FakeElement;
        // Edge stroke is dark-specific
        // Child rect fill is dark surface
        const childRect = fg.children[0].children[0];
        expect(childRect.attrs.get('fill')).toBe('#1A1A1A');
    });

    it('uses light theme colors when isDarkTheme is false', () => {
        const children = [makeNode({ id: 'n1', label: 'A' })];
        const group = fakeGroup();

        renderCloudSubflow(makeCloudOptions({ group, children, isDarkTheme: false }));

        const fg = group as unknown as FakeElement;
        const childRect = fg.children[0].children[0];
        expect(childRect.attrs.get('fill')).toBe('#FFFFFF');
    });

    it('uses dark edge stroke for dark theme and light edge stroke for light theme', () => {
        const children = [
            makeNode({ id: 'a', label: 'A', x: 0, y: 0, width: 100, height: 36 }),
            makeNode({ id: 'b', label: 'B', x: 200, y: 100, width: 100, height: 36 }),
        ];
        const childEdges: FlowEdge[] = [{ id: 'e1', source: 'a', target: 'b' }];

        const groupDark = fakeGroup();
        renderCloudSubflow(makeCloudOptions({ group: groupDark, children: [...children.map(c => ({ ...c }))], childEdges, isDarkTheme: true }));

        const groupLight = fakeGroup();
        renderCloudSubflow(makeCloudOptions({ group: groupLight, children: [...children.map(c => ({ ...c }))], childEdges, isDarkTheme: false }));

        const darkPath = (groupDark as unknown as FakeElement).children[0];
        const lightPath = (groupLight as unknown as FakeElement).children[0];
        expect(darkPath.attrs.get('stroke')).toBe('rgba(255, 255, 255, 0.15)');
        expect(lightPath.attrs.get('stroke')).toBe('rgba(0, 0, 0, 0.1)');
    });

    it('registers mouseenter, mousemove, mouseleave, and click event listeners', () => {
        const children = [makeNode({ id: 'n1', label: 'A' })];
        const group = fakeGroup();
        const hideTooltip = jest.fn();
        const showTooltip = jest.fn();
        const selectNode = jest.fn();
        const updateTooltipPosition = jest.fn();

        renderCloudSubflow(makeCloudOptions({
            group,
            children,
            hideTooltip,
            showTooltip,
            selectNode,
            updateTooltipPosition,
        }));

        const childGroup = (group as unknown as FakeElement).children[0];
        expect(childGroup.addEventListener).toHaveBeenCalledWith('mouseenter', expect.any(Function));
        expect(childGroup.addEventListener).toHaveBeenCalledWith('mousemove', expect.any(Function));
        expect(childGroup.addEventListener).toHaveBeenCalledWith('mouseleave', expect.any(Function));
        expect(childGroup.addEventListener).toHaveBeenCalledWith('click', expect.any(Function));
    });

    it('click handler calls selectNode and hideTooltip', () => {
        const children = [makeNode({ id: 'n1', label: 'A' })];
        const group = fakeGroup();
        const hideTooltip = jest.fn();
        const selectNode = jest.fn();

        renderCloudSubflow(makeCloudOptions({ group, children, hideTooltip, selectNode }));

        const childGroup = (group as unknown as FakeElement).children[0];
        // Fire click event
        const clickEvent = { type: 'click', stopPropagation: jest.fn(), ctrlKey: false, metaKey: false };
        childGroup.dispatchEvent(clickEvent);

        expect(clickEvent.stopPropagation).toHaveBeenCalled();
        expect(selectNode).toHaveBeenCalledWith('n1', { skipNavigation: true });
        expect(hideTooltip).toHaveBeenCalled();
    });

    it('click with ctrl/meta key sets skipNavigation to false', () => {
        const children = [makeNode({ id: 'n1', label: 'A' })];
        const group = fakeGroup();
        const selectNode = jest.fn();

        renderCloudSubflow(makeCloudOptions({ group, children, selectNode }));

        const childGroup = (group as unknown as FakeElement).children[0];
        const clickEvent = { type: 'click', stopPropagation: jest.fn(), ctrlKey: true, metaKey: false };
        childGroup.dispatchEvent(clickEvent);

        expect(selectNode).toHaveBeenCalledWith('n1', { skipNavigation: false });
    });

    it('mouseenter shows tooltip and changes fill to hover color', () => {
        const children = [makeNode({ id: 'n1', label: 'A' })];
        const group = fakeGroup();
        const showTooltip = jest.fn();

        renderCloudSubflow(makeCloudOptions({ group, children, showTooltip, isDarkTheme: true }));

        const childGroup = (group as unknown as FakeElement).children[0];
        const rect = childGroup.children[0];
        const mouseEvent = { type: 'mouseenter' };
        childGroup.dispatchEvent(mouseEvent);

        expect(showTooltip).toHaveBeenCalled();
        // Rect fill changes to dark hover color
        expect(rect.attrs.get('fill')).toBe('#222222');
    });

    it('mouseleave hides tooltip and restores original fill', () => {
        const children = [makeNode({ id: 'n1', label: 'A' })];
        const group = fakeGroup();
        const hideTooltip = jest.fn();

        renderCloudSubflow(makeCloudOptions({ group, children, hideTooltip, isDarkTheme: true }));

        const childGroup = (group as unknown as FakeElement).children[0];
        const rect = childGroup.children[0];

        // Hover then leave
        childGroup.dispatchEvent({ type: 'mouseenter' });
        expect(rect.attrs.get('fill')).toBe('#222222');

        childGroup.dispatchEvent({ type: 'mouseleave' });
        expect(hideTooltip).toHaveBeenCalled();
        expect(rect.attrs.get('fill')).toBe('#1A1A1A'); // restored to dark surface
    });

    it('renders multiple children and edges correctly', () => {
        const children = [
            makeNode({ id: 'a', label: 'A', x: 0, y: 0, width: 100, height: 36 }),
            makeNode({ id: 'b', label: 'B', x: 200, y: 0, width: 100, height: 36 }),
            makeNode({ id: 'c', label: 'C', x: 400, y: 0, width: 100, height: 36 }),
        ];
        const childEdges: FlowEdge[] = [
            { id: 'e1', source: 'a', target: 'b' },
            { id: 'e2', source: 'b', target: 'c' },
        ];
        const group = fakeGroup();

        renderCloudSubflow(makeCloudOptions({ group, children, childEdges }));

        const fg = group as unknown as FakeElement;
        // 2 edge paths + 3 child groups = 5
        expect(fg.children.length).toBe(5);
        expect(fg.children[0].tagName).toBe('path');
        expect(fg.children[1].tagName).toBe('path');
        expect(fg.children[2].tagName).toBe('g');
        expect(fg.children[3].tagName).toBe('g');
        expect(fg.children[4].tagName).toBe('g');
    });

    it('applies offset to child positions', () => {
        const children = [makeNode({ id: 'n1', label: 'A', x: 10, y: 20, width: 100, height: 36 })];
        const group = fakeGroup();

        renderCloudSubflow(makeCloudOptions({ group, children, offsetX: 50, offsetY: 30 }));

        const childGroup = (group as unknown as FakeElement).children[0];
        const rect = childGroup.children[0];
        expect(rect.attrs.get('x')).toBe('60');  // 50 + 10
        expect(rect.attrs.get('y')).toBe('50');  // 30 + 20
    });
});
