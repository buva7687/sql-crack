'use strict';

/**
 * Disallows ad-hoc regex SQL comment stripping (e.g. `.replace(/\/\*[\s\S]*?\*\//g, '')`
 * or `.replace(/--[^\n]* /g, '')`) in src/. Regex comment strippers corrupt SQL
 * strings containing `--` or `/*`. Use `maskSqlCommentsPreservingPositions` or
 * `stripSqlComments` from `src/shared/stringUtils.ts` with a DialectProfile instead.
 */

const BLOCK_COMMENT_REGEX = /\\\/\\\*[^|]*\\\*\\\//;
const LINE_COMMENT_REGEX = /--(?:\[\^(?:\\n|\n|\\r\\n|\r\n|\\n\\r|\n\r)\]|\.)\*/;

const MESSAGE = 'Do not strip SQL comments with regex `.replace(...)`; strings containing `--` or `/*` will be corrupted. Use `maskSqlCommentsPreservingPositions` or `stripSqlComments` from `src/shared/stringUtils.ts`.';

function extractRegexPattern(node) {
    if (!node) { return null; }
    if (node.type === 'Literal' && node.regex) {
        return node.regex.pattern;
    }
    if (
        node.type === 'NewExpression'
        && node.callee.type === 'Identifier'
        && node.callee.name === 'RegExp'
        && node.arguments[0]?.type === 'Literal'
        && typeof node.arguments[0].value === 'string'
    ) {
        return node.arguments[0].value;
    }
    return null;
}

module.exports = {
    meta: {
        type: 'problem',
        docs: { description: 'Disallow ad-hoc regex SQL comment stripping in src/' },
        schema: [],
        messages: { regexCommentStrip: MESSAGE },
    },
    create(context) {
        return {
            CallExpression(node) {
                if (
                    node.arguments.length < 2
                    || node.callee.type !== 'MemberExpression'
                    || node.callee.computed
                    || node.callee.property.type !== 'Identifier'
                    || (node.callee.property.name !== 'replace' && node.callee.property.name !== 'replaceAll')
                ) {
                    return;
                }

                const pattern = extractRegexPattern(node.arguments[0]);
                if (!pattern) { return; }

                if (BLOCK_COMMENT_REGEX.test(pattern) || LINE_COMMENT_REGEX.test(pattern)) {
                    context.report({ node, messageId: 'regexCommentStrip' });
                }
            },
        };
    },
};
