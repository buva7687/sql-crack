import * as vscode from 'vscode';
import { createWorkspaceExportContext } from '../../../../src/workspace/exportMetadata';
import { makePortable } from '../../../../src/workspace/exportPrivacy';
import {
    copyWorkspaceMermaid, exportWorkspaceDotFile, exportWorkspaceJsonFile, exportWorkspaceMermaidFile, exportWorkspaceSvgFile,
} from '../../../../src/workspace/panel/graphExportActions';
import { escapeHtml } from '../../../../src/shared/stringUtils';
import type { WorkspaceDependencyGraph } from '../../../../src/workspace/types';

const SECRETS = ['private-user', 'secret-client'];

function createGraph(root: string, separator: string): WorkspaceDependencyGraph {
    const file = (name: string) => [root, 'models', name].join(separator);
    const id = (name: string) => `file:${encodeURIComponent(file(name))}`;
    const fileNode = (name: string, y: number) => ({
        id: id(name), label: name, type: 'file', filePath: file(name), x: 0, y, width: 100, height: 40,
        definitions: [{ name: 'orders', type: 'table', columns: [], filePath: file(name), lineNumber: 1, sql: `-- ${file(name)}` }],
        references: [{ tableName: 'orders', filePath: file(name), lineNumber: 1, context: 'FROM' }],
    });
    return {
        nodes: [fileNode('a.sql', 0), fileNode('b.sql', 100)],
        edges: [{ id: 'edge_0', source: id('a.sql'), target: id('b.sql'), referenceType: 'select', count: 1, tables: ['orders'],
            references: [{ filePath: file('a.sql'), lineNumber: 1, tableName: 'orders' }] }],
        stats: {},
    } as unknown as WorkspaceDependencyGraph;
}

describe.each([
    ['POSIX', '/Users/private-user/secret-client/project', '/'],
    ['Windows', 'C:\\Users\\private-user\\secret-client\\project', '\\'],
])('Workspace graph exports from a scoped %s folder', (_name, root, separator) => {
    const originalFolders = vscode.workspace.workspaceFolders;
    const original = {
        showSaveDialog: (vscode.window as any).showSaveDialog,
        writeFile: (vscode.workspace.fs as any).writeFile,
        env: (vscode as any).env,
    };
    let written: string;
    const scope = [root, 'models'].join(separator);
    const context = createWorkspaceExportContext({ view: 'graph', nodeCount: 2, edgeCount: 1, graphMode: 'files', scopeUri: scope });

    beforeEach(() => {
        written = '';
        (vscode.workspace as any).workspaceFolders = [{ name: 'project', uri: vscode.Uri.file(root) }];
        // The shared vscode mock has no save dialog, file write or clipboard.
        (vscode.window as any).showSaveDialog = jest.fn(async () => vscode.Uri.file('/tmp/out'));
        (vscode.workspace.fs as any).writeFile = jest.fn(async (_uri: unknown, data: Buffer) => { written = data.toString(); });
        (vscode as any).env = { ...original.env, clipboard: { writeText: jest.fn(async (text: string) => { written = text; }) } };
    });
    afterEach(() => {
        (vscode.workspace as any).workspaceFolders = originalFolders;
        (vscode.window as any).showSaveDialog = original.showSaveDialog;
        (vscode.workspace.fs as any).writeFile = original.writeFile;
        (vscode as any).env = original.env;
    });

    it.each<[string, (graph: WorkspaceDependencyGraph) => Promise<void>]>([
        ['Mermaid file', graph => exportWorkspaceMermaidFile(graph, context)],
        ['Mermaid clipboard', graph => copyWorkspaceMermaid(graph, context)],
        ['DOT', graph => exportWorkspaceDotFile(graph, true, context)],
        ['SVG', graph => exportWorkspaceSvgFile(graph, true, escapeHtml, context)],
        ['JSON', graph => exportWorkspaceJsonFile(graph, '1.0.0', context)],
    ])('%s names the project but not where it is', async (_format, run) => {
        const graph = createGraph(root, separator);
        const before = JSON.stringify(graph);
        await run(graph);
        expect(written).toContain('project/models');
        expect(written).toContain('a.sql');
        for (const secret of SECRETS) { expect(decodeURIComponent(written.replace(/%(?![0-9a-f]{2})/gi, ''))).not.toContain(secret); }
        // The live graph keeps its real paths: the panel opens files from them.
        expect(JSON.stringify(graph)).toBe(before);
    });

    it('keeps Mermaid, DOT and JSON edges attached to their nodes', async () => {
        const source = encodeURIComponent('project/models' + separator + 'a.sql');
        await exportWorkspaceMermaidFile(createGraph(root, separator), context);
        expect(written.split(source)).toHaveLength(3);
        await exportWorkspaceDotFile(createGraph(root, separator), true, context);
        expect(written.split(source)).toHaveLength(3);
        await exportWorkspaceJsonFile(createGraph(root, separator), '1.0.0', context);
        const { nodes, edges } = JSON.parse(written).graph;
        expect(nodes.map((node: { id: string }) => node.id)).toEqual(expect.arrayContaining([edges[0].source, edges[0].target]));
    });
});

describe('portable labels', () => {
    const originalFolders = vscode.workspace.workspaceFolders;
    afterEach(() => { (vscode.workspace as any).workspaceFolders = originalFolders; });

    it('keeps files of same-named workspace folders distinct', () => {
        (vscode.workspace as any).workspaceFolders = [
            { name: 'app', uri: vscode.Uri.file('/one/app') }, { name: 'app', uri: vscode.Uri.file('/two/app') },
        ];
        expect(makePortable(['/one/app/a.sql', '/two/app/a.sql'])).toEqual(['app/a.sql', 'app-2/a.sql']);
    });

    it('leaves values without workspace paths unchanged, including undefined context', () => {
        (vscode.workspace as any).workspaceFolders = [{ name: 'app', uri: vscode.Uri.file('/one/app') }];
        expect(makePortable(undefined)).toBeUndefined();
        expect(makePortable({ n: 1, b: true, z: null, s: '/one/application/a.sql' })).toEqual({ n: 1, b: true, z: null, s: '/one/application/a.sql' });
    });
});
