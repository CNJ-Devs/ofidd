#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_TEMPLATES_DIR,
  VALID_HOSTS,
  assertValidOutDir,
  buildManifest,
  computeNormalizedSha256,
  inspectExistingTarget,
  isMainScript,
  isPlainObject,
  readFileNoFollow,
} from './render-templates.mjs';

const CASE_FOLD = process.platform === 'darwin' || process.platform === 'win32';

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
    return JSON.parse(readFileNoFollow(inspected.absTarget));
  };
  return {
    mainSchema: loadOne('ofidd.schema.json'),
    localSchema: loadOne('ofidd.local.schema.json'),
  };
}

function resolveEffectiveConfig(mainConfig, localConfig, mainSchema, rulesFile = null) {
  const defaultWorkspaceDir = mainSchema.properties.workspaceDir.default;
  let workspaceDir = Object.hasOwn(mainConfig, 'workspaceDir') ? mainConfig.workspaceDir : defaultWorkspaceDir;
  if (localConfig && Object.hasOwn(localConfig, 'workspaceDir')) {
    workspaceDir = localConfig.workspaceDir === null ? defaultWorkspaceDir : localConfig.workspaceDir;
  }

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
    workspaceDir,
    skills,
    rulesFile,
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

function compileGitignorePattern(rawPattern, anchored) {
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
  return new RegExp(rx);
}

export function parseGitignoreRules(text) {
  const rules = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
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
      regex: compileGitignorePattern(body, anchored),
    });
  }
  return rules;
}

function matchPathRules(rules, relPath, isDir) {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relPath)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export function isIgnoredByGitignore(rules, relPath, { isDir = false } = {}) {
  const normalized = relPath.replace(/^\/+|\/+$/g, '');
  if (!normalized) return false;
  const parts = normalized.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    const ancestor = parts.slice(0, i + 1).join('/');
    if (matchPathRules(rules, ancestor, true)) {
      return true;
    }
  }
  return matchPathRules(rules, normalized, isDir);
}

function inspectConfigFile(realRoot, relPath, schema) {
  const inspected = inspectExistingTarget(realRoot, relPath);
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
    raw = readFileNoFollow(inspected.absTarget);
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
  const inspected = inspectExistingTarget(realRoot, entrypoint);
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
  const content = readFileNoFollow(inspected.absTarget);
  return {
    path: entrypoint,
    status: 'file',
    hasPointer: /\bofidd\b/i.test(content),
  };
}

function normalizeCollisionKey(relPath) {
  const normalized = relPath.replace(/^\/+|\/+$/g, '');
  return CASE_FOLD ? normalized.toLowerCase() : normalized;
}

function hasGitEntry(realRoot) {
  try {
    const st = fs.lstatSync(path.join(realRoot, '.git'));
    return st.isDirectory() || st.isFile();
  } catch {
    return false;
  }
}

function isIgnoredByGit(realRoot, relPath) {
  if (!hasGitEntry(realRoot)) return false;
  try {
    execFileSync('git', ['check-ignore', '-q', '--no-index', '--', relPath], {
      cwd: realRoot,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function inspectRulesFile(
  realRoot,
  configuredRulesFile,
  { forbiddenPaths = new Set(), workspaceDir = '.ofidd', gitignoreRules = [] } = {},
) {
  const isConfigured = typeof configuredRulesFile === 'string';
  const relPath = isConfigured ? configuredRulesFile : 'ofidd.rules.md';
  const source = isConfigured ? 'config' : 'auto';
  const forbiddenKeys = new Set([...forbiddenPaths].map(normalizeCollisionKey));
  const key = normalizeCollisionKey(relPath);
  const wsKey = normalizeCollisionKey(workspaceDir);
  const collides = forbiddenKeys.has(key) || key === wsKey || key.startsWith(`${wsKey}/`);

  if (collides) {
    return { path: relPath, source, status: 'unsafe', targetState: 'collision', symlinkPath: null };
  }

  const inspected = inspectExistingTarget(realRoot, relPath);
  if (inspected.state === 'missing') {
    return isConfigured
      ? { path: configuredRulesFile, source: 'config', status: 'missing' }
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
  if (isIgnoredByGitignore(gitignoreRules, relPath, { isDir: false })) {
    return { path: relPath, source, status: 'unsafe', targetState: 'ignored', symlinkPath: null };
  }
  const parts = relPath.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    const ancestorDir = parts.slice(0, i + 1).join('/');
    const nestedGitignore = inspectExistingTarget(realRoot, `${ancestorDir}/.gitignore`);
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
    const nestedRules = parseGitignoreRules(readFileNoFollow(nestedGitignore.absTarget));
    const suffix = parts.slice(i + 1).join('/');
    if (isIgnoredByGitignore(nestedRules, suffix, { isDir: false })) {
      return { path: relPath, source, status: 'unsafe', targetState: 'ignored', symlinkPath: null };
    }
  }
  if (isIgnoredByGit(realRoot, relPath)) {
    return { path: relPath, source, status: 'unsafe', targetState: 'ignored', symlinkPath: null };
  }
  return { path: relPath, source, status: 'ok' };
}

function inspectGitignoreFile(realRoot, workspaceDir) {
  const inspected = inspectExistingTarget(realRoot, '.gitignore');
  if (inspected.state === 'missing') {
    return {
      status: 'missing_file',
      coversLocalConfig: false,
      coversWorkspaceDir: false,
      missingEntries: ['ofidd.local.json', `${workspaceDir}/`],
      rules: [],
    };
  }
  if (inspected.state !== 'file') {
    return {
      status: 'unsafe',
      targetState: inspected.state,
      symlinkPath: inspected.symlinkPath ?? null,
      coversLocalConfig: false,
      coversWorkspaceDir: false,
      missingEntries: ['ofidd.local.json', `${workspaceDir}/`],
      rules: [],
    };
  }
  const content = readFileNoFollow(inspected.absTarget);
  const rules = parseGitignoreRules(content);
  const coversLocalConfig = isIgnoredByGitignore(rules, 'ofidd.local.json', { isDir: false });
  const coversWorkspaceDir =
    isIgnoredByGitignore(rules, workspaceDir, { isDir: true }) ||
    isIgnoredByGitignore(rules, `${workspaceDir}/__ofidd_probe__`, { isDir: false });
  const missingEntries = [];
  if (!coversLocalConfig) missingEntries.push('ofidd.local.json');
  if (!coversWorkspaceDir) missingEntries.push(`${workspaceDir}/`);
  return {
    status: missingEntries.length === 0 ? 'ok' : 'missing_entries',
    coversLocalConfig,
    coversWorkspaceDir,
    missingEntries,
    rules,
  };
}

function detectPriorEvidence(realRoot, localConfigInfo, entrypointInfo, gitignoreInfo, templatesDir, defaultWorkspaceDir) {
  const evidence = [];
  if (localConfigInfo.status !== 'missing') {
    evidence.push('ofidd.local.json');
  }
  if (entrypointInfo.hasPointer) {
    evidence.push(`entrypoint:${entrypointInfo.path}`);
  }
  if (
    gitignoreInfo.rules.some(
      r => !r.negated && (r.raw.includes(defaultWorkspaceDir) || r.raw.includes('ofidd.local.json')),
    )
  ) {
    evidence.push('.gitignore');
  }
  for (const host of VALID_HOSTS) {
    const manifest = buildManifest(host, templatesDir);
    for (const [relPath, expectedDigest] of Object.entries(manifest.templates)) {
      const inspected = inspectExistingTarget(realRoot, relPath);
      if (inspected.state !== 'file') continue;
      const content = readFileNoFollow(inspected.absTarget);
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

  const mainInfo = inspectConfigFile(realRoot, 'ofidd.json', mainSchema);
  const localInfo = inspectConfigFile(realRoot, 'ofidd.local.json', localSchema);
  const entrypointInfo = inspectEntrypointFile(realRoot, entrypoint);

  const effective = mainInfo.valid
    ? resolveEffectiveConfig(mainInfo.value, localInfo.valid ? localInfo.value : null, mainSchema, null)
    : null;
  const workspaceDir = effective ? effective.workspaceDir : mainSchema.properties.workspaceDir.default;
  const gitignoreInfo = inspectGitignoreFile(realRoot, workspaceDir);
  const publicGitignore = {
    status: gitignoreInfo.status,
    ...(gitignoreInfo.targetState ? { targetState: gitignoreInfo.targetState } : {}),
    ...(gitignoreInfo.symlinkPath ? { symlinkPath: gitignoreInfo.symlinkPath } : {}),
    coversLocalConfig: gitignoreInfo.coversLocalConfig,
    coversWorkspaceDir: gitignoreInfo.coversWorkspaceDir,
    missingEntries: gitignoreInfo.missingEntries,
  };
  const forbiddenRulesPaths = new Set(['ofidd.json', 'ofidd.local.json', '.gitignore', entrypoint]);

  if (mainInfo.status === 'missing') {
    const rulesFileInfo = inspectRulesFile(realRoot, null, {
      forbiddenPaths: forbiddenRulesPaths,
      workspaceDir,
      gitignoreRules: gitignoreInfo.rules,
    });
    const reasons = [];
    if (localInfo.status === 'unsafe') reasons.push('unsafe_local_config');
    if (localInfo.status === 'invalid_json') reasons.push('invalid_local_json');
    if (localInfo.status === 'schema_invalid') reasons.push('schema_invalid_local_config');
    if (entrypointInfo.status === 'unsafe') reasons.push('unsafe_entrypoint');
    if (gitignoreInfo.status === 'unsafe') reasons.push('unsafe_gitignore');
    if (rulesFileInfo.status === 'unsafe') reasons.push('unsafe_rules_file');

    const priorEvidence = detectPriorEvidence(
      realRoot,
      localInfo,
      entrypointInfo,
      gitignoreInfo,
      templatesDir,
      mainSchema.properties.workspaceDir.default,
    );
    if (reasons.length > 0) {
      return {
        state: 'broken',
        intact: false,
        needsTargetRef: false,
        priorEvidence,
        reasons,
        recordedRef: null,
        targetRef: targetRef ?? null,
        effective: null,
        config: { main: mainInfo, local: localInfo },
        entrypoint: entrypointInfo,
        gitignore: publicGitignore,
        rulesFile: rulesFileInfo,
        templates: {},
        recordedManifestVerified: false,
        missingTemplateKeys: [],
        targetDiff: null,
      };
    }

    if (priorEvidence.length > 0) {
      return {
        state: 'broken',
        intact: false,
        needsTargetRef: false,
        priorEvidence,
        reasons: ['missing_ofidd_json'],
        recordedRef: null,
        targetRef: targetRef ?? null,
        effective: null,
        config: { main: mainInfo, local: localInfo },
        entrypoint: entrypointInfo,
        gitignore: publicGitignore,
        rulesFile: rulesFileInfo,
        templates: {},
        recordedManifestVerified: false,
        missingTemplateKeys: [],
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
      gitignore: publicGitignore,
      rulesFile: rulesFileInfo,
      templates: {},
      recordedManifestVerified: false,
      missingTemplateKeys: [],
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

  if (gitignoreInfo.status === 'unsafe') reasons.add('unsafe_gitignore');
  else if (gitignoreInfo.status === 'missing_file') reasons.add('missing_gitignore_file');
  else if (gitignoreInfo.status === 'missing_entries') reasons.add('missing_gitignore_entries');

  const templatesReport = Object.create(null);
  let recordedManifestVerified = false;
  const missingTemplateKeys = [];
  let targetDiff = null;

  if (mainInfo.valid) {
    const mainCfg = mainInfo.value;
    const sortedPaths = Object.keys(mainCfg.templates).sort();
    for (const relPath of sortedPaths) {
      forbiddenRulesPaths.add(relPath);
      const expectedDigest = mainCfg.templates[relPath];
      if (expectedDigest === null) {
        templatesReport[relPath] = { status: 'opted_out', baselineDigest: null, diskDigest: null };
        continue;
      }
      const inspected = inspectExistingTarget(realRoot, relPath);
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
        const diskDigest = computeNormalizedSha256(readFileNoFollow(inspected.absTarget));
        templatesReport[relPath] = {
          status: diskDigest === expectedDigest ? 'equal' : 'different',
          baselineDigest: expectedDigest,
          diskDigest,
        };
      }
    }

    const canVerifyRecorded =
      recordedTemplatesDir !== undefined || (targetRef !== undefined && targetRef === mainCfg.ref);
    if (canVerifyRecorded) {
      recordedManifestVerified = true;
      const recordedManifest = buildManifest(mainCfg.host, recordedTemplatesDir ?? templatesDir);
      for (const expectedPath of Object.keys(recordedManifest.templates).sort()) {
        forbiddenRulesPaths.add(expectedPath);
        if (!Object.hasOwn(mainCfg.templates, expectedPath)) {
          missingTemplateKeys.push(expectedPath);
        }
      }
      if (missingTemplateKeys.length > 0) {
        reasons.add('incomplete_templates_map');
      }
    }

    if (targetRef !== undefined && targetRef !== mainCfg.ref) {
      const targetManifest = buildManifest(mainCfg.host, templatesDir);
      const added = [];
      const obsolete = [];
      const continuing = [];
      for (const [relPath, targetDigest] of Object.entries(targetManifest.templates)) {
        if (!Object.hasOwn(mainCfg.templates, relPath)) {
          forbiddenRulesPaths.add(relPath);
          const inspected = inspectExistingTarget(realRoot, relPath);
          let diskStatus;
          if (inspected.state === 'missing') {
            diskStatus = 'missing';
          } else if (inspected.state !== 'file') {
            diskStatus = 'unsafe';
          } else {
            const diskDigest = computeNormalizedSha256(readFileNoFollow(inspected.absTarget));
            diskStatus = diskDigest === targetDigest ? 'equal_to_target' : 'conflict';
          }
          added.push({ path: relPath, targetDigest, diskStatus });
        } else {
          continuing.push({ path: relPath, targetDigest });
        }
      }
      for (const relPath of sortedPaths) {
        if (!Object.hasOwn(targetManifest.templates, relPath)) {
          const inspected = inspectExistingTarget(realRoot, relPath);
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

  const configuredRulesFile =
    mainInfo.valid && typeof mainInfo.value.rulesFile === 'string' ? mainInfo.value.rulesFile : null;
  const rulesFileInfo = inspectRulesFile(realRoot, configuredRulesFile, {
    forbiddenPaths: forbiddenRulesPaths,
    workspaceDir,
    gitignoreRules: gitignoreInfo.rules,
  });
  if (rulesFileInfo.status === 'missing') reasons.add('missing_rules_file');
  else if (rulesFileInfo.status === 'unsafe') reasons.add('unsafe_rules_file');
  if (effective) {
    effective.rulesFile = rulesFileInfo.status === 'ok' ? rulesFileInfo.path : null;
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
    gitignore: publicGitignore,
    rulesFile: rulesFileInfo,
    templates: templatesReport,
    recordedManifestVerified,
    missingTemplateKeys,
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
