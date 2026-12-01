/**
 * Minimal HTML tag reader for asserting that untrusted text stayed text.
 *
 * Substring checks such as `not.toContain('onerror=')` both miss attribute
 * break-outs and flag payload text that was escaped correctly, so read the
 * markup the way a browser does: quoted attribute values end only at their
 * own quote character.
 */

export interface ParsedTag {
    name: string;
    attributes: Array<{ name: string; value: string }>;
}

export function readTags(html: string): ParsedTag[] {
    const tags: ParsedTag[] = [];
    for (let i = 0; i < html.length; i++) {
        if (html[i] !== '<' || !/[a-z]/i.test(html[i + 1] ?? '')) { continue; }
        let pos = i + 1;
        const nameStart = pos;
        while (pos < html.length && !/[\s/>]/.test(html[pos])) { pos++; }
        const tag: ParsedTag = { name: html.slice(nameStart, pos).toLowerCase(), attributes: [] };
        while (pos < html.length && html[pos] !== '>') {
            if (/[\s/]/.test(html[pos])) { pos++; continue; }
            const attrStart = pos;
            while (pos < html.length && !/[\s=>/]/.test(html[pos])) { pos++; }
            const name = html.slice(attrStart, pos).toLowerCase();
            let value = '';
            while (/\s/.test(html[pos] ?? '')) { pos++; }
            if (html[pos] === '=') {
                pos++;
                while (/\s/.test(html[pos] ?? '')) { pos++; }
                const quote = html[pos];
                if (quote === '"' || quote === "'") {
                    const end = html.indexOf(quote, pos + 1);
                    value = html.slice(pos + 1, end < 0 ? html.length : end);
                    pos = end < 0 ? html.length : end + 1;
                } else {
                    const valueStart = pos;
                    while (pos < html.length && !/[\s>]/.test(html[pos])) { pos++; }
                    value = html.slice(valueStart, pos);
                }
            }
            if (name) { tag.attributes.push({ name, value }); }
        }
        tags.push(tag);
        i = pos;
    }
    return tags;
}

/** Names that break out of text, double-quoted and single-quoted contexts. */
export const HOSTILE_NAMES = [
    '<pwned-text>',
    '"><pwned-dq onload=1>',
    "'><pwned-sq onload=1>",
    '" onpwned="1',
    "' onpwned='1",
    '</script><pwned-script>',
    '--><pwned-comment>',
];

/** Elements or event handlers that can only exist if a hostile name became markup. */
export function findInjectedMarkup(html: string): string[] {
    return readTags(html).flatMap(tag => [
        ...(tag.name.startsWith('pwned') ? [`<${tag.name}>`] : []),
        ...tag.attributes.filter(attr => attr.name.startsWith('on')).map(attr => `<${tag.name} ${attr.name}>`),
    ]);
}
