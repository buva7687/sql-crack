import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
const root = join(__dirname, '../..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
it('ships every walkthrough illustration rather than referring to excluded demo media', () => {
    const ignored = readFileSync(join(root, '.vscodeignore'), 'utf8');
    for (const step of manifest.contributes.walkthroughs[0].steps) {
        expect(existsSync(join(root, step.media.image))).toBe(true);
        expect(ignored.split('\n')).not.toContain(step.media.image);
    }
});
it('activates custom extensions at startup and declares Restricted Mode support', () => {
    expect(manifest.activationEvents).toContain('onStartupFinished');
    expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(true);
    expect(manifest.devDependencies['@types/vscode']).toBe('1.85.0');
});
it('keeps installation and builds outside each isolated publisher job', () => {
    const workflow = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
    const [setup, publication] = workflow.split('\n  release:\n');
    const [github, external] = publication.split('\n  vscode-marketplace:\n');
    const [marketplace, openVsx] = external.split('\n  open-vsx:\n');
    expect(setup).not.toContain('secrets.');
    expect(setup).toContain('npm ci --ignore-scripts');
    expect(setup).toContain('ref: ${{ github.sha }}');
    expect(github).toContain('contents: write');
    expect(github).toContain('target_commitish: ${{ needs.check.outputs.checkout_ref }}');
    expect(github).not.toContain('_PAT');
    expect(marketplace).not.toContain('OVSX_PAT');
    expect(openVsx).not.toContain('VSCE_PAT');
    for (const [job, token] of [[marketplace, 'VSCE_PAT'], [openVsx, 'OVSX_PAT']]) {
        expect(job).toContain('contents: read');
        expect(job).toContain('name: release-tools');
        expect(job).toContain('name: release-vsix');
        expect(job).toContain(token + ': ${{ secrets.' + token + ' }}');
        expect(job).not.toMatch(/\bnpm (ci|install|run)\b|\bnpx\b/);
    }
    for (const action of workflow.matchAll(/uses: [^@\s]+@(\S+)/g)) {
        expect(action[1]).toMatch(/^[a-f0-9]{40}$/);
    }
});

it('provides a square PNG listing icon and discovery metadata', () => {
    const png = readFileSync(join(root, manifest.icon));
    expect(png.readUInt32BE(16)).toBe(128);
    expect(png.readUInt32BE(20)).toBe(128);
    expect(manifest.bugs.url).toContain('sql-crack/issues');
    expect(manifest.homepage).toContain('sql-crack');
    expect(manifest.galleryBanner.color).toBeTruthy();
});
