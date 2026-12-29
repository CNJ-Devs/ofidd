import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { DEFAULT_TEMPLATES_DIR, assertValidOutDir, readFileNoFollowVerified } from '../render-templates.mjs';

export const id = 'doc-headers';
export const description = 'Document headers';

const COMMUNITY = /(?:^|\/)(?:README(?:\.[A-Za-z0-9_-]+)?|CONTRIBUTING|CHANGELOG|CHANGES|HISTORY|SECURITY|CODE_OF_CONDUCT|LICENSE|NOTICE|AUTHORS|SUPPORT)\.(?:md|markdown)$/i;
const EXAMPLES = /^\.github\/issue_template\.(?:md|markdown)$|(?:^|\/)(?:pull_request_template(?:\/|\.(?:md|markdown)$)|(?:issue_templates?|merge_request_templates|templates|fixtures|__fixtures__|testdata|vendor|third_party)\/)|\.example\.(?:md|markdown)$/i;
const SKILL = /(?:^|\/)SKILL\.(?:[Mm][Dd]|[Mm][Aa][Rr][Kk][Dd][Oo][Ww][Nn])$/;
const CONFIG = '.ofidd/config.json';

function configuredRules(raw) {
  const settings = raw === null ? {} : JSON.parse(raw);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error(CONFIG + ' must contain a JSON object');
  }
  return settings.rulesFile ?? '.ofidd/rules.md';
}

function inBundle(path, roots) {
  for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) {
    if (roots.has(dir)) return true;
  }
  return roots.has('.');
}

function exemptions(ctx) {
  const rules = new Set([ctx.entrypoint, '.ofidd/rules.local.md']);
  if (ctx.snapshotMode === 'commit') {
    rules.add(configuredRules(ctx.inspectFile(CONFIG).kind === 'file' ? ctx.readFile(CONFIG) : null));
  } else rules.add(ctx.rulesFile);

  const roots = new Set();
  function addManifest(path) {
    if (SKILL.test(path) && ctx.inspectFile(path).kind === 'file') roots.add(posix.dirname(path));
  }
  ctx.allTrackedFiles.forEach(addManifest);
  for (const change of ctx.changes ?? []) {
    if (change.status === 'untracked') addManifest(change.path);
  }

  return path => {
    if (rules.has(path) || COMMUNITY.test(path) || EXAMPLES.test(path) || SKILL.test(path) ||
        /^\.ofidd\/(?:prep|runtime)\//.test(path) || /^\.[^/]+\/skills\//.test(path)) return true;
    return inBundle(path, roots);
  };
}

function isPointer(path, text, entrypoint) {
  const line = text.trim();
  if (line.includes('\n')) return false;
  const link = /^(?:See\s+)?\[[^\]]*\]\(([^)]+)\)\.?$/i.exec(line);
  if (!link && !line.startsWith('@')) return false;
  const target = link ? link[1] : line.slice(1);
  return (!link && target === entrypoint) ||
    (!target.startsWith('/') && posix.join(posix.dirname(path), target) === entrypoint);
}

function headerFields() {
  const template = readFileNoFollowVerified(assertValidOutDir(DEFAULT_TEMPLATES_DIR), 'doc-header.md');
  const fields = [...template.matchAll(/^([^:<\r\n]+):/gm)].map(match => match[1]);
  if (!fields.length) throw new Error('No fields in doc-header.md');
  return new Map(fields.map(field => [field.toLowerCase(), field]));
}

function frontmatterEnd(lines) {
  const marker = lines[0].trimEnd();
  if (marker !== '---' && marker !== '+++') return 0;
  const end = lines.findIndex((line, i) => i > 0 &&
    (line.trimEnd() === marker || (marker === '---' && line.trimEnd() === '...')));
  return end + 1;
}

function headerStart(lines, start) {
  while (start < lines.length && !lines[start].trim()) start++;
  if (start < lines.length && /^ {0,3}#\s+/.test(lines[start])) {
    start++;
  } else if (start + 1 < lines.length && /^ {0,3}\S/.test(lines[start]) && /^ {0,3}=+\s*$/.test(lines[start + 1])) {
    start += 2;
  }
  while (start < lines.length && !lines[start].trim()) start++;
  return start;
}

function parseField(line, fields) {
  const colon = line.indexOf(':');
  if (colon < 0) return null;
  let label = line.slice(0, colon).trimEnd();
  let value = line.slice(colon + 1);
  const marker = /^(\*{1,2}|_{1,2})/.exec(label)?.[0];
  if (marker) {
    label = label.slice(marker.length);
    if (label.endsWith(marker)) label = label.slice(0, -marker.length);
    else if (value.startsWith(marker)) value = value.slice(marker.length);
    else if (value.endsWith(marker)) value = value.slice(0, -marker.length);
    else return null;
  }
  const name = fields.get(label.trimEnd().toLowerCase());
  return name ? { name, value: value.trim() } : null;
}

function unfilled(value) {
  let text = value?.trim() ?? '';
  while (text.length >= 2 && (text[0] === '*' || text[0] === '_') && text[0] === text.at(-1)) {
    text = text.slice(1, -1).trim();
  }
  const autolink = /^<(?:(?:https?:\/\/|mailto:)[^\s<>]+|[^\s<>@]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*)>$/i;
  return !text || (/^<[^<>]*>$/.test(text) && !autolink.test(text));
}

const SECTION = /^(?:#{1,6}(?:\s|$)|~~~|```|=+$|-+$|([*_-])(?:[ \t]*\1){2,}$)/;
const HTML_BLOCK = /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i;
const BULLET = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;

function headerText(line) {
  const inner = line.replace(/^ {0,3}>[ \t]?/, '');
  const text = inner.replace(/^ {0,3}/, '').trimEnd();
  const listItem = !SECTION.test(text) && BULLET.test(text);
  return { line: listItem ? text.replace(BULLET, '') : text, listItem, quoted: inner !== line, indented: /^\s/.test(inner) };
}

// Comments may span blocks. Inline code may only hide text within a single block.
function maskInline(lines, start, codeContinuations) {
  let inComment = false;
  while (start < lines.length) {
    const first = headerText(lines[start]);
    let end = start + 1;
    if (first.line && !SECTION.test(first.line) && !HTML_BLOCK.test(first.line)) {
      while (end < lines.length) {
        const { line, listItem, quoted } = headerText(lines[end]);
        if (!line || listItem || (quoted && (!first.quoted || /^>/.test(line))) ||
            SECTION.test(line) || HTML_BLOCK.test(line)) break;
        end++;
      }
    }
    let block = lines.slice(start, end).join('\n');
    if (inComment) {
      const close = block.indexOf('-->');
      inComment = close < 0;
      const after = inComment ? block.length : close + 3;
      block = block.slice(0, after).replace(/[^\n]+/g, '') + block.slice(after);
    }
    let row = start;
    let nextBreak = block.indexOf('\n');
    // Consume escapes outside spans only. A matching backtick run always ends an open span.
    const masked = block.replace(/\\[\\`<]|(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|`+|<!--[\s\S]*?(?:(-->)|$)/g,
      (match, ticks, close, offset) => {
        if (ticks) {
          while (nextBreak >= 0 && nextBreak < offset + match.length) {
            row++;
            if (nextBreak >= offset) codeContinuations.add(row);
            nextBreak = block.indexOf('\n', nextBreak + 1);
          }
          return ticks + match.replace(/^((?: {0,3}>[ \t]?)?[ \t]*)\S[^\n]*/gm, '$1x');
        }
        if (!match.startsWith('<!--')) return match;
        inComment = !close;
        return match.replace(/[^\n]+/g, '');
      });
    for (const line of masked.split('\n')) lines[start++] = line;
  }
}

function damagedLabel(line, fields, hasField, nextField) {
  const lower = line.toLowerCase().replace(/^[*_]+/, '');
  const label = lower.split(':', 1)[0].trimEnd();
  const [first, second] = fields.keys();
  for (const name of fields.keys()) {
    // A standalone sentence may open with a field name. Require corroborating header context.
    const corroborated = hasField || (name === first && nextField?.name.toLowerCase() === second);
    if (corroborated && (lower === name || lower.startsWith(name + ' '))) return true;
    if (label === name && lower.includes(':')) return true;
    // A missing character in a label can leave the rest of the header intact.
    if (label.length === name.length - 1 && lower.includes(':') &&
        [...name].some((_, i) => name.slice(0, i) + name.slice(i + 1) === label)) return true;
  }
  return false;
}

// A later field can identify a damaged first label, but cannot start a header after prose.
function damagedHeaderEnd(lines, start, fields, endLine, hasField) {
  let gap = hasField;
  let tentative = false;
  for (let i = start; i < lines.length; i++) {
    const { line } = headerText(lines[i]);
    if (SECTION.test(line) || HTML_BLOCK.test(line)) break;
    if (!line) {
      if (!hasField) break;
      gap = true;
      continue;
    }
    const field = parseField(line, fields);
    if (field) hasField = true;
    let nextField;
    if (i === start && !hasField) {
      const next = lines[i + 1]?.trim() ? lines[i + 1] : lines[i + 2];
      if (next) nextField = parseField(headerText(next).line, fields);
    }
    if (field || ((hasField || i === start) && damagedLabel(line, fields, hasField, nextField))) {
      if (!tentative) endLine = i + 1;
      tentative = false;
    } else if (gap) break;
    else if (i === start) {
      // An unknown label needs more than one later field to distinguish it from a body list.
      if (!/^[^:]+:[ \t]*\S/.test(line)) break;
      tentative = true;
    }
    gap = false;
  }
  return endLine;
}

function parseHeader(text, fields) {
  // Retain physical line offsets for both findings and Git hunk attribution.
  const original = text.split('\n');
  const offset = frontmatterEnd(original);
  const lines = original.slice();
  const codeContinuations = new Set();
  if (text.includes('`') || text.includes('<!--')) maskInline(lines, offset, codeContinuations);
  const start = headerStart(lines, offset);
  const seen = new Map();
  const occurrences = [];
  let current;
  let duplicate;
  let endLine = 0;
  for (let i = start; i < lines.length; i++) {
    const { line, listItem, quoted, indented } = headerText(lines[i]);
    if (!line) {
      current = null;
      continue;
    }
    const field = parseField(line, fields);
    if (field) {
      current = { ...field, line: i + 1, end: i + 1, quoted };
      occurrences.push(current);
      if (seen.has(field.name)) duplicate ??= current;
      else seen.set(field.name, current);
    } else if (!current) {
      if (seen.size < fields.size) endLine = damagedHeaderEnd(lines, i, fields, endLine, seen.size > 0);
      break;
    } else {
      if ((quoted && (!current.quoted || /^>/.test(line))) || listItem || SECTION.test(line) || HTML_BLOCK.test(line)) break;
      if (seen.size === fields.size && current.value && !indented && !codeContinuations.has(i)) break;
      current.value += ' ' + line;
      current.end = i + 1;
    }
    endLine = i + 1;
  }
  const missing = [...fields.values()].filter(name => unfilled(seen.get(name)?.value));
  return { seen, missing, occurrences, duplicate, lines, original, startLine: Math.min(start + 1, lines.length), endLine };
}

function normalizeText(text) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function gitReader(ctx) {
  const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) && key.toUpperCase() !== 'GIT_EXEC_PATH') delete env[key];
  }
  return (...args) => execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', ctx.repoRoot, ...args],
    { env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 });
}

function baselineReader(ctx, git) {
  let base;
  let rules;
  const roots = new Set();
  return function previousHeader(path, fields) {
    if (!ctx.repoRoot) return null;
    // Use the same three-dot comparison as the runner for commit ranges.
    base ??= ctx.headCommit ? git('merge-base', ctx.baseCommit, ctx.headCommit).trim() : ctx.baseCommit ?? 'HEAD';
    let previous;
    try {
      previous = git('cat-file', 'blob', base + ':' + path);
    } catch (error) {
      if (!git('ls-tree', '-z', base, '--', path)) return null;
      throw error;
    }
    const text = normalizeText(previous);
    if (ctx.activeMode !== 'external' && rules === undefined) {
      // Unchanged manifests still exempt their subtrees in the current snapshot.
      const manifests = ctx.changes.map(change => change.path).filter(path => SKILL.test(path));
      let config = null;
      for (const entry of git('ls-tree', '-z', base, '--', CONFIG, ...manifests).split('\0')) {
        if (!/^100[0-7]{3} blob /.test(entry)) continue;
        const file = entry.slice(entry.indexOf('\t') + 1);
        if (file === CONFIG) config = git('cat-file', 'blob', base + ':' + CONFIG);
        else if (SKILL.test(file)) roots.add(posix.dirname(file));
      }
      rules = configuredRules(config);
    }
    const exempt = path === rules || inBundle(path, roots) || !text.trim() || isPointer(path, text, ctx.entrypoint);
    return { ...parseHeader(text, fields), exempt };
  };
}

function stagedDocuments(ctx, git) {
  const staged = new Map();
  if (!ctx.repoRoot || ctx.snapshotMode !== 'worktree') return staged;
  // A restored worktree can hide an index-only edit from the runner's combined diff.
  const entries = git('diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff',
    '--no-textconv', '--no-relative', '--diff-filter=AMT', '-z', ...(ctx.baseCommit ? [ctx.baseCommit] : []), '--').split('\0');
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const [, mode, , oid, status] = entries[i].split(' ');
    const path = entries[i + 1];
    if (/^100[0-7]{3}$/.test(mode) && /\.(?:md|markdown)$/i.test(path)) {
      staged.set(path, { raw: git('cat-file', 'blob', oid), modified: status === 'M' });
    }
  }
  return staged;
}

function changedSources(current, previous) {
  const source = (header, field) => header.original.slice(field.line - 1, field.end).join('\n');
  return current.occurrences.some((field, index) => {
    const before = previous.occurrences[index];
    return !before || source(current, field) !== source(previous, before);
  });
}

function checkHeader(text, fields, external, addedLines, readPrevious, compareSources) {
  const current = parseHeader(text, fields);
  const { seen, missing, occurrences, duplicate, lines, startLine, endLine } = current;
  if (external) {
    if (seen.size !== fields.size) return null;
    if (addedLines && (compareSources || !addedLines.length || !occurrences.some(field =>
      addedLines.some(line => line >= field.line && line <= field.end)))) {
      const prev = readPrevious();
      if (!prev && (!compareSources || !addedLines.length)) return null;
      if (prev?.seen.size === fields.size && !changedSources(current, prev)) return null;
    }
    return {
      line: startLine, message: 'OFIDD document header leaked into an upstream file.',
      fix: 'Remove the OFIDD header and use the upstream documentation style.',
    };
  }
  if (!missing.length && !duplicate) return null;
  if (addedLines && (compareSources || !addedLines.some(line =>
    line >= startLine && line <= endLine && headerText(lines[line - 1]).line))) {
    const prev = readPrevious();
    const regressed = prev
      ? (compareSources && changedSources(current, prev)) || (prev.exempt && Boolean(text.trim())) ||
        Boolean(duplicate && !prev.duplicate) || seen.size < prev.seen.size ||
        missing.some(name => prev.seen.has(name) && !unfilled(prev.seen.get(name).value))
      : !addedLines.length && seen.size > 0 && missing.length > 0;
    if (!regressed) return null;
  }
  if (duplicate) {
    return {
      line: duplicate.line, message: 'Duplicate header field: ' + duplicate.name,
      fix: 'Keep one non-empty header entry for this field.',
    };
  }
  return {
    line: seen.get(missing[0])?.line ?? startLine,
    message: 'Missing or empty header fields: ' + missing.join(', '),
    fix: 'Fill each listed header field before the body with a concrete value.',
  };
}

export async function run(ctx) {
  const external = ctx.activeMode === 'external';
  if (external && ctx.scope === 'repo') return { status: 'pass', findings: [] };
  const exempt = external ? null : exemptions(ctx);
  const git = gitReader(ctx);
  const previousHeader = baselineReader(ctx, git);
  const staged = external ? stagedDocuments(ctx, git) : new Map();
  const files = ctx.scope === 'repo' ? ctx.allTrackedFiles.map(path => ({ path })) : ctx.changes;
  const findings = [];
  let fields;
  for (const { path, status, addedLines } of files) {
    if (status === 'deleted' || !/\.(?:md|markdown)$/i.test(path) || exempt?.(path)) continue;
    if (ctx.inspectFile(path).kind !== 'file') continue;
    const raw = ctx.readFile(path);
    if (staged.get(path)?.raw === raw) staged.delete(path);
    const text = normalizeText(raw);
    if (!text.trim() && (external || status !== 'modified')) continue;
    if (!external && isPointer(path, text, ctx.entrypoint)) continue;
    fields ??= headerFields();
    // Git counts only LF. A single changed Git line can contain a whole CR-only document.
    const issue = checkHeader(text, fields, external, status === 'modified' ? addedLines : null,
      () => previousHeader(path, fields), /\r(?!\n)/.test(raw));
    if (issue) {
      findings.push({ severity: 'block', path, ...issue });
      staged.delete(path);
    }
  }
  for (const [path, { raw, modified }] of staged) {
    if (!raw.trim()) continue;
    fields ??= headerFields();
    const issue = checkHeader(normalizeText(raw), fields, true, modified ? [] : null,
      () => previousHeader(path, fields), true);
    if (issue) findings.push({ severity: 'block', path, ...issue });
  }
  if (staged.size) findings.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { status: findings.length ? 'fail' : 'pass', findings };
}
