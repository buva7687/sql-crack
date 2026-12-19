import * as path from 'path';
import { execFileSync } from 'child_process';

const driveVscode = require('../../scripts/drive-vscode.js') as {
    parseArgs: (argv: string[], cwd?: string) => any;
    resolveThemeName: (raw: string) => string;
    buildPlan: (options: any) => any;
    pickWorkbenchTarget: (targets: any[]) => any;
    buildDriverSource: () => string;
};

describe('scripts/drive-vscode.js', () => {
    const repoRoot = path.resolve(__dirname, '../..');

    it('resolves theme aliases and preserves custom VS Code theme names', () => {
        expect(driveVscode.resolveThemeName('dark')).toBe('Default Dark Modern');
        expect(driveVscode.resolveThemeName('light')).toBe('Default Light Modern');
        expect(driveVscode.resolveThemeName('HC')).toBe('Default High Contrast');
        expect(driveVscode.resolveThemeName('Solarized Dark')).toBe('Solarized Dark');
    });

    it('parses CLI options and builds an ordered light/dark capture plan', () => {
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

    it('emits syntactically valid extension-host driver code', () => {
        const driverSource = driveVscode.buildDriverSource();
        expect(() => new Function('exports', 'require', 'module', driverSource)).not.toThrow();
    });

    it('supports --help from the CLI without launching VS Code', () => {
        const output = execFileSync(process.execPath, [path.join(repoRoot, 'scripts/drive-vscode.js'), '--help'], {
            cwd: repoRoot,
            encoding: 'utf8',
        });
        expect(output).toContain('node scripts/drive-vscode.js');
        expect(output).toContain('--themes');
        expect(output).toContain('--views');
    });
});
