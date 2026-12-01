import { maskSqlCommentsPreservingPositions } from './stringUtils';

/** T-SQL session statements may precede DML without a semicolon. */
export function splitSqlServerSessionStatements(sql: string): Array<{ sql: string; start: number; session: boolean }> {
    const masked = maskSqlCommentsPreservingPositions(sql, {
        maskQuotedText: true, backslashEscapes: false, bracketIdentifiers: true, hashComments: false,
    });
    const sessionStart = /^\s*(?:BEGIN\b|DECLARE\b|EXEC(?:UTE)?\b|PRINT\b|USE\b|COMMIT\b|ROLLBACK\b|END\b)/i;
    if (!sessionStart.test(masked)) { return [{ sql, start: 0, session: false }]; }
    const spans: Array<{ sql: string; start: number; session: boolean }> = [];
    let start = 0;
    let session = true;
    let depth = 0;
    let cases = 0;
    const emit = (end: number): void => {
        const code = masked.slice(start, end);
        spans.push({ sql: sql.slice(start, end), start, session: session && !/(?<![\w@$#.])(?:SELECT|WITH|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(code) });
    };
    for (const token of masked.matchAll(/[();]|\bCASE\b|^[ \t]*(?:BEGIN|DECLARE|EXEC(?:UTE)?|PRINT|USE|COMMIT|ROLLBACK|END|SELECT|WITH|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/gim)) {
        const word = token[0].trim().toUpperCase();
        if (word === '(') { depth++; continue; }
        if (word === ')') { depth--; continue; }
        if (word === ';' && depth === 0) {
            emit(token.index + 1);
            start = token.index + 1;
            session = sessionStart.test(masked.slice(start));
            continue;
        }
        if (word === 'CASE') { cases++; continue; }
        if (word === 'END' && cases > 0) { cases--; continue; }
        if (depth !== 0 || token.index === 0 || (!session && !/^(?:COMMIT|ROLLBACK|END)$/.test(word))) { continue; }
        const next = token.index + token[0].length - word.length;
        if (!sql.slice(start, next).trim()) { continue; }
        emit(next);
        start = next;
        session = sessionStart.test(masked.slice(next));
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
