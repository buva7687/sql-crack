import * as vscode from 'vscode';
import { MessageHandler, MessageHandlerContext } from '../../../../src/workspace/handlers/messageHandler';
import { WorkspaceUxMetrics } from '../../../../src/workspace/panel/uxMetrics';
import { logger } from '../../../../src/logger';

describe('workspace navigation metrics privacy', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (vscode as any).__resetMockConfig();
    });
    afterEach(() => jest.restoreAllMocks());

    it.each([false, true])('keeps search contents and paths out of UX logs (enabled=%s)', async enabled => {
        (vscode as any).__setMockConfig('sqlCrack.advanced', { workspaceUxInstrumentation: enabled });
        const log = jest.spyOn(logger, 'info').mockImplementation(() => {});
        const metrics = new WorkspaceUxMetrics();
        const query = 'private_customer_account_7392';
        const filePath = '/private/client-secrets/customer_7392.sql';
        const context = {
            panel: { webview: { postMessage: jest.fn() } },
            getCurrentView: () => 'graph',
            getCurrentGraph: () => ({}),
            getCurrentGraphMode: () => 'files',
            setCurrentSearchFilter: jest.fn(),
            setCurrentView: jest.fn(),
            setCurrentGraphMode: jest.fn(),
            rebuildAndRenderGraph: jest.fn().mockResolvedValue(undefined),
            trackUxEvent: metrics.record.bind(metrics),
        } as unknown as MessageHandlerContext;
        const handler = new MessageHandler(context);

        await handler.handleMessage({ command: 'showInGraph', query, nodeType: 'table' });
        await handler.handleMessage({ command: 'showFileTables', filePath });

        // Verify the real operations ran, so a silent handler failure cannot pass.
        expect(context.setCurrentSearchFilter).toHaveBeenCalledWith(expect.objectContaining({ query }));
        expect(context.rebuildAndRenderGraph).toHaveBeenCalledTimes(1);
        expect(metrics.getSnapshot().totalEvents).toBe(enabled ? 2 : 0);
        const output = log.mock.calls.map(([message]) => message).join('\n');
        for (const secret of [query, filePath, 'customer_7392.sql', 'client-secrets']) {
            expect(output).not.toContain(secret);
        }
        if (enabled) {
            expect(output).toContain(`"queryLength":${query.length}`);
            expect(output).toContain('"fromMode":"files"');
        } else {
            expect(log).not.toHaveBeenCalled();
        }
    });
});
