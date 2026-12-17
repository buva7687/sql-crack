import * as vscode from 'vscode';
import { preparePortableWorkspaceExport } from '../../../src/workspace/exportPrivacy';

describe('portable Workspace exports', () => {
    const originalFolders = vscode.workspace.workspaceFolders;
    afterEach(() => { (vscode.workspace as any).workspaceFolders = originalFolders; });

    it.each(['/Users/private-user/work/project', 'C:\\Users\\private-user\\work\\project'])('removes OS paths while preserving JSON and node identities (%s)', root => {
        (vscode.workspace as any).workspaceFolders = [{ name: 'project', uri: vscode.Uri.file(root) }];
        const slash = root.includes('\\') ? '\\' : '/';
        const source = {
            scopeUri: root,
            nodes: [{ id: `file:${root}${slash}src.sql`, filePath: `${root}${slash}src.sql`, name: 'a "quoted" table' }],
            edges: [{ source: `file:${root}${slash}src.sql`, target: encodeURIComponent(`${root}${slash}out.sql`) }],
            unrelated: root + '-sibling/src.sql',
        };
        const result = JSON.parse(preparePortableWorkspaceExport(JSON.stringify(source), 'json'));
        expect(result.nodes[0].filePath).toBe('project/src.sql');
        expect(result.nodes[0].id).toBe(result.edges[0].source);
        expect(result.edges[0].target).toBe(encodeURIComponent('project/out.sql'));
        expect(result.nodes[0].name).toBe(source.nodes[0].name);
        expect(result.scopeUri).toBe('project');
        expect(result.unrelated).toBe(source.unrelated);
        expect(JSON.stringify({ ...result, unrelated: undefined })).not.toContain('private-user');
    });

    it('redacts escaped Markdown paths and scope lines without introducing formatting', () => {
        const root = '/Users/private-user/work/[project]';
        (vscode.workspace as any).workspaceFolders = [{ name: '[project]', uri: vscode.Uri.file(root) }];
        const exported = preparePortableWorkspaceExport('- Scope: /Users/private-user/work/\\[project\\]\n- Path: /Users/private-user/work/\\[project\\]/src.sql\n', 'markdown');
        expect(exported).toBe('- Scope: \\[project\\]\n- Path: \\[project\\]/src.sql\n');
        expect(exported).not.toContain('private-user');
    });

    it('does not mangle escaped sibling-folder paths in Markdown exports', () => {
        const root = '/w/proj';
        (vscode.workspace as any).workspaceFolders = [{ name: 'proj', uri: vscode.Uri.file(root) }];
        const exported = preparePortableWorkspaceExport('- Sibling: /w/proj\\_\\_old/a.sql\n- Member: /w/proj/a.sql\n', 'markdown');
        expect(exported).toBe('- Sibling: /w/proj\\_\\_old/a.sql\n- Member: proj/a.sql\n');
    });

    it('uses the most specific workspace root for multi-root exports', () => {
        (vscode.workspace as any).workspaceFolders = [
            { name: 'parent', uri: vscode.Uri.file('/Users/private/root') },
            { name: 'nested', uri: vscode.Uri.file('/Users/private/root/nested') },
        ];
        const result = JSON.parse(preparePortableWorkspaceExport(JSON.stringify({
            parent: '/Users/private/root/source.sql', child: '/Users/private/root/nested/source.sql',
        }), 'json'));
        expect(result).toEqual({ parent: 'parent/source.sql', child: 'nested/source.sql' });
    });

    it('redacts Windows UNC paths in native, slash-normalized, URI and encoded forms', () => {
        const root = '\\\\private-server\\users\\private-user\\project';
        const uri = vscode.Uri.file(root);
        (vscode.workspace as any).workspaceFolders = [{ name: 'project', uri }];
        const paths = [root + '\\src.sql', root.replace(/\\/g, '/') + '/src.sql', uri.toString() + '/src.sql', encodeURIComponent(root + '\\src.sql')];
        const result = preparePortableWorkspaceExport(JSON.stringify(paths), 'json');
        expect(result).not.toContain('private-server');
        expect(result).not.toContain('private-user');
        expect(JSON.parse(result)).toEqual(['project/src.sql', 'project/src.sql', 'project/src.sql', encodeURIComponent('project/src.sql')]);
    });
});
