import { readFileSync } from 'fs';
import { join } from 'path';

describe('parsing edge hardening guards', () => {
    it('uses the statement splitter (including SQL Server GO batches) for validation counts', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/parser/validation/validate.ts'), 'utf8');
        expect(source).toContain("import { countSqlStatements, splitTransactSqlBatches } from './splitting';");
        expect(source).toContain('return countSqlStatements(sql, dialect);');
        expect(source).toContain('return splitTransactSqlBatches(sql)');
    });

    it('uses TextEncoder byte counting for validation size limits', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/parser/validation/validate.ts'), 'utf8');
        expect(source).toContain('const utf8Encoder = new TextEncoder();');
        expect(source).toContain('return utf8Encoder.encode(value).byteLength;');
        expect(source).not.toContain('new Blob([sql]).size');
    });

    it('guards expression subquery traversal with a visited WeakSet', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/parser/statements/select.ts'), 'utf8');
        expect(source).toContain('visited: WeakSet<object> = new WeakSet<object>()');
        expect(source).toContain('if (visited.has(expr)) {');
    });

    it('keeps SELECT flow anchoring null-safe when there is no base table', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/parser/statements/select.ts'), 'utf8');
        expect(source).toContain('const baseTableId = tableIds[0] ?? null;');
        expect(source).toContain('let lastOutputId: string | null = baseTableId;');
        expect(source).toContain('let previousId: string | null = lastOutputId ?? baseTableId;');
    });

    it('keeps CASE and window expression variants readable in resolveColumnName', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/parser/statements/select.ts'), 'utf8');
        expect(source).toContain("if (col.type === 'case') { return 'CASE'; }");
        expect(source).toContain("if ((col.type === 'window_func' || col.over) && col.expr) {");
    });

    it('uses exact statement source offsets for batch line ranges', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/sqlParser.ts'), 'utf8');
        expect(source).toContain('for (const { sql: stmt, start: stmtStartOffset } of statements) {');
        expect(source).not.toContain('lineMatchesStatementLine');
        expect(source).not.toContain('lines[i].includes(matchPrefix)');
    });

    it('keeps unicode-aware identifier matching in regex fallback parser', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/parser/dialects/fallback.ts'), 'utf8');
        expect(source).toContain("const identifierPart = '#?[\\\\p{L}\\\\p{N}_$]+';");
        expect(source).toContain("new RegExp(`\\\\bFROM\\\\s+(${qualifiedIdentifier})`, 'giu')");
    });

    it('preserves temp-table identifiers when normalizing SQL for advanced issue detection', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/parser/hints/advancedIssues.ts'), 'utf8');
        expect(source).toContain('escapeRegex');
        expect(source).toContain("import { maskStringsAndComments, stripSqlComments } from '../dialects/preprocessing';");
        expect(source).toContain('const fullNormalizedSql = stripSqlComments(sql).replace(/\\s+/g, \' \').trim();');
    });

    it('masks strings and comments before scanning CTE bodies in advanced issue detection', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/parser/hints/advancedIssues.ts'), 'utf8');
        expect(source).toContain("import { maskStringsAndComments, stripSqlComments } from '../dialects/preprocessing';");
        expect(source).toContain('maskedNormalizedSql ??= maskStringsAndComments(fullNormalizedSql);');
        expect(source).toContain('extractCteBodyScope(fullNormalizedSql, maskedNormalizedSql, cteName, context.dialect)');
        expect(source).toContain('const cteMatch = ctePattern.exec(maskedSql);');
    });

    it('quotes hash temp-table identifiers before AST parsing for Redshift and TransactSQL', () => {
        const source = readFileSync(join(__dirname, '../../../src/webview/parser/dialects/preprocessing.ts'), 'utf8');
        expect(source).toContain("dialect !== 'Redshift' && dialect !== 'TransactSQL'");
        expect(source).toContain('const tempIdentifierRegex = /##?[A-Za-z0-9_]+/g;');
    });
});
