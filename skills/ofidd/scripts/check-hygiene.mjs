#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { inspectSetup, parseGitignoreRules, scanFootprintLeaks } from './inspect-setup.mjs';
import { withCapturedOutput } from './output-capture.mjs';
import {
  CASE_FOLD, DEFAULT_TEMPLATES_DIR, VALID_HOSTS, assertSafeRelativeTarget, assertValidOutDir,
  buildManifest, computeNormalizedSha256, inspectExistingTarget, isMainScript, readFileNoFollowVerified,
} from './render-templates.mjs';
import * as docHeaders from './hygiene-checks/doc-headers.mjs';
import * as docLinks from './hygiene-checks/doc-links.mjs';
import * as emptyPlaceholders from './hygiene-checks/empty-placeholders.mjs';
import * as duplicateEntrypoints from './hygiene-checks/duplicate-entrypoints.mjs';
import * as gitTrackingBoundary from './hygiene-checks/git-tracking-boundary.mjs';
import * as reviewNotes from './hygiene-checks/review-notes.mjs';
import * as todoAnchors from './hygiene-checks/todo-anchors.mjs';

export const HYGIENE_CHECKS = Object.freeze([
  docHeaders, docLinks, emptyPlaceholders, duplicateEntrypoints, gitTrackingBoundary, reviewNotes, todoAnchors,
]);

function selectChecks(modules, checks) {
  if (!Array.isArray(modules) || !modules.length) throw new Error('Expected at least one hygiene check');
  const ids = new Set();
  for (const { id, run } of modules) {
    if (typeof id !== 'string' || !id.trim() || ids.has(id) || typeof run !== 'function') {
      throw new Error(`Invalid or duplicate hygiene check: ${id}`);
    }
    ids.add(id);
  }
  if (checks === undefined) return modules;
  const groups = Array.isArray(checks) ? checks : [checks];
  if (!groups.length || groups.some(group => typeof group !== 'string')) throw new Error('Expected check IDs');
  const selected = groups.flatMap(group => group.split(',').map(id => id.trim()));
  for (const id of selected) {
    if (!ids.has(id)) throw new Error(`Unknown hygiene check: ${id}`);
  }
  return modules.filter(({ id }) => selected.includes(id));
}

function gitReader(repoRoot, callerEnv) {
  // Keep discovery and scope on the same worktree, even when invoked from a Git hook.
  const env = { ...(callerEnv ?? process.env), LC_ALL: 'C', LANG: 'C' };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) && key.toUpperCase() !== 'GIT_EXEC_PATH') delete env[key];
  }
  const gitOptions = ['--no-optional-locks', '-C', repoRoot];
  const git = (...args) => execFileSync('git', [...gitOptions, ...args], {
    env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024,
  });
  if (git('rev-parse', '--is-inside-work-tree', '--show-prefix').trimEnd() !== 'true') {
    throw new Error('--repo must be the Git worktree root');
  }
  return git;
}

function resolveCommit(git, ref) {
  if (ref === undefined) return null;
  if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new Error(`Invalid Git ref: ${ref}`);
  return git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
}

function records(output) {
  return output.split('\0').slice(0, -1);
}

function fileModes(entries) {
  const modes = new Map();
  for (const entry of records(entries)) {
    const file = entry.slice(entry.indexOf('\t') + 1);
    modes.set(file, entry.slice(0, 6));
  }
  return modes;
}

function snapshotFiles(git, repoRoot, headCommit) {
  const modes = fileModes(headCommit
    ? git('ls-tree', '-r', '-t', '-z', headCommit)
    : git('ls-files', '--cached', '--stage', '-z'));
  const allTrackedFiles = [];
  const gitlinks = new Set();
  const worktreeKey = file => CASE_FOLD ? file.toLowerCase() : file;
  for (const [file, mode] of modes) {
    if (mode !== '040000') allTrackedFiles.push(file);
    if (!headCommit && mode === '160000') gitlinks.add(worktreeKey(file));
  }
  allTrackedFiles.sort();
  const unsafe = () => ({ exists: false, kind: 'unsafe' });
  const missing = () => ({ exists: false, kind: 'missing' });
  const blob = file => git('cat-file', 'blob', `${headCommit}:${file}`);

  function inspectFile(file) {
    let parts;
    try {
      ({ parts } = assertSafeRelativeTarget(repoRoot, file));
    } catch {
      return unsafe();
    }
    if ((process.platform === 'win32' && file.includes('\\')) || parts.some(part => /^\.git\.*$/i.test(part))) {
      return unsafe();
    }
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      if (headCommit) {
        const mode = modes.get(parent);
        if (mode && mode !== '040000') return unsafe();
      } else if (gitlinks.has(worktreeKey(parent))) return unsafe();
    }
    if (headCommit) {
      const mode = modes.get(file);
      if (!mode) return missing();
      if (mode === '040000') return { exists: true, kind: 'dir' };
      if (mode === '160000') return { exists: true, kind: 'gitlink' };
      if (mode === '120000') return { exists: true, kind: 'symlink', symlinkTarget: blob(file) };
      return { exists: true, kind: 'file' };
    }

    const target = inspectExistingTarget(repoRoot, file);
    const gitlink = gitlinks.has(worktreeKey(file));
    if (target.state === 'missing') return missing();
    if (target.state === 'file') return gitlink ? unsafe() : { exists: true, kind: 'file' };
    if (target.state === 'symlink' && target.symlinkPath === file) {
      return { exists: true, kind: 'symlink', symlinkTarget: fs.readlinkSync(target.absTarget) };
    }
    if (target.state === 'not_file' && fs.lstatSync(target.absTarget).isDirectory()) {
      return { exists: true, kind: gitlink ? 'gitlink' : 'dir' };
    }
    return unsafe();
  }

  function readFile(file) {
    if (inspectFile(file).kind !== 'file') throw new Error(`Expected a regular file: ${file}`);
    return headCommit ? blob(file) : readFileNoFollowVerified(repoRoot, file);
  }
  return { allTrackedFiles, inspectFile, readFile };
}

const DIFF_OPTIONS = ['--no-renames', '--ignore-submodules=none', '--no-relative', '--no-ext-diff', '--no-textconv'];
const CHANGE_STATUS = { A: 'added', M: 'modified', D: 'deleted', T: 'typechange' };

function changeStatuses(git, diff, range) {
  const changes = new Map();
  if (range) {
    const fields = records(git(diff, '--name-status', '-z', ...DIFF_OPTIONS, range, '--'));
    for (let i = 0; i < fields.length; i += 2) {
      const status = CHANGE_STATUS[fields[i]];
      if (!status) throw new Error(`Unsupported Git change: ${fields[i]}`);
      changes.set(fields[i + 1], status);
    }
    return changes;
  }

  const files = records(git('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none'));
  for (let i = 0; i < files.length; i += 1) {
    const xy = files[i].slice(0, 2);
    const file = files[i].slice(3);
    if (xy.includes('U') || xy === 'AA' || xy === 'DD') throw new Error(`Unmerged path: ${file}`);
    if (/[RC]/.test(xy)) {
      // Porcelain -z puts the unprefixed source after the destination.
      const source = files[++i];
      if (xy.includes('R')) changes.set(source, 'deleted');
      changes.set(file, 'added');
    } else if (xy === '??') {
      changes.set(file, 'untracked');
    } else {
      const code = ['D', 'A', 'T', 'M'].find(code => xy.includes(code));
      if (!code) throw new Error(`Unsupported Git status: ${xy}`);
      changes.set(file, CHANGE_STATUS[code]);
    }
  }
  return changes;
}

function modifiedLines(git, diff, range) {
  // Unlike --raw, --numstat excludes stat-only changes that have no patch. Paths stay NUL-delimited.
  const output = git(diff, ...DIFF_OPTIONS, '--diff-filter=M', '--numstat', '-z', '--patch', '-U0',
    '--inter-hunk-context=0', '--no-color', '--submodule=short', range, '--');
  const lines = new Map();
  if (!output || output === '\0') return lines;
  const boundary = output.indexOf('\0\0');
  if (boundary < 0) throw new Error('Missing Git diff statistics');
  const paths = output.slice(0, boundary).split('\0').map(record => record.replace(/^(?:\d+|-)\t(?:\d+|-)\t/, ''));
  let index = 0;
  let added;
  for (const line of output.slice(boundary + 2).split('\n')) {
    if (line.startsWith('diff --git ')) {
      added = [];
      lines.set(paths[index++], added);
    } else if (line.startsWith('@@ ')) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match || !added) throw new Error('Invalid Git diff hunk');
      const start = Number(match[1]);
      const count = Number(match[2] ?? 1);
      for (let n = 0; n < count; n += 1) added.push(start + n);
    }
  }
  if (index !== paths.length) throw new Error('Git diff records and patches disagree');
  return lines;
}

function collectFiles(git, repoRoot, scope, baseCommit, headCommit) {
  const files = snapshotFiles(git, repoRoot, headCommit);
  if (scope === 'repo') return { ...files, scopeFiles: files.allTrackedFiles, changes: null };

  const range = headCommit ? `${baseCommit}...${headCommit}` : baseCommit;
  // Worktree git diff may rewrite the index on refresh even with --no-optional-locks.
  const diff = headCommit ? 'diff' : 'diff-index';
  const statuses = changeStatuses(git, diff, range);
  const lines = [...statuses.values()].includes('modified') ? modifiedLines(git, diff, range ?? 'HEAD') : new Map();
  if (baseCommit && !headCommit) {
    for (const [path, status] of statuses) {
      if (status === 'modified' && !lines.has(path)) statuses.delete(path);
    }
  }
  const scopeFiles = [...statuses.keys()].sort();
  const changes = scopeFiles.map(path => {
    const status = statuses.get(path);
    // A null line set covers the whole new file, including a replacement of a different type.
    const addedLines = status === 'deleted' ? [] : status === 'modified' ? lines.get(path) ?? [] : null;
    return { path, status, addedLines };
  });
  return { ...files, scopeFiles, changes };
}

function freezeContext(value) {
  if (value && (typeof value === 'object' || typeof value === 'function') && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeContext(child);
  }
  return value;
}

function resolveMergeBase(git, baseCommit, headCommit) {
  try {
    return git('merge-base', baseCommit, headCommit).trim() || baseCommit;
  } catch {
    return baseCommit;
  }
}

function hasBlobAtCommit(git, commit, file) {
  const modes = fileModes(git('--literal-pathspecs', 'ls-tree', '-z', commit, '--', file));
  return ['100644', '100755'].includes(modes.get(file));
}

function hasBuiltInSetupAtCommit(git, commit, entrypoint) {
  const modes = fileModes(git('--literal-pathspecs', 'ls-tree', '-z', commit, '--', '.ofidd/config.json', '.ofidd/.gitignore', entrypoint));
  const isBlob = file => ['100644', '100755'].includes(modes.get(file));
  if (isBlob('.ofidd/config.json') || isBlob('.ofidd/.gitignore')) return true;
  if (isBlob(entrypoint) && /\bofidd\b/i.test(git('cat-file', 'blob', `${commit}:${entrypoint}`))) return true;
  return false;
}

function buildContext({
  repo = '.', scope = 'diff', base, head, entrypoint = 'AGENTS.md', offline = false,
  inRepo = false, external = false, externalDir, remote, env, homeDir,
}, checks) {
  if (!['diff', 'repo'].includes(scope)) throw new Error('Expected --scope diff or repo');
  if (scope === 'repo' && (base !== undefined || head !== undefined)) throw new Error('Refs require --scope diff');
  if (head !== undefined && base === undefined) throw new Error('--head requires --base');
  if (inRepo && (external || externalDir !== undefined)) throw new Error('Mutually exclusive mode flags');
  if (typeof offline !== 'boolean') throw new Error('Expected boolean offline');

  const repoRoot = assertValidOutDir(repo);
  const git = gitReader(repoRoot, env);
  const baseCommit = resolveCommit(git, base);
  const headCommit = resolveCommit(git, head);
  const comparisonBase = baseCommit && headCommit ? resolveMergeBase(git, baseCommit, headCommit) : baseCommit;
  const inspection = inspectSetup(repoRoot, { entrypoint, inRepo, external, externalDir, remote, env, homeDir });
  const { state, reasons, rulesFile, rollbackCheckScript } = inspection;
  if (inspection.gitError) throw new Error(inspection.gitError);

  const externalRequested = external || externalDir !== undefined;
  // Preserve external footprint checks when the checked-out PR commit introduces in-repo setup signals.
  const switchedFromExternal = !inRepo && inspection.activeMode === 'in-repo' && Boolean(comparisonBase) &&
    (externalRequested || inspection.externalBindingDormant) && !hasBuiltInSetupAtCommit(git, comparisonBase, entrypoint);
  const activeMode = switchedFromExternal ? 'external' : inspection.activeMode;

  let footprintLeaks = inspection.footprintLeaks;
  if (switchedFromExternal) {
    const ext = inspection.external;
    const extFiles = [ext.rulesFile, ext.localRulesFile, ext.rollbackCheckScript];
    if (ext.safety.sandboxBlocked || ext.prepDraftsState === 'blocked' ||
        inspection.config.external.status === 'sandbox_blocked' ||
        extFiles.some(file => file?.status === 'sandbox_blocked')) {
      throw new Error('blocked setup: sandbox_read_blocked');
    }
    if (!ext.safety.safe) throw new Error('broken setup: unsafe_external_dir');
    if ((ext.ambiguousBoundRepoIds?.length ?? 0) > 1 ||
        (ext.remoteAmbiguous && inspection.config.external.status === 'valid')) {
      throw new Error('broken setup: ambiguous_remote');
    }
    if (inspection.globalRulesFile?.status === 'unsafe') throw new Error('broken setup: unsafe_global_rules_file');
    if (ext.localRulesFile?.status === 'unsafe') throw new Error('broken setup: unsafe_local_rules_file');
    if (['unsafe', 'invalid_json', 'schema_invalid'].includes(inspection.config.external.status)) {
      throw new Error(`broken setup: ${inspection.config.external.status}_external_config`);
    }
    if (inspection.config.external.status === 'valid' && inspection.config.external.value?.repoId !== ext.repoId) {
      throw new Error('broken setup: repo_id_mismatch');
    }
    if ([ext.rulesFile, ext.rollbackCheckScript].some(file => file?.status === 'missing' || file?.status === 'unsafe')) {
      throw new Error('broken setup: invalid_external_files');
    }
    footprintLeaks = scanFootprintLeaks(repoRoot, { entrypoint, env });
  }

  if (activeMode === 'external') {
    const incomplete = footprintLeaks.find(leak => leak.kind.endsWith('_scan_incomplete'));
    if (incomplete) throw new Error(`${incomplete.kind}: ${incomplete.detail}`);
  }
  const files = collectFiles(git, repoRoot, scope, baseCommit, headCommit);
  if (activeMode === 'external') {
    footprintLeaks = [...footprintLeaks, ...stagedFootprintLeaks(git, headCommit ? null : baseCommit, entrypoint)];
  }
  const deletedInSnapshot = Boolean(
    activeMode === 'in-repo' && (
      (comparisonBase && headCommit && hasBlobAtCommit(git, comparisonBase, '.ofidd/config.json') &&
        !hasBlobAtCommit(git, headCommit, '.ofidd/config.json')) ||
      (comparisonBase && !headCommit && hasBlobAtCommit(git, comparisonBase, '.ofidd/config.json') &&
        files.inspectFile('.ofidd/config.json').kind === 'missing') ||
      files.changes?.some(change => change.path === '.ofidd/config.json' && change.status === 'deleted')
    ),
  );
  if (deletedInSnapshot) throw new Error('broken setup: missing_ofidd_config');
  // A staged removal is still unsafe for setup until committed. The tracking check inspects the index.
  const removingLocalConfig = checks.length === 1 && checks[0] === gitTrackingBoundary && !headCommit &&
    inspection.config.local.targetState === 'tracked' &&
    !files.allTrackedFiles.some(file => file.toLowerCase() === '.ofidd/config.local.json');
  // Auto-discovery can serve a configless in-repo repository, but never bypasses external or deleted-config checks.
  const configless = activeMode === 'in-repo' && !externalRequested && !inspection.externalBindingDormant &&
    reasons.includes('missing_ofidd_config') &&
    reasons.every(reason => reason === 'missing_ofidd_config' || (removingLocalConfig && reason === 'unsafe_local_config')) &&
    !inspection.priorEvidence.some(signal => signal === 'HEAD:.ofidd/config.json' || signal === ':.ofidd/config.json');
  if (!switchedFromExternal && (state === 'blocked' || (state === 'broken' && !configless))) {
    throw new Error(`${state} setup: ${reasons.join(', ')}`);
  }
  const local = activeMode === 'in-repo';
  if (local && rulesFile.status === 'ok' && rulesFile.path) {
    if (!files.allTrackedFiles.includes(rulesFile.path)) throw new Error(`Untracked rules file: ${rulesFile.path}`);
    if (files.inspectFile(rulesFile.path).kind !== 'file') throw new Error(`Expected regular file: ${rulesFile.path}`);
  }
  const extReady = activeMode === 'external' && (switchedFromExternal ? inspection.external.bindingPresent : inspection.intact);
  const extRulesPath = switchedFromExternal
    ? (inspection.external.rulesFile?.status === 'ok' ? inspection.external.rulesFile.path : null)
    : (inspection.effective?.rulesFile ?? null);
  const extRollbackPath = switchedFromExternal
    ? (inspection.external.rollbackCheckScript?.status === 'ok' ? inspection.external.rollbackCheckScript.path : null)
    : (inspection.effective?.rollbackCheckScript ?? null);
  return freezeContext({
    repoRoot, activeMode, scope, ...files, baseCommit, headCommit, snapshotMode: headCommit ? 'commit' : 'worktree',
    entrypoint, rulesFile: local ? rulesFile.path : null, rollbackCheckScript: local ? rollbackCheckScript.path : null,
    externalDir: extReady ? inspection.external.externalDir : null,
    externalRulesFile: extReady ? extRulesPath : null, externalRollbackCheckScript: extReady ? extRollbackPath : null,
    offline, inspection, footprintLeaks,
  });
}

function assertRecord(value, fields) {
  if (value === null || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).some(key => !fields.includes(key))) {
    throw new Error('Invalid hygiene check record');
  }
}

function validateFinding(finding) {
  assertRecord(finding, ['severity', 'path', 'line', 'message', 'fix']);
  const { severity, path, line, message, fix } = finding;
  const hasLine = Object.hasOwn(finding, 'line');
  const hasFix = Object.hasOwn(finding, 'fix');
  if (!['block', 'warn'].includes(severity) || typeof path !== 'string' || !path.trim() || path.includes('\0') ||
      typeof message !== 'string' || !message.trim() ||
      (hasLine && line !== null && (!Number.isSafeInteger(line) || line < 1)) ||
      (hasFix && (typeof fix !== 'string' || !fix.trim()))) {
    throw new Error('Invalid hygiene finding');
  }
  return { severity, path, ...(hasLine && { line }), message, ...(hasFix && { fix }) };
}

function validateResult(result) {
  assertRecord(result, ['status', 'findings', 'error']);
  const { status, findings, error } = result;
  if (!['pass', 'fail', 'unverified', 'error'].includes(status) || !Array.isArray(findings)) {
    throw new Error('Expected a hygiene status and findings array');
  }
  const validated = Array.from(findings, validateFinding);
  if (status === 'error') {
    if (typeof error !== 'string' || !error || error.trim() !== error) throw new Error('Expected a trimmed error message');
    return { status, findings: validated, error };
  }
  if (Object.hasOwn(result, 'error') || (status === 'pass' ? validated.some(f => f.severity === 'block') : !validated.length)) {
    throw new Error('Inconsistent hygiene check result');
  }
  return { status, findings: validated };
}

function errorMessage(err) {
  try {
    return String(err instanceof Error ? err.message : err).trim() || 'Unknown error';
  } catch {
    return 'Unknown error';
  }
}

function invokeCheck(run, ctx) {
  return withCapturedOutput(async () => validateResult(await run(ctx)));
}

const OFIDD_GITIGNORE_RE = /(?:^|\/)(?:\.ofidd|ofidd\.json|ofidd\.local\.json|ofidd\.external\.json)(?:$|\/)/i;
const ROOT_FOOTPRINT_NAMES = ['.ofidd', 'ofidd.json', 'ofidd.local.json', 'ofidd.external.json'];

function footprintTemplates() {
  return new Map(VALID_HOSTS.flatMap(host => Object.entries(buildManifest(host, DEFAULT_TEMPLATES_DIR).templates)));
}

function matchFootprintContent(path, content, entrypoint, templates) {
  if (path === '.gitignore' && parseGitignoreRules(content).some(r => !r.negated && OFIDD_GITIGNORE_RE.test(r.raw))) {
    return path;
  }
  if (path === entrypoint && /\bofidd\b/i.test(content)) return path;
  if (templates.has(path) && (computeNormalizedSha256(content) === templates.get(path) ||
      /\bOFIDD\b|Commit-Locked Source Anchor/i.test(content))) return path;
  return null;
}

function stagedFootprintLeaks(git, baseCommit, entrypoint) {
  const templates = footprintTemplates();
  const stagedModes = fileModes(git('ls-files', '--cached', '--stage', '-z'));
  let candidates;
  if (baseCommit) {
    const fields = records(git('diff', '--cached', '--name-status', '-z', ...DIFF_OPTIONS, baseCommit, '--'));
    candidates = [];
    for (let i = 0; i < fields.length; i += 2) {
      if (fields[i] !== 'D') candidates.push(fields[i + 1]);
    }
  } else {
    let hasHead = false;
    try {
      git('rev-parse', '--verify', 'HEAD^{commit}');
      hasHead = true;
    } catch {
      hasHead = false;
    }
    if (hasHead) {
      const fields = records(git('diff', '--cached', '--name-status', '-z', ...DIFF_OPTIONS, 'HEAD', '--'));
      candidates = [];
      for (let i = 0; i < fields.length; i += 2) {
        if (fields[i] !== 'D') candidates.push(fields[i + 1]);
      }
    } else {
      candidates = [...stagedModes.keys()];
    }
  }
  const leaks = [];
  for (const path of candidates) {
    const root = path.split('/', 1)[0];
    if (ROOT_FOOTPRINT_NAMES.includes(root)) {
      leaks.push({ kind: 'staged_footprint', path: root, detail: `Staged OFIDD footprint at ${path}` });
      continue;
    }
    if (path !== entrypoint && path !== '.gitignore' && !templates.has(path)) continue;
    if (!['100644', '100755'].includes(stagedModes.get(path))) continue;
    const content = git('cat-file', 'blob', `:${path}`);
    const leak = matchFootprintContent(path, content, entrypoint, templates);
    if (leak) leaks.push({ kind: 'staged_footprint', path: leak, detail: `Staged OFIDD footprint at ${path}` });
  }
  return leaks;
}

function changedFootprint(ctx, path, templates) {
  const root = path.split('/', 1)[0];
  if (ROOT_FOOTPRINT_NAMES.includes(root)) return root;
  if (path !== ctx.entrypoint && path !== '.gitignore' && !templates.has(path)) return null;
  if (ctx.inspectFile(path).kind !== 'file') return null;
  return matchFootprintContent(path, ctx.readFile(path), ctx.entrypoint, templates);
}

function footprintFindings(ctx) {
  if (ctx.activeMode !== 'external') return [];
  const findings = new Map();
  for (const { path, detail } of ctx.footprintLeaks) {
    findings.set(path, { severity: 'block', path, message: detail });
  }
  // The live scan exempts upstream files unchanged from HEAD, which can itself be the proposed change.
  if (ctx.baseCommit && ctx.changes) {
    const templates = footprintTemplates();
    for (const { path, status } of ctx.changes) {
      if (status === 'deleted') continue;
      const leak = changedFootprint(ctx, path, templates);
      if (!leak || findings.has(leak)) continue;
      findings.set(leak, { severity: 'block', path: leak, message: 'OFIDD footprint in the selected change' });
    }
  }
  return [...findings.values()];
}

export async function runHygieneChecks(options = {}) {
  const checks = selectChecks(options.modules ?? HYGIENE_CHECKS, options.checks);
  const ctx = buildContext(options, checks);
  const results = [];
  let exitCode = 0;
  const footprint = footprintFindings(ctx);
  if (footprint.length) {
    results.push({ id: 'external-footprint', status: 'fail', findings: footprint });
    exitCode = 1;
  }
  for (const { id, run } of checks) {
    try {
      const result = await invokeCheck(run, ctx);
      results.push({ id, ...result });
      const { status, findings } = result;
      if (status === 'error') exitCode = 2;
      else if (status === 'fail' || findings.some(f => f.severity === 'block')) exitCode = Math.max(exitCode, 1);
    } catch (err) {
      results.push({ id, status: 'error', findings: [], error: errorMessage(err) });
      exitCode = 2;
    }
  }
  return { activeMode: ctx.activeMode, scope: ctx.scope, scopeFiles: ctx.scopeFiles, results, exitCode };
}

function tableCell(value) {
  return String(value).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, char =>
    ({ '\t': '\\t', '\r': '\\r', '\n': '\\n' })[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function formatTable({ results }) {
  const rows = ['CHECK\tSTATUS\tFINDINGS'];
  for (const { id, status, findings, error } of results) {
    rows.push([id, status, error ?? findings.length].map(tableCell).join('\t'));
    for (const { severity, path, line, message, fix } of findings) {
      rows.push([`  ${severity}`, line == null ? path : `${path}:${line}`, fix ? `${message} — ${fix}` : message]
        .map(tableCell).join('\t'));
    }
  }
  return rows.join('\n');
}

const USAGE = `Usage: check-hygiene.mjs [--repo <path>] [--scope diff|repo] [--base <ref> [--head <ref>]]
  [--checks <csv>] [--format json|table] [--entrypoint <path>] [--in-repo | --external]
  [--external-dir <dir>] [--remote <name>] [--offline] [-h|--help]
Checks: ${HYGIENE_CHECKS.map(check => check.id).join(', ')}`;

async function main() {
  try {
    const { values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: 'string' },
        scope: { type: 'string' },
        base: { type: 'string' },
        head: { type: 'string' },
        checks: { type: 'string', multiple: true },
        format: { type: 'string', default: 'json' },
        entrypoint: { type: 'string' },
        'in-repo': { type: 'boolean' },
        external: { type: 'boolean' },
        'external-dir': { type: 'string' },
        remote: { type: 'string' },
        offline: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      console.log(USAGE);
      return;
    }
    if (!['json', 'table'].includes(values.format)) throw new Error('Expected --format json or table');
    const result = await runHygieneChecks({
      ...values, inRepo: values['in-repo'], externalDir: values['external-dir'],
    });
    console.log(values.format === 'table' ? formatTable(result) : JSON.stringify(result));
    process.exitCode = result.exitCode;
  } catch (err) {
    console.error(JSON.stringify({ status: 'error', error: errorMessage(err) }));
    process.exitCode = 2;
  }
}

if (isMainScript(import.meta.url)) {
  await main();
}
