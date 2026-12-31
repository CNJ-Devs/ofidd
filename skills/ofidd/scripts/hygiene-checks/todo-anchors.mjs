import { commentLines } from '../utils/comments.mjs';
import { externalKeys, externalMarkers, externalSpan } from '../utils/external-keys.mjs';
import { createBaselineReader, patchHunks } from '../utils/git.mjs';
import { isHygieneExcluded } from '../utils/glob.mjs';
import {
  hasModifiedProjectConfig, loadProjectSchemas, readBaselineProjectConfig, readSnapshotProjectConfig,
  resolveCheckHygiene, resolveTracker, validateProjectConfig,
} from '../inspect-setup.mjs';

export const id = 'todo-anchors';
export const description = 'Issue-linked TODO and FIXME anchors';
const configPath = '.ofidd/config.json';

function activeTracker(ctx) {
  const { inspection } = ctx;
  if (ctx.activeMode === 'external') {
    if (inspection.activeMode === 'external') return inspection.effective?.tracker;
    const external = inspection.config?.external;
    return external?.status === 'valid' ? external.value?.tracker : null;
  }
  if (ctx.snapshotMode !== 'commit') return inspection?.effective?.tracker;
  return readSnapshotProjectConfig(ctx)?.tracker ?? null;
}

function issueKeys(tracker) {
  const { keyPrefixes, keySeparator, keyPattern } = resolveTracker(tracker) ?? {
    keyPrefixes: ['#'], keySeparator: '', keyPattern: null,
  };
  const prefixes = keyPrefixes?.map(prefix => prefix + (keySeparator ?? '')) ?? [];
  // The wrapper alone can accidentally balance an invalid source such as a)(b.
  if (keyPattern !== null) new RegExp(keyPattern);
  const pattern = keyPattern === null ? null : new RegExp(`^(?:${keyPattern})$`);
  function valid(ref) {
    if (!ref) return false;
    if (!pattern) {
      return prefixes.some(prefix => ref.startsWith(prefix) && /^[1-9][0-9]*$/.test(ref.slice(prefix.length)));
    }
    if (!pattern.test(ref)) return false;
    if (prefixes.length) return prefixes.some(prefix => ref.startsWith(prefix));
    return !keySeparator || ref.includes(keySeparator);
  }
  return { prefixes, keyPattern, keySeparator, valid, configured: Boolean(tracker) };
}

export function configuredIssueKeys(ctx) {
  const tracker = activeTracker(ctx);
  return tracker ? issueKeys(tracker) : null;
}

function baselineReader(ctx) {
  return createBaselineReader(ctx, { verifyHead: 'HEAD^{commit}' });
}

export function previousKeys(ctx, keys, baseline = baselineReader(ctx)) {
  if (ctx.activeMode !== 'in-repo' || ctx.scope !== 'diff') return null;
  const config = ctx.changes?.find(change => change.path === configPath);
  if (!config) return null;
  // A non-regular or broken baseline cannot establish which existing keys were valid.
  const recheck = { configured: false, valid: ref => Boolean(ref) };
  if (config.status === 'typechange') return recheck;
  let tracker = null;
  if (config.status === 'modified' || config.status === 'deleted') {
    const text = baseline.read(configPath);
    let previousConfig;
    try {
      previousConfig = JSON.parse(text);
    } catch {
      return recheck;
    }
    if (!validateProjectConfig(previousConfig, loadProjectSchemas().mainSchema).valid) return recheck;
    tracker = previousConfig.tracker;
  }
  keys ??= issueKeys(null);
  const previous = issueKeys(tracker);
  // Pattern changes can narrow the accepted set even when every prefix survives.
  if (previous.keyPattern !== keys.keyPattern || previous.keySeparator !== keys.keySeparator ||
      (!previous.prefixes.length && keys.prefixes.length) ||
      previous.prefixes.some(prefix => !keys.prefixes.includes(prefix))) return previous;
  return null;
}

function previousMarkers(baseline, path, external) {
  const visible = new Map();
  const key = (line, marker) => JSON.stringify([line, marker.name, marker.ref, marker.condition]);
  for (const { gitLine, body } of commentLines(baseline.read(path), path)) {
    for (const marker of markers(body, external)) {
      const id = key(gitLine, marker);
      visible.set(id, (visible.get(id) ?? 0) + 1);
    }
  }
  if (!visible.size) return () => false;

  // A zero-length hunk starts after its numbered line. Map unchanged lines back across each edit.
  const hunks = patchHunks(baseline.patch(path));
  const end = (start, count) => start + Math.max(0, count - 1);
  let hunk = hunks.next().value;
  let offset = 0;
  return (line, marker) => {
    while (hunk && line > end(hunk.start, hunk.count)) {
      offset = end(hunk.oldStart, hunk.oldCount) - end(hunk.start, hunk.count);
      hunk = hunks.next().value;
    }
    const id = key(line + offset, marker);
    const count = visible.get(id);
    if (!count) return false;
    visible.set(id, count - 1);
    return true;
  };
}

function* markers(body, external) {
  const matches = external ? externalMarkers(body, external)
    : [...body.matchAll(/\b(TODO|FIXME)\b(?:\(([^()]*)\)(?=[:\s]|$))?/g)];
  for (const [index, match] of matches.entries()) {
    const span = body.slice(match.index + match[0].length, matches[index + 1]?.index);
    const anchor = external ? externalSpan(span, external) : { ref: match[2], condition: /[\p{L}\p{N}]/u.test(span) };
    yield { name: match[1], ...anchor };
  }
}

export async function run(ctx) {
  const configured = configuredIssueKeys(ctx);
  if (ctx.activeMode === 'external' && (ctx.scope === 'repo' || !configured)) {
    return { status: 'pass', findings: [] };
  }

  const hygiene = resolveCheckHygiene(ctx);
  const keys = configured ?? issueKeys(null);
  const example = keys.keyPattern ? '<issue-ref>' : keys.prefixes[0] + '<positive-integer>';
  const external = ctx.activeMode === 'external' ? externalKeys(keys) : null;
  const baseline = baselineReader(ctx);
  const previous = previousKeys(ctx, keys, baseline);
  const newlyCovered = new Set();
  if (hasModifiedProjectConfig(ctx)) {
    const { hygiene: baseHygiene } = readBaselineProjectConfig(ctx, { baseline });
    if (baseHygiene) {
      for (const path of ctx.allTrackedFiles) {
        if (/\.(?:md|markdown|mdx)$/i.test(path) || isHygieneExcluded(hygiene, id, path)) continue;
        if (isHygieneExcluded(baseHygiene, id, path)) newlyCovered.add(path);
      }
    }
  }
  const files = ctx.scope === 'repo' ? ctx.allTrackedFiles.map(path => ({ path })) : ctx.changes;
  let targets = files;
  if (previous || newlyCovered.size) {
    const byPath = new Map(files.map(change => [
      change.path,
      change.status !== 'deleted' && newlyCovered.has(change.path)
        ? { path: change.path, status: 'added', addedLines: null }
        : change,
    ]));
    for (const path of ctx.allTrackedFiles) {
      if (byPath.has(path)) continue;
      if (newlyCovered.has(path)) byPath.set(path, { path, status: 'added', addedLines: null });
      else if (previous) byPath.set(path, { path, addedLines: [] });
    }
    targets = [...byPath.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }
  const findings = [];
  for (const { path, status, addedLines } of targets) {
    const compare = status === 'modified' && ctx.repoRoot;
    if (status === 'deleted' || /\.(?:md|markdown|mdx)$/i.test(path) || isHygieneExcluded(hygiene, id, path)) continue;
    if (!compare && !previous && addedLines?.length === 0) continue;
    if (ctx.inspectFile(path).kind !== 'file') continue;
    const text = ctx.readFile(path);
    if (text.includes('\0') || !/\b(?:TODO|FIXME)\b/.test(text)) continue;
    const changed = addedLines && new Set(addedLines);
    let wasVisible;
    for (const { body, line, gitLine } of commentLines(text, path)) {
      const untouched = changed && !changed.has(gitLine);
      if (untouched && !compare && !previous) continue;
      for (const marker of markers(body, external)) {
        const { name, ref, condition } = marker;
        const valid = keys.valid(ref);
        if (untouched && (valid || !condition || !previous?.valid(ref))) {
          if (!compare) continue;
          wasVisible ??= previousMarkers(baseline, path, external);
          if (wasVisible(gitLine, marker)) continue;
        }
        if (!valid || !condition) {
          findings.push({
            severity: 'block', path, line,
            message: valid ? `${name} is missing a remaining condition` : `${name} requires a valid Issue reference`,
            fix: `Use ${name}(${valid ? ref : example}): <remaining condition>`,
          });
        } else {
          findings.push({
            severity: 'warn', path, line,
            message: `UNVERIFIED (offline): remote Issue liveness not checked for ${ref}`,
          });
        }
      }
    }
  }
  if (findings.some(f => f.severity === 'block')) return { status: 'fail', findings };
  return { status: findings.length ? 'unverified' : 'pass', findings };
}
