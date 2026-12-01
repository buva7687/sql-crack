import { readFileSync } from 'fs';
import { join } from 'path';

describe('performance CI wiring', () => {
    const packageJsonSource = readFileSync(join(__dirname, '../../package.json'), 'utf8');
    const packageJson = JSON.parse(packageJsonSource) as {
        scripts?: Record<string, string>;
    };
    const testWorkflowSource = readFileSync(join(__dirname, '../../.github/workflows/test.yml'), 'utf8');
    const releaseWorkflowSource = readFileSync(join(__dirname, '../../.github/workflows/release.yml'), 'utf8');
    const releaseConfig = JSON.parse(
        readFileSync(join(__dirname, '../../release.config.json'), 'utf8')
    ) as { channel?: string };

    it('keeps the perf gate out of default Jest runs and exposes a dedicated script', () => {
        const perfIgnorePatterns = [
            'testPathIgnorePatterns=/tests/benchmark/',
            'testPathIgnorePatterns=/tests/webview/perfBaseline.test.ts',
        ];

        for (const scriptName of ['test', 'test:watch', 'test:coverage', 'test:ci']) {
            const script = packageJson.scripts?.[scriptName] || '';
            for (const pattern of perfIgnorePatterns) {
                expect(script).toContain(pattern);
            }
        }

        expect(packageJson.scripts?.['test:perf']).toBe(
            'node scripts/runJest.js --sql-crack-expose-gc --runInBand --runTestsByPath tests/benchmark/ciParsePerformance.test.ts tests/benchmark/workspaceReferencePerformance.test.ts tests/webview/perfBaseline.test.ts'
        );
    });

    it('runs the perf gate in pull-request CI and release validation', () => {
        expect(testWorkflowSource).toContain('Run parse performance gate');
        expect(testWorkflowSource).toContain('npm run test:perf');
        expect(releaseWorkflowSource).toContain('Run performance gate');
        expect(releaseWorkflowSource).toContain('npm run test:perf');
    });

    it('measures retained parser memory with garbage collection enabled', () => {
        const runnerSource = readFileSync(join(__dirname, '../../scripts/runJest.js'), 'utf8');

        expect(runnerSource).toContain("const exposeGcFlag = '--sql-crack-expose-gc';");
        expect(runnerSource).toContain("exposeGc ? ['--expose-gc'] : []");
    });

    it('gates release packaging on a production dependency audit', () => {
        expect(packageJson.scripts?.['audit:prod']).toBe(
            'npm audit --omit=dev --audit-level=moderate'
        );

        const auditIndex = releaseWorkflowSource.indexOf('npm run audit:prod');
        const packageIndex = releaseWorkflowSource.indexOf('node_modules/.bin/vsce" package');
        const publishIndex = releaseWorkflowSource.indexOf('node_modules/.bin/vsce" publish');

        expect(auditIndex).toBeGreaterThan(-1);
        expect(packageIndex).toBeGreaterThan(auditIndex);
        expect(publishIndex).toBeGreaterThan(auditIndex);
    });

    it('builds a full release only after the Tests workflow passes on the same commit', () => {
        const job = (name: string) => releaseWorkflowSource.split(`\n  ${name}:\n`)[1].split(/\n {2}[\w-]+:\n/)[0];

        expect(testWorkflowSource).toContain('  workflow_call:');
        expect(job('tests')).toContain('uses: ./.github/workflows/test.yml');
        expect(job('build')).toContain('needs: [check, release-tools, tests]');
        expect(job('build')).toContain("needs.tests.result == 'success'");
        expect(job('build')).toContain("needs.tests.result == 'skipped' && needs.check.outputs.release_mode != 'full-release'");
        // Tests is skipped on retries, and a plain condition would then skip this job too.
        expect(job('release')).toContain("!cancelled() && needs.build.result == 'success'");
        // The release run must not cancel the Tests run for the same push.
        expect(testWorkflowSource).toContain('group: tests-${{ github.workflow }}-');
    });

    it('serializes release attempts and requires the GitHub release for automated publishing', () => {
        const concurrencyIndex = releaseWorkflowSource.indexOf('concurrency:');
        const releaseGroupIndex = releaseWorkflowSource.indexOf('group: release-${{ github.workflow }}');
        const cancelInProgressIndex = releaseWorkflowSource.indexOf('cancel-in-progress: false');
        const packageVsixIndex = releaseWorkflowSource.indexOf('node_modules/.bin/vsce" package');
        const githubReleaseIndex = releaseWorkflowSource.indexOf('uses: softprops/action-gh-release@');
        const marketplacePublishIndex = releaseWorkflowSource.indexOf('node_modules/.bin/vsce" publish');
        const openVsxPublishIndex = releaseWorkflowSource.indexOf('node_modules/.bin/ovsx" publish');

        expect(concurrencyIndex).toBeGreaterThan(-1);
        expect(releaseGroupIndex).toBeGreaterThan(concurrencyIndex);
        expect(cancelInProgressIndex).toBeGreaterThan(releaseGroupIndex);
        expect(packageVsixIndex).toBeGreaterThan(-1);
        expect(githubReleaseIndex).toBeGreaterThan(packageVsixIndex);
        expect(marketplacePublishIndex).toBeGreaterThan(githubReleaseIndex);
        expect(openVsxPublishIndex).toBeGreaterThan(githubReleaseIndex);
        expect(releaseWorkflowSource.match(/needs\.release\.result == 'success'/g)).toHaveLength(2);
    });

    it('supports targeted publication retries from the exact existing tag', () => {
        expect(releaseWorkflowSource).toContain('release_target:');
        expect(releaseWorkflowSource).toContain('- github-release');
        expect(releaseWorkflowSource).toContain('- vscode-marketplace');
        expect(releaseWorkflowSource).toContain('- open-vsx');
        expect(releaseWorkflowSource).toContain('git rev-parse "refs/tags/v$VERSION"');
        expect(releaseWorkflowSource).toContain('REQUESTED_VERSION: ${{ github.event.inputs.version }}');
        expect(releaseWorkflowSource).not.toContain('REQUESTED_VERSION="${{ github.event.inputs.version }}"');
        expect(releaseWorkflowSource).toContain('Invalid release version: $VERSION');
        expect(releaseWorkflowSource).toContain('checkout_ref=refs/tags/v$VERSION');
        expect(releaseWorkflowSource).toContain('ref: ${{ needs.check.outputs.checkout_ref }}');
        expect(releaseWorkflowSource).toContain('does not match requested release $VERSION');
        expect(releaseWorkflowSource).toContain("needs.check.outputs.release_mode == 'github-release'");
        expect(releaseWorkflowSource).toContain("env.RELEASE_MODE == 'vscode-marketplace'");
        expect(releaseWorkflowSource).toContain("env.RELEASE_MODE == 'open-vsx'");
    });

    it('publishes stable releases with reproducible channel handling', () => {
        expect(releaseConfig).toEqual({ channel: 'stable' });
        expect(releaseWorkflowSource).toContain('release_channel: ${{ steps.check.outputs.release_channel }}');
        expect(releaseWorkflowSource).toContain('RELEASE_CHANNEL: ${{ needs.check.outputs.release_channel }}');
        expect(releaseWorkflowSource).toContain('PRERELEASE_ARGS+=(--pre-release)');
        expect(releaseWorkflowSource).toContain("prerelease: ${{ env.RELEASE_CHANNEL == 'pre-release' }}");
        expect(releaseWorkflowSource).toContain('node_modules/.bin/vsce" package');
        expect(releaseWorkflowSource).toContain('node_modules/.bin/vsce" publish');
        expect(releaseWorkflowSource).toContain('node_modules/.bin/ovsx" publish');
        expect(releaseWorkflowSource).toContain('node-version: 22.x');
        expect(testWorkflowSource).toContain('node-version: [20.x, 22.x]');
        expect(testWorkflowSource).not.toContain('18.x');
    });
});
