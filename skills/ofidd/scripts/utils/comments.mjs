import { detectLanguage, extractComments, SUPPORTED_LANGUAGES } from './vendor/comment-lexer.mjs';

export { detectLanguage, extractComments, SUPPORTED_LANGUAGES };

function afterQuote(source, start, fence, multiline, escapes = true) {
  let i = start + fence.length;
  while (i < source.length) {
    if (source.startsWith(fence, i)) return i + fence.length;
    if (!multiline && /[\r\n]/.test(source[i])) break;
    if (escapes && source[i] === '\\') i += source.startsWith('\r\n', i + 1) ? 3 : 2;
    else i++;
  }
  return Math.min(i, source.length);
}

// A URL can contain apostrophes inside words, but stops before adjacent
// assignments, quoted fields and comments separated by a comma or semicolon.
function urlEnd(source, offset) {
  const tail = /(?:[^\s;,"'`]|(?<=[\p{L}\p{N}_])')*/uy;
  tail.lastIndex = offset;
  tail.test(source);
  return tail.lastIndex;
}

function slashProbe(source, start, noBracketThrough) {
  let i = start + 1, inClass = false, classEnd = 0;
  for (; i < source.length && !/[\r\n]/.test(source[i]); i++) {
    const ch = source[i];
    if (ch === '\\' && !/[\r\n]/.test(source[i + 1])) i++;
    else if (ch === '[' && !inClass) {
      if (i < noBracketThrough) return { end: i };
      inClass = true;
    } else if (ch === ']' && inClass) {
      inClass = false;
      classEnd = i;
    } else if (!inClass && ch === '/') {
      // Reject comment openers and standalone slashes in paths or prose.
      if (/[/*]/.test(source[i + 1]) || /[ \t]/.test(source[i - 1])) return { end: i, classEnd };
      const flags = /^[dgimsuvy]{0,8}(?=[\s),;.\]{}]|$)/.exec(source.slice(i + 1));
      if (!flags || /(.).*\1/.test(flags[0])) return { end: i, classEnd };
      return { end: i + 1 + flags[0].length, closed: true };
    }
  }
  return inClass ? { end: i, unclosedClass: true } : { end: i, eol: true };
}

// Unclassified files admit adjacent blocks and issue numbers after //, even when
// mixed-language heuristics would read them as globs or floor division.
function* unknownComments(source, extended) {
  const tokens = /:\/\/|<!--|\/\*|\/\/|--+|#+|;+|^\*(?=[ \t]|(?:TODO|FIXME)\b)|"""|'''|%r\{|["'`/]/gm;
  const lastBlock = source.lastIndexOf('*/');
  const lastHtml = Math.max(source.lastIndexOf('-->'), source.lastIndexOf('--!>'));
  let match, failedUntil = 0, noBracketThrough = 0;
  while ((match = tokens.exec(source))) {
    const [opener] = match;
    const startOffset = match.index, body = tokens.lastIndex;
    const before = source[startOffset - 1] ?? '';
    const tail = source.slice(body);
    let left = startOffset;
    while (left && /[ \t]/.test(source[left - 1])) left--;
    const previous = source[left - 1] ?? '';
    if (opener === '://') {
      tokens.lastIndex = urlEnd(source, body);
      continue;
    }
    if (opener === "'") {
      const prefix = source.slice(Math.max(0, startOffset - 2), startOffset);
      if (/[&<]/.test(before) || /[\p{L}\p{N}_]$/u.test(prefix) && !/\b[brfu]$/i.test(prefix)) continue;
    }
    if (/^["'`]/.test(opener)) {
      tokens.lastIndex = afterQuote(source, startOffset, opener, opener.length > 1 || opener === '`');
      continue;
    }
    if (opener === '%r{') {
      tokens.lastIndex = afterQuote(source, body - 1, '}', false);
      continue;
    }
    if (opener === '/') {
      if (startOffset < failedUntil) continue;
      if (!left || /[\r\n=(:,!;~]/.test(previous) ||
          /\b(?:return|if|unless|while)$/.test(source.slice(Math.max(0, left - 7), left))) {
        // Overlapping probes converge inside a class. An unmatched bracket
        // rules out later classes on this row, but leaves plain regexes viable.
        const probe = slashProbe(source, startOffset, noBracketThrough);
        if (probe.closed) tokens.lastIndex = probe.end;
        else if (probe.eol) failedUntil = probe.end;
        else noBracketThrough = Math.max(noBracketThrough, probe.unclosedClass ? probe.end : probe.classEnd ?? 0);
      }
      continue;
    }

    let close;
    if (opener === '/*') {
      // An adjacent path glob cannot borrow the closer of a later block.
      // Each probe stops at the next delimiter, so successive probes are disjoint.
      if (/[\w./-]/.test(before)) {
        const boundary = /\/\*|\*\//g;
        boundary.lastIndex = body;
        if (body > lastBlock || boundary.exec(source)[0] === '/*') continue;
      }
      if (previous === '=' && /^[ \t]*(?:[&#;|]|[\r\n]\s*#)/.test(tail)) continue;
      if (body <= lastBlock) close = /\*\//g;
    } else if (opener === '<!--') {
      if (body <= lastHtml) close = /--!?>/g;
    } else {
      const note = extended && /^[ \t]*@review-note(?![\w-])/.test(tail);
      if (opener === '*' && extended) continue;
      if (!note && opener[0] === ';' && left && !/[\r\n]/.test(previous)) continue;
      if (!note && opener[0] === '-' && (/[\w)\]]/.test(before) || /^(?!(?:TODO|FIXME)\b)\w/.test(tail))) continue;
      if (!note && opener[0] === '#' && (/[^\s;,]/.test(before) ||
          /^(?!(?:TODO|FIXME)\b)(?:define\b|[\w-]+[ \t]*[=;({.])/.test(tail))) continue;
      if (opener === '//' && extended && /[\w)\]]/.test(previous) && /^[ \t]*[\w.]+[ \t]+#/.test(tail)) continue;
    }
    const end = close ?? /[\r\n]/g;
    end.lastIndex = body;
    const delimiter = end.exec(source);
    const text = source.slice(body, delimiter?.index);
    tokens.lastIndex = delimiter ? delimiter.index + (close ? delimiter[0].length : 0) : source.length;
    yield { startOffset, opener, text, raw: source.slice(startOffset, tokens.lastIndex) };
  }
}

function phpEnd(source, start) {
  const tokens = /\?>|\/\*|\/\/|#(?!\[)|<<<[ \t]*['"]?(\w+)['"]?|["'`]/g;
  tokens.lastIndex = start;
  let match;
  while ((match = tokens.exec(source))) {
    const [token, word] = match;
    if (token === '?>') return tokens.lastIndex;
    if (token === '/*') {
      const end = source.indexOf('*/', tokens.lastIndex);
      if (end < 0) return source.length;
      tokens.lastIndex = end + 2;
    } else if (token === '//' || token === '#') {
      // PHP line comments stop at a closing tag as well as at a physical newline.
      const end = /\?>|[\r\n]/g;
      end.lastIndex = tokens.lastIndex;
      tokens.lastIndex = end.exec(source)?.index ?? source.length;
    } else if (word) {
      const labels = /[\r\n][ \t]*(\w+)/g;
      labels.lastIndex = tokens.lastIndex;
      let label;
      while ((label = labels.exec(source)) && label[1] !== word) continue;
      if (!label) return source.length;
      tokens.lastIndex = labels.lastIndex;
    } else tokens.lastIndex = afterQuote(source, match.index, token, true);
  }
  return source.length;
}

// Both lexers see the original UTF-16 coordinates, without letting prose or
// quoted attributes outside PHP dictate how the PHP lexer finds its first tag.
function phpViews(source) {
  const html = [], php = [];
  const blank = text => text.replace(/[^\r\n]+/g, row => ' '.repeat(row.length));
  let cursor = 0, open;
  while ((open = source.indexOf('<?', cursor)) >= 0) {
    const markup = source.slice(cursor, open);
    cursor = phpEnd(source, open + 2);
    const code = source.slice(open, cursor);
    html.push(markup, blank(code));
    php.push(blank(markup), code);
  }
  html.push(source.slice(cursor));
  php.push(blank(source.slice(cursor)));
  return { htmlView: html.join(''), phpView: php.join('') };
}

function hashSpan(source, startOffset, endOffset) {
  const raw = source.slice(startOffset, endOffset);
  return { startOffset, endOffset, opener: '#', raw, text: raw.slice(1) };
}

// Keep the hash lexer on one continuous view so a quoted value can cross
// physical lines after a URL. Only the view changes, never the returned text.
function maskHashUrlFragments(source) {
  const tokens = /:\/\/|(?<![$\{])#|(?<=[\p{L}\p{N}_])(')|["']/gu;
  const newline = /[\r\n]/g;
  const parts = [];
  let cursor = 0, match;
  while ((match = tokens.exec(source))) {
    const [token, apostrophe] = match;
    if (token === '#') {
      newline.lastIndex = tokens.lastIndex;
      tokens.lastIndex = newline.exec(source)?.index ?? source.length;
    } else if (token === '://' || apostrophe) {
      // The vendor uses ASCII word boundaries. Hide intra-word apostrophes
      // along with URL hashes so a Unicode name cannot open a quoted value.
      if (!apostrophe) tokens.lastIndex = urlEnd(source, tokens.lastIndex);
      parts.push(source.slice(cursor, match.index), source.slice(match.index, tokens.lastIndex).replace(/[#']/g, ' '));
      cursor = tokens.lastIndex;
    } else tokens.lastIndex = afterQuote(source, match.index, token, false);
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

// Only a quote opening an assignment value can continue onto another row.
// Unquoted apostrophes are literal, and single quotes have no escape sequences.
export function* envComments(source) {
  const tokens = /^\uFEFF?[ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=[ \t]*(["'`])|(?<!\S)#/gm;
  const newline = /[\r\n]/g;
  let match;
  while ((match = tokens.exec(source))) {
    const quote = match[1];
    if (quote) {
      tokens.lastIndex = afterQuote(source, tokens.lastIndex - 1, quote, true, quote !== "'");
    } else {
      newline.lastIndex = tokens.lastIndex;
      tokens.lastIndex = newline.exec(source)?.index ?? source.length;
      yield hashSpan(source, match.index, tokens.lastIndex);
    }
  }
}

function* rows(source, spans, prefixLength = 0) {
  for (const { opener, startOffset, raw, text } of spans) {
    if (opener === '#!') continue;
    const start = startOffset + opener.length - prefixLength;
    const closed = raw.length > opener.length + text.length;
    let offset = start;
    for (const body of text.split(/\r\n?|\n/)) {
      yield { offset, body, opener, closed: closed && offset + body.length === start + text.length };
      offset += body.length;
      offset += source.startsWith('\r\n', offset) ? 2 : 1;
    }
  }
}

// A delimiter inside a string does not close a call or a returned array.
function phpGroup(source, start) {
  const open = source[start], close = open === '[' ? ']' : ')';
  const multiline = open === '[' || /^[ \t]*[\r\n]/.test(source.slice(start + 1));
  const terminator = multiline ? /^[ \t]*;/ : /^[ \t]*[;{]/;
  let depth = 1;
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (!multiline && /[\r\n]/.test(ch)) return false;
    if (/["'`]/.test(ch)) i = afterQuote(source, i, ch, multiline) - 1;
    else if (ch === open) depth++;
    else if (ch === close && !--depth) return terminator.test(source.slice(i + 1));
  }
  return false;
}

function phpCall(source) {
  const call = /^[a-z_\\][\w\\]*[ \t]*\(/i.exec(source);
  return call && phpGroup(source, call[0].length - 1);
}

// A tag inside a PHP literal is data. Require syntax beyond a leading word
// so prose like "Print (draft)" or "Class schedule" stays in HTML mode.
function phpSnippet(head) {
  const staticCall = /^[a-z_\\][\w\\]*::[a-z_]\w*[ \t]*\(/i;
  if (/^(?:\$[a-z_\x80-\xff]|\/[/*])/i.test(head) || staticCall.test(head)) return true;
  const statement = /^(?:echo|print|return|yield|throw|include(?:_once)?|require(?:_once)?)\b[ \t]*/i.exec(head);
  if (statement) {
    const expr = head.slice(statement[0].length);
    if (expr[0] === '[') return phpGroup(expr, 0);
    if (/^["'`]/.test(expr)) {
      const end = afterQuote(expr, 0, expr[0], true);
      return /^[ \t]*(?:[.,][^;\r\n]+)?;/.test(expr.slice(end));
    }
    return /^(?:\$|<<<|(?:true|false|null|\d+|\([^)\r\n]*\))[ \t]*;)/i.test(expr) ||
      phpCall(expr) || staticCall.test(expr);
  }
  return phpCall(head) ||
    /^(?:(?:final|abstract|readonly)\s+)*(?:class|interface|trait)\s+\w+\b\s*(?:(?:extends|implements)\s+[\w\\][\w\\,\s]*)?\{/i.test(head) ||
    /^enum\s+\w+(?:\s*:\s*(?:string|int))?\s*\{/i.test(head) ||
    /^namespace\s+[\w\\]+\s*[;{]/i.test(head) ||
    /^use\s+(?:function\s+|const\s+)?[\w\\]+(?:\s+as\s+\w+)?\s*;/i.test(head) ||
    /^function\s+&?\w+\s*\([^)\r\n]*\)\s*(?::\s*\??[\w\\|&]+\s*)?\{/i.test(head) ||
    /^declare\s*\(\s*\w+\s*=/i.test(head) ||
    /^(?:const|static|public|private|protected)\s+(?:\$|function\b|const\b|readonly\b|\??[\w\\|&]+\s+\$|[a-z_]\w*\s*=)/i.test(head);
}

function* commentRows(source, filename, extended) {
  const language = detectLanguage(filename);
  if (language === 'unknown') return yield* rows(source, unknownComments(source, extended));
  if (language === 'hash' && /(?:^|[/\\])\.env(?:\.|$)|\.env$/i.test(filename)) {
    return yield* rows(source, envComments(source));
  }
  if (language === 'hash' && source.includes('://') && source.includes('#')) {
    const spans = extractComments(maskHashUrlFragments(source), { filename, language, extended });
    return yield* rows(source, spans.map(s => hashSpan(source, s.startOffset, s.endOffset)));
  }
  if (language !== 'php') return yield* rows(source, extractComments(source, { filename, language, extended }));

  const head = source.trimStart();
  const prefix = !head.startsWith('<?') && phpSnippet(head) ? '<?php\n' : '';
  if (!prefix && !source.includes('<?')) {
    return yield* rows(source, extractComments(source, { filename, language: 'html', extended }));
  }
  const input = prefix + source;
  if (prefix && !source.includes('?>')) {
    return yield* rows(source, extractComments(input, { filename, language, extended }), prefix.length);
  }

  // An HTML comment may itself contain PHP, so merge rows rather than whole blocks.
  const { htmlView, phpView } = phpViews(input);
  const php = rows(source, extractComments(phpView, { filename, language, extended }), prefix.length);
  let current = php.next().value;
  for (const html of rows(source, extractComments(htmlView, { language: 'html', extended }), prefix.length)) {
    while (current && current.offset < html.offset) {
      yield current;
      current = php.next().value;
    }
    yield html;
  }
  if (current) yield current;
  yield* php;
}

// Git counts LF only. One forward cursor tracks both coordinates.
export function* commentLines(source, filename, { extended = false } = {}) {
  const breaks = /\r\n?|\n/g;
  let next = breaks.exec(source);
  let line = 1, gitLine = 1;
  for (const { offset, body, opener, closed } of commentRows(source, filename, extended)) {
    while (next && next.index < offset) {
      line++;
      if (next[0] !== '\r') gitLine++;
      next = breaks.exec(source);
    }
    yield { line, gitLine, body, opener, closed };
  }
}
