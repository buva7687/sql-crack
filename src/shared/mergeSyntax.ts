const DML_KEYWORD = /\b(?:SELECT|INSERT|UPDATE|DELETE|MERGE)\b/gi;

export function sqlParenthesisDepths(masked: string): number[] {
    const depths: number[] = new Array(masked.length);
    let depth = 0;
    for (let i = 0; i < masked.length; i++) {
        if (masked[i] === ')') { depth = Math.max(0, depth - 1); }
        depths[i] = depth;
        if (masked[i] === '(') { depth++; }
    }
    return depths;
}

/** Find the MERGE keyword in a statement with quoted text and comments masked. */
export function findMergeStart(masked: string): number | null {
    const leading = /^\s*/.exec(masked)![0].length;
    if (/^\s*MERGE\b/i.test(masked)) { return leading; }
    if (!/^\s*WITH\b/i.test(masked) || !/\bMERGE\b/i.test(masked)) { return null; }
    // The first top-level DML keyword after the CTE list must be MERGE.
    const depths = sqlParenthesisDepths(masked);
    for (const keyword of masked.matchAll(DML_KEYWORD)) {
        if (depths[keyword.index] === 0) {
            return keyword[0].toUpperCase() === 'MERGE' ? keyword.index : null;
        }
    }
    return null;
}
