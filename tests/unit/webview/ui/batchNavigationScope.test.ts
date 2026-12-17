import { createBatchTabs, disposeBatchTabs, getBatchNavigationScope, getScopedAdjacentQueryIndex, updateBatchTabs } from '../../../../src/webview/ui/batchTabs';
import type { BatchParseResult } from '../../../../src/webview/types';
import { createFakeElement, getElementsOfType, installFakeDocument, uninstallFakeDocument, type FakeElement } from '../../../helpers/fakeDom';

const query = (extra: Record<string, unknown> = {}) => ({ sql: 'SELECT 1', nodes: [], edges: [], hints: [], stats: {}, ...extra });

// Indices: 0 ok, 1 failed, 2 partial, 3 ok, 4 failed (an error wins over partial).
const batch = {
    queries: [query(), query({ error: 'bad' }), query({ partial: true }), query(), query({ error: 'bad', partial: true })],
    errorCount: 2,
    totalStats: {},
} as unknown as BatchParseResult;

describe('batch navigation scope', () => {
    let onQuerySelect: jest.Mock;
    let callbacks: any;
    let rendered: number;

    beforeEach(() => {
        installFakeDocument();
        Object.assign(global.document, { addEventListener: jest.fn(), removeEventListener: jest.fn() });
        onQuerySelect = jest.fn();
        callbacks = { onQuerySelect, isDarkTheme: () => true };
        createBatchTabs(createFakeElement('div') as unknown as HTMLElement, callbacks);
    });
    afterEach(() => {
        disposeBatchTabs();
        uninstallFakeDocument();
    });

    function show(index: number): void {
        rendered = getElementsOfType('button').length;
        updateBatchTabs(batch, index, callbacks);
    }

    /** A button from the latest render, found by its text. */
    function chip(text: string): FakeElement & { disabled?: boolean } {
        const match = getElementsOfType('button').slice(rendered).find(button => button.textContent === text);
        if (!match) { throw new Error(`no chip "${text}"`); }
        return match;
    }

    function click(element: FakeElement): void {
        const handlers = element.addEventListener.mock.calls.filter(([type]) => type === 'click');
        expect(handlers).toHaveLength(1);
        handlers[0][1]();
    }

    it('counts each query once and treats a failed partial query as failed', () => {
        show(0);
        expect(chip('2 ok').disabled).toBe(false);
        expect(chip('2 failed').disabled).toBe(false);
        expect(chip('1 partial').disabled).toBe(false);
    });

    it('steps through every query without a scope and stops at both ends', () => {
        expect(getBatchNavigationScope()).toBe('all');
        expect(getScopedAdjacentQueryIndex(batch, 0, 'next')).toBe(1);
        expect(getScopedAdjacentQueryIndex(batch, 4, 'next')).toBeNull();
        expect(getScopedAdjacentQueryIndex(batch, 4, 'prev')).toBe(3);
        expect(getScopedAdjacentQueryIndex(batch, 0, 'prev')).toBeNull();
    });

    it('has nothing to step to without a batch or with a single query', () => {
        expect(getScopedAdjacentQueryIndex(null, 0, 'next')).toBeNull();
        expect(getScopedAdjacentQueryIndex({ queries: [query()] } as any, 0, 'next')).toBeNull();
    });

    it('jumps to the first match when the current query is outside the chosen scope', () => {
        show(0);
        click(chip('2 failed'));
        expect(getBatchNavigationScope()).toBe('failed');
        expect(onQuerySelect).toHaveBeenCalledTimes(1);
        expect(onQuerySelect).toHaveBeenCalledWith(1);
    });

    it('skips other queries while a scope is active, from inside or outside it', () => {
        show(1);
        click(chip('2 failed'));
        expect(onQuerySelect).not.toHaveBeenCalled();
        expect(getScopedAdjacentQueryIndex(batch, 1, 'next')).toBe(4);
        expect(getScopedAdjacentQueryIndex(batch, 4, 'prev')).toBe(1);
        expect(getScopedAdjacentQueryIndex(batch, 4, 'next')).toBeNull();
        expect(getScopedAdjacentQueryIndex(batch, 2, 'prev')).toBe(1);
        expect(getScopedAdjacentQueryIndex(batch, 2, 'next')).toBe(4);
    });

    it('returns to all queries when the active chip is clicked again', () => {
        show(1);
        click(chip('2 failed'));
        rendered = 0;
        const active = getElementsOfType('button').filter(button => button.textContent === '2 failed').pop()!;
        click(active);
        expect(getBatchNavigationScope()).toBe('all');
    });

    it('ignores a chip with no matching queries', () => {
        const clean = { queries: [query(), query()], errorCount: 0, totalStats: {} } as unknown as BatchParseResult;
        rendered = getElementsOfType('button').length;
        updateBatchTabs(clean, 0, callbacks);
        expect(chip('0 failed').disabled).toBe(true);
        click(chip('0 failed'));
        expect(getBatchNavigationScope()).toBe('all');
        expect(onQuerySelect).not.toHaveBeenCalled();
    });

    it('clears the scope on dispose, so another file does not inherit it', () => {
        show(1);
        click(chip('2 failed'));
        disposeBatchTabs();
        expect(getBatchNavigationScope()).toBe('all');
    });
});
