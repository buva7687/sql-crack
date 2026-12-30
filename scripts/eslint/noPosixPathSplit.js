'use strict';

/**
 * Disallows `.split('/').pop()` for extracting basenames, which breaks on
 * Windows backslash paths. Use `path.basename()` in Node code or
 * `.split(/[\\/]/).pop()` in browser/webview code.
 */

const path = require('path');

module.exports = {
    meta: {
        type: 'problem',
        docs: { description: "Disallow .split('/').pop() path basename extraction" },
        schema: [],
        messages: {
            nodePosixSplit: "Do not use `.split('/').pop()` for file paths; it breaks on Windows. Use `path.basename()` instead.",
            browserPosixSplit: "Do not use `.split('/').pop()` for file paths; it breaks on Windows. Use `.split(/[\\\\/]/).pop()` instead.",
        },
    },
    create(context) {
        const filename = context.filename.split(path.sep).join('/');
        const isBrowser = filename.includes('/src/webview/') || filename.includes('/src/workspace/ui/scripts/');

        return {
            CallExpression(node) {
                if (
                    node.arguments.length !== 0
                    || node.callee.type !== 'MemberExpression'
                    || node.callee.computed
                    || node.callee.property.type !== 'Identifier'
                    || node.callee.property.name !== 'pop'
                ) {
                    return;
                }

                const splitCall = node.callee.object;
                if (
                    splitCall.type !== 'CallExpression'
                    || splitCall.arguments.length !== 1
                    || splitCall.callee.type !== 'MemberExpression'
                    || splitCall.callee.computed
                    || splitCall.callee.property.type !== 'Identifier'
                    || splitCall.callee.property.name !== 'split'
                ) {
                    return;
                }

                const sepArg = splitCall.arguments[0];
                if (sepArg.type === 'Literal' && sepArg.value === '/') {
                    context.report({
                        node,
                        messageId: isBrowser ? 'browserPosixSplit' : 'nodePosixSplit',
                    });
                }
            },
        };
    },
};
