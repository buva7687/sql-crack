'use strict';

/**
 * Prevents adding new source-text tests (tests that read `src/` files via
 * `readFileSync` and assert on source code text instead of executing behavior).
 *
 * Existing legacy source-text tests are listed in
 * `scripts/eslint/sourceTextTestAllowlist.json`. The allowlist can only shrink:
 * - A test file reading `src/` that is NOT listed fails lint.
 * - A test file listed in the allowlist that no longer reads `src/` also fails
 *   lint so stale entries are removed immediately.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const ALLOWLIST_PATH = path.join(__dirname, 'sourceTextTestAllowlist.json');

function loadAllowlist() {
    if (!fs.existsSync(ALLOWLIST_PATH)) {
        return new Set();
    }
    const entries = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
    return new Set(entries);
}

function isSrcPathSegment(text) {
    if (typeof text !== 'string') { return false; }
    const normalized = text.replace(/\\/g, '/');
    return /(?:^|\/)src(?:\/|$)/.test(normalized);
}

function extractStringFragments(node, bindings, seen = new Set()) {
    if (!node || seen.has(node)) { return []; }
    seen.add(node);

    if (node.type === 'Literal' && typeof node.value === 'string') {
        return [node.value];
    }
    if (node.type === 'TemplateLiteral') {
        return [
            ...node.quasis.map(q => q.value.cooked ?? q.value.raw),
            ...node.expressions.flatMap(expr => extractStringFragments(expr, bindings, seen)),
        ];
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
        return [
            ...extractStringFragments(node.left, bindings, seen),
            ...extractStringFragments(node.right, bindings, seen),
        ];
    }
    if (node.type === 'CallExpression') {
        // path.join(...), path.resolve(...)
        return node.arguments.flatMap(arg => extractStringFragments(arg, bindings, seen));
    }
    if (node.type === 'Identifier' && bindings.has(node.name)) {
        return extractStringFragments(bindings.get(node.name), bindings, seen);
    }
    return [];
}

function isReadFileSyncCall(node) {
    if (node.type !== 'CallExpression') { return false; }
    const callee = node.callee;
    if (callee.type === 'Identifier' && callee.name === 'readFileSync') {
        return true;
    }
    if (
        callee.type === 'MemberExpression'
        && !callee.computed
        && callee.property.type === 'Identifier'
        && callee.property.name === 'readFileSync'
    ) {
        return true;
    }
    return false;
}

module.exports = {
    meta: {
        type: 'problem',
        docs: { description: 'Disallow new source-text tests outside the shrinking allowlist' },
        schema: [{
            type: 'object',
            properties: {
                allowlist: { type: 'array', items: { type: 'string' } },
            },
            additionalProperties: false,
        }],
        messages: {
            newSourceTextTest:
                'Do not add new source-text tests that read `src/` via readFileSync. Test behavior by importing and executing the module instead.',
            staleAllowlistEntry:
                'This test no longer reads `src/` via readFileSync. Remove "{{file}}" from scripts/eslint/sourceTextTestAllowlist.json so the allowlist shrinks.',
        },
    },
    create(context) {
        const explicitAllowlist = context.options[0]?.allowlist;
        const allowlist = explicitAllowlist ? new Set(explicitAllowlist) : loadAllowlist();
        const relativePath = path.relative(REPO_ROOT, context.filename).replace(/\\/g, '/');
        const isAllowlisted = allowlist.has(relativePath);

        const bindings = new Map();
        const readCalls = [];

        return {
            VariableDeclarator(node) {
                if (node.id.type === 'Identifier' && node.init) {
                    bindings.set(node.id.name, node.init);
                }
            },
            CallExpression(node) {
                if (isReadFileSyncCall(node) && node.arguments.length >= 1) {
                    readCalls.push(node);
                }
            },
            'Program:exit'(programNode) {
                const srcReadCalls = readCalls.filter(call => {
                    const fragments = extractStringFragments(call.arguments[0], bindings);
                    return fragments.some(isSrcPathSegment);
                });

                if (srcReadCalls.length > 0 && !isAllowlisted) {
                    for (const call of srcReadCalls) {
                        context.report({ node: call, messageId: 'newSourceTextTest' });
                    }
                } else if (srcReadCalls.length === 0 && isAllowlisted) {
                    context.report({
                        node: programNode,
                        messageId: 'staleAllowlistEntry',
                        data: { file: relativePath },
                    });
                }
            },
        };
    },
};
