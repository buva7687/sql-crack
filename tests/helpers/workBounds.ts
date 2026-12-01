import * as sqlIdentifiers from '../../src/shared/sqlIdentifiers';
import * as stringUtils from '../../src/shared/stringUtils';

/*
 * Performance regressions are checked by work done, not elapsed time: hosted CI
 * runners differ several-fold in speed, so a limit in milliseconds that catches
 * a slow algorithm on one fails correct code on another.
 */

/** Characters scanned by each whole-SQL pass during `run`, as multiples of the SQL length. */
export function countSqlScans(sql: string, run: () => void): { mask: number; relations: number; tokenize: number } {
    const spies = {
        mask: jest.spyOn(stringUtils, 'maskSqlCommentsPreservingPositions'),
        relations: jest.spyOn(sqlIdentifiers, 'getSqlRelationIdentifiers'),
        tokenize: jest.spyOn(sqlIdentifiers, 'tokenizeSqlIdentifiers'),
    };
    try {
        run();
        const scans = (spy: { mock: { calls: unknown[][] } }) =>
            spy.mock.calls.reduce((total, call) => total + String(call[0]).length, 0) / sql.length;
        // A refactor that bypasses the spies must not turn the bounds into no-ops.
        expect(spies.mask).toHaveBeenCalled();
        expect(spies.relations).toHaveBeenCalled();
        return { mask: scans(spies.mask), relations: scans(spies.relations), tokenize: scans(spies.tokenize) };
    } finally {
        Object.values(spies).forEach(spy => spy.mockRestore());
    }
}

/**
 * How many times longer `run` takes on input 8 times larger: about 8 when linear,
 * about 64 when quadratic. Both sizes run interleaved in this process, so a slow
 * or busy machine slows them together. The fastest samples and the lowest of a
 * few attempts are used because interference only ever adds time.
 */
export function growthAt8x<T>(size: number, makeInput: (size: number) => T, run: (input: T) => unknown): number {
    const small = makeInput(size);
    const large = makeInput(size * 8);
    const time = (input: T) => {
        const start = performance.now();
        run(input);
        return performance.now() - start;
    };
    for (let i = 0; i < 5; i++) { run(small); }

    let growth = Infinity;
    for (let attempt = 0; attempt < 3 && growth >= LINEAR_GROWTH_LIMIT; attempt++) {
        let fastestSmall = Infinity;
        let fastestLarge = Infinity;
        for (let sample = 0; sample < 3; sample++) {
            for (let i = 0; i < 4; i++) { fastestSmall = Math.min(fastestSmall, time(small)); }
            fastestLarge = Math.min(fastestLarge, time(large));
        }
        growth = Math.min(growth, fastestLarge / fastestSmall);
    }
    return growth;
}

/** Midpoint (on a log scale) between linear and quadratic growth at 8x. */
export const LINEAR_GROWTH_LIMIT = 24;
