import { Linter } from 'eslint';
import path from 'path';

const tsParser = require('@typescript-eslint/parser');

const noInlineEventHandlers = require('../../scripts/eslint/noInlineEventHandlers');
const noPosixPathSplit = require('../../scripts/eslint/noPosixPathSplit');
const noRegexCommentStrip = require('../../scripts/eslint/noRegexCommentStrip');
const noNewSourceTextTests = require('../../scripts/eslint/noNewSourceTextTests');

function verifyRule(ruleName: string, rule: unknown, code: string, filename: string, options?: unknown[]) {
    const linter = new Linter({ configType: 'flat' });
    return linter.verify(code, [{
        files: ['**/*.ts'],
        languageOptions: { parser: tsParser },
        plugins: { local: { rules: { [ruleName]: rule as never } } },
        rules: {
            [`local/${ruleName}`]: options ? ['error', ...options] : 'error',
        },
    }], filename);
}

describe('local ESLint guard rules', () => {
    describe('no-inline-event-handlers', () => {
        const file = path.resolve('src/workspace/ui/example.ts');

        it('rejects onclick and onerror attributes in strings and template literals', () => {
            expect(verifyRule('no-inline-event-handlers', noInlineEventHandlers, 'const s = `<button onclick="run()">Go</button>`;', file))
                .toHaveLength(1);
            expect(verifyRule('no-inline-event-handlers', noInlineEventHandlers, 'const s = "<img src=x onerror=alert(1)>";', file))
                .toHaveLength(1);
            expect(verifyRule('no-inline-event-handlers', noInlineEventHandlers, 'const s = `<div ${cls} onchange="${fn}"></div>`;', file))
                .toHaveLength(1);
        });

        it('allows delegated data-* attributes and plain prose', () => {
            expect(verifyRule('no-inline-event-handlers', noInlineEventHandlers, 'const s = `<button data-action="run">Go</button>`;', file))
                .toHaveLength(0);
            expect(verifyRule('no-inline-event-handlers', noInlineEventHandlers, 'const note = "never use onclick= in markup";', file))
                .toHaveLength(0);
        });
    });

    describe('no-posix-path-split', () => {
        it('rejects .split("/").pop() with Node guidance in host code', () => {
            const messages = verifyRule('no-posix-path-split', noPosixPathSplit, 'const name = filePath.split("/").pop();', path.resolve('src/extension.ts'));
            expect(messages).toHaveLength(1);
            expect(messages[0].message).toContain('path.basename');
        });

        it('rejects .split("/").pop() with cross-platform regex guidance in browser code', () => {
            const messages = verifyRule('no-posix-path-split', noPosixPathSplit, 'const name = filePath.split("/").pop();', path.resolve('src/webview/index.ts'));
            expect(messages).toHaveLength(1);
            expect(messages[0].message).toContain('split(/[\\\\/]/).pop()');
        });

        it('allows .split(/[\\\\/]/).pop() and path.basename()', () => {
            expect(verifyRule('no-posix-path-split', noPosixPathSplit, 'const name = filePath.split(/[\\\\/]/).pop();', path.resolve('src/webview/index.ts')))
                .toHaveLength(0);
            expect(verifyRule('no-posix-path-split', noPosixPathSplit, 'const name = path.basename(filePath);', path.resolve('src/extension.ts')))
                .toHaveLength(0);
        });
    });

    describe('no-regex-comment-strip', () => {
        const file = path.resolve('src/webview/sqlParser.ts');

        it('rejects block and line comment stripping regexes', () => {
            expect(verifyRule('no-regex-comment-strip', noRegexCommentStrip, 'const s = sql.replace(/\\/\\*[\\s\\S]*?\\*\\//g, "");', file))
                .toHaveLength(1);
            expect(verifyRule('no-regex-comment-strip', noRegexCommentStrip, 'const s = sql.replace(/--[^\\n]*/g, "");', file))
                .toHaveLength(1);
            expect(verifyRule('no-regex-comment-strip', noRegexCommentStrip, 'const s = sql.replace(new RegExp("--[^\\\\n]*", "g"), "");', file))
                .toHaveLength(1);
        });

        it('allows stripping delimiters from an isolated comment block', () => {
            expect(verifyRule('no-regex-comment-strip', noRegexCommentStrip, 'const s = block.replace(/\\/\\*|\\*\\//g, " ");', file))
                .toHaveLength(0);
        });
    });

    describe('no-new-source-text-tests', () => {
        const repoFile = path.resolve('tests/unit/newSourceCheck.test.ts');

        it('rejects a new test file reading src/ via readFileSync', () => {
            const code = 'import { readFileSync } from "fs"; import path from "path"; const src = readFileSync(path.join(__dirname, "../../src/extension.ts"), "utf8");';
            const messages = verifyRule('no-new-source-text-tests', noNewSourceTextTests, code, repoFile, [{ allowlist: [] }]);
            expect(messages).toHaveLength(1);
            expect(messages[0].messageId).toBe('newSourceTextTest');
        });

        it('allows an allowlisted legacy test that still reads src/', () => {
            const code = 'import { readFileSync } from "fs"; const p = "src/extension.ts"; const s = readFileSync(p, "utf8");';
            const messages = verifyRule('no-new-source-text-tests', noNewSourceTextTests, code, repoFile, [{ allowlist: ['tests/unit/newSourceCheck.test.ts'] }]);
            expect(messages).toHaveLength(0);
        });

        it('flags a stale allowlist entry when the test no longer reads src/', () => {
            const code = 'import { readFileSync } from "fs"; const sql = readFileSync("examples/demo.sql", "utf8");';
            const messages = verifyRule('no-new-source-text-tests', noNewSourceTextTests, code, repoFile, [{ allowlist: ['tests/unit/newSourceCheck.test.ts'] }]);
            expect(messages).toHaveLength(1);
            expect(messages[0].messageId).toBe('staleAllowlistEntry');
        });

        it('allows non-allowlisted tests reading fixtures or examples', () => {
            const code = 'import { readFileSync } from "fs"; const sql = readFileSync("examples/demo.sql", "utf8");';
            const messages = verifyRule('no-new-source-text-tests', noNewSourceTextTests, code, repoFile, [{ allowlist: [] }]);
            expect(messages).toHaveLength(0);
        });
    });
});
