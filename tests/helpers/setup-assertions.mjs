import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createGitEnv, gitEnv, gitSearchPath, readFile, removeFixture, writeFile } from './git-fixture.mjs';
import { settleChecks } from '../../scripts/settle-checks.mjs';
import { inspectSetup } from '../../skills/ofidd/scripts/inspect-setup.mjs';
import { runRollbackCheck } from '../../skills/ofidd/scripts/run-rollback-check.mjs';
import { writeTemplates } from '../../skills/ofidd/scripts/render-templates.mjs';

const execFileAsync = promisify(execFile);

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const TEMPLATES_DIR = path.join(REPO_ROOT, 'skills/ofidd/assets/templates');
export const INSPECT_CLI = path.join(REPO_ROOT, 'skills/ofidd/scripts/inspect-setup.mjs');
export const ROLLBACK_CLI = path.join(REPO_ROOT, 'skills/ofidd/scripts/run-rollback-check.mjs');
export const CANONICAL_OFIDD_GITIGNORE = fs.readFileSync(path.join(TEMPLATES_DIR, 'ofidd.gitignore'), 'utf8');
export const STARTER_ROLLBACK = fs.readFileSync(path.join(TEMPLATES_DIR, 'rollback-check.mjs'), 'utf8');
export const DEFAULT_CHECK = '.ofidd/scripts/rollback-check.mjs';
export const IS_NON_ROOT_POSIX = typeof process.getuid === 'function' && process.getuid() !== 0;

export const NONE_FILE = { path: null, source: 'none', status: 'none' };
export const ABSENT_VERIFICATION = { configured: false, status: 'absent', reasons: [] };
export const NO_CHECK = {
  configured: false, scriptPath: null, required: false, reasons: [], prBodyChecked: false, prBodyValid: null,
  verified: false, verification: { configured: false, status: 'not_run', reasons: [] },
};
export const VALID_EXTERNAL_BASE = { version: 1, ref: 'v0.1.0', repoId: 'github.com/cnj-devs/ofidd' };
export const TRACKER_BASE = { name: 'Work queue', keyPrefixes: ['ENG', 'INFRA'] };
export const PATTERN_TRACKER = { name: 'Requests', keyPattern: '^REQ/2026/[0-9]+$' };
export const INVALID_REGEX_TRACKER = { name: 'Invalid', keyPattern: '[unclosed' };
export const TRACKER_CASES = [
  TRACKER_BASE, { ...TRACKER_BASE, keySeparator: '-' },
  { name: 'T', keyPrefixes: ['T'], keySeparator: '' }, { name: '项目', keyPrefixes: ['FS'], keySeparator: '#' },
  PATTERN_TRACKER, { ...PATTERN_TRACKER, keyPattern: 'a'.repeat(300) },
  { ...PATTERN_TRACKER, keyPattern: 'a\nb|\u0000|\u001f|\u007f|\u0085|\u2028|\u2029' },
  { name: 'Stories', keyPattern: '^sc-[0-9]+$', keySeparator: '-' }, { ...PATTERN_TRACKER, keyPrefixes: ['REQ'] },
  { ...TRACKER_BASE, keyPattern: '(ENG|INFRA)#[0-9]+', keySeparator: '#' }, { ...PATTERN_TRACKER, keyPattern: '.*', keySeparator: '' },
];
export const expectedTracker = tracker => ({
  keyPrefixes: null, keyPattern: null, keySeparator: tracker.keyPattern ? null : '-', ...tracker,
});
export const LEGACY_STAGES = { issue: 'medium', pr: 'low', merge: 'none' };
export const POLICY_DIMENSION = { id: 'public-api', question: 'Does the public API change?', criteria: 'Inspect exports.', tier: 'high' };
export const POLICY_FLOOR = { id: 'interfaces', paths: ['src/**/api?.*', '*.idl'], tier: 'medium' };
export const SAMPLE_POLICY = { version: 1, dimensions: [POLICY_DIMENSION], protectedPaths: [POLICY_FLOOR] };

export { createGitEnv, gitEnv, gitSearchPath, readFile, removeFixture, settleChecks, writeFile };

export const okFile = (p, source = 'auto') => ({ path: p, source, status: 'ok' });
export const unsafeFile = (p, targetState, source = 'auto', symlinkPath = null) => ({
  path: p, source, status: 'unsafe', targetState, symlinkPath,
});
export const realSlash = p => fs.realpathSync(p).replace(/\\/g, '/');
export const mkdir = (root, rel) => fs.mkdirSync(path.join(root, rel), { recursive: true });
export const unlink = (root, rel) => fs.unlinkSync(path.join(root, rel));
export function symlink(root, rel, target) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.symlinkSync(target, abs);
  return abs;
}

export function gitRun(cwd, args, extraEnv) {
  return execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args,
  ], { cwd, encoding: 'utf8', env: extraEnv ? createGitEnv(extraEnv) : gitEnv, stdio: 'pipe' });
}

export function addCommit(dir, files = {}, message = 'commit') {
  for (const [rel, data] of Object.entries(files)) writeFile(dir, rel, data);
  gitRun(dir, ['add', '.']);
  gitRun(dir, ['commit', '-q', '-m', message]);
  return gitRun(dir, ['rev-parse', 'HEAD']).trim();
}

function withCleanup(cleanup, fn) {
  let isAsync = false;
  try {
    const res = fn();
    if (res && typeof res.then === 'function') { isAsync = true; return res.finally(cleanup); }
    return res;
  } finally {
    if (!isAsync) cleanup();
  }
}
export const withChmod = (target, mode, restore, fn) => {
  fs.chmodSync(target, mode);
  return withCleanup(() => fs.chmodSync(target, restore), fn);
};
export const withUnlink = (filePath, fn) => withCleanup(() => fs.rmSync(filePath, { force: true }), fn);
export function withEnv(overrides, fn) {
  const prev = Object.fromEntries(Object.keys(overrides).map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return withCleanup(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, fn);
}

export function assertCliResult(expected, args, { status, stdout, stderr }) {
  assert.equal(status, expected, JSON.stringify({ args, stdout, stderr }));
  if (expected === 1) {
    assert.equal(stdout, '');
    const error = JSON.parse(stderr);
    assert.equal(error.status, 'error');
    assert.ok(error.error);
    return error;
  }
  return { result: JSON.parse(stdout), stderr };
}

export async function checkBatch(cases, fn) {
  const width = Math.min(4, os.availableParallelism());
  for (let i = 0; i < cases.length; i += width) {
    await settleChecks(cases.slice(i, i + width).map((value, offset) => fn(value, i + offset)));
  }
}

export function createWorkspace(t, prefix = 'ofidd-setup-') {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const persistentRoot = fs.mkdtempSync(path.join(os.homedir(), '.ofidd-setup-'));
  t.after(() => { try { removeFixture(tmpRoot); } finally { removeFixture(persistentRoot); } });
  const fakeHome = path.join(persistentRoot, 'home');
  const ofiddHome = path.join(persistentRoot, 'ofidd-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(ofiddHome, { recursive: true });
  const extEnv = { OFIDD_HOME: ofiddHome, PATH: gitSearchPath };
  const cliEnv = createGitEnv({ OFIDD_HOME: ofiddHome, XDG_CONFIG_HOME: undefined });
  const secretFile = path.join(tmpRoot, 'secret.json');
  fs.writeFileSync(secretFile, '{}\n', 'utf8');

  const makeCase = name => { const dir = path.join(tmpRoot, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
  const initGitRepo = (name, remoteUrl = null) => {
    const dir = makeCase(name);
    gitRun(dir, ['init', '-q', '-b', 'main']);
    addCommit(dir, { 'README.md': '# Demo\n' }, 'init');
    if (remoteUrl) gitRun(dir, ['remote', 'add', 'origin', remoteUrl]);
    return dir;
  };
  const seedIntact = (name, host = 'github', {
    ref = 'v0.1.0', entrypoint = 'AGENTS.md', ofiddGitignore = CANONICAL_OFIDD_GITIGNORE,
    rootGitignore = null, extraConfig = {}, git = false, commitAll = false, remoteUrl = null,
  } = {}) => {
    const dir = makeCase(name);
    const rendered = writeTemplates(host, dir);
    writeFile(dir, entrypoint, '# Rules\nFollow OFIDD.\n');
    if (ofiddGitignore !== null) writeFile(dir, '.ofidd/.gitignore', ofiddGitignore);
    if (rootGitignore !== null) writeFile(dir, '.gitignore', rootGitignore);
    const cfg = { version: 1, ref, host, templates: rendered.templates, ...extraConfig };
    writeFile(dir, '.ofidd/config.json', JSON.stringify(cfg, null, 2));
    if (git || commitAll || remoteUrl) {
      gitRun(dir, ['init', '-q', '-b', 'main']);
      if (remoteUrl) gitRun(dir, ['remote', 'add', 'origin', remoteUrl]);
      if (commitAll) addCommit(dir, {}, 'init ofidd');
    }
    return { dir, rendered, cfg };
  };
  const seedExternal = (dir, cfg, files = {}) => {
    writeFile(dir, 'config.json', JSON.stringify({ version: 1, ref: 'v0.1.0', ...cfg }, null, 2));
    for (const [rel, data] of Object.entries(files)) writeFile(dir, rel, data);
    return dir;
  };
  const inspect = (repo, extra = {}) => inspectSetup(repo, { targetRef: 'v0.1.0', env: extEnv, homeDir: fakeHome, ...extra });
  const rollback = (repo, extra = {}) => runRollbackCheck(repo, { env: extEnv, homeDir: fakeHome, ...extra });
  const cliRb = (dir, expected, ...args) => assertCliResult(expected, args,
    spawnSync(process.execPath, [ROLLBACK_CLI, '--repo', dir, ...args], { encoding: 'utf8', env: cliEnv }));
  const cliRbAsync = async (dir, expected, ...args) => {
    const { stdout, stderr, code = 0 } = await execFileAsync(
      process.execPath, [ROLLBACK_CLI, '--repo', dir, ...args], { env: cliEnv },
    ).catch(err => { if (err.code !== expected) throw err; return err; });
    return assertCliResult(expected, args, { status: code, stdout, stderr });
  };
  const cliInspect = (repo, args = [], { env = cliEnv, expectedStatus = 0 } = {}) =>
    assertCliResult(expectedStatus, args, spawnSync(process.execPath, [INSPECT_CLI, '--repo', repo, ...args], { encoding: 'utf8', env }));

  return {
    tmpRoot, persistentRoot, fakeHome, ofiddHome, extEnv, cliEnv, secretFile,
    makeCase, initGitRepo, seedIntact, seedExternal, inspect, rollback, cliRb, cliRbAsync, cliInspect,
  };
}

export function assertNoExecutionSettings(report) {
  assert.equal(Object.hasOwn(report, 'autonomySource'), false);
  assert.equal(Object.hasOwn(report, 'autonomyBaseVerified'), false);
  if (report.effective) assert.equal(Object.hasOwn(report.effective, 'autonomy'), false);
}

export function assertLegacyConfigRejected(report, layer) {
  assertBroken(report, {
    intact: false, reason: `schema_invalid_${layer}_config`, noExecutionSettings: true,
    config: { [layer]: { status: 'schema_invalid', valid: false, value: null, errors: ['$.autonomy: unexpected property'] } },
  });
}

const NESTED_PARTIAL_KEYS = new Set(['safety', 'rulesFile', 'localRulesFile', 'rollbackCheckScript']);
function assertPartial(actual, expected, ctx) {
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) { assert.deepEqual(actual, expected, ctx); return; }
  assert.ok(actual && typeof actual === 'object', `${ctx}: expected object, got ${JSON.stringify(actual)}`);
  for (const [key, val] of Object.entries(expected)) {
    if (val instanceof RegExp) assert.match(String(actual[key] ?? ''), val, `${ctx}.${key}`);
    else if (NESTED_PARTIAL_KEYS.has(key) && val && typeof val === 'object' && !Array.isArray(val)) assertPartial(actual[key], val, `${ctx}.${key}`);
    else assert.deepEqual(actual[key], val, `${ctx}.${key}`);
  }
}

const REPORT_SCALAR_KEYS = ['state', 'intact', 'activeMode', 'sandboxBlocked', 'needsTargetRef', 'recordedManifestVerified', 'externalBindingDormant', 'dormantExternalDrafts'];
const REPORT_PARTIAL_KEYS = ['effective', 'rulesFile', 'localRulesFile', 'globalRulesFile', 'rollbackCheckScript', 'changeTieringPolicyFile', 'gitignore', 'rootGitignore', 'entrypoint', 'external'];
const KNOWN_SPEC_KEYS = new Set([
  ...REPORT_SCALAR_KEYS, ...REPORT_PARTIAL_KEYS,
  'gitError', 'reason', 'reasons', 'notReasons', 'exactReasons', 'config',
  'footprintLeaks', 'hasLeakKinds', 'priorEvidence', 'hasPriorEvidence',
  'nonEmptyPriorEvidence', 'noExecutionSettings',
]);

export function assertReport(report, spec = {}, label = '') {
  const ctx = label ? `${label}: ` : '';
  for (const key of Object.keys(spec)) {
    if (!KNOWN_SPEC_KEYS.has(key)) throw new Error(`${ctx}Unknown assertReport spec key "${key}"`);
  }
  for (const key of REPORT_SCALAR_KEYS) {
    if (Object.hasOwn(spec, key)) assert.equal(report[key], spec[key], `${ctx}${key}`);
  }
  if (Object.hasOwn(spec, 'gitError')) {
    if (spec.gitError === null) assert.equal(report.gitError, null, `${ctx}gitError`);
    else if (spec.gitError instanceof RegExp) assert.match(report.gitError ?? '', spec.gitError, `${ctx}gitError`);
    else assert.ok(typeof report.gitError === 'string' && report.gitError.length > 0, `${ctx}gitError`);
  }
  for (const r of [...(spec.reason ? [spec.reason] : []), ...(spec.reasons ?? [])]) {
    assert.ok(report.reasons.includes(r), `${ctx}expected reason ${r}, got ${JSON.stringify(report.reasons)}`);
  }
  for (const r of spec.notReasons ?? []) assert.ok(!report.reasons.includes(r), `${ctx}unexpected reason ${r}`);
  if (Object.hasOwn(spec, 'exactReasons')) assert.deepEqual(report.reasons, spec.exactReasons, `${ctx}reasons`);
  for (const f of REPORT_PARTIAL_KEYS) {
    if (Object.hasOwn(spec, f)) assertPartial(report[f], spec[f], `${ctx}${f}`);
  }
  for (const [layer, exp] of Object.entries(spec.config ?? {})) assertPartial(report.config[layer], exp, `${ctx}config.${layer}`);
  if (Object.hasOwn(spec, 'footprintLeaks')) assert.deepEqual(report.footprintLeaks, spec.footprintLeaks, `${ctx}footprintLeaks`);
  if (spec.hasLeakKinds) {
    const kinds = new Set(report.footprintLeaks.map(l => l.kind));
    for (const k of spec.hasLeakKinds) assert.ok(kinds.has(k), `${ctx}expected leak kind ${k}, got ${[...kinds]}`);
  }
  if (Object.hasOwn(spec, 'priorEvidence')) assert.deepEqual(report.priorEvidence, spec.priorEvidence, `${ctx}priorEvidence`);
  for (const item of spec.hasPriorEvidence ?? []) assert.ok(report.priorEvidence.includes(item), `${ctx}expected priorEvidence ${item}`);
  if (spec.nonEmptyPriorEvidence) assert.ok(report.priorEvidence.length > 0, `${ctx}priorEvidence non-empty`);
  if (spec.noExecutionSettings) assertNoExecutionSettings(report);
  return report;
}

export const assertIntact = (report, spec = {}, label = '') => assertReport(report, { state: 'up-to-date', intact: true, ...spec }, label);
export const assertBroken = (report, spec = {}, label = '') => assertReport(report, { state: 'broken', ...spec }, label);
export const assertBlocked = (report, spec = {}, label = '') => assertReport(report, { state: 'blocked', sandboxBlocked: true, ...spec }, label);

export function assertWorktreeIsolated(a, b, { sameExternal = true } = {}) {
  if (sameExternal) assert.equal(a.external.externalDir, b.external.externalDir);
  assert.notEqual(a.external.prepDir, b.external.prepDir);
  assert.notEqual(a.external.alignmentDir, b.external.alignmentDir);
  assert.notEqual(a.external.runtimeDir, b.external.runtimeDir);
}
