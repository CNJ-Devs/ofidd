import { headerLines } from '../utils/markdown.mjs';
import { posix } from 'node:path';
import { createBaselineReader, createGitReader, readStagedDiff, records } from '../utils/git.mjs';
import { isHygieneExcluded } from '../utils/glob.mjs';
import {
  activeManagedTemplates, hasModifiedProjectConfig, readBaselineProjectConfig, readSnapshotProjectConfig,
  resolveCheckHygiene, resolveHygiene, resolveManagedTemplates,
} from '../inspect-setup.mjs';
import { DEFAULT_TEMPLATES_DIR, assertValidOutDir, readFileNoFollowVerified } from '../render-templates.mjs';
import { pointerTarget } from './duplicate-entrypoints.mjs';

export const id = 'doc-headers';
export const description = 'Document headers';

const COMMUNITY = /(?:^|\/)(?:README(?:\.[A-Za-z0-9_-]+)?|CONTRIBUTING|CHANGELOG|SECURITY|CODE_OF_CONDUCT|LICENSE|COPYING|NOTICE)\.(?:md|markdown)$/i;
const DOT_DIR = /(?:^|\/)\.[^/]+\//;
const SKILL = /(?:^|\/)SKILL\.(?:[Mm][Dd]|[Mm][Aa][Rr][Kk][Dd][Oo][Ww][Nn])$/;

function inBundle(path, roots) {
  for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) {
    if (roots.has(dir)) return true;
  }
  return roots.has('.');
}

function exemptions(ctx) {
  const commitConfig = ctx.snapshotMode === 'commit' ? readSnapshotProjectConfig(ctx) : null;
  const rules = new Set([ctx.entrypoint, '.ofidd/rules.local.md']);
  rules.add(ctx.snapshotMode === 'commit' ? (commitConfig?.rulesFile ?? '.ofidd/rules.md') : ctx.rulesFile);
  const templates = new Set(
    Array.isArray(ctx.managedTemplates)
      ? ctx.managedTemplates
      : (commitConfig ? activeManagedTemplates(commitConfig) : resolveManagedTemplates(ctx)),
  );
  const hygiene = Object.hasOwn(ctx, 'hygiene')
    ? resolveHygiene(ctx.hygiene)
    : (commitConfig ? resolveHygiene(commitConfig.hygiene) : resolveCheckHygiene(ctx));

  const roots = new Set();
  function addManifest(path) {
    if (SKILL.test(path) && ctx.inspectFile(path).kind === 'file') roots.add(posix.dirname(path));
  }
  ctx.allTrackedFiles.forEach(addManifest);
  for (const change of ctx.changes ?? []) {
    if (change.status === 'untracked') addManifest(change.path);
  }

  return path => {
    if (rules.has(path) || templates.has(path) || DOT_DIR.test(path) || COMMUNITY.test(path) ||
        SKILL.test(path) || isHygieneExcluded(hygiene, id, path)) return true;
    return inBundle(path, roots);
  };
}

function isPointer(path, text, entrypoint) {
  return pointerTarget(text, path, new Set([entrypoint])) !== null;
}

function headerFields() {
  const template = readFileNoFollowVerified(assertValidOutDir(DEFAULT_TEMPLATES_DIR), 'doc-header.md');
  const fields = [...template.matchAll(/^([^:<\r\n]+):/gm)].map(match => match[1]);
  if (!fields.length) throw new Error('No fields in doc-header.md');
  return new Map(fields.map(field => [field.toLowerCase(), field]));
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

const BULLET = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;

function headerText(line) {
  const inner = line.replace(/^ {0,3}>[ \t]?/, '');
  const text = inner.replace(/^ {0,3}/, '').trimEnd();
  const listItem = BULLET.test(text);
  return { line: listItem ? text.replace(BULLET, '') : text, listItem, quoted: inner !== line, indented: /^\s/.test(inner) };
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
function damagedHeaderEnd(lines, start, fields, endLine, hasField, boundaries) {
  let gap = hasField;
  let tentative = false;
  for (let i = start; i < lines.length; i++) {
    const { line } = headerText(lines[i]);
    if (boundaries.has(i)) break;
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
  const { lines, start, codeContinuations, boundaries } = headerLines(text);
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
      if (seen.size < fields.size) endLine = damagedHeaderEnd(lines, i, fields, endLine, seen.size > 0, boundaries);
      break;
    } else {
      if ((quoted && (!current.quoted || /^>/.test(line))) || listItem || boundaries.has(i)) break;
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

function baselineState(ctx, git) {
  const baseline = createBaselineReader(ctx, { git, verifyHead: 'HEAD^{commit}' });
  let configState;
  let roots;
  function loadConfig() {
    if (configState !== undefined) return configState;
    configState = readBaselineProjectConfig(ctx, { baseline });
    return configState;
  }
  function loadRoots() {
    if (roots !== undefined) return roots;
    roots = new Set();
    const base = baseline.revision();
    // Unchanged manifests still exempt their subtrees in the current snapshot.
    const manifests = (ctx.changes ?? []).map(change => change.path).filter(path => SKILL.test(path));
    if (base !== null && manifests.length) {
      for (const entry of records(git('ls-tree', '-z', base, '--', ...manifests))) {
        if (!/^100[0-7]{3} blob /.test(entry)) continue;
        const file = entry.slice(entry.indexOf('\t') + 1);
        if (SKILL.test(file)) roots.add(posix.dirname(file));
      }
    }
    return roots;
  }
  function previousHeader(path, fields) {
    if (!ctx.repoRoot) return null;
    const base = baseline.revision();
    if (base === null) return null;
    let previous;
    try {
      previous = baseline.read(path);
    } catch (error) {
      if (!git('ls-tree', '-z', base, '--', path)) return null;
      throw error;
    }
    const text = normalizeText(previous);
    let exempt = !text.trim();
    if (!exempt && ctx.activeMode !== 'external') {
      const { rules, hygiene, templates } = loadConfig();
      exempt = path === rules || templates.has(path) || isHygieneExcluded(hygiene, id, path) ||
        inBundle(path, loadRoots()) || isPointer(path, text, ctx.entrypoint);
    }
    return { ...parseHeader(text, fields), exempt };
  }
  return { loadConfig, previousHeader };
}

function stagedDocuments(ctx, git) {
  const staged = new Map();
  if (!ctx.repoRoot || ctx.snapshotMode !== 'worktree') return staged;
  // A restored worktree can hide an index-only edit from the runner's combined diff.
  for (const { path, mode, oid, status } of readStagedDiff(git, ctx.baseCommit)) {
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
  const git = createGitReader(ctx.repoRoot);
  const baseState = baselineState(ctx, git);
  const { previousHeader } = baseState;
  const staged = external ? stagedDocuments(ctx, git) : new Map();
  let files = ctx.scope === 'repo' ? ctx.allTrackedFiles.map(path => ({ path })) : ctx.changes;
  if (!external && hasModifiedProjectConfig(ctx)) {
    const { rules: baseRules, hygiene: baseHygiene, templates: baseTemplates } = baseState.loadConfig();
    const seen = new Set(ctx.changes.map(change => change.path));
    const extra = [];
    for (const path of ctx.allTrackedFiles) {
      if (seen.has(path) || !/\.(?:md|markdown)$/i.test(path) || exempt(path)) continue;
      if (path === baseRules || isHygieneExcluded(baseHygiene, id, path) || baseTemplates.has(path)) {
        extra.push({ path, status: 'added', addedLines: null });
      }
    }
    if (extra.length) {
      files = [...ctx.changes, ...extra].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    }
  }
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
