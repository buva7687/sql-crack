'use strict';

/*
 * Rejects tests that time code with the wall clock. Hosted CI runners differ
 * several-fold in speed, so a millisecond limit that catches a slow algorithm
 * on one machine fails correct code on another.
 *
 * Reported:
 *   - any performance.now() or process.hrtime use (neither has another use in tests)
 *   - subtracting one clock reading from another, directly or through
 *     variables that hold one: `Date.now() - start`, `end - start`. A clock
 *     reading is Date.now(), a zero-argument `new Date()`, or getTime()/valueOf()
 *     on one.
 *   - a closure subtracting an outer variable that is assigned a reading
 *     anywhere in the file, such as a helper written before beforeEach sets it
 *   - calling a helper with a reading where it subtracts that parameter from
 *     one: `const since = start => Date.now() - start; since(t0)`
 * A non-reading write inside a branch, loop, try or callback does not clear a
 * variable's reading, since it might not run.
 * Allowed:
 *   - Date.now() as a timestamp, including `Date.now() - DAY` for fixtures,
 *     `new Date('2024-01-01').getTime()`, and helpers such as
 *     `daysAgo(DAY)` that subtract a non-reading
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

function isNewDateNow(node) {
    return node && node.type === 'NewExpression' && node.callee.type === 'Identifier'
        && node.callee.name === 'Date' && node.arguments.length === 0;
}

/** `x.getTime()` or `x.valueOf()`: returns what `x` holds as a number. */
function numericValueOf(node) {
    return node && node.type === 'CallExpression' && node.arguments.length === 0
        && node.callee.type === 'MemberExpression' && !node.callee.computed
        && node.callee.property.type === 'Identifier'
        && (node.callee.property.name === 'getTime' || node.callee.property.name === 'valueOf')
        ? node.callee.object : undefined;
}

const MAYBE_SKIPPED = new Set([
    'IfStatement', 'ConditionalExpression', 'LogicalExpression', 'SwitchCase',
    'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement',
    'TryStatement', 'CatchClause',
    'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression',
]);

/** Whether `node` might not run every time code in `block` runs. */
function mightBeSkipped(node, block) {
    for (let current = node.parent; current && current !== block; current = current.parent) {
        if (MAYBE_SKIPPED.has(current.type)) { return true; }
    }
    return false;
}

function functionVariable(sourceCode, fn) {
    const id = fn.type === 'FunctionDeclaration' ? fn.id
        : fn.parent?.type === 'VariableDeclarator' && fn.parent.init === fn ? fn.parent.id : undefined;
    return id?.type === 'Identifier' ? findVariable(sourceCode.getScope(fn).upper ?? sourceCode.getScope(fn), id.name) : undefined;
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
        // Variables assigned a reading anywhere, for closures that may run later.
        const everClock = new Set();
        // Subtractions in closures, decided once every write has been seen.
        const closureChecks = [];
        // Helpers that subtract a parameter from a reading, and calls to them.
        const timedParameters = new Map();
        const calls = [];

        const variableFor = node => findVariable(sourceCode.getScope(node), node.name);
        const isClockReading = node => {
            if (!node) { return false; }
            if (isDateNowCall(node) || isNewDateNow(node)) { return true; }
            const inner = numericValueOf(node);
            if (inner) { return isClockReading(inner); }
            return node.type === 'Identifier' && clockVariables.has(variableFor(node));
        };

        function recordWrite(target, value) {
            if (target.type !== 'Identifier') { return; }
            const variable = variableFor(target);
            if (!variable) { return; }
            if (isClockReading(value)) {
                clockVariables.add(variable);
                everClock.add(variable);
            } else if (!mightBeSkipped(target, variable.scope.block)) {
                clockVariables.delete(variable);
            }
        }

        /** The outer variable a closure reads, or undefined. */
        function closureVariable(node) {
            if (node?.type !== 'Identifier') { return undefined; }
            const variable = variableFor(node);
            return variable && variable.scope.variableScope !== sourceCode.getScope(node).variableScope
                ? variable : undefined;
        }

        function parameterOf(node) {
            if (node?.type !== 'Identifier') { return undefined; }
            const def = variableFor(node)?.defs[0];
            if (def?.type !== 'Parameter') { return undefined; }
            const index = def.node.params.findIndex(param => param.type === 'Identifier' && param.name === node.name);
            return index < 0 ? undefined : { fn: def.node, index };
        }

        function checkSubtraction(node) {
            const { left, right } = node;
            if (isClockReading(left) && isClockReading(right)) {
                context.report({ node, messageId: 'timing' });
                return;
            }
            const leftOuter = !isClockReading(left) && closureVariable(left);
            const rightOuter = !isClockReading(right) && closureVariable(right);
            if ((leftOuter || isClockReading(left)) && (rightOuter || isClockReading(right))) {
                closureChecks.push({ node, variables: [leftOuter, rightOuter].filter(Boolean) });
                return;
            }
            const parameter = isClockReading(left) ? parameterOf(right) : undefined;
            if (parameter) {
                const helper = functionVariable(sourceCode, parameter.fn);
                if (helper) {
                    const indices = timedParameters.get(helper) ?? new Set();
                    indices.add(parameter.index);
                    timedParameters.set(helper, indices);
                }
            }
        }

        return {
            CallExpression(node) {
                if (isMember(node.callee, 'performance', 'now')) {
                    context.report({ node, messageId: 'timing' });
                }
                if (node.callee.type === 'Identifier') {
                    const clockArguments = node.arguments.map(isClockReading);
                    if (clockArguments.some(Boolean)) {
                        calls.push({ node, helper: variableFor(node.callee), clockArguments });
                    }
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
                if (node.operator === '-') { checkSubtraction(node); }
            },
            'Program:exit'() {
                for (const { node, variables } of closureChecks) {
                    if (variables.every(variable => everClock.has(variable))) {
                        context.report({ node, messageId: 'timing' });
                    }
                }
                for (const { node, helper, clockArguments } of calls) {
                    const indices = timedParameters.get(helper);
                    if (indices && clockArguments.some((clock, index) => clock && indices.has(index))) {
                        context.report({ node, messageId: 'timing' });
                    }
                }
            },
        };
    },
};
