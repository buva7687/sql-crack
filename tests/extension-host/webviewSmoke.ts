import { showExportPreview, disposeExportPreview } from '../../src/webview/ui/exportPreview';
import { DEFAULT_PNG_EXPORT_OPTIONS, DEFAULT_SVG_EXPORT_OPTIONS, DEFAULT_PDF_EXPORT_OPTIONS } from '../../src/webview/features/export/contracts';
import type { ExportPreviewAsset } from '../../src/webview/features/export/contracts';
import { getExportToPngScript, getExportDropdownScript } from '../../src/workspace/ui/scripts/export';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const host = acquireVsCodeApi();
const assert = (condition: unknown, message: string): void => { if (!condition) { throw new Error(message); } };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
type Asset = ExportPreviewAsset & { save: () => void };

async function run(): Promise<void> {
    const opener = document.createElement('button');
    opener.textContent = 'Export';
    document.body.append(opener);
    opener.focus();
    const pending: Array<(asset: Asset) => void> = [];
    const state = { format: 'png' as const, png: DEFAULT_PNG_EXPORT_OPTIONS, svg: DEFAULT_SVG_EXPORT_OPTIONS, pdf: DEFAULT_PDF_EXPORT_OPTIONS };
    const callbacks = {
        buildPngPreview: () => new Promise<Asset>(resolve => pending.push(resolve)),
        buildSvgPreview: async (): Promise<Asset> => { throw new Error('<img src=x onerror=alert(1)>'); },
        buildPdfPreview: async (): Promise<Asset> => { throw new Error('Unexpected PDF request'); },
        isDarkTheme: () => false,
    };
    showExportPreview({ initialState: state, callbacks });
    const scale = document.querySelector<HTMLSelectElement>('#png-scale')!;
    scale.value = '2';
    scale.dispatchEvent(new Event('change'));
    assert(pending.length === 2, 'Changing options starts a second preview');
    const saved: number[] = [];
    const asset = (id: number): Asset => ({
        previewUrl: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${id}" height="1"/>`)}`,
        width: id, height: 1, fileSizeBytes: 100, save: () => { saved.push(id); },
    });
    pending[1](asset(2));
    await tick();
    pending[0](asset(1));
    await tick();
    assert(document.querySelector<HTMLImageElement>('img[alt="Export preview"]')?.src === asset(2).previewUrl, 'A stale preview cannot replace the latest image');
    const save = Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Save PNG')!;
    save.click();
    assert(saved.join() === '2', 'Save uses the displayed asset');
    assert(!document.getElementById('sql-crack-export-preview'), 'Save closes the dialog');
    assert(document.activeElement === opener, 'Closing restores focus');

    showExportPreview({ initialState: { ...state, format: 'svg' }, callbacks });
    await tick();
    const overlay = document.getElementById('sql-crack-export-preview')!;
    assert(overlay.textContent?.includes('<img src=x onerror=alert(1)>'), 'Preview failures display escaped text');
    assert(!overlay.querySelector('img[onerror]'), 'Preview failures cannot inject markup');
    const errorSave = Array.from(overlay.querySelectorAll('button')).find(button => button.textContent === 'Save SVG')!;
    assert(errorSave.disabled, 'A failed preview cannot be saved');
    disposeExportPreview();

    document.body.insertAdjacentHTML('beforeend', `
        <button id="workspace-export-trigger" aria-expanded="false">Export</button>
        <div id="workspace-export-menu" style="display:none"><button class="export-option" data-format="png">PNG</button></div>
        <svg id="graph-svg" xmlns="http://www.w3.org/2000/svg" width="300" height="100"><g id="main-group" transform="translate(700,600) scale(2)">
            <g class="node"><rect width="120" height="50" fill="#2563eb"/><text x="5" y="25">orders</text></g>
        </g></svg>`);
    const messages: Array<{ command: string; data?: string; format?: string; error?: string }> = [];
    window.addEventListener('workspace-smoke-message', event => messages.push((event as CustomEvent).detail));
    const script = document.createElement('script');
    script.nonce = 'sqlCrackSmoke';
    script.textContent = `
        const vscode = { postMessage: message => window.dispatchEvent(new CustomEvent('workspace-smoke-message', {detail: message})) };
        const mainGroup = document.getElementById('main-group');
        const prefersReducedMotion = true;
        ${getExportDropdownScript()}
        ${getExportToPngScript()}
        window.runWorkspacePngSmoke = exportToPng;
    `;
    document.body.append(script);
    document.getElementById('workspace-export-trigger')!.click();
    assert(document.getElementById('workspace-export-menu')!.style.display === 'block', 'Export menu opens');
    document.querySelector<HTMLButtonElement>('.export-option')!.click();
    assert(messages.some(message => message.command === 'export' && message.format === 'png'), 'Export menu sends the requested format');
    assert(document.getElementById('workspace-export-trigger')!.getAttribute('aria-expanded') === 'false', 'Export menu closes');
    (window as unknown as { runWorkspacePngSmoke: () => void }).runWorkspacePngSmoke();
    const deadline = Date.now() + 10000;
    while (!messages.some(message => message.command === 'savePng' || message.command === 'exportPngError') && Date.now() < deadline) { await tick(); }
    const result = messages.find(message => message.command === 'savePng' || message.command === 'exportPngError');
    assert(result?.command === 'savePng', `Real browser PNG rasterization succeeds: ${result?.error || 'timeout'}`);
    assert(result?.data?.startsWith('iVBORw0KGgo'), 'Export contains PNG bytes');
    assert(document.getElementById('main-group')!.getAttribute('transform') === 'translate(700,600) scale(2)', 'PNG export preserves the live viewport');
}

void run().then(() => host.postMessage({ command: 'browserSmoke', ok: true }), error => {
    host.postMessage({ command: 'browserSmoke', ok: false, error: String(error?.stack || error) });
});
