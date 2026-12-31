import assert from 'node:assert/strict';

export const PASS = Object.freeze({ status: 'pass', findings: Object.freeze([]) });

export function createHygieneContext(source, options = {}) {
  const files = typeof source === 'string' ? { 'source.js': source } : source;
  const { diff, external = false, tracker, inspect, read, ...rest } = options;
  const overrides = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
  const changes = overrides.changes !== undefined ? overrides.changes : diff
    ? Object.entries(diff).map(([path, status]) => ({
        path, status, addedLines: status === 'modified' ? [1] : status === 'deleted' ? [] : null,
      })) : null;
  const activeMode = overrides.activeMode ?? (external ? 'external' : 'in-repo');
  const scope = overrides.scope ?? (diff || changes ? 'diff' : 'repo');
  const allTrackedFiles = overrides.allTrackedFiles ?? Object.keys(files).filter(p => diff?.[p] !== 'untracked');
  const scopeFiles = overrides.scopeFiles ?? (diff ? Object.keys(diff) : changes ? changes.map(c => c.path) : allTrackedFiles);
  const ctx = {
    activeMode, scope, snapshotMode: 'worktree', entrypoint: 'AGENTS.md', rulesFile: '.ofidd/rules.md',
    allTrackedFiles, scopeFiles, changes, offline: false,
    inspectFile(path) {
      inspect?.(path);
      if (!Object.hasOwn(files, path) || files[path] == null) return { exists: false, kind: 'missing' };
      const value = files[path];
      if (typeof value === 'string') return { exists: true, kind: 'file' };
      return { exists: value.kind !== 'missing' && value.kind !== 'unsafe', ...value };
    },
    readFile(path) {
      read?.(path);
      assert.ok(Object.hasOwn(files, path) && typeof files[path] === 'string', `Unexpected read of ${path}`);
      return files[path];
    },
    ...overrides,
  };
  if (!Object.hasOwn(overrides, 'inspection')) ctx.inspection = { activeMode: ctx.activeMode, effective: { tracker: tracker ?? null } };
  return ctx;
}

export function assertBlocked(result, expected, { message, fix } = {}) {
  assert.equal(result.status, 'fail');
  const byLine = expected.length && Array.isArray(expected[0]);
  assert.deepEqual(result.findings.map(f => (byLine ? [f.path, f.line] : f.path)), expected);
  for (const finding of result.findings) {
    assert.equal(finding.severity, 'block');
    if (message instanceof RegExp) assert.match(finding.message, message);
    else if (typeof message === 'string') assert.ok(finding.message.includes(message), finding.message);
    if (fix) assert.match(finding.fix ?? '', fix);
  }
}
