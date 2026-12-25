#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { Console } from 'node:console';
import fs from 'node:fs';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inspectSetup } from './inspect-setup.mjs';
import { DEFAULT_TEMPLATES_DIR, assertValidOutDir, inspectExistingTarget, isMainScript } from './render-templates.mjs';

function normalizeFilePaths(files) {
  if (!Array.isArray(files)) throw new Error('Expected a files array');
  return Array.from(files, file => {
    if (typeof file !== 'string') throw new Error('Expected non-empty file paths without null bytes');
    const normalized = file.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
    if (!normalized.trim() || normalized === '.' || normalized.includes('\0')) {
      throw new Error('Expected non-empty file paths without null bytes');
    }
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) {
      throw new Error(`Expected repository-relative file path without traversal: ${file}`);
    }
    return normalized;
  });
}

function resolveCommit(git, ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new Error(`Invalid Git ref: ${ref}`);
  return git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
}

function collectChangedFiles(realRoot, { base, head, files }) {
  const git = (...args) => execFileSync('git', ['-C', realRoot, ...args], {
    encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024,
  });
  const gitPaths = (...args) => git(...args).split('\0').slice(0, -1);
  const from = base == null ? null : resolveCommit(git, base);
  const to = head == null ? null : resolveCommit(git, head);

  if (files !== undefined) return normalizeFilePaths(files);

  if (from != null) {
    const rev = to == null ? from : `${from}...${to}`;
    return gitPaths('diff', '--name-only', '--no-renames', '-z', '--ignore-submodules=none', rev, '--');
  }

  const records = gitPaths('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none');
  const paths = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    paths.push(record.slice(3));
    // In -z format the destination comes first, followed by the unprefixed source.
    if (/[RC]/.test(record.slice(0, 2))) paths.push(records[++i]);
  }
  return paths;
}

const CAPTURED_CONSOLE_METHODS = ['log', 'info', 'debug', 'warn', 'error', 'dir', 'table'];
let activeChecks = 0;
let originalConsole;
let originalStdoutWrite;
let originalStderrWrite;
let checkOutput = process.stderr;

// Redirect check-module console and stream writes so CLI JSON output on stdout/stderr stays parseable.
async function withCapturedConsole(fn) {
  if (activeChecks === 0) {
    const capture = new Console(checkOutput, checkOutput);
    originalConsole = {};
    for (const method of CAPTURED_CONSOLE_METHODS) {
      originalConsole[method] = console[method];
      console[method] = capture[method].bind(capture);
    }
    originalStdoutWrite = process.stdout.write;
    process.stdout.write = (...args) => checkOutput.write(...args);
    if (checkOutput !== process.stderr) {
      originalStderrWrite = process.stderr.write;
      process.stderr.write = (...args) => checkOutput.write(...args);
    }
  }
  activeChecks += 1;
  try {
    return await fn();
  } finally {
    activeChecks -= 1;
    if (activeChecks === 0) {
      Object.assign(console, originalConsole);
      process.stdout.write = originalStdoutWrite;
      if (originalStderrWrite) {
        process.stderr.write = originalStderrWrite;
        originalStderrWrite = undefined;
      }
    }
  }
}

function validateCheckResult(result) {
  if (
    result === null || typeof result !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(result))
  ) {
    throw new Error('Expected a plain rollback-check result object');
  }
  const { required, reasons } = result;
  if (typeof required !== 'boolean' || !Array.isArray(reasons) || (required && !reasons.length)) {
    throw new Error('Expected boolean required and a reasons array with at least one reason when required');
  }
  for (const reason of reasons) {
    if (typeof reason !== 'string' || !reason || reason !== reason.trim()) {
      throw new Error('Expected non-empty trimmed rollback-check reasons');
    }
  }
  return { required, reasons };
}

async function invokeCheck(scriptRoot, scriptPath, input) {
  return withCapturedConsole(async () => {
    const { state, absTarget } = inspectExistingTarget(scriptRoot, scriptPath);
    if (state !== 'file') throw new Error(`Unsafe rollback check: ${scriptPath} (${state})`);
    const mod = await import(pathToFileURL(absTarget).href);
    if (typeof mod.default !== 'function') throw new Error('Expected a default rollback-check function');
    return validateCheckResult(await mod.default(input));
  });
}

const RECOVERY_HEADING = /^ {0,3}##\s+Rollback\s*\/\s*Recovery(?:\s*\(optional\))?(?:[ \t]+#+[ \t]*)?\s*$/i;
const NEXT_SECTION_HEADING = /^ {0,3}#{1,2}(?:\s|$)/;
const SUBHEADING = /^ {0,3}#{3,6}(?:\s|$)/;
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>[ \t]?|(?:[-*+]|\d+[.)])(?:[ \t]+|$)))*/;
const EMPTY_SCAFFOLDING = /^(?:\[x?\]|-{3,}|\*{3,}|_{3,})$/i;

function stripHtmlComments(line, state) {
  if (state.inComment) line = '<!--' + line;
  return line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<!--.*?(-->|$)/g, (match, ticks, end) => {
    if (ticks) return match;
    state.inComment = !end;
    return '';
  });
}

function inspectRecoverySection(markdown) {
  let fence = null;
  let listContentIndent = 0;
  const commentState = { inComment: false };
  let inSection = false;
  let hasHeading = false;
  for (let line of markdown.split(/\r\n?|\n/)) {
    const prefix = line.match(CONTAINER_PREFIX)[0];
    const depth = prefix.split('>').length - 1;
    const listItem = /[-*+\d]/.test(prefix);
    const rest = line.slice(prefix.length);
    const leadingIndent = rest.match(/^[ \t]*/)[0].length;
    const [, , marker, info] = rest.match(/^([ \t]*)(`{3,}|~{3,})(.*)$/) ?? [];

    // A quoted fence ends when its blockquote ends, even without a closing marker.
    if (fence && depth >= fence.depth) {
      if (depth === fence.depth && !listItem && marker?.startsWith(fence.marker) &&
          leadingIndent <= fence.maxIndent && !info.trim()) fence = null;
      continue;
    }
    fence = null;

    const isListContinuation = !listItem && leadingIndent >= listContentIndent && listContentIndent > 0;
    if (!commentState.inComment && marker && leadingIndent <= (isListContinuation ? listContentIndent + 3 : 3) &&
        !(marker[0] === '`' && info.includes('`'))) {
      fence = { depth, marker, maxIndent: 3 + (listItem ? prefix.length : isListContinuation ? listContentIndent : 0) };
      continue;
    }

    if (listItem) listContentIndent = prefix.length;
    else if (rest.trim() && leadingIndent < listContentIndent) listContentIndent = 0;

    line = stripHtmlComments(line, commentState);
    if (!inSection) {
      if (RECOVERY_HEADING.test(line)) {
        hasHeading = true;
        inSection = true;
      }
      continue;
    }
    if (NEXT_SECTION_HEADING.test(line)) break;
    const stripped = line.replace(CONTAINER_PREFIX, '');
    if (SUBHEADING.test(stripped)) continue;
    const content = stripped.replace(/\s/g, '');
    if (content && !EMPTY_SCAFFOLDING.test(content)) return { hasHeading: true, hasNote: true };
  }
  return { hasHeading, hasNote: false };
}

function hasRecoveryNote(markdown) {
  return inspectRecoverySection(markdown).hasNote;
}

export async function runRollbackCheck(
  repoDir,
  {
    base, head, files, prBodyFile,
    entrypoint = 'AGENTS.md',
    targetRef,
    templatesDir = DEFAULT_TEMPLATES_DIR,
    recordedTemplatesDir,
    inRepo = false,
    external = false,
    externalDir,
    remote,
    env = process.env,
    homeDir,
  } = {},
) {
  if (head != null && base == null) throw new Error('--head requires --base');
  const normalizedFiles = files === undefined ? undefined : normalizeFilePaths(files);
  const realRoot = assertValidOutDir(repoDir);
  const setup = inspectSetup(realRoot, {
    entrypoint,
    targetRef,
    templatesDir,
    recordedTemplatesDir,
    inRepo,
    external,
    externalDir,
    remote,
    env,
    ...(homeDir !== undefined ? { homeDir } : {}),
  });
  const { activeMode, state, reasons: setupReasons, config, external: externalMeta, rollbackCheckScript } = setup;

  if (activeMode === 'external') {
    if (state === 'blocked') {
      throw new Error(`sandbox_read_blocked: ${setupReasons.join(', ')}`);
    }
    if (['unsafe', 'invalid_json', 'schema_invalid', 'sandbox_blocked'].includes(config.external.status)) {
      throw new Error(`${config.external.path}: ${config.external.status} (${config.external.errors.join('; ')})`);
    }
    if (state === 'broken') {
      throw new Error(`broken_setup: ${setupReasons.join(', ')}`);
    }
    // Never execute rollback modules from an unbound/uninitialized external workspace.
    if (config.external.status !== 'valid' || !setup.intact) {
      return { configured: false, scriptPath: null, required: false, reasons: [], prBodyChecked: false, prBodyValid: null };
    }
    if (externalMeta.remoteAmbiguous) {
      throw new Error('ambiguous_remote: pass --remote <name> to select the canonical binding');
    }
    const { path: scriptPath, status } = rollbackCheckScript;
    if (status === 'sandbox_blocked' || status === 'missing' || status === 'unsafe') {
      throw new Error(`${status}_rollback_check_script: ${scriptPath}`);
    }
    if (status === 'none') {
      return { configured: false, scriptPath: null, required: false, reasons: [], prBodyChecked: false, prBodyValid: null };
    }
    const scriptRoot = assertValidOutDir(externalMeta.externalDir);
    const { required, reasons } = await invokeCheck(scriptRoot, scriptPath, {
      base: base ?? null, head: head ?? null, files: collectChangedFiles(realRoot, { base, head, files: normalizedFiles }),
    });
    // On external non-OFIDD repos, validate the OFIDD heading when present; otherwise defer
    // upstream-native recovery heading validation to semantic review instead of false-failing.
    let prBodyChecked = false;
    let prBodyValid = null;
    if (required && prBodyFile !== undefined) {
      const recovery = inspectRecoverySection(fs.readFileSync(prBodyFile, 'utf8'));
      if (recovery.hasHeading) {
        prBodyChecked = true;
        prBodyValid = recovery.hasNote;
      }
    }
    return { configured: true, scriptPath, required, reasons, prBodyChecked, prBodyValid };
  }

  for (const file of [config.main, config.local]) {
    if (['unsafe', 'invalid_json', 'schema_invalid'].includes(file.status)) {
      throw new Error(`${file.path}: ${file.status} (${file.errors.join('; ')})`);
    }
  }
  if (state === 'broken') {
    const blocking = setupReasons.filter(r => r !== 'missing_ofidd_config');
    if (blocking.length) {
      throw new Error(`broken_setup: ${blocking.join(', ')}`);
    }
  }
  const { path: scriptPath, status } = rollbackCheckScript;
  if (status === 'missing' || status === 'unsafe') {
    throw new Error(`${status}_rollback_check_script: ${scriptPath}`);
  }
  if (status === 'none') {
    return { configured: false, scriptPath: null, required: false, reasons: [], prBodyChecked: false, prBodyValid: null };
  }

  const { required, reasons } = await invokeCheck(realRoot, scriptPath, {
    base: base ?? null, head: head ?? null, files: collectChangedFiles(realRoot, { base, head, files: normalizedFiles }),
  });
  const prBodyChecked = required && prBodyFile !== undefined;
  const prBodyValid = prBodyChecked ? hasRecoveryNote(fs.readFileSync(prBodyFile, 'utf8')) : null;
  return { configured: true, scriptPath, required, reasons, prBodyChecked, prBodyValid };
}

const USAGE = `Usage: run-rollback-check.mjs [--repo <dir>] [--base <ref> [--head <ref>]] [--files-json <json-array>]
  [--pr-body-file <path>] [--entrypoint <relPath>] [--target-ref <ref>] [--templates-dir <dir>]
  [--recorded-templates-dir <dir>] [--in-repo | --external] [--external-dir <dir>] [--remote <name>] [-h|--help]
Imports the repository or external rollback check and calls its default export with { base, head, files } (Node.js >= 20).`;

async function main() {
  let diagnostics = '';
  checkOutput = new Writable({ write(chunk, _, done) { diagnostics += chunk; done(); } });
  try {
    const { values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: 'string', default: '.' },
        base: { type: 'string' },
        head: { type: 'string' },
        'files-json': { type: 'string' },
        'pr-body-file': { type: 'string' },
        entrypoint: { type: 'string', default: 'AGENTS.md' },
        'target-ref': { type: 'string' },
        'templates-dir': { type: 'string' },
        'recorded-templates-dir': { type: 'string' },
        'in-repo': { type: 'boolean', default: false },
        external: { type: 'boolean', default: false },
        'external-dir': { type: 'string' },
        remote: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      console.log(USAGE);
      return;
    }
    const result = await runRollbackCheck(values.repo, {
      base: values.base,
      head: values.head,
      files: values['files-json'] === undefined ? undefined : JSON.parse(values['files-json']),
      prBodyFile: values['pr-body-file'],
      entrypoint: values.entrypoint,
      targetRef: values['target-ref'],
      templatesDir: values['templates-dir'],
      recordedTemplatesDir: values['recorded-templates-dir'],
      inRepo: values['in-repo'],
      external: values.external,
      externalDir: values['external-dir'],
      remote: values.remote,
    });
    if (diagnostics) process.stderr.write(diagnostics);
    console.log(JSON.stringify(result));
    if (result.prBodyValid === false) process.exitCode = 2;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ status: 'error', error, diagnostics: diagnostics || undefined }));
    process.exitCode = 1;
  }
}

if (isMainScript(import.meta.url)) {
  await main();
}
