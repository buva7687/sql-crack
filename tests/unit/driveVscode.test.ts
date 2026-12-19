import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const driveVscode = require('../../scripts/drive-vscode.js') as {
    PNG_SIGNATURE: Buffer;
    parseArgs: (argv: string[], cwd?: string) => any;
    resolveThemeName: (raw: string) => string;
    buildPlan: (options: any) => any;
    validatePngFile: (filePath: string) => number;
    pickWorkbenchTarget: (targets: any[]) => any;
    buildDriverSource: () => string;
};

// Minimal valid 1x1 PNG (67 bytes, valid PNG signature + IHDR/IDAT/IEND).
const SAMPLE_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
);

class FakeTabInputWebview {}

function runGeneratedDriver(options: {
    config: Record<string, unknown>;
    tabs: Array<{ label: string; isActive: boolean; isWebview?: boolean }>;
    onExecFileSync?: (cmd: string, args: string[]) => void;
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
            getConfiguration: () => ({ update: async () => undefined }),
            openTextDocument: async (uri: { fsPath: string }) => ({ uri }),
        },
        window: {
            showTextDocument: async () => undefined,
            tabGroups: {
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
            executeCommand: async () => undefined,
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

    it('selects the VS Code workbench page target from CDP /json entries', () => {
        const targets = [
            { type: 'background_page', url: 'file:///bg', webSocketDebuggerUrl: 'ws://1/bg' },
            { type: 'page', url: 'vscode-webview://123/index.html', webSocketDebuggerUrl: 'ws://1/webview' },
            { type: 'page', url: 'vscode-file://vscode-app/out/vs/code/electron-sandbox/workbench/workbench.html', webSocketDebuggerUrl: 'ws://1/workbench' },
        ];
        expect(driveVscode.pickWorkbenchTarget(targets)?.webSocketDebuggerUrl).toBe('ws://1/workbench');
        expect(driveVscode.pickWorkbenchTarget([])).toBeNull();
    });

    it('validates PNG screenshots and removes empty or non-PNG files', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-png-val-'));
        try {
            const missing = path.join(tempDir, 'missing.png');
            expect(() => driveVscode.validatePngFile(missing)).toThrow(/was not created/);

            const empty = path.join(tempDir, 'empty.png');
            fs.writeFileSync(empty, Buffer.alloc(0));
            expect(() => driveVscode.validatePngFile(empty)).toThrow(/empty or truncated/);
            expect(fs.existsSync(empty)).toBe(false);

            const bogus = path.join(tempDir, 'bogus.png');
            fs.writeFileSync(bogus, Buffer.from('not a png file at all - 1234567890'));
            expect(() => driveVscode.validatePngFile(bogus)).toThrow(/valid PNG signature/);
            expect(fs.existsSync(bogus)).toBe(false);

            const valid = path.join(tempDir, 'valid.png');
            fs.writeFileSync(valid, SAMPLE_PNG);
            expect(driveVscode.validatePngFile(valid)).toBe(SAMPLE_PNG.length);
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

    describe('generated driver failure and safety guarantees', () => {
        const buildShotConfig = (outDir: string, overrides: Record<string, unknown> = {}) => ({
            outDir,
            file: path.join(repoRoot, 'examples', 'demo-showcase.sql'),
            workspace: path.join(repoRoot, 'examples'),
            dialect: null,
            waitMs: 0,
            tabTimeoutMs: 60,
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

        it('fails when opted-in capture writes no file or an invalid PNG and does not emit manifest', async () => {
            const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-empty-'));
            const shotPath = path.join(outDir, 'flow-dark.png');
            try {
                // Seed a stale valid PNG to verify the driver clears it before capturing.
                fs.writeFileSync(shotPath, SAMPLE_PNG);
                await expect(runGeneratedDriver({
                    config: buildShotConfig(outDir, { allowDesktopCapture: true }),
                    tabs: [{ label: 'SQL Flow', isActive: true }],
                    onExecFileSync: () => {
                        // Simulate a silent no-op screenshot command.
                    },
                })).rejects.toThrow(/was not created/);
                expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(false);
            } finally {
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        });

        it('succeeds and writes manifest.json when the active tab opens and a valid PNG is captured', async () => {
            const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-ok-'));
            const shotPath = path.join(outDir, 'flow-dark.png');
            try {
                const { execCalls } = await runGeneratedDriver({
                    config: buildShotConfig(outDir, { allowDesktopCapture: true }),
                    tabs: [{ label: 'SQL Flow', isActive: true }],
                    onExecFileSync: () => {
                        fs.writeFileSync(shotPath, SAMPLE_PNG);
                    },
                });
                expect(execCalls.length).toBeGreaterThan(0);
                const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
                expect(manifest.screenshots).toEqual([
                    expect.objectContaining({
                        view: 'flow',
                        filename: 'flow-dark.png',
                        bytes: SAMPLE_PNG.length,
                    }),
                ]);
            } finally {
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        });
    });
});
