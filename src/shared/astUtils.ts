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

/**
 * Undo a node-sql-parser misread of `CROSS JOIN` and `NATURAL JOIN`.
 *
 * The PostgreSQL, Snowflake, Redshift, Trino and SQLite grammars read
 * `FROM a CROSS JOIN b` as `a` aliased `CROSS` followed by a plain
 * `INNER JOIN b` with no condition. Both keywords are reserved, so an
 * alias spelled that way followed by a join with no ON or USING is always
 * this misread. The AST is repaired in place and returned.
 */
export function repairJoinKeywordAliases<T>(ast: T): T {
    const seen = new Set<object>();
    const visit = (value: any): void => {
        if (!value || typeof value !== 'object' || seen.has(value)) { return; }
        seen.add(value);
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (Array.isArray(value.from)) {
            const from = value.from;
            for (let i = 0; i + 1 < from.length; i++) {
                const item = from[i];
                const next = from[i + 1];
                if (typeof item?.as !== 'string' || !JOIN_KEYWORD_ALIAS.test(item.as)) { continue; }
                if (typeof next?.join !== 'string' || next.on || next.using) { continue; }
                const keyword = item.as.toUpperCase();
                if (keyword === 'CROSS') {
                    if (next.join !== 'INNER JOIN') { continue; }
                    next.join = 'CROSS JOIN';
                } else {
                    next.join = next.join === 'INNER JOIN' ? 'NATURAL JOIN' : `NATURAL ${next.join}`;
                }
                item.as = null;
            }
        }
        for (const key of Object.keys(value)) { visit(value[key]); }
    };
    visit(ast);
    return ast;
}
