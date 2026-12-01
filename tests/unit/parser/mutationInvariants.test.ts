import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { parseSqlBatch, splitSqlStatements } from '../../../src/webview/sqlParser';
import { ReferenceExtractor } from '../../../src/workspace/extraction/referenceExtractor';
import { SchemaExtractor } from '../../../src/workspace/extraction/schemaExtractor';
import type { FlowNode, SqlDialect } from '../../../src/webview/types';

// Users spend most of their time on SQL that is half typed. Damage the example
// statements in repeatable ways and check what must hold for any input: no
// throw, a drawable graph, and no internal value leaking into visible text.

const DIALECTS: SqlDialect[] = ['MySQL', 'PostgreSQL', 'TransactSQL', 'MariaDB', 'SQLite', 'Snowflake', 'BigQuery', 'Hive', 'Redshift', 'Athena', 'Trino', 'Oracle', 'Teradata', 'Databricks'];
const JUNK = ['\'', '"', '`', '[', ']', '(', ')', ';', '--', '/*', '*/', '\\', '$$', '{{', '}}', '{%', ' AS ', ',,', '::', '->', '@v1', 'é', '\u0000', '😀', '#', '<=>'];
const ITERATIONS = 700;

function createRandom(seed: number): (limit: number) => number {
    return limit => {
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % limit;
    };
}

function loadStatements(): string[] {
    const root = join(__dirname, '../../../examples');
    // Top level only: examples/sample_queries is not checked in.
    return readdirSync(root)
        .filter(file => file.endsWith('.sql'))
        .sort()
        .flatMap(file => splitSqlStatements(readFileSync(join(root, file), 'utf8')))
        .filter(sql => sql.trim().length > 0 && sql.length < 2500);
}

function damage(sql: string, random: (limit: number) => number): string {
    const at = random(sql.length);
    switch (random(4)) {
        case 0: return sql;
        case 1: return sql.slice(0, at) + JUNK[random(JUNK.length)] + sql.slice(at);
        case 2: return sql.slice(0, at) + sql.slice(at + 1 + random(20));
        default: {
            const words = sql.split(/\b/);
            const a = random(words.length);
            const b = random(words.length);
            [words[a], words[b]] = [words[b], words[a]];
            return words.join('');
        }
    }
}

const leaks = (text: string, sql: string): boolean =>
    /\[object |\bundefined\b|\bNaN\b/.test(text) && !/\[object |undefined|NaN/i.test(sql);

function flowProblems(sql: string, dialect: SqlDialect): { problems: string[]; nodes: number } {
    const problems: string[] = [];
    let count = 0;
    for (const query of parseSqlBatch(sql, dialect).queries) {
        const ids = new Set<string>();
        const visit = (nodes: FlowNode[]): void => {
            for (const node of nodes) {
                count++;
                if (ids.has(node.id)) { problems.push(`duplicate id ${node.id}`); }
                ids.add(node.id);
                if (leaks(`${node.label} ${node.description ?? ''} ${(node.details ?? []).join(' ')}`, sql)) { problems.push(`text of ${node.type}`); }
                visit(node.children ?? []);
            }
        };
        visit(query.nodes);
        for (const node of query.nodes) {
            if (![node.x, node.y, node.width, node.height].every(Number.isFinite)) { problems.push(`position of ${node.id}`); }
        }
        for (const edge of query.edges) {
            if (!ids.has(edge.source) || !ids.has(edge.target)) { problems.push(`dangling edge ${edge.source}->${edge.target}`); }
        }
        for (const hint of query.hints) {
            if (leaks(`${hint.message} ${hint.suggestion ?? ''}`, sql)) { problems.push(`hint ${hint.message}`); }
        }
        for (const name of query.tableUsage.keys()) {
            if (leaks(name, sql)) { problems.push(`table usage ${name}`); }
        }
    }
    return { problems, nodes: count };
}

function workspaceProblems(sql: string, dialect: SqlDialect): { problems: string[]; references: number } {
    const problems: string[] = [];
    const { references } = new ReferenceExtractor().extractReferencesWithStatus(sql, 'f.sql', dialect);
    const { definitions } = new SchemaExtractor().extractDefinitionsWithStatus(sql, 'f.sql', dialect);
    const lines = sql.split('\n').length;
    for (const ref of references) {
        if (typeof ref.tableName !== 'string' || !ref.tableName || leaks(ref.tableName, sql)) { problems.push(`reference ${JSON.stringify(ref.tableName)}`); }
        if (!(ref.lineNumber >= 1 && ref.lineNumber <= lines)) { problems.push(`line ${ref.lineNumber} of ${lines}`); }
        for (const column of ref.columns ?? []) {
            if (typeof column.columnName !== 'string') { problems.push('reference column'); }
        }
    }
    for (const definition of definitions) {
        if (typeof definition.name !== 'string' || !definition.name) { problems.push('definition name'); }
        for (const column of definition.columns) {
            if (typeof column.name !== 'string') { problems.push('definition column'); }
        }
    }
    return { problems, references: references.length };
}

describe('parser invariants on damaged SQL', () => {
    const statements = loadStatements();

    it.each([1, 2, 3])('hold for seed %i', seed => {
        const random = createRandom(seed);
        const failures: Array<{ dialect: SqlDialect; sql: string; problems: string[] }> = [];
        let nodes = 0;
        let references = 0;
        for (let i = 0; i < ITERATIONS; i++) {
            const sql = damage(statements[random(statements.length)], random);
            const dialect = DIALECTS[random(DIALECTS.length)];
            try {
                const flow = flowProblems(sql, dialect);
                const workspace = workspaceProblems(sql, dialect);
                nodes += flow.nodes;
                references += workspace.references;
                const problems = [...flow.problems, ...workspace.problems];
                if (problems.length > 0) { failures.push({ dialect, sql, problems }); }
            } catch (error) {
                failures.push({ dialect, sql, problems: [`threw ${String(error)}`] });
            }
        }
        expect(failures).toEqual([]);
        // The corpus really was parsed, not skipped.
        expect(statements.length).toBeGreaterThan(300);
        expect(nodes).toBeGreaterThan(ITERATIONS * 2);
        expect(references).toBeGreaterThan(ITERATIONS);
    }, 60_000);

    it('is able to fail', () => {
        expect(leaks('WHERE [object Object]', 'SELECT 1')).toBe(true);
        expect(leaks('undefined', 'SELECT undefined FROM t')).toBe(false);
    });
});
