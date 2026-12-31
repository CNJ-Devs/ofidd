#!/usr/bin/env node
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspectSetup, loadProjectSchemas, validateAgainstSchema, validateProjectConfig } from './inspect-setup.mjs';
import {
  CASE_FOLD, assertValidOutDir, assertSafeRelativeTarget, inspectExistingTarget, isMainScript, isPlainObject,
  readFileNoFollowVerified,
} from './render-templates.mjs';
import {
  changeScope, configPath, defaultPolicy, defaultRollback, gitEntries, gitReader, isRegular,
  inspectRollbackSetup, policyDocument, readTrustedGovernance, rollbackGraph, runInspectedRollbackCheck, runTrustedRollbackCheck,
  withIsolatedGitDir,
} from './run-rollback-check.mjs';
import { records } from './utils/git.mjs';
import { matchGlob } from './utils/glob.mjs';

export { matchGlob };

const defaultRules = '.ofidd/rules.md';
const json = value => JSON.stringify(value, null, 2) + '\n';
const digest = value => createHash('sha256').update(value).digest('hex');

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isPlainObject(value)) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}

function context(repoDir, options, runDir) {
  const root = assertValidOutDir(repoDir);
  const git = gitReader(root, options.env);
  const locations = git(['rev-parse', '--show-prefix', '--path-format=absolute',
    '--git-path', 'objects', '--git-path', 'ofidd-runtime']).split('\n');
  const [prefix, objects, runtimePath] = locations;
  if (prefix || locations.length !== 4) throw new Error('--repo must be the worktree root');
  const localRuntime = path.join(root, '.ofidd', 'runtime');
  let gitRuntime = path.resolve(runtimePath);
  let saved, inspected, externalRuntime;
  const parent = runDir && path.dirname(runDir);
  const invalid = 'Expected a prepared run directory in the active runtime';
  if (runDir) {
    const name = path.basename(runDir);
    if (!/^change-tiering-[a-zA-Z0-9]{6}$/.test(name)) throw new Error(invalid);
    if (path.basename(parent) === path.basename(gitRuntime)) gitRuntime = assertValidOutDir(gitRuntime);
    if (parent === localRuntime && !safeLocalRuntime(root)) throw new Error('Unsafe runtime directory');
    if (parent !== localRuntime && parent !== gitRuntime) {
      inspected = inspectSetup(root, options);
      const binding = inspected.external;
      if (!binding.safety.safe || !binding.runtimeDir) throw new Error(invalid);
      externalRuntime = assertValidOutDir(binding.runtimeDir);
      if (parent !== externalRuntime) throw new Error(invalid);
    }
    saved = JSON.parse(readFileNoFollowVerified(parent, name + '.json'));
    options = { ...options, base: options.base ?? saved.base, head: options.head ?? saved.head };
  }
  const scope = changeScope(git, options);
  if (saved && saved.baseCommit !== scope.baseCommit) throw new Error('Prepared inputs changed. Run prepare again.');
  const setup = inspectRollbackSetup(root, git, scope, options, inspected);
  const external = setup.activeMode === 'external';
  const runtime = external ? externalRuntime ?? setup.external.runtimeDir
    : scope.baseCommit && parent === gitRuntime ? gitRuntime : localRuntime;
  if (parent && parent !== runtime) throw new Error(invalid);
  return { root, git, external, setup, runtime, gitRuntime, objects, scope, options, saved };
}

function governanceInputs(ctx, scope, options) {
  const { setup, external, root, git } = ctx;
  if (!external && scope.baseCommit) {
    return readTrustedGovernance(git, scope.baseCommit, options.templatesDir, setup.entrypoint.path);
  }
  if (setup.state === 'blocked' || setup.reasons.some(reason => reason !== 'missing_ofidd_config')) {
    throw new Error(`${setup.state}_setup: ${setup.reasons.join(', ')}`);
  }
  const policyRoot = external ? setup.external.externalDir : root;
  const policyPath = external && !setup.intact ? null : setup.changeTieringPolicyFile.path;
  const raw = policyPath ? readFileNoFollowVerified(fs.realpathSync(policyRoot), policyPath) : null;
  const policy = raw ? JSON.parse(raw) : { dimensions: [] };
  return { policy, policyPath, raw, rollbackPath: setup.rollbackCheckScript.path };
}

const maskKey = file => file.normalize('NFC').toLowerCase();

function parseObject(raw) {
  try {
    const value = JSON.parse(raw);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

function worktreeBytes(root, file) {
  const target = inspectExistingTarget(root, file);
  if (target.state !== 'file') return null;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(target.absTarget, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== target.lstat.dev || stat.ino !== target.lstat.ino) {
      throw new Error('Source changed during open: ' + file);
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function governancePaths(ctx, scope, inputs) {
  const { mainSchema, policySchema } = loadProjectSchemas();
  const { git, root } = ctx;
  const configs = new Map();
  function parseConfig(data) {
    // Recover usable masking paths even when other fields are corrupt.
    const utf8 = data && isUtf8(data);
    const config = data && parseObject(data);
    return { config, valid: utf8 && validateProjectConfig(config, mainSchema).valid };
  }
  function gitBytes(ref, file) {
    const entry = gitEntries(git, ref, file).get(file);
    return isRegular(entry?.mode) ? git(['cat-file', 'blob', entry.oid], { binary: true }) : null;
  }
  if (inputs.rollbackFiles) configs.set(scope.baseCommit, { config: inputs.config, valid: !!inputs.config });
  function configAt(ref) {
    if (!configs.has(ref)) configs.set(ref, parseConfig(gitBytes(ref, configPath)));
    return configs.get(ref);
  }
  const live = scope.to ? null : parseConfig(worktreeBytes(root, configPath));
  const before = configAt(scope.start);
  const after = scope.to ? configAt(scope.to) : live;
  const paths = new Set([
    inputs.policyPath ?? defaultPolicy,
    inputs.rollbackPath ?? defaultRollback,
    typeof inputs.config?.rulesFile === 'string' ? inputs.config.rulesFile : defaultRules,
  ]);
  function includeGraph(script, graph) {
    for (const file of graph.keys()) paths.add(file);
    if (graph.size && maskKey(script).startsWith('.ofidd/scripts/')) paths.add('.ofidd/scripts');
  }
  if (inputs.rollbackFiles) includeGraph(inputs.rollbackPath, inputs.rollbackFiles);
  for (const [ref, { config }] of [[scope.start, before], [scope.to, after]]) {
    const policy = typeof config?.changeTieringPolicyFile === 'string' ? config.changeTieringPolicyFile : defaultPolicy;
    const script = typeof config?.rollbackCheckScript === 'string' ? config.rollbackCheckScript : defaultRollback;
    const rules = typeof config?.rulesFile === 'string' ? config.rulesFile : defaultRules;
    paths.add(policy);
    paths.add(script);
    paths.add(rules);
    if (ctx.external || (scope.baseCommit && ref === scope.baseCommit)) continue;
    if (!validateAgainstSchema(script, mainSchema.properties.rollbackCheckScript, mainSchema).valid) continue;
    const read = file => ref ? gitBytes(ref, file) : worktreeBytes(root, file);
    includeGraph(script, rollbackGraph(script, read(script), policy, policySchema, read));
  }
  if (!before.valid || !after.valid ||
      before.config.changeTieringPolicyFile !== after.config.changeTieringPolicyFile ||
      before.config.rollbackCheckScript !== after.config.rollbackCheckScript ||
      before.config.rulesFile !== after.config.rulesFile ||
      canonicalJson(before.config.tracker) !== canonicalJson(after.config.tracker) ||
      canonicalJson(before.config.templates) !== canonicalJson(after.config.templates) ||
      canonicalJson(before.config.hygiene) !== canonicalJson(after.config.hygiene)) {
    paths.add(configPath);
  }
  return { paths: [...paths], configAt, live };
}

function policyMask(ctx, scope, inputs, { configAt, live }) {
  const { mainSchema, policySchema } = loadProjectSchemas();
  const paths = new Set([defaultPolicy]);
  const digests = new Set();
  if (inputs.raw) digests.add(digest(inputs.raw));
  if (!ctx.external && inputs.policyPath) paths.add(inputs.policyPath);
  function policyFile(config) {
    const file = config?.changeTieringPolicyFile;
    if (!validateAgainstSchema(file, mainSchema.properties.changeTieringPolicyFile, mainSchema).valid) return defaultPolicy;
    paths.add(file);
    return file;
  }
  function maskCopy(data) {
    const text = data?.toString('utf8').trim();
    if (text && !/^\{\s*\}$/.test(text)) digests.add(digest(data));
  }
  const refs = new Set([scope.start, scope.to]);
  if (!scope.to) {
    // null selects the stage-zero index, including during an unborn checkout.
    const head = ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD'], { statuses: [0, 1] }).trim();
    if (head) refs.add(head);
    maskCopy(worktreeBytes(ctx.root, policyFile(live.config)));
  }
  const seen = new Set();
  for (const ref of refs) {
    if (inputs.rollbackFiles && ref === scope.baseCommit) continue;
    const file = policyFile(configAt(ref).config);
    const entry = gitEntries(ctx.git, ref, file).get(file);
    if (isRegular(entry?.mode) && !seen.has(entry.oid)) {
      seen.add(entry.oid);
      maskCopy(ctx.git(['cat-file', 'blob', entry.oid], { binary: true }));
    }
  }
  const keys = [...paths].map(maskKey);
  function masksPath(file) {
    const key = maskKey(file);
    return keys.some(target => key === target || key.startsWith(target + '/'));
  }
  function isPolicy(data) {
    if (digests.has(digest(data))) return true;
    const doc = policyDocument(data, policySchema);
    return doc && (doc.dimensions.length > 0 || doc.protectedPaths?.length > 0);
  }
  return { masksPath, isPolicy };
}

const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=none', '--submodule=short'];

function workingGitlink(ctx, file, start, original, changed) {
  const marker = inspectExistingTarget(ctx.root, file + '/.git');
  if (!['file', 'not_file'].includes(marker.state)) throw new Error('Unresolved submodule: ' + file);
  const sub = (...args) => ctx.git(['-C', file, ...args]);
  if (sub('rev-parse', '--show-prefix') !== '\n') throw new Error('Invalid submodule root: ' + file);
  if (sub('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none')) {
    throw new Error('Dirty submodule: ' + file);
  }
  const oid = sub('rev-parse', '--verify', 'HEAD^{commit}').trim();
  const matches = changed
    ? ctx.git([...diffArgs, '--patch', start, '--', ':(literal)' + file]).split('\n').includes('+Subproject commit ' + oid)
    : original?.oid === oid;
  if (!matches) throw new Error('Submodule revision differs from diff: ' + file);
  return oid;
}

function validateLinkTarget(data, file) {
  if (!isUtf8(data)) throw new Error('Invalid UTF-8 symlink target: ' + file);
  return data;
}

function readLinkTarget(target) {
  return validateLinkTarget(fs.readlinkSync(target, { encoding: 'buffer' }), target);
}

function inspectChanges(ctx, scope, units, mask) {
  const { isPolicy } = mask;
  const masked = new Set();
  // Check both patch endpoints, including removed or renamed copies with arbitrary filenames.
  const before = gitEntries(ctx.git, scope.start);
  const files = gitEntries(ctx.git, scope.to);
  if (!scope.to) {
    const changed = new Set(units.map(item => item.path));
    for (const item of units) {
      if (item.status === 'D') files.delete(item.path);
      else if (!files.has(item.path)) files.set(item.path, {});
    }
    for (const file of records(ctx.git(['ls-files', '--deleted', '-z']))) files.delete(file);
    for (const [file, entry] of files) {
      if (entry.mode === '160000') {
        entry.oid = workingGitlink(ctx, file, scope.start, before.get(file), changed.has(file));
      }
    }
  }
  const checked = new Map();
  function concealed(entry, file) {
    if (!entry || entry.mode === '160000') return false;
    const key = entry.mode + ':' + entry.oid;
    if (!checked.has(key)) {
      const blob = ctx.git(['cat-file', 'blob', entry.oid], { binary: true });
      if (entry.mode === '120000') validateLinkTarget(blob, file);
      checked.set(key, isPolicy(blob));
    }
    return checked.get(key);
  }
  // Bind original bytes before redaction, including both endpoints of hidden changes.
  const hash = createHash('sha256');
  for (const { path: file, status } of units) {
    const key = maskKey(file);
    const entry = files.get(file);
    let current = entry;
    let data;
    if (!scope.to && status !== 'D' && entry?.mode !== '160000') {
      const src = inspectExistingTarget(ctx.root, file);
      if (src.state === 'file') {
        data = fs.readFileSync(src.absTarget, { flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) });
        current = ['file', src.lstat.mode & 0o111, digest(data)];
      } else if (src.state === 'symlink' && src.symlinkPath === file) {
        data = readLinkTarget(src.absTarget);
        current = ['symlink', digest(data)];
      } else {
        throw new Error('Unsafe or missing source: ' + file);
      }
    }
    hash.update(json([file, before.get(file), current]));
    if (mask.masksPath(file) || concealed(before.get(file), file) || (data ? isPolicy(data) : concealed(entry, file))) {
      masked.add(key);
    }
  }
  return { hidden: masked, changeDigest: hash.digest('hex'), files };
}

export function parseUntrackedDiff(data, file) {
  const end = data.indexOf('\0\0');
  const fields = data.slice(0, end).split('\0');
  const counts = /^(\d+|-)\t(\d+|-)\t$/.exec(fields[0]);
  if (end < 0 || !counts || (counts[1] === '-') !== (counts[2] === '-') ||
      fields.length !== 3 || fields[1] !== '/dev/null' || fields[2] !== file) {
    throw new Error('Invalid --no-index numstat or patch boundary for ' + file);
  }
  return { item: unit(file, 'A', counts[1], counts[2]), patch: data.slice(end + 2) };
}

function quoteGitPath(file) {
  const escapes = {
    '\\': '\\\\', '"': '\\"', '\x07': '\\a', '\b': '\\b', '\t': '\\t',
    '\n': '\\n', '\v': '\\v', '\f': '\\f', '\r': '\\r',
  };
  // Git octal escapes encode individual bytes, including multibyte UTF-8 paths.
  const encoded = Buffer.from(file).toString('latin1').replace(/["\\\x00-\x1f\x7f-\xff]/g,
    byte => escapes[byte] ?? '\\' + byte.charCodeAt(0).toString(8).padStart(3, '0'));
  return encoded === file ? file : '"' + encoded + '"';
}

function untrackedDiff(ctx, file) {
  const target = assertSafeRelativeTarget(ctx.root, file).absTarget;
  if (fs.lstatSync(target).isSymbolicLink()) {
    // --no-index can descend into a directory link when comparing it to /dev/null.
    const link = readLinkTarget(target).toString('utf8');
    const terminated = link.endsWith('\n');
    const lines = (terminated ? link.slice(0, -1) : link).split('\n');
    const range = lines.length === 1 ? '1' : '1,' + lines.length;
    const patch = [
      'diff --git ' + quoteGitPath('a/' + file) + ' ' + quoteGitPath('b/' + file),
      'new file mode 120000', '--- /dev/null', '+++ ' + quoteGitPath('b/' + file),
      '@@ -0,0 +' + range + ' @@', ...lines.map(line => '+' + line),
      ...(terminated ? [] : ['\\ No newline at end of file']), '',
    ].join('\n');
    return { item: unit(file, 'A', lines.length, 0), patch };
  }
  const data = ctx.git([...diffArgs, '--no-index', '--numstat', '-z', '-p', '--', '/dev/null', file], { statuses: [0, 1] });
  return parseUntrackedDiff(data, file);
}

function inventory(ctx, scope, mask) {
  if (!scope.to) return diffInventory(ctx, scope, mask, diffArgs);
  const diff = ['-c', 'core.attributesFile=/dev/null', '-c', 'core.quotePath=true', '-c', 'diff.context=3',
    ...diffArgs, '--full-index', '--src-prefix=a/', '--dst-prefix=b/', '--diff-algorithm=myers'];
  return withIsolatedGitDir(ctx.objects, scope.to, (gitDir, dir) => {
    try {
      return diffInventory(ctx, scope, mask, ['--git-dir=' + gitDir, '--attr-source=' + scope.to, ...diff]);
    } catch (error) {
      if (!/^unknown option: --attr-source=/.test(error.message)) throw error;
    }
    // Older Git reads attributes from its current directory. Isolate it from both checkout and index.
    const worktree = path.join(dir, 'tree');
    fs.mkdirSync(worktree, { mode: 0o700 });
    for (const [file, { mode, oid }] of gitEntries(ctx.git, scope.to)) {
      if (path.posix.basename(file) !== '.gitattributes' || !isRegular(mode)) continue;
      const target = assertSafeRelativeTarget(worktree, file).absTarget;
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      writeExclusive(target, ctx.git(['cat-file', 'blob', oid], { binary: true }));
    }
    const fallback = ['-C', worktree, '--git-dir=' + gitDir, '--work-tree=' + worktree, ...diff];
    return diffInventory(ctx, scope, mask, fallback);
  });
}

function diffInventory(ctx, scope, mask, diff) {
  const options = { isolated: Boolean(scope.to) };
  const { git } = ctx;
  const range = [scope.start, scope.to].filter(Boolean);
  const read = (...args) => git([...diff, ...args, ...range, '--'], options);
  const status = records(read('--name-status', '-z'));
  const units = records(read('--numstat', '-z')).map((row, i) => {
    const [, added, deleted, file] = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(row);
    if (status[i * 2 + 1] !== file) throw new Error('Diff changed during inventory');
    return unit(file, status[i * 2], added, deleted);
  });
  if (status.length !== units.length * 2) throw new Error('Incomplete diff inventory');
  const untrackedPatches = new Map();
  if (!scope.to) {
    const tracked = new Set(units.map(item => item.path));
    for (const file of records(git(['ls-files', '--others', '--exclude-standard', '-z']))) {
      if (file.endsWith('/') || tracked.has(file)) throw new Error(`Ambiguous untracked change: ${file}`);
      const { item, patch } = untrackedDiff(ctx, file);
      units.push(item);
      if (mask) untrackedPatches.set(file, patch);
    }
  }
  let patch = '';
  const changes = mask && inspectChanges(ctx, scope, units, mask);
  if (changes) {
    const { hidden } = changes;
    // Exclusions must use Git's exact spelling, even on case-insensitive filesystems.
    const exclusions = units.filter(item => hidden.has(maskKey(item.path)))
      .map(item => ':(exclude,literal)' + item.path);
    patch = git([...diff, '--patch', ...range, '--', ...exclusions], options);
    for (const [file, data] of untrackedPatches) if (!hidden.has(maskKey(file))) patch += data;
  }
  units.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const dirs = new Set();
  const blastRadius = { fileCount: units.length, additions: 0, deletions: 0, topLevelDirs: [] };
  units.forEach((item, i) => {
    item.id = `D${i + 1}`;
    blastRadius.additions += item.additions;
    blastRadius.deletions += item.deletions;
    if (item.path.includes('/')) dirs.add(item.path.split('/')[0]);
  });
  blastRadius.topLevelDirs = [...dirs].sort();
  return { packet: { units, blastRadius }, patch, changes };
}

function unit(file, status, added, deleted) {
  if (!file || file.includes('\\') || file.includes('\uFFFD') || /(^|\/)\.git\.*(\/|$)/i.test(file)) {
    throw new Error(`Unsafe or unsupported Git path: ${file}`);
  }
  const binary = added === '-';
  return { path: file, status, additions: binary ? 0 : Number(added), deletions: binary ? 0 : Number(deleted), binary };
}

function protectedMatches(policy, units) {
  return (policy.protectedPaths ?? []).flatMap(({ id, paths, tier, reason }) => {
    const evidence = units.filter(unit => paths.some(pattern => matchGlob(pattern, unit.path))).map(unit => unit.id);
    return evidence.length ? [{ id, tier, evidence, ...(reason ? { reason } : {}) }] : [];
  });
}

function safeLocalRuntime(root) {
  return inspectExistingTarget(root, '.ofidd/runtime/.probe').state === 'missing';
}

function allocateRunDir(runtime) {
  return fs.mkdtempSync(path.join(assertValidOutDir(runtime), 'change-tiering-'));
}

function createLocalRunDir(ctx) {
  const directory = '.ofidd/runtime';
  const probes = [directory + '/', directory + '/__ofidd_probe__',
    directory + '/change-tiering-probe/changes.patch', directory + '/change-tiering-probe/repo/probe'];
  // A candidate symlink can make check-ignore reject the pathspec with status 128.
  const ignored = paths => ctx.git(['check-ignore', '--no-index', '--', ...paths],
    { statuses: [0, 1, 128] }) === paths.join('\n') + '\n';
  if (!ignored(probes) || !safeLocalRuntime(ctx.root)) return null;
  // A directory-only rule matches the unsuffixed path only once the directory exists.
  const created = fs.mkdirSync(ctx.runtime, { recursive: true, mode: 0o700 });
  let runDir;
  try {
    if (!ignored([directory])) return null;
    fs.accessSync(ctx.runtime, fs.constants.W_OK | fs.constants.X_OK);
    runDir = allocateRunDir(ctx.runtime);
    return runDir;
  } finally {
    if (!runDir && created) {
      for (let current = ctx.runtime; current !== ctx.root; current = path.dirname(current)) {
        try {
          fs.rmdirSync(current);
        } catch (error) {
          if (['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) break;
          throw error;
        }
        if (current === created) break;
      }
    }
  }
}

function createRunDir(ctx) {
  let { runtime } = ctx;
  if (!runtime) throw new Error('No active runtime directory');
  if (!ctx.external) {
    try {
      const runDir = createLocalRunDir(ctx);
      if (runDir) return runDir;
    } catch (error) {
      if (!ctx.scope.baseCommit || !['EACCES', 'EPERM'].includes(error.code)) throw error;
    }
    if (!ctx.scope.baseCommit) throw new Error('Unsafe runtime directory or incomplete ignore rules');
    runtime = ctx.gitRuntime;
  }
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  return allocateRunDir(runtime);
}

function setDirectoryMode(root, mode) {
  fs.chmodSync(root, mode);
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) setDirectoryMode(path.join(root, entry.name), mode);
  }
}

function writeExclusive(file, data) {
  fs.writeFileSync(file, data, { flag: 'wx', mode: 0o400 });
}

function mirror(ctx, scope, mask, destination, units, files, governance) {
  const { git, root } = ctx;
  const { masksPath, isPolicy } = mask;
  const changed = new Set(units.map(item => item.path));
  // A case-insensitive mirror can hold only one spelling. Keep both changes in the patch and packet.
  const spellings = new Map();
  if (scope.to && CASE_FOLD) {
    const modified = new Set(governance.governanceModifiedFiles.map(maskKey));
    for (const file of files.keys()) {
      const key = maskKey(file);
      if (modified.has(key) && (!spellings.has(key) || file === key)) spellings.set(key, file);
    }
  }
  fs.mkdirSync(destination);
  for (const [file, { mode, oid }] of files) {
    if ((spellings.get(maskKey(file)) ?? file) !== file) continue;
    if (masksPath(file) || /(^|\/)\.git\.*(\/|$)/i.test(file)) continue;
    if (file.includes('\\') || file.includes('\uFFFD')) throw new Error(`Unsupported Git path: ${file}`);
    const target = assertSafeRelativeTarget(destination, file).absTarget;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (mode === '160000') {
      writeExclusive(target, `Subproject commit ${oid}\n`);
      continue;
    }
    if (scope.to) {
      let data;
      try {
        data = worktreeBytes(root, file);
      } catch {
        // The checkout is only a cache for the pinned blob.
      }
      const current = data && createHash(oid.length === 40 ? 'sha1' : 'sha256')
        .update(`blob ${data.length}\0`).update(data).digest('hex');
      const blob = current === oid ? data : git(['cat-file', 'blob', oid], { binary: true });
      if (!isPolicy(blob)) writeExclusive(target, blob);
      continue;
    }
    const src = inspectExistingTarget(root, file);
    const data = src.state === 'file' ? fs.readFileSync(src.absTarget) : null;
    if (src.state === 'symlink' && src.symlinkPath === file) {
      writeExclusive(target, readLinkTarget(src.absTarget));
      continue;
    }
    if (src.state !== 'file') throw new Error(`Unsafe or missing source: ${file}`);
    if (isPolicy(data)) continue;
    // Hardlinks share source modes. Only a read-only evaluator may access the run.
    if (!ctx.external && !changed.has(file) && isRegular(mode)) {
      try {
        fs.linkSync(src.absTarget, target);
        continue;
      } catch (err) {
        if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EMLINK'].includes(err.code)) throw err;
      }
    }
    fs.copyFileSync(src.absTarget, target, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(target, 0o400);
  }
}

function mirrorDigest(runDir, { masksPath, isPolicy }) {
  const root = assertValidOutDir(path.join(runDir, 'repo'));
  const hash = createHash('sha256');
  function visit(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = prefix + name;
      const target = path.join(dir, name);
      const stat = fs.lstatSync(target);
      if (/^\.git\.*$/i.test(name) || masksPath(file) || (!stat.isFile() && !stat.isDirectory())) {
        throw new Error('Unsafe or masked snapshot entry: ' + file);
      }
      if (stat.isDirectory()) {
        hash.update(json(['directory', file]));
        visit(target, file + '/');
      } else {
        const data = fs.readFileSync(target, { flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) });
        if (isPolicy(data)) throw new Error('Policy leaked into snapshot: ' + file);
        hash.update(json(['file', file, digest(data)]));
      }
    }
  }
  visit(root, '');
  return hash.digest('hex');
}

function applySemanticRollback(rollback, required) {
  if (!required || rollback.required) return rollback;
  return { ...rollback, required: true, reasons: [...rollback.reasons, 'semantic_rollback_required'] };
}

async function collect(ctx, { forceVerify = false, validateSnapshot } = {}) {
  const { scope, options } = ctx;
  const inputs = governanceInputs(ctx, scope, options);
  const { policy, policyPath } = inputs;
  const { paths, ...configs } = governancePaths(ctx, scope, inputs);
  const mask = policy.dimensions.length ? policyMask(ctx, scope, inputs, configs) : null;
  const { packet, patch, changes } = inventory(ctx, scope, mask);
  const files = packet.units.map(item => item.path);
  const keys = paths.map(maskKey);
  const governanceModifiedFiles = ctx.external ? [] : files.filter(file => {
    const key = maskKey(file);
    if (key === configPath && file !== configPath) return true;
    return keys.some(target => key === target || target.startsWith(key + '/') || key.startsWith(target + '/'));
  }).sort();
  const governance = {
    governanceSource: ctx.external ? 'external' : scope.baseCommit ? 'trusted_base' : 'worktree',
    governanceModified: governanceModifiedFiles.length > 0,
    governanceModifiedFiles,
  };
  const protectedPaths = protectedMatches(policy, packet.units);
  const questions = policy.dimensions.map(({ id, question, criteria }) => ({ id, question, criteria }));
  const snapshot = { scope, governance, policy, packet, patch, mask, files: changes?.files, protectedPaths, questions };
  // Only the trigger is bound. Recovery readiness can change between prepare and score.
  function onTrigger(trigger) {
    snapshot.signature = digest(json([ctx.root, scope, governance, policyPath, policy, packet, patch, changes?.changeDigest, trigger]));
    validateSnapshot?.(snapshot);
  }
  const rollback = governance.governanceSource === 'trusted_base'
    ? await runTrustedRollbackCheck(inputs, { base: options.base, head: options.head ?? null, files },
      options.prBodyFile, { repoRoot: ctx.root, forceVerify, onTrigger })
    : await runInspectedRollbackCheck(ctx.root, ctx.git, ctx.setup, scope, { ...options, files, forceVerify, onTrigger });
  return { ...snapshot, rollback };
}

function rejectSelfAttestation(options) {
  if (Object.hasOwn(options, 'rollbackVerified')) throw new Error('rollbackVerified is unsupported. Configure verifyRollback instead.');
}

export async function prepareChangeTiering(repoDir, options = {}) {
  rejectSelfAttestation(options);
  const ctx = context(repoDir, options);
  const rollbackRequired = options.rollbackRequired === true;
  const { packet, patch, scope, governance, mask, files, rollback, protectedPaths, questions, signature } =
    await collect(ctx, { forceVerify: rollbackRequired });
  const summary = { ...packet, ...governance, protectedPaths, rollback: applySemanticRollback(rollback, rollbackRequired) };
  if (!questions.length) {
    return { ...summary, needsEvaluator: false, tier: 'high', reason: 'unconfigured_change_tiering_policy' };
  }
  const runDir = createRunDir(ctx);
  try {
    mirror(ctx, scope, mask, path.join(runDir, 'repo'), packet.units, files, governance);
    writeExclusive(path.join(runDir, 'questions.json'), json(questions));
    writeExclusive(path.join(runDir, 'packet.json'), json(packet));
    writeExclusive(path.join(runDir, 'changes.patch'), patch);
    setDirectoryMode(runDir, 0o500);
    const bound = digest(json([signature, mirrorDigest(runDir, mask), rollbackRequired]));
    writeExclusive(runDir + '.json', json({ signature: bound, rollbackRequired, baseCommit: scope.baseCommit, base: options.base, head: options.head }));
    return { ...summary, needsEvaluator: true, runDir };
  } catch (err) {
    setDirectoryMode(runDir, 0o700);
    fs.rmSync(runDir, { recursive: true, force: true });
    throw err;
  }
}

function invalid(validationErrors) {
  return { status: 'invalid_answers', validationErrors };
}

function validateAnswers(answers, questions, units) {
  const errors = [];
  function shape(value, keys, label) {
    if (!isPlainObject(value)) {
      errors.push(`${label}: expected object`);
      return false;
    }
    for (const key of Object.keys(value)) if (!keys.includes(key)) errors.push(`${label}: unexpected field ${key}`);
    for (const key of keys) if (!Object.hasOwn(value, key)) errors.push(`${label}: missing field ${key}`);
    return true;
  }
  function list(value, label) {
    if (Array.isArray(value)) return value;
    errors.push(`${label}: expected array`);
    return [];
  }
  if (!shape(answers, ['dimensions', 'coveredUnits', 'uncoveredUnits'], '$')) return errors;
  const remainingUnits = new Set(units.map(item => item.id));
  const covered = new Set();
  for (const field of ['coveredUnits', 'uncoveredUnits']) {
    for (const id of list(answers[field], field)) {
      if (!remainingUnits.delete(id)) errors.push(`${field}: duplicate or unknown unit ${JSON.stringify(id)}`);
      if (field === 'coveredUnits') covered.add(id);
    }
  }
  for (const id of remainingUnits) errors.push(`Missing unit ${id} in coveredUnits or uncoveredUnits`);
  const remaining = new Set(questions.map(item => item.id));
  for (const [i, item] of list(answers.dimensions, 'dimensions').entries()) {
    const label = `dimensions[${i}]`;
    if (!shape(item, ['id', 'hit', 'evidence', 'reason'], label)) continue;
    if (!remaining.delete(item.id)) errors.push(`${label}: duplicate or unknown id ${JSON.stringify(item.id)}`);
    if (typeof item.hit !== 'boolean') errors.push(`${label}.hit: expected boolean`);
    if (typeof item.reason !== 'string' || !item.reason.trim()) errors.push(`${label}.reason: expected non-empty string`);
    const evidence = list(item.evidence, label + '.evidence');
    if (item.hit && !evidence.length) errors.push(`${label}: hit requires at least one covered D# as evidence`);
    const seen = new Set();
    for (const id of evidence) {
      if (!covered.has(id) || seen.has(id)) errors.push(`${label}.evidence: duplicate or non-covered unit ${JSON.stringify(id)}`);
      seen.add(id);
    }
  }
  for (const id of remaining) errors.push(`Missing dimension ${id}`);
  return errors;
}

export async function scoreChangeTiering(repoDir, options = {}) {
  rejectSelfAttestation(options);
  const runDir = assertValidOutDir(options.runDir);
  const ctx = context(repoDir, options, runDir);
  const { saved } = ctx;
  const { answers, keepSnapshot } = options;
  const prepared = JSON.parse(readFileNoFollowVerified(runDir, 'packet.json'));
  const preparedQuestions = JSON.parse(readFileNoFollowVerified(runDir, 'questions.json'));
  const errors = validateAnswers(answers, preparedQuestions, prepared.units);
  if (errors.length) return invalid(errors);
  const forceVerify = saved.rollbackRequired === true || options.rollbackRequired === true;
  const { packet, governance, policy, protectedPaths, rollback: mechanical } = await collect(ctx, {
    forceVerify,
    validateSnapshot({ signature, mask, packet, questions, patch }) {
      const bound = mask && digest(json([signature, mirrorDigest(runDir, mask), saved.rollbackRequired]));
      if (!questions.length || bound !== saved.signature || readFileNoFollowVerified(runDir, 'packet.json') !== json(packet) ||
          readFileNoFollowVerified(runDir, 'questions.json') !== json(questions) ||
          readFileNoFollowVerified(runDir, 'changes.patch') !== patch) {
        throw new Error('Prepared inputs changed. Run prepare again.');
      }
    },
  });
  const rollback = applySemanticRollback(mechanical, forceVerify);
  const hits = new Map(answers.dimensions.filter(item => item.hit).map(item => [item.id, item]));
  const dimensions = policy.dimensions.filter(item => hits.has(item.id))
    .map(({ id, tier }) => ({ ...hits.get(id), tier }));
  const matched = new Set(dimensions.flatMap(item => item.evidence));
  const uncovered = new Set(answers.uncoveredUnits);
  const uncoveredUnits = packet.units.map(item => item.id).filter(id => !matched.has(id) || uncovered.has(id));
  const signals = [...dimensions, ...protectedPaths].map(item => item.tier);
  const reasons = [];
  if (uncoveredUnits.length) {
    signals.push('high');
    reasons.push('uncovered_units');
  }
  if (rollback.required) {
    signals.push(rollback.verified === true ? 'medium' : 'high');
    reasons.push(rollback.verified === true ? 'rollback_verified' : 'rollback_unverified');
  }
  if (governance.governanceModified) {
    signals.push('high');
    reasons.push('governance_modified');
  }
  const tier = signals.includes('high') ? 'high' : signals.includes('medium') ? 'medium' : 'low';
  if (!keepSnapshot) {
    setDirectoryMode(runDir, 0o700);
    fs.rmSync(runDir, { recursive: true });
    fs.unlinkSync(runDir + '.json');
  }
  return { tier, reasons, ...packet, ...governance, dimensions, protectedPaths, rollback, uncoveredUnits };
}

const USAGE = `Usage: evaluate-change-tiering.mjs prepare [--base <ref> [--head <ref>]]
       evaluate-change-tiering.mjs score --run-dir <dir> [--answers <file>|-] [--keep-snapshot]
Both:  [--rollback-required] [--repo <path>] [--entrypoint <path>] [--in-repo | --external] [--external-dir <dir>] [--remote <name>]
Read questions.json, packet.json, changes.patch and repo/ from the run directory. Answer each question once.
Partition all D# IDs between coveredUnits and uncoveredUnits. Cite covered D# IDs for each hit.
Answers (stdin by default): {"dimensions":[{"id":"...","hit":true,"evidence":["D1"],"reason":"..."}],"coveredUnits":["D1"],"uncoveredUnits":[]}`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string', default: '.' }, base: { type: 'string' }, head: { type: 'string' },
      entrypoint: { type: 'string' }, 'in-repo': { type: 'boolean' }, external: { type: 'boolean' },
      'external-dir': { type: 'string' }, remote: { type: 'string' }, 'run-dir': { type: 'string' },
      'rollback-required': { type: 'boolean' }, answers: { type: 'string' }, 'keep-snapshot': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return console.log(USAGE);
  const [command] = positionals;
  if (positionals.length !== 1 || !['prepare', 'score'].includes(command)) throw new Error(USAGE);
  const options = {
    base: values.base, head: values.head, entrypoint: values.entrypoint, rollbackRequired: values['rollback-required'],
    inRepo: values['in-repo'], external: values.external, externalDir: values['external-dir'], remote: values.remote,
  };
  if (command === 'prepare') return console.log(JSON.stringify(await prepareChangeTiering(values.repo, options)));
  if (!values['run-dir']) throw new Error('score requires --run-dir');
  let result;
  try {
    options.answers = JSON.parse(fs.readFileSync(!values.answers || values.answers === '-' ? 0 : values.answers, 'utf8'));
  } catch (err) {
    result = invalid([`Cannot read answers: ${err.message}`]);
  }
  result ??= await scoreChangeTiering(values.repo, {
    ...options, runDir: values['run-dir'], keepSnapshot: values['keep-snapshot'],
  });
  if (result.validationErrors) process.exitCode = 2;
  console.log(JSON.stringify(result));
}

if (isMainScript(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    console.error(JSON.stringify({ status: 'error', error: err.message }));
    process.exitCode = 1;
  }
}
