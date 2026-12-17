'use strict';

/*
 * Rejects tests that time code with the wall clock. Hosted CI runners differ
 * several-fold in speed, so a millisecond limit that catches a slow algorithm
 * on one machine fails correct code on another.
 *
 * Reported:
 *   - any performance.now() or process.hrtime use (neither has another use in tests)
 *   - subtracting one Date.now() reading from another, directly or through
 *     variables that hold one: `Date.now() - start`, `end - start`
 * Allowed:
 *   - Date.now() as a timestamp, including `Date.now() - DAY` for fixtures
 */

const MESSAGE = 'Tests must not time code: CI runner speed varies several-fold. '
    + 'Use growthAt8x or countSqlScans from tests/helpers/workBounds.ts, or move the budget to the perf gate (tests/benchmark).';

function isMember(node, objectName, propertyName) {
    return node && node.type === 'MemberExpression' && !node.computed
        && node.object.type === 'Identifier' && node.object.name === objectName
        && node.property.type === 'Identifier' && node.property.name === propertyName;
}

function isDateNowCall(node) {
    return node && node.type === 'CallExpression' && isMember(node.callee, 'Date', 'now');
}

function findVariable(scope, name) {
    for (let current = scope; current; current = current.upper) {
        const variable = current.set.get(name);
        if (variable) { return variable; }
    }
    return undefined;
}

module.exports = {
    meta: {
        type: 'problem',
        docs: { description: 'Disallow wall-clock timing assertions in tests' },
        schema: [],
        messages: { timing: MESSAGE },
    },
    create(context) {
        const sourceCode = context.sourceCode;
        const clockVariables = new Set();

        const variableFor = node => findVariable(sourceCode.getScope(node), node.name);
        const isClockReading = node => isDateNowCall(node)
            || (node?.type === 'Identifier' && clockVariables.has(variableFor(node)));

        function recordWrite(target, value) {
            if (target.type !== 'Identifier') { return; }
            const variable = variableFor(target);
            if (!variable) { return; }
            if (isClockReading(value)) { clockVariables.add(variable); }
            else { clockVariables.delete(variable); }
        }

        return {
            CallExpression(node) {
                if (isMember(node.callee, 'performance', 'now')) {
                    context.report({ node, messageId: 'timing' });
                }
            },
            MemberExpression(node) {
                if (isMember(node, 'process', 'hrtime')) {
                    context.report({ node, messageId: 'timing' });
                }
            },
            // Visit the right-hand side before replacing the old value (e.g. t = Date.now() - t).
            'VariableDeclarator:exit'(node) {
                if (node.init) { recordWrite(node.id, node.init); }
            },
            'AssignmentExpression:exit'(node) {
                recordWrite(node.left, node.operator === '=' ? node.right : null);
            },
            'UpdateExpression:exit'(node) {
                recordWrite(node.argument, null);
            },
            BinaryExpression(node) {
                if (node.operator === '-' && isClockReading(node.left) && isClockReading(node.right)) {
                    context.report({ node, messageId: 'timing' });
                }
            },
        };
    },
};
