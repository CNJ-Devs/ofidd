#!/usr/bin/env node
import { isUtf8 } from 'node:buffer';
import { fork, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { parseArgs } from 'node:util';
import {
  buildSanitizedGitEnv, inspectSetup, loadProjectSchemas, parseGitignoreRules, validateAgainstSchema, validateProjectConfig,
} from './inspect-setup.mjs';
import { sanitizeErrorMessage, validateCheckResult } from './rollback-check-worker.mjs';
import {
  CASE_FOLD, assertSafeRelativeTarget, assertValidOutDir, inspectExistingTarget, isMainScript, readFileNoFollowVerified,
} from './render-templates.mjs';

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

export function gitReader(root, env) {
  const gitEnv = { ...buildSanitizedGitEnv(env), GIT_NO_LAZY_FETCH: '1' };
  const isolatedEnv = { ...gitEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };
  return (args, { binary = false, statuses = [0], isolated = false } = {}) => {
    const result = spawnSync('git', ['-C', root, '--no-replace-objects', '-c', 'core.warnAmbiguousRefs=true', ...args], {
      env: isolated ? isolatedEnv : gitEnv,
      maxBuffer: 128 * 1024 * 1024, encoding: binary ? 'buffer' : 'utf8',
    });
    if (result.error) throw result.error;
    if (!statuses.includes(result.status)) throw new Error(result.stderr.toString().trim() || `git ${args[0]} failed`);
    if (args[0] === 'rev-parse' && /ambiguous/i.test(result.stderr)) throw new Error(result.stderr.trim());
    return result.stdout;
  };
}

export const configPath = '.ofidd/config.json';
export const defaultRollback = '.ofidd/scripts/rollback-check.mjs';
export const defaultPolicy = '.ofidd/change-tiering-policy.json';
export const isRegular = mode => mode === '100644' || mode === '100755';

export function gitEntries(git, ref, ...paths) {
  // A nested pathspec can otherwise hide a requested ancestor tree.
  const args = ref ? ['ls-tree', paths.length ? '-zt' : '-rz', '--full-tree', ref] : ['ls-files', '--stage', '-z'];
  if (paths.length) args.push('--', ...paths);
  const files = new Map();
  for (const entry of git(['--literal-pathspecs', ...args]).split('\0').slice(0, -1)) {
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

export function changeScope(git, { base, head }) {
  if (head != null && base == null) throw new Error('--head requires --base');
  const resolve = ref => {
    if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new Error(`Invalid Git ref: ${ref}`);
    return git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
  };
  const to = head == null ? null : resolve(head);
  const baseCommit = base == null ? null : resolve(base);
  // Git recognizes its empty tree without writing it into an unborn repository.
  const start = baseCommit ? git(['merge-base', baseCommit, to ?? 'HEAD']).trim()
    : git(['rev-parse', '--verify', '--quiet', 'HEAD'], { statuses: [0, 1] }).trim()
      || git(['hash-object', '-t', 'tree', '--stdin']).trim();
  return { start, to, baseCommit };
}

const precedenceError = 'In-repo setup takes precedence over external mode';

function hasBuiltInSetup(root, git, ref, entrypoint) {
  const ignorePath = '.ofidd/.gitignore';
  if (!ref) {
    const present = file => inspectExistingTarget(root, file).state !== 'missing';
    const pointer = inspectExistingTarget(root, entrypoint);
    return present(configPath) || present(ignorePath) ||
      (pointer.state === 'file' && /\bofidd\b/i.test(readFileNoFollowVerified(root, entrypoint))) ||
      (pointer.state === 'symlink' && (pointer.symlinkPath !== entrypoint || /\bofidd\b/i.test(fs.readlinkSync(pointer.absTarget))));
  }
  const entries = gitEntries(git, ref, configPath, ignorePath, entrypoint);
  const pointer = entries.get(entrypoint);
  const pointerBlob = isRegular(pointer?.mode) || pointer?.mode === '120000';
  return entries.has(configPath) || entries.has(ignorePath) ||
    (pointerBlob && /\bofidd\b/i.test(git(['cat-file', 'blob', pointer.oid])));
}

export function inspectRollbackSetup(root, git, scope, options, inspected) {
  const explicit = options.external || options.externalDir !== undefined;
  if (!scope?.baseCommit) {
    const setup = inspected ?? inspectSetup(root, options);
    if (explicit && setup.activeMode !== 'external') throw new Error(precedenceError);
    return setup;
  }
  const entrypoint = options.entrypoint ?? 'AGENTS.md';
  const { mainSchema } = loadProjectSchemas(options.templatesDir);
  if (!validateAgainstSchema(entrypoint, mainSchema.$defs.repoRelPath, mainSchema).valid) {
    throw new Error('Invalid entrypoint path: ' + entrypoint);
  }
  const builtIn = { activeMode: 'in-repo', entrypoint: { path: entrypoint } };
  if (options.inRepo || hasBuiltInSetup(root, git, scope.baseCommit, entrypoint)) {
    if (explicit) throw new Error(precedenceError);
    return builtIn;
  }

  // Only use binding metadata here. The checkout's active mode may describe an unrelated branch.
  const setup = inspected ?? inspectSetup(root, options);
  const binding = setup.external;
  const { config, safety, remoteAmbiguous, bindingPresent } = binding;
  const blocked = binding.probeSandboxBlocked || setup.sandboxBlocked || safety.sandboxBlocked ||
    config.status === 'sandbox_blocked' || binding.prepDraftsState === 'blocked';
  if (!explicit && !blocked && !binding.hasExistingBinding) return builtIn;
  if (hasBuiltInSetup(root, git, scope.to, entrypoint)) throw new Error(precedenceError);
  const optional = [binding.rulesFile, binding.localRulesFile, binding.rollbackCheckScript, binding.changeTieringPolicyFile];
  if (blocked || optional.some(file => file.status === 'sandbox_blocked')) throw new Error('sandbox_read_blocked: external binding');
  if (remoteAmbiguous && binding.hasExistingBinding) throw new Error('ambiguous_remote: select the external binding with --remote');
  if (!safety.safe || (!bindingPresent && config.status !== 'missing') || setup.globalRulesFile.status === 'unsafe' ||
      optional.some(file => !['ok', 'none'].includes(file.status))) {
    throw new Error('Unsafe or invalid external binding: ' + (safety.reason ?? config.status));
  }
  return {
    ...setup, activeMode: 'external', intact: bindingPresent, state: bindingPresent ? null : 'uninitialized', reasons: [],
    rollbackCheckScript: binding.rollbackCheckScript, changeTieringPolicyFile: binding.changeTieringPolicyFile,
  };
}

export function policyDocument(data, schema) {
  const text = data.toString('utf8').trimStart();
  if (!text.startsWith('{')) return null;
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  return validateAgainstSchema(doc, schema).valid ? doc : null;
}

function checkTrustedPaths(config, entrypoint, policyPath, rollbackPath, fold) {
  const key = file => fold ? file.toLowerCase() : file;
  const reserved = new Set([
    configPath, '.ofidd/config.local.json', '.ofidd/.gitignore', '.gitignore', entrypoint,
    '.ofidd/rules.md', '.ofidd/rules.local.md', config.rulesFile, ...Object.keys(config.templates ?? {}),
  ].filter(Boolean).map(key));
  for (const file of [rollbackPath, policyPath]) {
    const name = key(file);
    if (reserved.has(name) || /^\.ofidd\/(prep|runtime)(\/|$)/.test(name) ||
        (name.startsWith('.ofidd/') && name.toLowerCase().includes('.local.'))) {
      throw new Error(`Trusted base path collision: ${file}`);
    }
    reserved.add(name);
  }
}

function validateTrustedIgnores(git, commit, files, caseInsensitive) {
  const ignores = new Map();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 0; i < parts.length; i++) ignores.set([...parts.slice(0, i), '.gitignore'].join('/'), []);
  }
  const entries = gitEntries(git, commit, ...ignores.keys());
  for (const file of ignores.keys()) {
    const entry = entries.get(file);
    if (!entry) continue;
    if (!isRegular(entry.mode)) throw new Error('Unsafe trusted base ignore file: ' + file);
    ignores.set(file, parseGitignoreRules(git(['cat-file', 'blob', entry.oid]), { caseInsensitive }));
  }
  for (const file of files) {
    const parts = file.split('/');
    for (let end = 1; end <= parts.length; end++) {
      let ignored = false;
      for (let depth = 0; depth < end; depth++) {
        const rules = ignores.get([...parts.slice(0, depth), '.gitignore'].join('/'));
        const relative = parts.slice(depth, end).join('/');
        for (const rule of rules) {
          if ((!rule.dirOnly || end < parts.length) && rule.regex.test(relative)) ignored = !rule.negated;
        }
      }
      if (ignored) throw new Error('Ignored file in trusted base: ' + file);
    }
  }
}

const expressionPrefix = /^(?:=>|\.\.\.|[=([,!?&|+*%<>^~/-]|return|throw|yield|await|void|typeof|delete|in|instanceof|case|new|default|extends)$/;
const methodPrefix = new Set(['{', ';', ',', 'static', 'async', 'get', 'set', '*', ']']);
const memberAccess = new Set(['.', '?.', '#']);
const identifier = /^(?:[\p{ID_Start}$_]|\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\}))/u;
const lineTerminator = /[\r\n\u2028\u2029]/;

function expressionBefore(code, index) {
  return !memberAccess.has(code[index - 2]) && expressionPrefix.test(code[index - 1]);
}

function braceContext(code, expressionMarkers, lineBreaks, closedParen, classStart) {
  function startsExpression(index) {
    const prefix = code[index - 1] ?? '';
    if (lineBreaks.has(index) && (prefix === 'yield' || prefix === 'return')) return false;
    return expressionMarkers.has(index - 1) || prefix.endsWith('${') || expressionBefore(code, index);
  }
  // A declaration may precede a regex statement. An expression can be a dividend.
  function body(kind, start) {
    const exported = code[start - 1] === 'default' && code[start - 2] === 'export';
    return { kind, regexAfter: exported || !startsExpression(start) };
  }
  if (closedParen !== undefined) {
    let start = closedParen - 1;
    if (code[start] !== 'function' && identifier.test(code[start] ?? '')) start--;
    if (code[start] === '*') start--;
    if (code[start] === 'function' && !memberAccess.has(code[start - 1])) {
      return body('block', code[start - 1] === 'async' && !lineBreaks.has(start) ? start - 1 : start);
    }
  }
  if (code.at(-1) === '=>') return { kind: 'block', regexAfter: true };
  const object = startsExpression(code.length);
  if (classStart !== undefined && !object) return body('class', classStart);
  return { kind: object ? 'object' : 'block', regexAfter: !object };
}

function forHeader(code, open) {
  const start = code[open - 1] === 'await' ? open - 2 : open - 1;
  return code[start] === 'for' && !memberAccess.has(code[start - 1]);
}

function endsJump(code, lineBreaks) {
  const last = code.length - 1;
  if (memberAccess.has(code[last - 1])) return false;
  if (['break', 'continue', 'debugger'].includes(code[last])) return true;
  return identifier.test(code[last]) && !lineBreaks.has(last) && !memberAccess.has(code[last - 2]) &&
    ['break', 'continue'].includes(code[last - 1]);
}

// Match the clause immediately before a top-level "from", including combined default imports.
function endsModuleClause(code, closedBrace) {
  let start = code.length - 1;
  if (code[start] === '}') start = closedBrace?.start;
  else if (code[start - 1] === 'as' && code[start - 2] === '*') start -= 2;
  if (start === undefined) return false;
  const named = code[start] === '{' || code[start] === '*';
  if (named && code[start - 1] === ',') start -= 2;
  const declaration = code[start - 1];
  return !memberAccess.has(code[start - 2]) &&
    ((declaration === 'import' && (named || identifier.test(code[start]))) || (declaration === 'export' && named));
}

// Keep strings, comments and regex literals opaque, but scan expressions inside templates.
function moduleTokens(source) {
  const token = new RegExp([
    /\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\//,
    /"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n])*'/,
    /=>|\.\.\.|\?\.(?![0-9])|\+\+|--/,
    /#?(?:[\p{ID_Start}$_]|\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\}))(?:[\p{ID_Continue}$\u200c\u200d]|\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\}))*/u,
    /0(?:[xX][\da-fA-F_]+|[oO][0-7_]+|[bB][01_]+)n?|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?n?/,
    /\S/,
  ].map(part => part.source).join('|'), 'uy');
  const pattern = /\/(?:\\.|\[(?:\\.|[^\]\\\r\n\u2028\u2029])*\]|[^/\\[\r\n\u2028\u2029])+\/[a-z]*/y;
  const template = /(?:\\[\s\S]|[^`$\\]|\$(?!\{))*(?:`|\$\{)/y;
  const code = [];
  const specifiers = new Set();
  let fromClause = false;
  const braces = [];
  const parens = [];
  const ternaries = [];
  const classes = [];
  const declarations = new Map();
  const lineBreaks = new Set();
  let brackets = 0;
  const expressionMarkers = new Set();
  let sawNewline = false, postfixUpdate = false;
  let closedParen, closedBrace;
  const hashbang = /^#![^\r\n\u2028\u2029]*/.exec(source);
  for (let i = hashbang?.[0].length ?? 0; i < source.length;) {
    const char = source[i];
    const depth = braces.length + parens.length + brackets;
    if (char === '}' || char === ')' || char === ']') {
      declarations.delete(depth);
      const nextDepth = depth - 1;
      while (classes.at(-1)?.depth > nextDepth) classes.pop();
    }
    token.lastIndex = i;
    let word = token.exec(source)[0];
    if (/^\s|^\/[/\*]/.test(word)) {
      sawNewline ||= lineTerminator.test(word);
      i += word.length;
      continue;
    }
    const previous = code.at(-1) ?? '';
    const yieldBreak = sawNewline && previous === 'yield' && !memberAccess.has(code.at(-2));
    if (sawNewline && declarations.get(depth) === 'initialized' &&
        word !== ',' && !(word === ':' && ternaries.at(-1) === depth) &&
        (closedBrace?.regexAfter || yieldBreak || (postfixUpdate && ['(', '[', '`'].includes(word)))) {
      declarations.delete(depth);
    }
    if (char === '`' || (char === '}' && braces.at(-1)?.kind === 'template')) {
      if (char === '}') braces.pop();
      else if (sawNewline && declarations.get(depth) === 'uninitialized') declarations.delete(depth);
      template.lastIndex = i + 1;
      const part = template.exec(source)?.[0];
      if (!part) break;
      if (part.endsWith('${')) braces.push({ kind: 'template' });
      sawNewline = fromClause = postfixUpdate = false;
      code.push(char + part);
      closedParen = closedBrace = undefined;
      i = template.lastIndex;
      continue;
    }
    if (sawNewline) lineBreaks.add(code.length);
    const member = memberAccess.has(previous);
    const declaration = declarations.get(depth);
    const afterControl = closedParen !== undefined && !memberAccess.has(code[closedParen - 2]) &&
      (['if', 'while', 'with'].includes(code[closedParen - 1]) || forHeader(code, closedParen));
    const canStartRegex = afterControl || closedBrace?.regexAfter || expressionMarkers.has(code.length - 1) ||
      (sawNewline && (declaration === 'uninitialized' || specifiers.has(code.length - 1) || endsJump(code, lineBreaks))) ||
      previous.endsWith('${') || expressionBefore(code, code.length) || ['', '{', ':', ';'].includes(previous) ||
      (!memberAccess.has(code.at(-2)) && ['else', 'do'].includes(previous));
    if (word === '/' && canStartRegex) {
      pattern.lastIndex = i;
      word = pattern.exec(source)?.[0] ?? word;
    }
    i += word.length;
    if (depth === 0 && (word[0] === "'" || word[0] === '"') &&
        (fromClause || (previous === 'import' && !memberAccess.has(code.at(-2))))) specifiers.add(code.length);
    fromClause = depth === 0 && word === 'from' && endsModuleClause(code, closedBrace);
    const loop = parens.at(-1);
    if (loop?.forHeader && loop.depth === depth) {
      if (word === ';' || word === '=') loop.forHeader = false;
      if (word === 'of' && (identifier.test(previous) || previous.startsWith('#') || [')', ']', '}'].includes(previous)) &&
          !expressionBefore(code, code.length) &&
          !(code.length === loop.start + 2 && ['const', 'let', 'var'].includes(previous))) {
        expressionMarkers.add(code.length);
        loop.forHeader = false;
      }
    }
    const frame = braces.at(-1);
    const parent = frame?.kind;
    const expression = !yieldBreak && (expressionBefore(code, code.length) || expressionMarkers.has(code.length - 1));
    const prefixUpdate = ['++', '--'].includes(word) && (sawNewline || canStartRegex);
    postfixUpdate = ['++', '--'].includes(word) && !prefixUpdate;
    if (prefixUpdate) expressionMarkers.add(code.length);
    // Only a comma at the declaration's own depth starts another binding.
    if ((word === 'let' || word === 'var') && !member && parent !== 'class' && parent !== 'object') {
      declarations.set(depth, 'binding');
    } else if (declaration) {
      if (word === ',') declarations.set(depth, 'binding');
      else if (word === '=') declarations.set(depth, 'initialized');
      else if (declaration === 'binding' && identifier.test(word)) declarations.set(depth, 'uninitialized');
      else if (word === ';' || declaration === 'uninitialized') declarations.delete(depth);
      else if (sawNewline && !member && !expression &&
          (memberAccess.has(code.at(-2)) || !['function', 'class'].includes(previous))) {
        const startsStatement = identifier.test(word) && !['in', 'instanceof', 'extends'].includes(word);
        if (startsStatement || word.startsWith('#') || /^['"\d~]|^\.\d|^\+\+|^--/.test(word) || (word === '!' && source[i] !== '=')) {
          declarations.delete(depth);
        }
      }
    }
    // Nested expressions in an extends clause may contain their own classes and braces.
    const pending = classes.at(-1);
    if (pending && word !== '{' && word !== 'extends') {
      const offset = code.length - pending.start;
      if ((offset === 1 && !identifier.test(word)) || (offset === 2 && previous !== 'extends')) classes.pop();
    }
    // A class body admits class expressions, but a bare class token names a member.
    if (parent === 'class' && frame.depth === depth && identifier.test(word) &&
        (['{', ';', '}', 'static'].includes(previous) || (sawNewline && (frame.field === code.length - 1 || !expression)))) {
      frame.field = code.length;
    }
    if (word === 'class' && !member && frame?.field !== code.length && (parent !== 'class' || expression)) {
      classes.push({ start: code.length, depth });
    }
    if (word === '{') {
      const header = classes.at(-1);
      const context = braceContext(code, expressionMarkers, lineBreaks, closedParen,
        header?.depth === depth ? header.start : undefined);
      if (context.kind === 'class') classes.pop();
      if (sawNewline && declaration === 'initialized' && context.kind === 'block' && context.regexAfter && !expression) {
        declarations.delete(depth);
      }
      if (context.kind === 'block' && closedParen !== undefined && code[closedParen - 1] === 'import') {
        const prefix = code[closedParen - 2];
        if ((parent === 'object' && methodPrefix.has(prefix)) ||
            (parent === 'class' && !['=', ':', '.', '?.'].includes(prefix))) code[closedParen - 1] = 'method';
      }
      braces.push({ ...context, start: code.length, depth: depth + 1 });
    }
    if (word === '?' && source[i] !== '?' && previous !== '?') ternaries.push(depth);
    if (word === ':') {
      const conditional = ternaries.at(-1) === depth;
      if (conditional) ternaries.pop();
      if (conditional || braces.at(-1)?.kind === 'object') expressionMarkers.add(code.length);
    }
    if (word === '[') brackets++;
    if (word === ']') brackets--;
    if (word === '(') parens.push({ start: code.length, depth: depth + 1, forHeader: forHeader(code, code.length) });
    closedParen = word === ')' ? parens.pop()?.start : undefined;
    sawNewline = false;
    closedBrace = word === '}' ? braces.pop() : undefined;
    code.push(word);
  }
  return { code, specifiers };
}

function* relativeImports(bytes) {
  const { code, specifiers } = moduleTokens(bytes.toString('utf8'));
  for (let i = 0; i < code.length; i++) {
    const dynamic = code[i] === 'import' && code[i + 1] === '(' && !memberAccess.has(code[i - 1]);
    if (!dynamic && !specifiers.has(i)) continue;
    let start = dynamic ? i + 2 : i;
    let wrappers = 0;
    while (dynamic && code[start] === '(') {
      wrappers++;
      start++;
    }
    const literal = code[start];
    const quoted = literal && ['"', "'", '`'].includes(literal[0]) && literal.length >= 2 &&
      literal.endsWith(literal[0]);
    if (dynamic) {
      let end = start + 1;
      while (wrappers && code[end] === ')') {
        wrappers--;
        end++;
      }
      if (!quoted || wrappers || ![')', ','].includes(code[end])) {
        throw new Error('Non-literal dynamic import in rollback dependency graph');
      }
    }
    if (!quoted) continue;
    const specifier = literal.slice(1, -1).replace(/\\(?:\r\n?|[\n\u2028\u2029]|u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|(.))/g,
      (escape, point, unicode, hex, char) => {
        if (lineTerminator.test(escape[1])) return '';
        if (char) return ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' })[char] ?? char;
        const value = Number.parseInt(point ?? unicode ?? hex, 16);
        return value <= 0x10ffff ? String.fromCodePoint(value) : '\uFFFD';
      });
    if (/^\.\.?\//.test(specifier)) yield specifier;
  }
}

export function rollbackGraph(rollbackPath, script, policyPath, policySchema, read, strict = false) {
  const files = new Map();
  if (!script) return files;
  files.set(rollbackPath, script);
  const excluded = new Set([policyPath, defaultPolicy].filter(Boolean).map(file => file.normalize('NFC').toLowerCase()));
  for (const [parent, bytes] of files) {
    for (const specifier of relativeImports(bytes)) {
      let file;
      try {
        const relative = decodeURIComponent(specifier.split(/[?#]/, 1)[0]);
        file = path.posix.join(path.posix.dirname(parent), relative);
      } catch {}
      if (files.has(file)) continue;
      const safe = file && file.split('/').every(part => part && part !== '.' && part !== '..') &&
        !/[\\\0\uFFFD]/.test(file) && !/(^|\/)\.git\.*(\/|$)/i.test(file) &&
        !excluded.has(file.normalize('NFC').toLowerCase());
      const data = safe && read(file);
      if (!data || policyDocument(data, policySchema)) {
        if (strict) throw new Error('Missing or unsafe trusted rollback import: ' + specifier);
        continue;
      }
      files.set(file, data);
    }
  }
  return files;
}

export function readTrustedGovernance(git, commit, templatesDir, entrypoint = 'AGENTS.md') {
  const { mainSchema, policySchema } = loadProjectSchemas(templatesDir);
  const defaults = new Set([configPath, defaultPolicy, defaultRollback]);
  const entries = gitEntries(git, commit, ...defaults, '.ofidd', '.ofidd/scripts');
  function blob(file, required) {
    const entry = (defaults.has(file) ? entries : gitEntries(git, commit, file)).get(file);
    if (!entry && !required) {
      // A symlink or gitlink ancestor can hide a missing default from ls-tree.
      const parent = path.posix.dirname(file);
      const ancestor = entries.get(parent);
      if (!ancestor || ancestor.mode === '040000') return null;
    }
    if (!isRegular(entry?.mode)) throw new Error(`Missing or unsafe trusted base file: ${file}`);
    return git(['cat-file', 'blob', entry.oid], { binary: true });
  }
  function document(raw, file, schema, validate = validateAgainstSchema) {
    let value;
    try {
      if (isUtf8(raw)) value = JSON.parse(raw);
    } catch {}
    if (!validate(value, schema).valid) throw new Error(`Invalid trusted base file: ${file}`);
    return value;
  }
  const rawConfig = blob(configPath, false);
  const config = rawConfig ? document(rawConfig, configPath, mainSchema, validateProjectConfig) : {};
  const policyPath = config.changeTieringPolicyFile ?? defaultPolicy;
  const rollbackPath = config.rollbackCheckScript ?? defaultRollback;
  const fold = CASE_FOLD || git(['config', '--type=bool', '--get', 'core.ignorecase'], { statuses: [0, 1] }).trim() === 'true';
  checkTrustedPaths(config, entrypoint, policyPath, rollbackPath, fold);
  const raw = blob(policyPath, config.changeTieringPolicyFile !== undefined);
  const policy = raw ? document(raw, policyPath, policySchema) : { dimensions: [] };
  const ids = [...policy.dimensions, ...(policy.protectedPaths ?? [])].map(item => item.id);
  if (new Set(ids).size !== ids.length) throw new Error(`Duplicate trusted base policy id: ${policyPath}`);
  const script = blob(rollbackPath, config.rollbackCheckScript !== undefined);
  const rollbackFiles = rollbackGraph(rollbackPath, script, policyPath, policySchema, file => blob(file, true), true);
  const tracked = [rawConfig && configPath, raw && policyPath, ...rollbackFiles.keys()].filter(Boolean);
  if (tracked.length) validateTrustedIgnores(git, commit, tracked, fold);
  return { config: rawConfig && config, policy, policyPath, raw, rollbackPath, rollbackFiles };
}

// Committed diffs share only objects with the source repository, never its config, attributes overrides or index.
export function withIsolatedGitDir(objects, commit, read) {
  if (/[\r\n]/.test(objects)) throw new Error('Unsupported Git objects directory');
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofidd-attributes-'));
  try {
    const gitDir = path.join(dir, 'git');
    const write = (file, data) => fs.writeFileSync(path.join(gitDir, file), data, { flag: 'wx', mode: 0o400 });
    fs.mkdirSync(path.join(gitDir, 'objects/info'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(gitDir, 'refs'), { mode: 0o700 });
    write('HEAD', commit + '\n');
    write('objects/info/alternates', objects + '\n');
    if (commit.length === 64) write('config', '[core]\nrepositoryformatversion = 1\n[extensions]\nobjectformat = sha256\n');
    return read(gitDir, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function collectChangedFiles(git, scope, files) {
  if (files !== undefined) return files;
  const gitPaths = (...args) => git(args).split('\0').slice(0, -1);
  if (scope) {
    const range = [scope.start, scope.to].filter(Boolean);
    const args = ['diff', '--name-only', '--no-renames', '-z', '--ignore-submodules=none', ...range, '--'];
    if (!scope.to) return gitPaths(...args);
    const objects = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects']).slice(0, -1);
    return withIsolatedGitDir(objects, scope.to, gitDir =>
      git(['--git-dir=' + gitDir, ...args], { isolated: true }).split('\0').slice(0, -1)
        .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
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

let checkOutput = process.stderr;

// Validate the worker's report against the decision made in the parent.
function verificationReport(report, configured, shouldVerify) {
  if (!report || report.configured !== configured) throw new Error('Inconsistent rollback verifier configuration');
  if (Object.keys(report).some(key => !['configured', 'status', 'reasons'].includes(key))) {
    throw new Error('Unexpected rollback verification report field');
  }
  const { status, reasons } = report;
  const expected = !shouldVerify ? ['not_run'] : !configured ? ['absent'] : ['verified', 'failed', 'invalid', 'error'];
  if (!expected.includes(status)) throw new Error('Unexpected rollback verification status');
  if (!Array.isArray(reasons)) throw new Error('Missing rollback verification reasons');
  if (reasons.some(reason => typeof reason !== 'string' || !reason || reason !== reason.trim())) {
    throw new Error('Invalid rollback verification reason');
  }
  if ((!shouldVerify || !configured) && reasons.length) throw new Error('Unexpected reasons for inactive rollback verification');
  if (['invalid', 'error'].includes(status) && reasons.length !== 1) throw new Error('Expected one rollback verification diagnostic');
  return { configured, status, reasons };
}

function captureDiagnostics(stream) {
  const decoder = new StringDecoder('utf8');
  let flushed = false;
  function flush() {
    if (flushed) return;
    flushed = true;
    const tail = decoder.end();
    if (tail) checkOutput.write(tail);
  }
  stream.on('data', chunk => {
    const text = decoder.write(chunk);
    if (text) checkOutput.write(text);
  });
  stream.once('end', flush);
  return flush;
}

// A new process gives every invocation a fresh module graph and captures inherited file descriptors.
function invokeCheck(scriptRoot, scriptPath, input, { repoRoot, forceVerify, onTrigger, prBodyFile, external, trusted }) {
  if (!path.isAbsolute(repoRoot)) throw new Error('Expected an absolute repository root for the rollback check');
  const target = inspectExistingTarget(scriptRoot, scriptPath);
  if (target.state !== 'file') throw new Error(`Unsafe rollback check: ${scriptPath} (${target.state})`);
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./rollback-check-worker.mjs', import.meta.url), [], {
      cwd: repoRoot, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const flushStdout = captureDiagnostics(child.stdout);
    const flushStderr = captureDiagnostics(child.stderr);
    let trigger, verification, failure, configured, shouldVerify, timer, cleanupSignal;
    let drainTimer, settled = false;

    // Allow a final report's diagnostics to drain. A hook may keep a timer open or ignore termination.
    function terminate() {
      if (child.kill('SIGTERM')) cleanupSignal = 'SIGTERM';
      timer = setTimeout(() => {
        if (child.kill('SIGKILL')) cleanupSignal = 'SIGKILL';
      }, 500).unref();
    }
    function abort(error) {
      failure ??= error;
      if (!timer) terminate();
    }
    child.on('error', abort);
    child.on('message', message => {
      if (failure || settled) return;
      try {
        if (!message || typeof message !== 'object') throw new Error('Invalid rollback worker message');
        if (verification) throw new Error('Duplicate rollback worker report');
        if (message.error !== undefined) {
          failure ??= new Error(message.error);
        } else if (!trigger) {
          if (typeof message.configured !== 'boolean') throw new Error('Missing rollback verifier configuration');
          configured = message.configured;
          trigger = triggerResult(scriptPath, validateCheckResult(message.check), prBodyFile, external);
          onTrigger?.(trigger);
          shouldVerify = trigger.required || forceVerify === true;
          child.send(shouldVerify);
          return;
        } else {
          verification = verificationReport(message.verification, configured, shouldVerify);
        }
        timer = setTimeout(terminate, 500).unref();
      } catch (error) {
        abort(error);
      }
    });
    function settle(code, signal) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      flushStdout();
      flushStderr();
      const cleanedUp = signal && signal === cleanupSignal;
      if (!verification || (code !== 0 && !cleanedUp) || failure) {
        const error = failure ?? new Error(`Rollback check exited unexpectedly (${signal ?? code})`);
        if (!shouldVerify || !configured) return reject(error);
        verification = { configured: true, status: 'error', reasons: [sanitizeErrorMessage(error, scriptRoot)] };
      }
      resolve({ ...trigger, verified: verification.status === 'verified', verification });
    }
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      // A detached descendant can keep the pipes open long after the worker exits.
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(code, signal);
      }, 250).unref();
    });
    child.once('close', settle);
    child.send({ scriptRoot, scriptPath, input, trusted });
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

function noCheck({ forceVerify, onTrigger }) {
  const trigger = { configured: false, scriptPath: null, required: false, reasons: [], prBodyChecked: false, prBodyValid: null };
  onTrigger?.(trigger);
  return {
    ...trigger, verified: false,
    verification: { configured: false, status: forceVerify === true ? 'absent' : 'not_run', reasons: [] },
  };
}

function triggerResult(scriptPath, check, prBodyFile, external) {
  const recovery = check.required && prBodyFile !== undefined
    ? inspectRecoverySection(fs.readFileSync(prBodyFile, 'utf8')) : null;
  // External repositories can use upstream-native headings subject to semantic review.
  const prBodyChecked = recovery !== null && (!external || recovery.hasHeading);
  return { configured: true, scriptPath, ...check, prBodyChecked, prBodyValid: prBodyChecked ? recovery.hasNote : null };
}

export async function runTrustedRollbackCheck({ rollbackPath, rollbackFiles }, input, prBodyFile, options = {}) {
  if (!rollbackFiles.size) return noCheck(options);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofidd-rollback-'));
  try {
    for (const [relative, bytes] of rollbackFiles) {
      const target = assertSafeRelativeTarget(dir, relative).absTarget;
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o400 });
    }
    return await invokeCheck(dir, rollbackPath, input, { ...options, prBodyFile, trusted: true, external: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function runRollbackCheck(repoDir, options = {}) {
  const { base, head, env } = options;
  if (head != null && base == null) throw new Error('--head requires --base');
  const realRoot = assertValidOutDir(repoDir);
  const git = gitReader(realRoot, env);
  if (base != null && git(['rev-parse', '--show-prefix']).trim()) throw new Error('--repo must be the worktree root');
  const scope = base == null ? null : changeScope(git, options);
  const setup = inspectRollbackSetup(realRoot, git, scope, options);
  return runInspectedRollbackCheck(realRoot, git, setup, scope, options);
}

export async function runInspectedRollbackCheck(realRoot, git, setup, scope, options) {
  const { base, head, files, prBodyFile, templatesDir, forceVerify, onTrigger } = options;
  const normalizedFiles = files === undefined ? undefined : normalizeFilePaths(files);
  const { activeMode, state, reasons: setupReasons, config, external: externalMeta, rollbackCheckScript } = setup;

  const input = () => ({
    base: base ?? null, head: head ?? null, files: collectChangedFiles(git, scope, normalizedFiles),
  });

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
      return noCheck(options);
    }
    if (externalMeta.remoteAmbiguous) {
      throw new Error('ambiguous_remote: pass --remote <name> to select the canonical binding');
    }
    const { path: scriptPath, status } = rollbackCheckScript;
    if (status === 'sandbox_blocked' || status === 'missing' || status === 'unsafe') {
      throw new Error(`${status}_rollback_check_script: ${scriptPath}`);
    }
    if (status === 'none') return noCheck(options);
    const scriptRoot = assertValidOutDir(externalMeta.externalDir);
    return invokeCheck(scriptRoot, scriptPath, input(), { repoRoot: realRoot, forceVerify, onTrigger, prBodyFile, external: true });
  }

  if (scope?.baseCommit) {
    const trusted = readTrustedGovernance(git, scope.baseCommit, templatesDir, setup.entrypoint.path);
    return runTrustedRollbackCheck(trusted, input(), prBodyFile, { repoRoot: realRoot, forceVerify, onTrigger });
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
  if (status === 'none') return noCheck(options);

  return invokeCheck(realRoot, scriptPath, input(), { repoRoot: realRoot, forceVerify, onTrigger, prBodyFile });
}

const USAGE = `Usage: run-rollback-check.mjs [--repo <dir>] [--base <ref> [--head <ref>]] [--files-json <json-array>]
  [--pr-body-file <path>] [--entrypoint <relPath>] [--target-ref <ref>] [--templates-dir <dir>]
  [--recorded-templates-dir <dir>] [--in-repo | --external] [--external-dir <dir>] [--remote <name>] [-h|--help]
Calls the default check and, when required, optional verifyRollback with { base, head, files } (Node.js >= 20).`;

async function main() {
  let diagnostics = '';
  checkOutput = new Writable({ decodeStrings: false, write(chunk, _, done) { diagnostics += chunk; done(); } });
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
