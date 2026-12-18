import { ESLint } from 'eslint';
import { createRequire } from 'module';
import { join } from 'path';

describe('local/no-wall-clock-timing', () => {
    const root = join(__dirname, '../..');
    const eslint = new ESLint({
        cwd: root,
        overrideConfigFile: true,
        overrideConfig: createRequire(__filename)(join(root, 'eslint.config.js')),
    });

    async function timingLines(code: string, filePath = 'tests/unit/example.test.ts') {
        const [result] = await eslint.lintText(code, { filePath });
        expect(result.fatalErrorCount).toBe(0);
        return result.messages.filter(message => message.ruleId === 'local/no-wall-clock-timing')
            .map(message => message.line);
    }

    it('tracks assignments at the point of subtraction and preserves copied readings', async () => {
        expect(await timingLines([
            'let offset = 86400000;',
            'const yesterday = Date.now() - offset;',
            'offset = Date.now();',
            'const saved = offset;',
            'const elapsed = Date.now() - offset;',
            'offset = 1000;',
            'const earlier = Date.now() - offset;',
            'const total = Date.now() - saved;',
        ].join('\n'))).toEqual([5, 8]);
    });

    it('follows assigned aliases and checks the old value before overwriting it', async () => {
        expect(await timingLines([
            'const start = Date.now();',
            'let copy;',
            'copy = start;',
            'const end = Date.now();',
            'copy = end - copy;',
            'const fixture = Date.now() - copy;',
        ].join('\n'))).toEqual([5]);
    });

    it('distinguishes shadowed names and derived fixture dates from readings', async () => {
        expect(await timingLines([
            'const start = Date.now();',
            '{ const start = 1000; const fixture = Date.now() - start; }',
            'const DAY = 86400000;',
            'const yesterday = Date.now() - DAY;',
            'const age = Date.now() - yesterday;',
            'const elapsed = Date.now() - start;',
        ].join('\n'))).toEqual([6]);
    });

    it('reports a helper that subtracts a parameter when it is called with a reading', async () => {
        expect(await timingLines([
            'const elapsedSince = (start: number) => Date.now() - start;',
            'function since(label: string, start: number) { return Date.now() - start; }',
            'const t0 = Date.now();',
            'elapsedSince(t0);',
            'since("parse", Date.now());',
            'const DAY = 86400000;',
            'const daysAgo = (ms: number) => Date.now() - ms;',
            'daysAgo(DAY);',
            'since(t0, DAY);',
        ].join('\n'))).toEqual([4, 5]);
    });

    it('reports a closure written before beforeEach assigns its start reading', async () => {
        expect(await timingLines([
            'let start = 0;',
            'let offset = 1000;',
            'const elapsed = () => Date.now() - start;',
            'const fixture = () => Date.now() - offset;',
            'beforeEach(() => { start = Date.now(); });',
        ].join('\n'))).toEqual([3]);
    });

    it('keeps a reading when a branch may overwrite it', async () => {
        expect(await timingLines([
            'let start = Date.now();',
            'if (process.env.CI) { start = 0; }',
            'const elapsed = Date.now() - start;',
            'let stamp = Date.now();',
            'stamp = 0;',
            'const fixture = Date.now() - stamp;',
        ].join('\n'))).toEqual([3]);
    });

    it('treats new Date() and its getTime()/valueOf() as readings, but not fixed dates', async () => {
        expect(await timingLines([
            'const start = new Date().getTime();',
            'const elapsed = new Date().getTime() - start;',
            'const began = new Date();',
            'const took = Date.now() - began.valueOf();',
            'const objectDiff = new Date() - began;',
            'const epoch = new Date("2024-01-01").getTime();',
            'const age = Date.now() - epoch;',
            'const fixed = new Date(2024, 0, 1).getTime() - new Date(2023, 0, 1).getTime();',
        ].join('\n'))).toEqual([2, 4, 5]);
    });

    it('continues to reject direct timers outside the performance gate', async () => {
        const code = 'const elapsed = Date.now() - Date.now();\nperformance.now();\nprocess.hrtime.bigint();';
        expect(await timingLines(code)).toEqual([1, 2, 3]);
        expect(await timingLines(code, 'tests/benchmark/example.test.ts')).toEqual([]);
    });
});
