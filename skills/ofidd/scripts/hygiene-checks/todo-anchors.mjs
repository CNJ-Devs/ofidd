import { externalKeys, externalMarkers, externalSpan } from '../utils/external-keys.mjs';
import { createBaselineReader, createGitReader, patchHunks } from '../utils/git.mjs';
import { loadProjectSchemas, resolveTracker, validateProjectConfig } from '../inspect-setup.mjs';

export const id = 'todo-anchors';
export const description = 'Issue-linked TODO and FIXME anchors';
const configPath = '.ofidd/config.json';

function activeTracker(ctx) {
  const { inspection } = ctx;
  if (ctx.activeMode === 'external') {
    if (inspection.activeMode === 'external') return inspection.effective?.tracker;
    const external = inspection.config?.external;
    return external?.status === 'valid' ? external.value?.tracker : null;
  }
  if (ctx.snapshotMode !== 'commit') return inspection?.effective?.tracker;

  const path = configPath;
  const { kind } = ctx.inspectFile(path);
  if (kind === 'missing') return null;
  if (kind !== 'file') throw new Error(`Expected a regular file at ${path} in the commit`);
  const text = ctx.readFile(path);
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${path}`);
  }
  const { mainSchema } = loadProjectSchemas();
  const result = validateProjectConfig(config, mainSchema);
  if (!result.valid) throw new Error(`Invalid ${path}: ${result.errors.join(', ')}`);
  return config.tracker ?? null;
}

function issueKeys(tracker) {
  const { keyPrefixes, keySeparator, keyPattern } = resolveTracker(tracker) ?? {
    keyPrefixes: ['#'], keySeparator: '', keyPattern: null,
  };
  const prefixes = keyPrefixes?.map(prefix => prefix + (keySeparator ?? '')) ?? [];
  // The wrapper alone can accidentally balance an invalid source such as a)(b.
  if (keyPattern !== null) new RegExp(keyPattern);
  const pattern = keyPattern === null ? null : new RegExp(`^(?:${keyPattern})$`);
  function valid(ref) {
    if (!ref) return false;
    if (!pattern) {
      return prefixes.some(prefix => ref.startsWith(prefix) && /^[1-9][0-9]*$/.test(ref.slice(prefix.length)));
    }
    if (!pattern.test(ref)) return false;
    if (prefixes.length) return prefixes.some(prefix => ref.startsWith(prefix));
    return !keySeparator || ref.includes(keySeparator);
  }
  return { prefixes, keyPattern, keySeparator, valid, configured: Boolean(tracker) };
}

export function configuredIssueKeys(ctx) {
  const tracker = activeTracker(ctx);
  return tracker ? issueKeys(tracker) : null;
}

function baselineReader(ctx) {
  return createBaselineReader(ctx, { git: createGitReader(ctx.repoRoot, { noLazyFetch: true }) });
}

export function previousKeys(ctx, keys, baseline = baselineReader(ctx)) {
  if (ctx.activeMode !== 'in-repo' || ctx.scope !== 'diff') return null;
  const config = ctx.changes?.find(change => change.path === configPath);
  if (!config) return null;
  // A non-regular or broken baseline cannot establish which existing keys were valid.
  const recheck = { configured: false, valid: ref => Boolean(ref) };
  if (config.status === 'typechange') return recheck;
  let tracker = null;
  if (config.status === 'modified' || config.status === 'deleted') {
    const text = baseline.read(configPath);
    let previousConfig;
    try {
      previousConfig = JSON.parse(text);
    } catch {
      return recheck;
    }
    if (!validateProjectConfig(previousConfig, loadProjectSchemas().mainSchema).valid) return recheck;
    tracker = previousConfig.tracker;
  }
  keys ??= issueKeys(null);
  const previous = issueKeys(tracker);
  // Pattern changes can narrow the accepted set even when every prefix survives.
  if (previous.keyPattern !== keys.keyPattern || previous.keySeparator !== keys.keySeparator ||
      (!previous.prefixes.length && keys.prefixes.length) ||
      previous.prefixes.some(prefix => !keys.prefixes.includes(prefix))) return previous;
  return null;
}

function previousMarkers(baseline, path, syntax, external) {
  const visible = new Map();
  const key = (line, marker) => JSON.stringify([line, marker.name, marker.ref, marker.condition]);
  for (const { line, body } of comments(baseline.read(path), syntax)) {
    for (const marker of markers(body, external)) {
      const id = key(line, marker);
      visible.set(id, (visible.get(id) ?? 0) + 1);
    }
  }
  if (!visible.size) return () => false;

  // A zero-length hunk starts after its numbered line. Map unchanged lines back across each edit.
  const hunks = patchHunks(baseline.patch(path));
  const end = (start, count) => start + Math.max(0, count - 1);
  let hunk = hunks.next().value;
  let offset = 0;
  return (line, marker) => {
    while (hunk && line > end(hunk.start, hunk.count)) {
      offset = end(hunk.oldStart, hunk.oldCount) - end(hunk.start, hunk.count);
      hunk = hunks.next().value;
    }
    const id = key(line + offset, marker);
    const count = visible.get(id);
    if (!count) return false;
    visible.set(id, count - 1);
    return true;
  };
}

function syntaxFor(path) {
  const file = path.split('/').at(-1).toLowerCase();
  const ext = file.includes('.') ? file.split('.').at(-1) : '';
  if (ext === 'json' && (/^(?:ts|js)config/.test(file) ||
      /(?:^|\/)(?:\.vscode\/[^/]+|\.devcontainer\/devcontainer)\.json$/i.test(path))) return 'c';
  if (ext === 'css' || ext === 'json' || ext === 'swift' || ext === 'cs') return ext;
  if (ext === 'vue' || ext === 'svelte') return 'component';
  if (/^[cm]?[jt]sx$/.test(ext)) return ext.endsWith('tsx') ? 'tsx' : 'jsx';
  if (/^[cm]?[jt]s$/.test(ext)) return 'js';
  if (/^(?:go|rs|py|pyw|pyi|toml)$/.test(ext)) return ext.startsWith('py') ? 'python' : ext;
  if (/^(?:cc|cpp|cxx|h|hh|hpp|hxx)$/.test(ext)) return 'cpp';
  if (ext === 'java') return 'java';
  if (ext === 'kt' || ext === 'kts') return 'kotlin';
  if (/^(?:c|scala|dart|m|mm|jsonc|json5|scss|less)$/.test(ext)) return 'c';
  if (/^(?:sh|bash|zsh|ksh|fish)$/.test(ext)) return 'shell';
  if (/^ya?ml$/.test(ext)) return 'yaml';
  if (file === '.gitignore') return 'ignore';
  if (ext === 'properties') return ext;
  if (/^(?:rb|pl|pm|mk|mak|tcl|env|conf|r|ps1|dockerfile)$/.test(ext)) return 'hash';
  if (/^l?hs$/.test(ext)) return 'haskell';
  if (ext === 'sql' || ext === 'lua') return ext;
  if (/^(?:html?|xhtml|xml|svg)$/.test(ext)) return 'markup';
  if (/^(?:lisp|lsp|el|clj[cs]?|scm|rkt)$/.test(ext)) return 'lisp';
  if (ext === 'ini') return 'ini';
  if (/^(?:(?:gnu|bsd)?makefile|dockerfile|containerfile|gemfile|rakefile|\.env)(?:\.|$)/.test(file)) return 'hash';
  return 'unknown';
}

function* componentComments(text) {
  // Skip tags inside markup comments and quoted attributes before splitting embedded languages.
  const tags = /<!--[\s\S]*?(?:-->|$)|<([a-z][\w:.-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  let start = 0;
  let line = 0;
  function* section(end, syntax) {
    const part = text.slice(start, end);
    yield* comments(part, syntax, line);
    line += part.split('\n').length - 1;
    start = end;
  }
  let tag;
  while ((tag = tags.exec(text))) {
    const name = tag[1]?.toLowerCase();
    if ((name !== 'script' && name !== 'style') || tag[0].endsWith('/>')) continue;
    yield* section(tags.lastIndex, 'markup');
    const close = name === 'script' ? /<\/script\s*>/gi : /<\/style\s*>/gi;
    close.lastIndex = start;
    const end = close.exec(text);
    const attributes = tag[0].matchAll(/\s([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g);
    const lang = [...attributes].find(attr => attr[1].toLowerCase() === 'lang');
    const language = lang?.slice(2).find(value => value !== undefined)?.toLowerCase();
    const style = language === 'scss' || language === 'less' ? 'c' : 'css';
    const script = language === 'jsx' || language === 'tsx' ? language : 'js';
    yield* section(end?.index ?? text.length, name === 'script' ? script : style);
    tags.lastIndex = end ? close.lastIndex : text.length;
  }
  yield* section(text.length, 'markup');
}

function* yamlComments(text) {
  const property = /[!&](?:<[^>]*>|[^\s,[\]{}]*)/y;
  let quote;
  let flowDepth = 0;
  let block;
  let plainIndent = null;
  let line = 0;
  for (const source of text.split(/\r?\n/)) {
    line += 1;
    const indent = source.search(/\S/);
    if (indent < 0) continue;
    if (block) {
      if (indent > block.parent) block.indent ??= indent;
      if (block.indent !== null && indent >= block.indent) continue;
      block = null;
    }

    // Apostrophes and punctuation in a plain scalar stay text until a structural separator.
    let plain = plainIndent !== null && indent > plainIndent;
    let parent = plain ? plainIndent : indent;
    let atStart = !plain && !quote;
    const start = atStart && /^---(?:\s|$)/.test(source) ? 3 : indent;
    for (let i = start; i < source.length; i += 1) {
      const ch = source[i];
      const next = source[i + 1];
      if (quote) {
        if ((quote === '"' && ch === '\\') || (quote === "'" && ch === "'" && next === "'")) i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '#' && (i === 0 || /\s/.test(source[i - 1]))) {
        yield { line, body: source.slice(i) };
        plain = false;
        break;
      } else if (/\s/.test(ch)) {
        continue;
      } else if (ch === ':' && (!next || /\s/.test(next) || (flowDepth && !plain))) {
        parent = /^ *(?:- +)*/.exec(source)[0].length;
        atStart = true;
        plain = false;
      } else if (flowDepth && (ch === ',' || ch === ']' || ch === '}')) {
        if (ch !== ',') flowDepth -= 1;
        atStart = ch === ',';
        plain = false;
      } else if (atStart && (ch === '[' || ch === '{')) {
        flowDepth += 1;
      } else if (atStart && (ch === '-' || ch === '?') && (!next || /\s/.test(next))) {
        parent = i;
      } else if (atStart && (ch === '&' || ch === '!')) {
        property.lastIndex = i;
        property.exec(source);
        i = property.lastIndex - 1;
      } else if (atStart && (ch === '"' || ch === "'")) {
        quote = ch;
        atStart = false;
      } else if (atStart && !flowDepth && (ch === '|' || ch === '>')) {
        const width = Number(source.slice(i + 1).match(/^[+-]?([1-9])/)?.[1]);
        block = { parent, indent: width ? parent + width : null };
        atStart = false;
      } else if (!block) {
        plain = true;
        atStart = false;
      }
    }
    plainIndent = plain && !flowDepth ? parent : null;
  }
}

function ansiWord(word) {
  const escapes = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  return word.replace(/\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3}|[abefnrtvE\\'"?])/g,
    (literal, code) => {
      if (code.length === 1 && !/\d/.test(code)) return escapes[code] ?? code;
      const value = /^\d/.test(code) ? parseInt(code, 8) : parseInt(code.slice(1), 16);
      return value <= 0x10ffff ? String.fromCodePoint(value) : literal;
    });
}

function heredocWord(source, i) {
  // Quote removal applies to each part of a single shell word, including mixed quoting.
  const part = /\$'((?:\\.|[^'\\])*)'|'([^']*)'|\$?"((?:\\.|[^"\\])*)"|\\(.)|([^\s\\;|&<>()'"$]+|\$)/y;
  while (/[ \t]/.test(source[i] ?? '')) i += 1;
  const start = i;
  let delimiter = '';
  while (i < source.length) {
    part.lastIndex = i;
    const match = part.exec(source);
    if (!match) break;
    const [, ansi, single, double, escaped, plain] = match;
    if (ansi !== undefined) delimiter += ansiWord(ansi);
    else delimiter += single ?? double?.replace(/\\(["$`\\])/g, '$1') ?? escaped ?? plain;
    i = part.lastIndex;
  }
  return i === start ? null : { delimiter, end: i };
}

function* shellComments(text) {
  const pending = [];
  const frames = [];
  let quote;
  let ansi = false;
  let line = 0;
  for (const source of text.split(/\r?\n/)) {
    line += 1;
    if (pending.length) {
      const { delimiter, stripTabs } = pending[0];
      if ((stripTabs ? source.replace(/^\t+/, '') : source) === delimiter) pending.shift();
      continue;
    }
    let wordStart = true;
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i];
      const frame = frames.at(-1);
      const boundary = wordStart;
      wordStart = false;
      if (ch === '\\' && (quote !== "'" || ansi)) {
        i += 1;
      } else if (quote !== "'" && source.startsWith('$(', i)) {
        const arithmetic = source[i + 2] === '(';
        frames.push(arithmetic ? { kind: 'arithmetic', depth: 2, quote } : { kind: 'substitution', quote });
        quote = null;
        wordStart = true;
        i += arithmetic ? 2 : 1;
      } else if (quote) {
        if (ch === quote) {
          quote = null;
          ansi = false;
        }
      } else if (source.startsWith("$'", i)) {
        quote = "'";
        ansi = true;
        i += 1;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '#' && boundary) {
        yield { line, body: source.slice(i) };
        break;
      } else if (frame?.kind === 'arithmetic') {
        if (ch === '(') frame.depth += 1;
        if (ch === ')' && --frame.depth === 0) quote = frames.pop().quote;
      } else if (source.startsWith('((', i)) {
        frames.push({ kind: 'arithmetic', depth: 2 });
        i += 1;
      } else if (boundary && source.startsWith('case', i) && /\s/.test(source[i + 4] ?? '') &&
          /(?:^|[;&|(){]|\b(?:then|else|do|if))\s*$/.test(source.slice(0, i))) {
        frames.push({ kind: 'case', state: 'subject', groups: 0 });
        i += 3;
      } else if (frame?.kind === 'case' && boundary && /^esac(?:[\s;)|&]|$)/.test(source.slice(i)) &&
          /(?:^|[;&|)]|\bin)\s*$/.test(source.slice(0, i))) {
        frames.pop();
        i += 3;
      } else if (frame?.kind === 'case' && frame.state === 'subject' && boundary && /^in(?:\s|$)/.test(source.slice(i))) {
        frame.state = 'pattern';
        i += 1;
      } else if (frame?.kind === 'case' && (source.startsWith(';;', i) || source.startsWith(';&', i))) {
        frame.state = 'pattern';
        wordStart = true;
        i += source.startsWith(';;&', i) ? 2 : 1;
      } else if (frame?.state === 'pattern' && (ch === '(' || ch === ')')) {
        if (ch === '(') {
          if (frame.groups || /[?*+@!]/.test(source[i - 1] ?? '')) frame.groups += 1;
        } else if (frame.groups) frame.groups -= 1;
        else frame.state = 'body';
        wordStart = true;
      } else if (ch === '(') {
        frames.push({ kind: 'group' });
        wordStart = true;
      } else if (ch === ')') {
        const parent = frames.pop();
        quote = parent?.quote;
        wordStart = parent?.kind !== 'substitution';
      } else if (source.startsWith('<<', i) && source[i - 1] !== '<' && source[i + 2] !== '<') {
        const stripTabs = source[i + 2] === '-';
        const word = heredocWord(source, i + (stripTabs ? 3 : 2));
        if (word) {
          pending.push({ delimiter: word.delimiter, stripTabs });
          i = word.end - 1;
        }
      } else {
        wordStart = /[\s;&|<>]/.test(ch);
      }
    }
  }
}

function* jsComments(text, syntax, line) {
  const jsx = syntax === 'jsx' || syntax === 'tsx';
  const lastClosingTag = new Map();
  if (syntax === 'tsx') {
    for (const tag of text.matchAll(/<\/([a-z_$][\w$]*)\s*>/gi)) lastClosingTag.set(tag[1], tag.index);
  }
  const trivia = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\//y;
  const identifier = /[\p{ID_Start}$_][\p{ID_Continue}$]*/uy;
  function skipTrivia(start) {
    trivia.lastIndex = start;
    while (trivia.test(text)) start = trivia.lastIndex;
    return start;
  }

  function nextIdentifier(start) {
    identifier.lastIndex = skipTrivia(start);
    return identifier.exec(text)?.[0];
  }

  const signaturePart = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[()]/g;
  function typeParameters(start) {
    let name = nextIdentifier(start + 1);
    if (name === 'const') name = nextIdentifier(identifier.lastIndex);
    if (!name) return false;
    const afterName = skipTrivia(identifier.lastIndex);
    if (text[afterName] === ',' || text[afterName] === '=' || nextIdentifier(afterName) === 'extends') return true;
    if (text[afterName] !== '>') return false;
    const params = skipTrivia(afterName + 1);
    if (text[params] !== '(') return false;
    // A closing tag is evidence of rendered text only outside a type declaration or annotation.
    if (typeDeclaration === undefined && !annotation && lastClosingTag.get(name) > start) return false;
    let depth = 1;
    signaturePart.lastIndex = params + 1;
    let part;
    while ((part = signaturePart.exec(text))) {
      if (part[0] === '(') depth += 1;
      if (part[0] === ')' && --depth === 0) {
        const tail = skipTrivia(signaturePart.lastIndex);
        return text[tail] === ':' || text.startsWith('=>', tail);
      }
    }
    return false;
  }

  const pattern = /\/(?![/*])(?:\\.|[^/\\[]|\[(?:\\.|[^\]\\])*\])+\/[a-z]*/y;
  const tokens = /[\p{ID_Continue}$]+|=>|\?\.|\+\+|--|\S/uy;
  const tag = /<(?:>|[a-z_$][\w.$:-]*(?=[\s/<>]|$))/iy;
  let typeDepth = 0;
  const parentheses = [];
  let pendingFunction;
  let pendingClass;
  let constraintDepth = 0;
  let returnTypeDepth;
  // Braces, template substitutions and JSX elements can each resume a different enclosing context.
  const parents = [];
  let mode = 'code';
  let quote;
  let block = false;
  let previous = '';
  let typeDeclaration;
  let declarationName = false;
  let annotation = false;
  let regexAllowed = true;
  let lastTokenLine = line;
  const statementStart = () => /^(?:|;|blockStart|blockEnd|controlEnd|declarationEnd|else|do|try|catch|finally)$/.test(previous);

  function consumeToken(token, newLine, end) {
    const property = (previous === '.' || previous === '?.') && /^[\p{ID_Start}$_]/u.test(token);
    if (typeDeclaration === parents.length && (token === ';' || (newLine && !regexAllowed && !/^[|&]$/.test(token)))) {
      typeDeclaration = undefined;
    }
    if (!property && /^(?:type|interface)$/.test(token) && (statementStart() || newLine || previous === 'export') &&
        nextIdentifier(end)) {
      typeDeclaration = parents.length;
    }
    annotation = token === ':' && (declarationName || previous === 'declarationEnd');
    declarationName = /^[\p{ID_Start}$_]/u.test(token) && (/^(?:const|let|var)$/.test(previous) ||
      (parentheses.length > 0 && (previous === '(' || previous === ',')));
    if (!constraintDepth && /^[:,;]$/.test(token)) {
      pendingFunction = null;
      if (token !== ',' && pendingClass === parentheses.length) pendingClass = null;
    }
    if ((pendingFunction || pendingClass != null) && token === '<') constraintDepth += 1;
    if (constraintDepth && token === '>') constraintDepth -= 1;
    if (!property && (token === 'function' || token === 'async' || token === 'class')) {
      const declaration = statementStart() || (newLine && !regexAllowed) || /^(?:export|default|asyncDeclaration)$/.test(previous);
      if (token === 'function') pendingFunction = declaration ? 'declaration' : 'expression';
      else if (token === 'class') {
        if (declaration || previous === 'abstract' || previous === 'declare') pendingClass = parentheses.length;
      } else if (declaration) token = 'asyncDeclaration';
    }
    if (token === ':' && previous === 'declarationEnd') returnTypeDepth = parents.length;
    if (token === ';' && returnTypeDepth === parents.length) returnTypeDepth = undefined;
    if (token === '(') {
      const control = /^(?:if|while|for|with|catch|switch)$/.test(previous);
      parentheses.push(constraintDepth ? 'group' : pendingFunction ?? (control ? 'control' : 'group'));
      if (!constraintDepth) pendingFunction = null;
    }
    if (token === ')') {
      const kind = parentheses.pop();
      previous = kind === 'control' ? 'controlEnd' : kind === 'declaration' ? 'declarationEnd' : ')';
      regexAllowed = kind === 'control';
      return;
    }
    const postfix = token === '!' && !newLine && !regexAllowed;
    const typeEnd = typeDeclaration === parents.length && (token === '>' || token === 'void');
    regexAllowed = !property && !postfix && !typeEnd &&
      /^(?:return|throw|case|typeof|void|delete|yield|await|default|else|do|in|instanceof|of|=>|[([?;=:,!&|+*/%<>^-])$/.test(token);
    previous = property ? 'value' : previous === 'for' && token === 'await' ? 'for' : token;
  }

  let lineStart = 0;
  for (const row of text.split('\n')) {
    const source = row.endsWith('\r') ? row.slice(0, -1) : row;
    line += 1;
    let i = 0;
    while (i < source.length) {
      const ch = source[i];
      const newLine = lastTokenLine !== line;
      if (!block && !/\s/.test(ch) && !source.startsWith('//', i) && !source.startsWith('/*', i)) lastTokenLine = line;
      tag.lastIndex = i;
      if (block) {
        const end = source.indexOf('*/', i);
        yield { line, body: source.slice(i, end < 0 ? undefined : end) };
        if (end < 0) break;
        block = false;
        i = end + 2;
      } else if (quote) {
        if (quote === '`' && source.startsWith('${', i)) {
          parents.push(mode === 'tag' ? 'tagTemplate' : 'template');
          mode = 'code';
          quote = null;
          previous = 'expressionStart';
          regexAllowed = true;
          i += 2;
        } else if (ch === '\\' && (mode === 'code' || typeDepth)) {
          i += 2;
        } else {
          if (ch === quote) {
            quote = null;
            previous = 'value';
            regexAllowed = false;
          }
          i += 1;
        }
      } else if ((mode === 'tag' || mode === 'code') && source.startsWith('//', i)) {
        yield { line, body: source.slice(i + 2) };
        break;
      } else if ((mode === 'tag' || mode === 'code') && source.startsWith('/*', i)) {
        block = true;
        i += 2;
      } else if (mode === 'tag' && syntax === 'tsx' && ch === '<') {
        typeDepth += 1;
        i += 1;
      } else if (mode === 'tag' && typeDepth && ch === '>') {
        if (source[i - 1] !== '=') typeDepth -= 1;
        i += 1;
      } else if (jsx && ch === '<' && tag.test(source) &&
          (mode === 'text' || (mode === 'code' && regexAllowed && !(syntax === 'tsx' && typeParameters(lineStart + i))))) {
        parents.push(mode);
        mode = 'tag';
        i += 1;
      } else if (mode === 'text' && source.startsWith('</', i)) {
        mode = 'closing';
        i += 2;
      } else if ((mode === 'closing' && ch === '>') || (mode === 'tag' && source.startsWith('/>', i))) {
        i += mode === 'closing' ? 1 : 2;
        mode = parents.pop();
        previous = 'value';
        regexAllowed = false;
      } else if (mode === 'tag' && ch === '>') {
        mode = 'text';
        i += 1;
      } else if (ch === '{') {
        const typedBody = returnTypeDepth === parents.length && !/^[:|&<,]$/.test(previous);
        const classBody = !constraintDepth && pendingClass === parentheses.length;
        const statement = mode === 'code' && (statementStart() || typedBody || classBody);
        if (classBody) pendingClass = null;
        if (typedBody) returnTypeDepth = undefined;
        parents.push(statement ? 'statement' : mode);
        mode = 'code';
        previous = statement ? 'blockStart' : 'expressionStart';
        regexAllowed = true;
        i += 1;
      } else if (mode === 'code' && ch === '}') {
        const parent = parents.pop();
        if (!constraintDepth) pendingFunction = null;
        if (typeDeclaration === parents.length) typeDeclaration = undefined;
        mode = parent === 'tag' || parent === 'text' ? parent : 'code';
        if (parent === 'tagTemplate') mode = 'tag';
        if (parent === 'template' || parent === 'tagTemplate') quote = '`';
        previous = parent === 'statement' ? 'blockEnd' : '}';
        regexAllowed = parent === 'statement';
        i += 1;
      } else if (mode !== 'text' && (ch === '"' || ch === "'" || ch === '`')) {
        quote = ch;
        i += 1;
      } else if (mode !== 'code' || /\s/.test(ch)) {
        i += 1;
      } else if (ch === '/' && regexAllowed) {
        pattern.lastIndex = i;
        const matched = pattern.test(source);
        regexAllowed = !matched;
        previous = matched ? 'value' : '/';
        i = matched ? pattern.lastIndex : i + 1;
      } else {
        // Only significant tokens change slash context. A control head can be followed by a statement.
        tokens.lastIndex = i;
        const token = tokens.exec(source)[0];
        i = tokens.lastIndex;
        consumeToken(token, newLine, lineStart + i);
      }
    }
    if (mode === 'code' && quote !== '`' && i <= source.length) quote = null;
    lineStart += row.length + 1;
  }
}

function isQuote(source, i, syntax, inTag) {
  const ch = source[i];
  if (ch === '`') return syntax === 'go' || syntax === 'unknown';
  if (ch !== '"' && ch !== "'") return false;
  if (syntax === 'markup') return inTag;
  if (ch === "'" && syntax === 'lisp') return false;
  if (ch === "'" && syntax === 'hash' && i && /[\p{L}\p{N}]/u.test(source[i - 1])) return false;
  if (ch === "'" && syntax === 'haskell' && i && /[\p{L}\p{N}_']/u.test(source[i - 1])) return false;
  if (ch === "'" && syntax === 'rs' && source[i + 2] !== "'" && /[\p{L}_]/u.test(source[i + 1])) return false;
  return true;
}

// Unchanged lines may open blocks, strings or nested template expressions around a diff hunk.
function* comments(text, syntax, line = 0) {
  if (syntax === 'component') {
    yield* componentComments(text);
    return;
  }
  if (syntax === 'yaml') {
    yield* yamlComments(text);
    return;
  }
  if (syntax === 'shell') {
    yield* shellComments(text);
    return;
  }
  if (syntax === 'js' || syntax === 'jsx' || syntax === 'tsx') {
    yield* jsComments(text, syntax, line);
    return;
  }
  const fallback = syntax === 'unknown';
  const nested = ['rs', 'swift', 'kotlin'].includes(syntax);
  const slash = nested || ['c', 'go', 'cpp', 'java', 'cs'].includes(syntax);
  const dash = ['sql', 'lua', 'haskell'].includes(syntax);
  const hash = ['hash', 'python', 'toml'].includes(syntax);
  const block = slash || syntax === 'sql' || syntax === 'css';
  const multiline = ['markup', 'sql', 'lua', 'rs'].includes(syntax);
  const triple = ['python', 'toml', 'java', 'kotlin', 'swift'].includes(syntax);
  const cppRaw = /R"([^\s()\\]{0,16})\(/y;
  const rawString = /r(#*)"/y;
  const swiftString = /(#+)("""$|")/y;
  const nestedDelimiter = nested ? /\/\*|\*\//g : /\{-|-\}/g;
  const luaLong = /(--)?\[(=*)\[/y;
  // Consume a preprocessing number, including exponent signs and digit separators.
  const cppNumber = /\d(?:[eEpP][+-]|'\w|[\w.])*/y;
  let blockDepth = 0;
  let quote;
  let raw;
  let verbatim = false;
  let swiftEscape;
  let continued = false;
  let blockEnd;
  let inTag = false;
  for (const source of text.split(/\r?\n/)) {
    line += 1;
    if (syntax === 'ignore') {
      if (source.startsWith('#')) yield { line, body: source };
      continue;
    }
    if (syntax === 'properties') {
      if (!continued && /^\s*[#!]/.test(source)) yield { line, body: source };
      else continued = (source.match(/\\+$/)?.[0].length ?? 0) % 2 === 1;
      continue;
    }
    let i = 0;
    while (i < source.length) {
      const ch = source[i];
      if (blockDepth) {
        nestedDelimiter.lastIndex = i;
        const delimiter = nestedDelimiter.exec(source);
        yield { line, body: source.slice(i, delimiter?.index) };
        if (!delimiter) break;
        blockDepth += delimiter[0] === '/*' || delimiter[0] === '{-' ? 1 : -1;
        i = nestedDelimiter.lastIndex;
      } else if (blockEnd) {
        const end = source.indexOf(blockEnd, i);
        yield { line, body: source.slice(i, end < 0 ? undefined : end) };
        if (end < 0) break;
        i = end + blockEnd.length;
        blockEnd = null;
      } else if (quote) {
        if (verbatim && source.startsWith('""', i)) {
          i += 2;
        } else if (swiftEscape && source.startsWith(swiftEscape, i)) {
          i += swiftEscape.length + 1;
        } else if (ch === '\\' && !raw) {
          i += 2;
        } else if (source.startsWith(quote, i)) {
          i += quote.length;
          quote = null;
          verbatim = false;
          swiftEscape = undefined;
        } else {
          i += 1;
        }
      } else if (syntax === 'lua' && (ch === '[' || source.startsWith('--[', i))) {
        luaLong.lastIndex = i;
        const opener = luaLong.exec(source);
        if (opener) {
          const close = ']' + opener[2] + ']';
          if (opener[1]) blockEnd = close;
          else {
            quote = close;
            raw = true;
          }
          i = luaLong.lastIndex;
        } else if (ch === '-') {
          yield { line, body: source.slice(i) };
          break;
        } else {
          i += 1;
        }
      } else if (syntax === 'haskell' && source.startsWith('{-', i)) {
        blockDepth = 1;
        i += 2;
      } else if (syntax === 'cpp' && /\d/.test(ch) && !/[\w]/.test(source[i - 1] ?? '')) {
        cppNumber.lastIndex = i;
        cppNumber.exec(source);
        i = cppNumber.lastIndex;
      } else if ((syntax === 'markup' || fallback) && source.startsWith('<!--', i)) {
        blockEnd = '-->';
        i += 4;
      } else if (syntax === 'markup' && (ch === '<' || ch === '>')) {
        inTag = ch === '<' && /[A-Za-z!?]/.test(source[i + 1] ?? '');
        i += 1;
      } else if (source.startsWith('/*', i) && (block || (fallback && (i === 0 || /\s/.test(source[i - 1]))))) {
        if (nested) blockDepth = 1;
        else blockEnd = '*/';
        i += 2;
      } else if ((slash && source.startsWith('//', i)) ||
          (hash && ch === '#') ||
          (dash && source.startsWith('--', i)) || ((syntax === 'ini' || syntax === 'lisp') && ch === ';') ||
          (fallback && (i === 0 || /\s/.test(source[i - 1])) &&
            (source.startsWith('//', i) || ch === '#' || source.startsWith('--', i))) ||
          (fallback && i === 0 && /^\s*(?:;|\*(?!\/))/.test(source))) {
        yield { line, body: source.slice(i) };
        break;
      } else if ((syntax === 'rs' && ch === 'r') || (syntax === 'cpp' && ch === 'R')) {
        const start = syntax === 'rs' ? rawString : cppRaw;
        start.lastIndex = i;
        const opener = start.exec(source);
        if (opener) {
          quote = syntax === 'rs' ? '"' + opener[1] : ')' + opener[1] + '"';
          raw = true;
          i = start.lastIndex;
        } else {
          i += 1;
        }
      } else if (syntax === 'swift' && ch === '#' && source[i - 1] !== '#') {
        swiftString.lastIndex = i;
        const opener = swiftString.exec(source);
        if (opener) {
          quote = opener[2] + opener[1];
          swiftEscape = '\\' + opener[1];
          raw = true;
          i = swiftString.lastIndex;
        } else i += 1;
      } else if (syntax === 'cs' && (source.startsWith('@"', i) || source.startsWith('@$"', i))) {
        quote = '"';
        verbatim = true;
        raw = true;
        i += source[i + 1] === '$' ? 3 : 2;
      } else if (syntax === 'cs' && source.startsWith('"""', i)) {
        quote = source.slice(i).match(/^"+/)[0];
        raw = true;
        i += quote.length;
      } else if (isQuote(source, i, syntax, inTag)) {
        quote = triple && (ch === '"' || syntax === 'python' || syntax === 'toml') &&
          source.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        raw = (syntax === 'toml' && ch === "'") || (syntax === 'go' && ch === '`') ||
          syntax === 'markup' || (syntax === 'kotlin' && quote === '"""');
        i += quote.length;
      } else {
        i += 1;
      }
    }
    if (!multiline && !verbatim && (quote === '"' || quote === "'") && i <= source.length) quote = null;
  }
}

function* markers(body, external) {
  const matches = external ? externalMarkers(body, external)
    : [...body.matchAll(/\b(TODO|FIXME)\b(?:\(([^()]*)\)(?=[:\s]|$))?/g)];
  for (const [index, match] of matches.entries()) {
    const span = body.slice(match.index + match[0].length, matches[index + 1]?.index);
    const anchor = external ? externalSpan(span, external) : { ref: match[2], condition: /[\p{L}\p{N}]/u.test(span) };
    yield { name: match[1], ...anchor };
  }
}

export async function run(ctx) {
  const configured = configuredIssueKeys(ctx);
  if (ctx.activeMode === 'external' && (ctx.scope === 'repo' || !configured)) {
    return { status: 'pass', findings: [] };
  }

  const keys = configured ?? issueKeys(null);
  const example = keys.keyPattern ? '<issue-ref>' : keys.prefixes[0] + '<positive-integer>';
  const external = ctx.activeMode === 'external' ? externalKeys(keys) : null;
  const baseline = baselineReader(ctx);
  const previous = previousKeys(ctx, keys, baseline);
  const files = ctx.scope === 'repo' ? ctx.allTrackedFiles.map(path => ({ path })) : ctx.changes;
  let targets = files;
  if (previous) {
    const byPath = new Map(files.map(change => [change.path, change]));
    for (const path of ctx.allTrackedFiles) {
      if (!byPath.has(path)) byPath.set(path, { path, addedLines: [] });
    }
    targets = byPath.values();
  }
  const findings = [];
  for (const { path, status, addedLines } of targets) {
    const compare = status === 'modified' && ctx.repoRoot;
    if (status === 'deleted' || /\.(?:md|markdown|mdx)$/i.test(path)) continue;
    if (!compare && !previous && addedLines?.length === 0) continue;
    if (ctx.inspectFile(path).kind !== 'file') continue;
    const text = ctx.readFile(path);
    if (text.includes('\0') || !/\b(?:TODO|FIXME)\b/.test(text)) continue;
    const changed = addedLines && new Set(addedLines);
    const syntax = syntaxFor(path);
    let wasVisible;
    for (const { body, line } of comments(text, syntax)) {
      const untouched = changed && !changed.has(line);
      if (untouched && !compare && !previous) continue;
      for (const marker of markers(body, external)) {
        const { name, ref, condition } = marker;
        const valid = keys.valid(ref);
        if (untouched && (valid || !condition || !previous?.valid(ref))) {
          if (!compare) continue;
          wasVisible ??= previousMarkers(baseline, path, syntax, external);
          if (wasVisible(line, marker)) continue;
        }
        if (!valid || !condition) {
          findings.push({
            severity: 'block', path, line,
            message: valid ? `${name} is missing a remaining condition` : `${name} requires a valid Issue reference`,
            fix: `Use ${name}(${valid ? ref : example}): <remaining condition>`,
          });
        } else {
          findings.push({
            severity: 'warn', path, line,
            message: `UNVERIFIED (offline): remote Issue liveness not checked for ${ref}`,
          });
        }
      }
    }
  }
  if (findings.some(f => f.severity === 'block')) return { status: 'fail', findings };
  return { status: findings.length ? 'unverified' : 'pass', findings };
}
