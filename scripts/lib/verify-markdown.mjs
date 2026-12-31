import { readFileSync } from 'node:fs';
import { decodeEntities, decodePercent, headerLines, linkTree, nodes, yamlMapping } from '../../skills/ofidd/scripts/utils/markdown.mjs';

const { files, headers, template } = JSON.parse(readFileSync(0, 'utf8'));
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const read = file => utf8.decode(readFileSync(file)).replace(/\r\n?/g, '\n');
const prefixes = headerLines(read(template)).lines
  .filter(line => line.includes(':')).map(line => line.split(':', 1)[0] + ': ');
if (!prefixes.length) throw new Error('No header fields found in doc-header.md');
const badHeaders = headers.filter(file => {
  // The prefix must be literal at column one, even before comments or frontmatter.
  const lines = read(file).split('\n', prefixes.length);
  return prefixes.some((prefix, i) => !lines[i]?.startsWith(prefix));
});

function unclosed(node, source) {
  const { start, end } = node.position;
  const open = /^(?:`{3,}|~{3,})/.exec(source.slice(start.offset))?.[0];
  if (!open) return false; // Indented code.
  // Leaving a blockquote ends its fenced example. At EOF it still needs a closer.
  const prefix = source.slice(start.offset - start.column + 1, start.offset);
  const depth = (prefix.match(/>/g) ?? []).length;
  if (depth) {
    // A list item can end while its enclosing quote continues.
    const next = source.slice(end.offset).replace(/^\r?\n/, '');
    const markers = /^[ \t>]*/.exec(next)[0];
    if (next && (markers.match(/>/g) ?? []).length < depth) return false;
  }
  // mdast includes an invalid closer (wrong container or indentation) in the body.
  const last = source.slice(end.offset - end.column + 1, end.offset).trimEnd();
  return end.line === start.line || !last.endsWith(open) ||
    (node.value !== '' && node.value.split('\n').length >= end.line - start.line);
}

function normalizeTarget(raw, html) {
  const value = html ? decodeEntities(raw) : raw;
  const target = value.split('#', 1)[0].split('?', 1)[0];
  if (!target || /^(?:[a-zA-Z][a-zA-Z0-9+.-]+:|\/\/)/.test(target)) return '';
  return decodePercent(target);
}

const documents = files.map(file => {
  let source = read(file);
  let { tree, tags } = linkTree(source, false);
  // linkTree accepts any delimited frontmatter. Keep prose between thematic breaks visible.
  const first = tree.children[0];
  if (first?.type === 'yaml' && !yamlMapping(first.value)) {
    source = '\n' + source;
    ({ tree, tags } = linkTree(source, false));
  }
  const links = tags.filter(({ key }) => key === 'href' || key === 'src')
    .map(({ raw }) => ({ raw, target: normalizeTarget(raw, true) }));
  let unbalanced = false;
  for (const node of nodes(tree)) {
    if (['link', 'image', 'definition'].includes(node.type)) {
      links.push({ raw: node.url, target: normalizeTarget(node.url, false) });
    }
    if (node.type === 'code' && unclosed(node, source)) unbalanced = true;
  }
  return { links, unbalanced };
});
console.log(JSON.stringify({ documents, badHeaders }));
