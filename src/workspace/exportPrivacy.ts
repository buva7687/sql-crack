import * as vscode from 'vscode';
import { escapeRegex } from '../shared';
import { escapeMarkdownText } from './panel/markdownUtils';

/** Distinct labels, so same-named folders of a multi-root workspace stay apart. */
function getPortableRoots(): Array<{ root: string; uri: string; label: string }> {
    const used = new Set<string>();
    return (vscode.workspace.workspaceFolders || []).map(folder => {
        let label = folder.name;
        for (let suffix = 2; used.has(label); suffix++) { label = `${folder.name}-${suffix}`; }
        used.add(label);
        return { root: folder.uri.fsPath.replace(/[\\/]+$/, ''), uri: folder.uri.toString().replace(/\/$/, ''), label };
    }).sort((left, right) => right.root.length - left.root.length);
}

function redactPaths(value: string, roots: ReturnType<typeof getPortableRoots>, markdown = false): string {
    for (const { root, uri, label } of roots) {
        if (!root) { continue; }
        // Replace complete URIs before their embedded native/slash paths.
        const sources = [...new Set([root, root.replace(/\\/g, '/'), uri])]
            .sort((left, right) => right.length - left.length);
        for (const source of sources) {
            for (const separator of ['/', '\\']) {
                const prefix = source + separator;
                value = value.split(encodeURIComponent(prefix)).join(encodeURIComponent(label + '/'));
                if (markdown) {
                    value = value.split(escapeMarkdownText(prefix)).join(escapeMarkdownText(label + '/'));
                } else {
                    value = value.split(prefix).join(label + '/');
                }
            }
            if (value === source) { value = label; }
            if (markdown) {
                value = value.replace(new RegExp(escapeRegex(escapeMarkdownText(source)) + '(?=$|[\\r\\n])', 'g'), () => escapeMarkdownText(label));
            }
        }
    }
    return value;
}

/**
 * Copy export data with project-relative locations in place of the user's
 * absolute workspace paths. Use this before building Mermaid, DOT or SVG text:
 * their escaping would hide paths from a search of the finished document.
 */
export function makePortable<T>(data: T): T {
    const roots = getPortableRoots();
    const visit = (value: unknown): unknown => {
        if (typeof value === 'string') { return redactPaths(value, roots); }
        if (Array.isArray(value)) { return value.map(visit); }
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
        }
        return value;
    };
    return visit(data) as T;
}

/** Export project-relative locations rather than the user's absolute workspace paths. */
export function preparePortableWorkspaceExport(content: string, format: 'json' | 'markdown'): string {
    return format === 'markdown'
        ? redactPaths(content, getPortableRoots(), true)
        : JSON.stringify(makePortable(JSON.parse(content)), null, 2);
}
