import * as vscodeMock from '../__mocks__/vscode';
import { transformSelectionOffsets } from '../../src/visualizationPanel';

describe('visualizationPanel.ts integration', () => {
    let VisualizationPanel: any;

    beforeEach(() => {
        jest.clearAllMocks();
        vscodeMock.__resetStorage();
        
        VisualizationPanel = require('../../src/visualizationPanel').VisualizationPanel;
    });

    describe('static method: setContext', () => {
        it('stores context for later use', () => {
            const context = vscodeMock.createMockExtensionContext();
            VisualizationPanel.setContext(context);
            expect(VisualizationPanel._context).toBe(context);
        });
    });

    describe('static method: getPinnedTabs', () => {
        it('returns empty array when no context set', () => {
            VisualizationPanel._context = undefined;
            expect(VisualizationPanel.getPinnedTabs()).toEqual([]);
        });

        it('returns pinned tabs from workspace state', () => {
            const context = vscodeMock.createMockExtensionContext();
            VisualizationPanel.setContext(context);
            
            const pinnedTabs = [
                { id: 'pin-1', name: 'Query 1', sql: 'SELECT 1', dialect: 'MySQL', timestamp: Date.now() }
            ];
            context.workspaceState.update('pinnedTabs', pinnedTabs);
            
            expect(VisualizationPanel.getPinnedTabs()).toEqual(pinnedTabs);
        });

        it('returns empty array when no pinned tabs stored', () => {
            const context = vscodeMock.createMockExtensionContext();
            VisualizationPanel.setContext(context);
            
            expect(VisualizationPanel.getPinnedTabs()).toEqual([]);
        });
    });

    describe('static method: sourceDocumentUri', () => {
        it('returns undefined when no current panel', () => {
            VisualizationPanel.currentPanel = undefined;
            expect(VisualizationPanel.sourceDocumentUri).toBeUndefined();
        });

        it('returns source document URI when panel exists', () => {
            const mockUri = vscodeMock.Uri.file('/test/query.sql');
            VisualizationPanel.currentPanel = {
                _sourceDocumentUri: mockUri
            };
            
            expect(VisualizationPanel.sourceDocumentUri).toBe(mockUri);
        });
    });

    describe('static method: sourceRange', () => {
        it('returns the selection range retained by the current panel', () => {
            const range = new vscodeMock.Range(
                new vscodeMock.Position(2, 4),
                new vscodeMock.Position(5, 9)
            );
            VisualizationPanel.currentPanel = {
                _currentOptions: { sourceRange: range }
            };

            expect(VisualizationPanel.sourceRange).toBe(range);
        });
    });
});

describe('transformSelectionOffsets', () => {
    it('shifts a saved selection when text is inserted before it', () => {
        expect(transformSelectionOffsets(
            { start: 10, end: 20 },
            [{ rangeOffset: 2, rangeLength: 0, text: 'line\n' }]
        )).toEqual({ start: 15, end: 25 });
    });

    it('expands a saved selection for edits inside or at its boundaries', () => {
        expect(transformSelectionOffsets(
            { start: 10, end: 20 },
            [
                { rangeOffset: 10, rangeLength: 0, text: 'A' },
                { rangeOffset: 15, rangeLength: 0, text: 'BC' },
                { rangeOffset: 20, rangeLength: 0, text: 'D' },
            ]
        )).toEqual({ start: 10, end: 24 });
    });

    it('clamps selection boundaries through overlapping replacements', () => {
        expect(transformSelectionOffsets(
            { start: 10, end: 20 },
            [{ rangeOffset: 8, rangeLength: 6, text: 'x' }]
        )).toEqual({ start: 8, end: 15 });
    });
});
