import { decodeEntities, decodePercent, headingSlugs, linkTree, span } from '../utils/markdown.mjs';
import { posix } from 'node:path';
import { createBaselineReader } from '../utils/git.mjs';
import { isHygieneExcluded } from '../utils/glob.mjs';
import { hasModifiedProjectConfig, readBaselineProjectConfig, resolveCheckHygiene } from '../inspect-setup.mjs';

export const id = 'doc-links';
export const description = 'Local Markdown and MDX link targets and anchors';

const format = file => /\.(?:md|markdown|mdx)$/i.test(file);

function extract(file, source, previous) {
  const { tree, tags, unresolved, parseError } = linkTree(source, /\.mdx$/i.test(file), previous?.definitions);
  if (parseError) return { source, headings: new Set(), links: [], definitions: new Map(), parseError };
  const definitions = new Map();
  const headings = headingSlugs(tree);
  const links = [];
  for (const { tag, key, raw, line, endLine, decoded } of tags) {
    if (key === 'id' || (key === 'name' && tag === 'a')) headings.add(decoded ? raw : decodeEntities(raw));
    else if (key === 'href' || key === 'src') {
      links.push({ line, endLine, html: !decoded, raw, url: raw, ref: null, key: JSON.stringify([tag, key, raw]) });
    }
  }
  // Postorder keeps an image's finding before its enclosing link.
  function collect(node) {
    node.children?.forEach(collect);
    if (!node.position) return;
    const { startLine: line, endLine, start, end } = span(node);
    const raw = node.raw ?? node.url;
    if (node.type === 'definition') {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, { line, endLine, raw, url: node.url });
    } else if (['link', 'linkReference', 'image', 'imageReference'].includes(node.type)) {
      const ref = node.identifier ?? null;
      const key = JSON.stringify([source.slice(start, end), ref, raw]);
      links.push({ line, endLine, key, ref, raw, url: node.url });
    }
  }
  collect(tree);
  for (const node of unresolved) {
    const { startLine: line, endLine } = span(node);
    links.push({ line, endLine, ref: node.identifier });
  }
  return { source, headings, links, definitions };
}

function touches(link, addedLines) {
  if (!addedLines) return true;
  for (let line = link.line; line <= link.endLine; line++) {
    if (addedLines.has(line)) return true;
  }
  return false;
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

function resolveLink(source, { raw, html, url }) {
  if (raw.includes('\0') || /^(?:<(?:\.{3}|…)>|`.*`)$/.test(raw)) return;
  const target = html ? decodeEntities(raw) : url;
  if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/|\?)/i.test(target) || /<[^>]+>/.test(target)) return;
  const hash = target.indexOf('#');
  const fragment = hash < 0 ? '' : decodePercent(target.slice(hash + 1));
  const path = decodePercent(target.split(/[?#]/, 1)[0]);
  const directory = path.startsWith('/') ? '.' : posix.dirname(source);
  const file = path ? posix.join(directory, path).replace(/\/$/, '') : source;
  return { file, fragment, isDir: path.endsWith('/') };
}

// The runner exposes only the selected snapshot. Read historical blobs from
// the same comparison base as its worktree diff or three-dot commit range.
function baselineReader(ctx) {
  const baseline = createBaselineReader(ctx, { verifyHead: 'HEAD^{commit}' });
  const documents = new Map();
  return file => {
    if (!ctx.repoRoot) return null;
    if (!documents.has(file)) {
      const doc = extract(file, baseline.revision() === null ? '' : baseline.read(file));
      documents.set(file, doc);
    }
    return documents.get(file);
  };
}

export async function run(ctx) {
  const hygiene = resolveCheckHygiene(ctx);
  const findings = [];
  const documents = new Map();
  const kinds = new Map();
  function kind(file) {
    if (!kinds.has(file)) kinds.set(file, ctx.inspectFile(file).kind);
    return kinds.get(file);
  }
  function document(file) {
    if (!documents.has(file)) documents.set(file, extract(file, ctx.readFile(file), changed.get(file) ? baseline(file) : null));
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
    if (doc.parseError) continue;
    if (before && !before.parseError) {
      const lost = new Set(before.headings);
      for (const anchor of doc.headings) lost.delete(anchor);
      if (lost.size) removedAnchors.set(file, lost);
    } else if (!before) {
      // In-memory callers without a baseline can only identify touched headings.
      const edits = changed.get(file);
      const unchanged = doc.source.split(/\r\n?|\n/).map((line, i) => edits.has(i + 1) ? '' : line);
      const untouched = extract(file, unchanged.join('\n')).headings;
      if ([...doc.headings].some(anchor => !untouched.has(anchor))) removedAnchors.set(file, null);
    }
  }
  let newlyCovered = false;
  if (hasModifiedProjectConfig(ctx)) {
    const { hygiene: baseHygiene } = readBaselineProjectConfig(ctx);
    if (baseHygiene) {
      for (const path of ctx.allTrackedFiles) {
        if (!format(path) || removed.has(path) || isHygieneExcluded(hygiene, id, path)) continue;
        if (isHygieneExcluded(baseHygiene, id, path)) {
          changed.set(path, null);
          newlyCovered = true;
        }
      }
    }
  }
  const repo = ctx.scope === 'repo';
  const scanInbound = removed.size || typeChanges.size || (removedAnchors.size && ctx.activeMode !== 'external');
  const sources = new Set(repo || scanInbound ? ctx.allTrackedFiles : []);
  for (const file of changed.keys()) sources.add(file);
  const orderedSources = newlyCovered ? [...sources].sort() : sources;
  for (const path of orderedSources) {
    if (!format(path) || isHygieneExcluded(hygiene, id, path) || (removed.has(path) && !changed.has(path)) || kind(path) !== 'file') continue;
    const doc = document(path);
    if (doc.parseError) {
      if (repo || changed.has(path)) {
        findings.push({
          severity: 'block', path, line: doc.parseError.line,
          message: 'Invalid MDX syntax: ' + doc.parseError.message,
          fix: 'Fix the MDX syntax error so the document parses cleanly.',
        });
      }
      continue;
    }
    const addedLines = changed.get(path);
    const before = addedLines ? baseline(path) : null;
    for (const link of linksIn(doc, addedLines, before)) {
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
