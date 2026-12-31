import { fromMarkdown, frontmatter, frontmatterFromMarkdown, gfm, gfmFromMarkdown, mdxjs, mdxFromMarkdown, GithubSlugger, decodeNamedCharacterReference } from './vendor/markdown.mjs';
import { isMap, isAlias, isPair, isScalar, parseDocument, visit } from './vendor/yaml.mjs';

const ASCII_TRIM = /^[ \t\r\n\f]+|[ \t\r\n\f]+$/g;
const JSX_ATTRS = new Set(['href', 'src', 'id', 'name']);
const RAW_OPEN = /^<(pre|script|style)(?=[\s/>]|$)/i;
const OPEN_TAG = /^<[a-z][\w:-]*(?:[^<>"']|"[^"]*"|'[^']*')*>/i;
const RAW_INTERRUPT = /[\r\n] {0,3}<(?:!--|(?:pre|script|style)(?=[\s/>]|$))/i;
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>[ \t]?|(?:[-*+]|\d+[.)])(?:[ \t]+|$)))*/;
const EMPTY_SCAFFOLDING = /^(?:\[x?\]|-{3,}|\*{3,}|_{3,})?$/i;

export function* nodes(node) {
  for (const stack = [node]; stack.length; ) {
    const cur = stack.pop(); yield cur;
    if (cur.children) for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
  }
}

export const decodePercent = value => value.replace(/(?:%[\da-f]{2})+/gi, s => { try { return decodeURIComponent(s); } catch { return s; } });
export const decodeEntities = text => text.replace(/&(?:#(\d{1,7})|#[xX]([a-fA-F\d]{1,6})|([a-zA-Z]\w+));/g, (raw, dec, hex, name) => {
  if (name) return decodeNamedCharacterReference(name) || raw;
  const n = dec ? Number(dec) : Number.parseInt(hex, 16);
  return n && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\uFFFD';
});
export const span = ({ position: { start, end } }) => ({ startLine: start.line, endLine: end.line, start: start.offset, end: end.offset });
const fenced = (node, src) => /^(?:`{3,}|~{3,})/.test(src.slice(node.position.start.offset));
const escaped = (text, start) => { let i = start; while (text[i - 1] === '\\') i--; return (start - i) % 2 === 1; };
const columns = (prefix, w = 0) => { for (const ch of prefix) w += ch === '\t' ? 4 - w % 4 : 1; return w; };
const beforeSpace = (src, i) => { while (i > 0 && (src[i - 1] === ' ' || src[i - 1] === '\t')) i--; return i; };
const fillMask = (src, edits) => { const c = src.split(''); for (const [s, e] of edits) c.fill('\uFFFC', s, e); return c.join(''); };
const containsCall = s => { const b = s.indexOf('{'), p = b < 0 ? -1 : s.indexOf('(', b + 1); return p >= 0 && s.includes(')}', p + 1); };

// Validate YAML mappings without constructing JS objects or expanding aliases.
export function yamlMapping(value) {
  value = value.replace(/\r\n?/g, '\n').replace(/(^|\n)([}\]],)/g, '$1 $2');
  const doc = parseDocument(value, { prettyErrors: false });
  if (!isMap(doc.contents) || doc.errors.length || doc.warnings.length) return false;
  const tabs = [...value.matchAll(/(?:^|\n) *\t/g)].map(m => m.index + m[0].length - 1), anchors = new Set();
  let tab = 0, valid = true;
  visit(doc, (key, node) => {
    if (node?.anchor) anchors.add(node.anchor);
    if (node?.type?.startsWith('BLOCK_')) while (tabs[tab] >= node.range[0] && tabs[tab] < node.range[1]) tab++;
    const md = node?.type === 'PLAIN' && (/^~~~|!\[|\]\(/.test(node.source) || containsCall(node.source) ||
      /\n *(?:[>+*-]|\d+[.)])[ \t]/.test(value.slice(node.range[0], node.range[1])) ||
      (/^(?:\+|\d+[.)])[ \t]/.test(node.source) && value[beforeSpace(value, node.range[0]) - 1] === '\n') ||
      (key === 'key' && /^(?:[-+*] |__|_.*_)/.test(node.source)));
    if (md || (isAlias(node) && !anchors.has(node.source)) || (isPair(node) && (!isScalar(node.key) || node.value === null))) { valid = false; return visit.BREAK; }
  });
  return valid && tab === tabs.length;
}

const interruptDefinition = { tokenize(effects, ok, nok) { return effects.attempt(this.parser.constructs.contentInitial, ok, nok); } };
function destination(token) { const n = this.stack.at(-1); n.raw = this.sliceSerialize(token); n.destinationStart = token.start.offset; }
function title(token) {
  const raw = this.sliceSerialize(token);
  if (/[\r\n]\s*[\r\n]/.test(raw.replace(/\r\n/g, '\n'))) this.stack.at(-1).invalidTitle = true;
  if (raw.startsWith('(')) for (let i = 1; i < raw.length; i++) if (raw[i] === '(' && !escaped(raw, i)) { this.stack.at(-1).invalidTitle = true; return; }
}

function toParseError(error, bom) {
  const place = error?.place, emb = !error?.line && !place && /\((\d+):(\d+)-\d+:\d+\)$/.exec(error?.message ?? '');
  const line = error?.line ?? place?.start?.line ?? place?.line ?? (emb ? Number(emb[1]) : 1);
  const col = (error?.column ?? place?.start?.column ?? place?.column ?? (emb ? Number(emb[2]) : 1)) + (bom && line === 1 ? 1 : 0);
  const base = error?.message || String(error);
  return { line, column: col, message: error?.cause?.message ? `${base}: ${error.cause.message}` : base };
}

function scopedHtmlFlow(input, { allBlocks, links }) {
  return { concrete: true, tokenize(effects, ok, nok) {
    const at = this.now().offset, comment = input.startsWith('<!--', at);
    if (!allBlocks && !comment) return nok;
    if (comment) {
      if (!links && this.interrupt) return nok;
      const close = input.indexOf('-->', at + 2);
      if (close >= 0 && !/[\r\n]/.test(input.slice(at, close)) && !/^[ \t]*(?:\r|\n|$)/.test(input.slice(close + 3))) return nok;
    }
    return this.parser.constructs.flow[60].find(c => c.name === 'htmlFlow').tokenize.call(this, effects, ok, nok);
  } };
}

export function parseMarkdown(source, { inlineHtml = false, links = false, previous, recovery = false, toml = false, mappingOnly = true, jsx = false, htmlBlocks = true } = {}) {
  const bom = source.startsWith('\uFEFF'), extensions = [gfm()], mdastExtensions = [gfmFromMarkdown()];
  let input = bom ? source.slice(1) : source, tree;
  if (links && !jsx && input.includes('>')) input = input.replace(/(^|\r\n?|\n)( {0,3}(?:>[ \t]*){32})((?:>[ \t]*)+)(?=[\r\n]|$)/g, (_, nl, p, x) => nl + p + ' '.repeat(x.length));
  if (jsx) extensions.push(mdxjs()), mdastExtensions.push(mdxFromMarkdown());
  if (previous?.size) {
    const seeded = new WeakSet(), seed = { tokenize(e, ok, nok) { if (!seeded.has(this.parser)) { for (const k of previous.keys()) this.parser.defined.push(k.toUpperCase()); seeded.add(this.parser); } return nok; } };
    extensions.push({ text: { 33: seed, 91: seed } });
  }
  if (links) extensions.push({ flow: { 91: interruptDefinition } });
  mdastExtensions.push({ exit: { resourceDestination: destination, definitionDestination: destination, resourceTitle: title, definitionTitle: title } });
  const allBlocks = !inlineHtml && !links;
  if (!jsx && (!allBlocks || !htmlBlocks || input.includes('<!--'))) {
    extensions.push({ disable: { null: ['htmlFlow'] } });
    if (htmlBlocks && (allBlocks || input.includes('<!--'))) extensions.push({ flow: { 60: scopedHtmlFlow(input, { allBlocks, links }) } });
  }
  if (recovery) extensions.push({ disable: { null: ['setextUnderline'] } });
  const parse = () => fromMarkdown(input, { extensions, mdastExtensions });
  if (!recovery && /^(?:---|\+\+\+)[ \t]*(?:\r?\n|\r)/.test(input)) {
    const close = /(?:^|\r\n?|\n)(---|\.\.\.)[ \t]*(?=\r|\n|$)/.exec(input.slice(3))?.[1];
    const matter = input.startsWith('+++') ? (toml && 'toml') : close && { type: 'yaml', fence: { open: '---', close } };
    if (matter) {
      extensions.push(frontmatter(matter)), mdastExtensions.push(frontmatterFromMarkdown(matter)); tree = parse();
      if (mappingOnly && tree.children[0]?.type === 'yaml' && !yamlMapping(tree.children[0].value)) { extensions.pop(), mdastExtensions.pop(), tree = undefined; }
    }
  }
  tree ??= parse();
  if (bom) for (const node of nodes(tree)) { if (node.destinationStart !== undefined) node.destinationStart++; for (const pt of Object.values(node.position ?? {})) { pt.offset++; if (pt.line === 1) pt.column++; } }
  return tree;
}

const headingText = n => n.type === 'text' || n.type === 'inlineCode' ? n.value : n.type === 'break' ? ' ' : (n.children?.map(headingText).join('') ?? '');
export function headingSlugs(tree) {
  const slugger = new GithubSlugger(), slugs = new Set();
  for (const node of nodes(tree)) if (node.type === 'heading') { const t = headingText(node).replaceAll('\uFFFC', '').replace(/[ \t]*[\r\n]+\s*/g, ' ').trim(); if (t) slugs.add(slugger.slug(t)); }
  return slugs;
}

// Match an HTML open tag's exact source end while ignoring blockquote `>` continuation prefixes.
function openTagEnd(source, node) {
  if (!OPEN_TAG.test(node.value)) return 0;
  const { start, end } = span(node), pre = CONTAINER_PREFIX.exec(source.slice(start - node.position.start.column + 1, start).replace(/^\uFEFF/, ''))[0];
  const qLimits = [];
  for (let col = 0, m, re = /([ \t]*)(?:>[ \t]?|(?:[-*+]|\d+[.)])(?:[ \t]+|$))/g; (m = re.exec(pre)); ) {
    if (m[0][m[1].length] === '>') { const w = columns(m[1], col); qLimits.push((w > col + 3 ? w : col) + 3); col = 0; } else col = columns(m[0], col);
  }
  if (!qLimits.length) { const m = OPEN_TAG.exec(source.slice(start, end)); return m ? start + m[0].length : 0; }
  for (let i = start + 1, quote = ''; i < end; i++) {
    const ch = source[i];
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      for (const lim of qLimits) { const m = /^([ \t]*)>[ \t]?/.exec(source.slice(i + 1, end)); if (!m || columns(m[1]) > lim) break; i += m[0].length; }
    } else if (quote) { if (ch === quote) quote = ''; } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i + 1; else if (ch === '<') return 0;
  }
  return 0;
}

// Recover multiline HTML open tags whose closing `>` sits at column 1-4 (parsed as a blockquote).
function colOneHtmlTags(source, tree) {
  if (!source.includes('<') || !/[\r\n] {0,3}>/.test(source)) return [];
  const native = new Set(), code = [], tags = [];
  let paragraph, checkedThrough = 0, c = 0;
  for (const node of nodes(tree)) {
    if (node.type === 'paragraph') paragraph = node;
    else if (node.type === 'code' || node.type === 'inlineCode') code.push(span(node));
    else if (node.type === 'html') native.add(node.position.start.offset);
    else if (node.type === 'blockquote' && node.position.start.offset >= checkedThrough) {
      checkedThrough = node.position.end.offset;
      if (paragraph?.position.end.line !== node.position.start.line - 1) continue;
      const from = paragraph.position.start, slice = source.slice(from.offset, checkedThrough);
      if (!slice.includes('<') || !/[\r\n] {0,3}>/.test(slice)) continue;
      let through = paragraph.position.end.line;
      for (const tag of nodes(fromMarkdown(slice, { extensions: [{ disable: { null: ['blockQuote', 'htmlFlow'] } }] }))) {
        if (tag.type !== 'html' || !/^<[a-z]/i.test(tag.value) || !/[\r\n] {0,3}>$/.test(tag.value)) continue;
        const startLine = tag.position.start.line + from.line - 1, endLine = tag.position.end.line + from.line - 1;
        if (startLine <= through) { through = endLine; tags.push({ start: tag.position.start.offset + from.offset, end: tag.position.end.offset + from.offset, startLine, endLine, value: tag.value }); }
      }
    }
  }
  return tags.filter(t => { while (code[c]?.end <= t.start) c++; return !native.has(t.start) && !(code[c]?.start <= t.start); });
}

function listMarkersAt(source, tree, offset) {
  let markers = '';
  for (const n of nodes(tree)) {
    if (n.position?.start.offset >= offset) break;
    if (n.type === 'listItem' && n.position.end.offset >= offset) markers = markers.padEnd(n.position.start.column - 1) + /^(?:[-+*]|\d+[.)])[ \t]*/.exec(source.slice(n.position.start.offset))[0];
  }
  return markers;
}

function collectOpaque(source, tree, { rawTags = false, recovery = false } = {}) {
  const literals = [], rawBlocks = [], blockStarts = [], tailEnds = new Map(), lastClose = source.lastIndexOf('-->');
  for (const t of colOneHtmlTags(source, tree)) {
    const raw = rawTags && !t.value.endsWith('/>') && RAW_OPEN.exec(t.value);
    if (raw) rawBlocks.push({ start: t.start, openTagEnd: t.end, name: raw[1].toLowerCase(), nodeEnd: t.end }); else literals.push({ start: t.start, end: t.end });
  }
  for (const node of nodes(tree)) {
    if (['code', 'heading', 'thematicBreak', 'blockquote', 'list', 'yaml', 'toml'].includes(node.type) && node.position) blockStarts.push(node.position.start.offset);
    if (node.type !== 'definition' && node.destinationStart !== undefined) literals.push({ start: node.destinationStart, end: node.position.end.offset });
    else if (node.type === 'link' && node.position && node.children[0]?.position?.start.offset === node.position.start.offset) {
      const { start, end } = span(node);
      literals.push({ start, end: end + 2 > lastClose && source.startsWith('<!--', end) ? end + 4 : end, url: true });
    } else if (['yaml', 'toml', 'inlineCode', 'definition'].includes(node.type) || (node.type === 'code' && (!recovery || fenced(node, source)))) literals.push(span(node));
    else if (node.type === 'html') {
      const s = span(node), raw = rawTags && RAW_OPEN.exec(node.value), openEnd = (raw || /^<[a-z]/i.test(node.value)) ? openTagEnd(source, node) : 0;
      if (raw && openEnd && !source.slice(s.start, openEnd).endsWith('/>')) rawBlocks.push({ start: s.start, openTagEnd: openEnd, name: raw[1].toLowerCase(), nodeEnd: s.end });
      else if (openEnd) literals.push({ start: s.start, end: openEnd }); else if (node.value.startsWith('<!--')) tailEnds.set(s.start, s.end);
    }
  }
  literals.sort((a, b) => a.start - b.start);
  const items = [...source.matchAll(/<!--/g)].map(m => ({ start: m.index })).concat(rawBlocks).sort((a, b) => a.start - b.start), ranges = [];
  for (let end = 0, lit = 0, idx = 0; idx < items.length; idx++) {
    const item = items[idx], { start, name } = item;
    if (start < end) continue;
    while (literals[lit]?.end <= start || literals[lit]?.start < end) lit++;
    if (literals[lit]?.start <= start || (!name && escaped(source, start))) continue;
    let closed;
    if (name) { const re = new RegExp('</' + name + '\\s*>', 'ig'); re.lastIndex = item.openTagEnd; ranges.push({ start, end: end = (closed = re.test(source)) ? re.lastIndex : source.length, closed, rawTag: name, openTagEnd: item.openTagEnd }); }
    else { const close = source.indexOf('-->', start + 2); ranges.push({ start, end: end = (closed = close >= 0) ? close + 3 : source.length, closed, afterUrl: Boolean(literals[lit - 1]?.url && literals[lit - 1].end === start) }); }
    const nodeEnd = item.nodeEnd ?? tailEnds.get(start);
    if (closed && (nodeEnd > end || literals.slice(lit).some(l => l.start < end && l.end > end))) {
      return { ranges, stopAt: end, leakMarkers: listMarkersAt(source, tree, end), leakedBlock: nodeEnd > end || blockStarts.some(o => o >= start && o < end) };
    }
  }
  return { ranges, stopAt: -1, leakMarkers: '', leakedBlock: false };
}

function hasPendingLiteral(win, winTree, beforePos, stopAt, absEnd, { lastTick, lastAngle, lastParen, lastDef, lastTitle }) {
  const blank = /(?:\r\n|\r(?!\n)|\n)[ \t]*[\r\n]/g;
  let from = 0, m, before = '', sawDef = false;
  while ((m = blank.exec(win)) && m.index < beforePos) from = blank.lastIndex;
  for (const node of nodes(winTree)) {
    if (!node.position || node.position.start.offset >= beforePos) break;
    const { start, end } = span(node);
    if (['code', 'heading', 'thematicBreak'].includes(node.type) && end <= beforePos) { from = Math.max(from, end); before = ''; sawDef = false; }
    else if (['inlineCode', 'html', 'link', 'image', 'linkReference', 'imageReference', 'definition'].includes(node.type) && start >= from && end <= beforePos) {
      if (node.type === 'definition') sawDef = true;
      before += win.slice(from, start); from = end;
    }
  }
  before += win.slice(from, beforePos);
  const tail = win.slice(stopAt);
  if (lastTick > absEnd && before.includes('`')) return true;
  const tag = lastAngle > absEnd && /(?<!\w)<[a-z][\w:-]*(?:[^<>"']|"[^"]*"|'[^']*')*(?:"([^"]*)|'([^']*))$/i.exec(before);
  if (tag) {
    const q = tail.indexOf(tag[1] !== undefined ? '"' : "'"), gt = q < 0 ? -1 : tail.indexOf('>', q + 1), lt = q < 0 ? -1 : tail.indexOf('<', q + 1);
    if (q < 0 || lt < 0 || (gt >= 0 && gt < lt)) return true;
  }
  if (lastParen > absEnd && before.includes('](')) {
    const lm = /\]\((?:<[^>\n]*>|[^\s()]*)\s+(["'])/.exec(before.slice(before.lastIndexOf('](')));
    let q = lm ? tail.indexOf(lm[1]) : -1;
    while (q >= 0 && escaped(tail, q)) q = tail.indexOf(lm[1], q + 1);
    if (!lm || q < 0 || /^[ \t]*\)/.test(tail.slice(q + 1))) return true;
  }
  if ((lastTitle > absEnd || lastAngle > absEnd) && (/(?:^|[\r\n]) {0,3}\[[^\]]*\]:/.test(before) || (sawDef && /["'(]/.test(before)))) return true;
  return lastDef > absEnd && /(?:^|[\r\n]) {0,3}\[[^\]]*$/.test(before);
}

function applyOpaque(source, ranges, { mask = false, trimLeading = false, space = false } = {}) {
  const pieces = [];
  let cur = 0, leading = true;
  for (const { start, end, closed = true, rawTag, afterUrl } of ranges) {
    if (start < cur) continue;
    if (!mask && !space && !closed && !rawTag && trimLeading) return null;
    const chunk = source.slice(cur, start), raw = source.slice(start, end); cur = end;
    if (space) pieces.push(chunk, raw.replace(/[^\r\n]/g, ' '));
    else if (mask) {
      const pre = beforeSpace(source, start), quote = source[pre - 1] === '>' && (pre === 1 || /[\r\n]/.test(source[pre - 2]));
      const inline = pre && !quote && !/[\r\n]/.test(source[pre - 1]) && /[\r\n]/.test(raw) && !/^[ \t]*(?:\r\n?|\n)(?: {4}| {0,3}\t)/.test(source.slice(end));
      pieces.push(chunk, raw.replace(/[^\r\n]+/g, (part, at) => (afterUrl && !at ? ' ' : inline || /^[ \t]*[^ \t\r\n]/.test(source.slice(start + at + part.length)) ? '\uFFFC' : ' ').repeat(part.length)));
    } else {
      const breaks = raw.replace(/[^\r\n]/g, ''); pieces.push(chunk, breaks);
      if (trimLeading) { leading = breaks.length > 0 || (beforeSpace(chunk, chunk.length) ? /[\r\n]/.test(chunk[beforeSpace(chunk, chunk.length) - 1]) : leading); if (leading) while (source[cur] === ' ' || source[cur] === '\t') cur++; }
    }
  }
  return pieces.join('') + source.slice(cur);
}

function parseForOpaque(src, options, breakRaw) {
  const tree = parseMarkdown(src, options);
  const edits = breakRaw ? [...nodes(tree)].filter(n => n.type === 'inlineCode' && RAW_INTERRUPT.test(src.slice(n.position.start.offset, n.position.end.offset)))
    .map(n => [n.position.start.offset, n.position.start.offset + /^`+/.exec(src.slice(n.position.start.offset))[0].length]) : [];
  return edits.length ? { src: src = fillMask(src, edits), tree: parseMarkdown(src, options) } : { src, tree };
}

function stripOpaque(source, options, { rawTags = false, mask = false, trimLeading = false } = {}) {
  if (!source.includes('<!--') && !(rawTags && /<(?:pre|script|style)(?=[\s/>]|$)/i.test(source))) return { source, tree: undefined, ranges: [] };
  const breakRaw = mask && rawTags, opts = { rawTags, recovery: options.recovery };
  let { src, tree } = parseForOpaque(source, options, breakRaw), res = collectOpaque(source = src, tree, opts);
  if (!res.ranges.length) return { source, tree, ranges: [] };
  if (res.stopAt < 0) {
    const next = applyOpaque(source, res.ranges, { mask, trimLeading });
    return next === null ? null : { source: next, tree: undefined, ranges: res.ranges };
  }
  const leaks = [];
  let work = source;
  while (res.stopAt >= 0) {
    const passLeaks = [...res.ranges];
    let cursor = res.stopAt, markers = res.leakMarkers;
    const lastOpen = Math.max(work.lastIndexOf('<!--'), rawTags ? ([...work.matchAll(/<(?:pre|script|style)(?=[\s/>]|$)/gi)].at(-1)?.index ?? -1) : -1);
    const bounds = {
      lastTick: work.lastIndexOf('`'), lastAngle: work.lastIndexOf('>'),
      lastParen: work.lastIndexOf(')'), lastDef: work.lastIndexOf(']:'),
      lastTitle: Math.max(work.lastIndexOf('"'), work.lastIndexOf("'"), work.lastIndexOf(')')),
    };
    while (cursor >= 0 && cursor <= lastOpen) {
      let line = cursor; while (line && work[line - 1] !== '\r' && work[line - 1] !== '\n') line--;
      const qPre = markers ? '' : (/^(?: {0,3}>[ \t]?)+/.exec(work.slice(line, cursor))?.[0] ?? '');
      const indent = Math.min(columns(markers), cursor - line), prefix = (markers ? markers + 'x\n' + ' '.repeat(indent) : qPre) + '\uFFFC'.repeat(cursor - line - (markers ? indent : qPre.length)), shift = cursor - prefix.length;
      for (let width = Math.max(256, prefix.length); ; width *= 2) {
        const limit = Math.min(work.length, cursor + width), { src: winSrc, tree: winTree } = parseForOpaque(prefix + work.slice(cursor, limit), options, breakRaw);
        const w = collectOpaque(winSrc, winTree, opts);
        const pending = w.stopAt >= 0 && !w.leakedBlock && !/(?:\r\n|\r(?!\n)|\n)[ \t]*[\r\n]/.test(winSrc.slice(w.stopAt)) &&
          (hasPendingLiteral(winSrc, winTree, w.ranges[0].start, w.stopAt, shift + w.stopAt, bounds) ||
            (w.ranges.length > 1 && hasPendingLiteral(winSrc, winTree, w.ranges.at(-1).start, w.stopAt, shift + w.stopAt, bounds)));
        if (limit < work.length && (w.stopAt < 0 || pending)) continue;
        if (w.stopAt >= 0) for (const r of w.ranges) passLeaks.push({ ...r, start: r.start + shift, end: r.end + shift, openTagEnd: r.openTagEnd ? r.openTagEnd + shift : undefined });
        cursor = w.stopAt >= 0 ? w.stopAt + shift : -1; markers = w.leakMarkers; break;
      }
    }
    leaks.push(...passLeaks);
    ({ src: work, tree } = parseForOpaque(applyOpaque(work, passLeaks, { mask: true }), options, breakRaw));
    res = collectOpaque(work, tree, opts);
  }
  const ranges = leaks.concat(res.ranges).sort((a, b) => a.start - b.start);
  if (mask) return { source: applyOpaque(work, res.ranges, { mask: true }), tree: undefined, ranges };
  const next = applyOpaque(source, ranges, { mask, trimLeading });
  return next === null ? null : { source: next, tree: undefined, ranges };
}

export function markdownBody(source, { jsx = false, header = false, recovery = false } = {}) {
  const options = { jsx, toml: header, mappingOnly: !header, inlineHtml: !header && !recovery, recovery };
  let tree;
  if (jsx) {
    try { tree = parseMarkdown(source, options); } catch (error) { return { parseError: toParseError(error, source.startsWith('\uFEFF')) }; }
    const empty = [...nodes(tree)].filter(n => (n.type === 'mdxFlowExpression' || n.type === 'mdxTextExpression') && !n.data?.estree?.body?.length).map(span);
    if (empty.length) source = applyOpaque(source, empty, { space: true });
  } else {
    const stripped = stripOpaque(source, options, { rawTags: recovery, trimLeading: !header && !recovery });
    if (!stripped) return null;
    ({ source, tree } = stripped); tree ??= parseMarkdown(source, options);
  }
  const first = tree.children[0];
  return { tree, lines: source.split(/\r\n?|\n/), start: ['toml', 'yaml'].includes(first?.type) ? first.position.end.line : 0, source };
}

export function headerLines(source) {
  const body = markdownBody(source, { header: true }), { tree, lines, start } = body;
  for (const tag of colOneHtmlTags(body.source, tree)) lines[tag.endLine - 1] = lines[tag.endLine - 1].replace(/^([ \t]*)>/, '$1x');
  const codeContinuations = new Set(), boundaries = new Set();
  for (const node of nodes(tree)) {
    if (['root', 'blockquote', 'listItem'].includes(node.type)) for (const c of node.children) if (c.type === 'html') boundaries.add(c.position.start.line - 1);
    if (!node.position) continue;
    const { startLine, endLine } = span(node);
    if (node.type === 'inlineCode') for (let i = startLine; i <= endLine; i++) {
      if (i > startLine) codeContinuations.add(i - 1);
      const l = i === startLine ? node.position.start.column - 1 : 0, r = i === endLine ? node.position.end.column - 1 : lines[i - 1].length;
      lines[i - 1] = lines[i - 1].slice(0, l) + 'x'.repeat(r - l) + lines[i - 1].slice(r);
    } else if (node.type === 'heading' || node.type === 'thematicBreak' || node.type === 'code') boundaries.add((node.type === 'heading' ? endLine : startLine) - 1);
  }
  const title = tree.children[start ? 1 : 0];
  let offset = title?.type === 'heading' && title.depth === 1 && title.position.end.line - title.position.start.line <= 1 ? title.position.end.line : start;
  while (offset < lines.length && !lines[offset].trim()) offset++;
  return { lines, start: offset, codeContinuations, boundaries };
}

function hasContent(node, source) {
  if (node.type === 'code') return !fenced(node, source) && hasContent(parseMarkdown(node.value.replace(/^[ \t]+/gm, ''), { recovery: true }), node.value.replace(/^[ \t]+/gm, ''));
  if (node.type === 'heading' || node.type === 'thematicBreak' || node.type === 'break') return false;
  if (node.children) return node.children.some(child => hasContent(child, source));
  return node.type === 'inlineCode' || node.value === undefined || node.value.split(/\r\n?|\n/).some(line => !EMPTY_SCAFFOLDING.test(line.replace(CONTAINER_PREFIX, '').replace(/\s/g, '')));
}

export function inspectRecoverySection(markdown) {
  const { tree, source } = markdownBody(markdown, { recovery: true });
  let hasHeading = false;
  for (const block of tree.children) {
    if (block.type === 'heading' && block.depth <= 2) {
      if (hasHeading) break;
      hasHeading = /^##\s+Rollback\s*\/\s*Recovery(?:\s*\(optional\))?(?:[ \t]+#+)?\s*$/i.test(source.slice(block.position.start.offset, block.position.end.offset));
    } else if (hasHeading && hasContent(block, source)) return { hasHeading, hasNote: true };
  }
  return { hasHeading, hasNote: false };
}

function* htmlAttributes(rawTag, startLine) {
  const tag = /^<([a-z][\w:.-]*)/i.exec(rawTag)?.[1]?.toLowerCase(), breaks = s => s.split(/\r\n?|\n/).length - 1;
  if (!tag) return;
  let cur = 0, line = startLine;
  for (const m of rawTag.matchAll(/(?<=\s)([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'=<>\x60]+))/g)) {
    line += breaks(rawTag.slice(cur, cur = m.index));
    const key = m[1].toLowerCase(), raw = (m[4] && (key === 'id' || key === 'name') ? m[4].replace(/\/$/, '') : (m[2] ?? m[3] ?? m[4])).replace(ASCII_TRIM, '');
    if (raw) yield { tag, key, raw, line, endLine: line + breaks(m[0]) };
  }
}

const jsxName = n => !n ? '' : n.type === 'JSXIdentifier' ? n.name : n.type === 'JSXMemberExpression' ? `${jsxName(n.object)}.${jsxName(n.property)}` : n.type === 'JSXNamespacedName' ? `${n.namespace.name}:${n.name.name}` : '';
const staticString = e => e?.type === 'Literal' && typeof e.value === 'string' ? e.value : e?.type === 'TemplateLiteral' && !e.expressions.length ? (e.quasis[0]?.value.cooked ?? null) : null;

function collectMdxTags(tree) {
  const tags = [], push = (tag, name, val, line, endLine) => { const key = name.toLowerCase(), raw = JSX_ATTRS.has(key) ? val?.replace(ASCII_TRIM, '') : ''; if (raw) tags.push({ tag, key, raw, line, endLine, decoded: true }); };
  const walkEstree = root => {
    for (const stack = [root]; stack.length; ) {
      const n = stack.pop(); if (!n || typeof n !== 'object') continue;
      if (n.type === 'JSXOpeningElement') for (const a of n.attributes ?? []) if (a.type === 'JSXAttribute' && a.name?.type === 'JSXIdentifier') push(jsxName(n.name).toLowerCase(), a.name.name, staticString(a.value?.type === 'JSXExpressionContainer' ? a.value.expression : a.value), a.loc.start.line, a.loc.end.line);
      for (const [k, v] of Object.entries(n)) if (k !== 'loc' && k !== 'range' && k !== 'comments' && v && typeof v === 'object') { if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]); else if (v.type) stack.push(v); }
    }
  };
  for (const node of nodes(tree)) {
    if (node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') {
      for (const a of node.attributes ?? []) {
        const estree = a.type === 'mdxJsxExpressionAttribute' ? a.data?.estree : a.value?.data?.estree;
        if (a.type === 'mdxJsxAttribute') {
          const val = typeof a.value === 'string' ? a.value : staticString(estree?.body?.length === 1 && estree.body[0].type === 'ExpressionStatement' ? estree.body[0].expression : null);
          if (val !== null) { push((node.name ?? '').toLowerCase(), a.name, val, a.position?.start.line ?? node.position.start.line, a.position?.end.line ?? node.position.end.line); continue; }
        }
        if (estree) walkEstree(estree);
      }
    } else if (node.data?.estree) walkEstree(node.data.estree);
  }
  return tags;
}

export function linkTree(source, jsx, previous) {
  const options = { links: true, mappingOnly: false, jsx: Boolean(jsx) };
  let tree, tags = [];
  if (jsx) {
    try { tree = parseMarkdown(source, options); } catch (error) { return { tree: null, tags: [], unresolved: [], parseError: toParseError(error, source.startsWith('\uFEFF')) }; }
    const edits = [...nodes(tree)].filter(n => n.invalidTitle).map(n => [n.position.start.offset + (n.type === 'image'), n.position.start.offset + (n.type === 'image') + 1]);
    if (edits.length) tree = parseMarkdown(source = fillMask(source, edits), options);
    tags = collectMdxTags(tree);
  } else {
    const orig = source, stripped = stripOpaque(source, options, { rawTags: true, mask: true });
    source = stripped.source; tree = stripped.tree ?? parseMarkdown(source, { ...options, htmlBlocks: false });
    for (let pos = 0, line = 1, i = 0; i < stripped.ranges.length; i++) {
      const r = stripped.ranges[i]; if (!r.rawTag) continue;
      for (; pos < r.start; pos++) { if (orig[pos] === '\r') { line++; if (orig[pos + 1] === '\n') pos++; } else if (orig[pos] === '\n') line++; }
      tags.push(...htmlAttributes(orig.slice(r.start, r.openTagEnd), line));
    }
    const edits = [];
    for (let quoteEnd = 0, it = nodes(tree), r; !(r = it.next()).done; ) {
      const node = r.value; if (!node.position) continue;
      const { start, end } = span(node);
      if (node.invalidTitle) edits.push([start + (node.type === 'image'), start + (node.type === 'image') + 1]);
      else if (node.type === 'blockquote' && start >= quoteEnd) {
        quoteEnd = end;
        const pre = source.slice(start - node.position.start.column + 1, start).replace(/^\uFEFF/, ''), col = columns(pre), base = /^\s*$/.test(pre) && col < 4 ? 0 : col;
        for (const m of source.slice(start, end).matchAll(/^(?: {4}| {0,3}\t)[^\r\n]*/gm)) if (columns(/^[ \t]*/.exec(m[0])[0]) >= base + 4) edits.push([start + m.index, start + m.index + m[0].length]);
      }
    }
    if (edits.length) tree = parseMarkdown(source = fillMask(source, edits), { ...options, htmlBlocks: false });
    for (const node of nodes(tree)) if (node.type === 'html') tags.push(...htmlAttributes(node.value, node.position.start.line));
    for (const tag of colOneHtmlTags(source, tree)) tags.push(...htmlAttributes(tag.value, tag.startLine));
  }
  const unresolved = [];
  if (previous?.size) {
    const missing = new Set(previous.keys());
    for (const node of nodes(tree)) if (node.type === 'definition') missing.delete(node.identifier);
    if (missing.size) for (const node of nodes(parseMarkdown(source, { ...options, htmlBlocks: false, previous: missing }))) if (node.referenceType && missing.has(node.identifier)) unresolved.push(node);
  }
  return { tree, tags, unresolved };
}
