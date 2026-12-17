import { ESLint } from 'eslint';
import { createRequire } from 'module';
import { join } from 'path';

describe('config and coverage wiring', () => {
    const repoRoot = join(__dirname, '../..');
    const requireFromTest = createRequire(__filename);

    it.each(['src/extension.ts', 'tests/unit/configCoverageWiring.test.ts'])(
        'applies recommended JS and TypeScript rules and core semicolons to %s',
        async file => {
            const config = await new ESLint({
                cwd: repoRoot,
                overrideConfigFile: true,
                overrideConfig: requireFromTest(join(repoRoot, 'eslint.config.js')),
            }).calculateConfigForFile(file);
            expect(config?.rules?.['no-debugger']).toEqual([2]);
            expect(config?.rules?.['@typescript-eslint/no-empty-object-type']).toEqual([2]);
            expect(config?.rules).not.toHaveProperty('@typescript-eslint/semi');
            expect(config?.rules?.semi).toEqual([1, 'always']);
        }
    );

    it('keeps webview UI and workspacePanel in Jest coverage collection', () => {
        const jestConfig = requireFromTest(join(repoRoot, 'jest.config.js')) as {
            collectCoverageFrom?: string[];
        };
        const coverageGlobs = jestConfig.collectCoverageFrom || [];

        expect(coverageGlobs).toContain('src/**/*.ts');
        expect(coverageGlobs).not.toContain('!src/webview/ui/**');
        expect(coverageGlobs).not.toContain('!src/workspace/workspacePanel.ts');
    });
});
