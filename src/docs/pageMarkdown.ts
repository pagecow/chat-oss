// Docs "Copy page" — converts the RENDERED article DOM into clean markdown,
// so every page can be pasted into an AI conversation without maintaining a
// second copy of the content. The JSX stays the single source; this walks
// whatever it rendered.

const inlineText = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (!(node instanceof Element)) return '';
    const tag = node.tagName;
    if (tag === 'CODE') return '`' + (node.textContent ?? '') + '`';
    if (tag === 'STRONG' || tag === 'B') return '**' + childrenInline(node) + '**';
    if (tag === 'EM' || tag === 'I') return '*' + childrenInline(node) + '*';
    if (tag === 'BR') return '\n';
    // Inline doc links are buttons — keep just their text.
    return childrenInline(node);
};

const childrenInline = (el: Element): string => [...el.childNodes].map(inlineText).join('');

const tableToMarkdown = (table: Element): string => {
    const rows = [...table.querySelectorAll('tr')].map((tr) =>
        [...tr.children].map((cell) => childrenInline(cell).replace(/\s+/g, ' ').trim()),
    );
    if (rows.length === 0) return '';
    const [head, ...body] = rows;
    const lines = [
        `| ${head.join(' | ')} |`,
        `| ${head.map(() => '---').join(' | ')} |`,
        ...body.map((cells) => `| ${cells.join(' | ')} |`),
    ];
    return lines.join('\n');
};

const blockToMarkdown = (el: Element): string => {
    const tag = el.tagName;
    const cls = el.classList;

    if (tag === 'H1') return `# ${childrenInline(el).trim()}`;
    if (tag === 'H2') return `## ${childrenInline(el).trim()}`;
    if (tag === 'H3') return `### ${childrenInline(el).trim()}`;
    if (tag === 'P') {
        const text = childrenInline(el).replace(/\s+/g, ' ').trim();
        return text;
    }
    if (tag === 'PRE') {
        const label = el.closest('.docs-codeblock')?.querySelector('.docs-codefile')?.textContent?.trim();
        return '```' + (label ? `\n// ${label}` : '') + '\n' + (el.textContent ?? '').replace(/\n$/, '') + '\n```';
    }
    if (tag === 'UL' || tag === 'OL') {
        return [...el.children]
            .map((li, i) => {
                // Nested lists inside a step render inline after the item text.
                const marker = tag === 'OL' ? `${i + 1}.` : '-';
                const nested = [...li.children].filter((c) => c.tagName === 'UL' || c.tagName === 'OL' || c.tagName === 'PRE');
                const own = childrenInline(li).replace(/\s+/g, ' ').trim();
                const nestedMd = nested.map((n) => blockToMarkdown(n).split('\n').map((l) => `  ${l}`).join('\n'));
                return [`${marker} ${own}`, ...nestedMd].join('\n');
            })
            .join('\n');
    }
    if (tag === 'TABLE') return tableToMarkdown(el);
    if (cls.contains('docs-codeblock')) {
        const pre = el.querySelector('pre');
        return pre ? blockToMarkdown(pre) : '';
    }
    if (cls.contains('docs-card')) {
        return childrenInline(el)
            .replace(/\s+/g, ' ')
            .trim()
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n');
    }
    if (cls.contains('docs-method')) {
        const sig = el.querySelector('.docs-sig')?.textContent?.trim() ?? '';
        const body = el.querySelector('.docs-method-body');
        return `- \`${sig}\`` + (body ? `\n  ${childrenInline(body).replace(/\s+/g, ' ').trim()}` : '');
    }
    if (cls.contains('docs-flow')) {
        return [...el.querySelectorAll('.docs-flow-step')]
            .map((step, i) => {
                const title = step.querySelector('.docs-flow-title')?.textContent?.trim() ?? '';
                const body = step.querySelector('.docs-flow-body');
                return `${i + 1}. **${title}** — ${body ? childrenInline(body).replace(/\s+/g, ' ').trim() : ''}`;
            })
            .join('\n');
    }
    if (cls.contains('docs-columns')) {
        return [...el.querySelectorAll('.docs-column')]
            .map((col) => {
                const title = col.querySelector('.docs-column-title')?.textContent?.trim() ?? '';
                const body = col.querySelector('.docs-column-body');
                return `- **${title}** — ${body ? childrenInline(body).replace(/\s+/g, ' ').trim() : ''}`;
            })
            .join('\n');
    }
    // The interactive example explorer is handled by the caller (full files are
    // appended from the source of truth) — skip its widgets here.
    if (cls.contains('docs-example')) return '';

    // Generic containers: recurse into block children.
    return [...el.children].map(blockToMarkdown).filter(Boolean).join('\n\n');
};

/** Convert a rendered docs article element into markdown. */
export const articleToMarkdown = (article: Element): string =>
    [...article.children]
        .map(blockToMarkdown)
        .filter(Boolean)
        .join('\n\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim() + '\n';
