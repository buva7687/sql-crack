import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const driveVscode = require('../../scripts/drive-vscode.js') as {
    PNG_SIGNATURE: Buffer;
    parseArgs: (argv: string[], cwd?: string) => any;
    resolveThemeName: (raw: string) => string;
    buildPlan: (options: any) => any;
    validatePngBuffer: (content: Buffer, label?: string) => { bytes: number; width: number; height: number };
    validatePngFile: (filePath: string) => { bytes: number; width: number; height: number };
    pickWorkbenchTarget: (targets: any[]) => any;
    buildDriverSource: () => string;
};

// Minimal valid 1x1 PNG (67 bytes, valid PNG signature + IHDR/IDAT/IEND + valid CRCs).
const SAMPLE_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
);

class FakeTabInputWebview {}

function encodeWsTextFrame(text: string): Buffer {
    const payload = Buffer.from(text, 'utf8');
    if (payload.length < 126) {
        return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    }
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
}

function decodeWsClientFrame(buffer: Buffer): string | null {
    if (buffer.length < 6) { return null; }
    const masked = (buffer[1] & 0x80) !== 0;
    let length = buffer[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
        if (buffer.length < 8) { return null; }
        length = buffer.readUInt16BE(2);
        offset = 4;
    }
    const maskOffset = offset;
    const payloadStart = offset + (masked ? 4 : 0);
    if (buffer.length < payloadStart + length) { return null; }
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + length));
    if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        for (let i = 0; i < payload.length; i++) {
            payload[i] ^= mask[i & 3];
        }
    }
    return payload.toString('utf8');
}

function createMockCdpHttp(handlers: {
    targets: Array<Record<string, unknown>>;
    onCommand: (targetPath: string, method: string, params: Record<string, unknown>) => unknown;
}) {
    return {
        get: (_url: string, cb: (res: EventEmitter & { setEncoding: () => void }) => void) => {
            const req = Object.assign(new EventEmitter(), {
                setTimeout: () => req,
                destroy: () => undefined,
            });
            queueMicrotask(() => {
                const res = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
                cb(res);
                res.emit('data', JSON.stringify(handlers.targets));
                res.emit('end');
            });
            return req;
        },
        request: (opts: { path: string }) => {
            const req = Object.assign(new EventEmitter(), {
                destroy: () => undefined,
                end: () => {
                    queueMicrotask(() => {
                        let buf = Buffer.alloc(0);
                        const socket = Object.assign(new EventEmitter(), {
                            end: () => undefined,
                            write: (chunk: Buffer) => {
                                buf = Buffer.concat([buf, chunk]);
                                const text = decodeWsClientFrame(buf);
                                if (!text) { return; }
                                const msg = JSON.parse(text) as { id: number; method: string; params?: Record<string, unknown> };
                                queueMicrotask(() => {
                                    try {
                                        const result = handlers.onCommand(opts.path || '/', msg.method, msg.params || {});
                                        socket.emit('data', encodeWsTextFrame(JSON.stringify({ id: msg.id, result })));
                                    } catch (err) {
                                        socket.emit('data', encodeWsTextFrame(JSON.stringify({
                                            id: msg.id,
                                            error: { message: err instanceof Error ? err.message : String(err) },
                                        })));
                                    }
                                });
                            },
                        });
                        req.emit('upgrade', {}, socket, Buffer.alloc(0));
                    });
                },
            });
            return req;
        },
    };
}

function runGeneratedDriver(options: {
    config: Record<string, unknown>;
    tabs: Array<{ label: string; isActive: boolean; isWebview?: boolean }>;
    onExecFileSync?: (cmd: string, args: string[]) => void;
    onConfigUpdate?: (section: string, key: string, value: unknown) => void;
    onTabClose?: (label: string) => void;
    onCommand?: (command: string) => void;
    mockCdp?: {
        targets: Array<Record<string, unknown>>;
        onCommand: (targetPath: string, method: string, params: Record<string, unknown>) => unknown;
    };
}): Promise<{ execCalls: Array<{ cmd: string; args: string[] }> }> {
    const driverSource = driveVscode.buildDriverSource();
    const execCalls: Array<{ cmd: string; args: string[] }> = [];
    const mockVscode = {
        TabInputWebview: FakeTabInputWebview,
        ConfigurationTarget: { Global: 1 },
        ViewColumn: { One: 1 },
        Uri: { file: (filePath: string) => ({ fsPath: filePath }) },
        extensions: {
            getExtension: () => ({ isActive: true, activate: async () => undefined }),
        },
        workspace: {
            getConfiguration: (section: string) => ({
                update: async (key: string, value: unknown) => {
                    options.onConfigUpdate?.(section, key, value);
                },
            }),
            openTextDocument: async (uri: { fsPath: string }) => ({ uri }),
        },
        window: {
            showTextDocument: async () => undefined,
            tabGroups: {
                close: async (tab: { label: string }) => {
                    options.onTabClose?.(tab.label);
                    return true;
                },
                all: [{
                    tabs: options.tabs.map(tab => ({
                        label: tab.label,
                        isActive: tab.isActive,
                        input: tab.isWebview === false ? {} : new FakeTabInputWebview(),
                    })),
                }],
            },
        },
        commands: {
            executeCommand: async (command: string) => {
                options.onCommand?.(command);
            },
        },
    };
    const mockChildProcess = {
        execFileSync: (cmd: string, args: string[]) => {
            execCalls.push({ cmd, args });
            options.onExecFileSync?.(cmd, args);
        },
    };

    const customRequire = (id: string): unknown => {
        if (id === 'vscode') { return mockVscode; }
        if (id === 'child_process') { return mockChildProcess; }
        if (id === 'http' && options.mockCdp) { return createMockCdpHttp(options.mockCdp); }
        return require(id);
    };

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-test-'));
    const configPath = path.join(tempDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify(options.config), 'utf8');
    const previousEnv = process.env.SQL_CRACK_DRIVE_CONFIG;
    process.env.SQL_CRACK_DRIVE_CONFIG = configPath;

    const moduleObj = { exports: {} as { run?: () => Promise<void> } };
    const compiled = new Function('exports', 'require', 'module', driverSource);
    compiled(moduleObj.exports, customRequire, moduleObj);

    return (async () => {
        try {
            await moduleObj.exports.run!();
            return { execCalls };
        } finally {
            if (previousEnv === undefined) {
                delete process.env.SQL_CRACK_DRIVE_CONFIG;
            } else {
                process.env.SQL_CRACK_DRIVE_CONFIG = previousEnv;
            }
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    })();
}

describe('scripts/drive-vscode.js', () => {
    const repoRoot = path.resolve(__dirname, '../..');

    it('resolves theme aliases and preserves custom VS Code theme names', () => {
        expect(driveVscode.resolveThemeName('dark')).toBe('Default Dark Modern');
        expect(driveVscode.resolveThemeName('light')).toBe('Default Light Modern');
        expect(driveVscode.resolveThemeName('HC')).toBe('Default High Contrast');
        expect(driveVscode.resolveThemeName('Solarized Dark')).toBe('Solarized Dark');
    });

    it('parses CLI options, disables desktop capture by default, and supports opt-in', () => {
        const opts = driveVscode.parseArgs([
            '--out', 'out-shots',
            '--file', 'examples/databricks-basic.sql',
            '--themes', 'dark,light',
            '--views', 'flow,workspace',
            '--dialect', 'Databricks',
            '--wait', '1200',
        ], repoRoot);

        const plan = driveVscode.buildPlan(opts);
        expect(plan.outDir).toBe(path.join(repoRoot, 'out-shots'));
        expect(plan.file).toBe(path.join(repoRoot, 'examples', 'databricks-basic.sql'));
        expect(plan.workspace).toBe(path.join(repoRoot, 'examples'));
        expect(plan.dialect).toBe('Databricks');
        expect(plan.waitMs).toBe(1200);
        expect(plan.allowDesktopCapture).toBe(false);
        expect(plan.shots.map((shot: any) => ({
            view: shot.view,
            themeName: shot.themeName,
            filename: shot.filename,
        }))).toEqual([
            { view: 'flow', themeName: 'Default Dark Modern', filename: 'flow-dark.png' },
            { view: 'workspace', themeName: 'Default Dark Modern', filename: 'workspace-dark.png' },
            { view: 'flow', themeName: 'Default Light Modern', filename: 'flow-light.png' },
            { view: 'workspace', themeName: 'Default Light Modern', filename: 'workspace-light.png' },
        ]);

        const optedIn = driveVscode.parseArgs(['--allow-desktop-capture'], repoRoot);
        expect(driveVscode.buildPlan(optedIn).allowDesktopCapture).toBe(true);
    });

    it('rejects unknown flags, unsupported views, and invalid wait/port numbers', () => {
        expect(() => driveVscode.parseArgs(['--unknown'])).toThrow(/Unknown argument/);
        expect(() => driveVscode.parseArgs(['--views', 'invalid'])).toThrow(/Unsupported view/);
        expect(() => driveVscode.parseArgs(['--wait', '-10'])).toThrow(/--wait/);
        expect(() => driveVscode.parseArgs(['--cdp-port', '99999'])).toThrow(/--cdp-port/);
    });

    it('requires an explicit VS Code workbench CDP target and never falls back to unrelated pages', () => {
        const workbenchTarget = {
            type: 'page',
            url: 'vscode-file://vscode-app/out/vs/code/electron-sandbox/workbench/workbench.html',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/workbench',
        };
        const unrelatedWebview = {
            type: 'page',
            url: 'vscode-webview://123/index.html',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/webview',
        };
        const bgTarget = {
            type: 'background_page',
            url: 'file:///bg',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/bg',
        };

        expect(driveVscode.pickWorkbenchTarget([bgTarget, unrelatedWebview, workbenchTarget]))
            .toEqual(workbenchTarget);
        expect(driveVscode.pickWorkbenchTarget([bgTarget, unrelatedWebview])).toBeNull();
        expect(driveVscode.pickWorkbenchTarget([])).toBeNull();
    });

    it('validates full PNG chunk structure and CRCs and rejects signature-only/corrupted files', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-png-val-'));
        try {
            const missing = path.join(tempDir, 'missing.png');
            expect(() => driveVscode.validatePngFile(missing)).toThrow(/was not created/);

            const empty = path.join(tempDir, 'empty.png');
            fs.writeFileSync(empty, Buffer.alloc(0));
            expect(() => driveVscode.validatePngFile(empty)).toThrow(/empty or truncated/);
            expect(fs.existsSync(empty)).toBe(false);

            // 24-byte signature + 16 zero bytes must be rejected.
            const zeroPayload = path.join(tempDir, 'zeros.png');
            fs.writeFileSync(zeroPayload, Buffer.concat([driveVscode.PNG_SIGNATURE, Buffer.alloc(16)]));
            expect(() => driveVscode.validatePngFile(zeroPayload)).toThrow(/truncated/);
            expect(fs.existsSync(zeroPayload)).toBe(false);

            // 64-byte signature + zeros (passes length check, must fail CRC/IHDR check).
            const paddedZeros = path.join(tempDir, 'padded-zeros.png');
            fs.writeFileSync(paddedZeros, Buffer.concat([driveVscode.PNG_SIGNATURE, Buffer.alloc(56)]));
            expect(() => driveVscode.validatePngFile(paddedZeros)).toThrow(/IHDR|CRC32/);
            expect(fs.existsSync(paddedZeros)).toBe(false);

            // Single flipped byte inside valid PNG must fail CRC32 check.
            const corruptedCrc = path.join(tempDir, 'bad-crc.png');
            const mutated = Buffer.from(SAMPLE_PNG);
            mutated[20] ^= 0xff;
            fs.writeFileSync(corruptedCrc, mutated);
            expect(() => driveVscode.validatePngFile(corruptedCrc)).toThrow(/CRC32/);
            expect(fs.existsSync(corruptedCrc)).toBe(false);

            // Trailing bytes after IEND must be rejected.
            const trailing = path.join(tempDir, 'trailing.png');
            fs.writeFileSync(trailing, Buffer.concat([SAMPLE_PNG, Buffer.from([1, 2, 3])]));
            expect(() => driveVscode.validatePngFile(trailing)).toThrow(/trailing bytes/);
            expect(fs.existsSync(trailing)).toBe(false);

            const valid = path.join(tempDir, 'valid.png');
            fs.writeFileSync(valid, SAMPLE_PNG);
            expect(driveVscode.validatePngFile(valid)).toEqual({
                bytes: SAMPLE_PNG.length,
                width: 1,
                height: 1,
            });
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('supports --help from the CLI without launching VS Code', () => {
        const output = execFileSync(process.execPath, [path.join(repoRoot, 'scripts/drive-vscode.js'), '--help'], {
            cwd: repoRoot,
            encoding: 'utf8',
        });
        expect(output).toContain('node scripts/drive-vscode.js');
        expect(output).toContain('--allow-desktop-capture');
        expect(output).toContain('--themes');
        expect(output).toContain('--views');
    });

    describe('generated driver failure, readiness, and safety guarantees', () => {
        const buildShotConfig = (outDir: string, overrides: Record<string, unknown> = {}) => ({
            outDir,
            file: path.join(repoRoot, 'examples', 'demo-showcase.sql'),
            workspace: path.join(repoRoot, 'examples'),
            dialect: null,
            waitMs: 0,
            tabTimeoutMs: 60,
            renderTimeoutMs: 120,
            cdpPort: 0,
            allowDesktopCapture: false,
            shots: [{
                view: 'flow',
                theme: 'dark',
                themeName: 'Default Dark Modern',
                filename: 'flow-dark.png',
                outputPath: path.join(outDir, 'flow-dark.png'),
            }],
            ...overrides,
        });

        it('fails when the expected visualization webview tab never opens', async () => {
            const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-notab-'));
            try {
                await expect(runGeneratedDriver({
                    config: buildShotConfig(outDir),
                    tabs: [],
                })).rejects.toThrow(/SQL Flow webview tab did not open and become active/);
                expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(false);
            } finally {
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        });

        it('fails when the matching visualization tab is open but not active', async () => {
            const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-inactive-'));
            try {
                await expect(runGeneratedDriver({
                    config: buildShotConfig(outDir),
                    tabs: [{ label: 'SQL Flow', isActive: false }],
                })).rejects.toThrow(/SQL Flow webview tab did not open and become active/);
                expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(false);
            } finally {
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        });

        it('refuses OS desktop screenshot fallback unless --allow-desktop-capture is enabled', async () => {
            const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-privacy-'));
            const osExecSpy = jest.fn();
            try {
                await expect(runGeneratedDriver({
                    config: buildShotConfig(outDir, { allowDesktopCapture: false }),
                    tabs: [{ label: 'SQL Flow', isActive: true }],
                    onExecFileSync: osExecSpy,
                })).rejects.toThrow(/--allow-desktop-capture/);
                expect(osExecSpy).not.toHaveBeenCalled();
                expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(false);
            } finally {
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        });

        it('fails when opted-in capture writes a corrupted PNG and does not emit manifest', async () => {
            const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-corrupt-'));
            const shotPath = path.join(outDir, 'flow-dark.png');
            try {
                fs.writeFileSync(shotPath, SAMPLE_PNG);
                await expect(runGeneratedDriver({
                    config: buildShotConfig(outDir, { allowDesktopCapture: true }),
                    tabs: [{ label: 'SQL Flow', isActive: true }],
                    onExecFileSync: () => {
                        fs.writeFileSync(shotPath, Buffer.concat([driveVscode.PNG_SIGNATURE, Buffer.alloc(16)]));
                    },
                })).rejects.toThrow(/truncated/);
                expect(fs.existsSync(shotPath)).toBe(false);
                expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(false);
            } finally {
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        });

        it('fails via CDP when only an unrelated webview page exists (no workbench target)', async () => {
            const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-noworkbench-'));
            try {
                await expect(runGeneratedDriver({
                    config: buildShotConfig(outDir, { cdpPort: 9222 }),
                    tabs: [{ label: 'SQL Flow', isActive: true }],
                    mockCdp: {
                        targets: [{
                            type: 'page',
                            url: 'vscode-webview://unrelated/index.html',
                            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/webview',
                        }],
                        onCommand: (_targetPath, method) => {
                            if (method === 'Runtime.evaluate') {
                                return { result: { value: { matched: true, ready: true, action: null, nodeCount: 3, blockedBy: null } } };
                            }
                            return { data: SAMPLE_PNG.toString('base64') };
                        },
                    },
                })).rejects.toThrow(/No VS Code workbench CDP page target found/);
                expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(false);
            } finally {
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        });

        it('fails via CDP when SQL Flow remains obscured by onboarding or Workspace remains at Start Analysis', async () => {
            const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-blocked-'));
            try {
                await expect(runGeneratedDriver({
                    config: buildShotConfig(outDir, { cdpPort: 9222, renderTimeoutMs: 150 }),
                    tabs: [{ label: 'SQL Flow', isActive: true }],
                    mockCdp: {
                        targets: [
                            {
                                type: 'page',
                                url: 'vscode-file://vscode-app/out/vs/code/electron-sandbox/workbench/workbench.html',
                                webSocketDebuggerUrl: 'ws://127.0.0.1:9222/workbench',
                            },
                            {
                                type: 'iframe',
                                url: 'vscode-webview://flow/index.html',
                                webSocketDebuggerUrl: 'ws://127.0.0.1:9222/webview',
                            },
                        ],
                        onCommand: (targetPath, method) => {
                            if (method === 'Runtime.evaluate' && targetPath === '/webview') {
                                return {
                                    result: {
                                        value: {
                                            matched: true,
                                            ready: false,
                                            action: 'dismissed-onboarding',
                                            nodeCount: 0,
                                            blockedBy: 'first-run-overlay',
                                        },
                                    },
                                };
                            }
                            return { result: { value: { matched: false, ready: false } } };
                        },
                    },
                })).rejects.toThrow(/did not render ready graph nodes.*first-run-overlay/);
                expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(false);
            } finally {
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        });

        it('waits for the Workspace welcome overlay to disappear even when nodes exist behind it', () => {
            const buildReadiness = new Function('require', 'exports',
                driveVscode.buildDriverSource() + '\nreturn buildReadinessExpression;'
            )((id: string) => id === 'vscode' ? {} : require(id), {});
            const poll = new Function('document', 'return ' + buildReadiness('workspace'));
            let hidden = false;
            const click = jest.fn();
            const overlay = {
                getAttribute: (name: string) => name === 'aria-hidden' ? String(hidden) : null,
                querySelector: (selector: string) => selector === '[data-graph-action="dismiss-welcome"]' ? { click } : null,
            };
            const doc = {
                getElementById: (id: string) => id === 'graph-empty-overlay' ? overlay : null,
                querySelector: () => null,
                querySelectorAll: (selector: string) => selector.includes('#graph-svg') ? [{}, {}, {}] : [],
            };
            expect(poll(doc).ready).toBe(false);
            expect(click).toHaveBeenCalledTimes(1);
            hidden = true;
            expect(poll(doc)).toMatchObject({ ready: true, nodeCount: 3 });
            expect(click).toHaveBeenCalledTimes(1);
        });

        it('sets auto-index threshold, closes sidebars/notifications, isolates views, fits graph via CDP, and validates PNG output', async () => {
            const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-cdp-ok-'));
            const configUpdates: Array<{ section: string; key: string; value: unknown }> = [];
            const closedTabs: string[] = [];
            const executedCommands: string[] = [];
            let readinessPolls = 0;
            let fitCalls = 0;

            try {
                await runGeneratedDriver({
                    config: buildShotConfig(outDir, {
                        cdpPort: 9222,
                        renderTimeoutMs: 1000,
                        shots: [
                            {
                                view: 'flow',
                                theme: 'dark',
                                themeName: 'Default Dark Modern',
                                filename: 'flow-dark.png',
                                outputPath: path.join(outDir, 'flow-dark.png'),
                            },
                            {
                                view: 'workspace',
                                theme: 'light',
                                themeName: 'Default Light Modern',
                                filename: 'workspace-light.png',
                                outputPath: path.join(outDir, 'workspace-light.png'),
                            },
                        ],
                    }),
                    tabs: [
                        { label: 'SQL Flow', isActive: true },
                        { label: 'Workspace Dependencies', isActive: true },
                    ],
                    onConfigUpdate: (section, key, value) => configUpdates.push({ section, key, value }),
                    onTabClose: (label) => closedTabs.push(label),
                    onCommand: (command) => executedCommands.push(command),
                    mockCdp: {
                        targets: [
                            {
                                type: 'page',
                                url: 'vscode-file://vscode-app/out/vs/code/electron-sandbox/workbench/workbench.html',
                                webSocketDebuggerUrl: 'ws://127.0.0.1:9222/workbench',
                            },
                            {
                                type: 'iframe',
                                url: 'vscode-webview://flow/index.html',
                                webSocketDebuggerUrl: 'ws://127.0.0.1:9222/webview',
                            },
                        ],
                        onCommand: (targetPath, method, params) => {
                            if (method === 'Runtime.evaluate') {
                                if (targetPath !== '/webview') {
                                    return { result: { value: { matched: false, ready: false, fitted: false } } };
                                }
                                const expr = String(params.expression || '');
                                if (expr.includes('Fit to view') || expr.includes('btn-zoom-fit')) {
                                    fitCalls++;
                                    return { result: { value: { fitted: true, trigger: 'button' } } };
                                }
                                readinessPolls++;
                                // First poll sees onboarding / Start Analysis; second poll sees rendered graph nodes.
                                return {
                                    result: {
                                        value: readinessPolls === 1
                                            ? { matched: true, ready: false, action: 'clicked-start-analysis', nodeCount: 0, blockedBy: 'manual-start' }
                                            : { matched: true, ready: true, action: null, nodeCount: 5, blockedBy: null },
                                    },
                                };
                            }
                            if (method === 'Page.captureScreenshot' && targetPath === '/workbench') {
                                return { data: SAMPLE_PNG.toString('base64') };
                            }
                            throw new Error(`Unexpected CDP call ${method} on ${targetPath}`);
                        },
                    },
                });

                expect(configUpdates).toContainEqual({
                    section: 'sqlCrack',
                    key: 'workspaceAutoIndexThreshold',
                    value: 500,
                });
                expect(configUpdates).toContainEqual({
                    section: 'sqlCrack',
                    key: 'viewLocation',
                    value: 'tab',
                });
                expect(executedCommands).toEqual(expect.arrayContaining([
                    'workbench.action.editorLayoutSingle',
                    'workbench.action.closeSidebar',
                    'workbench.action.closeAuxiliaryBar',
                    'workbench.action.closePanel',
                    'notifications.clearAll',
                    'workbench.action.closeMessages',
                ]));
                // Warm-open closes SQL Flow, flow shot closes Workspace, workspace shot closes SQL Flow.
                expect(closedTabs).toEqual(['SQL Flow', 'Workspace Dependencies', 'SQL Flow']);
                expect(readinessPolls).toBeGreaterThanOrEqual(2);
                expect(fitCalls).toBe(2);

                const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
                expect(manifest.screenshots).toEqual([
                    expect.objectContaining({
                        view: 'flow',
                        filename: 'flow-dark.png',
                        method: 'cdp',
                        bytes: SAMPLE_PNG.length,
                        width: 1,
                        height: 1,
                    }),
                    expect.objectContaining({
                        view: 'workspace',
                        filename: 'workspace-light.png',
                        method: 'cdp',
                        bytes: SAMPLE_PNG.length,
                        width: 1,
                        height: 1,
                    }),
                ]);
            } finally {
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        });
    });
});
