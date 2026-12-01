import * as vscode from 'vscode';
import { escapeRegex } from '../shared';
import { escapeMarkdownText } from './panel/markdownUtils';

/** Export project-relative locations rather than the user's absolute workspace paths. */
export function preparePortableWorkspaceExport(content: string, format: 'json' | 'markdown'): string {
    const roots = [...(vscode.workspace.workspaceFolders || [])]
        .sort((left, right) => right.uri.fsPath.length - left.uri.fsPath.length);
    const redact = (value: string, markdown = false): string => {
        for (const folder of roots) {
            const root = folder.uri.fsPath.replace(/[\\/]+$/, '');
            if (!root) { continue; }
            const label = folder.name;
            // Replace complete URIs before their embedded native/slash paths.
            const sources = [...new Set([root, root.replace(/\\/g, '/'), folder.uri.toString().replace(/\/$/, '')])]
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
    };
    if (format === 'markdown') { return redact(content, true); }
    const visit = (value: unknown): unknown => {
        if (typeof value === 'string') { return redact(value); }
        if (Array.isArray(value)) { return value.map(visit); }
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
        }
        return value;
    };
    return JSON.stringify(visit(JSON.parse(content)), null, 2);
}
