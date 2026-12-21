#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const VALID_HOSTS = Object.freeze(['github', 'gitlab']);

const TEMPLATE_KEYS = new Set(['id', 'name', 'description', 'titlePrefix', 'labels', 'fields']);
const FIELD_KEYS = new Set(['id', 'type', 'label', 'description', 'placeholder', 'required']);
const FIELD_TYPES = new Set(['input', 'textarea']);
const ID_RE = /^[a-z][a-z0-9-]*$/;
const FIELD_ID_RE = /^[a-z][a-z0-9_-]*$/;
const LABEL_RE = /^(type|status):[a-z]+$/;
export const CASE_FOLD = process.platform === 'darwin' || process.platform === 'win32';
export const DEFAULT_TEMPLATES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets/templates');

export function normalizeTemplateText(text) {
  return `${text.replace(/\r\n?/g, '\n').replace(/\n+$/, '')}\n`;
}

export function computeNormalizedSha256(text) {
  const normalized = normalizeTemplateText(text);
  return `sha256:${crypto.createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedKeys(obj, allowed, context) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`${context}: unexpected key "${key}"`);
    }
  }
}

function assertNonEmptyString(value, context, { singleLine = false, noCommentClose = false, noCommentOpen = false } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${context}: must be a non-empty string`);
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new Error(`${context}: must not contain control characters`);
  }
  if (singleLine && /[\r\n\u0085\u2028\u2029]/.test(value)) {
    throw new Error(`${context}: must be a single-line string`);
  }
  if (noCommentClose && (value.includes('-->') || value.includes('--!>'))) {
    throw new Error(`${context}: must not contain HTML comment terminator "-->" or "--!>"`);
  }
  if (noCommentOpen && value.includes('<!--')) {
    throw new Error(`${context}: must not contain HTML comment opener "<!--"`);
  }
}

function validateIssueTemplate(raw, fileStem, sourcePath) {
  if (!isPlainObject(raw)) {
    throw new Error(`${sourcePath}: root must be a JSON object`);
  }
  assertAllowedKeys(raw, TEMPLATE_KEYS, sourcePath);

  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) {
    throw new Error(`${sourcePath}: invalid id ${JSON.stringify(raw.id)}`);
  }
  if (raw.id !== fileStem) {
    throw new Error(`${sourcePath}: id "${raw.id}" does not match filename stem "${fileStem}"`);
  }

  assertNonEmptyString(raw.name, `${sourcePath}.name`, { singleLine: true, noCommentClose: true });
  assertNonEmptyString(raw.description, `${sourcePath}.description`, { singleLine: true, noCommentClose: true });
  assertNonEmptyString(raw.titlePrefix, `${sourcePath}.titlePrefix`, { singleLine: true, noCommentClose: true });

  if (!Array.isArray(raw.labels) || raw.labels.length !== 2) {
    throw new Error(`${sourcePath}.labels: must contain exactly 2 labels (one type:* and one status:*)`);
  }
  const seenLabels = new Set();
  let typeCount = 0;
  let statusCount = 0;
  for (const label of raw.labels) {
    if (typeof label !== 'string' || !LABEL_RE.test(label)) {
      throw new Error(`${sourcePath}.labels: invalid label ${JSON.stringify(label)}`);
    }
    if (seenLabels.has(label)) {
      throw new Error(`${sourcePath}.labels: duplicate label "${label}"`);
    }
    seenLabels.add(label);
    if (label.startsWith('type:')) typeCount += 1;
    if (label.startsWith('status:')) statusCount += 1;
  }
  if (typeCount !== 1 || statusCount !== 1) {
    throw new Error(`${sourcePath}.labels: must declare exactly one type:* and one status:* label`);
  }

  if (!Array.isArray(raw.fields) || raw.fields.length === 0) {
    throw new Error(`${sourcePath}.fields: must be a non-empty array`);
  }
  const seenFields = new Set();
  const fields = raw.fields.map((field, index) => {
    const ctx = `${sourcePath}.fields[${index}]`;
    if (!isPlainObject(field)) {
      throw new Error(`${ctx}: must be a JSON object`);
    }
    assertAllowedKeys(field, FIELD_KEYS, ctx);
    if (typeof field.id !== 'string' || !FIELD_ID_RE.test(field.id)) {
      throw new Error(`${ctx}.id: invalid field id ${JSON.stringify(field.id)}`);
    }
    if (seenFields.has(field.id)) {
      throw new Error(`${ctx}.id: duplicate field id "${field.id}"`);
    }
    seenFields.add(field.id);
    if (typeof field.type !== 'string' || !FIELD_TYPES.has(field.type)) {
      throw new Error(`${ctx}.type: must be "input" or "textarea"`);
    }
    assertNonEmptyString(field.label, `${ctx}.label`, { singleLine: true, noCommentClose: true, noCommentOpen: true });
    assertNonEmptyString(field.description, `${ctx}.description`, { singleLine: true, noCommentClose: true });
    if (Object.hasOwn(field, 'placeholder')) {
      assertNonEmptyString(field.placeholder, `${ctx}.placeholder`, { singleLine: true, noCommentClose: true });
    }
    if (typeof field.required !== 'boolean') {
      throw new Error(`${ctx}.required: must be a boolean`);
    }
    const normalized = {
      id: field.id,
      type: field.type,
      label: field.label,
      description: field.description,
      required: field.required,
    };
    if (Object.hasOwn(field, 'placeholder')) {
      normalized.placeholder = field.placeholder;
    }
    return normalized;
  });

  return {
    id: raw.id,
    name: raw.name,
    description: raw.description,
    titlePrefix: raw.titlePrefix,
    labels: [...raw.labels],
    fields,
  };
}

export function loadCanonicalTemplates(templatesDir = DEFAULT_TEMPLATES_DIR) {
  const tplRootStat = fs.lstatSync(templatesDir);
  if (tplRootStat.isSymbolicLink() || !tplRootStat.isDirectory()) {
    throw new Error(`Templates directory "${templatesDir}" must be a regular non-symlink directory`);
  }
  const issueDir = path.join(templatesDir, 'issue-templates');
  const prPath = path.join(templatesDir, 'pull_request_template.md');

  let issueEntries;
  try {
    const issueDirStat = fs.lstatSync(issueDir);
    if (issueDirStat.isSymbolicLink() || !issueDirStat.isDirectory()) {
      throw new Error('must be a regular non-symlink directory');
    }
    issueEntries = fs.readdirSync(issueDir).filter(name => name.endsWith('.json')).sort();
  } catch (err) {
    throw new Error(`Failed to read issue templates directory "${issueDir}": ${err.message}`);
  }
  if (issueEntries.length === 0) {
    throw new Error(`No issue template JSON files found in "${issueDir}"`);
  }

  const issueTemplates = issueEntries.map(filename => {
    const fullPath = path.join(issueDir, filename);
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`${fullPath}: canonical template must be a regular non-symlink file`);
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileNoFollow(fullPath));
    } catch (err) {
      throw new Error(`${fullPath}: invalid JSON (${err.message})`);
    }
    const stem = filename.slice(0, -'.json'.length);
    return validateIssueTemplate(parsed, stem, fullPath);
  });

  let prTemplate;
  try {
    const stat = fs.lstatSync(prPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`${prPath}: canonical PR template must be a regular non-symlink file`);
    }
    prTemplate = normalizeTemplateText(readFileNoFollow(prPath));
  } catch (err) {
    throw new Error(`Failed to read PR template "${prPath}": ${err.message}`);
  }

  return { issueTemplates, prTemplate };
}

function yamlScalar(value) {
  const needsQuotes =
    value === '' ||
    /^\s|\s$|[\r\n\t\u0085\u2028\u2029"`'\\]|:\s|:$|\s#|^[-?:,\[\]{}#&*!|>%@`]/.test(value) ||
    /^(?:true|false|null|~|yes|no|on|off|y|n|\.\.\.|---)$/i.test(value) ||
    /^[-+]?(?:0x[\da-f]+|0o[0-7]+|0b[01]+|\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$/i.test(value) ||
    /^[-+]?\.(?:inf|nan)$/i.test(value) ||
    /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}|$)/.test(value) ||
    /^\d{1,2}:\d{2}(?::\d{2})?$/.test(value);
  return needsQuotes ? JSON.stringify(value) : value;
}

function renderGitHubIssueTemplate(tpl) {
  const lines = [
    `name: ${yamlScalar(tpl.name)}`,
    `description: ${yamlScalar(tpl.description)}`,
    `title: ${JSON.stringify(tpl.titlePrefix)}`,
    `labels: [${tpl.labels.map(label => JSON.stringify(label)).join(', ')}]`,
    'body:',
  ];
  for (const field of tpl.fields) {
    lines.push(`  - type: ${field.type}`);
    lines.push(`    id: ${yamlScalar(field.id)}`);
    lines.push('    attributes:');
    lines.push(`      label: ${yamlScalar(field.label)}`);
    lines.push(`      description: ${yamlScalar(field.description)}`);
    if (Object.hasOwn(field, 'placeholder')) {
      lines.push(`      placeholder: ${JSON.stringify(field.placeholder)}`);
    }
    if (field.required) {
      lines.push('    validations:');
      lines.push('      required: true');
    }
  }
  return `${lines.join('\n')}\n`;
}

function capitalize(str) {
  return str[0].toUpperCase() + str.slice(1);
}

function renderGitLabIssueTemplate(tpl) {
  const lines = [
    `<!-- ${tpl.name} — ${tpl.description} -->`,
    `<!-- Suggested title prefix: ${tpl.titlePrefix} -->`,
    '',
  ];
  for (const field of tpl.fields) {
    const placeholder = field.placeholder ? field.placeholder.trim() : '';
    const example = placeholder
      ? ` (${/^e\.g\./i.test(placeholder) ? placeholder : `e.g., ${placeholder}`})`
      : '';
    lines.push(`### ${field.label}${field.required ? ' *(required)*' : ''}`);
    lines.push(`<!-- ${field.description}${example} -->`);
    lines.push('');
  }
  lines.push(`/label ${tpl.labels.map(label => `~"${label}"`).join(' ')}`);
  return normalizeTemplateText(lines.join('\n'));
}

export function renderTemplates(host, templatesDir = DEFAULT_TEMPLATES_DIR) {
  if (!VALID_HOSTS.includes(host)) {
    throw new Error(`Unsupported host ${JSON.stringify(host)} (expected: ${VALID_HOSTS.join(' | ')})`);
  }
  const { issueTemplates, prTemplate } = loadCanonicalTemplates(templatesDir);
  const files = {};
  if (host === 'gitlab') {
    files['.gitlab/merge_request_templates/Default.md'] = prTemplate;
    for (const tpl of issueTemplates) {
      files[`.gitlab/issue_templates/${capitalize(tpl.id)}.md`] = renderGitLabIssueTemplate(tpl);
    }
  } else {
    files['.github/pull_request_template.md'] = prTemplate;
    for (const tpl of issueTemplates) {
      files[`.github/ISSUE_TEMPLATE/${tpl.id}.yml`] = renderGitHubIssueTemplate(tpl);
    }
  }

  const sorted = {};
  for (const key of Object.keys(files).sort()) {
    sorted[key] = files[key];
  }
  return sorted;
}

export function buildManifest(host, templatesDir = DEFAULT_TEMPLATES_DIR) {
  const rendered = renderTemplates(host, templatesDir);
  const templates = {};
  for (const [relPath, content] of Object.entries(rendered)) {
    templates[relPath] = computeNormalizedSha256(content);
  }
  return { host, templates };
}

function getManagedDirs(host) {
  if (host === 'gitlab') {
    return [
      { relDir: '.gitlab/issue_templates', extRe: /\.md$/i },
      { relDir: '.gitlab/merge_request_templates', extRe: /\.md$/i },
    ];
  }
  return [{ relDir: '.github/ISSUE_TEMPLATE', extRe: /\.ya?ml$/i }];
}

export function assertValidOutDir(outDir) {
  let lstat;
  try {
    lstat = fs.lstatSync(outDir);
  } catch (err) {
    throw new Error(`Output directory "${outDir}" is not accessible: ${err.message}`);
  }
  if (lstat.isSymbolicLink()) {
    throw new Error(`Output directory "${outDir}" must not be a symlink`);
  }
  if (!lstat.isDirectory()) {
    throw new Error(`Output directory "${outDir}" must be a directory`);
  }
  return fs.realpathSync(outDir);
}

export function assertSafeRelativeTarget(realRoot, relPath) {
  if (path.isAbsolute(relPath) || relPath.includes('\0')) {
    throw new Error(`Unsafe target path "${relPath}"`);
  }
  const parts = relPath.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new Error(`Unsafe target path "${relPath}"`);
  }
  const firstPart = CASE_FOLD ? parts[0].toLowerCase() : parts[0];
  if (firstPart === '.git') {
    throw new Error(`Refusing to touch .git path "${relPath}"`);
  }
  const absTarget = path.resolve(realRoot, ...parts);
  const rootCmp = CASE_FOLD ? realRoot.toLowerCase() : realRoot;
  const targetCmp = CASE_FOLD ? absTarget.toLowerCase() : absTarget;
  const rel = path.relative(rootCmp, targetCmp);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Target path escapes output directory: "${relPath}"`);
  }
  return { parts, absTarget };
}

export function inspectExistingTarget(realRoot, relPath) {
  const { parts, absTarget } = assertSafeRelativeTarget(realRoot, relPath);
  let current = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { state: 'missing', absTarget };
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      return { state: 'symlink', symlinkPath: parts.slice(0, i + 1).join('/'), absTarget };
    }
    const isLeaf = i === parts.length - 1;
    if (!isLeaf && !st.isDirectory()) {
      return { state: 'not_dir', path: parts.slice(0, i + 1).join('/'), absTarget };
    }
    if (isLeaf && !st.isFile()) {
      return { state: 'not_file', path: relPath, absTarget };
    }
    if (isLeaf) {
      return { state: 'file', absTarget, lstat: st };
    }
  }
  return { state: 'file', absTarget };
}

function ensureSafeParentDirs(realRoot, relPath) {
  const { parts } = assertSafeRelativeTarget(realRoot, relPath);
  let current = realRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path.join(current, parts[i]);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        fs.mkdirSync(current);
        continue;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to traverse symlink directory "${parts.slice(0, i + 1).join('/')}"`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Expected directory at "${parts.slice(0, i + 1).join('/')}"`);
    }
  }
}

export function readFileNoFollow(absTarget) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(absTarget, flags);
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error(`Target "${absTarget}" is not a regular file`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function readFileNoFollowVerified(realRoot, relPath) {
  const { parts, absTarget } = assertSafeRelativeTarget(realRoot, relPath);
  const inspected = inspectExistingTarget(realRoot, relPath);
  if (inspected.state !== 'file') {
    throw new Error(`Unsafe target "${relPath}" (state: ${inspected.state})`);
  }
  const preLstat = inspected.lstat;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(absTarget, flags);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(`Target "${relPath}" is not a regular file`);
    }
    if (fdStat.dev !== preLstat.dev || fdStat.ino !== preLstat.ino) {
      throw new Error(`Target "${relPath}" changed during open`);
    }
    // Re-lstat every parent and the leaf after opening to detect concurrent parent symlink swaps.
    const recheck = inspectExistingTarget(realRoot, relPath);
    if (recheck.state !== 'file' || recheck.lstat.dev !== fdStat.dev || recheck.lstat.ino !== fdStat.ino) {
      throw new Error(`Target "${relPath}" parent or leaf changed during open`);
    }
    const resolved = fs.realpathSync(absTarget);
    const expected = path.resolve(realRoot, ...parts);
    const resolvedCmp = CASE_FOLD ? resolved.toLowerCase() : resolved;
    const expectedCmp = CASE_FOLD ? expected.toLowerCase() : expected;
    if (resolvedCmp !== expectedCmp) {
      throw new Error(`Target "${relPath}" resolved outside expected path`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function writeFileAtomicNoFollow(absTarget, content) {
  const dir = path.dirname(absTarget);
  const base = path.basename(absTarget);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmpPath, flags, 0o644);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.closeSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  try {
    // Reject a leaf symlink created after inspection before replacing.
    try {
      const existingStat = fs.lstatSync(absTarget);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new Error(`Refusing to replace non-regular target "${absTarget}"`);
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    fs.renameSync(tmpPath, absTarget);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function inspectDirPath(realRoot, relDir) {
  const { parts, absTarget } = assertSafeRelativeTarget(realRoot, relDir);
  let current = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { state: 'missing', absTarget };
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      return { state: 'symlink', symlinkPath: parts.slice(0, i + 1).join('/'), absTarget };
    }
    if (!st.isDirectory()) {
      return { state: 'not_dir', path: parts.slice(0, i + 1).join('/'), absTarget };
    }
  }
  return { state: 'dir', absTarget };
}

export function writeTemplates(host, outDir, { overwrite = false, templatesDir = DEFAULT_TEMPLATES_DIR } = {}) {
  const realRoot = assertValidOutDir(outDir);
  const rendered = renderTemplates(host, templatesDir);
  const created = [];
  const unchanged = [];
  const overwritten = [];
  const conflicts = [];
  const templates = {};

  for (const [relPath, content] of Object.entries(rendered)) {
    templates[relPath] = computeNormalizedSha256(content);
    const inspected = inspectExistingTarget(realRoot, relPath);
    if (inspected.state === 'symlink') {
      throw new Error(`Refusing to write through symlink "${inspected.symlinkPath}"`);
    }
    if (inspected.state === 'not_dir' || inspected.state === 'not_file') {
      throw new Error(`Refusing to overwrite non-regular target "${inspected.path}"`);
    }

    if (inspected.state === 'missing') {
      ensureSafeParentDirs(realRoot, relPath);
      writeFileAtomicNoFollow(inspected.absTarget, content);
      created.push(relPath);
      continue;
    }

    const existing = readFileNoFollow(inspected.absTarget);
    if (existing === content) {
      unchanged.push(relPath);
      continue;
    }
    if (!overwrite && normalizeTemplateText(existing) === normalizeTemplateText(content)) {
      unchanged.push(relPath);
      continue;
    }

    if (!overwrite) {
      conflicts.push(relPath);
      continue;
    }

    writeFileAtomicNoFollow(inspected.absTarget, content);
    overwritten.push(relPath);
  }

  return { host, outDir, created, unchanged, overwritten, conflicts, templates };
}

export function checkTemplates(host, targetDir, { templatesDir = DEFAULT_TEMPLATES_DIR } = {}) {
  const realRoot = assertValidOutDir(targetDir);
  const rendered = renderTemplates(host, templatesDir);
  const checked = Object.keys(rendered);
  const missing = [];
  const drifted = new Set();
  const symlinks = new Set();
  const extra = [];

  for (const [relPath, expected] of Object.entries(rendered)) {
    const inspected = inspectExistingTarget(realRoot, relPath);
    if (inspected.state === 'missing') {
      missing.push(relPath);
    } else if (inspected.state === 'symlink') {
      symlinks.add(inspected.symlinkPath);
    } else if (inspected.state !== 'file') {
      drifted.add(relPath);
    } else {
      const actual = readFileNoFollow(inspected.absTarget);
      if (actual !== expected) {
        drifted.add(relPath);
      }
    }
  }

  // Inspect every ancestor of managed.relDir before readdirSync to avoid traversing symlink parents.
  for (const managed of getManagedDirs(host)) {
    const dirInspected = inspectDirPath(realRoot, managed.relDir);
    if (dirInspected.state === 'symlink') {
      symlinks.add(dirInspected.symlinkPath);
    } else if (dirInspected.state === 'not_dir') {
      drifted.add(dirInspected.path);
    } else if (dirInspected.state === 'dir') {
      const expectedSet = new Set(checked);
      const expectedLower = new Map(checked.map(p => [p.toLowerCase(), p]));
      const actualEntries = fs.readdirSync(dirInspected.absTarget).sort();
      const actualSet = new Set(actualEntries.map(e => `${managed.relDir}/${e}`));
      for (const relPath of checked) {
        if (relPath.startsWith(`${managed.relDir}/`) && !missing.includes(relPath) && !symlinks.has(relPath) && !actualSet.has(relPath)) {
          drifted.add(relPath);
        }
      }
      for (const entry of actualEntries) {
        if (!managed.extRe.test(entry)) continue;
        const relEntry = `${managed.relDir}/${entry}`;
        if (expectedSet.has(relEntry)) continue;
        if (CASE_FOLD && expectedLower.has(relEntry.toLowerCase())) {
          const canonicalPath = expectedLower.get(relEntry.toLowerCase());
          if (!symlinks.has(relEntry) && !symlinks.has(canonicalPath)) {
            drifted.add(canonicalPath);
          }
          continue;
        }
        extra.push(relEntry);
      }
    }
  }

  const driftedList = [...drifted].sort();
  const symlinkList = [...symlinks].sort();
  const extraList = extra.sort();
  const ok = missing.length === 0 && driftedList.length === 0 && symlinkList.length === 0 && extraList.length === 0;
  return {
    host,
    status: ok ? 'ok' : 'failed',
    checked,
    missing,
    drifted: driftedList,
    symlinks: symlinkList,
    extra: extraList,
  };
}

export function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

const USAGE = `Usage: render-templates.mjs --host <github|gitlab> (--manifest | --out <dir> [--overwrite] | --check <dir>) [--templates-dir <dir>]`;

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        host: { type: 'string' },
        manifest: { type: 'boolean', default: false },
        out: { type: 'string' },
        overwrite: { type: 'boolean', default: false },
        check: { type: 'string' },
        'templates-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  if (values.help) {
    console.log(USAGE);
    return;
  }

  const templatesDir = values['templates-dir'] ?? DEFAULT_TEMPLATES_DIR;
  const modes = [values.manifest, values.out !== undefined, values.check !== undefined].filter(Boolean).length;
  if (!values.host || modes !== 1) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  if (values.overwrite && values.out === undefined) {
    console.error(`--overwrite requires --out\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  try {
    if (values.manifest) {
      console.log(JSON.stringify(buildManifest(values.host, templatesDir), null, 2));
      return;
    }
    if (values.out !== undefined) {
      const result = writeTemplates(values.host, values.out, { overwrite: values.overwrite, templatesDir });
      console.log(JSON.stringify(result, null, 2));
      if (result.conflicts.length > 0) {
        process.exitCode = 2;
      }
      return;
    }
    const result = checkTemplates(values.host, values.check, { templatesDir });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'ok') {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(JSON.stringify({ status: 'error', error: err instanceof Error ? err.message : String(err) }));
    process.exitCode = 1;
  }
}

if (isMainScript(import.meta.url)) {
  main();
}
