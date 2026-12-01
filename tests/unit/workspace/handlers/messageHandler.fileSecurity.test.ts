import * as vscode from 'vscode';
import { realpath } from 'fs/promises';
import { MessageHandler } from '../../../../src/workspace/handlers/messageHandler';

jest.mock('fs/promises', () => ({
    realpath: jest.fn(async (input: string) => input)
}));

function createContext() {
    const postMessage = jest.fn();
    return {
        context: {
            panel: { webview: { postMessage } },
            getCurrentGraph: jest.fn(() => null),
            setCurrentGraph: jest.fn(),
            getCurrentView: jest.fn(() => 'graph'),
            setCurrentView: jest.fn(),
            getCurrentSearchFilter: jest.fn(() => ({ query: '', useRegex: false, caseSensitive: false })),
            setCurrentSearchFilter: jest.fn(),
            getCurrentGraphMode: jest.fn(() => 'tables'),
            setCurrentGraphMode: jest.fn(),
            getShowHelp: jest.fn(() => false),
            setShowHelp: jest.fn(),
            getLineageGraph: jest.fn(() => null),
            setLineageGraph: jest.fn(),
            getLineageBuilder: jest.fn(() => null),
            setLineageBuilder: jest.fn(),
            getFlowAnalyzer: jest.fn(() => null),
            setFlowAnalyzer: jest.fn(),
            getImpactAnalyzer: jest.fn(() => null),
            setImpactAnalyzer: jest.fn(),
            getColumnLineageTracker: jest.fn(() => null),
            setColumnLineageTracker: jest.fn(),
            getSelectedLineageNode: jest.fn(() => null),
            setSelectedLineageNode: jest.fn(),
            getCurrentImpactReport: jest.fn(() => null),
            setCurrentImpactReport: jest.fn(),
            getCurrentFlowResult: jest.fn(() => null),
            setCurrentFlowResult: jest.fn(),
            getTableExplorer: jest.fn(),
            getLineageView: jest.fn(),
            getImpactView: jest.fn(),
            getDefaultLineageDepth: jest.fn(() => 5),
            getIsDarkTheme: jest.fn(() => true),
            setIsDarkTheme: jest.fn(),
            getIsRebuilding: jest.fn(() => false),
            renderCurrentView: jest.fn(),
            getWebviewHtml: jest.fn(),
            getThemeCss: jest.fn(),
            buildIndexWithProgress: jest.fn(),
            rebuildAndRenderGraph: jest.fn(),
            buildLineageGraph: jest.fn().mockResolvedValue(undefined),
            handleExport: jest.fn().mockResolvedValue(undefined),
        } as any,
        postMessage
    };
}

describe('MessageHandler file path safety', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (realpath as jest.Mock).mockImplementation(async (input: string) => input);
        (vscode.window as any).showTextDocument = jest.fn(async () => ({ selection: undefined, revealRange: jest.fn() }));
        (vscode.workspace as any).workspaceFolders = [
            { uri: vscode.Uri.file('/repo'), name: 'repo', index: 0 }
        ];
    });

    afterEach(() => {
        delete (vscode.window as any).showTextDocument;
        (vscode.workspace as any).workspaceFolders = undefined;
    });

    it('blocks openFile for paths outside workspace', async () => {
        const { context } = createContext();
        const handler = new MessageHandler(context);

        await handler.handleMessage({
            command: 'openFile',
            filePath: '/etc/passwd'
        } as any);

        expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith('Blocked opening file outside workspace.');
    });

    it('allows openFile for paths inside workspace', async () => {
        const { context } = createContext();
        const handler = new MessageHandler(context);

        await handler.handleMessage({
            command: 'openFile',
            filePath: '/repo/queries/orders.sql'
        } as any);

        expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith(vscode.Uri.file('/repo/queries/orders.sql'));
    });

    it('blocks symlink paths that resolve outside workspace', async () => {
        (realpath as jest.Mock).mockImplementation(async (input: string) => {
            if (input === '/repo/symlink/outside.sql') {
                return '/outside/outside.sql';
            }
            return input;
        });

        const { context } = createContext();
        const handler = new MessageHandler(context);

        await handler.handleMessage({
            command: 'openFile',
            filePath: '/repo/symlink/outside.sql'
        } as any);

        expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith('Blocked opening file outside workspace.');
    });

    it('allows files when the workspace is opened at a filesystem root', async () => {
        // A drive or filesystem root (D:\\ or /) already ends with a separator;
        // appending another one used to reject every file under it.
        (vscode.workspace as any).workspaceFolders = [
            { uri: vscode.Uri.file('/'), name: 'root', index: 0 }
        ];
        const { context } = createContext();
        const handler = new MessageHandler(context);

        await handler.handleMessage({
            command: 'openFile',
            filePath: '/models/orders.sql'
        } as any);

        expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith(vscode.Uri.file('/models/orders.sql'));
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });

    it('still blocks a sibling folder that shares the workspace name as a prefix', async () => {
        const { context } = createContext();
        const handler = new MessageHandler(context);

        await handler.handleMessage({
            command: 'openFile',
            filePath: '/repo-other/queries/orders.sql'
        } as any);

        expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith('Blocked opening file outside workspace.');
    });

    describe.each(['openFile', 'openFileAtLine', 'visualizeFile'])('%s', command => {
        const send = async (filePath: unknown, line: unknown = 1) => {
            const { context } = createContext();
            await new MessageHandler(context).handleMessage({ command, filePath, line } as any);
        };

        it.each([
            ['an absolute path elsewhere', '/etc/passwd'],
            ['a traversal out of the workspace', '/repo/../etc/passwd'],
            ['a deep traversal', '/repo/a/b/../../../etc/shadow'],
            ['a sibling with the same prefix', '/repo-private/orders.sql'],
            ['an empty path', ''],
            ['a blank path', '   '],
            ['a missing path', undefined],
        ])('refuses %s', async (_case, filePath) => {
            await send(filePath);
            expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
            expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
            expect(vscode.window.showWarningMessage).toHaveBeenCalledWith('Blocked opening file outside workspace.');
        });

        it('refuses a symlink that resolves outside the workspace', async () => {
            (realpath as jest.Mock).mockImplementation(async (input: string) =>
                input === '/repo/link.sql' ? '/outside/secret.sql' : input);
            await send('/repo/link.sql');
            expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
        });

        it('refuses a path that cannot be resolved', async () => {
            (realpath as jest.Mock).mockImplementation(async (input: string) => {
                if (input === '/repo/gone.sql') { throw new Error('ENOENT'); }
                return input;
            });
            await send('/repo/gone.sql');
            expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
        });

        it('allows a workspace reached through a symlinked root', async () => {
            (realpath as jest.Mock).mockImplementation(async (input: string) => input.replace(/^\/repo/, '/private/repo'));
            await send('/repo/orders.sql');
            expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith(vscode.Uri.file('/repo/orders.sql'));
        });

        it('refuses everything when no workspace folder is open', async () => {
            (vscode.workspace as any).workspaceFolders = undefined;
            await send('/repo/orders.sql');
            expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
        });

        it('reports an open failure without throwing', async () => {
            (vscode.workspace.openTextDocument as jest.Mock).mockRejectedValueOnce(new Error('binary file'));
            await expect(send('/repo/orders.sql')).resolves.toBeUndefined();
            expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
        });
    });

    it.each([
        [12, 11],
        [1, 0],
        [0, 0],
        [-5, 0],
        [7.9, 6],
        [NaN, 0],
        [Infinity, 0],
        ['9', 0],
        [undefined, 0],
    ])('openFileAtLine maps requested line %p to zero-based line %p', async (requested, expected) => {
        // The shared vscode mock has no editor selection types.
        const mock = vscode as any;
        mock.Selection = class { constructor(readonly anchor: vscode.Position, readonly active: vscode.Position) {} };
        mock.TextEditorRevealType = { InCenter: 2 };
        const revealRange = jest.fn();
        const editor = { selection: undefined as any, revealRange };
        (vscode.window.showTextDocument as jest.Mock).mockResolvedValueOnce(editor);
        const { context } = createContext();
        await new MessageHandler(context).handleMessage({ command: 'openFileAtLine', filePath: '/repo/orders.sql', line: requested } as any);
        expect(revealRange).toHaveBeenCalledTimes(1);
        expect(editor.selection.anchor).toMatchObject({ line: expected, character: 0 });
        expect(editor.selection.active).toMatchObject({ line: expected, character: 0 });
        delete mock.Selection;
        delete mock.TextEditorRevealType;
    });

    it('visualizes a workspace file through the SQL Flow command after opening it', async () => {
        const { context } = createContext();
        await new MessageHandler(context).handleMessage({ command: 'visualizeFile', filePath: '/repo/orders.sql' } as any);
        expect(vscode.window.showTextDocument).toHaveBeenCalledTimes(1);
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('sql-crack.visualize');
    });
});
