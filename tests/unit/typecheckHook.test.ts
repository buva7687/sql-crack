import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('typecheck hook', () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'sql crack hook '));
        for (const dir of ['scripts', 'src', 'tests']) { fs.mkdirSync(path.join(root, dir)); }
        fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'typecheckHook.js'), path.join(root, 'scripts', 'typecheckHook.js'));
        fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'junction');
        const compilerOptions = { strict: true, noEmit: true, types: [] };
        fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions, include: ['src'] }));
        fs.writeFileSync(path.join(root, 'tsconfig.tests.json'), JSON.stringify({ compilerOptions, include: ['src', 'tests'] }));
    });

    afterAll(() => {
        fs.unlinkSync(path.join(root, 'node_modules'));
        fs.rmSync(root, { recursive: true, force: true });
    });

    function runHook(editedFile: string, src: string, test: string): { status: number | null; stderr: string } {
        fs.writeFileSync(path.join(root, 'src', 'a.ts'), src);
        fs.writeFileSync(path.join(root, 'tests', 'a.test.ts'), test);
        const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'typecheckHook.js')], {
            input: JSON.stringify({ tool_input: { file_path: path.join(root, editedFile) } }),
            encoding: 'utf8',
        });
        return { status: result.status, stderr: result.stderr };
    }

    const GOOD = 'export const ok: number = 1;\n';
    const BAD = 'export const bad: number = "text";\n';

    // Claude Code only feeds a hook's stderr back to the agent, and only on exit code 2.
    it('reports a source type error on stderr with exit code 2', () => {
        const result = runHook('src/a.ts', BAD, GOOD);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain('TS2322');
    });

    it('checks the tests project when a test file was edited', () => {
        const result = runHook('tests/a.test.ts', GOOD, BAD);
        expect(result.status).toBe(2);
        expect(result.stderr).toMatch(/tests[\\/]a\.test\.ts.*TS2322/);
    });

    it('stays silent for clean code and for files that are not TypeScript', () => {
        expect(runHook('src/a.ts', GOOD, GOOD)).toEqual({ status: 0, stderr: '' });
        expect(runHook('README.md', BAD, BAD)).toEqual({ status: 0, stderr: '' });
    });
});
