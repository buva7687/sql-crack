import { parseSql } from '../../../src/webview/sqlParser';
import type { SqlDialect } from '../../../src/webview/types';

const CTES = 'WITH a AS (SELECT id, name FROM src_a), b AS (SELECT id FROM src_b) ';

function lineage(sql: string, dialect: SqlDialect) {
    const result = parseSql(sql, dialect, { allowDialectFallback: false });
    expect(result.error).toBeUndefined();
    return result.columnLineage.map(column => ({
        output: column.outputColumn,
        sources: column.sources.map(source => `${source.table}.${source.column}`),
    }));
}

describe('qualified star exclusions', () => {
    it.each([
        ['Snowflake', 'EXCLUDE'],
        ['Databricks', 'EXCEPT'],
    ] as Array<[SqlDialect, string]>)('removes a qualified column only from its relation in %s', (dialect, keyword) => {
        expect(lineage(`${CTES}SELECT * ${keyword} (a.id) FROM a JOIN b ON a.id = b.id`, dialect)).toEqual([
            { output: 'name', sources: ['a.name'] },
            { output: 'id', sources: ['b.id'] },
        ]);
    });

    it('still removes an unqualified column from every relation', () => {
        expect(lineage(`${CTES}SELECT * EXCLUDE (id) FROM a JOIN b ON a.id = b.id`, 'Snowflake')).toEqual([
            { output: 'name', sources: ['a.name'] },
        ]);
    });

    it('leaves the star unexpanded when the qualifier names no relation in the FROM clause', () => {
        expect(lineage(`${CTES}SELECT * EXCLUDE (zz.id) FROM a JOIN b ON a.id = b.id`, 'Snowflake')
            .map(column => column.output)).toEqual(['*']);
    });
});
