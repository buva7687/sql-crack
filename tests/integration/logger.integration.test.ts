import * as vscodeMock from '../__mocks__/vscode';

const { logger } = require('../../src/logger');

describe('Logger', () => {
    let mockOutputChannel: any;
    let context: any;

    beforeEach(() => {
        jest.clearAllMocks();
        vscodeMock.__resetStorage();
        logger._reset();

        mockOutputChannel = {
            appendLine: jest.fn(),
            show: jest.fn(),
            clear: jest.fn(),
            append: jest.fn(),
            hide: jest.fn(),
            dispose: jest.fn()
        };
        
        (vscodeMock.window.createOutputChannel as jest.Mock).mockReturnValue(mockOutputChannel);
        
        context = vscodeMock.createMockExtensionContext();
        logger.initialize(context);
    });

    describe('singleton pattern', () => {
        it('returns the same instance', () => {
            const { logger: logger2 } = require('../../src/logger');
            expect(logger).toBe(logger2);
        });

        it('ignores duplicate initialize calls after the logger is ready', () => {
            logger.initialize(context);

            expect(vscodeMock.window.createOutputChannel).toHaveBeenCalledTimes(1);
            expect(context.subscriptions).toHaveLength(2);
        });
    });

    describe('info', () => {
        it('appends formatted message to output channel', () => {
            logger.info('test message');
            expect(mockOutputChannel.appendLine).toHaveBeenCalled();
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('[INFO]');
            expect(call).toContain('test message');
        });

        it('includes ISO timestamp', () => {
            logger.info('test');
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toMatch(/\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
        });
    });

    describe('log', () => {
        it('delegates to info', () => {
            logger.log('test log');
            expect(mockOutputChannel.appendLine).toHaveBeenCalled();
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('[INFO]');
            expect(call).toContain('test log');
        });
    });

    describe('warn', () => {
        it('appends formatted warning message', () => {
            logger.warn('warning message');
            expect(mockOutputChannel.appendLine).toHaveBeenCalled();
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('[WARN]');
            expect(call).toContain('warning message');
        });
    });

    describe('error', () => {
        it('appends formatted error message', () => {
            logger.error('error message');
            expect(mockOutputChannel.appendLine).toHaveBeenCalled();
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('[ERROR]');
            expect(call).toContain('error message');
        });

        it('includes Error message and stack', () => {
            const error = new Error('test error');
            error.stack = 'test stack trace';
            logger.error('failed', error);
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('test error');
            expect(call).toContain('test stack trace');
        });

        it('stringifies non-Error error values', () => {
            logger.error('failed', 'string error');
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('string error');
        });

        it('handles undefined error parameter', () => {
            logger.error('failed', undefined);
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('[ERROR]');
            expect(call).toContain('failed');
        });

        it('handles Error without stack', () => {
            const error = new Error('no stack');
            delete error.stack;
            logger.error('failed', error);
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('no stack');
        });

        it('handles number error values', () => {
            logger.error('failed', 42);
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('42');
        });

        it('handles null error values', () => {
            logger.error('failed', null);
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('null');
        });
    });

    describe('debug', () => {
        it('does not log when debug disabled', () => {
            vscodeMock.__setMockConfig('sqlCrack.advanced', { debugLogging: false });
            const context = vscodeMock.createMockExtensionContext();
            logger.initialize(context);
            logger.debug('debug message');
            expect(mockOutputChannel.appendLine).not.toHaveBeenCalled();
        });

        it('logs when debug enabled', () => {
            vscodeMock.__setMockConfig('sqlCrack.advanced', { debugLogging: true });
            logger._reset();
            const context = vscodeMock.createMockExtensionContext();
            logger.initialize(context);
            logger.debug('debug message');
            expect(mockOutputChannel.appendLine).toHaveBeenCalled();
            const call = mockOutputChannel.appendLine.mock.calls[0][0];
            expect(call).toContain('[DEBUG]');
        });

        it('re-reads the debug setting only when sqlCrack.advanced.debugLogging changes', () => {
            vscodeMock.__setMockConfig('sqlCrack.advanced', { debugLogging: false });
            logger._reset();
            (vscodeMock.workspace.onDidChangeConfiguration as jest.Mock).mockClear();
            logger.initialize(vscodeMock.createMockExtensionContext());
            const onChange = (vscodeMock.workspace.onDidChangeConfiguration as jest.Mock).mock.calls[0][0];

            vscodeMock.__setMockConfig('sqlCrack.advanced', { debugLogging: true });
            onChange({ affectsConfiguration: (key: string) => key === 'sqlCrack.defaultDialect' });
            logger.debug('ignored');
            expect(mockOutputChannel.appendLine).not.toHaveBeenCalled();

            onChange({ affectsConfiguration: (key: string) => key === 'sqlCrack.advanced.debugLogging' });
            logger.debug('now visible');
            expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining('[DEBUG] now visible'));
        });
    });

    describe('show', () => {
        it('shows the output channel', () => {
            logger.show();
            expect(mockOutputChannel.show).toHaveBeenCalled();
        });
    });

    describe('null safety', () => {
        it('handles calls before initialization gracefully', () => {
            jest.resetModules();
            const freshLogger = require('../../src/logger').logger;
            freshLogger.info('test');
            freshLogger.warn('test');
            freshLogger.error('test');
            freshLogger.debug('test');
            freshLogger.show();
        });
    });

    describe('pre-init buffering', () => {
        it('buffers messages logged before initialize and flushes them on init', () => {
            logger._reset();
            // Log before initialize — should be buffered, not lost
            logger.info('pre-init message 1');
            logger.warn('pre-init message 2');
            expect(mockOutputChannel.appendLine).not.toHaveBeenCalled();

            // Now initialize — buffered messages should flush
            const freshMock = {
                appendLine: jest.fn(),
                show: jest.fn(),
                clear: jest.fn(),
                append: jest.fn(),
                hide: jest.fn(),
                dispose: jest.fn()
            };
            (vscodeMock.window.createOutputChannel as jest.Mock).mockReturnValue(freshMock);
            const ctx = vscodeMock.createMockExtensionContext();
            logger.initialize(ctx);

            expect(freshMock.appendLine).toHaveBeenCalledTimes(2);
            expect(freshMock.appendLine.mock.calls[0][0]).toContain('pre-init message 1');
            expect(freshMock.appendLine.mock.calls[1][0]).toContain('pre-init message 2');
        });

        it('caps pre-init buffering and keeps the newest messages', () => {
            logger._reset();
            for (let i = 0; i < 505; i++) {
                logger.info(`pre-init capped message ${i}`);
            }

            const freshMock = {
                appendLine: jest.fn(),
                show: jest.fn(),
                clear: jest.fn(),
                append: jest.fn(),
                hide: jest.fn(),
                dispose: jest.fn()
            };
            (vscodeMock.window.createOutputChannel as jest.Mock).mockReturnValue(freshMock);
            const ctx = vscodeMock.createMockExtensionContext();
            logger.initialize(ctx);

            expect(freshMock.appendLine).toHaveBeenCalledTimes(500);
            expect(freshMock.appendLine.mock.calls[0][0]).toContain('pre-init capped message 5');
            expect(freshMock.appendLine.mock.calls[499][0]).toContain('pre-init capped message 504');
        });
    });
});
