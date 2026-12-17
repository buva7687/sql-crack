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

    it('continues to reject direct timers outside the performance gate', async () => {
        const code = 'const elapsed = Date.now() - Date.now();\nperformance.now();\nprocess.hrtime.bigint();';
        expect(await timingLines(code)).toEqual([1, 2, 3]);
        expect(await timingLines(code, 'tests/benchmark/example.test.ts')).toEqual([]);
    });
});
