import { posix } from 'node:path';
import { commentLines, detectLanguage } from '../utils/comments.mjs';
import { createBaselineReader, createGitReader, hunkLines, patchHunks, readStagedDiff, records } from '../utils/git.mjs';
import { isHygieneExcluded } from '../utils/glob.mjs';
import { hasModifiedProjectConfig, readBaselineProjectConfig, resolveCheckHygiene } from '../inspect-setup.mjs';
import { configuredIssueKeys, previousKeys } from './todo-anchors.mjs';

export const id = 'review-notes';
export const description = 'Review note anchors';

const MARKER = /(?:(?<![A-Za-z0-9_.-])|(?<=--))@review-note(?:(?![A-Za-z0-9_-])|(?=--+!?>))/;
const PLATITUDE = /^(?:intentional|do not touch|legacy(?: workaround)?|workaround|hack|magic|keep as is|don['’]t touch)[.!?]*$/i;
const EXPIRY = /^(?:@[^/@\s]+\/)?[^/@\s][^@\s]*@[^@\s]+$/;
const ISSUE = /^(?!.*(?:^|\/)\.{1,2}(?:\/|[#!]))(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?[#!]\d+$/;

function parseNote(text) {
  const tag = /^@review-note\s+[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*/.exec(text);
  if (!tag) return null;
  let rest = text.slice(tag[0].length);
  const attrs = {};
  for (;;) {
    const attr = /^\s+\[(ref|until):([^\[\]]+)\]/.exec(rest);
    if (!attr) break;
    const value = attr[2].trim();
    if (!value || Object.hasOwn(attrs, attr[1])) return null;
    if (attr[1] === 'until' && !EXPIRY.test(attr[2])) return null;
    attrs[attr[1]] = value;
    rest = rest.slice(attr[0].length);
  }
  const premise = /^\s*:\s*(.+)$/.exec(rest)?.[1].trim();
  return premise ? { ref: attrs.ref, premise } : null;
}

function localTarget(ref, file, invalidated, issueKeys) {
  if (!ref || issueKeys?.valid(ref) || /^[a-z][a-z0-9+.-]*:\/\//i.test(ref) || /^RFC-\d+(?:#.*)?$/i.test(ref) ||
      /^[A-Z][A-Z0-9_]*-\d+$/.test(ref) || /^@[^/\s]+\/[^/\s]+$/.test(ref)) return null;
  const [path] = ref.split('#', 1);
  if (path === '.' || path === '..' || path === './') return { path };
  if (/^\.\.?\//.test(path)) return { path: posix.join(posix.dirname(file), path) };
  if (ISSUE.test(ref)) return null;
  if (path.includes('/') || /#L\d+/.test(ref) || invalidated.has(path)) return { path };
  // Dotted symbols and bare file names are ambiguous without a snapshot entry.
  if (path.startsWith('.') || posix.extname(path)) return { path, ambiguous: true };
  return null;
}

function noteBody({ body, opener, closed }) {
  // Extra closing decoration cannot supply a missing premise or disguise a platitude.
  if (opener === '/*') {
    body = body.trimStart().replace(/^[*!]+/, '');
    if (closed) body = body.replace(/(?<!\*)\*+$/, '');
  } else if (opener === '{-') {
    body = body.trimStart().replace(/^[-|]+/, '');
    if (closed) body = body.replace(/(?<!-)-+$/, '');
  } else if (opener === '<#') {
    body = body.trimStart().replace(/^#+/, '');
    if (closed) body = body.replace(/(?<!#)#+$/, '');
  } else if (opener === '#|') {
    body = body.trimStart().replace(/^\|+/, '');
    if (closed) body = body.replace(/(?<!\|)\|+$/, '');
  } else if (opener === '<!--') {
    if (closed) body = body.replace(/(?<!-)-+$/, '');
  } else if (opener.startsWith('--[')) {
    body = body.trimStart().replace(/^--+/, '');
    if (closed) body = body.replace(/(?<!-)--+$/, '');
  } else if (opener.startsWith('//')) body = body.replace(/^[!/]+/, '');
  else if (opener === '!') body = body.replace(/^!+/, '');
  else if (opener === '#') body = body.replace(/^#+/, '');
  else if (opener === ';') body = body.replace(/^;+/, '');
  else if (opener === '--') body = body.replace(/^-+/, '');
  return body.trimStart();
}

function checkNote(ctx, file, body, changed, { invalidated, issueKeys, previous }) {
  const parsed = parseNote(body);
  if (!parsed) {
    if (!changed) return;
    return {
      message: 'Invalid @review-note syntax.',
      fix: 'Use an uppercase tag, optional [ref:…] and [until:pkg@ver] attributes, a colon and a premise.',
    };
  }
  if (changed && PLATITUDE.test(parsed.premise.replace(/\s+/g, ' '))) {
    return {
      message: 'Bare platitude in @review-note.',
      fix: 'State what would break if the code changed.',
    };
  }
  const target = localTarget(parsed.ref, file, invalidated, issueKeys);
  if (target === null) return;
  if (!changed && !invalidated.has(target.path) && !previous?.valid(parsed.ref)) return;
  const { kind } = ctx.inspectFile(target.path);
  if (kind !== 'file' && !(target.ambiguous && kind === 'missing')) {
    return {
      message: 'Missing or non-regular @review-note target: ' + (target.path || parsed.ref),
      fix: 'Correct the file reference or remove the stale citation.',
    };
  }
}

// The index can contain a leak even when the worktree diff is empty.
function* stagedSources(ctx) {
  if (!ctx.repoRoot || ctx.snapshotMode === 'commit') return;
  const git = createGitReader(ctx.repoRoot);
  for (const { path, mode, oid, status, patch } of readStagedDiff(git, ctx.baseCommit)) {
    if (mode !== '100644' && mode !== '100755') continue;
    const text = git('cat-file', 'blob', oid);
    if (text.includes('\0') || !text.includes('@review-note')) continue;
    let added = null;
    if (status === 'M') {
      added = new Set();
      for (const hunk of patchHunks(patch())) {
        for (const number of hunkLines(hunk)) added.add(number);
      }
    }
    yield { path, text, added };
  }
}

function externalNotes(ctx, files) {
  const locations = new Map();
  function scan(path, text, added) {
    if (text.includes('\0') || !text.includes('@review-note')) return;
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if ((added === null || added.has(index + 1)) && MARKER.test(line)) {
        if (!locations.has(path)) locations.set(path, new Set());
        locations.get(path).add(index + 1);
      }
    }
  }
  for (const [path, added] of files) {
    if (added?.size !== 0 && ctx.inspectFile(path).kind === 'file') scan(path, ctx.readFile(path), added);
  }
  for (const { path, text, added } of stagedSources(ctx)) scan(path, text, added);
  const findings = [];
  const paths = [...locations.keys()];
  if (ctx.repoRoot) paths.sort();
  for (const path of paths) {
    for (const line of [...locations.get(path)].sort((a, b) => a - b)) {
      findings.push({
        severity: 'block', path, line, message: 'Added @review-note in external mode.',
        fix: 'Remove the marker and express the premise in the upstream comment style.',
      });
    }
  }
  return { status: findings.length ? 'fail' : 'pass', findings };
}

// The snapshot inspector exposes the new mode only. Look up the old mode for
// deletions and type changes against the same comparison tree as the runner.
function previousRegularFiles(ctx, candidates) {
  if (!candidates.length || !ctx.repoRoot) return new Set(candidates);
  const { git, revision } = createBaselineReader(ctx, { verifyHead: 'HEAD' });
  const base = revision();
  if (base === null) return new Set();
  const regular = new Set();
  for (let i = 0; i < candidates.length; i += 128) {
    const paths = candidates.slice(i, i + 128);
    const tree = git('ls-tree', '-z', base, '--', ...paths);
    for (const entry of records(tree)) {
      if (/^100(?:644|755) blob /.test(entry)) regular.add(entry.slice(entry.indexOf('\t') + 1));
    }
  }
  return regular;
}

export async function run(ctx) {
  const external = ctx.activeMode === 'external';
  if (external && ctx.scope === 'repo') return { status: 'pass', findings: [] };

  const candidates = [];
  const files = new Map();
  for (const { path, status, addedLines } of ctx.changes ?? []) {
    if (status === 'deleted' || ctx.inspectFile(path).kind !== 'file') {
      if (!external && (status === 'deleted' || status === 'typechange')) candidates.push(path);
    } else {
      files.set(path, addedLines === null ? null : new Set(addedLines));
    }
  }
  if (external) return externalNotes(ctx, files);
  const issueKeys = configuredIssueKeys(ctx);
  const hygiene = resolveCheckHygiene(ctx);
  const invalidated = previousRegularFiles(ctx, candidates);
  // Only a valid configured tracker could have exempted an unchanged citation.
  const baseline = previousKeys(ctx, issueKeys);
  const previous = baseline?.configured ? baseline : null;
  const targets = { invalidated, issueKeys, previous };
  const recheck = invalidated.size > 0 || previous !== null;
  if (ctx.scope === 'repo' || recheck) {
    for (const path of ctx.allTrackedFiles) {
      if (!files.has(path) && !invalidated.has(path)) files.set(path, ctx.scope === 'repo' ? null : new Set());
    }
  }
  let newlyUnexempted = false;
  if (hasModifiedProjectConfig(ctx)) {
    const { hygiene: baseHygiene } = readBaselineProjectConfig(ctx);
    if (baseHygiene) {
      const deleted = new Set((ctx.changes ?? []).filter(c => c.status === 'deleted').map(c => c.path));
      for (const path of ctx.allTrackedFiles) {
        if (deleted.has(path) || /\.(?:md|markdown|mdx)$/i.test(path) || isHygieneExcluded(hygiene, id, path)) continue;
        if (isHygieneExcluded(baseHygiene, id, path) && ctx.inspectFile(path).kind === 'file') {
          files.set(path, null);
          newlyUnexempted = true;
        }
      }
    }
  }

  const orderedFiles = newlyUnexempted
    ? [...files.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    : files;
  const findings = [];
  for (const [path, added] of orderedFiles) {
    if (/\.(?:md|markdown|mdx)$/i.test(path) || isHygieneExcluded(hygiene, id, path)) continue;
    if (!recheck && added?.size === 0) continue;
    if (ctx.inspectFile(path).kind !== 'file') continue;
    const text = ctx.readFile(path);
    if (text.includes('\0') || !text.includes('@review-note')) continue;
    const mixed = detectLanguage(path) === 'unknown';
    let lastReported;
    for (const comment of commentLines(text, path, { extended: true })) {
      const { line, gitLine } = comment;
      if (mixed && line === lastReported) continue;
      const body = noteBody(comment);
      if (MARKER.exec(body)?.index !== 0) continue;
      const changed = added === null || added.has(gitLine);
      if (!changed && !recheck) continue;
      const issue = checkNote(ctx, path, body, changed, targets);
      if (issue) {
        findings.push({ severity: 'block', path, line, ...issue });
        lastReported = line;
      }
    }
  }
  return { status: findings.length ? 'fail' : 'pass', findings };
}
