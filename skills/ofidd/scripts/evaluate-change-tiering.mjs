#!/usr/bin/env node
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildSanitizedGitEnv, inspectSetup, loadProjectSchemas, validateAgainstSchema } from './inspect-setup.mjs';
import {
  assertValidOutDir, assertSafeRelativeTarget, inspectExistingTarget, isMainScript, isPlainObject,
  readFileNoFollowVerified,
} from './render-templates.mjs';
import { runRollbackCheck } from './run-rollback-check.mjs';

const json = value => JSON.stringify(value, null, 2) + '\n';
const digest = value => createHash('sha256').update(value).digest('hex');
const records = text => text.split('\0').slice(0, -1);

// Track reachable offsets so repeated wildcards never cause exponential backtracking.
export function matchGlob(pattern, file) {
  const chars = [...file];
  let offsets = new Set([0]);
  for (const token of pattern.match(/(?:^|(?<=\/))\*\*\/|\*\*|./gsu) ?? []) {
    const next = new Set();
    for (const i of offsets) {
      if (token === '**/') {
        next.add(i);
        for (let j = i; j < chars.length; j++) if (chars[j] === '/') next.add(j + 1);
      } else if (token === '*' || token === '**') {
        next.add(i);
        for (let j = i; j < chars.length && (token === '**' || chars[j] !== '/'); j++) next.add(j + 1);
      } else if (i < chars.length && (token === '?' ? chars[i] !== '/' : token === chars[i])) {
        next.add(i + 1);
      }
    }
    offsets = next;
    if (!offsets.size) return false;
  }
  return offsets.has(chars.length);
}

function gitReader(root, env) {
  const gitEnv = buildSanitizedGitEnv(env);
  return (args, { binary = false, statuses = [0] } = {}) => {
    const result = spawnSync('git', ['-C', root, ...args], {
      env: gitEnv, maxBuffer: 128 * 1024 * 1024, encoding: binary ? 'buffer' : 'utf8',
    });
    if (result.error) throw result.error;
    if (!statuses.includes(result.status)) throw new Error(result.stderr.toString().trim() || `git ${args[0]} failed`);
    return result.stdout;
  };
}

function context(repoDir, options) {
  const root = assertValidOutDir(repoDir);
  const git = gitReader(root, options.env);
  if (git(['rev-parse', '--show-prefix']).trim()) throw new Error('--repo must be the worktree root');
  const setup = inspectSetup(root, options);
  const external = setup.activeMode === 'external';
  if (!external && (options.external || options.externalDir)) throw new Error('In-repo setup takes precedence over external mode');
  if (setup.state === 'blocked' || setup.reasons.some(reason => reason !== 'missing_ofidd_config')) {
    throw new Error(`${setup.state}_setup: ${setup.reasons.join(', ')}`);
  }
  if (!external && inspectExistingTarget(root, '.ofidd/runtime/.probe').state !== 'missing') {
    throw new Error('Unsafe runtime directory');
  }
  const policyRoot = external ? setup.external.externalDir : root;
  const policyPath = external && !setup.intact ? null : setup.changeTieringPolicyFile.path;
  const raw = policyPath ? readFileNoFollowVerified(fs.realpathSync(policyRoot), policyPath) : null;
  const policy = raw ? JSON.parse(raw) : { dimensions: [] };
  const policyDigest = raw && digest(raw);
  const rollbackPath = setup.rollbackCheckScript.path;
  const runtime = external ? setup.external.runtimeDir : path.join(root, '.ofidd', 'runtime');
  return { root, git, external, entrypoint: setup.entrypoint.path, policy, policyPath, policyDigest, rollbackPath, runtime };
}

function changeScope(git, { base, head }) {
  if (head != null && base == null) throw new Error('--head requires --base');
  const resolve = ref => git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
  const to = head == null ? null : resolve(head);
  const from = base == null ? git(['rev-parse', '--verify', '--quiet', 'HEAD'], { statuses: [0, 1] }).trim() : resolve(base);
  // Git recognizes its empty tree without writing it into an unborn repository.
  const start = to ? git(['merge-base', from, to]).trim() : from || git(['hash-object', '-t', 'tree', '--stdin']).trim();
  return { start, to };
}

const maskKey = file => file.normalize('NFC').toLowerCase();

const configPath = '.ofidd/config.json';
const defaultPolicy = '.ofidd/change-tiering-policy.json';
const isRegular = mode => mode === '100644' || mode === '100755';

function gitEntries(git, ref, ...paths) {
  // A nested pathspec can otherwise hide a requested ancestor tree.
  const args = ref ? ['ls-tree', paths.length ? '-zt' : '-rz', '--full-tree', ref] : ['ls-files', '--stage', '-z'];
  if (paths.length) args.push('--', ...paths);
  const files = new Map();
  for (const entry of records(git(['--literal-pathspecs', ...args]))) {
    const split = entry.indexOf('\t');
    const [mode, type, oid] = entry.slice(0, split).split(' ');
    if (!ref && oid !== '0') {
      if (paths.length) continue;
      throw new Error('Resolve unmerged files before preparing a snapshot');
    }
    files.set(entry.slice(split + 1), { mode, oid: ref ? oid : type });
  }
  return files;
}

function checkCommittedInputs(ctx, to) {
  if (!to) return;
  if (ctx.external) {
    const ignorePath = '.ofidd/.gitignore';
    const entries = gitEntries(ctx.git, to, configPath, ignorePath, ctx.entrypoint);
    const pointer = entries.get(ctx.entrypoint);
    const pointerBlob = isRegular(pointer?.mode) || pointer?.mode === '120000';
    if (entries.has(configPath) || entries.has(ignorePath) ||
        (pointerBlob && /\bofidd\b/i.test(ctx.git(['cat-file', 'blob', pointer.oid])))) {
      throw new Error('In-repo setup at the reviewed commit takes precedence over external mode');
    }
    return;
  }
  const lf = text => text.replaceAll('\r\n', '\n');
  for (const file of [configPath, ctx.policyPath ?? defaultPolicy, ctx.rollbackPath ?? '.ofidd/scripts/rollback-check.mjs']) {
    const entry = gitEntries(ctx.git, to, file).get(file);
    const live = inspectExistingTarget(ctx.root, file);
    if (!entry && live.state === 'missing') continue;
    if (!isRegular(entry?.mode) || live.state !== 'file' ||
        lf(ctx.git(['cat-file', 'blob', entry.oid])) !== lf(readFileNoFollowVerified(ctx.root, file))) {
      throw new Error('Committed setup differs from the worktree at ' + file + '. Check out the requested head before preparing.');
    }
  }
}

function parseObject(raw) {
  try {
    const value = JSON.parse(raw);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

function policyMask(ctx, scope) {
  const { mainSchema, policySchema } = loadProjectSchemas();
  const paths = new Set([defaultPolicy]);
  if (!ctx.external && ctx.policyPath) paths.add(ctx.policyPath);
  const head = ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD'], { statuses: [0, 1] }).trim();
  // null selects the stage-zero index, including during an unborn checkout.
  for (const ref of new Set([scope.start, scope.to, head || null, null])) {
    const entry = gitEntries(ctx.git, ref, configPath).get(configPath);
    if (!isRegular(entry?.mode)) continue;
    const file = parseObject(ctx.git(['cat-file', 'blob', entry.oid]))?.changeTieringPolicyFile;
    if (validateAgainstSchema(file, mainSchema.properties.changeTieringPolicyFile, mainSchema).valid) paths.add(file);
  }
  const masked = new Set([...paths].map(maskKey));
  function isPolicy(data) {
    if (digest(data) === ctx.policyDigest) return true;
    const text = data.toString('utf8').trimStart();
    if (!text.startsWith('{')) return false;
    const doc = parseObject(text);
    return doc && validateAgainstSchema(doc, policySchema).valid &&
      (doc.dimensions.length > 0 || doc.protectedPaths?.length > 0);
  }
  return { masked, isPolicy };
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
  const masked = new Set(mask.masked);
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
    if (!masked.has(key) && (concealed(before.get(file), file) || (data ? isPolicy(data) : concealed(entry, file)))) {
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
  const { git } = ctx;
  const diff = diffArgs;
  const range = [scope.start, scope.to].filter(Boolean);
  const read = (...args) => git([...diff, ...args, ...range, '--']);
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
    patch = git([...diff, '--patch', ...range, '--', ...exclusions]);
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

function safeRuntime(ctx, create) {
  if (!ctx.runtime) throw new Error('No active runtime directory');
  if (!ctx.external) {
    ctx.git(['check-ignore', '-q', '--no-index', '--', '.ofidd/runtime/change-tiering-probe/packet.json']);
  }
  if (create) fs.mkdirSync(ctx.runtime, { recursive: true, mode: 0o700 });
  return assertValidOutDir(ctx.runtime);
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

function mirror(ctx, scope, mask, destination, units, files) {
  const { git, root } = ctx;
  const { masked, isPolicy } = mask;
  const changed = new Set(units.map(item => item.path));
  fs.mkdirSync(destination);
  for (const [file, { mode, oid }] of files) {
    if (masked.has(maskKey(file)) || /(^|\/)\.git\.*(\/|$)/i.test(file)) continue;
    if (file.includes('\\') || file.includes('\uFFFD')) throw new Error(`Unsupported Git path: ${file}`);
    const target = assertSafeRelativeTarget(destination, file).absTarget;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (mode === '160000') {
      writeExclusive(target, `Subproject commit ${oid}\n`);
      continue;
    }
    const src = inspectExistingTarget(root, file);
    const data = src.state === 'file' ? fs.readFileSync(src.absTarget) : null;
    if (scope.to) {
      // A requested head can differ from both the checkout and the index.
      const current = src.state === 'file' && createHash(oid.length === 40 ? 'sha1' : 'sha256')
        .update(`blob ${src.lstat.size}\0`).update(data).digest('hex');
      if (current !== oid) {
        const blob = git(['cat-file', 'blob', oid], { binary: true });
        if (!isPolicy(blob)) writeExclusive(target, blob);
        continue;
      }
    } else if (src.state === 'symlink' && src.symlinkPath === file) {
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

function mirrorDigest(runDir, { masked, isPolicy }) {
  const root = assertValidOutDir(path.join(runDir, 'repo'));
  const hash = createHash('sha256');
  function visit(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = prefix + name;
      const target = path.join(dir, name);
      const stat = fs.lstatSync(target);
      if (/^\.git\.*$/i.test(name) || masked.has(maskKey(file)) || (!stat.isFile() && !stat.isDirectory())) {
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

async function collect(ctx, options) {
  const scope = changeScope(ctx.git, options);
  checkCommittedInputs(ctx, scope.to);
  const mask = ctx.policy.dimensions.length ? policyMask(ctx, scope) : null;
  const { packet, patch, changes } = inventory(ctx, scope, mask);
  const rollback = await runRollbackCheck(ctx.root, { ...options, files: packet.units.map(item => item.path) });
  const protectedPaths = protectedMatches(ctx.policy, packet.units);
  const questions = ctx.policy.dimensions.map(({ id, question, criteria }) => ({ id, question, criteria }));
  const signature = digest(json([ctx.root, scope, ctx.policyPath, ctx.policy, packet, patch, changes?.changeDigest, rollback]));
  return { scope, packet, patch, mask, files: changes?.files, rollback, protectedPaths, questions, signature };
}

export async function prepareChangeTiering(repoDir, options = {}) {
  const ctx = context(repoDir, options);
  const { packet, patch, scope, mask, files, rollback, protectedPaths, questions, signature } = await collect(ctx, options);
  const rollbackRequired = options.rollbackRequired === true;
  const summary = { ...packet, protectedPaths, rollback: applySemanticRollback(rollback, rollbackRequired) };
  if (!questions.length) {
    return { ...summary, needsEvaluator: false, tier: 'high', reason: 'unconfigured_change_tiering_policy' };
  }
  const runtime = safeRuntime(ctx, true);
  const runDir = fs.mkdtempSync(path.join(runtime, 'change-tiering-'));
  try {
    mirror(ctx, scope, mask, path.join(runDir, 'repo'), packet.units, files);
    writeExclusive(path.join(runDir, 'questions.json'), json(questions));
    writeExclusive(path.join(runDir, 'packet.json'), json(packet));
    writeExclusive(path.join(runDir, 'changes.patch'), patch);
    setDirectoryMode(runDir, 0o500);
    const bound = digest(json([signature, mirrorDigest(runDir, mask), rollbackRequired]));
    writeExclusive(runDir + '.json', json({ signature: bound, rollbackRequired, base: options.base, head: options.head }));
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
  const ctx = context(repoDir, options);
  const runtime = safeRuntime(ctx, false);
  const runDir = assertValidOutDir(options.runDir);
  const name = path.basename(runDir);
  if (path.dirname(runDir) !== runtime || !/^change-tiering-[a-zA-Z0-9]{6}$/.test(name)) {
    throw new Error('Expected a prepared run directory in the active runtime');
  }
  const saved = JSON.parse(readFileNoFollowVerified(runtime, name + '.json'));
  const { answers, rollbackVerified, keepSnapshot } = options;
  const prepared = JSON.parse(readFileNoFollowVerified(runDir, 'packet.json'));
  const preparedQuestions = JSON.parse(readFileNoFollowVerified(runDir, 'questions.json'));
  const errors = validateAnswers(answers, preparedQuestions, prepared.units);
  if (errors.length) return invalid(errors);
  const { packet, questions, patch, protectedPaths, rollback: mechanical, mask, signature } = await collect(ctx, {
    ...options, base: options.base ?? saved.base, head: options.head ?? saved.head,
  });
  const rollback = applySemanticRollback(mechanical, saved.rollbackRequired || options.rollbackRequired === true);
  const bound = mask && digest(json([signature, mirrorDigest(runDir, mask), saved.rollbackRequired]));
  if (!questions.length || bound !== saved.signature || readFileNoFollowVerified(runDir, 'packet.json') !== json(packet) ||
      readFileNoFollowVerified(runDir, 'questions.json') !== json(questions) ||
      readFileNoFollowVerified(runDir, 'changes.patch') !== patch) {
    throw new Error('Prepared inputs changed. Run prepare again.');
  }
  const hits = new Map(answers.dimensions.filter(item => item.hit).map(item => [item.id, item]));
  const dimensions = ctx.policy.dimensions.filter(item => hits.has(item.id))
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
    signals.push(rollbackVerified === true ? 'medium' : 'high');
    reasons.push(rollbackVerified === true ? 'rollback_verified' : 'rollback_unverified');
  }
  const tier = signals.includes('high') ? 'high' : signals.includes('medium') ? 'medium' : 'low';
  if (!keepSnapshot) {
    setDirectoryMode(runDir, 0o700);
    fs.rmSync(runDir, { recursive: true });
    fs.unlinkSync(runDir + '.json');
  }
  return { tier, reasons, ...packet, dimensions, protectedPaths, rollback, uncoveredUnits };
}

const USAGE = `Usage: evaluate-change-tiering.mjs prepare [--base <ref> [--head <ref>]]
       evaluate-change-tiering.mjs score --run-dir <dir> [--answers <file>|-] [--rollback-verified] [--keep-snapshot]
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
      'rollback-required': { type: 'boolean' }, answers: { type: 'string' }, 'rollback-verified': { type: 'boolean' }, 'keep-snapshot': { type: 'boolean' },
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
    ...options, runDir: values['run-dir'], rollbackVerified: values['rollback-verified'], keepSnapshot: values['keep-snapshot'],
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
