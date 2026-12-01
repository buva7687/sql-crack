import { getQueryScopeOffsets, visitQueryScopes } from './queryScopes';
import { blankPostgresOnly, dialectSupportsBackslashEscapes, dialectSupportsHashComments, maskSqlCommentsPreservingPositions } from './stringUtils';
import { normalizeDialect } from './dialect';
import { annotateSqlIdentifiers, tokenizeSqlIdentifiers } from './sqlIdentifiers';
import { annotateLambdaParameters } from './lambdaParameters';
import { getSqlServerProcedureBodyStart, maskSqlServerSessionStatements } from './sqlScripts';
import type { Parser } from 'node-sql-parser';

/** Parse escaped T-SQL bracket identifiers through request-local, collision-free names. */
export function astifySql(parser: Pick<Parser, 'astify'>, sql: string, database: string): ReturnType<Parser['astify']> {
    const dialect = normalizeDialect(database);
    const masked = maskSqlCommentsPreservingPositions(sql, {
        maskQuotedText: true,
        backslashEscapes: dialectSupportsBackslashEscapes(dialect),
        bracketIdentifiers: dialect === 'TransactSQL' || dialect === 'SQLite',
        hashComments: dialectSupportsHashComments(dialect),
    });
    if (dialect === 'TransactSQL' && getSqlServerProcedureBodyStart(sql) !== null) {
        // Parse the static body, preserving offsets and the caller's original SQL.
        const body = maskSqlServerSessionStatements(sql).split('');
        const structural = maskSqlCommentsPreservingPositions(body.join(''), { maskQuotedText: true, backslashEscapes: false, hashComments: false });
        let hasCode = false;
        for (let index = 0; index < structural.length; index++) {
            if (structural[index] === ';') {
                // Session-only spans leave empty delimiters that this grammar rejects.
                if (!hasCode) { body[index] = ' '; }
                hasCode = false;
            } else if (/\S/.test(structural[index])) { hasCode = true; }
        }
        return astifySql(parser, body.join(''), database);
    }
    if (dialect === 'TransactSQL' && /^\s*(?:IF|WHILE)\b/i.test(masked)) {
        throw new Error('Procedural control flow requires partial dependency analysis');
    }
    if (dialect === 'PostgreSQL') { sql = blankPostgresOnly(sql); }
    if (/^\s*EXPLAIN\b/i.test(masked)) {
        const query = /\b(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.exec(masked);
        if (query) { sql = ' '.repeat(query.index) + sql.slice(query.index); }
    }
    if (dialect === 'TransactSQL' && /^\s*WITH\b/i.test(masked)) {
        // Move only a top-level WITH ... INSERT header. The grammar accepts
        // INSERT ... WITH ... SELECT, retaining native T-SQL expressions.
        let depth = 0;
        let insertStart = -1;
        for (const token of masked.matchAll(/[()]|\b(?:INSERT|SELECT)\b/gi)) {
            if (token[0] === '(') { depth++; }
            else if (token[0] === ')') { depth--; }
            else if (depth === 0 && token[0].toUpperCase() === 'INSERT') { insertStart = token.index; }
            else if (depth === 0 && insertStart >= 0) {
                return astifySql(parser, sql.slice(insertStart, token.index) + sql.slice(0, insertStart) + sql.slice(token.index), database);
            }
        }
    }
    if (dialect === 'BigQuery') {
        if (/^\s*DELETE\s+FROM\b/i.test(masked)) {
            const match = /^\s*DELETE\s+(FROM)\b/i.exec(masked)!;
            const start = match.index + match[0].lastIndexOf(match[1]);
            sql = sql.slice(0, start) + ' '.repeat(4) + sql.slice(start + 4);
        }
        if (/^\s*UPDATE\b/i.test(masked)) {
            let depth = 0;
            for (const token of masked.matchAll(/[()]|\bFROM\b/gi)) {
                if (token[0] === '(') { depth++; }
                else if (token[0] === ')') { depth--; }
                else if (depth === 0) {
                    const ast = parser.astify(sql, { database }) as any;
                    const source = parser.astify('SELECT * ' + sql.slice(token.index), { database }) as any;
                    ast.from = source.from;
                    return ast;
                }
            }
        }
    }
    if (dialect === 'Trino') {
        try { return parser.astify(sql, { database }); }
        catch (error) {
            if (/\bEXISTS\s*\(/i.test(masked)) { return parser.astify(sql, { database: 'postgresql' }); }
            throw error;
        }
    }
    if (normalizeDialect(database) !== 'TransactSQL' || !sql.includes(']]')) { return parser.astify(sql, { database }); }
    const identifiers = new Map<string, string>();
    const source = sql.toLowerCase();
    let rewritten = '';
    let last = 0;
    let nextId = 0;
    for (const token of tokenizeSqlIdentifiers(sql, 'TransactSQL')) {
        if (!token.quoted || sql[token.offset] !== '[' || !token.value.includes(']')) { continue; }
        const original = `[${token.value.replace(/\]/g, ']]')}]`;
        if (sql.slice(token.offset, token.offset + original.length) !== original) { continue; }
        let placeholder: string;
        do { placeholder = `__sql_crack_bracket_${nextId++}__`; } while (source.includes(placeholder));
        identifiers.set(placeholder, token.value);
        const end = token.offset + original.length;
        rewritten += sql.slice(last, token.offset) + `[${placeholder}]`;
        last = end;
    }
    if (!identifiers.size) { return parser.astify(sql, { database }); }
    const ast = parser.astify(rewritten + sql.slice(last), { database });
    const seen = new Set<object>();
    const restore = (value: any): any => {
        if (typeof value === 'string') {
            // tableList/columnList metadata prefixes identifiers with `::`.
            return identifiers.get(value) ?? value.split('::').map(part => identifiers.get(part) ?? part).join('::');
        }
        if (!value || typeof value !== 'object' || seen.has(value)) { return value; }
        seen.add(value);
        for (const key of Object.keys(value)) { value[key] = restore(value[key]); }
        return value;
    };
    return restore(ast);
}

/** Expose declaration initializer expressions to ordinary SELECT dependency traversal. */
export function getDeclarationQuery(statement: any): any | null {
    if (statement?.type?.toLowerCase() !== 'declare' || !Array.isArray(statement.declare)) { return null; }
    const columns = statement.declare.filter((item: any) => item.definition?.value !== undefined && item.definition.value !== null)
        .map((item: any) => ({ type: 'expr', expr: item.definition.value, as: `${item.at || ''}${item.name}` }));
    return columns.length ? { type: 'select', columns, from: [] } : null;
}

/**
 * Unwrap identifier-like AST nodes produced by node-sql-parser.
 * Handles plain strings and nested shapes such as:
 * - { value: 'col' }
 * - { expr: { value: 'col' } }
 * - { name: [{ value: 'col' }] }
 */
export function unwrapIdentifierValue(value: any): string | undefined {
    if (typeof value === 'string') {
        return value;
    }
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    if (typeof value.value === 'string') {
        return value.value;
    }
    if (typeof value.expr?.value === 'string') {
        return value.expr.value;
    }
    if (typeof value.expr?.expr?.value === 'string') {
        return value.expr.expr.value;
    }
    if (Array.isArray(value.name) && value.name.length > 0) {
        const first = value.name[0];
        if (typeof first?.value === 'string') {
            return first.value;
        }
    }
    return undefined;
}

const JOIN_KEYWORD_ALIAS = /^(?:CROSS|NATURAL)$/i;

/** Restore join semantics and identifier provenance lost by parser grammars. */
export function prepareSqlAst<T>(ast: T, sql: string, dialect: string): T {
    repairJoinKeywordAliases(ast, sql, dialect);
    annotateSqlIdentifiers(ast, sql, dialect);
    annotateLambdaParameters(ast, normalizeDialect(dialect));
    return ast;
}

/**
 * Undo a node-sql-parser misread of `CROSS JOIN` and `NATURAL JOIN`.
 *
 * The PostgreSQL, Snowflake, Redshift, Trino and SQLite grammars read
 * `FROM a CROSS JOIN b` as `a` aliased `CROSS` followed by a plain
 * `INNER JOIN b` with no condition. The source SQL distinguishes these
 * misreads from explicitly quoted aliases.
 * The AST is repaired in place and returned.
 */
export function repairJoinKeywordAliases<T>(ast: T, sql?: string, dialect = 'PostgreSQL'): T {
    const sourceJoins = new Map<number, Array<string | undefined>>();
    if (sql !== undefined) {
        const sourceDialect = normalizeDialect(dialect);
        const masked = maskSqlCommentsPreservingPositions(sql, {
            maskQuotedText: true,
            backslashEscapes: dialectSupportsBackslashEscapes(sourceDialect),
            hashComments: dialectSupportsHashComments(sourceDialect),
            dollarQuotes: sourceDialect !== 'MySQL' && sourceDialect !== 'MariaDB',
        });
        const scopes = getQueryScopeOffsets(masked);
        for (const join of masked.matchAll(/\b(?:(CROSS|NATURAL)\s+(?:(?:LEFT|RIGHT|FULL|INNER|OUTER)\s+)*)?JOIN\b/gi)) {
            const scope = scopes[join.index];
            const joins = sourceJoins.get(scope) ?? [];
            joins.push(join[1]?.toUpperCase());
            sourceJoins.set(scope, joins);
        }
    }
    const repairFrom = (value: any, scope: number): void => {
        if (!Array.isArray(value.from)) { return; }
        const from = value.from;
        let joinIndex = 0;
        for (let i = 0; i + 1 < from.length; i++) {
            const item = from[i];
            const next = from[i + 1];
            if (typeof next?.join !== 'string') { continue; }
            const sourceKeyword = sourceJoins.get(scope)?.[joinIndex++];
            if (typeof item?.as !== 'string' || !JOIN_KEYWORD_ALIAS.test(item.as)) { continue; }
            if (next.on || next.using) { continue; }
            const keyword = item.as.toUpperCase();
            if (sql !== undefined && sourceKeyword !== keyword) { continue; }
            if (keyword === 'CROSS') {
                if (next.join !== 'INNER JOIN') { continue; }
                next.join = 'CROSS JOIN';
            } else {
                next.join = next.join === 'INNER JOIN' ? 'NATURAL JOIN' : `NATURAL ${next.join}`;
            }
            item.as = null;
        }
    };
    if (sql !== undefined) {
        visitQueryScopes(ast, repairFrom);
        return ast;
    }
    const seen = new Set<object>();
    const visit = (value: any): void => {
        if (!value || typeof value !== 'object' || seen.has(value)) { return; }
        seen.add(value);
        if (Array.isArray(value)) { value.forEach(visit); return; }
        repairFrom(value, -1);
        for (const key of Object.keys(value)) { visit(value[key]); }
    };
    visit(ast);
    return ast;
}
