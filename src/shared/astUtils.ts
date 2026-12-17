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
    let masked = maskSqlCommentsPreservingPositions(sql, {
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
    if (dialect === 'TransactSQL') {
        // The grammar has ALTER VIEW but no CREATE VIEW. Both take the same definition.
        const header = /^\s*(CREATE(?:\s+OR\s+ALTER)?\s+)VIEW\b/i.exec(masked);
        if (header) {
            const start = header[0].search(/\S/);
            const end = start + header[1].length;
            const keyword = 'ALTER' + sql.slice(start + 5, end).replace(/[^\r\n]/g, ' ');
            return asCreateView(astifySql(parser, sql.slice(0, start) + keyword + sql.slice(end), database));
        }
        parser = withoutMisreadStatements(parser);
    }
    if (dialect === 'PostgreSQL') { sql = blankPostgresOnly(sql); }
    if (/^\s*EXPLAIN\b/i.test(masked)) {
        const query = /\b(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.exec(masked);
        if (query) {
            const blank = ' '.repeat(query.index);
            sql = blank + sql.slice(query.index);
            masked = blank + masked.slice(query.index);
        }
    }
    if (dialect === 'TransactSQL') { sql = moveInsertBeforeCtes(sql, masked); }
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
                    const updateStmt = Array.isArray(ast) ? ast[0] : ast;
                    const selectStmt = Array.isArray(source) ? source[0] : source;
                    if (updateStmt && selectStmt?.from) {
                        updateStmt.from = selectStmt.from;
                    }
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

/**
 * Rewrite each `WITH ... INSERT ... SELECT` as `INSERT ... WITH ... SELECT`, which
 * the T-SQL grammar accepts. Procedure bodies arrive with several statements, so an
 * INSERT is only ever moved within its own statement.
 */
function moveInsertBeforeCtes(sql: string, masked: string): string {
    let result = sql;
    let depth = 0;
    let start = 0;
    let insertStart = -1;
    let first = '';
    for (const token of masked.matchAll(/[();]|[A-Za-z_@#][\w@$#]*/g)) {
        if (token[0] === '(') { depth++; continue; }
        if (token[0] === ')') { depth--; continue; }
        if (depth !== 0) { continue; }
        if (token[0] === ';') { first = ''; insertStart = -1; continue; }
        const word = token[0].toUpperCase();
        if (!first) { first = word; start = token.index; continue; }
        if (first !== 'WITH' || !/^(?:INSERT|SELECT|UPDATE|DELETE|MERGE)$/.test(word)) { continue; }
        if (word === 'INSERT' && insertStart < 0) { insertStart = token.index; continue; }
        if (word === 'SELECT' && insertStart >= 0) {
            result = result.slice(0, start) + sql.slice(insertStart, token.index) + sql.slice(start, insertStart) + result.slice(token.index);
        }
        // The statement's own verb is known; later keywords cannot belong to its header.
        first = 'DONE';
    }
    return result;
}

/** Report a T-SQL view parsed as ALTER VIEW in the shape other grammars give CREATE VIEW. */
function asCreateView(ast: ReturnType<Parser['astify']>): ReturnType<Parser['astify']> {
    for (const statement of (Array.isArray(ast) ? ast : [ast]) as any[]) {
        if (statement?.type === 'alter' && statement.keyword === 'view') {
            statement.type = 'create';
            const { table: view, ...qualifiers } = statement.view ?? {};
            statement.view = { ...qualifiers, view };
        }
    }
    return ast;
}

/**
 * The T-SQL grammar reads a run of plain words it has no rule for as variable
 * assignments (`WITH c AS ...` becomes `WITH = c`) instead of failing. Reject a
 * statement misread that way when its words include a query, so callers report a
 * partial result rather than an empty one. Permission statements name these
 * keywords without reading data.
 */
function withoutMisreadStatements(parser: Pick<Parser, 'astify'>): Pick<Parser, 'astify'> {
    return {
        astify: (...args) => {
            const ast = parser.astify(...args);
            if (!Array.isArray(ast)) { return ast; }
            // One statement gives a flat list of assignments; several give a list each.
            const entries = ast as any[];
            const statements = entries.some(Array.isArray) ? entries.filter(Array.isArray) : [entries];
            for (const statement of statements) {
                const assignments = statement.filter((item: any) => item?.stmt?.type === 'assign');
                if (!assignments.length || /^(?:GRANT|DENY|REVOKE)$/i.test(assignments[0].stmt.left?.name)) { continue; }
                if (/"(?:name|value|column)":"(?:SELECT|INSERT|UPDATE|DELETE|MERGE)"|"type":"select"/i.test(JSON.stringify(assignments))) {
                    throw new Error('Statement is not supported by the SQL Server grammar');
                }
            }
            return ast;
        },
    };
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
