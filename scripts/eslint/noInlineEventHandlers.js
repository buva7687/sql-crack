'use strict';

/**
 * Disallows inline HTML event handlers (onclick=, onerror=, etc.) in generated
 * markup under src/. Use data-* attributes with delegated addEventListener
 * handlers instead.
 */

const INLINE_HANDLER_IN_TAG = /<[a-z][^>]*\bon(?:abort|blur|change|click|contextmenu|dblclick|drag|drop|error|focus|input|keydown|keypress|keyup|load|mousedown|mouseenter|mouseleave|mousemove|mouseout|mouseover|mouseup|reset|scroll|select|submit|toggle|wheel)\s*=/i;

const MESSAGE = 'Do not use inline HTML event handlers (e.g. onclick="...") in generated markup. Use data-* attributes with delegated addEventListener handlers instead.';

module.exports = {
    meta: {
        type: 'problem',
        docs: { description: 'Disallow inline HTML event handlers in generated markup' },
        schema: [],
        messages: { inlineHandler: MESSAGE },
    },
    create(context) {
        function checkText(node, text) {
            if (typeof text === 'string' && INLINE_HANDLER_IN_TAG.test(text)) {
                context.report({ node, messageId: 'inlineHandler' });
            }
        }

        return {
            Literal(node) {
                if (typeof node.value === 'string') {
                    checkText(node, node.value);
                }
            },
            TemplateLiteral(node) {
                // Join quasis with a benign placeholder so `<div ${attrs} onclick="...">`
                // and `<button onclick="${fn}">` are both detected.
                const combined = node.quasis.map(q => q.value.raw).join('__EXPR__');
                checkText(node, combined);
            },
        };
    },
};
