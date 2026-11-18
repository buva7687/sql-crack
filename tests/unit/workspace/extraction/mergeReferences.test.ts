import { ReferenceExtractor } from '../../../../src/workspace/extraction/referenceExtractor';
import { buildMergeSourceQuery, splitMergeStatement } from '../../../../src/workspace/extraction/mergeStatement';
import type { SqlDialect } from '../../../../src/webview/types';

const DIALECTS: SqlDialect[] = ['Snowflake', 'TransactSQL', 'Oracle', 'BigQuery', 'PostgreSQL', 'Databricks', 'MySQL'];

function summarize(sql: string, dialect: SqlDialect) {
    const result = new ReferenceExtractor().extractReferencesWithStatus(sql, 'merge.sql', dialect);
    return {
        warnings: result.warnings,
        refs: result.references.map(ref => `${ref.referenceType}:${ref.tableName}`).sort(),
        references: result.references,
    };
}

describe('Workspace MERGE references', () => {
    it.each(DIALECTS)('reads a named source without a fallback warning in %s', dialect => {
        const { warnings, refs, references } = summarize(
            'MERGE INTO tgt t USING src s ON t.id = s.id WHEN MATCHED THEN UPDATE SET v = s.v WHEN NOT MATCHED THEN INSERT (id, v) VALUES (s.id, s.v);',
            dialect
        );
        expect(warnings).toEqual([]);
        expect(refs).toEqual(['merge:tgt', 'select:src']);
        expect(references.find(ref => ref.tableName === 'src')?.context).toBe('MERGE USING');
    });

    it.each(DIALECTS)('reads tables inside a subquery source in %s', dialect => {
        const { warnings, refs } = summarize(
            'MERGE INTO tgt t USING (SELECT a.id, b.v FROM src1 a JOIN src2 b ON a.id = b.id) s ON t.id = s.id WHEN MATCHED THEN UPDATE SET v = s.v;',
            dialect
        );
        expect(warnings).toEqual([]);
        expect(refs).toEqual(['join:src2', 'merge:tgt', 'select:src1']);
    });

    it.each(DIALECTS)('does not list a CTE source as a table in %s', dialect => {
        const { warnings, refs } = summarize(
            'WITH cte AS (SELECT id, v FROM raw_tbl) MERGE INTO tgt t USING cte s ON t.id = s.id WHEN MATCHED THEN UPDATE SET v = s.v;',
            dialect
        );
        expect(warnings).toEqual([]);
        expect(refs).toEqual(['merge:tgt', 'select:raw_tbl']);
    });

    it.each(DIALECTS)('reads subqueries in WHEN conditions in %s', dialect => {
        const { refs } = summarize(
            'MERGE INTO tgt t USING src s ON t.id = s.id WHEN MATCHED AND s.id IN (SELECT id FROM blocked) THEN DELETE;',
            dialect
        );
        expect(refs).toEqual(['merge:tgt', 'select:blocked', 'select:src']);
    });

    it('is not hidden by comments before the statement or after the source', () => {
        const sql = `-- Load the latest shipments
-- into inventory
MERGE INTO inventory AS tgt
USING warehouse_shipments AS src -- staged nightly
ON tgt.sku = src.sku
WHEN MATCHED AND src.sku IN (SELECT sku FROM recalled) -- skip recalls
THEN DELETE;`;
        const { warnings, references } = summarize(sql, 'Snowflake');
        expect(warnings).toEqual([]);
        expect(references.map(ref => `${ref.referenceType}:${ref.tableName}@${ref.lineNumber}`).sort()).toEqual([
            'merge:inventory@3',
            'select:recalled@6',
            'select:warehouse_shipments@4',
        ]);
    });

    it('keeps the target and source when the source does not parse as a SELECT', () => {
        const { refs } = summarize(
            'MERGE INTO tgt t USING src s WITH (NOLOCK, BOGUS(((x ON t.id = s.id WHEN MATCHED THEN DELETE;',
            'PostgreSQL'
        );
        expect(refs).toEqual(expect.arrayContaining(['merge:tgt', 'select:src']));
    });

    it('scopes each MERGE in a file to its own statement', () => {
        const { references } = summarize(
            'MERGE INTO a USING s1 ON a.id = s1.id WHEN MATCHED THEN DELETE;\nMERGE INTO b USING s2 ON b.id = s2.id WHEN MATCHED THEN DELETE;',
            'Snowflake'
        );
        expect(references.map(ref => `${ref.statementIndex}:${ref.referenceType}:${ref.tableName}`).sort()).toEqual([
            '0:merge:a', '0:select:s1', '1:merge:b', '1:select:s2',
        ]);
    });
});

describe('splitMergeStatement', () => {
    it('ignores statements that are not MERGE', () => {
        expect(splitMergeStatement('SELECT * FROM a JOIN b USING (id)')).toBeNull();
        expect(splitMergeStatement('WITH m AS (SELECT 1) SELECT * FROM m')).toBeNull();
        expect(splitMergeStatement('WITH m AS (MERGE INTO x USING y ON 1 = 1) SELECT 1')).toBeNull();
    });

    it('builds a SELECT over the CTEs, source and subqueries', () => {
        const sql = 'WITH c AS (SELECT * FROM r) MERGE INTO t USING (SELECT * FROM c) s ON (t.id = s.id) WHEN MATCHED AND EXISTS (SELECT 1 FROM x) THEN DELETE';
        const parts = splitMergeStatement(sql)!;
        expect(parts.sourceIsQuery).toBe(true);
        expect(buildMergeSourceQuery(sql, parts)).toBe(
            'WITH c AS (SELECT * FROM r)\nSELECT 1 FROM (SELECT * FROM c) s\nWHERE EXISTS (SELECT 1 FROM x)'
        );
    });
});
