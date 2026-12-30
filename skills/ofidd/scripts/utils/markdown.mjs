import {
  fromMarkdown, frontmatter, frontmatterFromMarkdown, gfm, gfmFromMarkdown,
  GithubSlugger, decodeNamedCharacterReference,
} from './vendor/markdown.mjs';
import { isMap, isAlias, isPair, isScalar, parseDocument, visit } from './vendor/yaml.mjs';

export function* nodes(node) {
  const stack = [node];
  while (stack.length) {
    const current = stack.pop();
    yield current;
    if (!current.children) continue;
    for (let i = current.children.length - 1; i >= 0; i--) stack.push(current.children[i]);
  }
}

export function decodePercent(value) {
  return value.replace(/(?:%[\da-f]{2})+/gi, encoded => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  });
}

export function span({ position: { start, end } }) {
  return { startLine: start.line, endLine: end.line, start: start.offset, end: end.offset };
}

// Test for a brace-delimited call with three forward searches. Backtracking
// over repeated incomplete expressions can otherwise dominate YAML parsing.
function containsCall(text) {
  const brace = text.indexOf('{');
  const paren = brace < 0 ? -1 : text.indexOf('(', brace + 1);
  return paren >= 0 && text.includes(')}', paren + 1);
}

// Validate the syntax tree without constructing JS objects or expanding aliases.
// Flow sets and plain Markdown examples can also be syntactically valid YAML.
export function yamlMapping(value) {
  // Accept a flow collection's closing delimiter aligned with the outer key.
  value = value.replace(/\r\n?/g, '\n').replace(/(^|\n)([}\]],)/g, '$1 $2');
  const doc = parseDocument(value, { prettyErrors: false });
  if (!isMap(doc.contents) || doc.errors.length || doc.warnings.length) return false;
  const tabs = [...value.matchAll(/(?:^|\n) *\t/g)].map(match => match.index + match[0].length - 1);
  const anchors = new Set();
  let tab = 0;
  let valid = true;
  visit(doc, (key, node) => {
    if (node?.anchor) anchors.add(node.anchor);
    if (node?.type?.startsWith('BLOCK_')) {
      while (tabs[tab] >= node.range[0] && tabs[tab] < node.range[1]) tab++;
    }
    const markdown = node?.type === 'PLAIN' && (
      /^~~~|!\[|\]\(/.test(node.source) || containsCall(node.source) ||
      /\n *(?:[>+*-]|\d+[.)])[ \t]/.test(value.slice(node.range[0], node.range[1])) ||
      (/^(?:\+|\d+[.)])[ \t]/.test(node.source) && value[beforeSpace(value, node.range[0], true) - 1] === '\n') ||
      (key === 'key' && /^(?:[-+*] |__|_.*_)/.test(node.source)));
    if (markdown || (isAlias(node) && !anchors.has(node.source)) ||
        (isPair(node) && (!isScalar(node.key) || node.value === null))) {
      valid = false;
      return visit.BREAK;
    }
  });
  return valid && tab === tabs.length;
}

// A definition may immediately follow prose in the documents checked for links.
// Reuse micromark's own definition construct at that flow boundary.
const interruptDefinition = {
  tokenize(effects, ok, nok) {
    return effects.attempt(this.parser.constructs.contentInitial, ok, nok);
  },
};

// Preserve source spelling for diagnostics. mdast's URL is already decoded.
function destination(token) {
  const node = this.stack.at(-1);
  node.raw = this.sliceSerialize(token);
  node.destinationStart = token.start.offset;
}

function title(token) {
  const raw = this.sliceSerialize(token);
  if (/[\r\n]\s*[\r\n]/.test(raw.replace(/\r\n/g, '\n'))) this.stack.at(-1).invalidTitle = true;
  if (!raw.startsWith('(')) return;
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] === '(' && !escaped(raw, i)) {
      this.stack.at(-1).invalidTitle = true;
      return;
    }
  }
}

// Enable just CommonMark HTML block condition 2. Delegate the comment,
// line endings and container boundaries to micromark's own flow tokenizer.
// Body checks also accept code spans continued over a comment-looking line.
function htmlCommentFlow(input, preserveSpans) {
  const lineEnd = /[ \t]*(?:\r|\n|$)/y;
  let from = 0, close = -1, hasSuffix = false;
  return { concrete: true, tokenize(effects, ok, nok) {
    const at = this.now().offset;
    if (!input.startsWith('<!--', at) || (preserveSpans && this.interrupt)) return nok;
    // Native flow consumes the entire closing line. Leave a nonblank
    // suffix to inline parsing so its code, titles and tags remain visible.
    // Nested openers share a single forward search for their closer.
    // If a tentative frontmatter parse is discarded, offsets restart.
    if (at < from || at + 2 > close) {
      from = at;
      close = input.indexOf('-->', at + 2);
      if (close < 0) close = input.length;
      lineEnd.lastIndex = close + 3;
      hasSuffix = close < input.length && !lineEnd.test(input);
    }
    if (hasSuffix) return nok;
    const html = this.parser.constructs.flow[60].find(c => c.name === 'htmlFlow');
    return html.tokenize.call(this, effects, ok, nok);
  } };
}

// Feed JSX comments to micromark as literal text. One token per comment
// avoids repeatedly merging adjacent emphasis and autolink tokens. This
// construct runs only in text, never inside an actual Markdown code span.
function jsxComments(source) {
  const ends = new Map();
  // Pair exact delimiter runs on each line. JSX quotes close even after
  // a backslash, and unmatched punctuation in prose cannot hide a comment.
  const previous = new Map(), paired = new Map();
  for (const { 0: value, index } of source.matchAll(/`+|["'\r\n]/g)) {
    if (value === '\r' || value === '\n') previous.clear();
    else {
      if (previous.has(value)) paired.set(previous.get(value), index + value.length);
      previous.set(value, index);
    }
  }
  const token = /\{[ \t]*\/(\*+)|`+|["']/g;
  const close = /\*\/[ \t]*\}?|[\r\n]/g;
  let match, next;
  while ((match = token.exec(source))) {
    const [value, stars] = match;
    if (escaped(source, match.index)) continue;
    if (!stars) {
      const prev = source[beforeSpace(source, match.index) - 1];
      if (value[0] === '`' || prev === '{') token.lastIndex = paired.get(match.index) ?? token.lastIndex;
      else if (prev === '=') token.lastIndex = jsxQuoteEnd(source, match.index) || token.lastIndex;
      continue;
    }
    const body = token.lastIndex - stars.length + 1;
    if (!next || next.index < body) {
      close.lastIndex = body;
      next = close.exec(source) ?? { index: source.length };
    }
    if (next[0]?.endsWith('}')) token.lastIndex = close.lastIndex;
    ends.set(match.index, token.lastIndex);
  }
  return { text: { 123: { tokenize(effects, ok, nok) {
    const end = ends.get(this.now().offset);
    if (!end) return nok;
    const consume = code => {
      if (code === null || code <= -3 || this.now().offset >= end) {
        effects.exit('codeTextData');
        return ok(code);
      }
      effects.consume(code);
      return consume;
    };
    effects.enter('codeTextData');
    return consume;
  } } } };
}

export function parseMarkdown(source, {
  inlineHtml = false, links = false, previous, recovery = false, toml = false, mappingOnly = true,
  skeleton = false, jsx = false,
} = {}) {
  const bom = source.startsWith('\uFEFF');
  let input = bom ? source.slice(1) : source;
  // Preserve ordinary nesting, including empty lines inside quoted fences.
  // Limit stack copies only for extreme, content-free chains of quote marks.
  if (links && input.includes('>')) {
    input = input.replace(/(^|\r\n?|\n)( {0,3}(?:>[ \t]*){32})((?:>[ \t]*)+)(?=[\r\n]|$)/g,
      (_, newline, prefix, extra) => newline + prefix + ' '.repeat(extra.length));
  }
  // The MDX prepass only needs CommonMark literals. Running GFM on
  // unmasked attribute expressions repeatedly splices adjacent text tokens.
  const extensions = skeleton ? [] : [gfm()];
  const mdastExtensions = skeleton ? [] : [gfmFromMarkdown()];
  // Inapplicable autolink rules fragment prose into adjacent data
  // tokens that micromark then repeatedly splices back together.
  if (jsx && !skeleton) {
    const { text } = extensions[0];
    const possible = { emailAutolink: input.includes('@'), protocolAutolink: /https?:\/\//i.test(input), wwwAutolink: /www\./i.test(input) };
    for (const code of Object.keys(text)) text[code] = text[code].filter(rule => possible[rule.name] !== false);
  }
  if (jsx && /\{\s*\/\*/.test(input)) extensions.push(jsxComments(input));
  if (skeleton) extensions.push({ disable: { null: ['htmlText'] } });
  // Keep identifying uses when a formerly valid definition was deleted.
  if (previous?.size) {
    const seeded = new WeakSet();
    const seed = { tokenize(effects, ok, nok) {
      if (!seeded.has(this.parser)) {
        for (const key of previous.keys()) this.parser.defined.push(key.toUpperCase());
        seeded.add(this.parser);
      }
      return nok;
    } };
    extensions.push({ text: { 33: seed, 91: seed } });
  }
  if (links) extensions.push({ flow: { 91: interruptDefinition } });
  mdastExtensions.push({ exit: {
    resourceDestination: destination, definitionDestination: destination,
    resourceTitle: title, definitionTitle: title,
  } });
  if (inlineHtml || links) {
    extensions.push({ disable: { null: ['htmlFlow'] } });
    if (input.includes('<!--')) extensions.push({ flow: { 60: htmlCommentFlow(input, !links && input.includes('`')) } });
  }
  if (recovery) extensions.push({ disable: { null: ['setextUnderline'] } });
  const parse = () => fromMarkdown(input, { extensions, mdastExtensions });
  let tree;
  if (!recovery && /^(?:---|\+\+\+)[ \t]*(?:\r?\n|\r)/.test(input)) {
    const close = /(?:^|\r\n?|\n)(---|\.\.\.)[ \t]*(?=\r|\n|$)/.exec(input.slice(3))?.[1];
    const matter = input.startsWith('+++') ? (toml && 'toml') :
      close && { type: 'yaml', fence: { open: '---', close } };
    if (matter) {
      extensions.push(frontmatter(matter));
      mdastExtensions.push(frontmatterFromMarkdown(matter));
      tree = parse();
      const first = tree.children[0];
      // Only placeholder checks need to distinguish a mapping from prose
      // between rules. Header and link checks skip delimited metadata.
      if (mappingOnly && first?.type === 'yaml' && !yamlMapping(first.value)) {
        extensions.pop();
        mdastExtensions.pop();
        tree = undefined;
      }
    }
  }
  tree ??= parse();
  if (bom) {
    for (const node of nodes(tree)) {
      if (node.destinationStart !== undefined) node.destinationStart++;
      for (const point of Object.values(node.position ?? {})) {
        point.offset++;
        if (point.line === 1) point.column++;
      }
    }
  }
  return tree;
}

export function decodeEntities(text) {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([a-fA-F\d]{1,6})|([a-zA-Z]\w+));/g,
    (raw, decimal, hex, name) => {
      if (name) return decodeNamedCharacterReference(name) || raw;
      const n = decimal ? Number(decimal) : Number.parseInt(hex, 16);
      return n && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\uFFFD';
    });
}

function headingText(node) {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'break') return ' ';
  return node.children?.map(headingText).join('') ?? '';
}

export function headingSlugs(tree) {
  const slugger = new GithubSlugger();
  const slugs = new Set();
  for (const node of nodes(tree)) {
    if (node.type !== 'heading') continue;
    const title = headingText(node).replaceAll('\uFFFC', '').replace(/[ \t]*[\r\n]+\s*/g, ' ').trim();
    if (title) slugs.add(slugger.slug(title));
  }
  return slugs;
}

function literalRanges(source, tree, { recovery = false, html = true } = {}) {
  const ranges = [];
  const lastClose = source.lastIndexOf('-->');
  for (const node of nodes(tree)) {
    if (node.type !== 'definition' && node.destinationStart !== undefined) {
      ranges.push({ start: node.destinationStart, end: node.position.end.offset });
    } else if (node.type === 'link' && node.position && node.children[0]?.position?.start.offset === node.position.start.offset) {
      // GFM ends a bare URL at the '<' of an adjacent comment-like suffix.
      const { start, end } = span(node);
      const suffix = end + 2 > lastClose && source.startsWith('<!--', end);
      ranges.push({ start, end: suffix ? end + 4 : end, url: true });
    } else if (['yaml', 'toml', 'inlineCode', 'definition'].includes(node.type) ||
        (node.type === 'code' && (!recovery || fenced(node, source))) ||
        (html && node.type === 'html' && /^<[a-z]/i.test(node.value))) {
      ranges.push(span(node));
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}

function htmlBlocks(source, tree) {
  const blocks = [];
  const nativeTags = new Set(), code = [];
  let paragraph, checkedThrough = 0;
  function add(tag, recovered = false) {
    const name = !tag.value.endsWith('/>') && /^<(pre|script|style)(?=[\s>])/i.exec(tag.value)?.[1];
    if (name || recovered) blocks.push({ ...span(tag), tag, name, recovered });
  }
  for (const node of nodes(tree)) {
    if (node.type === 'paragraph') paragraph = node;
    if (node.type === 'code' || node.type === 'inlineCode') code.push(span(node));
    if (node.type === 'html') {
      nativeTags.add(node.position.start.offset);
      add(node);
    }
    if (node.type !== 'blockquote' || node.position.start.offset < checkedThrough) continue;
    // A column-one > can finish a tag from the preceding paragraph, or
    // another tag inside this same quote. Validate the whole run once.
    checkedThrough = node.position.end.offset;
    if (paragraph?.position.end.line !== node.position.start.line - 1) continue;
    const from = paragraph.position.start;
    let through = paragraph.position.end.line;
    const input = source.slice(from.offset, checkedThrough);
    if (!input.includes('<') || !/[\r\n]>/.test(input)) continue;
    const parsed = fromMarkdown(input, { extensions: [{ disable: { null: ['blockQuote', 'htmlFlow'] } }] });
    for (const tag of nodes(parsed)) {
      if (tag.type !== 'html' || !/^<[a-z]/i.test(tag.value) || !/[\r\n]>$/.test(tag.value)) continue;
      for (const point of Object.values(tag.position)) {
        point.offset += from.offset;
        point.line += from.line - 1;
      }
      if (tag.position.start.line > through) continue;
      through = tag.position.end.line;
      add(tag, true);
    }
  }
  // In an actual quoted tag, mdast already consumed the quote markers
  // and kept the complete attributes. Prefer that interpretation.
  let index = 0;
  return blocks.filter(block => {
    if (!block.recovered) return true;
    while (code[index]?.end <= block.start) index++;
    return !nativeTags.has(block.start) && !(code[index]?.start <= block.start);
  });
}

// Comments can cross Markdown block boundaries. Only an opener outside a
// literal starts a mask, even when its body later looks like a fence or heading.
function* comments(source, tree, jsx = false, recovery = false, blocks = [], literals = literalRanges(source, tree, { recovery })) {
  let end = 0;
  let index = 0;
  let invalidThrough = 0;
  const open = jsx ? /<!--|\{\s*\/\*/g : /<!--/g;
  // A raw element and an HTML comment can contain each other's delimiters.
  // Consume whichever starts first, skipping every opener inside that range.
  const candidates = [...source.matchAll(open)].map(match => ({ start: match.index, match }));
  for (const { start, match, tag, name, end: tagEnd } of candidates.concat(blocks).sort((a, b) => a.start - b.start)) {
    if (start < end) continue;
    if (tag) {
      end = tagEnd;
      if (name) {
        const close = new RegExp('</' + name + '\\s*>', 'ig');
        close.lastIndex = end;
        end = close.test(source) ? close.lastIndex : source.length;
      }
      yield { start, end, tag, name };
      continue;
    }
    // A literal opened inside a comment cannot extend beyond that comment.
    while (literals[index]?.end <= start || literals[index]?.start < end) index++;
    if (literals[index]?.start <= start || escaped(source, start)) continue;
    const html = match[0] === '<!--';
    if (!html && start < invalidThrough) continue;
    const close = html ? /-->/g : /\*\//g;
    close.lastIndex = start + match[0].length;
    if (html) close.lastIndex -= 2; // Also recognize <!--> and <!--->.
    const closed = close.test(source);
    if (closed && !html) {
      const brace = /^\s*\}/.exec(source.slice(close.lastIndex));
      if (!brace) {
        // Every candidate before this same first closer also lacks a brace.
        invalidThrough = close.lastIndex - 2;
        continue;
      }
      close.lastIndex += brace[0].length;
    }
    end = closed ? close.lastIndex : source.length;
    const preceding = literals[index - 1];
    yield { start, end, closed, afterUrl: preceding?.url && preceding.end === start };
  }
}

// Only inline and cross-container comments can split a provisional block.
// Once a literal leaks out of one, no later range in that tree is reliable.
function firstLeakingComment(input, tree, options) {
  const literals = literalRanges(input, tree, options);
  let i = 0;
  for (const range of comments(input, tree, false, options.recovery, htmlBlocks(input, tree), literals)) {
    if (range.tag || !range.closed) continue;
    while (literals[i]?.start < range.end) {
      const literal = literals[i++];
      if (literal.start > range.start && literal.end > range.end) {
        // Keep the original marker widths when resuming a list continuation.
        let markers = '';
        for (const node of nodes(tree)) {
          if (node.position?.start.offset >= range.end) break;
          if (node.type !== 'listItem' || node.position.end.offset < range.end) continue;
          const { offset, column } = node.position.start;
          const marker = /^(?:[-+*]|\d+[.)])[ \t]*/.exec(input.slice(offset))[0];
          markers = markers.padEnd(column - 1) + marker;
        }
        return { ...range, markers };
      }
    }
  }
}

// Start with one full pass. After a leak, resume at its closer and double
// the lookahead until a complete leaking comment is found or EOF is reached.
// Each restart advances over the offending input. Keep physical columns
// intact without copying already resolved paragraphs into the next parse.
function commentProjection(source, options) {
  const mode = { ...options, inlineHtml: true };
  const tree = parseMarkdown(source, mode);
  const last = source.lastIndexOf('<!--');
  if (last < 0) return { source, tree };
  let leak = firstLeakingComment(source, tree, options);
  if (!leak) return { source, tree };

  const lastTick = source.lastIndexOf('`'), lastAngle = source.lastIndexOf('>');
  const lastLink = Math.max(source.lastIndexOf(')'), source.lastIndexOf(']'));
  const ranges = [];
  while (leak) {
    ranges.push(leak);
    const cursor = leak.end;
    if (cursor > last) break;
    let line = cursor;
    while (line && !/[\r\n]/.test(source[line - 1])) line--;
    const indent = Math.min(columns(leak.markers), cursor - line);
    const prefix = (leak.markers ? leak.markers + 'x\n' : '') +
      ' '.repeat(indent) + '\uFFFC'.repeat(cursor - line - indent);
    // An incomplete literal or raw element can cover the entire window.
    // Grow from the same cursor until we see a definite leak or EOF.
    let width = Math.max(256, prefix.length);
    do {
      const limit = Math.min(source.length, cursor + width);
      const input = prefix + source.slice(cursor, limit);
      const window = parseMarkdown(input, mode);
      leak = firstLeakingComment(input, window, options);
      if (leak) {
        // A truncated paragraph may still become an inline literal. Wait
        // for the rest of that paragraph before treating its opener as prose.
        const blank = /(?:\r\n|\r(?!\n)|\n)[ \t]*[\r\n]/g;
        let from = 0, gap;
        while ((gap = blank.exec(input)) && gap.index < leak.start) from = blank.lastIndex;
        // A complete literal cannot grow with the window. Only unmatched
        // openers with a possible later closer need more lookahead.
        let before = '';
        for (const node of nodes(window)) {
          if (!node.position) continue;
          if (node.position.start.offset >= leak.start) break;
          if (['code', 'heading', 'thematicBreak'].includes(node.type) && node.position.end.offset <= leak.start) {
            from = Math.max(from, node.position.end.offset);
            before = '';
            continue;
          }
          if (!['inlineCode', 'html', 'link', 'image', 'linkReference', 'imageReference', 'definition'].includes(node.type)) continue;
          const { start, end } = span(node);
          if (start < from || end > leak.start) continue;
          before += input.slice(from, start);
          from = end;
        }
        before += input.slice(from, leak.start);
        let brackets = 0;
        for (const ch of before) {
          if (ch === '[') brackets++;
          else if (ch === ']' && brackets) brackets--;
        }
        const end = cursor - prefix.length + leak.end;
        if (limit < source.length && !gap && ((lastTick > end && before.includes('`')) ||
            (lastAngle > end && /(?<!\w)<[a-z][\w:.-]*(?=[\s/>]|$)/i.test(before)) || (lastLink > end && brackets))) {
          leak = undefined;
        } else {
          leak.continuation = before.includes('`') && input.slice(leak.end, gap?.index).includes('`');
          leak.start += cursor - prefix.length;
          leak.end += cursor - prefix.length;
        }
      }
      if (limit === source.length) break;
      width *= 2;
    } while (!leak);
  }
  const masked = maskRanges(source, ranges);
  return { source: masked, tree: parseMarkdown(masked, mode) };
}

function maskRanges(source, ranges) {
  const pieces = [];
  let cursor = 0;
  for (const { start, end, afterUrl, continuation } of ranges) {
    const prefix = beforeSpace(source, start, true);
    const raw = source.slice(start, end);
    // Preserve lazy prose continuations, but leave a block boundary before
    // an indented code example after a multiline comment.
    // A comment alone after a quote marker must not pull the following
    // unquoted paragraph into that quote as a lazy continuation.
    const quote = source[prefix - 1] === '>' && (prefix === 1 || /[\r\n]/.test(source[prefix - 2]));
    const inline = prefix && !quote && !/[\r\n]/.test(source[prefix - 1]) && /[\r\n]/.test(raw) &&
      !/^[ \t]*(?:\r\n?|\n)(?: {4}| {0,3}\t)/.test(source.slice(end));
    const replacement = raw.replace(/[^\r\n]+/g, (part, at) => {
      // Keep mask glyphs out of the adjacent GFM URL on reparse.
      if (afterUrl && at === 0) return ' '.repeat(part.length);
      const trailing = /^[ \t]*[^ \t\r\n]/.test(source.slice(start + at + part.length));
      return (inline || trailing || continuation ? '\uFFFC' : ' ').repeat(part.length);
    });
    pieces.push(source.slice(cursor, start), replacement);
    cursor = end;
  }
  return pieces.join('') + source.slice(cursor);
}

export function markdownBody(source, { jsx = false, header = false, recovery = false } = {}) {
  const options = { jsx, toml: header, mappingOnly: !header, inlineHtml: !header && !recovery, recovery };
  let tree;
  const raw = /<(?:pre|script|style)(?=[\s>])/i.test(source);
  if (source.includes('<!--') || (jsx && source.includes('{')) || (recovery && raw)) {
    const { source: projected, tree: inline } = commentProjection(source, options);
    // A literal on a continuation line must not start an HTML flow block
    // when we parse the surrounding document again after removing comments.
    if (header || recovery) {
      const chars = source.split('');
      for (const node of nodes(inline)) {
        if (node.type !== 'inlineCode' || !node.value.includes('<')) continue;
        const { start, end } = span(node);
        for (const match of source.slice(start, end).matchAll(/<!--|<(?:pre|script|style)(?=[\s>])/gi)) chars[start + match.index] = 'x';
      }
      source = chars.join('');
    }
    const visible = [];
    let offset = 0, leading = true;
    const blocks = htmlBlocks(projected, inline);
    // Use the projection only for literal lookup. Always consume original
    // delimiters once, in source order, including comments without ticks.
    for (const { start, end, closed, tag, name } of comments(source, inline, jsx, recovery, blocks)) {
      if (tag && (!recovery || !name)) continue;
      if (!closed && !header && !recovery) return null;
      const chunk = source.slice(offset, start);
      const breaks = source.slice(start, end).replace(/[^\r\n]/g, '');
      visible.push(chunk, breaks);
      offset = end;
      // Only inspect the new chunk. Reading the accumulated prefix here
      // would repeatedly flatten it for documents with many comments.
      if (!header && !recovery) {
        const tail = beforeSpace(chunk, chunk.length, true);
        leading = breaks.length > 0 || (tail ? /[\r\n]/.test(chunk[tail - 1]) : leading);
        if (leading) while (source[offset] === ' ' || source[offset] === '\t') offset++;
      }
    }
    if (offset) source = visible.join('') + source.slice(offset);
    else if (options.inlineHtml) tree = inline;
  }
  tree ??= parseMarkdown(source, options);
  const lines = source.split(/\r\n?|\n/);
  if (!header && !recovery) {
    // A standalone multiline comment opener is scaffolding in a placeholder
    // document. Keep its literal AST and all line numbers for other callers.
    for (const block of tree.children) {
      if (block.type !== 'paragraph' || block.children.length !== 1) continue;
      const only = block.children[0];
      if (only.type === 'inlineCode' && only.value.trim() === '<!--' && /[\r\n]/.test(only.value)) {
        lines.fill('', block.position.start.line - 1, block.position.end.line);
      }
    }
  }
  const first = tree.children[0];
  const start = ['toml', 'yaml'].includes(first?.type) ? first.position.end.line : 0;
  return { tree, lines, start, source };
}

export function headerLines(source) {
  const body = markdownBody(source, { header: true });
  const { tree, lines, start } = body;
  // A tag's closing angle bracket at the left margin is not a quote marker.
  for (const { tag, name } of htmlBlocks(body.source, tree)) {
    if (name) continue;
    const i = tag.position.end.line - 1;
    lines[i] = lines[i].replace(/^([ \t]*)>/, '$1x');
  }
  const codeContinuations = new Set();
  const boundaries = new Set();
  for (const node of nodes(tree)) {
    if (['root', 'blockquote', 'listItem'].includes(node.type)) {
      for (const child of node.children) {
        if (child.type === 'html') boundaries.add(child.position.start.line - 1);
      }
    }
    if (!node.position) continue;
    const { startLine, endLine } = span(node);
    if (node.type === 'inlineCode') {
      for (let i = startLine; i <= endLine; i++) {
        if (i > startLine) codeContinuations.add(i - 1);
        const left = i === startLine ? node.position.start.column - 1 : 0;
        const right = i === endLine ? node.position.end.column - 1 : lines[i - 1].length;
        lines[i - 1] = lines[i - 1].slice(0, left) + 'x'.repeat(right - left) + lines[i - 1].slice(right);
      }
    } else if (node.type === 'heading') {
      boundaries.add(endLine - 1);
    } else if (node.type === 'thematicBreak' || node.type === 'code') boundaries.add(startLine - 1);
  }
  const title = tree.children[start ? 1 : 0];
  let offset = title?.type === 'heading' && title.depth === 1 &&
    title.position.end.line - title.position.start.line <= 1 ? title.position.end.line : start;
  while (offset < lines.length && !lines[offset].trim()) offset++;
  return { lines, start: offset, codeContinuations, boundaries };
}

function columns(prefix, width = 0) {
  for (const ch of prefix) width += ch === '\t' ? 4 - width % 4 : 1;
  return width;
}

// A list fence in a PR example can lose its indentation partway through.
// Consume the whole example before parsing the section, so a dedented
// closer cannot be mistaken for another opener. Quoted fences stay scoped
// to their blockquotes by the Markdown parser.
function recoveryExamples(markdown) {
  if (!/(?:`{3,}|~{3,})/.test(markdown)) return markdown;
  markdown = markdown.replace(/\r\n?/g, '\n');
  const lines = markdown.split('\n');
  // Resolve literals only within disjoint runs of prose. A root or list
  // fence separates runs even if its closer lost the list indentation.
  // A backtick in the info string rules out a fence, including a
  // triple-backtick inline span containing a literal comment delimiter.
  const items = [0];
  const markerLine = /^([ \t]*)(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*(?:`{3,}[^`]*$|~{3,})/;
  const boundary = line => {
    const match = markerLine.exec(line);
    return match && columns(match[1]) <= items.at(-1) + 3;
  };
  const blank = /^[ \t]*$/;
  let segStart = 0, segEnd = -1, segOffset = 0, skip = 0;
  let protectedRanges = [];
  const rawTags = new Map();
  function lookup(index) {
    segEnd = index;
    while (segEnd + 1 < lines.length && !blank.test(lines[segEnd + 1]) && !boundary(lines[segEnd + 1])) segEnd++;
    const segment = '\uFFFC'.repeat(skip) + lines.slice(segStart, segEnd + 1).join('\n').slice(skip);
    const { source, tree } = commentProjection(segment, { recovery: true });
    protectedRanges = literalRanges(source, tree, { recovery: true });
    rawTags.clear();
    for (const block of htmlBlocks(source, tree)) {
      if (block.name) rawTags.set(block.start + segOffset, block);
      else protectedRanges.push(block);
    }
    protectedRanges.sort((a, b) => a.start - b.start);
    next = 0;
  }
  let next = 0, offset = 0;
  const marker = /(?:[-+*]|\d{1,9}[.)])[ \t]+/y;
  let fence, opaque, tagEnd = 0;
  for (const [index, line] of lines.entries()) {
    const start = offset;
    offset += line.length + 1;
    if (fence || blank.test(line) || boundary(line)) {
      segStart = index + 1;
      segOffset = offset;
      skip = 0;
    }
    if (fence) {
      const close = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[2][0] === fence.char && close[2].length >= fence.length &&
          columns(close[1]) <= fence.maxIndent) fence = undefined;
      lines[index] = '';
      continue;
    }
    if (!opaque && line.trim()) {
      let at = /^[ \t]*/.exec(line)[0].length;
      let indent = columns(line.slice(0, at));
      while (items.at(-1) > indent) items.pop();
      marker.lastIndex = at;
      while (indent <= items.at(-1) + 3 && marker.test(line)) {
        indent = columns(line.slice(at, marker.lastIndex), indent);
        at = marker.lastIndex;
        items.push(indent);
      }
      const open = /^(`{3,}|~{3,})(.*)$/.exec(line.slice(at));
      if (open && indent <= items.at(-1) + 3 && !(open[1][0] === '`' && open[2].includes('`'))) {
        fence = { char: open[1][0], length: open[1].length, maxIndent: items.at(-1) + 3 };
        lines[index] = '';
        continue;
      }
    }
    // Delimiters inside a comment or raw HTML example cannot open a fence.
    // Leave the regions themselves for markdownBody's normal removal.
    if (!line.includes('<') && !opaque) continue;
    // Opening tags come from mdast, including their quoted attributes.
    // Scan only delimiters here, never a suffix looking for a missing ">".
    for (const token of line.matchAll(/<!---?>|<!--|-->|<\/(pre|script|style)\s*>|</gi)) {
      const at = start + token.index;
      if (at < tagEnd) continue;
      if (opaque) {
        if (opaque === 'comment' ? token[0].endsWith('-->') : token[1]?.toLowerCase() === opaque) {
          opaque = undefined;
          // The segment may have started inside an earlier opaque region.
          // Its unmatched delimiters cannot affect subsequent prose.
          if (index > segEnd) {
            segStart = index;
            segOffset = start;
            skip = token.index + token[0].length;
          }
        }
        continue;
      }
      if (index > segEnd && index >= segStart) lookup(index);
      const tag = rawTags.get(at);
      if (tag) {
        tagEnd = segOffset + tag.end;
        opaque = tag.name.toLowerCase();
        continue;
      }
      const local = at - segOffset;
      while (protectedRanges[next]?.end <= local) next++;
      if ((index <= segEnd && protectedRanges[next]?.start <= local) || escaped(line, token.index)) continue;
      if (token[0] === '<!--') opaque = 'comment';
    }
  }
  return lines.join('\n');
}

export function inspectRecoverySection(markdown) {
  markdown = recoveryExamples(markdown);
  const { tree, source } = markdownBody(markdown, { recovery: true });
  let hasHeading = false;
  for (const block of tree.children) {
    if (block.type === 'heading' && block.depth <= 2) {
      if (hasHeading) break;
      const { start, end } = span(block);
      const heading = source.slice(start, end);
      hasHeading = /^##\s+Rollback\s*\/\s*Recovery(?:\s*\(optional\))?(?:[ \t]+#+)?\s*$/i.test(heading);
    } else if (hasHeading && hasContent(block, source)) return { hasHeading, hasNote: true };
  }
  return { hasHeading, hasNote: false };
}

function fenced(node, source) {
  return /^(?:`{3,}|~{3,})/.test(source.slice(node.position.start.offset));
}

const containerPrefix = /^(?:[ \t]*(?:>[ \t]?|(?:[-*+]|\d+[.)])(?:[ \t]+|$)))*/;
const emptyScaffolding = /^(?:\[x?\]|-{3,}|\*{3,}|_{3,})?$/i;

function hasContent(node, source) {
  if (node.type === 'code') {
    if (fenced(node, source)) return false;
    // Indented recovery notes are prose, subject to the same scaffolding checks.
    const body = node.value.replace(/^[ \t]+/gm, '');
    return hasContent(parseMarkdown(body, { recovery: true }), body);
  }
  if (node.type === 'heading' || node.type === 'thematicBreak') return false;
  if (node.children) return node.children.some(child => hasContent(child, source));
  if (node.type === 'break') return false;
  if (node.type === 'inlineCode') return true;
  const value = node.value;
  return value === undefined || value.split(/\r\n?|\n/).some(line => {
    const stripped = line.replace(containerPrefix, '');
    return !emptyScaffolding.test(stripped.replace(/\s/g, ''));
  });
}

function escaped(text, start) {
  let i = start;
  while (text[i - 1] === '\\') i--;
  return (start - i) % 2 === 1;
}

function stringEnd(text, start, js) {
  if (js.strings.has(start)) return js.strings.get(start);
  const quote = text[start];
  // Only a same-delimiter quote skipped by an escape has the same next
  // closer. Memoize those exact starts, including failures, never a prefix.
  const starts = [start];
  let end;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') {
      if (text[++i] === quote) starts.push(i);
    } else if (text[i] === quote) {
      end = i + 1;
      break;
    } else if (quote !== '`' && /[\r\n]/.test(text[i])) break;
  }
  for (const at of starts) js.strings.set(at, end);
  return end;
}

// A later expression may start inside a comment skipped by an earlier
// scan. Index overlapping openers in source order, sharing the same closer.
function blockEnd(text, start, js) {
  if (!js.blockEnds) {
    js.blockEnds = new Map();
    let close = -1;
    for (const { index } of text.matchAll(/\/\*/g)) {
      if (index + 2 > js.lastBlockClose) break;
      if (index + 2 > close) close = text.indexOf('*/', index + 2);
      js.blockEnds.set(index, close + 2);
    }
  }
  return js.blockEnds.get(start);
}

function lineEnd(text, start, js) {
  if (!js.lineEnds) {
    js.lineEnds = new Map();
    const newline = /[\r\n\u2028\u2029]/g;
    let end = -1;
    for (const { index } of text.matchAll(/(?=\/\/)/g)) {
      if (index >= end) {
        newline.lastIndex = index + 2;
        end = newline.exec(text)?.index ?? text.length;
      }
      js.lineEnds.set(index, end);
    }
  }
  return js.lineEnds.get(start);
}

function jsLineComment(text, index) {
  return text.startsWith('//', index) &&
    !(index >= 2 && text[index - 1] === ':' && /[a-z\d+.-]/i.test(text[index - 2]));
}

// JSX quoted attributes close at the next quote, even after a backslash.
function jsxQuoteEnd(text, start) {
  return text.indexOf(text[start], start + 1) + 1;
}

// Skip quoted delimiters and comments while balancing JSX attribute values
// and finding the boundary of an MDX expression or module statement.
function jsEnd(text, start, statement, js) {
  const { braces, blocks, failedBrace, failedStatement } = js;
  if ((statement ? failedStatement : failedBrace).has(start)) return;
  const moduleStart = / {0,3}(?:export|import)\s/y;
  const nextStatement = /[ \t]*(?:(?:export|import)\b|\/[*\/])/y;
  const stack = [];
  const statements = statement ? [start] : [];
  const tails = statement ? js.failedStmtTail : js.failedBraceTail;
  const checkpoints = [];
  const tags = [];
  let lastCode = start;
  const continued = () => /(?:=>|[=+*/%?:,|&^-]|\bfrom|\bdefault|\bimport)$/.test(
    text.slice(Math.max(start, lastCode - 9), lastCode));
  // Different openers can jump to a common suffix. Record only the local
  // low-water mark between jumps, then fold the suffix once on failure.
  function failedTail(pos, comment = false) {
    const depth = stack.length;
    const key = statement && comment && continued() ? -pos : pos;
    const tag = tags.at(-1);
    const context = tag ? key + '/' + tag.id + '/' + (tag.depth - depth) : key + '/-';
    const exact = context + ':' + depth;
    const point = { key, context, exact, depth, min: depth, tagCount: tags.length };
    checkpoints.push(point);
    const threshold = Math.min(tails.get(key) ?? Infinity, tails.get(context) ?? Infinity);
    if (depth >= threshold || tails.has(exact)) {
      // Earlier checkpoints must inherit the constraints of the cached
      // suffix too. An exact match cannot be generalized to other depths.
      point.exactOnly = true;
      return true;
    }
    return false;
  }
  function fail(early = false) {
    let min = Infinity, usedTag = false, exactOnly = false;
    for (let i = checkpoints.length - 1; i >= 0; i--) {
      const point = checkpoints[i];
      min = Math.min(min, point.min);
      usedTag ||= point.usedTag;
      exactOnly ||= point.exactOnly;
      if (exactOnly || (statement && usedTag)) {
        tails.set(point.exact, point.depth);
      } else {
        // An untagged arrival can share depths, but cannot rule out a
        // later JSX interpretation of the same attribute quote.
        const key = usedTag || !point.tagCount ? point.context : point.key;
        const minFail = Math.min(point.depth, point.depth - min + 1);
        tails.set(key, Math.min(tails.get(key) ?? Infinity, minFail));
      }
    }
    // A failed prose expression can contain independent module lines.
    for (const at of statements) failedStatement.add(at);
    // A cached suffix only proves the outer expression failed. Unvisited
    // closers there can still balance any of the inner braces.
    if (early) {
      if (!statement) failedBrace.add(start);
    } else {
      for (const at of stack) if (text[at] === '{') failedBrace.add(at);
    }
  }
  const opener = /<[A-Za-z][\w:.-]*(?=\s)/y;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    // Expressions and module statements can themselves contain JSX. Only
    // quotes at the tag's own depth use JSX rules, not those in attr={...}.
    if (ch === '<') {
      opener.lastIndex = i;
      if (opener.test(text)) {
        const parent = tags.at(-1);
        const key = parent ? parent.id + '/' + (stack.length - parent.depth) : '';
        if (!js.tagIds.has(key)) js.tagIds.set(key, js.tagIds.size);
        tags.push({ depth: stack.length, id: js.tagIds.get(key) });
      }
    } else if (ch === '>' && tags.at(-1)?.depth === stack.length) {
      tags.pop();
    } else if (ch === '"' || ch === "'" || ch === '`') {
      // The same quote may terminate differently when another arrival
      // has a tag at this depth. Keep that dependency even on the JS path.
      const attr = ch !== '`' && attributeName(text, i);
      if (attr && checkpoints.at(-1)?.tagCount) checkpoints.at(-1).usedTag = true;
      const end = attr && tags.at(-1)?.depth === stack.length ? jsxQuoteEnd(text, i) : stringEnd(text, i, js);
      if (!end) return fail();
      if (failedTail(end)) return fail(true);
      i = end - 1;
    } else if (text.startsWith('/*', i)) {
      const end = blockEnd(text, i, js);
      if (!end) return fail();
      blocks.set(i, end);
      if (failedTail(end, true)) return fail(true);
      i = end - 1;
      continue;
    } else if (jsLineComment(text, i)) {
      const end = lineEnd(text, i, js);
      if (failedTail(end, true)) return fail(true);
      i = end - 1;
      continue;
    } else if ('{[('.includes(ch)) {
      stack.push(i);
    } else if ('}])'.includes(ch)) {
      const open = stack.pop();
      const point = checkpoints.at(-1);
      if (point) {
        point.min = Math.min(point.min, stack.length);
        if (open === undefined) point.exactOnly = true;
      }
      if (text[open] === '{') braces.set(open, i + 1);
      if (!stack.length && !statement) return i + 1;
    } else if (statement && /[\r\n\u2028\u2029;]/.test(ch)) {
      if (ch !== ';') {
        moduleStart.lastIndex = i + 1;
        if (moduleStart.test(text)) {
          // Nested statements can reuse a failed suffix at their depth,
          // but must still be tried independently at top level.
          if (!stack.length && !tags.length) statements.push(i + 1);
          else if (failedTail(i + 1)) return fail(true);
        }
      }
      if (stack.length) continue;
      // A tentative tag can be a less-than comparison. Only balanced JS
      // delimiters and explicit continuations extend a module statement.
      nextStatement.lastIndex = i + 1;
      if (ch === ';' && nextStatement.test(text)) continue;
      if (ch !== ';' && continued()) continue;
      return i;
    }
    if (!/\s/.test(ch)) lastCode = i + 1;
  }
  if (statement) return text.length;
  return fail();
}

function beforeSpace(source, index, horizontal = false) {
  const space = horizontal ? /[ \t]/ : /\s/;
  while (index > 0 && space.test(source[index - 1])) index--;
  return index;
}

function attributeName(source, start) {
  const equals = beforeSpace(source, start) - 1;
  if (source[equals] !== '=') return;
  const end = beforeSpace(source, equals);
  let i = end;
  while (i > 0 && /[\w:.-]/.test(source[i - 1])) i--;
  return source.slice(i, end).toLowerCase();
}

export function maskJsx(source, tree, values = new Map(), padding) {
  // An unclosed quote in prose says nothing about the next JSX expression.
  // Reuse scans only for that delimiter or an already visited expression.
  const js = {
    braces: new Map(), blocks: new Map(), strings: new Map(), tagIds: new Map(),
    failedBraceTail: new Map(), failedStmtTail: new Map(),
    lastBlockClose: source.lastIndexOf('*/'), failedBrace: new Set(), failedStatement: new Set(),
  };
  const special = /\{\s*(\.\.\.|\/\*)/y;
  const protectedNodes = literalRanges(source, tree, { html: false });
  // A tentative comparison such as "<A +" cannot start an attribute list.
  const tokens = /^ {0,3}(?:export|import)\s|<[A-Za-z][\w:.-]*(?=\s+[\w{\/>$])|>|\{|["'`]|\/[*\/]/gm;
  let cursor = 0, until = 0, index = 0, result = '', tagStart;
  function replace(start, end, value, blankMarker) {
    if (padding && blankMarker) {
      for (const match of value.matchAll(/\r\n?|\n/g)) {
        const next = match.index + match[0].length;
        if (value[next] === '\r' || value[next] === '\n') padding.set(start + next, blankMarker);
      }
    }
    result += source.slice(cursor, start) + value;
    tokens.lastIndex = cursor = end;
  }
  // A quote or a line-leading block marker inside a value must not affect
  // Markdown tokenization. Keep the decoded value out of the parse input.
  function maskAttribute(start, end, attr, raw) {
    if (!values.has(tagStart)) values.set(tagStart, new Map());
    values.get(tagStart).set(attr, raw ?? '');
    const body = source.slice(start + 1, end - 1).replace(/[^\r\n]/g, '\uFFFC');
    replace(start, end, '"' + body + '"', '\uFFFC');
  }
  let token;
  while ((token = tokens.exec(source))) {
    const start = token.index;
    const active = start < until;
    if (!active) {
      while (protectedNodes[index]?.end <= start ||
          protectedNodes[index]?.start < cursor) index++;
      if (protectedNodes[index]?.start <= start || escaped(source, start)) continue;
    }
    const ch = token[0];
    if (ch.startsWith('<')) {
      tagStart = start + (padding?.size ?? 0);
      // JSX component paths are not HTML tag names. Preserve their width.
      if (/[.:_]/.test(ch)) replace(start, tokens.lastIndex, ch.replace(/[.:_]/g, '-'));
    } else if (ch === '>') tagStart = undefined;
    else if (tagStart !== undefined && /["']/.test(ch) && attributeName(source, start)) {
      const end = jsxQuoteEnd(source, start);
      if (!end) continue;
      const raw = source.slice(start + 1, end - 1);
      if (/[\r\n]/.test(raw)) maskAttribute(start, end, attributeName(source, start), raw);
      else tokens.lastIndex = end;
    } else if (ch === '{') {
      const attr = tagStart !== undefined && attributeName(source, start);
      if (active && tagStart === undefined) continue;
      const end = js.braces.has(start) ? js.braces.get(start) : jsEnd(source, start, false, js);
      special.lastIndex = start;
      const kind = special.exec(source)?.[1];
      if (!end) {
        if (kind === '/*' && special.lastIndex > js.lastBlockClose) {
          replace(start, source.length, source.slice(start).replace(/[^\r\n]/g, ' '));
        }
        continue;
      }
      if (attr || (tagStart !== undefined && kind)) {
        const body = source.slice(start + 1, end - 1);
        if (!attr) {
          // A space-only line ends the Markdown paragraph containing this tag.
          // Use inert boolean attributes on every physical line instead.
          replace(start, end, source.slice(start, end).replace(/[^\r\n]+/g, part => 'x' + ' '.repeat(part.length - 1)), 'x');
          continue;
        }
        const literal = /^(?:"([^"]*)"|'([^']*)'|`((?:\\.|[^`\\$]|\$(?!\{))*)`)$/.exec(body.trim());
        const raw = literal?.[1] ?? literal?.[2] ?? literal?.[3]?.replace(/\\([`$\\])/g, '$1');
        maskAttribute(start, end, attr, raw);
      } else if (!active) until = end;
    } else if (/^ *(?:import|export)/.test(ch)) {
      if (!active) until = jsEnd(source, start, true, js) ?? start;
    } else if (!active && js.blocks.has(start)) {
      // A failed outer expression may still contain a complete block comment.
      // Its nested openers must not search for the same closer again.
      tokens.lastIndex = js.blocks.get(start);
    } else if (active) {
      let end;
      if (ch === '/*') end = blockEnd(source, start, js) ?? source.length;
      else if (jsLineComment(source, start)) end = lineEnd(source, start, js);
      else if (ch !== '//') end = stringEnd(source, start, js);
      if (end > start) {
        const brace = beforeSpace(source, start, true) - 1;
        const prefix = beforeSpace(source, brace, true);
        const block = ch === '/*' && source[brace] === '{' && (!prefix || /[\r\n]/.test(source[prefix - 1]));
        replace(start, end, source.slice(start, end).replace(/[^\r\n]+/g, (part, at) =>
          (block && at + part.length < end - start ? ' ' : '\uFFFC').repeat(part.length)));
      }
    }
  }
  return result + source.slice(cursor);
}

function* attributes(node, values) {
  const tag = /^<([a-z][\w:.-]*)/i.exec(node.value)?.[1]?.toLowerCase();
  if (!tag) return;
  const attr = /(?<=\s)([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'=<>\x60]+))/g;
  const breaks = text => text.split(/\r\n?|\n/).length - 1;
  let cursor = 0, line = node.position.start.line;
  for (const match of node.value.matchAll(attr)) {
    line += breaks(node.value.slice(cursor, match.index));
    cursor = match.index;
    const key = match[1].toLowerCase();
    let raw = match[2] ?? match[3] ?? match[4];
    if (/^[\uFFFC\r\n]*$/.test(raw)) raw = values.get(node.position.start.offset)?.get(key) ?? raw;
    if (match[4] && (key === 'id' || key === 'name')) raw = raw.replace(/\/$/, '');
    if (!raw.trim()) continue;
    raw = raw.trim();
    yield { tag, key, raw, line, endLine: line + breaks(match[0]) };
  }
}

export function linkTree(source, jsx, previous) {
  const options = { links: true, mappingOnly: false };
  const values = new Map();
  const shifts = [0, 0];
  if (jsx) {
    const skeleton = parseMarkdown(source, { ...options, skeleton: true, jsx });
    const padding = new Map();
    source = maskJsx(source, skeleton, values, padding);
    // A genuinely empty line has no character to mask in place. Give every
    // parser pass the same virtual token, then restore public source offsets.
    if (padding.size) {
      source = source.replace(/\r\n?|\n/g, (newline, at) => {
        const marker = padding.get(at + newline.length) ?? '';
        shifts.push(shifts.at(-1) + marker.length);
        return newline + marker;
      });
    }
  }
  const projection = commentProjection(source, options);
  source = projection.source;
  let tree = projection.tree;
  // Keep an invalid title or a code opener before a raw block from
  // swallowing otherwise visible links. Invalidate just the opening token.
  const edits = [];
  const listIndents = new WeakMap();
  let quoteEnd = 0;
  for (const node of nodes(tree)) {
    if (!node.position) continue;
    const { start, end } = span(node);
    if (node.type === 'listItem') {
      const marker = /^(?:[-+*]|\d+[.)])[ \t]*/.exec(source.slice(start))[0];
      const indent = columns(source.slice(start - node.position.start.column + 1, start + marker.length));
      for (const child of node.children) listIndents.set(child, indent);
    }
    if (node.type === 'inlineCode' && /[\r\n] {0,3}<(?:!--|(?:pre|script|style)\b)/i.test(source.slice(start, end))) {
      const ticks = /^`+/.exec(source.slice(start))[0];
      edits.push([start, start + ticks.length]);
    } else if (node.invalidTitle) {
      const bracket = start + (node.type === 'image' ? 1 : 0);
      edits.push([bracket, bracket + 1]);
    } else if (node.type === 'blockquote' && start >= quoteEnd) {
      quoteEnd = end;
      // An indented example after a quote can look like a lazy continuation.
      const raw = source.slice(start, end);
      for (const line of raw.matchAll(/^(?: {4}| {0,3}\t)[^\r\n]*/gm)) {
        const indent = columns(/^[ \t]*/.exec(line[0])[0]);
        if (indent < (listIndents.get(node) ?? 0) + 4) continue;
        edits.push([start + line.index, start + line.index + line[0].length]);
      }
    }
  }
  if (edits.length) {
    const chars = source.split('');
    for (const [start, end] of edits) chars.fill('\uFFFC', start, end);
    source = chars.join('');
    tree = parseMarkdown(source, options);
  }
  const tags = [];
  const ranges = [...comments(source, tree, false, false, htmlBlocks(source, tree))];
  if (ranges.length) {
    for (const { tag } of ranges) if (tag) tags.push(...attributes(tag, values));
    source = maskRanges(source, ranges);
    tree = parseMarkdown(source, options);
  }
  for (const node of nodes(tree)) if (node.type === 'html') tags.push(...attributes(node, values));
  // Reparse only to find dangling uses. Keep the current document's slugs and links.
  const unresolved = [];
  if (previous?.size) {
    const missing = new Set(previous.keys());
    for (const node of nodes(tree)) if (node.type === 'definition') missing.delete(node.identifier);
    if (missing.size) {
      const before = parseMarkdown(source, { ...options, previous: missing });
      for (const node of nodes(before)) {
        if (node.referenceType && missing.has(node.identifier)) unresolved.push(node);
      }
    }
  }
  if (shifts.length > 2) {
    for (const node of [...nodes(tree), ...unresolved]) {
      if (node.destinationStart !== undefined) node.destinationStart -= shifts[node.position.end.line];
      for (const point of Object.values(node.position ?? {})) point.offset -= shifts[point.line];
    }
  }
  return { tree, tags, unresolved };
}
