#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  CASE_FOLD,
  DEFAULT_TEMPLATES_DIR,
  VALID_HOSTS,
  assertValidOutDir,
  buildManifest,
  computeNormalizedSha256,
  inspectExistingTarget,
  isMainScript,
  isPlainObject,
  readFileNoFollowVerified,
} from './render-templates.mjs';

const POLICY_NAME = 'change-tiering-policy.json';
const DEFAULT_POLICY = `.ofidd/${POLICY_NAME}`;
const DEFAULT_RULES_FILE = '.ofidd/rules.md';
const DEFAULT_LOCAL_RULES_FILE = '.ofidd/rules.local.md';
const DEFAULT_ROLLBACK_CHECK = '.ofidd/scripts/rollback-check.mjs';
const DEFAULT_EXTERNAL_RULES_FILE = 'rules.md';
const DEFAULT_EXTERNAL_LOCAL_RULES_FILE = 'rules.local.md';
const DEFAULT_EXTERNAL_ROLLBACK_CHECK = 'scripts/rollback-check.mjs';
const MACOS_SYSTEM_ALIAS_ROOTS = ['/tmp', '/var', '/etc'];
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const SAFE_GIT_CONFIG = Object.freeze(['-c', 'core.quotepath=false', '-c', 'color.ui=false']);

const KNOWN_SCHEMA_KEYWORDS = new Set([
  '$schema',
  'title',
  'description',
  'default',
  '$defs',
  'type',
  'const',
  'enum',
  'pattern',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'required',
  'properties',
  'propertyNames',
  'additionalProperties',
  'items',
  'anyOf',
  'not',
  '$ref',
]);

function deepEqual(a, b) {
  if (a === b || Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function matchesJsonType(value, typeName) {
  switch (typeName) {
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      throw new Error(`Unsupported JSON Schema type "${typeName}"`);
  }
}

function resolveLocalRef(ref, rootSchema) {
  if (typeof ref !== 'string' || !ref.startsWith('#/$defs/')) {
    throw new Error(`Unsupported JSON Schema $ref "${ref}"`);
  }
  const key = ref.slice('#/$defs/'.length);
  if (!isPlainObject(rootSchema.$defs) || !Object.hasOwn(rootSchema.$defs, key)) {
    throw new Error(`Unresolved JSON Schema $ref "${ref}"`);
  }
  return rootSchema.$defs[key];
}

function validateNode(value, schema, rootSchema, jsonPath, errors) {
  if (!isPlainObject(schema)) {
    throw new Error(`Schema at ${jsonPath} must be an object`);
  }
  for (const key of Object.keys(schema)) {
    if (!KNOWN_SCHEMA_KEYWORDS.has(key)) {
      throw new Error(`Unsupported JSON Schema keyword "${key}" at ${jsonPath}`);
    }
  }

  if (Object.hasOwn(schema, '$ref')) {
    validateNode(value, resolveLocalRef(schema.$ref, rootSchema), rootSchema, jsonPath, errors);
  }

  if (Object.hasOwn(schema, 'type')) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some(t => matchesJsonType(value, t))) {
      errors.push(`${jsonPath}: expected type ${allowed.join('|')}`);
      return;
    }
  }

  if (Object.hasOwn(schema, 'const')) {
    if (!deepEqual(value, schema.const)) {
      errors.push(`${jsonPath}: must equal ${JSON.stringify(schema.const)}`);
    }
  }

  if (Object.hasOwn(schema, 'enum')) {
    if (!schema.enum.some(option => deepEqual(value, option))) {
      errors.push(`${jsonPath}: must be one of ${JSON.stringify(schema.enum)}`);
    }
  }

  if (typeof value === 'string') {
    if (Object.hasOwn(schema, 'minLength') && [...value].length < schema.minLength) {
      errors.push(`${jsonPath}: string length must be >= ${schema.minLength}`);
    }
    if (Object.hasOwn(schema, 'maxLength') && [...value].length > schema.maxLength) {
      errors.push(`${jsonPath}: string length must be <= ${schema.maxLength}`);
    }
    if (Object.hasOwn(schema, 'pattern')) {
      const re = new RegExp(schema.pattern, 'u');
      if (!re.test(value)) {
        errors.push(`${jsonPath}: must match pattern ${schema.pattern}`);
      }
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (Object.hasOwn(schema, 'minProperties') && keys.length < schema.minProperties) {
      errors.push(`${jsonPath}: must have at least ${schema.minProperties} properties`);
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey)) {
          errors.push(`${jsonPath}: missing required property "${reqKey}"`);
        }
      }
    }
    if (Object.hasOwn(schema, 'propertyNames')) {
      for (const key of keys) {
        const keyErrors = [];
        validateNode(key, schema.propertyNames, rootSchema, `${jsonPath}<key:${JSON.stringify(key)}>`, keyErrors);
        errors.push(...keyErrors);
      }
    }
    const props = isPlainObject(schema.properties) ? schema.properties : {};
    for (const key of keys) {
      const childPath = `${jsonPath}.${key}`;
      if (Object.hasOwn(props, key)) {
        validateNode(value[key], props[key], rootSchema, childPath, errors);
      } else if (Object.hasOwn(schema, 'additionalProperties')) {
        if (schema.additionalProperties === false) {
          errors.push(`${childPath}: unexpected property`);
        } else if (isPlainObject(schema.additionalProperties)) {
          validateNode(value[key], schema.additionalProperties, rootSchema, childPath, errors);
        }
      }
    }
  }

  if (Array.isArray(value)) {
    if (Object.hasOwn(schema, 'minItems') && value.length < schema.minItems) {
      errors.push(`${jsonPath}: must have at least ${schema.minItems} items`);
    }
    if (Object.hasOwn(schema, 'maxItems') && value.length > schema.maxItems) {
      errors.push(`${jsonPath}: must have at most ${schema.maxItems} items`);
      return;
    }
    if (Object.hasOwn(schema, 'items')) {
      const beforeItems = errors.length;
      for (let i = 0; i < value.length; i += 1) {
        validateNode(value[i], schema.items, rootSchema, `${jsonPath}[${i}]`, errors);
      }
      // Avoid recursively comparing malformed items of unbounded depth.
      if (errors.length > beforeItems) return;
    }
    if (schema.uniqueItems && value.some((item, i) => value.findIndex(other => deepEqual(other, item)) !== i)) {
      errors.push(`${jsonPath}: items must be unique`);
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some(branch => {
      const branchErrors = [];
      validateNode(value, branch, rootSchema, jsonPath, branchErrors);
      return branchErrors.length === 0;
    });
    if (!matched) {
      errors.push(`${jsonPath}: must match at least one branch of anyOf`);
    }
  }

  if (Object.hasOwn(schema, 'not')) {
    const notErrors = [];
    validateNode(value, schema.not, rootSchema, jsonPath, notErrors);
    if (notErrors.length === 0) {
      errors.push(`${jsonPath}: must not match forbidden schema`);
    }
  }
}

export function validateAgainstSchema(value, schema, rootSchema = schema, jsonPath = '$') {
  const errors = [];
  validateNode(value, schema, rootSchema, jsonPath, errors);
  return { valid: errors.length === 0, errors };
}

export function loadProjectSchemas(templatesDir = DEFAULT_TEMPLATES_DIR) {
  const realTplRoot = assertValidOutDir(templatesDir);
  const loadOne = filename => {
    const inspected = inspectExistingTarget(realTplRoot, filename);
    if (inspected.state !== 'file') {
      throw new Error(`Schema "${filename}" in "${templatesDir}" must be a regular non-symlink file (state: ${inspected.state})`);
    }
    return JSON.parse(readFileNoFollowVerified(realTplRoot, filename));
  };
  return {
    policySchema: loadOne('ofidd.change-tiering-policy.schema.json'),
    mainSchema: loadOne('ofidd.schema.json'),
    localSchema: loadOne('ofidd.local.schema.json'),
    externalSchema: loadOne('ofidd.external.schema.json'),
  };
}

export function validateProjectConfig(config, schema) {
  const result = validateAgainstSchema(config, schema);
  if (result.valid && config.tracker?.keyPattern !== undefined) {
    try {
      new RegExp(config.tracker.keyPattern);
    } catch (error) {
      return { valid: false, errors: [`$.tracker.keyPattern: ${error.message}`] };
    }
  }
  return result;
}

export function resolveTracker(tracker) {
  if (!tracker) return null;
  const keyPattern = tracker.keyPattern ?? null;
  return {
    name: tracker.name,
    keyPrefixes: tracker.keyPrefixes ? [...tracker.keyPrefixes] : null,
    keySeparator: tracker.keySeparator ?? (keyPattern === null ? '-' : null),
    keyPattern,
  };
}

function resolveAutonomy(configured, override) {
  const merged = override === null ? {} : { ...configured, ...override };
  return {
    issue: merged.issue ?? 'none',
    pr: merged.pr ?? 'none',
    merge: merged.merge ?? 'none',
  };
}

function resolveEffectiveConfig(mainConfig, localConfig, autonomyConfig) {
  let skills = isPlainObject(mainConfig.skills) ? { ...mainConfig.skills } : {};
  if (localConfig && Object.hasOwn(localConfig, 'skills')) {
    if (localConfig.skills === null) {
      skills = {};
    } else if (isPlainObject(localConfig.skills)) {
      for (const [key, val] of Object.entries(localConfig.skills)) {
        if (val === null) {
          delete skills[key];
        } else {
          skills[key] = val;
        }
      }
    }
  }

  return {
    version: mainConfig.version,
    ref: mainConfig.ref,
    host: mainConfig.host,
    tracker: resolveTracker(mainConfig.tracker),
    autonomy: autonomyConfig ? resolveAutonomy(autonomyConfig.autonomy, localConfig?.autonomy) : resolveAutonomy(),
    skills,
  };
}

function stripTrailingUnescapedSpaces(line) {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    let slashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === '\\'; i -= 1) {
      slashes += 1;
    }
    if (slashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

function escapeRegexChar(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileGitignorePattern(rawPattern, anchored, { caseInsensitive = false } = {}) {
  let rx = anchored ? '^' : '(?:^|/)';
  let i = 0;
  while (i < rawPattern.length) {
    const ch = rawPattern[i];
    if (ch === '\\' && i + 1 < rawPattern.length) {
      rx += escapeRegexChar(rawPattern[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '*') {
      if (rawPattern[i + 1] === '*') {
        const atStart = i === 0;
        const afterSlash = i > 0 && rawPattern[i - 1] === '/';
        const nextCh = rawPattern[i + 2];
        if ((atStart || afterSlash) && nextCh === '/') {
          rx += '(?:.*/)?';
          i += 3;
          continue;
        }
        if ((atStart || afterSlash) && nextCh === undefined) {
          rx += '.*';
          i += 2;
          continue;
        }
        while (rawPattern[i] === '*') i += 1;
        rx += '[^/]*';
        continue;
      }
      rx += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      rx += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      let cls = '';
      if (j < rawPattern.length && (rawPattern[j] === '!' || rawPattern[j] === '^')) {
        cls += '^/';
        j += 1;
      }
      if (j < rawPattern.length && rawPattern[j] === ']') {
        cls += '\\]';
        j += 1;
      }
      let closed = false;
      while (j < rawPattern.length) {
        if (rawPattern[j] === '\\' && j + 1 < rawPattern.length) {
          cls += `\\${rawPattern[j + 1]}`;
          j += 2;
          continue;
        }
        if (rawPattern[j] === '[') {
          const rest = rawPattern.slice(j);
          if (/^\[:[a-z]+:\]/.test(rest) || /^\[\.[^\]]+\.\]/.test(rest) || /^\[=[^\]]+=\]/.test(rest)) {
            const err = new Error(`Unsupported POSIX bracket expression in gitignore pattern "${rawPattern}"`);
            err.code = 'UNSUPPORTED_GITIGNORE_SYNTAX';
            throw err;
          }
        }
        if (rawPattern[j] === ']') {
          closed = true;
          j += 1;
          break;
        }
        cls += rawPattern[j];
        j += 1;
      }
      if (closed) {
        rx += `[${cls}]`;
        i = j;
        continue;
      }
      rx += '\\[';
      i += 1;
      continue;
    }
    rx += escapeRegexChar(ch);
    i += 1;
  }
  rx += '$';
  return new RegExp(rx, caseInsensitive ? 'i' : '');
}

export function parseGitignoreRules(text, { caseInsensitive = false } = {}) {
  const rules = [];
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  for (const rawLine of lines) {
    if (rawLine.startsWith('#')) continue;
    const trimmed = stripTrailingUnescapedSpaces(rawLine);
    if (trimmed === '') continue;

    let negated = false;
    let body = trimmed;
    if (body.startsWith('!')) {
      negated = true;
      body = body.slice(1);
    }
    if (body === '') continue;

    const dirOnly = body.endsWith('/');
    if (dirOnly) {
      body = body.slice(0, -1);
    }
    if (body === '') continue;

    const hasLeadingSlash = body.startsWith('/');
    if (hasLeadingSlash) {
      body = body.slice(1);
    }
    const anchored = hasLeadingSlash || body.includes('/');
    rules.push({
      negated,
      dirOnly,
      anchored,
      raw: body,
      regex: compileGitignorePattern(body, anchored, { caseInsensitive }),
    });
  }
  return rules;
}

function matchPathRules(rules, relPath, isDir, caseInsensitive = false) {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    const re = caseInsensitive && !rule.regex.ignoreCase
      ? new RegExp(rule.regex.source, 'i')
      : rule.regex;
    if (re.test(relPath)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export function isIgnoredByGitignore(rules, relPath, { isDir = false, caseInsensitive = false } = {}) {
  const normalized = relPath.replace(/^\/+|\/+$/g, '');
  if (!normalized) return false;
  const parts = normalized.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    const ancestor = parts.slice(0, i + 1).join('/');
    if (matchPathRules(rules, ancestor, true, caseInsensitive)) {
      return true;
    }
  }
  return matchPathRules(rules, normalized, isDir, caseInsensitive);
}

function detectCaseInsensitive(realRoot, env = process.env) {
  if (CASE_FOLD) return true;
  try {
    fs.lstatSync(path.join(realRoot, '.git'));
  } catch {
    return false;
  }
  const res = spawnSync('git', ['-C', realRoot, 'config', '--type=bool', '--get', 'core.ignorecase'], {
    encoding: 'utf8',
    env: buildSanitizedGitEnv(env),
  });
  return res.status === 0 && res.stdout.trim().toLowerCase() === 'true';
}

function isAccessDeniedError(err) {
  return Boolean(err && (err.code === 'EACCES' || err.code === 'EPERM'));
}

function normalizePosixPath(p) {
  return p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function expandHomePath(rawPath, homeDir = os.homedir()) {
  if (typeof rawPath !== 'string') {
    throw new Error('Path must be a non-empty string');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || /^~(?:[\\/]+\.?)*$/.test(trimmed)) {
    throw new Error(`Invalid external directory path: ${JSON.stringify(rawPath)}`);
  }
  if (trimmed.startsWith('~/') || (process.platform === 'win32' && trimmed.startsWith('~\\'))) {
    const expanded = path.join(homeDir, trimmed.slice(2));
    if (path.resolve(expanded) === path.resolve(homeDir)) {
      throw new Error(`Invalid external directory path: ${JSON.stringify(rawPath)}`);
    }
    return expanded;
  }
  return trimmed;
}

function normalizeMacSystemAlias(absPath) {
  if (process.platform !== 'darwin') return absPath;
  const lower = absPath.toLowerCase();
  for (const root of MACOS_SYSTEM_ALIAS_ROOTS) {
    if (lower === root || lower.startsWith(`${root}${path.sep}`)) {
      try {
        return fs.realpathSync(root) + absPath.slice(root.length);
      } catch {
        return absPath;
      }
    }
  }
  return absPath;
}

function resolveCanonicalPath(absPath) {
  const resolved = normalizeMacSystemAlias(path.resolve(absPath));
  const tail = [];
  let cur = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch (err) {
      if (isAccessDeniedError(err)) throw err;
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function isSameOrInside(candidate, baseDir) {
  const c = CASE_FOLD ? candidate.toLowerCase() : candidate;
  const b = CASE_FOLD ? baseDir.toLowerCase() : baseDir;
  const rel = path.relative(b, c);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function sameCanonicalPath(pathA, pathB) {
  if (!pathA || !pathB) return false;
  try {
    const a = resolveCanonicalPath(pathA);
    const b = resolveCanonicalPath(pathB);
    if (a === b) return true;
    if (a.toLowerCase() !== b.toLowerCase()) return false;
    let stA = null;
    let stB = null;
    let errA = null;
    let errB = null;
    try {
      stA = fs.lstatSync(a, { bigint: true });
    } catch (err) {
      errA = err;
    }
    try {
      stB = fs.lstatSync(b, { bigint: true });
    } catch (err) {
      errB = err;
    }
    if (stA && stB) {
      if (stA.ino !== 0n && stB.ino !== 0n) {
        return stA.dev === stB.dev && stA.ino === stB.ino;
      }
      return CASE_FOLD;
    }
    if ((stA && errB?.code === 'ENOENT') || (stB && errA?.code === 'ENOENT')) {
      return false;
    }
    return CASE_FOLD;
  } catch {
    return false;
  }
}

function normalizeExternalRelPath(relPath) {
  return String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function sameExternalRelPath(extDir, relA, relB) {
  const normA = normalizeExternalRelPath(relA);
  const normB = normalizeExternalRelPath(relB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA.toLowerCase() !== normB.toLowerCase()) return false;
  if (!extDir) return CASE_FOLD;
  return sameCanonicalPath(path.join(extDir, normA), path.join(extDir, normB));
}

function isInsideExternalReservedDir(extDir, relPath, reservedDir) {
  const norm = normalizeExternalRelPath(relPath);
  if (!norm) return false;
  const firstSeg = norm.split('/', 1)[0];
  if (firstSeg === reservedDir) return true;
  if (firstSeg.toLowerCase() !== reservedDir.toLowerCase()) return false;
  if (!extDir) return CASE_FOLD;
  return sameCanonicalPath(path.join(extDir, firstSeg), path.join(extDir, reservedDir));
}

function stripTrailingNewline(value) {
  const str = String(value ?? '');
  return process.platform === 'win32' ? str.replace(/\r?\n$/, '') : str.replace(/\n$/, '');
}

export function buildSanitizedGitEnv(baseEnv = process.env) {
  const env = { ...process.env };
  if (baseEnv && baseEnv !== process.env) {
    const winFold = process.platform === 'win32';
    for (const [key, val] of Object.entries(baseEnv)) {
      if (winFold) {
        const upper = key.toUpperCase();
        for (const existingKey of Object.keys(env)) {
          if (existingKey.toUpperCase() === upper) {
            delete env[existingKey];
          }
        }
      }
      if (val === undefined) {
        delete env[key];
      } else {
        env[key] = val;
      }
    }
  }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      (upper.startsWith('GIT_') && upper !== 'GIT_EXEC_PATH') ||
      upper === 'LANGUAGE' ||
      upper === 'LANG' ||
      upper.startsWith('LC_')
    ) {
      delete env[key];
    }
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  env.LANG = 'C';
  return env;
}

function execGitRaw(cwd, args, env = process.env, binary = false) {
  const res = spawnSync('git', ['-C', cwd, ...SAFE_GIT_CONFIG, ...args], {
    encoding: binary ? 'buffer' : 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...buildSanitizedGitEnv(env), GIT_NO_LAZY_FETCH: '1' },
  });
  if (res.error) {
    return {
      ok: false,
      status: null,
      signal: res.signal ?? null,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: res.error.message,
      errorCode: res.error.code || 'SPAWN_ERROR',
    };
  }
  if (res.signal) {
    return {
      ok: false,
      status: null,
      signal: res.signal,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: typeof res.stderr === 'string' && res.stderr ? res.stderr : `terminated by signal ${res.signal}`,
      errorCode: 'SIGNAL',
    };
  }
  return {
    ok: res.status === 0,
    status: res.status,
    signal: null,
    stdout: res.stdout ?? '',
    stderr: res.stderr?.toString() ?? '',
    errorCode: null,
  };
}

function execGit(cwd, args, env = process.env) {
  const res = execGitRaw(cwd, args, env);
  return res.ok ? res.stdout : null;
}

function formatGitFailure(cmdDesc, res) {
  if (!res) return `${cmdDesc} failed`;
  const detail = String(res.stderr || '').trim();
  if (res.errorCode) return `${cmdDesc} failed (${res.errorCode}): ${detail || 'unknown error'}`;
  if (res.signal) return `${cmdDesc} terminated by signal ${res.signal}`;
  return `${cmdDesc} failed (exit ${res.status})${detail ? `: ${detail}` : ''}`;
}

function isNotGitParentSearchStderr(stderr) {
  return /not a git repository \(or any (?:of the parent directories|parent up to mount point)/i.test(
    String(stderr || ''),
  );
}

function hasGitMarkerInTree(startDir) {
  let cur = path.resolve(startDir);
  let startDev = null;
  try {
    startDev = fs.statSync(cur, { bigint: true }).dev;
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { found: false, blocked: true, markerPath: null, error: err.message };
    }
    return {
      found: true,
      blocked: false,
      markerPath: cur,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  for (;;) {
    const dotGitPath = path.join(cur, '.git');
    try {
      fs.lstatSync(dotGitPath);
      return { found: true, blocked: false, markerPath: dotGitPath, error: null };
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return { found: false, blocked: true, markerPath: null, error: err.message };
      }
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return { found: true, blocked: false, markerPath: dotGitPath, error: err.message };
      }
    }
    try {
      const headSt = fs.lstatSync(path.join(cur, 'HEAD'));
      const objSt = fs.lstatSync(path.join(cur, 'objects'));
      const refSt = fs.lstatSync(path.join(cur, 'refs'));
      if ((headSt.isFile() || headSt.isSymbolicLink()) && objSt.isDirectory() && refSt.isDirectory()) {
        return { found: true, blocked: false, markerPath: cur, error: null };
      }
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return { found: false, blocked: true, markerPath: null, error: err.message };
      }
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return { found: true, blocked: false, markerPath: cur, error: err.message };
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    try {
      if (fs.statSync(parent, { bigint: true }).dev !== startDev) break;
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return { found: false, blocked: true, markerPath: null, error: err.message };
      }
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return { found: true, blocked: false, markerPath: parent, error: err.message };
      }
      break;
    }
    cur = parent;
  }
  return { found: false, blocked: false, markerPath: null, error: null };
}

function inspectNotGitRepoResult(dir, res) {
  if (
    !res ||
    res.errorCode ||
    res.signal ||
    res.status !== 128 ||
    !isNotGitParentSearchStderr(res.stderr)
  ) {
    return { confirmedNonGit: false, blocked: false, markerPath: null, error: null };
  }
  const marker = hasGitMarkerInTree(dir);
  if (marker.blocked) {
    return { confirmedNonGit: false, blocked: true, markerPath: null, error: marker.error };
  }
  if (marker.found || marker.error) {
    return {
      confirmedNonGit: false,
      blocked: false,
      markerPath: marker.markerPath,
      error: marker.error,
    };
  }
  return { confirmedNonGit: true, blocked: false, markerPath: null, error: null };
}

function sameCanonicalOrPath(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.toLowerCase() !== b.toLowerCase()) return false;
  try {
    const stA = fs.lstatSync(a, { bigint: true });
    const stB = fs.lstatSync(b, { bigint: true });
    if (stA.ino !== 0n && stB.ino !== 0n) {
      return stA.dev === stB.dev && stA.ino === stB.ino;
    }
    return CASE_FOLD;
  } catch {
    return CASE_FOLD;
  }
}

function doesDotGitMatchSelectedGitDir(dotGitPath, curDir, selectedGitDirCanon, env = process.env) {
  if (!selectedGitDirCanon) return false;
  try {
    const dotGitCanon = resolveCanonicalPath(dotGitPath);
    if (sameCanonicalOrPath(dotGitCanon, selectedGitDirCanon)) return true;
  } catch {
    // ignore and delegate to Git's gitfile/gitdir resolver below
  }
  const res = execGitRaw(curDir, ['rev-parse', '--resolve-git-dir', dotGitPath], env);
  if (!res.ok) return false;
  const resolvedOut = stripTrailingNewline(res.stdout);
  if (!resolvedOut) return false;
  try {
    const targetCanon = resolveCanonicalPath(path.resolve(curDir, resolvedOut));
    return sameCanonicalOrPath(targetCanon, selectedGitDirCanon);
  } catch {
    return false;
  }
}

function findInterveningDotGitMarker(startDir, { selectedGitDir = null, env = process.env } = {}) {
  let cur;
  let selectedGitDirCanon = null;
  try {
    cur = resolveCanonicalPath(startDir);
    if (selectedGitDir) selectedGitDirCanon = resolveCanonicalPath(selectedGitDir);
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { found: false, blocked: true, markerPath: null, error: err.message };
    }
    return {
      found: true,
      blocked: false,
      markerPath: startDir,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let startDev = null;
  try {
    startDev = fs.statSync(cur, { bigint: true }).dev;
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { found: false, blocked: true, markerPath: null, error: err.message };
    }
    return {
      found: true,
      blocked: false,
      markerPath: cur,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  for (;;) {
    const dotGitPath = path.join(cur, '.git');
    try {
      fs.lstatSync(dotGitPath);
      if (doesDotGitMatchSelectedGitDir(dotGitPath, cur, selectedGitDirCanon, env)) {
        break;
      }
      return { found: true, blocked: false, markerPath: dotGitPath, error: null };
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return { found: false, blocked: true, markerPath: null, error: err.message };
      }
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return { found: true, blocked: false, markerPath: dotGitPath, error: err.message };
      }
    }
    if (selectedGitDirCanon && sameCanonicalOrPath(cur, selectedGitDirCanon)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    try {
      if (fs.statSync(parent, { bigint: true }).dev !== startDev) break;
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return { found: false, blocked: true, markerPath: null, error: err.message };
      }
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return { found: true, blocked: false, markerPath: parent, error: err.message };
      }
      break;
    }
    cur = parent;
  }
  return { found: false, blocked: false, markerPath: null, error: null };
}

function makeSlug(text, maxLen = 40, fallback = 'repo') {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug || fallback;
}

export function normalizeRepoId(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(trimmed)) return null;

  if (trimmed.startsWith('local:')) {
    const localBody = trimmed.slice('local:'.length);
    if (!localBody || localBody.includes('\\') || /[\s/]$/.test(localBody)) return null;
    const normalized = normalizePosixPath(localBody);
    if (normalized === '/' || !/^(?:\/|[A-Za-z]:\/)/.test(normalized)) return null;
    if (/(?:^|\/)\.\.?(?:\/|$)|\/\//.test(normalized)) return null;
    return `local:${normalized}`;
  }

  if (/\s/.test(trimmed)) return null;

  let hostPart = null;
  let repoPath = null;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const rawAfterScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const rawBeforeQuery = rawAfterScheme.split(/[?#]/, 1)[0];
    if (rawBeforeQuery.includes('\\') || /%5c/i.test(rawBeforeQuery)) return null;
    const slashIdx = rawBeforeQuery.indexOf('/');
    const rawPathOnly = slashIdx >= 0 ? rawBeforeQuery.slice(slashIdx) : '';
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPathOnly)) return null;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol === 'file:') {
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') return null;
      try {
        let fsPath = decodeURIComponent(parsed.pathname);
        if (!fsPath) return null;
        if (/(?:^|\/)\.\.?(?:\/|$)/.test(fsPath)) return null;
        if (/^\/[A-Za-z]:\//.test(fsPath)) {
          fsPath = fsPath.slice(1);
        }
        fsPath = fsPath.replace(/\/+$/, '') || '/';
        return normalizeRepoId(`local:${fsPath}`);
      } catch {
        return null;
      }
    }
    if (!parsed.hostname) return null;
    const hostLower = parsed.hostname.toLowerCase();
    const defaultPort =
      (parsed.protocol === 'https:' && parsed.port === '443') ||
      (parsed.protocol === 'http:' && parsed.port === '80') ||
      (parsed.protocol === 'ssh:' && parsed.port === '22') ||
      (parsed.protocol === 'git:' && parsed.port === '9418');
    hostPart = parsed.port && !defaultPort ? `${hostLower}:${parsed.port}` : hostLower;
    repoPath = parsed.pathname;
  } else {
    // Reject raw POSIX absolute paths and Windows drive paths from remote URLs.
    if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null;

    // Already-normalized host:port/path (idempotent).
    const hostPortMatch = trimmed.match(/^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?:[0-9]+)\/([^\\]+)$/);
    if (hostPortMatch) {
      hostPart = hostPortMatch[1].toLowerCase();
      repoPath = hostPortMatch[2];
    } else {
      // SCP-like SSH syntax: [user@]host:org/sub/repo.git
      const scpMatch = trimmed.match(/^(?:[^@/:]+@)?([A-Za-z0-9][A-Za-z0-9._-]*):([^\\]+)$/);
      if (scpMatch) {
        hostPart = scpMatch[1].toLowerCase();
        repoPath = scpMatch[2];
      } else if (!trimmed.includes(':') && trimmed.includes('/')) {
        const cleaned = trimmed.replace(/\/+$/g, '').replace(/\.git$/i, '');
        if (/\.git$/i.test(cleaned)) return null;
        const parts = cleaned.split('/').map(s => s.toLowerCase());
        if (parts.length < 2 || parts.some(s => !s || s === '.' || s === '..' || !/^[a-z0-9._+-]+$/.test(s))) {
          return null;
        }
        if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(parts[0])) return null;
        return parts.join('/');
      } else {
        return null;
      }
    }
  }

  const cleanedPath = String(repoPath ?? '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '');
  if (/\.git$/i.test(cleanedPath)) return null;
  const segments = cleanedPath.split('/').map(s => s.toLowerCase());
  if (
    !hostPart ||
    !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[0-9]+)?$/.test(hostPart) ||
    segments.length < 2 ||
    segments.some(s => !s || s === '.' || s === '..' || !/^[a-z0-9._+-]+$/.test(s))
  ) {
    return null;
  }
  return `${hostPart}/${segments.join('/')}`;
}

function inferHostFromRepoId(repoId) {
  if (typeof repoId !== 'string' || repoId.startsWith('local:')) return null;
  const host = repoId.split('/', 1)[0].split(':', 1)[0];
  if (host === 'github.com') return 'github';
  if (host === 'gitlab.com') return 'gitlab';
  return null;
}

export function deriveRepoKey(repoId) {
  if (typeof repoId !== 'string' || !repoId.trim()) {
    throw new Error('repoId must be a non-empty string');
  }
  const digest = crypto.createHash('sha256').update(repoId, 'utf8').digest('hex').slice(0, 12);
  const slugSource = repoId.startsWith('local:') ? path.basename(repoId.slice('local:'.length)) : repoId;
  return `${makeSlug(slugSource, 40, 'repo')}-${digest}`;
}

export function deriveWorktreeKey(worktreePath) {
  const normWt = normalizePosixPath(String(worktreePath ?? ''));
  const digest = crypto.createHash('sha256').update(normWt, 'utf8').digest('hex').slice(0, 12);
  const slug = makeSlug(path.basename(normWt), 40, 'worktree');
  return `${slug}-${digest}`;
}

export function resolveExternalRoot({ env = process.env, homeDir = os.homedir() } = {}) {
  if (typeof env?.OFIDD_HOME === 'string' && env.OFIDD_HOME.trim()) {
    return {
      source: 'env_ofidd_home',
      externalRoot: path.resolve(expandHomePath(env.OFIDD_HOME, homeDir)),
    };
  }
  if (typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) {
    const rawXdg = env.XDG_CONFIG_HOME.trim();
    // Per XDG Base Directory Specification, ignore relative XDG_CONFIG_HOME values.
    if (path.isAbsolute(rawXdg) && !rawXdg.includes('\0')) {
      return {
        source: 'env_xdg',
        externalRoot: path.join(path.resolve(rawXdg), 'ofidd'),
      };
    }
  }
  return {
    source: 'default_xdg',
    externalRoot: path.join(path.resolve(homeDir), '.config', 'ofidd'),
  };
}

export function resolveExternalPaths({
  repoId,
  worktreePath,
  isLinkedWorktree = false,
  externalDir,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const repoKey = deriveRepoKey(repoId);
  const linked = Boolean(isLinkedWorktree);
  const worktreeKey = linked ? deriveWorktreeKey(worktreePath ?? repoId) : null;

  let source;
  let externalRoot = null;
  let resolvedExternalDir;
  if (externalDir !== undefined) {
    source = 'cli';
    resolvedExternalDir = path.resolve(expandHomePath(externalDir, homeDir));
  } else {
    const resolved = resolveExternalRoot({ env, homeDir });
    source = resolved.source;
    externalRoot = resolved.externalRoot;
    resolvedExternalDir = path.join(externalRoot, 'projects', repoKey);
  }

  const rootPrepDir = path.join(resolvedExternalDir, 'prep');
  const rootRuntimeDir = path.join(resolvedExternalDir, 'runtime');
  const worktreesDir = path.join(resolvedExternalDir, 'worktrees');
  const worktreeDir = linked ? path.join(worktreesDir, worktreeKey) : null;
  const ephemeralRoot = linked ? worktreeDir : resolvedExternalDir;
  const prepDir = path.join(ephemeralRoot, 'prep');
  const runtimeDir = path.join(ephemeralRoot, 'runtime');
  return {
    source,
    externalRoot,
    repoKey,
    isLinkedWorktree: linked,
    worktreeKey,
    externalDir: resolvedExternalDir,
    worktreesDir,
    worktreeDir,
    configPath: path.join(resolvedExternalDir, 'config.json'),
    rootPrepDir,
    rootRuntimeDir,
    prepDir,
    alignmentDir: prepDir,
    runtimeDir,
  };
}

function findEnclosingRepoRoots(gitTop) {
  const roots = [];
  let cur = path.dirname(gitTop);
  while (cur && cur !== path.dirname(cur)) {
    try {
      const dotGit = path.join(cur, '.git');
      const st = fs.lstatSync(dotGit);
      if (st.isDirectory() || st.isFile() || st.isSymbolicLink()) {
        roots.push(cur);
      }
    } catch {
      // ignore missing or unreadable unrelated ancestor
    }
    cur = path.dirname(cur);
  }
  return roots;
}

function checkDirComponentsSafety(targetDir) {
  const normalizedTarget = normalizeMacSystemAlias(path.resolve(targetDir));
  const parsed = path.parse(normalizedTarget);
  const relTail = normalizedTarget.slice(parsed.root.length);
  const parts = relTail.split(path.sep).filter(Boolean);

  let cur = parsed.root;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        break;
      }
      if (isAccessDeniedError(err)) {
        return {
          safe: false,
          sandboxBlocked: true,
          reason: 'sandbox_read_blocked',
          error: `Permission denied accessing external directory "${cur}": ${err.message}`,
        };
      }
      return {
        safe: false,
        sandboxBlocked: false,
        reason: 'unsafe_external_dir',
        error: `Cannot inspect external directory "${cur}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        safe: false,
        sandboxBlocked: false,
        reason: 'symlink_external_dir',
        symlinkPath: cur,
        error: `External directory path must not traverse or target a symbolic link: ${cur}`,
      };
    }
    if (!st.isDirectory()) {
      return {
        safe: false,
        sandboxBlocked: false,
        reason: 'non_directory_external_dir',
        error: `External directory path contains non-directory component: ${cur}`,
      };
    }
  }
  return { safe: true, normalizedTarget };
}

function parseFirstWorktreePorcelain(raw, sep) {
  if (typeof raw !== 'string' || !raw) return null;
  const parts = raw.split(sep);
  let worktreePath = null;
  let isBareEntry = false;
  for (const part of parts) {
    if (part === '') {
      if (worktreePath !== null) break;
      continue;
    }
    if (part.startsWith('worktree ') && worktreePath === null) {
      worktreePath = part.slice('worktree '.length);
    } else if (part === 'bare') {
      isBareEntry = true;
    }
  }
  return worktreePath ? { worktreePath, isBareEntry } : null;
}

function resolvePrimaryWorktreeAnchor(realRoot, gitCommonDir, isBare, env = process.env) {
  let probeSandboxBlocked = false;
  const canonicalize = (target) => {
    try {
      return resolveCanonicalPath(target);
    } catch (err) {
      if (isAccessDeniedError(err)) probeSandboxBlocked = true;
      return normalizeMacSystemAlias(path.resolve(target));
    }
  };

  if (!isBare && gitCommonDir) {
    const coreWorktree = stripTrailingNewline(execGit(realRoot, ['config', '--get', 'core.worktree'], env));
    if (coreWorktree) {
      return {
        mainWorktreeRoot: canonicalize(path.resolve(gitCommonDir, coreWorktree)),
        bareRepoRoot: null,
        probeSandboxBlocked,
      };
    }
  }

  let first = parseFirstWorktreePorcelain(execGit(realRoot, ['worktree', 'list', '--porcelain', '-z'], env), '\0');
  if (!first) {
    first = parseFirstWorktreePorcelain(execGit(realRoot, ['worktree', 'list', '--porcelain'], env), /\r?\n/);
  }
  if (first) {
    if (first.isBareEntry) {
      return { mainWorktreeRoot: null, bareRepoRoot: canonicalize(gitCommonDir ?? first.worktreePath), probeSandboxBlocked };
    }
    return { mainWorktreeRoot: canonicalize(first.worktreePath), bareRepoRoot: null, probeSandboxBlocked };
  }

  if (!isBare && gitCommonDir && path.basename(gitCommonDir).toLowerCase() === '.git') {
    return { mainWorktreeRoot: canonicalize(path.dirname(gitCommonDir)), bareRepoRoot: null, probeSandboxBlocked };
  }
  if (isBare && gitCommonDir) {
    return { mainWorktreeRoot: null, bareRepoRoot: canonicalize(gitCommonDir), probeSandboxBlocked };
  }
  return { mainWorktreeRoot: null, bareRepoRoot: null, probeSandboxBlocked };
}

function makeNonGitIdentity(realRoot, { gitError = null, gitBlocked = false } = {}) {
  return {
    isGitRepo: false,
    gitTop: realRoot,
    gitDir: null,
    gitCommonDir: null,
    isLinkedWorktree: false,
    mainWorktreeRoot: null,
    enclosingRepoRoots: findEnclosingRepoRoots(realRoot),
    hasHead: false,
    branch: null,
    detached: false,
    remotes: {},
    selectedRemote: null,
    remoteAmbiguous: false,
    ambiguousBoundRepoIds: [],
    candidateRepoIds: [],
    probeSandboxBlocked: false,
    gitError,
    gitBlocked,
    repoId: gitError ? null : `local:${normalizePosixPath(realRoot)}`,
    inferredHost: null,
  };
}

export function detectRepoIdentity(
  realRoot,
  { remoteName, externalRoot, externalDir, skipExternalRootProbe = false, env = process.env, homeDir = os.homedir() } = {},
) {
  const insideRes = execGitRaw(realRoot, ['rev-parse', '--is-inside-work-tree'], env);
  if (!insideRes.ok) {
    const notGit = inspectNotGitRepoResult(realRoot, insideRes);
    if (notGit.confirmedNonGit) {
      return makeNonGitIdentity(realRoot);
    }
    if (notGit.blocked) {
      return makeNonGitIdentity(realRoot, {
        gitError: `Permission denied inspecting Git repository markers: ${notGit.error}`,
        gitBlocked: true,
      });
    }
    if (notGit.markerPath || notGit.error) {
      return makeNonGitIdentity(realRoot, {
        gitError: `Corrupt or unreadable Git metadata at "${notGit.markerPath || realRoot}" (${notGit.error || formatGitFailure('git rev-parse --is-inside-work-tree', insideRes)})`,
        gitBlocked: false,
      });
    }
    if (insideRes.errorCode === 'ENOENT') {
      const marker = hasGitMarkerInTree(realRoot);
      if (marker.blocked) {
        return makeNonGitIdentity(realRoot, {
          gitError: `Permission denied inspecting Git repository markers: ${marker.error}`,
          gitBlocked: true,
        });
      }
      if (!marker.found && !marker.error) {
        return makeNonGitIdentity(realRoot);
      }
      return makeNonGitIdentity(realRoot, {
        gitError: `Git binary unavailable while inspecting repository metadata at "${marker.markerPath || realRoot}"`,
        gitBlocked: false,
      });
    }
    const isPerm = insideRes.errorCode === 'EACCES' || insideRes.errorCode === 'EPERM';
    return makeNonGitIdentity(realRoot, {
      gitError: formatGitFailure('git rev-parse --is-inside-work-tree', insideRes),
      gitBlocked: isPerm,
    });
  }

  const insideStr = insideRes.stdout.trim();
  if (insideStr !== 'true' && insideStr !== 'false') {
    return makeNonGitIdentity(realRoot, {
      gitError: `git rev-parse --is-inside-work-tree returned unexpected output: ${JSON.stringify(insideStr)}`,
      gitBlocked: false,
    });
  }
  if (insideStr === 'false') {
    const bareRes = execGitRaw(realRoot, ['rev-parse', '--is-bare-repository'], env);
    const bareOut = bareRes.stdout.trim();
    if (!bareRes.ok || (bareOut !== 'true' && bareOut !== 'false')) {
      const isPerm = bareRes.errorCode === 'EACCES' || bareRes.errorCode === 'EPERM';
      return makeNonGitIdentity(realRoot, {
        gitError: bareRes.ok
          ? `git rev-parse --is-bare-repository returned unexpected output: ${JSON.stringify(bareOut)}`
          : formatGitFailure('git rev-parse --is-bare-repository', bareRes),
        gitBlocked: isPerm,
      });
    }
    const gitDirCheck = execGitRaw(realRoot, ['rev-parse', '--git-dir'], env);
    const rawSelectedGitDir = stripTrailingNewline(gitDirCheck.stdout);
    if (!gitDirCheck.ok || !rawSelectedGitDir) {
      const isPerm = gitDirCheck.errorCode === 'EACCES' || gitDirCheck.errorCode === 'EPERM';
      return makeNonGitIdentity(realRoot, {
        gitError: gitDirCheck.ok
          ? 'git rev-parse --git-dir returned empty output'
          : formatGitFailure('git rev-parse --git-dir', gitDirCheck),
        gitBlocked: isPerm,
      });
    }
    const selectedGitDirAbs = path.resolve(realRoot, rawSelectedGitDir);
    let selectedGitDirStat;
    try {
      selectedGitDirStat = fs.statSync(selectedGitDirAbs);
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return makeNonGitIdentity(realRoot, {
          gitError: `Permission denied accessing Git directory "${selectedGitDirAbs}": ${err.message}`,
          gitBlocked: true,
        });
      }
      return makeNonGitIdentity(realRoot, {
        gitError: `Git directory "${selectedGitDirAbs}" is missing or unreadable: ${err instanceof Error ? err.message : String(err)}`,
        gitBlocked: false,
      });
    }
    if (!selectedGitDirStat.isDirectory()) {
      return makeNonGitIdentity(realRoot, {
        gitError: `Git directory "${selectedGitDirAbs}" is not a directory`,
        gitBlocked: false,
      });
    }
    const intervening = findInterveningDotGitMarker(realRoot, { selectedGitDir: selectedGitDirAbs, env });
    if (intervening.blocked) {
      return makeNonGitIdentity(realRoot, {
        gitError: `Permission denied inspecting Git repository markers: ${intervening.error}`,
        gitBlocked: true,
      });
    }
    if (intervening.found || intervening.error) {
      return makeNonGitIdentity(realRoot, {
        gitError: `Corrupt or unreadable Git metadata at "${intervening.markerPath || realRoot}" (skipped during Git discovery in favor of "${selectedGitDirAbs}")`,
        gitBlocked: false,
      });
    }
    return makeNonGitIdentity(realRoot);
  }

  const topRes = execGitRaw(realRoot, ['rev-parse', '--show-toplevel'], env);
  const gitDirRes = execGitRaw(realRoot, ['rev-parse', '--git-dir'], env);
  const commonDirRes = execGitRaw(realRoot, ['rev-parse', '--git-common-dir'], env);
  const bareRes = execGitRaw(realRoot, ['rev-parse', '--is-bare-repository'], env);
  const rawTop = stripTrailingNewline(topRes.stdout);
  const rawGitDir = stripTrailingNewline(gitDirRes.stdout);
  const rawCommonDir = stripTrailingNewline(commonDirRes.stdout);
  const bareStr = bareRes.stdout.trim();

  for (const [cmd, res, out] of [
    ['git rev-parse --show-toplevel', topRes, rawTop],
    ['git rev-parse --git-dir', gitDirRes, rawGitDir],
    ['git rev-parse --git-common-dir', commonDirRes, rawCommonDir],
    ['git rev-parse --is-bare-repository', bareRes, bareStr === 'true' || bareStr === 'false' ? bareStr : ''],
  ]) {
    if (!res.ok || !out) {
      const isPerm = res.errorCode === 'EACCES' || res.errorCode === 'EPERM';
      return makeNonGitIdentity(realRoot, {
        gitError: res.ok ? `${cmd} returned unexpected or empty output` : formatGitFailure(cmd, res),
        gitBlocked: isPerm,
      });
    }
  }

  let gitTop;
  try {
    gitTop = fs.realpathSync(rawTop);
  } catch (err) {
    return makeNonGitIdentity(realRoot, {
      gitError: `Cannot resolve Git toplevel "${rawTop}": ${err instanceof Error ? err.message : String(err)}`,
      gitBlocked: isAccessDeniedError(err),
    });
  }

  const gitDir = rawGitDir ? path.resolve(realRoot, rawGitDir) : null;
  const interveningMarker = findInterveningDotGitMarker(realRoot, {
    selectedGitDir: gitDir,
    env,
  });
  if (interveningMarker.blocked) {
    return makeNonGitIdentity(realRoot, {
      gitError: `Permission denied inspecting Git repository markers: ${interveningMarker.error}`,
      gitBlocked: true,
    });
  }
  if (interveningMarker.found || interveningMarker.error) {
    return makeNonGitIdentity(realRoot, {
      gitError: `Corrupt or unreadable Git metadata at "${interveningMarker.markerPath || realRoot}" (skipped during Git discovery in favor of parent repository "${gitTop}")`,
      gitBlocked: false,
    });
  }

  const gitCommonDir = rawCommonDir ? path.resolve(realRoot, rawCommonDir) : gitDir;
  let isLinkedWorktree = false;
  if (gitDir && gitCommonDir) {
    let left;
    let right;
    try {
      left = resolveCanonicalPath(gitDir);
      right = resolveCanonicalPath(gitCommonDir);
    } catch {
      left = path.resolve(gitDir);
      right = path.resolve(gitCommonDir);
    }
    isLinkedWorktree = CASE_FOLD ? left.toLowerCase() !== right.toLowerCase() : left !== right;
  }
  const isBare = bareRes.stdout.trim() === 'true';
  const anchorInfo = resolvePrimaryWorktreeAnchor(realRoot, gitCommonDir, isBare, env);
  const { mainWorktreeRoot, bareRepoRoot } = anchorInfo;
  const enclosingSet = new Set([
    ...findEnclosingRepoRoots(gitTop),
    ...(mainWorktreeRoot ? findEnclosingRepoRoots(mainWorktreeRoot) : []),
  ]);
  const enclosingRepoRoots = [...enclosingSet];

  const headSha = execGit(realRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], env)?.trim() || null;
  const hasHead = headSha !== null;
  const branch = execGit(realRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env)?.trim() || null;
  const detached = hasHead && branch === null;

  const remoteNames = (execGit(realRoot, ['remote'], env) ?? '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .sort();
  const remotes = {};
  for (const name of remoteNames) {
    const rawUrl = execGit(realRoot, ['remote', 'get-url', name], env)?.trim() || null;
    const normalized = rawUrl ? normalizeRepoId(rawUrl) : null;
    if (normalized) {
      remotes[name] = { rawUrl, repoId: normalized, host: inferHostFromRepoId(normalized) };
    }
  }

  let selectedRemote = null;
  let remoteAmbiguous = false;
  let candidateRepoIds = [];
  let probeSandboxBlocked = false;
  let repoId = `local:${normalizePosixPath(mainWorktreeRoot ?? bareRepoRoot ?? gitTop)}`;

  if (remoteName !== undefined) {
    if (!Object.hasOwn(remotes, remoteName)) {
      throw new Error(`Remote "${remoteName}" not found or has no normalizable URL`);
    }
    selectedRemote = remoteName;
    repoId = remotes[remoteName].repoId;
  } else {
    const uniqueByRepoId = new Map();
    for (const [name, info] of Object.entries(remotes)) {
      if (!uniqueByRepoId.has(info.repoId)) {
        uniqueByRepoId.set(info.repoId, name);
      }
    }
    candidateRepoIds = [...uniqueByRepoId.keys()].sort();
    if (uniqueByRepoId.size === 1) {
      repoId = candidateRepoIds[0];
      selectedRemote = Object.hasOwn(remotes, 'upstream')
        ? 'upstream'
        : Object.hasOwn(remotes, 'origin')
          ? 'origin'
          : uniqueByRepoId.get(repoId);
    } else if (uniqueByRepoId.size > 1) {
      let disambiguated = false;
      if (externalDir !== undefined) {
        const resolvedExtDir = path.resolve(expandHomePath(externalDir, homeDir));
        const dirCheck = checkDirComponentsSafety(resolvedExtDir);
        if (dirCheck.sandboxBlocked) {
          probeSandboxBlocked = true;
        } else if (dirCheck.safe) {
          try {
            const realExtDir = fs.realpathSync(dirCheck.normalizedTarget);
            const inspected = inspectExistingTarget(realExtDir, 'config.json');
            if (inspected.state === 'file') {
              const parsed = JSON.parse(readFileNoFollowVerified(realExtDir, 'config.json'));
              if (isPlainObject(parsed) && typeof parsed.repoId === 'string' && uniqueByRepoId.has(parsed.repoId)) {
                repoId = parsed.repoId;
                selectedRemote = uniqueByRepoId.get(repoId);
                disambiguated = true;
              }
            }
          } catch (err) {
            if (isAccessDeniedError(err)) {
              probeSandboxBlocked = true;
            }
          }
        }
        if (!disambiguated) {
          remoteAmbiguous = true;
          const validRemoteNames = Object.keys(remotes).sort();
          selectedRemote = Object.hasOwn(remotes, 'upstream')
            ? 'upstream'
            : Object.hasOwn(remotes, 'origin')
              ? 'origin'
              : validRemoteNames[0];
          repoId = remotes[selectedRemote].repoId;
        }
      } else if (skipExternalRootProbe) {
        remoteAmbiguous = true;
        const validRemoteNames = Object.keys(remotes).sort();
        selectedRemote = Object.hasOwn(remotes, 'upstream')
          ? 'upstream'
          : Object.hasOwn(remotes, 'origin')
            ? 'origin'
            : validRemoteNames[0];
        repoId = remotes[selectedRemote].repoId;
      } else {
        const probeRoot = externalRoot ?? resolveExternalRoot({ env, homeDir }).externalRoot;
        const boundRemotes = [];
        for (const [name, info] of Object.entries(remotes)) {
          const candidateDir = path.join(probeRoot, 'projects', deriveRepoKey(info.repoId));
          const dirCheck = checkDirComponentsSafety(candidateDir);
          if (dirCheck.sandboxBlocked) {
            probeSandboxBlocked = true;
            continue;
          }
          if (!dirCheck.safe) {
            const isCandidateArtifact =
              (dirCheck.symlinkPath && isSameOrInside(dirCheck.symlinkPath, candidateDir)) ||
              (dirCheck.reason === 'non_directory_external_dir' &&
                checkDirComponentsSafety(path.dirname(candidateDir)).safe);
            if (isCandidateArtifact && !boundRemotes.some(b => b.repoId === info.repoId)) {
              boundRemotes.push({ name, repoId: info.repoId });
            }
            continue;
          }
          const candidateCfg = path.join(candidateDir, 'config.json');
          try {
            fs.lstatSync(candidateCfg);
            if (!boundRemotes.some(b => b.repoId === info.repoId)) {
              boundRemotes.push({ name, repoId: info.repoId });
            }
          } catch (err) {
            if (isAccessDeniedError(err)) {
              probeSandboxBlocked = true;
            }
          }
        }
        if (boundRemotes.length === 1 && !probeSandboxBlocked) {
          selectedRemote = boundRemotes[0].name;
          repoId = boundRemotes[0].repoId;
        } else {
          remoteAmbiguous = true;
          const validRemoteNames = Object.keys(remotes).sort();
          selectedRemote = Object.hasOwn(remotes, 'upstream')
            ? 'upstream'
            : Object.hasOwn(remotes, 'origin')
              ? 'origin'
              : validRemoteNames[0];
          repoId = remotes[selectedRemote].repoId;
        }
        return {
          isGitRepo: true,
          gitTop,
          gitDir,
          gitCommonDir,
          isLinkedWorktree,
          mainWorktreeRoot,
          enclosingRepoRoots,
          hasHead,
          branch,
          detached,
          remotes,
          selectedRemote,
          remoteAmbiguous,
          ambiguousBoundRepoIds: boundRemotes.length > 1 ? boundRemotes.map(b => b.repoId).sort() : [],
          candidateRepoIds,
          probeSandboxBlocked,
          gitError: null,
          gitBlocked: false,
          repoId,
          inferredHost: inferHostFromRepoId(repoId),
        };
      }
    } else if (anchorInfo.probeSandboxBlocked) {
      probeSandboxBlocked = true;
    }
  }

  return {
    isGitRepo: true,
    gitTop,
    gitDir,
    gitCommonDir,
    isLinkedWorktree,
    mainWorktreeRoot,
    enclosingRepoRoots,
    hasHead,
    branch,
    detached,
    remotes,
    selectedRemote,
    remoteAmbiguous,
    ambiguousBoundRepoIds: [],
    candidateRepoIds,
    probeSandboxBlocked,
    gitError: null,
    gitBlocked: false,
    repoId,
    inferredHost: inferHostFromRepoId(repoId),
  };
}

function getVolatileDirs(env = process.env) {
  const candidates = [os.tmpdir(), env?.TMPDIR, env?.TEMP, env?.TMP];
  if (process.platform !== 'win32') {
    candidates.push('/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp');
  }
  const resolved = new Set();
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      resolved.add(resolveCanonicalPath(raw.trim()));
    } catch {
      resolved.add(path.resolve(raw.trim()));
    }
  }
  return [...resolved];
}

function checkRepoContainment(canonicalDir, gitInfo) {
  const repoBoundPaths = [gitInfo.gitTop, gitInfo.gitDir, gitInfo.gitCommonDir, gitInfo.mainWorktreeRoot]
    .filter(Boolean)
    .map(p => {
      try {
        return resolveCanonicalPath(p);
      } catch {
        return path.resolve(p);
      }
    });

  const forbidden = [
    ...repoBoundPaths,
    ...(gitInfo.enclosingRepoRoots ?? []).map(p => {
      try {
        return resolveCanonicalPath(p);
      } catch {
        return path.resolve(p);
      }
    }),
  ];

  for (const forb of forbidden) {
    if (isSameOrInside(canonicalDir, forb)) {
      return 'inside_target_or_git_repo';
    }
  }

  for (const boundPath of repoBoundPaths) {
    if (isSameOrInside(boundPath, canonicalDir)) {
      return 'contains_target_repo';
    }
  }
  return null;
}

function validateExternalDirSafety(targetDir, gitInfo, env = process.env, childDirs = []) {
  const baseCheck = checkDirComponentsSafety(targetDir);
  if (!baseCheck.safe) return baseCheck;

  let firstUnsafeChild = null;
  for (const childDir of childDirs) {
    if (childDir !== undefined) {
      const childCheck = checkDirComponentsSafety(childDir);
      if (!childCheck.safe) {
        if (childCheck.sandboxBlocked) return childCheck;
        if (!firstUnsafeChild) firstUnsafeChild = childCheck;
      }
    }
  }
  if (firstUnsafeChild) return firstUnsafeChild;

  let canonicalExt;
  try {
    canonicalExt = resolveCanonicalPath(baseCheck.normalizedTarget);
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return {
        safe: false,
        sandboxBlocked: true,
        reason: 'sandbox_read_blocked',
        error: `Permission denied resolving external directory "${targetDir}": ${err.message}`,
      };
    }
    return {
      safe: false,
      sandboxBlocked: false,
      reason: 'unsafe_external_dir',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const containmentErr = checkRepoContainment(canonicalExt, gitInfo);
  if (containmentErr === 'inside_target_or_git_repo') {
    return {
      safe: false,
      sandboxBlocked: false,
      reason: 'inside_target_or_git_repo',
      error: `External directory "${targetDir}" must reside outside target worktree, .git, main checkout, and enclosing repositories`,
    };
  }
  if (containmentErr === 'contains_target_repo') {
    return {
      safe: false,
      sandboxBlocked: false,
      reason: 'contains_target_repo',
      error: `External directory "${targetDir}" must not enclose the target repository or its .git directory`,
    };
  }

  for (const vol of getVolatileDirs(env)) {
    if (isSameOrInside(canonicalExt, vol)) {
      return {
        safe: false,
        sandboxBlocked: false,
        reason: 'volatile_temp_dir',
        error: `External directory "${targetDir}" must persist across sessions and not reside in a volatile temporary directory (${vol})`,
      };
    }
  }

  return { safe: true, sandboxBlocked: false, reason: null, canonicalDir: canonicalExt };
}

function safeInspectExistingTarget(realRoot, relPath) {
  try {
    return inspectExistingTarget(realRoot, relPath);
  } catch {
    return { state: 'unreadable', symlinkPath: null };
  }
}

function safeInspectExternalTarget(realRoot, relPath) {
  try {
    return inspectExistingTarget(realRoot, relPath);
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { state: 'sandbox_blocked', symlinkPath: null, error: err.message };
    }
    return { state: 'unreadable', symlinkPath: null };
  }
}

function inspectConfigFile(realRoot, relPath, schema) {
  const inspected = safeInspectExistingTarget(realRoot, relPath);
  if (inspected.state === 'missing') {
    return { status: 'missing', path: relPath, valid: false, value: null, errors: [] };
  }
  if (inspected.state !== 'file') {
    return {
      status: 'unsafe',
      path: relPath,
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ?? null,
      valid: false,
      value: null,
      errors: [`${relPath} is not a regular non-symlink file (${inspected.state})`],
    };
  }
  let raw;
  try {
    raw = readFileNoFollowVerified(realRoot, relPath);
  } catch (err) {
    return {
      status: 'unsafe',
      path: relPath,
      targetState: 'unreadable',
      symlinkPath: null,
      valid: false,
      value: null,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      status: 'invalid_json',
      path: relPath,
      valid: false,
      value: null,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
  const validation = validateProjectConfig(parsed, schema);
  if (!validation.valid) {
    return {
      status: 'schema_invalid',
      path: relPath,
      valid: false,
      value: null,
      errors: validation.errors,
    };
  }
  return { status: 'valid', path: relPath, valid: true, value: parsed, errors: [] };
}

function inspectExternalConfigFile(extDir, configPath, externalSchema) {
  let realExtDir;
  try {
    realExtDir = fs.realpathSync(extDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 'missing', path: configPath, valid: false, value: null, errors: [] };
    }
    if (isAccessDeniedError(err)) {
      return {
        status: 'sandbox_blocked',
        path: configPath,
        valid: false,
        value: null,
        errors: [`Permission denied inspecting ${configPath}: ${err.message}`],
      };
    }
    return {
      status: 'unsafe',
      path: configPath,
      valid: false,
      value: null,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const inspected = safeInspectExternalTarget(realExtDir, 'config.json');
  if (inspected.state === 'missing') {
    return { status: 'missing', path: configPath, valid: false, value: null, errors: [] };
  }
  if (inspected.state === 'sandbox_blocked') {
    return {
      status: 'sandbox_blocked',
      path: configPath,
      valid: false,
      value: null,
      errors: [`Permission denied inspecting ${configPath}: ${inspected.error}`],
    };
  }
  if (inspected.state !== 'file') {
    return {
      status: 'unsafe',
      path: configPath,
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ?? null,
      valid: false,
      value: null,
      errors: [`${configPath} must be a regular non-symlink file (${inspected.state})`],
    };
  }

  let raw;
  try {
    raw = readFileNoFollowVerified(realExtDir, 'config.json');
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return {
        status: 'sandbox_blocked',
        path: configPath,
        valid: false,
        value: null,
        errors: [`Permission denied reading ${configPath}: ${err.message}`],
      };
    }
    return {
      status: 'unsafe',
      path: configPath,
      targetState: 'unreadable',
      valid: false,
      value: null,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      status: 'invalid_json',
      path: configPath,
      valid: false,
      value: null,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const validation = validateProjectConfig(parsed, externalSchema);
  if (!validation.valid) {
    return {
      status: 'schema_invalid',
      path: configPath,
      valid: false,
      value: null,
      errors: validation.errors,
    };
  }

  return { status: 'valid', path: configPath, valid: true, value: parsed, errors: [] };
}

function inspectEntrypointFile(realRoot, entrypoint) {
  const inspected = safeInspectExistingTarget(realRoot, entrypoint);
  if (inspected.state === 'missing') {
    return { path: entrypoint, status: 'missing', hasPointer: false };
  }
  if (inspected.state !== 'file') {
    return {
      path: entrypoint,
      status: 'unsafe',
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ?? null,
      hasPointer: false,
    };
  }
  let content;
  try {
    content = readFileNoFollowVerified(realRoot, entrypoint);
  } catch {
    return {
      path: entrypoint,
      status: 'unsafe',
      targetState: 'unreadable',
      symlinkPath: null,
      hasPointer: false,
    };
  }
  return {
    path: entrypoint,
    status: 'file',
    hasPointer: /\bofidd\b/i.test(content),
  };
}

function inspectOfiddGitignore(realRoot, { caseInsensitive = false } = {}) {
  const relPath = '.ofidd/.gitignore';
  const inspected = safeInspectExistingTarget(realRoot, relPath);
  if (inspected.state === 'missing') {
    return {
      status: 'missing_file',
      path: relPath,
      coversLocalOverrides: false,
      coversPrepDir: false,
      coversRuntimeDir: false,
      ignoresTrackedFiles: false,
      missingEntries: ['*.local.*', 'prep/', 'runtime/'],
      rules: [],
    };
  }
  if (inspected.state !== 'file') {
    return {
      status: 'unsafe',
      path: relPath,
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ?? null,
      coversLocalOverrides: false,
      coversPrepDir: false,
      coversRuntimeDir: false,
      ignoresTrackedFiles: false,
      missingEntries: ['*.local.*', 'prep/', 'runtime/'],
      rules: [],
    };
  }
  let content;
  try {
    content = readFileNoFollowVerified(realRoot, relPath);
  } catch {
    return {
      status: 'unsafe',
      path: relPath,
      targetState: 'unreadable',
      symlinkPath: null,
      coversLocalOverrides: false,
      coversPrepDir: false,
      coversRuntimeDir: false,
      ignoresTrackedFiles: false,
      missingEntries: ['*.local.*', 'prep/', 'runtime/'],
      rules: [],
    };
  }
  let rules;
  try {
    rules = parseGitignoreRules(content, { caseInsensitive });
  } catch (err) {
    return {
      status: 'unsafe',
      path: relPath,
      targetState: err && err.code === 'UNSUPPORTED_GITIGNORE_SYNTAX' ? 'unsupported_syntax' : 'unreadable',
      symlinkPath: null,
      coversLocalOverrides: false,
      coversPrepDir: false,
      coversRuntimeDir: false,
      ignoresTrackedFiles: false,
      missingEntries: ['*.local.*', 'prep/', 'runtime/'],
      rules: [],
    };
  }

  const prepDirBlocked = isIgnoredByGitignore(rules, 'prep', { isDir: true, caseInsensitive });
  const runtimeDirBlocked = isIgnoredByGitignore(rules, 'runtime', { isDir: true, caseInsensitive });
  let localNegationBypass = false;
  let prepNegationBypass = false;
  let runtimeNegationBypass = false;

  for (const rule of rules) {
    if (!rule.negated) continue;
    const rawLower = rule.raw.toLowerCase();
    const hasWildcard = /[*?[]/.test(rule.raw);
    const targetsPrep =
      rawLower === 'prep' ||
      rawLower.startsWith('prep/') ||
      rawLower.includes('/prep/') ||
      rawLower.endsWith('/prep');
    const targetsRuntime =
      rawLower === 'runtime' ||
      rawLower.startsWith('runtime/') ||
      rawLower.includes('/runtime/') ||
      rawLower.endsWith('/runtime');
    const targetsLocal = rawLower.includes('.local.');

    if (targetsLocal) localNegationBypass = true;
    if (targetsPrep) prepNegationBypass = true;
    if (targetsRuntime) runtimeNegationBypass = true;

    if (hasWildcard) {
      localNegationBypass = true;
      if (!rule.anchored || targetsPrep) prepNegationBypass = true;
      if (!rule.anchored || targetsRuntime) runtimeNegationBypass = true;
    } else if (!rule.anchored) {
      if (!prepDirBlocked) prepNegationBypass = true;
      if (!runtimeDirBlocked) runtimeNegationBypass = true;
    }
  }

  const coversLocalOverrides =
    !localNegationBypass &&
    isIgnoredByGitignore(rules, 'config.local.json', { isDir: false, caseInsensitive }) &&
    isIgnoredByGitignore(rules, 'rules.local.md', { isDir: false, caseInsensitive }) &&
    isIgnoredByGitignore(rules, '__ofidd_probe__.local.md', { isDir: false, caseInsensitive });
  const coversPrepDir =
    !prepNegationBypass &&
    (prepDirBlocked || isIgnoredByGitignore(rules, 'prep/__ofidd_probe__', { isDir: false, caseInsensitive }));
  const coversRuntimeDir =
    !runtimeNegationBypass &&
    (runtimeDirBlocked || isIgnoredByGitignore(rules, 'runtime/__ofidd_probe__', { isDir: false, caseInsensitive }));
  const ignoresTrackedFiles =
    isIgnoredByGitignore(rules, 'config.json', { isDir: false, caseInsensitive }) ||
    isIgnoredByGitignore(rules, '.gitignore', { isDir: false, caseInsensitive });
  const missingEntries = [];
  if (!coversLocalOverrides) missingEntries.push('*.local.*');
  if (!coversPrepDir) missingEntries.push('prep/');
  if (!coversRuntimeDir) missingEntries.push('runtime/');
  const status = ignoresTrackedFiles
    ? 'ignores_tracked'
    : missingEntries.length === 0
      ? 'ok'
      : 'missing_entries';
  return {
    status,
    path: relPath,
    coversLocalOverrides,
    coversPrepDir,
    coversRuntimeDir,
    ignoresTrackedFiles,
    missingEntries,
    rules,
  };
}

function inspectRootGitignore(realRoot, { caseInsensitive = false } = {}) {
  const relPath = '.gitignore';
  const inspected = safeInspectExistingTarget(realRoot, relPath);
  if (inspected.state === 'missing') {
    return {
      status: 'absent',
      path: relPath,
      ignoresOfiddTracked: false,
      rules: [],
    };
  }
  if (inspected.state !== 'file') {
    return {
      status: 'unsafe',
      path: relPath,
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ?? null,
      ignoresOfiddTracked: false,
      rules: [],
    };
  }
  let content;
  try {
    content = readFileNoFollowVerified(realRoot, relPath);
  } catch {
    return {
      status: 'unsafe',
      path: relPath,
      targetState: 'unreadable',
      symlinkPath: null,
      ignoresOfiddTracked: false,
      rules: [],
    };
  }
  let rules;
  try {
    rules = parseGitignoreRules(content, { caseInsensitive });
  } catch (err) {
    return {
      status: 'unsafe',
      path: relPath,
      targetState: err && err.code === 'UNSUPPORTED_GITIGNORE_SYNTAX' ? 'unsupported_syntax' : 'unreadable',
      symlinkPath: null,
      ignoresOfiddTracked: false,
      rules: [],
    };
  }
  const ignoresOfiddTracked =
    isIgnoredByGitignore(rules, '.ofidd/config.json', { isDir: false, caseInsensitive }) ||
    isIgnoredByGitignore(rules, '.ofidd/.gitignore', { isDir: false, caseInsensitive });
  return {
    status: ignoresOfiddTracked ? 'ignores_ofidd' : 'ok',
    path: relPath,
    ignoresOfiddTracked,
    rules,
  };
}

function applyGitignoreRules(rules, subPath, isDir, ignored, caseInsensitive = false) {
  let result = ignored;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    const re = caseInsensitive && !rule.regex.ignoreCase
      ? new RegExp(rule.regex.source, 'i')
      : rule.regex;
    if (re.test(subPath)) {
      result = !rule.negated;
    }
  }
  return result;
}

function isPathIgnoredAcrossGitignores(levels, relPath, { caseInsensitive = false } = {}) {
  const normalized = relPath.replace(/^\/+|\/+$/g, '');
  if (!normalized) return false;
  const parts = normalized.split('/');
  const normPath = caseInsensitive ? normalized.toLowerCase() : normalized;

  for (let i = 0; i < parts.length - 1; i += 1) {
    const ancestor = parts.slice(0, i + 1).join('/');
    const ancestorNorm = caseInsensitive ? ancestor.toLowerCase() : ancestor;
    let dirIgnored = false;
    for (const level of levels) {
      if (level.dir === '') {
        dirIgnored = applyGitignoreRules(level.rules, ancestor, true, dirIgnored, caseInsensitive);
      } else {
        const levelPrefix = `${caseInsensitive ? level.dir.toLowerCase() : level.dir}/`;
        if (ancestorNorm.startsWith(levelPrefix)) {
          const subPath = ancestor.slice(level.dir.length + 1);
          dirIgnored = applyGitignoreRules(level.rules, subPath, true, dirIgnored, caseInsensitive);
        }
      }
    }
    if (dirIgnored) return true;
  }

  let fileIgnored = false;
  for (const level of levels) {
    if (level.dir === '') {
      fileIgnored = applyGitignoreRules(level.rules, normalized, false, fileIgnored, caseInsensitive);
    } else {
      const levelPrefix = `${caseInsensitive ? level.dir.toLowerCase() : level.dir}/`;
      if (normPath.startsWith(levelPrefix)) {
        const subPath = normalized.slice(level.dir.length + 1);
        fileIgnored = applyGitignoreRules(level.rules, subPath, false, fileIgnored, caseInsensitive);
      }
    }
  }
  return fileIgnored;
}

function normalizeCollisionKey(relPath, caseInsensitive = CASE_FOLD) {
  const normalized = relPath.replace(/^\/+|\/+$/g, '');
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

function inspectGitEntry(realRoot) {
  try {
    const st = fs.lstatSync(path.join(realRoot, '.git'));
    return st.isDirectory() || st.isFile() ? 'present' : 'unsafe';
  } catch (err) {
    return err && err.code === 'ENOENT' ? 'missing' : 'unsafe';
  }
}

function checkGitIgnoreStatus(realRoot, relPath, env = process.env, gitState = inspectGitEntry(realRoot)) {
  if (gitState === 'missing') return 'no_git';
  if (gitState === 'unsafe') return 'error';
  const res = spawnSync('git', ['-C', realRoot, 'check-ignore', '-q', '--no-index', '--', `./${relPath}`], {
    stdio: 'ignore',
    env: buildSanitizedGitEnv(env),
  });
  if (!res.error && res.status === 0) return 'ignored';
  if (!res.error && res.status === 1) return 'not_ignored';
  return 'error';
}

function checkGitTrackedStatus(realRoot, relPath, {
  caseInsensitive = false, env = process.env, requireRegular = false, hasHead = false, gitState = inspectGitEntry(realRoot),
} = {}) {
  if (gitState === 'missing') return 'no_git';
  if (gitState === 'unsafe') return 'error';
  const pathspec = `${caseInsensitive ? ':(icase,literal)' : ':(literal)'}${relPath}`;
  // A staged deletion can leave the committed file on disk as an apparent local override.
  const listing = requireRegular ? ['--stage'] : hasHead ? ['--with-tree=HEAD'] : [];
  const res = spawnSync('git', ['-C', realRoot, 'ls-files', '--cached', ...listing, '-z', '--', pathspec], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: buildSanitizedGitEnv(env),
  });
  if (res.error || res.status !== 0) return 'error';
  // A shared policy needs its own stage-zero blob.
  if (!requireRegular) return res.stdout ? 'tracked' : 'untracked';
  return res.stdout.split('\0').some(record => {
    const match = /^(?:100644|100755) [0-9a-f]+ 0\t(.*)$/s.exec(record);
    return match && match[1] === relPath;
  }) ? 'tracked' : 'untracked';
}

function localFileViolation(realRoot, relPath, missing, {
  rootGitignoreInfo, ofiddGitignoreInfo, requireIgnored = false, caseInsensitive, env, gitInfo,
}) {
  // The setup may be below the worktree root. Keep Git pathspecs relative to the setup.
  const gitState = inspectGitEntry(gitInfo.gitTop);
  if (gitInfo.isGitRepo && gitState !== 'present') return { targetState: 'git_error' };
  const tracked = checkGitTrackedStatus(realRoot, relPath, { caseInsensitive, env, hasHead: gitInfo.hasHead, gitState });
  if (tracked === 'tracked') return { targetState: 'tracked' };
  if (tracked === 'error' && (requireIgnored || !missing)) return { targetState: 'git_error' };
  if (!requireIgnored || missing) return null;

  for (const info of [rootGitignoreInfo, ofiddGitignoreInfo]) {
    if (info.status === 'unsafe') {
      return { targetState: info.targetState ?? 'unreadable', symlinkPath: info.symlinkPath ?? null };
    }
  }
  const levels = [
    { dir: '', rules: rootGitignoreInfo.rules },
    { dir: '.ofidd', rules: ofiddGitignoreInfo.rules },
  ];
  const ignored = checkGitIgnoreStatus(realRoot, relPath, env, gitState);
  if (ignored === 'error') return { targetState: 'git_error' };
  if (ignored === 'not_ignored' || !isPathIgnoredAcrossGitignores(levels, relPath, { caseInsensitive })) {
    return { targetState: 'not_ignored' };
  }
  return null;
}

function inspectLocalConfig(realRoot, schema, options) {
  const info = inspectConfigFile(realRoot, '.ofidd/config.local.json', schema);
  if (!options || (!info.valid && info.status !== 'missing')) return info;
  const violation = localFileViolation(realRoot, info.path, info.status === 'missing', options);
  if (!violation) return info;
  return {
    ...info, status: 'unsafe', valid: false, value: null, symlinkPath: null, ...violation,
    errors: [`${info.path} is unsafe (${violation.targetState})`],
  };
}

function inspectInRepoLocalRulesFile(realRoot, options) {
  const relPath = DEFAULT_LOCAL_RULES_FILE;
  const key = normalizeCollisionKey(relPath, options.caseInsensitive);
  if (options.forbiddenPaths.some(p => normalizeCollisionKey(p, options.caseInsensitive) === key)) {
    return { path: relPath, source: 'auto', status: 'unsafe', targetState: 'collision', symlinkPath: null };
  }
  const inspected = safeInspectExistingTarget(realRoot, relPath);
  if (inspected.state !== 'file' && inspected.state !== 'missing') {
    return {
      path: relPath,
      source: 'auto',
      status: 'unsafe',
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ?? null,
    };
  }
  const violation = localFileViolation(realRoot, relPath, inspected.state === 'missing', options);
  if (violation) return { path: relPath, source: 'auto', status: 'unsafe', symlinkPath: null, ...violation };
  if (inspected.state === 'missing') return { path: null, source: 'none', status: 'none' };
  try {
    readFileNoFollowVerified(realRoot, relPath);
  } catch {
    return { path: relPath, source: 'auto', status: 'unsafe', targetState: 'unreadable', symlinkPath: null };
  }
  return { path: relPath, source: 'auto', status: 'ok' };
}

function inspectGlobalRulesFile(externalRoot, gitInfo, dirCheck = checkDirComponentsSafety(externalRoot)) {
  const candidatePath = path.join(externalRoot, DEFAULT_EXTERNAL_LOCAL_RULES_FILE);
  if (dirCheck.sandboxBlocked) {
    return {
      path: candidatePath,
      source: 'auto',
      status: 'sandbox_blocked',
      targetState: 'sandbox_blocked',
      symlinkPath: null,
    };
  }
  if (!dirCheck.safe) {
    // Only fail closed when an actual rules.local.md entry exists (or is blocked) behind the unsafe dir,
    // so an unrelated symlinked ancestor (e.g., ~/.config) without rules.local.md never breaks in-repo setups.
    try {
      fs.lstatSync(candidatePath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return { path: null, source: 'none', status: 'none' };
      }
      if (isAccessDeniedError(err)) {
        return {
          path: candidatePath,
          source: 'auto',
          status: 'sandbox_blocked',
          targetState: 'sandbox_blocked',
          symlinkPath: null,
        };
      }
      return {
        path: candidatePath,
        source: 'auto',
        status: 'unsafe',
        targetState: 'unreadable',
        symlinkPath: dirCheck.symlinkPath ?? null,
      };
    }
    return {
      path: candidatePath,
      source: 'auto',
      status: 'unsafe',
      targetState: dirCheck.reason === 'symlink_external_dir' ? 'symlink' : 'not_dir',
      symlinkPath: dirCheck.symlinkPath ?? null,
    };
  }

  let realExtRoot;
  try {
    realExtRoot = fs.realpathSync(dirCheck.normalizedTarget);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { path: null, source: 'none', status: 'none' };
    }
    if (isAccessDeniedError(err)) {
      return {
        path: candidatePath,
        source: 'auto',
        status: 'sandbox_blocked',
        targetState: 'sandbox_blocked',
        symlinkPath: null,
      };
    }
    return {
      path: candidatePath,
      source: 'auto',
      status: 'unsafe',
      targetState: 'unreadable',
      symlinkPath: null,
    };
  }

  const resolvedPath = path.join(realExtRoot, DEFAULT_EXTERNAL_LOCAL_RULES_FILE);
  const inspected = safeInspectExternalTarget(realExtRoot, DEFAULT_EXTERNAL_LOCAL_RULES_FILE);
  if (inspected.state === 'missing') {
    return { path: null, source: 'none', status: 'none' };
  }
  if (inspected.state === 'sandbox_blocked') {
    return {
      path: resolvedPath,
      source: 'auto',
      status: 'sandbox_blocked',
      targetState: 'sandbox_blocked',
      symlinkPath: null,
    };
  }
  if (inspected.state !== 'file') {
    return {
      path: resolvedPath,
      source: 'auto',
      status: 'unsafe',
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ? path.join(realExtRoot, inspected.symlinkPath) : null,
    };
  }

  const containmentErr = checkRepoContainment(realExtRoot, gitInfo);
  if (containmentErr) {
    return {
      path: resolvedPath,
      source: 'auto',
      status: 'unsafe',
      targetState: containmentErr,
      symlinkPath: null,
    };
  }

  try {
    readFileNoFollowVerified(realExtRoot, DEFAULT_EXTERNAL_LOCAL_RULES_FILE);
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return {
        path: resolvedPath,
        source: 'auto',
        status: 'sandbox_blocked',
        targetState: 'sandbox_blocked',
        symlinkPath: null,
      };
    }
    return {
      path: resolvedPath,
      source: 'auto',
      status: 'unsafe',
      targetState: 'unreadable',
      symlinkPath: null,
    };
  }
  return { path: resolvedPath, source: 'auto', status: 'ok' };
}

function inspectPolicy(root, info, schema, gitOptions) {
  if (info.status !== 'ok') return info;
  if (gitOptions) {
    const tracked = checkGitTrackedStatus(root, info.path, { ...gitOptions, requireRegular: true });
    if (tracked !== 'tracked') {
      return { ...info, status: 'unsafe', targetState: tracked === 'error' ? 'git_error' : tracked };
    }
  }
  let policy;
  try {
    policy = JSON.parse(readFileNoFollowVerified(fs.realpathSync(root), info.path));
  } catch (err) {
    const status = err instanceof SyntaxError ? 'invalid_json'
      : !gitOptions && isAccessDeniedError(err) ? 'sandbox_blocked' : 'unsafe';
    return { ...info, status, errors: [err.message] };
  }
  const { valid, errors } = validateAgainstSchema(policy, schema);
  if (valid) {
    const ids = new Set();
    for (const { id } of [...policy.dimensions, ...(policy.protectedPaths ?? [])]) {
      if (ids.has(id)) errors.push(`Duplicate change tiering policy id: ${id}`);
      ids.add(id);
    }
  }
  return errors.length ? { ...info, status: 'schema_invalid', errors } : info;
}

function addPolicyReason(reasons, info) {
  if (!['none', 'ok'].includes(info.status)) reasons.add(`${info.status}_change_tiering_policy`);
}

function inspectOptionalFile(
  realRoot,
  configuredPath,
  defaultPath,
  {
    forbiddenPaths = new Set(),
    rootGitignoreInfo = null,
    ofiddGitignoreInfo = null,
    caseInsensitive = false,
    env = process.env,
  } = {},
) {
  const isConfigured = typeof configuredPath === 'string';
  const relPath = isConfigured ? configuredPath : defaultPath;
  const source = isConfigured ? 'config' : 'auto';
  const forbiddenKeys = new Set([...forbiddenPaths].map(p => normalizeCollisionKey(p, caseInsensitive)));
  const key = normalizeCollisionKey(relPath, caseInsensitive);
  const ofiddDirKey = normalizeCollisionKey('.ofidd', caseInsensitive);
  const prepKey = normalizeCollisionKey('.ofidd/prep', caseInsensitive);
  const runtimeKey = normalizeCollisionKey('.ofidd/runtime', caseInsensitive);
  const isReservedOfiddLocal =
    key.startsWith(`${ofiddDirKey}/`) &&
    relPath.split('/').slice(1).some(seg => seg.toLowerCase().includes('.local.'));
  const collides =
    forbiddenKeys.has(key) ||
    isReservedOfiddLocal ||
    key === prepKey ||
    key.startsWith(`${prepKey}/`) ||
    key === runtimeKey ||
    key.startsWith(`${runtimeKey}/`);

  if (collides) {
    return { path: relPath, source, status: 'unsafe', targetState: 'collision', symlinkPath: null };
  }

  const inspected = safeInspectExistingTarget(realRoot, relPath);
  if (inspected.state === 'missing') {
    return isConfigured
      ? { path: relPath, source, status: 'missing' }
      : { path: null, source: 'none', status: 'none' };
  }
  if (inspected.state !== 'file') {
    return {
      path: relPath,
      source,
      status: 'unsafe',
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ?? null,
    };
  }
  if (rootGitignoreInfo && rootGitignoreInfo.status === 'unsafe') {
    return {
      path: relPath,
      source,
      status: 'unsafe',
      targetState: rootGitignoreInfo.targetState ?? 'unreadable',
      symlinkPath: rootGitignoreInfo.symlinkPath ?? null,
    };
  }

  const levels = [{ dir: '', rules: rootGitignoreInfo ? rootGitignoreInfo.rules : [] }];
  const parts = relPath.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    const ancestorDir = parts.slice(0, i + 1).join('/');
    if (normalizeCollisionKey(ancestorDir, caseInsensitive) === ofiddDirKey && ofiddGitignoreInfo) {
      if (ofiddGitignoreInfo.status === 'unsafe') {
        return {
          path: relPath,
          source,
          status: 'unsafe',
          targetState: ofiddGitignoreInfo.targetState ?? 'unreadable',
          symlinkPath: ofiddGitignoreInfo.symlinkPath ?? null,
        };
      }
      if (ofiddGitignoreInfo.status !== 'missing_file') {
        levels.push({ dir: ancestorDir, rules: ofiddGitignoreInfo.rules });
      }
      continue;
    }

    const nestedGitignoreRel = `${ancestorDir}/.gitignore`;
    const nestedGitignore = safeInspectExistingTarget(realRoot, nestedGitignoreRel);
    if (nestedGitignore.state === 'missing') continue;
    if (nestedGitignore.state !== 'file') {
      return {
        path: relPath,
        source,
        status: 'unsafe',
        targetState: nestedGitignore.state,
        symlinkPath: nestedGitignore.symlinkPath ?? null,
      };
    }
    let nestedContent;
    try {
      nestedContent = readFileNoFollowVerified(realRoot, nestedGitignoreRel);
    } catch {
      return { path: relPath, source, status: 'unsafe', targetState: 'unreadable', symlinkPath: null };
    }
    let nestedRules;
    try {
      nestedRules = parseGitignoreRules(nestedContent, { caseInsensitive });
    } catch (err) {
      return {
        path: relPath,
        source,
        status: 'unsafe',
        targetState: err && err.code === 'UNSUPPORTED_GITIGNORE_SYNTAX' ? 'unsupported_syntax' : 'unreadable',
        symlinkPath: null,
      };
    }
    levels.push({ dir: ancestorDir, rules: nestedRules });
  }

  if (isPathIgnoredAcrossGitignores(levels, relPath, { caseInsensitive })) {
    return { path: relPath, source, status: 'unsafe', targetState: 'ignored', symlinkPath: null };
  }

  const gitIgnoreStatus = checkGitIgnoreStatus(realRoot, relPath, env);
  if (gitIgnoreStatus === 'ignored') {
    return { path: relPath, source, status: 'unsafe', targetState: 'ignored', symlinkPath: null };
  }
  if (gitIgnoreStatus === 'error') {
    return { path: relPath, source, status: 'unsafe', targetState: 'git_error', symlinkPath: null };
  }

  try {
    readFileNoFollowVerified(realRoot, relPath);
  } catch {
    return { path: relPath, source, status: 'unsafe', targetState: 'unreadable', symlinkPath: null };
  }
  return { path: relPath, source, status: 'ok' };
}

function inspectOptionalExternalFile(
  extDir,
  configuredPath,
  defaultPath,
  { forbiddenPaths = [], forbiddenCanonicalPaths = [] } = {},
) {
  const isConfigured = typeof configuredPath === 'string';
  const relPath = isConfigured ? configuredPath : defaultPath;
  const source = isConfigured ? 'config' : 'auto';
  const reservedDirs = ['prep', 'runtime', 'worktrees'];
  const collides =
    [...forbiddenPaths].some(p => sameExternalRelPath(extDir, relPath, p)) ||
    reservedDirs.some(dir => isInsideExternalReservedDir(extDir, relPath, dir)) ||
    (extDir &&
      forbiddenCanonicalPaths.some(p => sameCanonicalPath(p, path.join(extDir, relPath))));

  if (collides) {
    return { path: relPath, source, status: 'unsafe', targetState: 'collision', symlinkPath: null };
  }

  let realExtDir;
  try {
    realExtDir = fs.realpathSync(extDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return isConfigured
        ? { path: relPath, source, status: 'missing' }
        : { path: null, source: 'none', status: 'none' };
    }
    if (isAccessDeniedError(err)) {
      return { path: relPath, source, status: 'sandbox_blocked', targetState: 'sandbox_blocked', symlinkPath: null };
    }
    return { path: relPath, source, status: 'unsafe', targetState: 'unreadable', symlinkPath: null };
  }

  const inspected = safeInspectExternalTarget(realExtDir, relPath);
  if (inspected.state === 'missing') {
    return isConfigured
      ? { path: relPath, source, status: 'missing' }
      : { path: null, source: 'none', status: 'none' };
  }
  if (inspected.state === 'sandbox_blocked') {
    return { path: relPath, source, status: 'sandbox_blocked', targetState: 'sandbox_blocked', symlinkPath: null };
  }
  if (inspected.state !== 'file') {
    return {
      path: relPath,
      source,
      status: 'unsafe',
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ?? null,
    };
  }
  try {
    readFileNoFollowVerified(realExtDir, relPath);
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { path: relPath, source, status: 'sandbox_blocked', targetState: 'sandbox_blocked', symlinkPath: null };
    }
    return { path: relPath, source, status: 'unsafe', targetState: 'unreadable', symlinkPath: null };
  }
  return { path: relPath, source, status: 'ok' };
}

function detectPriorEvidence(realRoot, localConfigInfo, entrypointInfo, ofiddGitignoreInfo, templatesDir) {
  const evidence = [];
  if (localConfigInfo.status !== 'missing') {
    evidence.push('.ofidd/config.local.json');
  }
  if (ofiddGitignoreInfo.status !== 'missing_file') {
    evidence.push('.ofidd/.gitignore');
  }
  if (entrypointInfo.hasPointer) {
    evidence.push(`entrypoint:${entrypointInfo.path}`);
  }
  for (const host of VALID_HOSTS) {
    const manifest = buildManifest(host, templatesDir);
    for (const [relPath, expectedDigest] of Object.entries(manifest.templates)) {
      const inspected = safeInspectExistingTarget(realRoot, relPath);
      if (inspected.state !== 'file') continue;
      let content;
      try {
        content = readFileNoFollowVerified(realRoot, relPath);
      } catch {
        continue;
      }
      if (
        /\bOFIDD\b|Commit-Locked Source Anchor/i.test(content) ||
        computeNormalizedSha256(content) === expectedDigest
      ) {
        evidence.push(`template:${relPath}`);
      }
    }
  }
  return evidence;
}

function isFileCommittedOnHead(gitInfo, relPath, env = process.env) {
  if (!gitInfo.isGitRepo || !gitInfo.hasHead) return false;
  return execGit(gitInfo.gitTop, ['cat-file', '-t', `HEAD:${relPath}`], env)?.trim() === 'blob';
}

function readFileOnHead(gitInfo, relPath, env = process.env) {
  if (!gitInfo.isGitRepo || !gitInfo.hasHead) return null;
  return execGit(gitInfo.gitTop, ['cat-file', 'blob', `HEAD:${relPath}`], env);
}

function readAutonomyBase(realRoot, baseRef, mainSchema, env, policyInfo, rollbackInfo) {
  if (typeof baseRef !== 'string' || !baseRef || baseRef.includes('\0')) return null;
  const read = (...args) => {
    const result = execGitRaw(realRoot, [
      '--no-replace-objects', '--literal-pathspecs', '-c', 'core.warnAmbiguousRefs=true', ...args,
    ], env, args[0] === 'cat-file');
    if (!result.ok || (args[0] === 'rev-parse' && /ambiguous/i.test(result.stderr))) return null;
    return result.stdout;
  };
  const commit = stripTrailingNewline(read('rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`));
  if (!/^[0-9a-f]{40}$/.test(commit)) return null;
  const entry = file => read('ls-tree', '-z', commit, '--', file);
  const blob = file => {
    const match = /^(?:100644|100755) blob ([0-9a-f]{40})\t([^\0]+)\0$/.exec(entry(file));
    return match?.[2] === file ? read('cat-file', 'blob', match[1]) : null;
  };
  try {
    const raw = blob('.ofidd/config.json');
    if (!raw) return null;
    const config = JSON.parse(raw);
    if (!validateProjectConfig(config, mainSchema).valid) return null;
    for (const [key, fallback, candidate] of [
      ['changeTieringPolicyFile', DEFAULT_POLICY, policyInfo],
      ['rollbackCheckScript', DEFAULT_ROLLBACK_CHECK, rollbackInfo],
    ]) {
      const file = config[key] ?? fallback;
      if (file !== (candidate.path ?? fallback)) return null;
      if (candidate.status === 'none') {
        if (config[key] !== undefined || entry(file) !== '' || inspectExistingTarget(realRoot, file).state !== 'missing') return null;
        // A symlink or non-directory ancestor can hide a missing default from ls-tree.
        const parent = entry(path.posix.dirname(file));
        if (parent !== '' && !parent?.startsWith('040000 tree ')) return null;
        continue;
      }
      const expected = blob(file);
      const target = inspectExistingTarget(realRoot, file);
      if (!expected || target.state !== 'file') return null;
      const flag = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
      if (!expected.equals(fs.readFileSync(target.absTarget, { flag }))) return null;
    }
    return config;
  } catch {
    return null;
  }
}

function inspectRegularFilesInDir(dirPath) {
  let st;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'empty';
    if (isAccessDeniedError(err)) return 'blocked';
    return 'unreadable';
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'unreadable';

  let names;
  try {
    names = fs.readdirSync(dirPath);
  } catch (err) {
    return isAccessDeniedError(err) ? 'blocked' : 'unreadable';
  }
  let hasPresent = false;
  let sawIncomplete = null;
  for (const name of names) {
    const childPath = path.join(dirPath, name);
    let childSt;
    try {
      childSt = fs.lstatSync(childPath);
    } catch (err) {
      sawIncomplete = sawIncomplete === 'blocked' || isAccessDeniedError(err) ? 'blocked' : 'unreadable';
      continue;
    }
    if (childSt.isSymbolicLink()) continue;
    if (childSt.isFile()) {
      hasPresent = true;
      continue;
    }
    if (childSt.isDirectory()) {
      const sub = inspectRegularFilesInDir(childPath);
      if (sub === 'present') hasPresent = true;
      else if (sub === 'blocked') sawIncomplete = 'blocked';
      else if (sub === 'unreadable' && sawIncomplete !== 'blocked') sawIncomplete = 'unreadable';
    }
  }
  if (sawIncomplete) return sawIncomplete;
  return hasPresent ? 'present' : 'empty';
}

function inspectExternalPrepDrafts(extPaths) {
  let hasPresent = false;
  let sawBlocked = false;
  let sawUnreadable = false;

  const recordState = (state) => {
    if (state === 'blocked') sawBlocked = true;
    else if (state === 'unreadable') sawUnreadable = true;
    else if (state === 'present') hasPresent = true;
  };

  // Covers primary prep/ and any legacy prep/<old-key>/ subdirectories.
  recordState(inspectRegularFilesInDir(extPaths.rootPrepDir));

  let wtSt;
  try {
    wtSt = fs.lstatSync(extPaths.worktreesDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      wtSt = null;
    } else if (isAccessDeniedError(err)) {
      sawBlocked = true;
      wtSt = null;
    } else {
      sawUnreadable = true;
      wtSt = null;
    }
  }

  if (wtSt) {
    if (wtSt.isSymbolicLink() || !wtSt.isDirectory()) {
      sawUnreadable = true;
    } else {
      let names;
      try {
        names = fs.readdirSync(extPaths.worktreesDir);
      } catch (err) {
        if (isAccessDeniedError(err)) sawBlocked = true;
        else sawUnreadable = true;
        names = [];
      }
      for (const name of names) {
        const entryPath = path.join(extPaths.worktreesDir, name);
        let entrySt;
        try {
          entrySt = fs.lstatSync(entryPath);
        } catch (err) {
          if (err && err.code === 'ENOENT') continue;
          if (isAccessDeniedError(err)) sawBlocked = true;
          else sawUnreadable = true;
          continue;
        }
        if (entrySt.isSymbolicLink() || !entrySt.isDirectory()) continue;
        // Scan only each linked worktree's prep/ directory; ignore runtime/.
        recordState(inspectRegularFilesInDir(path.join(entryPath, 'prep')));
      }
    }
  }

  if (sawBlocked) return 'blocked';
  if (sawUnreadable) return 'unreadable';
  return hasPresent ? 'present' : 'empty';
}

function hasExistingExternalArtifact(extPaths, extSafety) {
  // Distinguish an actually-present unsafe binding (e.g., symlinked externalDir, prep/, or runtime/)
  // from an uninitialized repo whose non-existent default root happens to sit under a volatile dir.
  if (extSafety.symlinkPath) {
    if (isSameOrInside(extSafety.symlinkPath, extPaths.externalDir)) return true;
  }
  try {
    fs.lstatSync(extPaths.externalDir);
    return true;
  } catch (err) {
    if (isAccessDeniedError(err)) return true;
    return false;
  }
}

function isSameNormalizedAsHead(gitInfo, relPath, content, env = process.env) {
  if (!gitInfo.isGitRepo || !gitInfo.hasHead) return false;
  const headContent = readFileOnHead(gitInfo, relPath, env);
  if (headContent === null) return false;
  return computeNormalizedSha256(headContent) === computeNormalizedSha256(content);
}

const OFIDD_GITIGNORE_RE = /(?:^|\/)(?:\.ofidd|ofidd\.json|ofidd\.local\.json|ofidd\.external\.json)(?:$|\/)/i;

function hasOfiddGitignoreRules(rules) {
  return rules.some(r => !r.negated && OFIDD_GITIGNORE_RE.test(r.raw));
}

export function scanFootprintLeaks(
  realRoot,
  {
    templatesDir = DEFAULT_TEMPLATES_DIR,
    entrypoint = 'AGENTS.md',
    gitInfo = null,
    env = process.env,
  } = {},
) {
  const leaks = [];
  const info = gitInfo ?? detectRepoIdentity(realRoot, { env });

  // 1. In-repo .ofidd directory (or symlink/file at .ofidd)
  try {
    fs.lstatSync(path.join(realRoot, '.ofidd'));
    leaks.push({
      kind: 'ofidd_dir',
      path: '.ofidd',
      detail: 'In-repo ".ofidd" path must not exist in target repository in external mode',
    });
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      leaks.push({
        kind: 'ofidd_dir_scan_incomplete',
        path: '.ofidd',
        detail: `Could not inspect .ofidd during footprint scan: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 2. Legacy/misplaced OFIDD config files in target repository root (skip untouched upstream files matching HEAD)
  for (const [relPath, kind, detail] of [
    ['ofidd.json', 'project_config', 'In-repo ofidd.json must not exist in target repository'],
    ['ofidd.local.json', 'local_config', 'In-repo ofidd.local.json must not exist in target repository'],
    ['ofidd.external.json', 'external_config', 'External binding config must reside outside the target repository'],
  ]) {
    const inspected = safeInspectExistingTarget(realRoot, relPath);
    if (inspected.state === 'missing') continue;
    if (inspected.state === 'unreadable') {
      leaks.push({
        kind: `${kind}_scan_incomplete`,
        path: relPath,
        detail: `Could not inspect ${relPath} during footprint scan`,
      });
      continue;
    }
    if (inspected.state === 'file') {
      try {
        const content = readFileNoFollowVerified(realRoot, relPath);
        if (isSameNormalizedAsHead(info, relPath, content, env)) continue;
      } catch (err) {
        leaks.push({
          kind: `${kind}_scan_incomplete`,
          path: relPath,
          detail: `Could not inspect ${relPath} during footprint scan: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
    }
    leaks.push({ kind, path: relPath, detail });
  }

  // 3. Entrypoint OFIDD pointer (skip untouched upstream file matching HEAD; flag inaccessible targets)
  const epInspected = safeInspectExistingTarget(realRoot, entrypoint);
  if (epInspected.state === 'unreadable') {
    leaks.push({
      kind: 'entrypoint_scan_incomplete',
      path: entrypoint,
      detail: `Could not inspect ${entrypoint} during footprint scan`,
    });
  } else if (epInspected.state === 'file') {
    try {
      const epContent = readFileNoFollowVerified(realRoot, entrypoint);
      if (/\bofidd\b/i.test(epContent) && !isSameNormalizedAsHead(info, entrypoint, epContent, env)) {
        leaks.push({
          kind: 'entrypoint_pointer',
          path: entrypoint,
          detail: `OFIDD pointer found in ${entrypoint}`,
        });
      }
    } catch (err) {
      leaks.push({
        kind: 'entrypoint_scan_incomplete',
        path: entrypoint,
        detail: `Could not inspect ${entrypoint}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 4. .gitignore OFIDD entries (skip untouched upstream file matching HEAD; flag incomplete scans)
  const igInspected = safeInspectExistingTarget(realRoot, '.gitignore');
  if (igInspected.state === 'unreadable') {
    leaks.push({
      kind: 'gitignore_scan_incomplete',
      path: '.gitignore',
      detail: 'Could not inspect .gitignore during footprint scan',
    });
  } else if (igInspected.state === 'file') {
    try {
      const igContent = readFileNoFollowVerified(realRoot, '.gitignore');
      if (!isSameNormalizedAsHead(info, '.gitignore', igContent, env)) {
        const igRules = parseGitignoreRules(igContent);
        if (hasOfiddGitignoreRules(igRules)) {
          leaks.push({
            kind: 'gitignore',
            path: '.gitignore',
            detail: 'OFIDD entries found in .gitignore',
          });
        }
      }
    } catch (err) {
      leaks.push({
        kind: 'gitignore_scan_incomplete',
        path: '.gitignore',
        detail: `Could not parse .gitignore during footprint scan: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 5. .git/info/exclude OFIDD entries (resolved via gitCommonDir for linked worktrees; flag incomplete scans)
  if (info.isGitRepo && info.gitCommonDir) {
    const excludeAbs = path.join(info.gitCommonDir, 'info', 'exclude');
    let excludePresent = false;
    try {
      const st = fs.lstatSync(excludeAbs);
      excludePresent = true;
      if (st.isFile() && !st.isSymbolicLink()) {
        const realInfoDir = fs.realpathSync(path.join(info.gitCommonDir, 'info'));
        const exContent = readFileNoFollowVerified(realInfoDir, 'exclude');
        const exRules = parseGitignoreRules(exContent);
        if (hasOfiddGitignoreRules(exRules)) {
          leaks.push({
            kind: 'git_exclude',
            path: '.git/info/exclude',
            detail: 'OFIDD entries found in .git/info/exclude',
          });
        }
      } else {
        leaks.push({
          kind: 'git_exclude_scan_incomplete',
          path: '.git/info/exclude',
          detail: '.git/info/exclude is not a regular non-symlink file',
        });
      }
    } catch (err) {
      if (excludePresent || (err && err.code !== 'ENOENT')) {
        leaks.push({
          kind: 'git_exclude_scan_incomplete',
          path: '.git/info/exclude',
          detail: `Could not parse .git/info/exclude during footprint scan: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  } else if (info.gitError) {
    leaks.push({
      kind: 'git_exclude_scan_incomplete',
      path: '.git/info/exclude',
      detail: `Could not inspect .git/info/exclude because Git repository discovery failed: ${info.gitError}`,
    });
  }

  // 6. Copied OFIDD templates (.github/ and .gitlab/) — skip untouched upstream files matching HEAD
  for (const host of VALID_HOSTS) {
    const manifest = buildManifest(host, templatesDir);
    for (const [relPath, expectedDigest] of Object.entries(manifest.templates)) {
      const inspected = safeInspectExistingTarget(realRoot, relPath);
      if (inspected.state === 'unreadable') {
        leaks.push({
          kind: 'template_scan_incomplete',
          path: relPath,
          detail: `Could not inspect ${relPath} during footprint scan`,
        });
        continue;
      }
      if (inspected.state !== 'file') continue;
      let content;
      try {
        content = readFileNoFollowVerified(realRoot, relPath);
      } catch (err) {
        leaks.push({
          kind: 'template_scan_incomplete',
          path: relPath,
          detail: `Could not inspect ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
      if (isSameNormalizedAsHead(info, relPath, content, env)) continue;
      if (
        computeNormalizedSha256(content) === expectedDigest ||
        /\bOFIDD\b|Commit-Locked Source Anchor/i.test(content)
      ) {
        leaks.push({
          kind: 'template',
          path: relPath,
          detail: `OFIDD template artifact detected at ${relPath}`,
        });
      }
    }
  }

  return leaks.sort((a, b) => a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind));
}

function resolveEffectiveExternalConfig(
  extConfig,
  gitInfo,
  extPaths,
  extRulesFileInfo,
  extRollbackCheckScriptInfo,
  extPolicyInfo,
  globalRulesFileInfo,
  extLocalRulesFileInfo,
) {
  return {
    version: extConfig.version,
    ref: extConfig.ref,
    repoId: extConfig.repoId,
    host: extConfig.host ?? gitInfo.inferredHost ?? null,
    tracker: resolveTracker(extConfig.tracker),
    autonomy: resolveAutonomy(extConfig.autonomy),
    prepDir: extPaths.prepDir,
    alignmentDir: extPaths.alignmentDir,
    runtimeDir: extPaths.runtimeDir,
    skills: isPlainObject(extConfig.skills) ? { ...extConfig.skills } : {},
    rulesFile: extRulesFileInfo.status === 'ok' ? extRulesFileInfo.path : null,
    globalRulesFile: globalRulesFileInfo.status === 'ok' ? globalRulesFileInfo.path : null,
    localRulesFile: extLocalRulesFileInfo.status === 'ok' ? extLocalRulesFileInfo.path : null,
    changeTieringPolicyFile: extPolicyInfo.status === 'ok' ? extPolicyInfo.path : null,
    rollbackCheckScript: extRollbackCheckScriptInfo.status === 'ok' ? extRollbackCheckScriptInfo.path : null,
  };
}

function projectExternalLocalFromGlobal(globalInfo, extDir, extConfigInfo, repoId) {
  const none = { path: null, source: 'none', status: 'none' };
  const isMismatched = extConfigInfo.status === 'valid' && extConfigInfo.value.repoId !== repoId;
  if (isMismatched) return none;
  const { rulesFile, rollbackCheckScript } = extConfigInfo.status === 'valid' ? extConfigInfo.value : {};
  const forbiddenPaths = [
    'config.json',
    DEFAULT_EXTERNAL_RULES_FILE,
    rulesFile,
    DEFAULT_EXTERNAL_ROLLBACK_CHECK,
    rollbackCheckScript,
  ].filter(Boolean);
  if (forbiddenPaths.some(p => sameExternalRelPath(extDir, DEFAULT_EXTERNAL_LOCAL_RULES_FILE, p))) {
    return {
      path: DEFAULT_EXTERNAL_LOCAL_RULES_FILE,
      source: 'auto',
      status: 'unsafe',
      targetState: 'collision',
      symlinkPath: null,
    };
  }
  if (!globalInfo || globalInfo.status === 'none') return none;
  if (globalInfo.status === 'ok') {
    return { path: DEFAULT_EXTERNAL_LOCAL_RULES_FILE, source: 'auto', status: 'ok' };
  }
  if (globalInfo.status === 'sandbox_blocked') {
    return {
      path: DEFAULT_EXTERNAL_LOCAL_RULES_FILE,
      source: 'auto',
      status: 'sandbox_blocked',
      targetState: 'sandbox_blocked',
      symlinkPath: null,
    };
  }
  return {
    path: DEFAULT_EXTERNAL_LOCAL_RULES_FILE,
    source: 'auto',
    status: 'unsafe',
    targetState: globalInfo.targetState ?? 'unreadable',
    symlinkPath: globalInfo.symlinkPath ? DEFAULT_EXTERNAL_LOCAL_RULES_FILE : null,
  };
}

function inspectExternalOptionalFiles(
  extDir,
  extConfigInfo,
  repoId,
  policySchema,
  { preinspectedLocalRulesFile, forbiddenCanonicalPaths = [] } = {},
) {
  const none = { path: null, source: 'none', status: 'none' };
  const isMismatched = extConfigInfo.status === 'valid' && extConfigInfo.value.repoId !== repoId;
  if (isMismatched) {
    return { extRulesFileInfo: none, extLocalRulesFileInfo: none, extRollbackCheckScriptInfo: none, extPolicyInfo: none };
  }
  const { rulesFile, rollbackCheckScript } = extConfigInfo.status === 'valid' ? extConfigInfo.value : {};
  const extPolicyInfo = inspectPolicy(extDir, inspectOptionalExternalFile(
    extDir, extConfigInfo.value?.changeTieringPolicyFile, POLICY_NAME, {
      forbiddenPaths: ['config.json', DEFAULT_EXTERNAL_RULES_FILE, rulesFile, DEFAULT_EXTERNAL_LOCAL_RULES_FILE,
        DEFAULT_EXTERNAL_ROLLBACK_CHECK, rollbackCheckScript].filter(Boolean),
      forbiddenCanonicalPaths,
    },
  ), policySchema);
  const extRulesFileInfo = inspectOptionalExternalFile(extDir, rulesFile, DEFAULT_EXTERNAL_RULES_FILE, {
    forbiddenPaths: ['config.json', DEFAULT_EXTERNAL_LOCAL_RULES_FILE, DEFAULT_EXTERNAL_ROLLBACK_CHECK, rollbackCheckScript].filter(Boolean),
    forbiddenCanonicalPaths,
  });
  const extLocalRulesFileInfo =
    preinspectedLocalRulesFile !== undefined
      ? preinspectedLocalRulesFile
      : inspectOptionalExternalFile(extDir, undefined, DEFAULT_EXTERNAL_LOCAL_RULES_FILE, {
          forbiddenPaths: ['config.json', DEFAULT_EXTERNAL_RULES_FILE, rulesFile, DEFAULT_EXTERNAL_ROLLBACK_CHECK, rollbackCheckScript].filter(Boolean),
        });
  const extRollbackCheckScriptInfo = inspectOptionalExternalFile(extDir, rollbackCheckScript, DEFAULT_EXTERNAL_ROLLBACK_CHECK, {
    forbiddenPaths: ['config.json', DEFAULT_EXTERNAL_RULES_FILE, rulesFile, DEFAULT_EXTERNAL_LOCAL_RULES_FILE].filter(Boolean),
    forbiddenCanonicalPaths,
  });
  return { extRulesFileInfo, extLocalRulesFileInfo, extRollbackCheckScriptInfo, extPolicyInfo };
}

export function inspectSetup(
  repoDir,
  {
    targetRef,
    baseRef,
    templatesDir = DEFAULT_TEMPLATES_DIR,
    recordedTemplatesDir,
    entrypoint = 'AGENTS.md',
    inRepo = false,
    external = false,
    externalDir,
    remote,
    env = process.env,
    homeDir = os.homedir(),
  } = {},
) {
  if (inRepo && external) {
    throw new Error('--in-repo and --external are mutually exclusive');
  }

  const realRoot = assertValidOutDir(repoDir);
  const { mainSchema, localSchema, externalSchema, policySchema } = loadProjectSchemas(templatesDir);

  const entrypointValidation = validateAgainstSchema(entrypoint, mainSchema.$defs.repoRelPath, mainSchema, 'entrypoint');
  if (!entrypointValidation.valid) {
    throw new Error(`Invalid entrypoint path: ${entrypointValidation.errors.join('; ')}`);
  }

  if (targetRef !== undefined) {
    const refValidation = validateAgainstSchema(targetRef, mainSchema.properties.ref, mainSchema, 'targetRef');
    if (!refValidation.valid) {
      throw new Error(`Invalid targetRef: ${refValidation.errors.join('; ')}`);
    }
  }

  const caseInsensitive = detectCaseInsensitive(realRoot, env);
  const explicitExternal = Boolean(external) || externalDir !== undefined;
  let globalRootInfo = null;
  let globalRootError = null;
  try {
    globalRootInfo = resolveExternalRoot({ env, homeDir });
  } catch (err) {
    globalRootError = err instanceof Error ? err.message : String(err);
  }
  const externalRootUnavailable = Boolean(globalRootError && externalDir === undefined);
  const resolvedRootInfo = externalDir === undefined ? globalRootInfo : null;
  const gitInfo = detectRepoIdentity(realRoot, {
    remoteName: remote,
    externalRoot: resolvedRootInfo?.externalRoot,
    externalDir,
    skipExternalRootProbe: externalRootUnavailable,
    env,
    homeDir,
  });

  const hasBrokenGitRepo = Boolean(gitInfo.gitError);

  let extPaths;
  let baseExtSafety;
  let extSafety;
  if (hasBrokenGitRepo) {
    if (externalDir !== undefined) {
      const resolvedExplicitDir = path.resolve(expandHomePath(externalDir, homeDir));
      extPaths = {
        source: 'cli',
        externalRoot: null,
        repoKey: null,
        isLinkedWorktree: false,
        worktreeKey: null,
        externalDir: resolvedExplicitDir,
        worktreesDir: null,
        worktreeDir: null,
        configPath: path.join(resolvedExplicitDir, 'config.json'),
        rootPrepDir: null,
        rootRuntimeDir: null,
        prepDir: null,
        alignmentDir: null,
        runtimeDir: null,
      };
      baseExtSafety = validateExternalDirSafety(resolvedExplicitDir, gitInfo, env);
      if (baseExtSafety.safe) {
        try {
          fs.readdirSync(resolvedExplicitDir);
          const explicitCfgPath = path.join(resolvedExplicitDir, 'config.json');
          try {
            const cfgSt = fs.lstatSync(explicitCfgPath);
            if (cfgSt.isFile() && !cfgSt.isSymbolicLink()) {
              const fd = fs.openSync(explicitCfgPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
              fs.closeSync(fd);
            }
          } catch (cfgErr) {
            if (isAccessDeniedError(cfgErr)) throw cfgErr;
          }
        } catch (err) {
          if (isAccessDeniedError(err)) {
            baseExtSafety = {
              safe: false,
              sandboxBlocked: true,
              reason: 'sandbox_read_blocked',
              error: `Permission denied accessing external directory "${resolvedExplicitDir}": ${err.message}`,
            };
          }
        }
      }
      extSafety = baseExtSafety;
    } else {
      extPaths = {
        source: resolvedRootInfo?.source ?? (externalRootUnavailable ? 'env_ofidd_home' : null),
        externalRoot: resolvedRootInfo?.externalRoot ?? null,
        repoKey: null,
        isLinkedWorktree: false,
        worktreeKey: null,
        externalDir: null,
        worktreesDir: null,
        worktreeDir: null,
        configPath: null,
        rootPrepDir: null,
        rootRuntimeDir: null,
        prepDir: null,
        alignmentDir: null,
        runtimeDir: null,
      };
      baseExtSafety = {
        safe: false,
        sandboxBlocked: Boolean(gitInfo.gitBlocked),
        reason: gitInfo.gitBlocked ? 'sandbox_read_blocked' : 'broken_git_repo',
        error: gitInfo.gitError,
      };
      extSafety = baseExtSafety;
    }
  } else if (externalRootUnavailable) {
    extPaths = {
      source: 'env_ofidd_home',
      externalRoot: null,
      repoKey: deriveRepoKey(gitInfo.repoId),
      isLinkedWorktree: Boolean(gitInfo.isLinkedWorktree),
      worktreeKey: gitInfo.isLinkedWorktree ? deriveWorktreeKey(gitInfo.gitTop ?? gitInfo.repoId) : null,
      externalDir: null,
      worktreesDir: null,
      worktreeDir: null,
      configPath: null,
      rootPrepDir: null,
      rootRuntimeDir: null,
      prepDir: null,
      alignmentDir: null,
      runtimeDir: null,
    };
    baseExtSafety = { safe: false, sandboxBlocked: false, reason: 'invalid_external_root', error: globalRootError };
    extSafety = baseExtSafety;
  } else {
    extPaths = resolveExternalPaths({
      repoId: gitInfo.repoId,
      worktreePath: gitInfo.gitTop,
      isLinkedWorktree: gitInfo.isLinkedWorktree,
      externalDir,
      env,
      homeDir,
    });

    // Probe external safety & binding read-only. Whenever the base external dir itself is safe,
    // still read config.json so inspectExternalPrepDrafts detects child EACCES (blocked > broken).
    baseExtSafety = validateExternalDirSafety(extPaths.externalDir, gitInfo, env);
    const extChildDirs = [...new Set([
      extPaths.rootPrepDir,
      extPaths.rootRuntimeDir,
      extPaths.worktreesDir,
      extPaths.worktreeDir,
      extPaths.prepDir,
      extPaths.runtimeDir,
    ].filter(Boolean))];
    extSafety = validateExternalDirSafety(
      extPaths.externalDir,
      gitInfo,
      env,
      extChildDirs,
    );
  }
  const canInspectExtConfig = !hasBrokenGitRepo && !externalRootUnavailable && baseExtSafety.safe;
  const extConfigInfo = hasBrokenGitRepo
    ? { status: 'uninspected', path: extPaths.configPath, valid: false, value: null, errors: [gitInfo.gitError] }
    : canInspectExtConfig
      ? inspectExternalConfigFile(extPaths.externalDir, extPaths.configPath, externalSchema)
      : {
          status: extSafety.sandboxBlocked ? 'sandbox_blocked' : 'unsafe',
          path: extPaths.configPath,
          valid: false,
          value: null,
          errors: [extSafety.error],
        };

  const extSandboxBlocked = Boolean(
    hasBrokenGitRepo
      ? gitInfo.gitBlocked || (externalDir !== undefined && extSafety.sandboxBlocked)
      : extSafety.sandboxBlocked || extConfigInfo.status === 'sandbox_blocked' || gitInfo.probeSandboxBlocked,
  );
  const hasUnsafeExistingExternalBinding =
    !hasBrokenGitRepo && !externalRootUnavailable && !extSafety.safe && !extSandboxBlocked && hasExistingExternalArtifact(extPaths, extSafety);
  const hasMultipleExistingExternalBindings = Boolean(
    !hasBrokenGitRepo &&
      gitInfo.remoteAmbiguous &&
      Array.isArray(gitInfo.ambiguousBoundRepoIds) &&
      gitInfo.ambiguousBoundRepoIds.length > 1,
  );
  const hasExistingExternalBinding =
    !hasBrokenGitRepo &&
    (extConfigInfo.status === 'valid' ||
      extConfigInfo.status === 'invalid_json' ||
      extConfigInfo.status === 'schema_invalid' ||
      (extSafety.safe && extConfigInfo.status === 'unsafe') ||
      hasUnsafeExistingExternalBinding ||
      hasMultipleExistingExternalBindings);
  const externalRequestedOrFound = !inRepo && (explicitExternal || hasExistingExternalBinding || (!hasBrokenGitRepo && extSandboxBlocked));

  // Always inspect in-repo setup surface first (built-in-first precedence)
  const mainInfo = inspectConfigFile(realRoot, '.ofidd/config.json', mainSchema);
  const entrypointKey = normalizeCollisionKey(entrypoint, caseInsensitive);
  const entrypointInfo = [DEFAULT_RULES_FILE, DEFAULT_LOCAL_RULES_FILE, DEFAULT_ROLLBACK_CHECK, DEFAULT_POLICY].some(
    p => normalizeCollisionKey(p, caseInsensitive) === entrypointKey,
  )
    ? { path: entrypoint, status: 'unsafe', targetState: 'collision', symlinkPath: null, hasPointer: false }
    : inspectEntrypointFile(realRoot, entrypoint);

  const ofiddGitignoreInfo = inspectOfiddGitignore(realRoot, { caseInsensitive });
  const rootGitignoreInfo = inspectRootGitignore(realRoot, { caseInsensitive });
  const publicOfiddGitignore = {
    status: ofiddGitignoreInfo.status,
    path: ofiddGitignoreInfo.path,
    ...(ofiddGitignoreInfo.targetState ? { targetState: ofiddGitignoreInfo.targetState } : {}),
    ...(ofiddGitignoreInfo.symlinkPath ? { symlinkPath: ofiddGitignoreInfo.symlinkPath } : {}),
    coversLocalOverrides: ofiddGitignoreInfo.coversLocalOverrides,
    coversPrepDir: ofiddGitignoreInfo.coversPrepDir,
    coversRuntimeDir: ofiddGitignoreInfo.coversRuntimeDir,
    ignoresTrackedFiles: ofiddGitignoreInfo.ignoresTrackedFiles,
    missingEntries: ofiddGitignoreInfo.missingEntries,
  };
  const publicRootGitignore = {
    status: rootGitignoreInfo.status,
    path: rootGitignoreInfo.path,
    ...(rootGitignoreInfo.targetState ? { targetState: rootGitignoreInfo.targetState } : {}),
    ...(rootGitignoreInfo.symlinkPath ? { symlinkPath: rootGitignoreInfo.symlinkPath } : {}),
    ignoresOfiddTracked: rootGitignoreInfo.ignoresOfiddTracked,
  };

  // Determine whether target repo has a built-in in-repo OFIDD setup.
  // Always collect committed HEAD (or staged unborn) evidence on Git repos so --in-repo never skips
  // repair of a deleted tracked setup, and external mode still catches newly written/staged local leaks.
  let hasBuiltInSetup = false;
  const builtInSignals = [];
  if (gitInfo.isGitRepo) {
    if (gitInfo.hasHead) {
      if (isFileCommittedOnHead(gitInfo, '.ofidd/config.json', env)) builtInSignals.push('HEAD:.ofidd/config.json');
      if (isFileCommittedOnHead(gitInfo, '.ofidd/.gitignore', env)) builtInSignals.push('HEAD:.ofidd/.gitignore');
      const headEntrypoint = readFileOnHead(gitInfo, entrypoint, env);
      if (headEntrypoint !== null && /\bofidd\b/i.test(headEntrypoint)) builtInSignals.push(`HEAD:${entrypoint}`);
    } else {
      if (execGit(gitInfo.gitTop, ['cat-file', '-t', ':.ofidd/config.json'], env)?.trim() === 'blob') {
        builtInSignals.push(':.ofidd/config.json');
      }
      if (execGit(gitInfo.gitTop, ['cat-file', '-t', ':.ofidd/.gitignore'], env)?.trim() === 'blob') {
        builtInSignals.push(':.ofidd/.gitignore');
      }
      const stagedEpBlob = execGit(gitInfo.gitTop, ['cat-file', 'blob', `:${entrypoint}`], env);
      if (stagedEpBlob !== null && /\bofidd\b/i.test(stagedEpBlob)) builtInSignals.push(`:${entrypoint}`);
    }
  }
  if (!inRepo && externalRequestedOrFound && gitInfo.isGitRepo) {
    hasBuiltInSetup = builtInSignals.length > 0;
  } else {
    hasBuiltInSetup = mainInfo.status !== 'missing' || entrypointInfo.hasPointer || builtInSignals.length > 0;
  }

  const matchingExternalBinding = Boolean(
    canInspectExtConfig &&
      !hasMultipleExistingExternalBindings &&
      extConfigInfo.status === 'valid' &&
      extConfigInfo.value.repoId === gitInfo.repoId,
  );
  const prepDraftsState = matchingExternalBinding ? inspectExternalPrepDrafts(extPaths) : 'none';
  const hasExternalPrepDrafts =
    prepDraftsState === 'present' ? true : prepDraftsState === 'empty' || prepDraftsState === 'none' ? false : null;
  const isExternalMode = !inRepo && !hasBuiltInSetup && externalRequestedOrFound;
  const localFileOptions = { rootGitignoreInfo, ofiddGitignoreInfo, caseInsensitive, env, gitInfo };
  const localInfo = inspectLocalConfig(realRoot, localSchema,
    isExternalMode ? null : { ...localFileOptions, requireIgnored: hasBuiltInSetup });
  const globalDirCheck = globalRootInfo ? checkDirComponentsSafety(globalRootInfo.externalRoot) : null;
  const externalDirCoincidesWithGlobalRoot = Boolean(
    globalRootInfo &&
      baseExtSafety.safe &&
      globalDirCheck?.safe &&
      sameCanonicalPath(extPaths.externalDir, globalRootInfo.externalRoot),
  );
  const shouldInspectExtOptionalFiles =
    canInspectExtConfig && !hasMultipleExistingExternalBindings && (isExternalMode || matchingExternalBinding);
  const noneFile = { path: null, source: 'none', status: 'none' };

  let globalRulesFileInfo;
  let extOptionalFiles;
  if (isExternalMode) {
    extOptionalFiles = shouldInspectExtOptionalFiles
      ? inspectExternalOptionalFiles(extPaths.externalDir, extConfigInfo, gitInfo.repoId, policySchema)
      : { extRulesFileInfo: noneFile, extLocalRulesFileInfo: noneFile, extRollbackCheckScriptInfo: noneFile, extPolicyInfo: noneFile };
    const extLocalOwnsCoincident = Boolean(
      externalDirCoincidesWithGlobalRoot &&
        shouldInspectExtOptionalFiles &&
        !(extConfigInfo.status === 'valid' && extConfigInfo.value.repoId !== gitInfo.repoId),
    );
    if (extLocalOwnsCoincident) {
      globalRulesFileInfo = { path: null, source: 'none', status: 'none' };
    } else if (globalRootError) {
      globalRulesFileInfo = { path: null, source: 'auto', status: 'unsafe', targetState: 'invalid_external_root', symlinkPath: null };
    } else {
      const candidateGlobalPath =
        globalDirCheck?.safe && baseExtSafety.safe
          ? path.join(globalRootInfo.externalRoot, DEFAULT_EXTERNAL_LOCAL_RULES_FILE)
          : null;
      const rulesCollidesGlobal = Boolean(
        candidateGlobalPath &&
          extOptionalFiles.extRulesFileInfo.status === 'ok' &&
          sameCanonicalPath(candidateGlobalPath, path.join(extPaths.externalDir, extOptionalFiles.extRulesFileInfo.path)),
      );
      const rollbackCollidesGlobal = Boolean(
        candidateGlobalPath &&
          extOptionalFiles.extRollbackCheckScriptInfo.status === 'ok' &&
          sameCanonicalPath(
            candidateGlobalPath,
            path.join(extPaths.externalDir, extOptionalFiles.extRollbackCheckScriptInfo.path),
          ),
      );
      if (rulesCollidesGlobal || rollbackCollidesGlobal) {
        let resolvedGlobalPath = candidateGlobalPath;
        try {
          resolvedGlobalPath = path.join(fs.realpathSync(globalDirCheck.normalizedTarget), DEFAULT_EXTERNAL_LOCAL_RULES_FILE);
        } catch {
          // keep candidateGlobalPath
        }
        globalRulesFileInfo = { path: resolvedGlobalPath, source: 'auto', status: 'unsafe', targetState: 'collision', symlinkPath: null };
        if (rulesCollidesGlobal) {
          extOptionalFiles.extRulesFileInfo = {
            path: extOptionalFiles.extRulesFileInfo.path,
            source: extOptionalFiles.extRulesFileInfo.source,
            status: 'unsafe',
            targetState: 'collision',
            symlinkPath: null,
          };
        }
        if (rollbackCollidesGlobal) {
          extOptionalFiles.extRollbackCheckScriptInfo = {
            path: extOptionalFiles.extRollbackCheckScriptInfo.path,
            source: extOptionalFiles.extRollbackCheckScriptInfo.source,
            status: 'unsafe',
            targetState: 'collision',
            symlinkPath: null,
          };
        }
      } else {
        globalRulesFileInfo = inspectGlobalRulesFile(globalRootInfo.externalRoot, gitInfo, globalDirCheck);
      }
    }
  } else {
    globalRulesFileInfo = globalRootError
      ? { path: null, source: 'auto', status: 'unsafe', targetState: 'invalid_external_root', symlinkPath: null }
      : inspectGlobalRulesFile(globalRootInfo.externalRoot, gitInfo, globalDirCheck);
    const preinspectedLocalRulesFile = externalDirCoincidesWithGlobalRoot
      ? projectExternalLocalFromGlobal(globalRulesFileInfo, extPaths.externalDir, extConfigInfo, gitInfo.repoId)
      : undefined;
    const forbiddenCanonicalPaths =
      globalRulesFileInfo.status === 'ok' && baseExtSafety.safe ? [globalRulesFileInfo.path] : [];
    extOptionalFiles = shouldInspectExtOptionalFiles
      ? inspectExternalOptionalFiles(extPaths.externalDir, extConfigInfo, gitInfo.repoId, policySchema, {
          preinspectedLocalRulesFile,
          forbiddenCanonicalPaths,
        })
      : { extRulesFileInfo: noneFile, extLocalRulesFileInfo: noneFile, extRollbackCheckScriptInfo: noneFile, extPolicyInfo: noneFile };
  }

  const publicExternalMeta = {
    source: extPaths.source,
    repoId: gitInfo.repoId,
    repoKey: extPaths.repoKey,
    isLinkedWorktree: extPaths.isLinkedWorktree,
    worktreeKey: extPaths.worktreeKey,
    externalDir: extPaths.externalDir,
    worktreesDir: extPaths.worktreesDir,
    worktreeDir: extPaths.worktreeDir,
    configPath: extPaths.configPath,
    prepDir: extPaths.prepDir,
    alignmentDir: extPaths.alignmentDir,
    runtimeDir: extPaths.runtimeDir,
    remoteAmbiguous: gitInfo.remoteAmbiguous,
    ambiguousBoundRepoIds: gitInfo.ambiguousBoundRepoIds ?? [],
    candidateRepoIds: gitInfo.candidateRepoIds,
    probeSandboxBlocked: Boolean(gitInfo.probeSandboxBlocked),
    hasExistingBinding: hasExistingExternalBinding,
    bindingPresent: matchingExternalBinding,
    prepDraftsState,
    hasPrepDrafts: hasExternalPrepDrafts,
    rulesFile: extOptionalFiles.extRulesFileInfo,
    localRulesFile: extOptionalFiles.extLocalRulesFileInfo,
    rollbackCheckScript: extOptionalFiles.extRollbackCheckScriptInfo,
    changeTieringPolicyFile: extOptionalFiles.extPolicyInfo,
    config: extConfigInfo,
    safety: {
      safe: extSafety.safe,
      sandboxBlocked: extSafety.sandboxBlocked,
      reason: extSafety.reason,
      ...(extSafety.symlinkPath ? { symlinkPath: extSafety.symlinkPath } : {}),
      ...(extSafety.error ? { error: extSafety.error } : {}),
    },
  };

  // External harness mode branch (only when --in-repo is not requested and no built-in in-repo setup exists)
  if (isExternalMode) {
    const footprintLeaks = scanFootprintLeaks(realRoot, { templatesDir, entrypoint, gitInfo, env });
    let { extRulesFileInfo, extLocalRulesFileInfo, extRollbackCheckScriptInfo, extPolicyInfo } = extOptionalFiles;
    const anyExtSandboxBlocked = Boolean(
      extSandboxBlocked ||
        extRulesFileInfo.status === 'sandbox_blocked' ||
        extLocalRulesFileInfo.status === 'sandbox_blocked' ||
        extRollbackCheckScriptInfo.status === 'sandbox_blocked' ||
        extPolicyInfo.status === 'sandbox_blocked' ||
        prepDraftsState === 'blocked',
    );

    const reasons = new Set();
    let state;
    let intact = false;
    let needsTargetRef = false;
    let extEffective = null;

    if (anyExtSandboxBlocked) {
      reasons.add('sandbox_read_blocked');
      state = 'blocked';
    } else if (hasBrokenGitRepo) {
      reasons.add('broken_git_repo');
      if (globalRulesFileInfo.status === 'unsafe') reasons.add('unsafe_global_rules_file');
      state = 'broken';
    } else if (hasMultipleExistingExternalBindings) {
      reasons.add('ambiguous_remote');
      state = 'broken';
    } else if (!extSafety.safe) {
      reasons.add('unsafe_external_dir');
      if (globalRulesFileInfo.status === 'unsafe') reasons.add('unsafe_global_rules_file');
      state = 'broken';
    } else {
      addPolicyReason(reasons, extPolicyInfo);
      if (extRulesFileInfo.status === 'missing') reasons.add('missing_rules_file');
      else if (extRulesFileInfo.status === 'unsafe') reasons.add('unsafe_rules_file');
      if (extLocalRulesFileInfo.status === 'unsafe') reasons.add('unsafe_local_rules_file');
      if (globalRulesFileInfo.status === 'unsafe') reasons.add('unsafe_global_rules_file');
      if (extRollbackCheckScriptInfo.status === 'missing') reasons.add('missing_rollback_check_script');
      else if (extRollbackCheckScriptInfo.status === 'unsafe') reasons.add('unsafe_rollback_check_script');

      if (extConfigInfo.status === 'missing') {
        state = reasons.size > 0 ? 'broken' : 'uninitialized';
      } else if (extConfigInfo.status !== 'valid') {
        if (extConfigInfo.status === 'unsafe') reasons.add('unsafe_external_config');
        else if (extConfigInfo.status === 'invalid_json') reasons.add('invalid_external_json');
        else if (extConfigInfo.status === 'schema_invalid') reasons.add('schema_invalid_external_config');
        state = 'broken';
      } else {
        const extCfg = extConfigInfo.value;
        if (extCfg.repoId !== gitInfo.repoId) {
          reasons.add('repo_id_mismatch');
        }
        if (gitInfo.remoteAmbiguous) {
          reasons.add('ambiguous_remote');
        }
        if (reasons.size > 0) {
          state = 'broken';
        } else {
          intact = true;
          extEffective = resolveEffectiveExternalConfig(
            extCfg,
            gitInfo,
            extPaths,
            extRulesFileInfo,
            extRollbackCheckScriptInfo,
            extPolicyInfo,
            globalRulesFileInfo,
            extLocalRulesFileInfo,
          );
          if (targetRef === undefined) {
            state = null;
            needsTargetRef = true;
          } else if (extCfg.ref !== targetRef) {
            state = 'outdated';
          } else {
            state = 'up-to-date';
          }
        }
      }
    }

    return {
      activeMode: 'external',
      externalBindingDormant: false,
      dormantExternalDrafts: false,
      sandboxBlocked: anyExtSandboxBlocked,
      gitError: gitInfo.gitError ?? null,
      footprintLeaks,
      state,
      intact,
      needsTargetRef,
      priorEvidence: [],
      reasons: [...reasons],
      recordedRef: extConfigInfo.valid ? extConfigInfo.value.ref : null,
      targetRef: targetRef ?? null,
      effective: extEffective,
      config: { main: mainInfo, local: localInfo, external: extConfigInfo },
      external: {
        ...publicExternalMeta,
        rulesFile: extRulesFileInfo,
        localRulesFile: extLocalRulesFileInfo,
        rollbackCheckScript: extRollbackCheckScriptInfo,
      },
      entrypoint: entrypointInfo,
      gitignore: publicOfiddGitignore,
      rootGitignore: publicRootGitignore,
      rulesFile: extRulesFileInfo,
      globalRulesFile: globalRulesFileInfo,
      localRulesFile: extLocalRulesFileInfo,
      rollbackCheckScript: extRollbackCheckScriptInfo,
      changeTieringPolicyFile: extPolicyInfo,
      templates: {},
      recordedManifestVerified: false,
      missingTemplateKeys: [],
      missingTemplates: [],
      targetDiff: null,
    };
  }

  // Built-in in-repo mode (default, and always wins when built-in setup exists or --in-repo is specified)
  const autonomySource = baseRef === undefined ? 'worktree' : 'trusted_base';
  const unavailableConfig = baseRef === undefined ? null : { autonomy: resolveAutonomy() };
  const externalBindingDormant = Boolean(hasBuiltInSetup && matchingExternalBinding);
  const dormantExternalDrafts = externalBindingDormant ? hasExternalPrepDrafts : false;

  const forbiddenPaths = new Set([
    '.ofidd/config.json',
    '.ofidd/config.local.json',
    '.ofidd/.gitignore',
    '.gitignore',
    entrypoint,
  ]);

  function inspectRepositoryFiles(reasons, { requireLocalIgnored = false } = {}) {
    const { rulesFile, rollbackCheckScript } = mainInfo.value ?? {};
    const options = { rootGitignoreInfo, ofiddGitignoreInfo, caseInsensitive, env };
    const rulesFileInfo = inspectOptionalFile(realRoot, rulesFile, DEFAULT_RULES_FILE, {
      ...options,
      forbiddenPaths: [...forbiddenPaths, DEFAULT_LOCAL_RULES_FILE, DEFAULT_ROLLBACK_CHECK, rollbackCheckScript].filter(Boolean),
    });
    const localRulesFileInfo = inspectInRepoLocalRulesFile(realRoot, {
      ...localFileOptions,
      requireIgnored: requireLocalIgnored,
      forbiddenPaths: [...forbiddenPaths, DEFAULT_RULES_FILE, rulesFile, DEFAULT_ROLLBACK_CHECK, rollbackCheckScript].filter(Boolean),
    });
    const rollbackCheckScriptInfo = inspectOptionalFile(realRoot, rollbackCheckScript, DEFAULT_ROLLBACK_CHECK, {
      ...options,
      forbiddenPaths: [...forbiddenPaths, DEFAULT_RULES_FILE, rulesFile, DEFAULT_LOCAL_RULES_FILE].filter(Boolean),
    });
    const policyInfo = inspectPolicy(realRoot, inspectOptionalFile(
      realRoot, mainInfo.value?.changeTieringPolicyFile, DEFAULT_POLICY, {
        ...options,
        forbiddenPaths: [...forbiddenPaths, DEFAULT_RULES_FILE, rulesFile, DEFAULT_LOCAL_RULES_FILE,
          DEFAULT_ROLLBACK_CHECK, rollbackCheckScript].filter(Boolean),
      },
    ), policySchema, options);
    addPolicyReason(reasons, policyInfo);
    if (rulesFileInfo.status === 'missing') reasons.add('missing_rules_file');
    else if (rulesFileInfo.status === 'unsafe') reasons.add('unsafe_rules_file');
    if (localRulesFileInfo.status === 'unsafe') reasons.add('unsafe_local_rules_file');
    if (globalRulesFileInfo.status === 'unsafe') reasons.add('unsafe_global_rules_file');
    if (rollbackCheckScriptInfo.status === 'missing') reasons.add('missing_rollback_check_script');
    else if (rollbackCheckScriptInfo.status === 'unsafe') reasons.add('unsafe_rollback_check_script');
    return { rulesFileInfo, localRulesFileInfo, rollbackCheckScriptInfo, policyInfo };
  }

  if (mainInfo.status === 'missing') {
    const priorEvidence = detectPriorEvidence(
      realRoot,
      localInfo,
      entrypointInfo,
      ofiddGitignoreInfo,
      templatesDir,
    );
    for (const sig of builtInSignals) {
      if (!priorEvidence.includes(sig)) priorEvidence.push(sig);
    }

    const reasons = new Set();
    if (hasBrokenGitRepo) reasons.add('broken_git_repo');
    if (localInfo.status === 'unsafe') reasons.add('unsafe_local_config');
    if (localInfo.status === 'invalid_json') reasons.add('invalid_local_json');
    if (localInfo.status === 'schema_invalid') reasons.add('schema_invalid_local_config');
    if (entrypointInfo.status === 'unsafe') reasons.add('unsafe_entrypoint');
    if (ofiddGitignoreInfo.status === 'unsafe') reasons.add('unsafe_ofidd_gitignore');
    if (rootGitignoreInfo.status === 'unsafe') reasons.add('unsafe_root_gitignore');
    const { rulesFileInfo, localRulesFileInfo, rollbackCheckScriptInfo, policyInfo } = inspectRepositoryFiles(reasons, {
      requireLocalIgnored: priorEvidence.length > 0,
    });

    if (priorEvidence.length > 0) {
      reasons.add('missing_ofidd_config');
      if (ofiddGitignoreInfo.ignoresTrackedFiles) reasons.add('ofidd_gitignore_ignores_tracked');
      if (
        ofiddGitignoreInfo.status !== 'missing_file' &&
        ofiddGitignoreInfo.status !== 'unsafe' &&
        ofiddGitignoreInfo.missingEntries.length > 0
      ) {
        reasons.add('missing_ofidd_gitignore_entries');
      }
      if (rootGitignoreInfo.status === 'ignores_ofidd') reasons.add('root_gitignore_ignores_ofidd');
    }

    const reasonList = [...reasons];
    if (reasonList.length > 0) {
      return {
        activeMode: 'in-repo',
        externalBindingDormant,
        dormantExternalDrafts,
        sandboxBlocked: false,
        gitError: gitInfo.gitError ?? null,
        footprintLeaks: [],
        state: 'broken',
        intact: false,
        needsTargetRef: false,
        priorEvidence,
        reasons: reasonList,
        recordedRef: null,
        targetRef: targetRef ?? null,
        autonomySource,
        autonomyBaseVerified: false,
        effective: unavailableConfig,
        config: { main: mainInfo, local: localInfo, external: extConfigInfo },
        external: publicExternalMeta,
        entrypoint: entrypointInfo,
        gitignore: publicOfiddGitignore,
        rootGitignore: publicRootGitignore,
        rulesFile: rulesFileInfo,
        globalRulesFile: globalRulesFileInfo,
        localRulesFile: localRulesFileInfo,
        rollbackCheckScript: rollbackCheckScriptInfo,
        changeTieringPolicyFile: policyInfo,
        templates: {},
        recordedManifestVerified: false,
        missingTemplateKeys: [],
        missingTemplates: [],
        targetDiff: null,
      };
    }

    return {
      activeMode: 'in-repo',
      externalBindingDormant: false,
      dormantExternalDrafts: false,
      sandboxBlocked: false,
      gitError: gitInfo.gitError ?? null,
      footprintLeaks: [],
      state: 'uninitialized',
      intact: false,
      needsTargetRef: false,
      priorEvidence: [],
      reasons: [],
      recordedRef: null,
      targetRef: targetRef ?? null,
      autonomySource,
      autonomyBaseVerified: false,
      effective: unavailableConfig,
      config: { main: mainInfo, local: localInfo, external: extConfigInfo },
      external: publicExternalMeta,
      entrypoint: entrypointInfo,
      gitignore: publicOfiddGitignore,
      rootGitignore: publicRootGitignore,
      rulesFile: rulesFileInfo,
      globalRulesFile: globalRulesFileInfo,
      localRulesFile: localRulesFileInfo,
      rollbackCheckScript: rollbackCheckScriptInfo,
      changeTieringPolicyFile: policyInfo,
      templates: {},
      recordedManifestVerified: false,
      missingTemplateKeys: [],
      missingTemplates: [],
      targetDiff: null,
    };
  }

  const reasons = new Set();
  if (hasBrokenGitRepo) reasons.add('broken_git_repo');
  if (mainInfo.status === 'unsafe') reasons.add('unsafe_main_config');
  if (mainInfo.status === 'invalid_json') reasons.add('invalid_main_json');
  if (mainInfo.status === 'schema_invalid') reasons.add('schema_invalid_main_config');
  if (localInfo.status === 'unsafe') reasons.add('unsafe_local_config');
  if (localInfo.status === 'invalid_json') reasons.add('invalid_local_json');
  if (localInfo.status === 'schema_invalid') reasons.add('schema_invalid_local_config');

  if (entrypointInfo.status === 'unsafe') reasons.add('unsafe_entrypoint');
  else if (entrypointInfo.status === 'missing') reasons.add('missing_entrypoint');
  else if (!entrypointInfo.hasPointer) reasons.add('missing_entrypoint_pointer');

  if (ofiddGitignoreInfo.status === 'unsafe') {
    reasons.add('unsafe_ofidd_gitignore');
  } else if (ofiddGitignoreInfo.status === 'missing_file') {
    reasons.add('missing_ofidd_gitignore');
  } else {
    if (ofiddGitignoreInfo.ignoresTrackedFiles) reasons.add('ofidd_gitignore_ignores_tracked');
    if (ofiddGitignoreInfo.missingEntries.length > 0) reasons.add('missing_ofidd_gitignore_entries');
  }

  if (rootGitignoreInfo.status === 'unsafe') reasons.add('unsafe_root_gitignore');
  else if (rootGitignoreInfo.status === 'ignores_ofidd') reasons.add('root_gitignore_ignores_ofidd');

  const templatesReport = Object.create(null);
  let recordedManifestVerified = false;
  const missingTemplateKeys = [];
  const missingTemplates = [];
  let targetDiff = null;

  if (mainInfo.valid) {
    const mainCfg = mainInfo.value;
    const sortedPaths = Object.keys(mainCfg.templates).sort();
    for (const relPath of sortedPaths) {
      forbiddenPaths.add(relPath);
      const expectedDigest = mainCfg.templates[relPath];
      if (expectedDigest === null) {
        templatesReport[relPath] = { status: 'opted_out', baselineDigest: null, diskDigest: null };
        continue;
      }
      const inspected = safeInspectExistingTarget(realRoot, relPath);
      if (inspected.state === 'missing') {
        reasons.add('missing_managed_template');
        templatesReport[relPath] = { status: 'missing', baselineDigest: expectedDigest, diskDigest: null };
      } else if (inspected.state !== 'file') {
        reasons.add('unsafe_managed_template');
        templatesReport[relPath] = {
          status: 'unsafe',
          targetState: inspected.state,
          symlinkPath: inspected.symlinkPath ?? null,
          baselineDigest: expectedDigest,
          diskDigest: null,
        };
      } else {
        try {
          const diskDigest = computeNormalizedSha256(readFileNoFollowVerified(realRoot, relPath));
          templatesReport[relPath] = {
            status: diskDigest === expectedDigest ? 'equal' : 'different',
            baselineDigest: expectedDigest,
            diskDigest,
          };
        } catch {
          reasons.add('unsafe_managed_template');
          templatesReport[relPath] = {
            status: 'unsafe',
            targetState: 'unreadable',
            symlinkPath: null,
            baselineDigest: expectedDigest,
            diskDigest: null,
          };
        }
      }
    }

    const canVerifyRecorded =
      recordedTemplatesDir !== undefined || (targetRef !== undefined && targetRef === mainCfg.ref);
    if (canVerifyRecorded) {
      recordedManifestVerified = true;
      const recordedManifest = buildManifest(mainCfg.host, recordedTemplatesDir ?? templatesDir);
      for (const expectedPath of Object.keys(recordedManifest.templates).sort()) {
        forbiddenPaths.add(expectedPath);
        if (!Object.hasOwn(mainCfg.templates, expectedPath)) {
          missingTemplateKeys.push(expectedPath);
          const baselineDigest = recordedManifest.templates[expectedPath];
          const inspected = safeInspectExistingTarget(realRoot, expectedPath);
          let diskStatus;
          let extra = {};
          if (inspected.state === 'missing') {
            diskStatus = 'missing';
          } else if (inspected.state !== 'file') {
            diskStatus = 'unsafe';
            reasons.add('unsafe_managed_template');
            extra = { targetState: inspected.state, symlinkPath: inspected.symlinkPath ?? null };
          } else {
            try {
              const diskDigest = computeNormalizedSha256(readFileNoFollowVerified(realRoot, expectedPath));
              diskStatus = diskDigest === baselineDigest ? 'equal' : 'conflict';
            } catch {
              diskStatus = 'unsafe';
              reasons.add('unsafe_managed_template');
              extra = { targetState: 'unreadable', symlinkPath: null };
            }
          }
          missingTemplates.push({
            path: expectedPath,
            baselineDigest,
            diskStatus,
            ...extra,
          });
        }
      }
      if (missingTemplateKeys.length > 0) {
        reasons.add('incomplete_templates_map');
      }
    }

    if (targetRef !== undefined && targetRef !== mainCfg.ref) {
      const targetManifest = buildManifest(mainCfg.host, templatesDir);
      const recordedPathSet = new Set([...sortedPaths, ...missingTemplateKeys]);
      const allRecordedPaths = [...recordedPathSet].sort();
      const added = [];
      const obsolete = [];
      const continuing = [];
      for (const [relPath, targetDigest] of Object.entries(targetManifest.templates)) {
        if (!recordedPathSet.has(relPath)) {
          forbiddenPaths.add(relPath);
          const inspected = safeInspectExistingTarget(realRoot, relPath);
          let diskStatus;
          if (inspected.state === 'missing') {
            diskStatus = 'missing';
          } else if (inspected.state !== 'file') {
            diskStatus = 'unsafe';
          } else {
            try {
              const diskDigest = computeNormalizedSha256(readFileNoFollowVerified(realRoot, relPath));
              diskStatus = diskDigest === targetDigest ? 'equal_to_target' : 'conflict';
            } catch {
              diskStatus = 'unsafe';
            }
          }
          added.push({ path: relPath, targetDigest, diskStatus });
        } else {
          continuing.push({ path: relPath, targetDigest });
        }
      }
      for (const relPath of allRecordedPaths) {
        if (!Object.hasOwn(targetManifest.templates, relPath)) {
          const inspected = safeInspectExistingTarget(realRoot, relPath);
          const diskStatus =
            inspected.state === 'missing'
              ? 'missing'
              : inspected.state === 'file'
                ? 'file'
                : inspected.state === 'symlink'
                  ? 'symlink'
                  : 'non_regular';
          obsolete.push({ path: relPath, diskStatus });
        }
      }
      targetDiff = { added, obsolete, continuing };
    }
  }

  const { rulesFileInfo, localRulesFileInfo, rollbackCheckScriptInfo, policyInfo } = inspectRepositoryFiles(reasons, {
    requireLocalIgnored: true,
  });
  const reasonList = [...reasons];
  const intact = reasonList.length === 0;
  const autonomyConfig = !intact ? null : baseRef === undefined
    ? mainInfo.value
    : readAutonomyBase(realRoot, baseRef, mainSchema, env, policyInfo, rollbackCheckScriptInfo);
  const effective = mainInfo.valid
    ? resolveEffectiveConfig(mainInfo.value, localInfo.value, autonomyConfig)
    : unavailableConfig;
  if (mainInfo.valid) {
    effective.rulesFile = rulesFileInfo.status === 'ok' ? rulesFileInfo.path : null;
    effective.globalRulesFile = globalRulesFileInfo.status === 'ok' ? globalRulesFileInfo.path : null;
    effective.localRulesFile = localRulesFileInfo.status === 'ok' ? localRulesFileInfo.path : null;
    effective.changeTieringPolicyFile = policyInfo.status === 'ok' ? policyInfo.path : null;
    effective.rollbackCheckScript = rollbackCheckScriptInfo.status === 'ok' ? rollbackCheckScriptInfo.path : null;
  }

  let state;
  let needsTargetRef = false;
  if (!intact) {
    state = 'broken';
  } else if (targetRef === undefined) {
    state = null;
    needsTargetRef = true;
  } else if (mainInfo.value.ref !== targetRef) {
    state = 'outdated';
  } else {
    state = 'up-to-date';
  }

  return {
    activeMode: 'in-repo',
    externalBindingDormant,
    dormantExternalDrafts,
    sandboxBlocked: false,
    gitError: gitInfo.gitError ?? null,
    footprintLeaks: [],
    state,
    intact,
    needsTargetRef,
    priorEvidence: [],
    reasons: reasonList,
    recordedRef: mainInfo.valid ? mainInfo.value.ref : null,
    targetRef: targetRef ?? null,
    autonomySource,
    autonomyBaseVerified: baseRef !== undefined && autonomyConfig !== null,
    effective,
    config: { main: mainInfo, local: localInfo, external: extConfigInfo },
    external: publicExternalMeta,
    entrypoint: entrypointInfo,
    gitignore: publicOfiddGitignore,
    rootGitignore: publicRootGitignore,
    rulesFile: rulesFileInfo,
    globalRulesFile: globalRulesFileInfo,
    localRulesFile: localRulesFileInfo,
    rollbackCheckScript: rollbackCheckScriptInfo,
    changeTieringPolicyFile: policyInfo,
    templates: templatesReport,
    recordedManifestVerified,
    missingTemplateKeys,
    missingTemplates,
    targetDiff,
  };
}

const USAGE = `Usage: inspect-setup.mjs [--repo <dir>] [--base <ref>] [--target-ref <ref>] [--templates-dir <dir>] [--recorded-templates-dir <dir>] [--entrypoint <relPath>] [--in-repo | --external] [--external-dir <dir>] [--remote <name>]
  --base <ref>  Read in-repo autonomy from the supplied target tip. Without it, report worktree settings only.`;

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: 'string', default: '.' },
        base: { type: 'string' },
        'target-ref': { type: 'string' },
        'templates-dir': { type: 'string' },
        'recorded-templates-dir': { type: 'string' },
        entrypoint: { type: 'string', default: 'AGENTS.md' },
        'in-repo': { type: 'boolean', default: false },
        external: { type: 'boolean', default: false },
        'external-dir': { type: 'string' },
        remote: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (err) {
    console.error(JSON.stringify({ status: 'error', error: `${err.message}\n${USAGE}` }));
    process.exitCode = 1;
    return;
  }

  if (values.help) {
    console.log(USAGE);
    return;
  }

  try {
    const result = inspectSetup(values.repo, {
      baseRef: values.base,
      targetRef: values['target-ref'],
      templatesDir: values['templates-dir'] ?? DEFAULT_TEMPLATES_DIR,
      recordedTemplatesDir: values['recorded-templates-dir'],
      entrypoint: values.entrypoint,
      inRepo: values['in-repo'],
      external: values.external,
      externalDir: values['external-dir'],
      remote: values.remote,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(JSON.stringify({ status: 'error', error: err instanceof Error ? err.message : String(err) }));
    process.exitCode = 1;
  }
}

if (isMainScript(import.meta.url)) {
  main();
}
