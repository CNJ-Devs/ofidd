export const id = 'empty-placeholders';
export const description = 'Empty document placeholders';

const DOCUMENT = /\.(md|markdown|mdx|rst|adoc)$/i;
const EXEMPT = [
  /(?:^|\/)(?:LICENSE|COPYING|NOTICE)(?:\.[^/]+)?$/i,
  /^(?:\.github\/|docs\/)?(?:issue_template|pull_request_template)(?:\/|\.[^/]+$)/i,
  /^\.gitlab\/(?:issue|merge_request)_templates\//i,
  /(?:^|\/)(?:templates|__templates__|fixtures|__fixtures__|testdata)\//i,
  /\.(?:template|example)\.[^/]+$/i,
];
const MARKER = /^(?:TBD|TODO|TBA|WIP|Coming soon|Placeholder|N\/A|<to be filled>|\.\.\.|…)$/i;
const PUNCTUATION = /(?:\.\.\.|[.!:…])$/;
const BREAK = /^([-*_])(?:[ \t]*\1){2,}$/;
const ATX = /^#{1,6}(?:[ \t]|$)/;
const SETEXT = /^(?:=+|-+)$/;
const ADORNMENT = /^([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])\1+$/;
const YAML_KEY = /^(?:[\p{L}\p{N}_$.-][\p{L}\p{N}_$. -]*|"[^"]+"|'[^']+'):/u;
const YAML_TRAILER = /^(?:\s+#.*|\s*)$/;
const BLOCK_SCALAR = /^[|>](?:[+-]?[1-9]?|[1-9][+-])(?:\s+#.*)?$/;
const FENCE = /^\s*(?:`{3,}|~{3,})/;
const MARKDOWN_VALUE = /^(?:[`*@]|!\[)/;
const MARKDOWN_LIST = /^(?:[+*]|\d+[.)])\s/;
const LIST_ITEM = /^(?:[-+*]|\d+[.)])\s+/;

function startsMapping(lines, start, end, afterBrace) {
  for (let i = start; i < end; i += 1) {
    const raw = i === start ? afterBrace : lines[i];
    const first = raw.trimStart();
    if (!first || (first.startsWith('#') && (i !== start || raw !== first))) continue;
    if (first.startsWith('}')) return true;
    const key = YAML_KEY.exec(first)?.[0];
    if (!key || /^-\s/.test(key)) return false;
    return /^["']/.test(key) || /^(?:[\s,}]|$)/.test(first.slice(key.length));
  }
  return false;
}

function collectionEnd(lines, start, end, value) {
  const closers = [];
  for (let i = start; i < end; i += 1) {
    const line = i === start ? value : lines[i];
    if (/^ *\t/.test(line) || FENCE.test(line)) return -1;
    for (const match of line.matchAll(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|(?:^|\s)#.*|[[\]{}]/g)) {
      const token = match[0];
      if (token === '{' && !startsMapping(lines, i, end, line.slice(match.index + 1))) return -1;
      if (token === ']' && line[match.index + 1] === '(') return -1;
      if (token === '[' || token === '{') closers.push(token === '[' ? ']' : '}');
      if (token === ']' || token === '}') {
        if (token !== closers.pop()) return -1;
        if (!closers.length) return YAML_TRAILER.test(line.slice(match.index + 1)) ? i : -1;
      }
    }
  }
  return -1;
}

function openQuote(text, quote) {
  for (let i = 0; i < text.length; i += 1) {
    if (quote === '"' && text[i] === '\\') i += 1;
    else if (quote === "'" && text[i] === "'" && text[i + 1] === "'") i += 1;
    else if (text[i] === quote) return YAML_TRAILER.test(text.slice(i + 1)) ? null : 'invalid';
  }
  return quote;
}

function scalarEnd(lines, start, end, indent, header) {
  const width = header.split(/\s/, 1)[0].match(/[1-9]/)?.[0];
  let minimum = width ? indent + Number(width) : null;
  let i = start + 1;
  for (; i < end; i += 1) {
    if (!lines[i].trim()) continue;
    const spaces = /^ */.exec(lines[i])[0].length;
    minimum ??= spaces;
    if (spaces <= indent || spaces < minimum) break;
  }
  return i - 1;
}

function enterCollection(scopes, indent, kind, pending) {
  const previous = scopes.at(-1);
  while (scopes.at(-1).indent > indent) scopes.pop();
  // An indentless sequence can share its parent mapping's column.
  if (kind === 'mapping' && scopes.at(-1).kind === 'sequence' && scopes.at(-2)?.indent === indent) {
    scopes.pop();
  }
  const current = scopes.at(-1);
  if (current.indent === indent && current.kind === kind) return true;
  if (!pending || previous !== current || (indent === current.indent && kind !== 'sequence')) return false;
  scopes.push({ indent, kind });
  return true;
}

function bodyStart(lines) {
  if (!/^---[ \t]*$/.test(lines[0])) return 0;
  const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line));
  if (end < 0) return 0;
  let hasKey = false;
  let continuation = null;
  const scopes = [{ indent: 0, kind: 'mapping' }];
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    const content = line.trimStart();
    if (!content) continue;
    const indent = /^ */.exec(line)[0].length;
    if (/^ *\t/.test(line) || FENCE.test(line)) return 0;
    if (continuation === '"' || continuation === "'") {
      if (!indent) return 0;
      continuation = openQuote(content, continuation);
      if (continuation === 'invalid') return 0;
      continue;
    }
    if (content.startsWith('#')) {
      if (continuation !== 'pending') continuation = null;
      continue;
    }
    if (!hasKey && line.startsWith('{')) {
      const last = collectionEnd(lines, i, end, line);
      if (last < 0 || lines.slice(last + 1, end).some(row => !/^ *(?:#.*)?$/.test(row))) return 0;
      return end + 1;
    }
    // Between thematic breaks, a Markdown list can follow prose that looks like a key.
    let entry = content;
    let column = indent;
    let bullet;
    while ((bullet = /^-(?:\s+|$)/.exec(entry))) {
      if (!enterCollection(scopes, column, 'sequence', column > indent || continuation === 'pending')) return 0;
      column += bullet[0].length;
      entry = entry.slice(bullet[0].length);
    }
    const item = column > indent;
    if (MARKDOWN_LIST.test(entry) && !(item && /^\d+[.)]\s/.test(entry))) return 0;
    const key = YAML_KEY.exec(entry)?.[0];
    const mapping = key && (key.length === entry.length || /\s/.test(entry[key.length]));
    if (mapping) {
      if (!enterCollection(scopes, column, 'mapping', item || continuation === 'pending')) return 0;
      if (!column) hasKey = true;
    } else if (!item && (!continuation || indent <= scopes.at(-1).indent)) {
      return 0;
    }
    const value = (mapping ? entry.slice(key.length) : entry).trim();
    if (MARKDOWN_VALUE.test(value)) return 0;
    continuation = null;
    if (!value || value.startsWith('#')) {
      continuation = 'pending';
    } else if (/^[>|]/.test(value)) {
      if (!(mapping || item) || !BLOCK_SCALAR.test(value)) return 0;
      i = scalarEnd(lines, i, end, scopes.at(-1).indent, value);
    } else if (value.startsWith('[') || value.startsWith('{')) {
      i = collectionEnd(lines, i, end, value);
      if (i < 0) return 0;
    } else if (/^["']/.test(value)) {
      continuation = openQuote(value.slice(1), value[0]);
      if (continuation === 'invalid') return 0;
    } else {
      const plain = value.split(/\s#/, 1)[0];
      if (/:(?:\*{1,2}|_{1,2})?(?:\s|$)/.test(plain)) return 0;
      if (plain === value) continuation = 'plain';
    }
  }
  return hasKey && continuation !== '"' && continuation !== "'" ? end + 1 : 0;
}

function escapedAt(line, index) {
  let start = index;
  while (start > 0 && line[start - 1] === '\\') start -= 1;
  return (index - start) % 2 === 1;
}

function normalizeBody(lines, start, format, markdown) {
  const opener = format === 'mdx' ? /<!--|\{(?=\s*(?:\/\*|$))|`+/g : /<!--|`+/g;
  let close;
  let rstComment = false;
  for (let i = start; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!close && format === 'rst') {
      if (!rstComment || (raw && !/^\s/.test(raw))) {
        rstComment = /^\.\.(?:\s|$)/.test(raw) && !/^\.\.\s+(?:\S+::|_|\[|\|)/.test(raw);
      }
      if (rstComment) {
        if (raw.trimEnd() === '..' && !lines[i + 1]?.trim()) rstComment = false;
        lines[i] = '';
        continue;
      }
    }
    if (!close && format === 'adoc' && /^\/{4,}[ \t]*$/.test(raw)) {
      const delimiter = raw.trimEnd();
      const first = i;
      do { i += 1; } while (i < lines.length && lines[i].trimEnd() !== delimiter);
      if (i === lines.length) return false;
      lines.fill('', first, i + 1);
      continue;
    }
    if (!close && format === 'adoc' && /^\/\/(?!\/)/.test(raw)) {
      lines[i] = '';
      continue;
    }
    // Check indentation before removing comments, which can expose spaces mid-line.
    if (!close && raw.trim() && (format === 'adoc' ? /^[ \t]/ : /^(?: {4}| {0,3}\t)/).test(raw)) return false;
    if (!close && format !== 'rst' && FENCE.test(raw)) return false;
    let visible = '';
    let offset = 0;
    while (offset < raw.length) {
      if (close === '/*' || close === '}') {
        const rest = raw.slice(offset).trimStart();
        if (!rest) break;
        if (!rest.startsWith(close)) return false;
        offset = raw.length - rest.length + close.length;
        close = close === '/*' ? '*/' : null;
      } else if (close) {
        const end = raw.indexOf(close, offset);
        if (end < 0) break;
        offset = end + close.length;
        close = close === '*/' ? '}' : null;
      } else {
        opener.lastIndex = offset;
        const match = opener.exec(raw);
        if (!match) {
          visible += raw.slice(offset);
          break;
        }
        visible += raw.slice(offset, match.index);
        offset = opener.lastIndex;
        if (markdown && escapedAt(raw, match.index)) {
          visible += raw[match.index];
          offset = match.index + 1;
        } else if (match[0].startsWith('`')) {
          const runs = /`+/g;
          runs.lastIndex = offset;
          let run;
          while ((run = runs.exec(raw))) {
            if (run[0].length === match[0].length) {
              offset = runs.lastIndex;
              break;
            }
          }
          visible += raw.slice(match.index, offset);
        } else {
          close = match[0] === '<!--' ? '-->' : '/*';
        }
      }
    }
    lines[i] = visible.trim();
  }
  return !close;
}

function isMarker(text) {
  const unlisted = text.replace(LIST_ITEM, '');
  if (MARKER.test(unlisted)) return true;
  const item = unlisted.replace(PUNCTUATION, '');
  const wrapped = /^(\*\*|__|\*|_)(.+)\1$/.exec(item);
  const label = wrapped ? wrapped[2] : item.replace(/^\[([^\]]+)\]$/, '$1');
  return MARKER.test(label) || MARKER.test(label.replace(PUNCTUATION, ''));
}

function isTitle(text, format) {
  if (!text || LIST_ITEM.test(text) || /^(?:\.\.\s|>|`|TODO\(#)/i.test(text)) return false;
  if (text.startsWith('[') && (format === 'rst' || /^\[.*?\](?:[\[(:]|$)/.test(text))) return false;
  if (format === 'mdx' && text.startsWith('{')) return false;
  return format === 'rst' || !/^(?:<[A-Za-z/!>]|<[^>]+>|!\[)/.test(text);
}

function adorns(line, title) {
  return line && line !== '...' && line.length >= title.length && ADORNMENT.test(line);
}

function inlineCodeTitle(text, underline) {
  if (!underline || !text.startsWith('`')) return null;
  const span = /^(`{1,2})(?!`)(.+?)(?<!`)\1(?!`)(.*)$/.exec(text);
  if (!span || (!span[3] && /^-{3,}$/.test(underline))) return null;
  return span[2] + span[3];
}

function setextEnd(lines, start, format, lastBreak) {
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (SETEXT.test(line)) {
      if (lastBreak === start - 1 && BREAK.test(line) && lines[lastBreak][0] === line[0]) return -1;
      return i;
    }
    if (!isTitle(line, format) || ATX.test(line) || BREAK.test(line)) break;
  }
  return -1;
}

function placeholderLine(text, format) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  const markdown = format.startsWith('md') || format === 'markdown';
  const start = markdown ? bodyStart(lines) : 0;
  if (!normalizeBody(lines, start, format, markdown)) return null;

  let heading;
  let marker;
  let lastBreak;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const codeTitle = inlineCodeTitle(line, lines[i + 1]);
    if (format === 'adoc' && /^(?:-{4,}|={4,})$/.test(line)) return null;
    if (format === 'rst' && isTitle(lines[i + 1], format) && adorns(line, lines[i + 1]) && lines[i + 2] === line) {
      heading ??= i + 2;
      i += 2;
    } else if ((markdown && ATX.test(line)) || (format === 'adoc' && /^={1,6}[ \t]/.test(line))) {
      heading ??= i + 1;
    } else if (BREAK.test(line) || (format === 'adoc' && line === "'''")) {
      lastBreak = i;
      continue;
    } else if (format === 'rst' && (codeTitle || isTitle(line, format)) && adorns(lines[i + 1], codeTitle ?? line)) {
      heading ??= i + 1;
      i += 1;
    } else if (isMarker(line)) {
      marker ??= i + 1;
      if (markdown && !LIST_ITEM.test(line) && SETEXT.test(lines[i + 1]) && !BREAK.test(lines[i + 1])) i += 1;
    } else if (markdown && (isTitle(line, format) || (codeTitle && SETEXT.test(lines[i + 1])))) {
      const end = setextEnd(lines, i, format, lastBreak);
      if (end < 0) return null;
      heading ??= i + 1;
      i = end;
    } else {
      return null;
    }
  }
  return marker ?? heading ?? 1;
}

export async function run(ctx) {
  const files = ctx.scope === 'repo' ? ctx.allTrackedFiles : ctx.changes
    .filter(({ status }) => status !== 'deleted')
    .map(({ path }) => path);
  const findings = [];
  for (const path of files) {
    const format = DOCUMENT.exec(path)?.[1].toLowerCase();
    if (!format || EXEMPT.some(pattern => pattern.test(path)) || ctx.inspectFile(path).kind !== 'file') continue;
    const line = placeholderLine(ctx.readFile(path), format);
    if (line === null) continue;
    findings.push({
      severity: 'block', path, line,
      message: 'Document is empty or contains only placeholder content.',
      fix: 'Add substantive content or remove the stub.',
    });
  }
  return { status: findings.length ? 'fail' : 'pass', findings };
}
