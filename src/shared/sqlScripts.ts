import { maskSqlCommentsPreservingPositions } from './stringUtils';

const SESSION_START = /^\s*(?:BEGIN|DECLARE|EXEC(?:UTE)?|PRINT|USE|COMMIT|ROLLBACK|END)\b/i;
// A CTE, not EXEC ... WITH RECOMPILE or BEGIN TRAN t WITH MARK. A quoted name is masked.
const CTE_START = 'WITH\\s+(?:[\\w@$#]+\\s*)?(?:\\([^()]*\\)\\s*)?AS\\s*\\(';
const DATA_STATEMENT = new RegExp(`(?<![\\w@$#.])(?:(?:SELECT|INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE)\\b|${CTE_START})`, 'i');

/** True when SQL with quoted text and comments masked contains a data or DDL statement. */
export function containsDataStatement(masked: string): boolean {
    return DATA_STATEMENT.test(masked);
}

// Parentheses, CASE, and every word that can end one statement and start the
// next. Session words count only at a line start; data statements and the
// reserved words that close a block also count within a line.
const BOUNDARY = new RegExp([
    '[();]',
    '(?<![\\w@$#.])CASE\\b',
    '^[ \\t]*(?:BEGIN|DECLARE|EXEC(?:UTE)?|PRINT|USE)\\b',
    '(?<![\\w@$#.])(?:COMMIT|ROLLBACK|END)\\b',
    '(?<![\\w@$#.])(?:SELECT\\b|(?:INSERT|UPDATE|DELETE|MERGE)\\s+\\S|TRUNCATE\\s+TABLE\\b|(?:CREATE|ALTER|DROP)\\s+[A-Za-z])',
    '(?<![\\w@$#.])' + CTE_START,
].join('|'), 'gim');

/** T-SQL session statements may precede DML without a semicolon or a line break. */
export function splitSqlServerSessionStatements(sql: string): Array<{ sql: string; start: number; session: boolean }> {
    const lexing = { backslashEscapes: false, bracketIdentifiers: true, hashComments: false };
    const masked = maskSqlCommentsPreservingPositions(sql, { ...lexing, maskQuotedText: true });
    if (!SESSION_START.test(masked)) { return [{ sql, start: 0, session: false }]; }
    const code = maskSqlCommentsPreservingPositions(sql, lexing);
    const spans: Array<{ sql: string; start: number; session: boolean }> = [];
    let start = 0;
    let session = true;
    let depth = 0;
    let cases = 0;
    const emit = (end: number): void => {
        spans.push({ sql: sql.slice(start, end), start, session: session && !containsDataStatement(masked.slice(start, end)) });
    };
    for (const token of masked.matchAll(BOUNDARY)) {
        const word = /[A-Za-z]+|[();]/.exec(token[0])![0].toUpperCase();
        // The pattern for a CTE or DML keyword reads ahead; only its first word matters here.
        const next = token.index + token[0].search(/\S/);
        if (word === '(') { depth++; continue; }
        if (word === ')') { depth = Math.max(0, depth - 1); continue; }
        if (word === ';') {
            if (depth !== 0) { continue; }
            emit(next + 1);
            start = next + 1;
            session = SESSION_START.test(masked.slice(start));
            continue;
        }
        if (word === 'CASE') { cases++; continue; }
        if (word === 'END' && cases > 0) { cases--; continue; }
        const closes = word === 'COMMIT' || word === 'ROLLBACK' || word === 'END';
        if (depth !== 0 || (!session && !closes)) { continue; }
        // A comment before a statement belongs to it.
        if (!code.slice(start, next).trim()) { continue; }
        emit(next);
        start = next;
        session = SESSION_START.test(masked.slice(next));
        // A module body runs to the end of the batch, including its own BEGIN and END.
        if (/^(?:CREATE(?:\s+OR\s+ALTER)?|ALTER)\s+(?:PROC(?:EDURE)?|FUNCTION|TRIGGER)\b/i.test(masked.slice(next))) { break; }
    }
    emit(sql.length);
    return spans;
}

/** Blank session-only spans, retaining source lines and character offsets. */
export function maskSqlServerSessionStatements(sql: string): string {
    // GO is a client batch separator, not part of the SQL grammar.
    const structural = maskSqlCommentsPreservingPositions(sql, { maskQuotedText: true, backslashEscapes: false, hashComments: false });
    const chars = sql.split('');
    let start = 0;
    const batches = [...structural.matchAll(/^[ \t]*GO(?:[ \t]+\d+)?[ \t]*(?:\r?\n|$)/gim)];
    for (const separator of [...batches, { index: sql.length, 0: '' }]) {
        for (const span of splitSqlServerSessionStatements(sql.slice(start, separator.index))) {
            if (!span.session) { continue; }
            for (let index = start + span.start; index < start + span.start + span.sql.length; index++) {
                if (chars[index] !== '\n' && chars[index] !== '\r' && chars[index] !== ';') { chars[index] = ' '; }
            }
        }
        if (separator[0]) {
            for (let index = separator.index; index < separator.index + separator[0].length; index++) {
                if (chars[index] !== '\n' && chars[index] !== '\r') { chars[index] = ' '; }
            }
            chars[separator.index] = ';';
        }
        start = separator.index + separator[0].length;
    }
    return chars.join('');
}
