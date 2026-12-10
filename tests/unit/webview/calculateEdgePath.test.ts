import { readFileSync } from 'fs';
import { join } from 'path';

// Edge geometry per layout is tested behaviourally in rendering/computations.test.ts.
// This guards only the wiring: renderEdge must route edges with the active layout type.
describe('calculateEdgePath layout wiring', () => {
    const rendererSource = readFileSync(
        join(__dirname, '../../../src/webview/renderer.ts'),
        'utf8'
    );
    const edgeRendererSource = readFileSync(
        join(__dirname, '../../../src/webview/rendering/edgeRenderer.ts'),
        'utf8'
    );

    it('renderEdge uses calculateEdgePath with the active layout type', () => {
        expect(edgeRendererSource).toContain('layoutType: LayoutType;');
        expect(edgeRendererSource).toContain("path.setAttribute('d', calculateEdgePath(sourceNode, targetNode, options.layoutType));");
        expect(rendererSource).toContain("layoutType: state.layoutType || 'vertical',");
    });
});
