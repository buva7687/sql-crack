import * as vscode from 'vscode';
import { WorkspaceScanner } from '../../../src/workspace/scanner';
import { WorkspaceAnalysisClient } from '../../../src/workspace/analysisClient';

jest.mock('../../../src/workspace/analysisClient', () => ({
    WorkspaceAnalysisClient: jest.fn().mockImplementation(() => ({
        analyze: jest.fn().mockResolvedValue({ definitions: [], references: [], queries: [], warnings: [] }),
        dispose: jest.fn(),
    })),
    WorkspaceAnalysisError: class extends Error {},
}));

describe('workspace scanner read limits', () => {
    const uri = vscode.Uri.file('/workspace/growing.sql');
    beforeEach(() => jest.clearAllMocks());

    it('skips a file that grows beyond the limit between stat and read', async () => {
        (vscode.workspace.fs.stat as jest.Mock).mockResolvedValue({ size: 8, mtime: 123 });
        (vscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(Buffer.from('SELECT ' + 'x'.repeat(64)));
        const scanner = new WorkspaceScanner('MySQL', 32);
        const result = await scanner.analyzeFile(uri);

        expect(result).toMatchObject({ skippedReason: 'tooLarge', fileSize: 71, lastModified: 123 });
        const client = (WorkspaceAnalysisClient as jest.Mock).mock.results[0].value;
        expect(client.analyze).not.toHaveBeenCalled();
        expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
        scanner.dispose();
    });

    it.each([Buffer.alloc(0), Buffer.from([0xff])])('checks decoded document fallback size (%s)', async bytes => {
        (vscode.workspace.fs.stat as jest.Mock).mockResolvedValue({ size: 8, mtime: 123 });
        (vscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(bytes);
        // UTF-8 byte length exceeds the limit even though JS string length does not.
        (vscode.workspace.openTextDocument as jest.Mock).mockResolvedValue({ getText: () => 'é'.repeat(20) });
        const scanner = new WorkspaceScanner('MySQL', 32);
        const result = await scanner.analyzeFile(uri);

        expect(result).toMatchObject({ skippedReason: 'tooLarge', fileSize: 40, lastModified: 123 });
        expect((WorkspaceAnalysisClient as jest.Mock).mock.results[0].value.analyze).not.toHaveBeenCalled();
        scanner.dispose();
    });

    it('accepts content exactly at the byte limit', async () => {
        const sql = 'SELECT 1';
        (vscode.workspace.fs.stat as jest.Mock).mockResolvedValue({ size: sql.length, mtime: 123 });
        (vscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(Buffer.from(sql));
        const scanner = new WorkspaceScanner('MySQL', sql.length);
        const result = await scanner.analyzeFile(uri);

        expect(result.skippedReason).toBeUndefined();
        expect(result.contentHash).toHaveLength(64);
        expect((WorkspaceAnalysisClient as jest.Mock).mock.results[0].value.analyze).toHaveBeenCalledWith(sql, uri.fsPath, 'MySQL', undefined);
        scanner.dispose();
    });
});
