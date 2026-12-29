import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';

export const id = 'doc-links';
export const description = 'Local Markdown and MDX link targets and anchors';

const formats = new Map([
  ['.md', extractMarkdown], ['.markdown', extractMarkdown],
  ['.mdx', (text, options) => extractMarkdown(text, { ...options, jsx: true })],
]);
const format = file => formats.get(posix.extname(file).toLowerCase());
function extract(file, source) {
  return { source, ...format(file)(source, {}) };
}

const htmlStart = /<(?<tag>\/?[a-zA-Z][\w:.-]*)(?=[\s/>])/;
const titleBody = /"(?:\\.|[^"\\\n]|\n(?![ \t]*\n))*"|'(?:\\.|[^'\\\n]|\n(?![ \t]*\n))*'|\((?:\\.|[^()\\\n]|\n(?![ \t]*\n))*\)/;
const title = new RegExp('(?:[ \\t]*\\n[ \\t]*|[ \\t]+)(?:' + titleBody.source + ')');
const quote = /^ {0,3}>[ \t]?/;
const item = /^ {0,3}(?:[-+*]|\d+[.)])(?: {1,4}(?! )|[ \t]|$)/;
const underline = /^ {0,3}(?:=+|-+)[ \t]*$/;
const thematic = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/;
const rawBlock = /^ {0,3}(?:<!--|<(?:pre|script|style)(?=[\s>]|$))/i;

// Each open container consumes a quote marker or the continuation indent of a
// list item. Leaving a container also ends any fence or paragraph inside it.
function blockContent(line, state, index) {
  const { containers } = state;
  let depth = 0;
  for (const container of containers) {
    if (container === '>') {
      const marker = line.match(quote);
      if (!marker) break;
      line = line.slice(marker[0].length);
    } else {
      if (line.trim() && !line.startsWith(' '.repeat(container))) break;
      line = line.slice(container);
    }
    depth++;
  }
  // A lazy continuation can extend prose, but cannot supply an underline.
  if (depth < containers.length && state.paragraphStart !== null &&
      line.trim() && !underline.test(line) && !thematic.test(line) && !item.test(line) && !quote.test(line) &&
      !rawBlock.test(line) && !/^(?: {4}| {0,3}(?:#{1,6}(?:\s|$)|`{3,}|~{3,}))/.test(line)) return line;
  if (depth < containers.length) {
    containers.length = depth;
    state.fence = null;
    state.paragraphStart = null;
  }
  if (state.fence) {
    if (state.fence.test(line)) state.fence = null;
    return '';
  }

  // A one-dash Setext underline takes precedence over an empty list item.
  if (state.paragraphStart !== null && underline.test(line)) {
    state.setext.set(index, state.paragraphStart);
    state.paragraphStart = null;
    return '';
  }
  while (!thematic.test(line)) {
    const marker = line.match(quote) ?? line.match(item);
    if (!marker) break;
    const isQuote = marker[0].includes('>');
    containers.push(isQuote ? '>' : marker[0].length);
    line = line.slice(marker[0].length);
    state.paragraphStart = null;
  }
  const fence = /^ {0,3}(`{3,}(?!`)(?=[^`]*$)|~{3,})/.exec(line)?.[1];
  if (fence) {
    state.fence = new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}[ \\t]*$');
    state.paragraphStart = null;
    return '';
  }
  if (state.paragraphStart === null && line.startsWith('    ')) return '';
  if (!line.trim() || thematic.test(line) || /^ {0,3}#{1,6}(?:\s|$)/.test(line)) {
    state.paragraphStart = null;
  } else {
    state.paragraphStart ??= index;
  }
  return line;
}

function escaped(text, index) {
  let start = index;
  while (text[start - 1] === '\\') start--;
  return (index - start) % 2 === 1;
}

function continuesParagraph(state, span) {
  if (state.paragraphStart === null) return false;
  const probe = { ...state, containers: [...state.containers], setext: new Map() };
  for (const line of span.split('\n').slice(1)) {
    const content = blockContent(line, probe, -1);
    if (probe.paragraphStart !== state.paragraphStart || rawBlock.test(content)) return false;
  }
  return true;
}

function stringEnd(text, start) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === text[start]) return i + 1;
    else if (text[i] === '\n' && text[start] !== '`') break;
  }
}

function jsLineComment(text, index) {
  return text.startsWith('//', index) &&
    !(index >= 2 && text[index - 1] === ':' && /[a-z\d+.-]/i.test(text[index - 2]));
}

// Skip quoted delimiters and comments while balancing JSX attribute values
// and finding the boundary of an MDX expression or module statement.
function jsEnd(text, start, statement = false) {
  let depth = 0;
  let lastCode = start;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = stringEnd(text, i);
      if (!end) return;
      i = end - 1;
    } else if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) return;
      i = close + 1;
      continue;
    } else if (jsLineComment(text, i)) {
      const end = text.indexOf('\n', i + 2);
      if (end < 0) break;
      i = end - 1;
      continue;
    } else if ('{[('.includes(ch)) depth++;
    else if ('}])'.includes(ch)) {
      if (--depth === 0 && !statement) return i + 1;
    } else if (statement && depth === 0 && (ch === '\n' || ch === ';')) {
      if (ch === ';' && /^[ \t]*(?:(?:export|import)\b|\/[*\/])/.test(text.slice(i + 1))) continue;
      if (ch === '\n' && /(?:=>|[=+*/%?:,|&^-]|\bfrom|\bdefault|\bimport)$/.test(text.slice(start, lastCode))) continue;
      return i;
    }
    if (!/\s/.test(ch)) lastCode = i + 1;
  }
  if (statement) return text.length;
}

function prose(source, { jsx }, links, headings) {
  const frontmatter = /^\uFEFF?---[ \t]*\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?=\n|$)/;
  const text = source.replaceAll('\0', '\uFFFD').replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, ' ')
    .replace(frontmatter, block => block.replace(/[^\n]/g, ''))
    .replace(/^[ \t]+/gm, indent => indent.replaceAll('\t', '    '));
  const opener = /(?<![\\`])(?<slashes>(?:\\\\)*)(?<ticks>`+)(?!`)/;
  const span = opener.source + '(?<body>(?:[^\\n]|\\n(?![ \\t]*\\n))*?)(?<!`)\\k<ticks>(?!`)';
  const comments = jsx ? /<!---?>|<!--|\{\s*\/\*/ : /<!---?>|<!--/;
  const bracket = /(?<bracket>[\[\]])/;
  const patterns = [comments.source, bracket.source, htmlStart.source, span];
  if (jsx) patterns.push(/(?<js>[{"'`]|\/[*\/])/.source);
  const tokens = new RegExp([...patterns, '$'].join('|'), 'gm');
  const labels = [];
  const continuations = new Set();
  const blockStarts = [];
  let protectedRange;
  let block;
  let inlineEnd = 0;
  let jsUntil = 0;
  const state = { containers: [], setext: new Map(), paragraphStart: null, fence: null };
  const code = [];
  let offset = 0;
  let cursor = 0;
  const lines = text.split('\n').map((line, index) => {
    const start = offset;
    const end = start + line.length;
    offset = end + 1;
    // A comment or code span from an earlier line owns its contents, including
    // any apparent block markers. Resume at its closing delimiter on this line.
    if (cursor > end) {
      if (inlineEnd > end) continuations.add(index);
      return '';
    }
    const resumed = cursor > start;
    const activeJs = start < jsUntil;
    if (!resumed && activeJs) {
      // Indentation inside an open JS region cannot start Markdown code.
      cursor = start;
    } else if (!resumed) {
      cursor = end - blockContent(line, state, index).length;
      if (state.paragraphStart === null || state.paragraphStart !== block) {
        blockStarts.push(index);
        labels.length = 0;
        protectedRange = undefined;
      }
      block = state.paragraphStart;
      if (jsx && cursor >= jsUntil && /^ {0,3}(?:export|import)\s/.test(text.slice(cursor, end))) {
        jsUntil = jsEnd(text, cursor, true) ?? end;
      }
    }
    let result = '';
    while (cursor < end) {
      tokens.lastIndex = cursor;
      const match = tokens.exec(text);
      if (protectedRange && match.index >= protectedRange.start && match.index < protectedRange.end) {
        const until = Math.min(end, protectedRange.end);
        result += text.slice(cursor, until);
        cursor = until;
        continue;
      }
      result += text.slice(cursor, match.index);
      cursor = tokens.lastIndex;
      if (!match[0]) break;
      const { ticks, slashes, body } = match.groups;
      if (jsx && match[0].startsWith('{') && match.index >= jsUntil && !escaped(text, match.index)) {
        jsUntil = jsEnd(text, match.index) ?? 0;
      }
      // A Markdown span may have matched past a JavaScript string delimiter.
      const inJs = jsx && match.index < jsUntil;
      if (inJs && !slashes && /["'`]/.test(text[match.index])) {
        cursor = inlineEnd = stringEnd(text, match.index) ?? match.index + 1;
        result += '\0' + code.length + '\0';
        code.push({ raw: text.slice(match.index, cursor), value: '' });
      } else if (inJs && (jsLineComment(text, match.index) || match[0] === '/*')) {
        const close = match[0] === '//' ? end : text.indexOf('*/', cursor) + 2;
        cursor = inlineEnd = close < cursor ? jsUntil : close;
      } else if (match.groups.js) {
        result += match[0];
      } else if (match.groups.bracket) {
        if (!escaped(text, match.index)) {
          if (match[0] === '[') {
            if (labels.length) labels.at(-1).definition = false;
            labels.push({ start: cursor, definition: /^ {0,3}$/.test(result) && text[cursor] !== '^' });
          } else if (labels.length) {
            const label = labels.pop();
            const definition = text[cursor] === ':' && label.definition && match.index > label.start;
            if (definition || text[cursor] === '(') {
              protectedRange = destinationRange(text, cursor + 1, definition, state.containers);
            }
          }
        }
        result += match[0];
      } else if (ticks) {
        if (cursor > end && !continuesParagraph(state, match[0])) {
          result += slashes + ticks;
          cursor = match.index + slashes.length + ticks.length;
          continue;
        }
        inlineEnd = cursor;
        result += slashes + '\0' + code.length + '\0';
        const literal = body.replaceAll('\n', ' ');
        code.push({
          raw: match[0].slice(slashes.length),
          value: /^ .* $/.test(literal) && literal.trim() ? literal.slice(1, -1) : literal,
        });
      } else if (match[0].startsWith('<') && escaped(text, match.index)) {
        result += '<';
        cursor = match.index + 1;
      } else if (match.groups.tag) {
        const { tag } = match.groups;
        const parsed = readTag(text, cursor, index + 1, state.containers, jsx);
        if (!parsed) {
          result += match[0];
          continue;
        }
        cursor = parsed.end;
        if (!tag.startsWith('/')) {
          for (const { key, raw, line, endLine } of parsed.attributes) {
            if (key === 'id' || (key === 'name' && tag.toLowerCase() === 'a')) {
              headings.add(decodeEntities(raw));
            } else if (key === 'href' || key === 'src') {
              links.push({ line, endLine, html: true, raw: raw.trim(), ref: null, key: JSON.stringify([tag, key, raw]) });
            }
          }
        }
        if (/^(?:pre|script|style)$/i.test(tag) && !parsed.selfClosing) {
          if (!result.trim()) state.paragraphStart = null;
          const close = new RegExp('</' + tag + '\\s*>', 'gi');
          close.lastIndex = cursor;
          cursor = close.test(text) ? close.lastIndex : text.length;
        } else {
          inlineEnd = cursor;
          result += '\0' + code.length + '\0';
          code.push({ raw: text.slice(match.index, cursor), value: '' });
        }
      } else if (match[0] === '<!--' || match[0].startsWith('{')) {
        const close = match[0] === '<!--' ? /-->/g : /\*\/(?:\s*\})?/g;
        close.lastIndex = cursor;
        cursor = close.test(text) ? close.lastIndex : text.length;
        if (labels.length) inlineEnd = cursor;
      }
    }
    if (resumed && inlineEnd > start && !result.trim()) continuations.add(index);
    if (!resumed && !activeJs && !result.trim()) state.paragraphStart = null;
    if (resumed && state.paragraphStart === null && result.trim()) {
      blockStarts.push(index);
      state.paragraphStart = block = index;
    }
    return result;
  });
  return { lines, code, setext: state.setext, continuations, blockStarts };
}

const entities = new Map(Object.entries({
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'",
  nbsp: '\u00a0', colon: ':', sol: '/', period: '.', num: '#', percnt: '%', lowbar: '_',
  quest: '?', equals: '=', plus: '+', commat: '@', lpar: '(', rpar: ')', comma: ',', semi: ';',
  excl: '!', dollar: '$', ast: '*', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘',
  ldquo: '“', rdquo: '”', trade: '™', euro: '€', copy: '©', reg: '®',
}));
// The Latin-1 letters have contiguous code points in the HTML entity table.
const latin = [
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml',
  'ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig',
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml',
  'eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml',
];
latin.join(' ').split(' ').forEach((name, index) => entities.set(name, String.fromCodePoint(0xc0 + index)));

function decodeEntities(text) {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([a-fA-F\d]{1,6})|([a-zA-Z]\w+));/g,
    (raw, decimal, hex, name) => {
      if (name) return entities.get(name) ?? raw;
      const n = decimal ? Number(decimal) : Number.parseInt(hex, 16);
      return n && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\uFFFD';
    });
}

function headingText(heading, code, definitions) {
  if (!heading.includes('[')) return heading;
  let title = '';
  let offset = 0;
  for (const link of destinations(heading, code, definitions)) {
    if (link.label === undefined || (link.ref !== null && !definitions.has(link.ref))) continue;
    const image = link.image;
    title += heading.slice(offset, image ? link.start - 1 : link.start);
    if (!image) title += headingText(link.label, code, definitions);
    offset = link.end;
  }
  return title + heading.slice(offset);
}

function headingSlug(heading, code, definitions) {
  return decodeEntities(headingText(heading, code, definitions))
    .replace(/\\([\\_*])/g, (_, mark) => mark === '_' ? '\0u\0' : mark)
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(\S(?:.*?\S)?)\1(?![\p{L}\p{N}_])/gu, '$2')
    .replaceAll('\0u\0', '_')
    .replace(/\0(\d+)\0/g, (_, index) => code[index].value)
    .trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
}

function setextText(parts, code) {
  let start = 0;
  if (parts[0].trimStart().startsWith('[')) {
    for (const link of destinations(parts.join('\n'), code)) {
      if (link.definition === undefined || link.line !== start + 1) break;
      start = link.endLine;
    }
  }
  return parts.slice(start).map(part => part.trim()).filter(Boolean).join(' ');
}

function addHeadings({ lines, code, setext }, anchors, definitions) {
  const counts = new Map();
  for (const [i, line] of lines.entries()) {
    const atx = /^ {0,3}#{1,6}(?=\s|$)(.*)$/.exec(line);
    if (!atx && !setext.has(i)) continue;
    const heading = atx ? atx[1].replace(/\s+#+\s*$/, '')
      : setextText(lines.slice(setext.get(i), i), code);
    if (!heading?.trim()) continue;
    const base = headingSlug(heading, code, definitions);
    let slug = base;
    while (counts.has(slug)) {
      counts.set(base, counts.get(base) + 1);
      slug = `${base}-${counts.get(base)}`;
    }
    counts.set(slug, 0);
    anchors.add(slug);
  }
}

function destinationEnd(text, start) {
  if (text[start] === '<') {
    const end = text.indexOf('>', start);
    if (end >= 0 && !text.slice(start, end).includes('\n')) return end + 1;
  }
  let depth = 0;
  let end = start;
  for (; end < text.length && !/\s/.test(text[end]); end++) {
    if (text[end] === '\\') end++;
    else if (text[end] === '(') depth++;
    else if (text[end] === ')') {
      if (!depth) break;
      depth--;
    }
  }
  return end;
}

function whitespace(containers) {
  const depth = containers.filter(container => container === '>').length;
  const space = new RegExp('[ \\t]*(?:\\n' + '(?:[ \\t]*>[ \\t]?)'.repeat(depth) + '[ \\t]*)?', 'y');
  return (text, start) => {
    space.lastIndex = start;
    space.test(text);
    return space.lastIndex;
  };
}

// Only a complete destination can shield angle brackets or a title from HTML scanning.
function destinationRange(text, offset, definition, containers) {
  const skip = whitespace(containers);
  const start = skip(text, offset);
  let end = destinationEnd(text, start);
  const angle = text[start] === '<' && text[end - 1] === '>';
  const titleStart = skip(text, end);
  const body = new RegExp(titleBody.source, 'y');
  body.lastIndex = titleStart;
  if (titleStart > end && body.test(text)) end = body.lastIndex;
  else if (!angle) return;
  if (definition ? !/^[ \t]*(?:\n|$)/.test(text.slice(end)) : text[skip(text, end)] !== ')') return;
  return { start: angle ? start : titleStart, end };
}

function unescapePunctuation(text) {
  return text.replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, '$1');
}

function restoreLabel(label, code) {
  // The raw token already contains the newlines represented by continuation rows.
  return label.replace(/\0(\d*)\0((?:\n\0\0)*\n?)/g, (_, index, rows) => {
    const raw = index ? code[index].raw : '';
    const represented = raw.split('\n').length - 1;
    return raw + rows.replaceAll('\0\0', '').slice(represented);
  });
}

function referenceKey(label, code) {
  return unescapePunctuation(restoreLabel(label, code)).trim().replace(/\s+/g, ' ').toLowerCase();
}

function labelEnds(text) {
  const stack = [];
  const ends = new Map();
  for (const token of text.matchAll(/\\.|[\[\]]|\n(?=[ \t]*\n)/g)) {
    if (token[0] === '\n') stack.length = 0;
    else if (token[0] === '[') stack.push(token.index);
    else if (token[0] === ']' && stack.length) ends.set(stack.pop(), token.index);
  }
  return ends;
}

const definitionStart = /^ {0,3}(?:(?:[-*+]|\d+[.)])[ \t]+)?\[(?!\^)(?<definition>(?:\\.|[^\[\]\\\n]|\n(?![ \t]*\n))+)\]:[ \t]*(?:\n[ \t]*)?(?<raw><[^<>\n]+>|\S+)/;
const definitionPattern = definitionStart.source + '(?:' + title.source + ')?[ \\t]*$';

function* destinations(text, code, known, firstLine = 1) {
  const ends = labelEnds(text);
  const suffix = /(?<inline>\()[ \t]*(?:\n[ \t]*)?|\[(?<ref>(?:\\.|[^\[\]\\])*)\]/y;
  const open = new RegExp(definitionPattern + '|\\[', 'gm');
  function defined(key) {
    known ??= new Set(Array.from(text.matchAll(new RegExp(definitionPattern, 'gm')),
      match => referenceKey(match.groups.definition, code)));
    return known.has(key);
  }
  function hasInnerLink(label) {
    for (const inner of destinations(label, code)) {
      if (inner.label === undefined || inner.image) continue;
      if (inner.ref === null || defined(inner.ref)) return true;
    }
    return false;
  }
  const close = new RegExp('(?:' + title.source + ')?[ \\t]*(?:\\n[ \\t]*)?\\)', 'y');
  let line = firstLine;
  let offset = 0;
  let match;
  while ((match = open.exec(text))) {
    const { definition } = match.groups;
    let { raw } = match.groups;
    const start = match.index;
    let label, inline, ref;
    if (definition === undefined) {
      const end = ends.get(start);
      if (end === undefined) continue;
      label = text.slice(start + 1, end);
      suffix.lastIndex = end + 1;
      const tail = suffix.exec(text);
      inline = tail?.groups.inline;
      ref = tail?.groups.ref;
      open.lastIndex = tail ? suffix.lastIndex : end + 1;
    }
    const image = text[start - 1] === '!' && !escaped(text, start - 1);
    if (label && /(?<!\\)(?:\\\\)*\[/.test(label) &&
        ((!inline && ref === undefined) || (!image && hasInnerLink(label)))) {
      open.lastIndex = start + 1;
      continue;
    }
    // Without a matching definition the second bracket can start its own link.
    if (ref && (text[open.lastIndex] === '[' || text[open.lastIndex] === '(') && !defined(referenceKey(ref, code))) {
      open.lastIndex = start + label.length + 2;
      continue;
    }
    if (inline) {
      const targetStart = open.lastIndex;
      const end = destinationEnd(text, targetStart);
      close.lastIndex = end;
      if (!close.test(text)) {
        open.lastIndex = start + 1;
        continue;
      }
      raw = text.slice(targetStart, end);
      open.lastIndex = close.lastIndex;
    }
    while (offset < match.index) {
      if (text[offset++] === '\n') line++;
    }
    const startLine = line;
    while (offset < open.lastIndex) {
      if (text[offset++] === '\n') line++;
    }
    const span = { line: startLine, endLine: line };
    if (definition !== undefined) {
      yield { ...span, definition: referenceKey(definition, code), raw };
    } else {
      yield { ...span, raw, label, image, start, end: open.lastIndex, ref: inline ? null : referenceKey(ref || label, code) };
    }
  }
}

function touches(link, addedLines) {
  if (!addedLines) return true;
  for (let line = link.line; line <= link.endLine; line++) {
    if (addedLines.has(line)) return true;
  }
  return false;
}

// Recognize an entire tag before publishing any attribute. A continuation
// may consume one physical newline and must stay inside the same quote.
function readTag(text, offset, line, containers, jsx) {
  const skip = whitespace(containers);
  const name = /[a-zA-Z_:][\w:.-]*/y;
  const value = /"([^"]*)"|'([^']*)'|([^\s"'=<>{}`]+)/y;
  const attributes = [];
  let counted = offset;
  function lineAt(end) {
    while (counted < end) {
      if (text[counted++] === '\n') line++;
    }
    return line;
  }
  while (offset < text.length) {
    const start = skip(text, offset);
    const selfClosing = text.startsWith('/>', start);
    if (selfClosing || text[start] === '>') return { attributes, selfClosing, end: start + (selfClosing ? 2 : 1) };
    if (start === offset) return;
    if (jsx && text[start] === '{') {
      offset = jsEnd(text, start);
      if (!offset) return;
      continue;
    }
    name.lastIndex = start;
    const attr = name.exec(text);
    if (!attr) return;
    offset = name.lastIndex;
    const equals = skip(text, offset);
    if (text[equals] !== '=') continue;
    const valueStart = skip(text, equals + 1);
    const key = attr[0].toLowerCase();
    let raw;
    if (jsx && text[valueStart] === '{') {
      offset = jsEnd(text, valueStart);
      if (!offset) return;
      const literal = /^\{\s*(?:"([^"]*)"|'([^']*)'|`((?:\\.|[^`\\$]|\$(?!\{))*)`)\s*\}$/.exec(text.slice(valueStart, offset));
      raw = literal?.[1] ?? literal?.[2] ?? literal?.[3]?.replace(/\\([`$\\])/g, '$1');
    } else {
      value.lastIndex = valueStart;
      const match = value.exec(text);
      if (!match) return;
      offset = value.lastIndex;
      raw = match[1] ?? match[2] ?? match[3];
      if ((key === 'id' || key === 'name') && match[3] && raw.endsWith('/') && text[offset] === '>') {
        offset--;
        raw = raw.slice(0, -1);
      }
    }
    if (raw) attributes.push({ key, raw, line: lineAt(start), endLine: lineAt(offset) });
  }
}

function extractMarkdown(text, options) {
  const definitions = new Map();
  const headings = new Set();
  const links = [];
  const doc = prose(text, options, links, headings);
  const { lines, code, blockStarts, continuations } = doc;
  // Inline syntax belongs to one block. Reference definitions are document-wide.
  const masked = lines.map((line, i) => continuations.has(i) ? '\0\0' : line);
  const blocks = [];
  const known = new Set();
  const pattern = new RegExp(definitionPattern, 'gm');
  for (const [i, start] of blockStarts.entries()) {
    const body = masked.slice(start, blockStarts[i + 1]).join('\n');
    if (!body.includes('[')) continue;
    blocks.push({ body, firstLine: start + 1 });
    for (const match of body.matchAll(pattern)) known.add(referenceKey(match.groups.definition, code));
  }
  function collect(link) {
    if (link.definition !== undefined) {
      if (!definitions.has(link.definition)) definitions.set(link.definition, link);
    } else {
      const label = restoreLabel(link.label, code);
      const key = JSON.stringify([label, link.ref, link.raw]);
      links.push({ ...link, key });
    }
  }
  for (const { body, firstLine } of blocks) {
    for (const link of destinations(body, code, known, firstLine)) {
      if (!link.image && link.label?.includes('![')) {
        for (const image of destinations(link.label, code, known, link.line)) {
          if (image.image) collect(image);
        }
      }
      collect(link);
    }
  }
  addHeadings(doc, headings, definitions);
  return { links, definitions, headings };
}

// After excluding Git's added lines, the surviving lines form a subsequence
// of the baseline. Scan both ways to bound each match even when text repeats.
function survivingLines(source, previous, addedLines) {
  const split = text => text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const lines = split(source);
  const old = split(previous);
  const ranges = new Map();
  let left = 0;
  let right = old.length - 1;
  for (let i = 0; i < lines.length; i++) {
    if (addedLines.has(i + 1)) continue;
    while (left < old.length && old[left] !== lines[i]) left++;
    ranges.set(i + 1, { first: left + 1 });
    left++;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const range = ranges.get(i + 1);
    if (!range) continue;
    while (right >= 0 && old[right] !== lines[i]) right--;
    range.last = right + 1;
    right--;
  }
  return ranges;
}

function linksIn(doc, addedLines, previous) {
  const { definitions, links: occurrences } = doc;
  const ranges = previous && survivingLines(doc.source, previous.source, addedLines);
  const positions = new Map();
  for (const { key, line } of previous?.links.toReversed() ?? []) {
    if (!positions.has(key)) positions.set(key, []);
    positions.get(key).push(line);
  }
  const links = [];
  const uses = new Map();
  for (const link of occurrences) {
    const edited = touches(link, addedLines);
    if (previous && !edited) {
      const { first, last } = ranges.get(link.line);
      const candidates = positions.get(link.key);
      while (candidates?.at(-1) < first) candidates.pop();
      if (candidates?.at(-1) <= last) candidates.pop();
      else link.exposed = true;
    }
    if (link.ref === null) links.push(link);
    else if (!definitions.has(link.ref) && previous?.definitions.has(link.ref)) {
      links.push({ ...link, unresolved: true });
    } else if (addedLines && (edited || link.exposed) && !uses.has(link.ref)) uses.set(link.ref, link);
  }
  for (const [key, definition] of definitions) {
    const use = uses.get(key);
    if (previous && previous.definitions.get(key)?.raw !== definition.raw) {
      definition.exposed = true;
    } else if (use && !touches(definition, addedLines)) {
      // Cite the new use when it resolves to an unchanged broken definition.
      definition.line = use.line;
      definition.endLine = use.endLine;
      definition.exposed = use.exposed;
    }
    links.push(definition);
  }
  return links.sort((a, b) => a.line - b.line);
}

function decode(value) {
  return value.replace(/(?:%[\da-f]{2})+/gi, encoded => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  });
}

function resolveLink(source, { raw, html }) {
  if (raw.includes('\0') || /^<(?:\.{3}|…)>$/.test(raw)) return;
  const target = decodeEntities(html ? raw : unescapePunctuation(raw.replace(/^<([^<>]*)>$/, '$1')));
  if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/|\?)/i.test(target) || /<[^>]+>/.test(target)) return;
  const hash = target.indexOf('#');
  const fragment = hash < 0 ? '' : decode(target.slice(hash + 1));
  const path = decode(target.split(/[?#]/, 1)[0]);
  const directory = path.startsWith('/') ? '.' : posix.dirname(source);
  const file = path ? posix.join(directory, path).replace(/\/$/, '') : source;
  return { file, fragment, isDir: path.endsWith('/') };
}

// The runner exposes only the selected snapshot. Read historical blobs from
// the same comparison base as its worktree diff or three-dot commit range.
function baselineReader(ctx) {
  const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) && key.toUpperCase() !== 'GIT_EXEC_PATH') delete env[key];
  }
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', ctx.repoRoot, ...args], {
    env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024,
  });
  function comparisonBase() {
    if (ctx.headCommit) return git('merge-base', ctx.baseCommit, ctx.headCommit).trim();
    if (ctx.baseCommit) return ctx.baseCommit;
    try {
      return git('rev-parse', '--verify', '--quiet', 'HEAD^{commit}').trim();
    } catch (err) {
      if (err.status === 1) return null;
      throw err;
    }
  }

  let base;
  const documents = new Map();
  return file => {
    if (!ctx.repoRoot) return null;
    if (!documents.has(file)) {
      if (base === undefined) base = comparisonBase();
      const doc = extract(file, base === null ? '' : git('cat-file', 'blob', base + ':' + file));
      documents.set(file, doc);
    }
    return documents.get(file);
  };
}

export async function run(ctx) {
  const findings = [];
  const documents = new Map();
  const kinds = new Map();
  function kind(file) {
    if (!kinds.has(file)) kinds.set(file, ctx.inspectFile(file).kind);
    return kinds.get(file);
  }
  function document(file) {
    if (!documents.has(file)) documents.set(file, extract(file, ctx.readFile(file)));
    return documents.get(file);
  }

  const baseline = baselineReader(ctx);
  const changed = new Map();
  const removed = new Set();
  const typeChanges = new Set();
  const modifiedDocs = new Set();
  for (const { path, status, addedLines } of ctx.changes ?? []) {
    if (status === 'typechange') typeChanges.add(path);
    if (status === 'deleted') {
      removed.add(path);
      for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) {
        if (kind(dir) !== 'dir') removed.add(dir);
      }
      continue;
    }
    changed.set(path, status === 'modified' ? new Set(addedLines) : null);
    if (status === 'modified' && format(path)) modifiedDocs.add(path);
  }

  const removedAnchors = new Map();
  for (const file of modifiedDocs) {
    if (kind(file) !== 'file') continue;
    const before = baseline(file);
    const doc = document(file);
    if (before) {
      const lost = new Set(before.headings);
      for (const anchor of doc.headings) lost.delete(anchor);
      if (lost.size) removedAnchors.set(file, lost);
    } else {
      // In-memory callers without a baseline can only identify touched headings.
      const edits = changed.get(file);
      const unchanged = doc.source.split(/\r\n?|\n/).map((line, i) => edits.has(i + 1) ? '' : line);
      const untouched = extract(file, unchanged.join('\n')).headings;
      if ([...doc.headings].some(anchor => !untouched.has(anchor))) removedAnchors.set(file, null);
    }
  }
  const repo = ctx.scope === 'repo';
  const scanInbound = removed.size || typeChanges.size || (removedAnchors.size && ctx.activeMode !== 'external');
  const sources = new Set(repo || scanInbound ? ctx.allTrackedFiles : []);
  for (const file of changed.keys()) sources.add(file);
  for (const path of sources) {
    if (!format(path) || (removed.has(path) && !changed.has(path)) || kind(path) !== 'file') continue;
    const addedLines = changed.get(path);
    const before = addedLines ? baseline(path) : null;
    for (const link of linksIn(document(path), addedLines, before)) {
      const { line, raw } = link;
      const block = (message, fix) => findings.push({ severity: 'block', path, line, message, fix });
      if (link.unresolved) {
        block(`Missing reference definition: [${link.ref}]`, 'Restore the definition or update the reference.');
        continue;
      }
      const target = resolveLink(path, link);
      if (!target) continue;
      const { file, fragment, isDir } = target;
      const edited = changed.has(path) && (link.exposed || touches(link, addedLines));
      if (!repo && !edited && !removed.has(file) && !typeChanges.has(file)) {
        const lost = removedAnchors.get(file);
        const invalidAnchor = fragment && (lost === null || lost?.has(fragment)) &&
          (changed.has(path) || ctx.activeMode !== 'external');
        if (!invalidAnchor) continue;
      }

      if (file === '..' || file.startsWith('../')) {
        block(`Link escapes the repository: ${raw}`, 'Use a path inside the repository.');
        continue;
      }
      const type = file === '.' ? 'dir' : kind(file);
      const valid = type === 'file' ? !isDir : type === 'gitlink' || (type === 'dir' && !fragment);
      if (!valid) {
        block(`Missing or unsafe link target: ${raw}`, 'Update the link or restore the target.');
      } else if (fragment && format(file) && type === 'file') {
        const doc = document(file);
        if (!doc.headings.has(fragment)) {
          block(`Missing anchor #${fragment} in ${file}`, 'Correct the fragment or restore the heading or HTML anchor.');
        }
      }
    }
  }
  return { status: findings.length ? 'fail' : 'pass', findings };
}
