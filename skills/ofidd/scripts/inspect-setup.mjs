#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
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

const DEFAULT_RULES_FILE = '.ofidd/rules.md';
const DEFAULT_ROLLBACK_CHECK = '.ofidd/scripts/rollback-check.mjs';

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

  if (Array.isArray(value) && Object.hasOwn(schema, 'items')) {
    for (let i = 0; i < value.length; i += 1) {
      validateNode(value[i], schema.items, rootSchema, `${jsonPath}[${i}]`, errors);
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
    mainSchema: loadOne('ofidd.schema.json'),
    localSchema: loadOne('ofidd.local.schema.json'),
  };
}

function resolveEffectiveConfig(mainConfig, localConfig) {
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

function detectCaseInsensitive(realRoot) {
  if (CASE_FOLD) return true;
  try {
    fs.lstatSync(path.join(realRoot, '.git'));
  } catch {
    return false;
  }
  const res = spawnSync('git', ['-C', realRoot, 'config', '--local', '--get', 'core.ignorecase'], {
    encoding: 'utf8',
  });
  return res.status === 0 && res.stdout.trim().toLowerCase() === 'true';
}

function safeInspectExistingTarget(realRoot, relPath) {
  try {
    return inspectExistingTarget(realRoot, relPath);
  } catch {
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
  const validation = validateAgainstSchema(parsed, schema);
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

function checkGitIgnoreStatus(realRoot, relPath) {
  const gitState = inspectGitEntry(realRoot);
  if (gitState === 'missing') return 'no_git';
  if (gitState === 'unsafe') return 'error';
  const res = spawnSync('git', ['-C', realRoot, 'check-ignore', '-q', '--no-index', '--', `./${relPath}`], {
    stdio: 'ignore',
  });
  if (!res.error && res.status === 0) return 'ignored';
  if (!res.error && res.status === 1) return 'not_ignored';
  return 'error';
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

  const gitIgnoreStatus = checkGitIgnoreStatus(realRoot, relPath);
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

export function inspectSetup(
  repoDir,
  {
    targetRef,
    templatesDir = DEFAULT_TEMPLATES_DIR,
    recordedTemplatesDir,
    entrypoint = 'AGENTS.md',
  } = {},
) {
  const realRoot = assertValidOutDir(repoDir);
  const { mainSchema, localSchema } = loadProjectSchemas(templatesDir);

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

  const caseInsensitive = detectCaseInsensitive(realRoot);
  const mainInfo = inspectConfigFile(realRoot, '.ofidd/config.json', mainSchema);
  const localInfo = inspectConfigFile(realRoot, '.ofidd/config.local.json', localSchema);
  const entrypointKey = normalizeCollisionKey(entrypoint, caseInsensitive);
  const entrypointInfo = [DEFAULT_RULES_FILE, DEFAULT_ROLLBACK_CHECK].some(
    p => normalizeCollisionKey(p, caseInsensitive) === entrypointKey,
  )
    ? { path: entrypoint, status: 'unsafe', targetState: 'collision', symlinkPath: null, hasPointer: false }
    : inspectEntrypointFile(realRoot, entrypoint);

  const effective = mainInfo.valid
    ? resolveEffectiveConfig(mainInfo.value, localInfo.valid ? localInfo.value : null)
    : null;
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
  const forbiddenPaths = new Set([
    '.ofidd/config.json',
    '.ofidd/config.local.json',
    '.ofidd/.gitignore',
    '.gitignore',
    entrypoint,
  ]);

  function inspectRepositoryFiles(reasons) {
    const { rulesFile, rollbackCheckScript } = mainInfo.value ?? {};
    const options = { rootGitignoreInfo, ofiddGitignoreInfo, caseInsensitive };
    const rulesFileInfo = inspectOptionalFile(realRoot, rulesFile, DEFAULT_RULES_FILE, {
      ...options,
      forbiddenPaths: [...forbiddenPaths, DEFAULT_ROLLBACK_CHECK, rollbackCheckScript].filter(Boolean),
    });
    const rollbackCheckScriptInfo = inspectOptionalFile(realRoot, rollbackCheckScript, DEFAULT_ROLLBACK_CHECK, {
      ...options,
      forbiddenPaths: [...forbiddenPaths, DEFAULT_RULES_FILE, rulesFile].filter(Boolean),
    });
    if (rulesFileInfo.status === 'missing') reasons.add('missing_rules_file');
    else if (rulesFileInfo.status === 'unsafe') reasons.add('unsafe_rules_file');
    if (rollbackCheckScriptInfo.status === 'missing') reasons.add('missing_rollback_check_script');
    else if (rollbackCheckScriptInfo.status === 'unsafe') reasons.add('unsafe_rollback_check_script');
    return { rulesFileInfo, rollbackCheckScriptInfo };
  }

  if (mainInfo.status === 'missing') {
    const reasons = new Set();
    if (localInfo.status === 'unsafe') reasons.add('unsafe_local_config');
    if (localInfo.status === 'invalid_json') reasons.add('invalid_local_json');
    if (localInfo.status === 'schema_invalid') reasons.add('schema_invalid_local_config');
    if (entrypointInfo.status === 'unsafe') reasons.add('unsafe_entrypoint');
    if (ofiddGitignoreInfo.status === 'unsafe') reasons.add('unsafe_ofidd_gitignore');
    if (rootGitignoreInfo.status === 'unsafe') reasons.add('unsafe_root_gitignore');
    const { rulesFileInfo, rollbackCheckScriptInfo } = inspectRepositoryFiles(reasons);

    const priorEvidence = detectPriorEvidence(
      realRoot,
      localInfo,
      entrypointInfo,
      ofiddGitignoreInfo,
      templatesDir,
    );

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
        state: 'broken',
        intact: false,
        needsTargetRef: false,
        priorEvidence,
        reasons: reasonList,
        recordedRef: null,
        targetRef: targetRef ?? null,
        effective: null,
        config: { main: mainInfo, local: localInfo },
        entrypoint: entrypointInfo,
        gitignore: publicOfiddGitignore,
        rootGitignore: publicRootGitignore,
        rulesFile: rulesFileInfo,
        rollbackCheckScript: rollbackCheckScriptInfo,
        templates: {},
        recordedManifestVerified: false,
        missingTemplateKeys: [],
        missingTemplates: [],
        targetDiff: null,
      };
    }

    return {
      state: 'uninitialized',
      intact: false,
      needsTargetRef: false,
      priorEvidence: [],
      reasons: [],
      recordedRef: null,
      targetRef: targetRef ?? null,
      effective: null,
      config: { main: mainInfo, local: localInfo },
      entrypoint: entrypointInfo,
      gitignore: publicOfiddGitignore,
      rootGitignore: publicRootGitignore,
      rulesFile: rulesFileInfo,
      rollbackCheckScript: rollbackCheckScriptInfo,
      templates: {},
      recordedManifestVerified: false,
      missingTemplateKeys: [],
      missingTemplates: [],
      targetDiff: null,
    };
  }

  const reasons = new Set();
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

  const { rulesFileInfo, rollbackCheckScriptInfo } = inspectRepositoryFiles(reasons);
  if (effective) {
    effective.rulesFile = rulesFileInfo.status === 'ok' ? rulesFileInfo.path : null;
    effective.rollbackCheckScript = rollbackCheckScriptInfo.status === 'ok' ? rollbackCheckScriptInfo.path : null;
  }

  const reasonList = [...reasons];
  const intact = reasonList.length === 0;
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
    state,
    intact,
    needsTargetRef,
    priorEvidence: [],
    reasons: reasonList,
    recordedRef: mainInfo.valid ? mainInfo.value.ref : null,
    targetRef: targetRef ?? null,
    effective,
    config: { main: mainInfo, local: localInfo },
    entrypoint: entrypointInfo,
    gitignore: publicOfiddGitignore,
    rootGitignore: publicRootGitignore,
    rulesFile: rulesFileInfo,
    rollbackCheckScript: rollbackCheckScriptInfo,
    templates: templatesReport,
    recordedManifestVerified,
    missingTemplateKeys,
    missingTemplates,
    targetDiff,
  };
}

const USAGE = `Usage: inspect-setup.mjs [--repo <dir>] [--target-ref <ref>] [--templates-dir <dir>] [--recorded-templates-dir <dir>] [--entrypoint <relPath>]`;

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: 'string', default: '.' },
        'target-ref': { type: 'string' },
        'templates-dir': { type: 'string' },
        'recorded-templates-dir': { type: 'string' },
        entrypoint: { type: 'string', default: 'AGENTS.md' },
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
      targetRef: values['target-ref'],
      templatesDir: values['templates-dir'] ?? DEFAULT_TEMPLATES_DIR,
      recordedTemplatesDir: values['recorded-templates-dir'],
      entrypoint: values.entrypoint,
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
