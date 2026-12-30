import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { configuredIssueKeys, previousKeys } from './todo-anchors.mjs';

export const id = 'review-notes';
export const description = 'Review note anchors';

const MARKER = /(?:(?<![A-Za-z0-9_.-])|(?<=--))@review-note(?:(?![A-Za-z0-9_-])|(?=--+!?>))/;
const PLATITUDE = /^(?:intentional|do not touch|legacy(?: workaround)?|workaround|hack|magic|keep as is|don['’]t touch)[.!?]*$/i;
const EXPIRY = /^(?:@[^/@\s]+\/)?[^/@\s][^@\s]*@[^@\s]+$/;
const ISSUE = /^(?!.*(?:^|\/)\.{1,2}(?:\/|[#!]))(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?[#!]\d+$/;

function parseNote(text) {
  const tag = /^@review-note\s+[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*/.exec(text);
  if (!tag) return null;
  let rest = text.slice(tag[0].length);
  const attrs = {};
  for (;;) {
    const attr = /^\s+\[(ref|until):([^\[\]]+)\]/.exec(rest);
    if (!attr) break;
    const value = attr[2].trim();
    if (!value || Object.hasOwn(attrs, attr[1])) return null;
    if (attr[1] === 'until' && !EXPIRY.test(attr[2])) return null;
    attrs[attr[1]] = value;
    rest = rest.slice(attr[0].length);
  }
  const premise = /^\s*:\s*(.+)$/.exec(rest)?.[1].trim();
  return premise ? { ref: attrs.ref, premise } : null;
}

function localTarget(ref, file, invalidated, issueKeys) {
  if (!ref || issueKeys?.valid(ref) || /^[a-z][a-z0-9+.-]*:\/\//i.test(ref) || /^RFC-\d+(?:#.*)?$/i.test(ref) ||
      /^[A-Z][A-Z0-9_]*-\d+$/.test(ref) || /^@[^/\s]+\/[^/\s]+$/.test(ref)) return null;
  const [path] = ref.split('#', 1);
  if (path === '.' || path === '..' || path === './') return { path };
  if (/^\.\.?\//.test(path)) return { path: posix.join(posix.dirname(file), path) };
  if (ISSUE.test(ref)) return null;
  if (path.includes('/') || /#L\d+/.test(ref) || invalidated.has(path)) return { path };
  // Dotted symbols and bare file names are ambiguous without a snapshot entry.
  if (path.startsWith('.') || posix.extname(path)) return { path, ambiguous: true };
  return null;
}

function syntaxFor(file) {
  const name = posix.basename(file).toLowerCase();
  if (/\.ya?ml$/.test(name)) return 'yaml';
  if (name.endsWith('.py')) return 'python';
  if (name.endsWith('.toml')) return 'toml';
  if (name.endsWith('.rb')) return 'ruby';
  if (name.endsWith('.pl')) return 'perl';
  if (/\.(?:sh|bash|zsh|env)$/.test(name)) return 'shell';
  if (/^(?:makefile|dockerfile)$|\.(?:conf|properties)$/.test(name)) return 'hash';
  if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(name)) return 'script';
  if (name.endsWith('.rs')) return 'rust';
  if (name.endsWith('.go')) return 'go';
  if (/\.s?css$/.test(name)) return 'style';
  if (/\.(?:cc|cpp|cxx|h|hpp|hxx)$/.test(name)) return 'cpp';
  if (name.endsWith('.cs')) return 'csharp';
  if (/\.(?:java|c|swift|kt)$/.test(name)) return 'slash';
  if (name.endsWith('.sql')) return 'sql';
  if (name.endsWith('.lua')) return 'lua';
  if (name.endsWith('.hs')) return 'dash';
  if (/\.(?:html?|xml|svg)$/.test(name)) return 'markup';
  if (/\.(?:vue|svelte)$/.test(name)) return 'component';
  if (/\.(?:ini|asm)$/.test(name)) return 'semicolon';
  if (/\.(?:el|clj|scm|lisp)$/.test(name)) return 'lisp';
  return 'mixed';
}

const TOKENS = {
  yaml: /(?<!\S)#+|[\[\]{},:"']/g,
  python: /#+|"""|'''|["']/g,
  toml: /#+|"""|'''|["']/g,
  ruby: /#+|\/|(?<![<\p{ID_Continue})\]}"'`])(?:%[qQwWiIxsr]?[^\p{L}\p{N}\s]|\?\\?["']|<<([~-]?)(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*)))|["']/gu,
  perl: /(?<!\$)#+|%r\{|\/|["']/g,
  shell: /(?<![^\s;|&()])#+|\\.|(?<!<)<<(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|\\?([\w.-]+))|\$'|\(\(|[()"']/g,
  hash: /#+|["']/g,
  script: /\/\*|\/\/[\/!]*|\/|["'`{}()]|<(?=[A-Za-z>])/g,
  template: /\\.|`|\$\{/g,
  jsxText: /<\/[\w.:-]*\s*>|[<{]/g,
  jsxTag: /\/\*|\/\/[\/!]*|<|\/?>|["'{]/g,
  jsxType: /\/\*|\/\/[\/!]*|=>|[<>"']/g,
  rust: /\/\*|\/\/[\/!]*|\b[bc]?r#*"|["']/g,
  go: /\/\*|\/\/[\/!]*|["'`]/g,
  cpp: /\/\*|\/\/[\/!]*|\b(?:u8|[uUL])?R"([^\s()\\]{0,16})\(|["']/g,
  csharp: /\/\*|\/\/[\/!]*|@\$?"|"""|["']/g,
  slash: /\/\*|\/\/[\/!]*|"""|["']/g,
  style: /\burl\(|\/\*|(?<!:)\/\/[\/!]*|["']/gi,
  styleUrl: /\\.|["')]/g,
  dash: /\/\*|(?<!<!)--+|["'`]/g,
  lua: /\/\*|(?:--)?\[(=*)\[|(?<!<!)--+|["'`]/g,
  sql: /\/\*|(?<!<!)--+|(?<![\w$])\$(?:[A-Za-z_]\w*)?\$|["'`]/g,
  markup: /<!--|["']/g,
  component: /<!--|<(script|style)(?=\s|\/?>|$)|["']/gi,
  tag: /\/?>|["']/g,
  semicolon: /;+|["']/g,
  lisp: /;+|"/g,
  mixed: /<!--|\/\*|\/\/[\/!]*|\/|%r\{|#+|--+|;+|"""|'''|["'`]/g,
};

const EXPRESSION_START = /(?:^|(?<!\+)\+|[=(:,!&|?;~{\[<>]|(?<!\.)\b(?:return|throw|yield|case|when|if|elsif|unless|while|until|and|or|not|default|else|do|await|typeof|void|delete|in|of))$/;

function patternEnd(text, start, opener, canDivide) {
  const slash = opener === '/';
  if (slash && (canDivide ?? !EXPRESSION_START.test(text.slice(0, start).trimEnd()))) return 0;
  let inClass = false;
  let depth = 1;
  for (let i = start + opener.length; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') i += 1;
    else if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (!inClass) {
      if (!slash && char === '{') depth += 1;
      if (char === (slash ? '/' : '}') && --depth === 0) return i + 1;
    }
  }
  return 0;
}

function isGlob(text, start, nextLine) {
  const before = text.slice(0, start);
  const after = text.slice(start + 2);
  if (!after.trim()) {
    return /[\w./-]$/.test(before) || (/=\s*$/.test(before) && /^\s*(?:#|;|\/\/|--|<!--)/.test(nextLine));
  }
  return /(?:[\w./-]|=\s*)$/.test(before) && /^(?:[.*\w?/\[]|\s*(?:[;&|#]|\/[/*]))/.test(after);
}

function isCodeToken(prefix, before, after) {
  if (prefix === '//') {
    return before.endsWith(':') || (/[\w)\]]\s*$/.test(before) && after.includes('#'));
  }
  if (prefix === '--') return /[\w)\]]$/.test(before) || /^[\w-]/.test(after);
  if (prefix === '#') return /^[\w-]/.test(after) && (/\S/.test(before) || /^[\w-]+\s*[=;({.]/.test(after));
  return prefix === ';' && /\S/.test(before);
}

function opensQuote(syntax, token, text) {
  const before = text.slice(0, token.index);
  if (syntax === 'markup' || syntax === 'component') return /=\s*$/.test(before);
  if (token[0] !== "'") return true;
  const after = text.slice(token.index + 1);
  if (syntax === 'cpp') {
    if (/\d$/.test(before) && /^\d/.test(after) && !/\bu8$/.test(before)) return false;
    return !(/\b0x[\da-f']*(?:\.[\da-f']*)?[\da-f]$/i.test(before) && /^[\da-f]/i.test(after));
  }
  const lifetime = /^[A-Za-z_]\w*(?![\w'])/.test(after);
  if (syntax === 'rust') return !lifetime;
  if (syntax !== 'mixed') return true;
  if (lifetime && /(?:&|<|<'\w+(?:,\s*'\w+)*,)\s*$/.test(before)) return false;
  return !(/\w$/.test(before) && /^\w/.test(after) && !after.includes("'"));
}

function rawQuote(syntax, prefix) {
  if (['markup', 'component', 'tag', 'jsxTag'].includes(syntax)) return true;
  if (syntax === 'go') return prefix === '`';
  return prefix.startsWith("'") && ['shell', 'yaml', 'sql', 'toml'].includes(syntax);
}

function typeParameters(lines, index, start) {
  const head = /^<(?:const\s+)?([\w$]+)\s*(,|=|extends\b|>)/.exec(lines[index].slice(start));
  if (!head) return false;
  if (head[2] !== '>') return true;
  // A single type parameter can look like a JSX tag followed by parenthesized text.
  const tokens = /\/\/.*|\/\*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[()]|\S/g;
  let depth = 0;
  let block = false;
  for (let i = index; i < lines.length; i += 1) {
    const line = lines[i];
    tokens.lastIndex = i === index ? start + head[0].length : 0;
    while (tokens.lastIndex < line.length) {
      if (block) {
        const end = line.indexOf('*/', tokens.lastIndex);
        if (end < 0) break;
        tokens.lastIndex = end + 2;
        block = false;
      }
      const token = tokens.exec(line)?.[0];
      if (!token || token.startsWith('//')) break;
      if (token === '/*') block = true;
      else if (token === '(') depth += 1;
      else if (!depth) return false;
      else if (token === ')' && --depth === 0) {
        const after = line.slice(tokens.lastIndex);
        if (!/^\s*(?:=>|:)/.test(after)) return false;
        const boundary = new RegExp(';|<(/?)' + head[1].replaceAll('$', '\\$') + '(?=[\\s>])');
        for (let j = i; j < lines.length; j += 1) {
          const match = boundary.exec(j === i ? after : lines[j]);
          if (match) return match[1] !== '/';
        }
        return true;
      }
    }
  }
  return false;
}

// Each interpolation, nested brace or JSX element restores its enclosing syntax on close.
function scriptTransition(syntax, token, state) {
  const { stack, jsx } = state;
  const prefix = token[0];
  if (syntax === 'template') {
    if (prefix === '`') {
      state.canDivide = true;
      return stack.pop();
    }
    if (prefix !== '${') return syntax;
    state.canDivide = false;
    state.last = '{';
    stack.push(syntax);
    return 'script';
  }
  if (syntax === 'jsxType' || syntax === 'jsxTag') {
    if (prefix === '<') {
      stack.push(syntax);
      return 'jsxType';
    }
    if (prefix === '=>') return syntax;
    if (syntax === 'jsxType' && prefix === '>') return stack.pop();
  }
  if (syntax === 'jsxText' || syntax === 'jsxTag') {
    if (prefix === '/>' || prefix.startsWith('</')) {
      state.canDivide = true;
      return stack.pop();
    }
    if (prefix === '>') return 'jsxText';
    if (prefix === '<' || prefix === '{') {
      state.canDivide = false;
      state.last = prefix;
      stack.push(syntax);
      return prefix === '<' ? 'jsxTag' : 'script';
    }
  }
  if (syntax !== 'script') return;
  const previous = state.last;
  if (prefix !== '/*' && !prefix.startsWith('//')) state.last = prefix;
  if (prefix === '(') {
    state.canDivide = false;
    state.parens.push(/(?<!\.)\b(?:if|while|for|with)$/.test(previous));
    return syntax;
  }
  if (prefix === ')') {
    state.canDivide = !state.parens.pop();
    return syntax;
  }
  if (prefix === '`') {
    stack.push(syntax);
    return 'template';
  }
  if (prefix === '<') {
    const opensTag = jsx && !state.canDivide;
    state.canDivide = false;
    if (!opensTag) return syntax;
    if (jsx === 'tsx' && typeParameters(state.lines, state.index, token.index)) return syntax;
    stack.push(syntax);
    return 'jsxTag';
  }
  if (prefix === '{') {
    state.canDivide = false;
    const object = /(?:[=(:,?\[]|\b(?:return|throw|yield|default))$/.test(previous);
    stack.push(object ? 'object' : syntax);
    return syntax;
  }
  if (prefix === '}') {
    const enclosing = stack.pop();
    state.canDivide = enclosing === 'object';
    return state.canDivide ? 'script' : enclosing ?? syntax;
  }
}

function yamlScalar(line) {
  const header = /^( *)(-\s+)?((?:"(?:\\.|[^"\\])*"\s*|'(?:''|[^'])*'\s*|(?:[^#]|(?<=\S)#)*?):\s+)?(?:[!&]\S+\s+)*[|>]([+-]?[1-9]?|[1-9][+-])\s*(?:#.*)?$/.exec(line);
  if (!header) return;
  const base = header[1].length + (header[3] ? header[2]?.length ?? 0 : 0);
  const offset = Number(header[4].replace(/[+-]/, ''));
  return { base, indent: offset ? base + offset : null };
}

function scriptLanguage(lines, start, index, end) {
  const tag = lines.slice(start.index, index + 1);
  tag[tag.length - 1] = tag.at(-1).slice(0, end);
  tag[0] = tag[0].slice(start.cursor);
  const attrs = /"[^"]*"|'[^']*'|(?<!\S)lang\s*=\s*(["']?)(tsx?|jsx)\1(?=\s|$)/gi;
  for (const match of tag.join('\n').matchAll(attrs)) {
    if (match[2]) return match[2].toLowerCase();
  }
  return '';
}

// Unchanged lines can open or close a literal or comment around a changed line.
function* commentNotes(lines, family, jsx, typescript) {
  const htmlEnd = /--+!?>/g;
  const blockEnd = /\*+\//g;
  const lastHtml = lines.findLastIndex(line => /--!?>/.test(line));
  const lastBlock = lines.findLastIndex(line => line.includes('*/'));
  let block;
  let quote;
  let raw = false;
  let syntax = family;
  let section;
  let tagStart;
  let sectionEnd;
  let scalar;
  let percent;
  let arithmeticDepth = 0;
  const script = { stack: [], parens: [], jsx, lines, canDivide: false, last: '' };
  let heredocEnd = -1;
  let yamlDepth = 0;
  for (const [index, line] of lines.entries()) {
    script.index = index;
    if (index <= heredocEnd) continue;
    let yamlStart = 0;
    if (family === 'yaml' && !quote) {
      if (scalar) {
        const indent = line.search(/\S/);
        if (indent === -1) continue;
        scalar.indent ??= Math.max(scalar.base + 1, indent);
        if (indent >= scalar.indent) continue;
      }
      scalar = yamlScalar(line);
    }
    let text = line;
    let close;
    let cursor = 0;
    let hasScriptToken = false;
    while (cursor < line.length) {
      // A component section can end on a line containing a trailing comment.
      if (sectionEnd && close === undefined) {
        sectionEnd.lastIndex = cursor;
        close = sectionEnd.exec(line);
        if (close) text = line.slice(0, close.index);
      }
      if (close && cursor >= close.index) {
        cursor = close.index + close[0].length;
        syntax = family;
        sectionEnd = close = block = quote = undefined;
        script.stack.length = script.parens.length = 0;
        script.canDivide = false;
        script.last = '';
        text = line;
        continue;
      }
      if (percent) {
        const char = text[cursor++];
        if (char === '\\') cursor += 1;
        else if (char === percent.close) {
          if (--percent.depth === 0) percent = null;
        } else if (char === percent.open) percent.depth += 1;
        continue;
      }
      if (quote) {
        if (!raw && text[cursor] === '\\') cursor += 2;
        else if (syntax === 'yaml' && quote === "'" && text.startsWith("''", cursor)) cursor += 2;
        else if (syntax === 'csharp' && raw && text.startsWith('""', cursor)) cursor += 2;
        else if (text.startsWith(quote, cursor)) {
          cursor += quote.length;
          quote = null;
        } else cursor += 1;
        continue;
      }
      if (block) {
        block.lastIndex = cursor;
        const end = block.exec(text);
        let body = text.slice(cursor, end?.index).trimStart();
        if (block === blockEnd) body = body.replace(/^[*!]+\s*/, '');
        else if (syntax === 'lua') body = body.replace(/^--+\s*/, '');
        if (MARKER.exec(body)?.index === 0) yield { line: index + 1, body };
        if (!end) {
          cursor = text.length;
          continue;
        }
        cursor = block.lastIndex;
        block = null;
        continue;
      }
      const tokens = TOKENS[syntax];
      tokens.lastIndex = cursor;
      const token = tokens.exec(text);
      if (syntax === 'script') {
        // Whitespace and comments preserve the previous operand across lines.
        let code = text.slice(cursor, token?.index).trim();
        if (typescript && code.endsWith('!') && (hasScriptToken || !/^!+$/.test(code))) {
          code = code.replace(/!+$/, '').trimEnd();
        }
        if (code || (token && token[0] !== '/*' && !token[0].startsWith('//'))) hasScriptToken = true;
        if (code) {
          const member = /(?<!\d|\.)\.$/.test(script.last) ||
            /(?<![$\p{ID_Continue}])[$_\p{ID_Start}][$\p{ID_Continue}]*\d\.$/u.test(script.last);
          script.last = member ? '.' + code : code;
          script.canDivide = /(?:[\p{ID_Continue}$\]\u200C\u200D]|\d\.|\+\+|--)$/u.test(code) &&
            !EXPRESSION_START.test(script.last);
        }
      }
      if (!token) {
        cursor = text.length;
        continue;
      }
      cursor = tokens.lastIndex;
      const prefix = token[0];
      if (syntax === 'yaml' && !prefix.startsWith('#')) {
        const atNode = /^\s*(?:(?:[?-]|[!&]\S+)\s+)*$/.test(text.slice(yamlStart, token.index));
        if (prefix === '"' || prefix === "'") {
          if (!atNode) continue;
        } else {
          if (atNode && (prefix === '[' || prefix === '{')) {
            yamlDepth += 1;
            yamlStart = cursor;
          } else if (yamlDepth && (prefix === ']' || prefix === '}')) {
            yamlDepth -= 1;
          } else if ((prefix === ':' && (yamlDepth || /\s/.test(text[cursor]))) || (prefix === ',' && yamlDepth)) {
            yamlStart = cursor;
          }
          continue;
        }
      }
      const transition = scriptTransition(syntax, token, script);
      if (transition) {
        syntax = transition;
      } else if (syntax === 'component' && token[1]) {
        section = token[1].toLowerCase();
        tagStart = { index, cursor };
        syntax = 'tag';
      } else if (syntax === 'tag' && prefix.endsWith('>')) {
        if (prefix === '/>') {
          syntax = family;
          continue;
        }
        syntax = section;
        const language = section === 'script' ? scriptLanguage(lines, tagStart, index, token.index) : '';
        typescript = language === 'ts' || language === 'tsx';
        script.jsx = language === 'tsx' || language === 'jsx' ? language : false;
        hasScriptToken = false;
        sectionEnd = section === 'script' ? /<\/script\s*>/gi : /<\/style\s*>/gi;
      } else if (prefix === '/*' || prefix === '<!--') {
        const html = prefix === '<!--';
        const end = html ? htmlEnd : blockEnd;
        const last = html ? lastHtml : lastBlock;
        if (syntax === 'mixed' && !html && isGlob(text, token.index, lines[index + 1] ?? '')) continue;
        end.lastIndex = cursor;
        if (index > last || (index === last && !end.test(text))) {
          const body = text.slice(cursor).replace(/^[*!]*\s*/, '');
          if (MARKER.exec(body)?.index === 0) {
            yield { line: index + 1, body };
            cursor = text.length;
          }
          continue;
        }
        block = end;
      } else if (syntax === 'ruby' && prefix.startsWith('?')) {
        continue;
      } else if (syntax === 'ruby' && prefix.startsWith('%')) {
        if (prefix === '%=' && !EXPRESSION_START.test(text.slice(0, token.index).trimEnd())) continue;
        const end = prefix === '%r{' && patternEnd(text, token.index, prefix);
        if (end) cursor = end;
        else {
          const open = prefix.at(-1);
          const close = { '(': ')', '[': ']', '{': '}', '<': '>' }[open] ?? open;
          percent = { open, close, depth: 1 };
        }
      } else if (prefix === '/' || prefix === '%r{') {
        const end = patternEnd(text, token.index, prefix, syntax === 'script' ? script.canDivide : undefined);
        if (syntax === 'script') script.canDivide = !!end;
        cursor = end || cursor;
      } else if (syntax === 'shell' && prefix === '((') {
        arithmeticDepth += 2;
      } else if (syntax === 'shell' && (prefix === '(' || prefix === ')')) {
        if (arithmeticDepth) arithmeticDepth += prefix === '(' ? 1 : -1;
      } else if ((syntax === 'shell' || syntax === 'ruby') && prefix.startsWith('<<')) {
        if (arithmeticDepth) continue;
        const indent = syntax === 'ruby' ? /^[ \t]+/ : /^\t+/;
        const delimiter = token[2] ?? token[3] ?? token[4];
        // Multiple heredocs on one line consume their bodies in declaration order.
        for (let i = Math.max(index, heredocEnd) + 1; i < lines.length; i += 1) {
          if ((token[1] ? lines[i].replace(indent, '') : lines[i]) === delimiter) {
            heredocEnd = i;
            break;
          }
        }
      } else if (syntax === 'shell' && prefix === "$'") {
        quote = "'";
        raw = false;
      } else if (syntax === 'sql' && prefix.startsWith('$')) {
        quote = prefix;
        raw = true;
      } else if (syntax === 'lua' && token[1] !== undefined) {
        if (prefix.startsWith('--')) block = new RegExp('(?:--+)?\\]' + token[1] + '\\]', 'g');
        else {
          quote = ']' + token[1] + ']';
          raw = true;
        }
      } else if (syntax === 'style' && /^url\(/i.test(prefix)) {
        syntax = 'styleUrl';
      } else if (syntax === 'styleUrl' && prefix === ')') {
        syntax = 'style';
      } else if (syntax === 'styleUrl' && prefix.startsWith('\\')) {
        continue;
      } else if (syntax === 'cpp' && token[1] !== undefined) {
        quote = ')' + token[1] + '"';
        raw = true;
      } else if (syntax === 'csharp' && prefix.startsWith('@')) {
        quote = '"';
        raw = true;
      } else if (syntax === 'rust' && /^[bc]?r/.test(prefix)) {
        quote = '"' + prefix.slice(prefix.indexOf('r') + 1, -1);
        raw = true;
      } else if (/^["'`]/.test(prefix)) {
        if (!opensQuote(syntax, token, text)) continue;
        if (syntax === 'script') script.canDivide = true;
        raw = rawQuote(syntax, prefix);
        quote = prefix;
      } else {
        if (syntax === 'shell' && prefix.startsWith('\\')) continue;
        if (syntax === 'hash' && /(?:\$\{?|:\/\/\S*)$/.test(text.slice(0, token.index))) continue;
        const body = text.slice(cursor).trimStart();
        if (body.startsWith('@') && MARKER.exec(body)?.index === 0) {
          yield { line: index + 1, body };
          cursor = text.length;
          continue;
        }
        if (syntax === 'mixed' && isCodeToken(prefix, text.slice(0, token.index), text.slice(cursor))) continue;
        cursor = text.length;
      }
    }
    if (!raw && (quote === "'" || quote === '"') && cursor <= text.length &&
        !['yaml', 'sql', 'shell', 'ruby'].includes(syntax) && !(syntax === 'rust' && quote === '"')) quote = null;
  }
}

function checkNote(ctx, file, body, changed, { invalidated, issueKeys, previous }) {
  const parsed = parseNote(body);
  if (!parsed) {
    if (!changed) return;
    return {
      message: 'Invalid @review-note syntax.',
      fix: 'Use an uppercase tag, optional [ref:…] and [until:pkg@ver] attributes, a colon and a premise.',
    };
  }
  if (changed && PLATITUDE.test(parsed.premise.replace(/\s+/g, ' '))) {
    return {
      message: 'Bare platitude in @review-note.',
      fix: 'State what would break if the code changed.',
    };
  }
  const target = localTarget(parsed.ref, file, invalidated, issueKeys);
  if (target === null) return;
  if (!changed && !invalidated.has(target.path) && !previous?.valid(parsed.ref)) return;
  const { kind } = ctx.inspectFile(target.path);
  if (kind !== 'file' && !(target.ambiguous && kind === 'missing')) {
    return {
      message: 'Missing or non-regular @review-note target: ' + (target.path || parsed.ref),
      fix: 'Correct the file reference or remove the stale citation.',
    };
  }
}

function gitReader(ctx) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) && key.toUpperCase() !== 'GIT_EXEC_PATH') delete env[key];
  }
  return (...args) => execFileSync('git', ['--no-optional-locks', '-C', ctx.repoRoot, ...args],
    { env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 });
}

// The index can contain a leak even when the worktree diff is empty.
function* stagedSources(ctx) {
  if (!ctx.repoRoot || ctx.snapshotMode === 'commit') return;
  const git = gitReader(ctx);
  // With no explicit base, --cached uses HEAD or the empty tree on an unborn branch.
  const base = ctx.baseCommit ? [ctx.baseCommit] : [];
  const diff = ['diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '--no-color'];
  const entries = git(...diff, '--raw', '--no-abbrev', '--diff-filter=AMT', '-z', ...base, '--').split('\0');
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const [, mode, , oid, status] = entries[i].split(' ');
    if (mode !== '100644' && mode !== '100755') continue;
    const path = entries[i + 1];
    const text = git('cat-file', 'blob', oid);
    if (text.includes('\0') || !text.includes('@review-note')) continue;
    let added = null;
    if (status === 'M') {
      added = new Set();
      const patch = git('--literal-pathspecs', ...diff, '--diff-filter=M', '--text', '-U0', '--inter-hunk-context=0',
        ...base, '--', path);
      for (const [, start, count = '1'] of patch.matchAll(/(?:^|\n)@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/g)) {
        const end = Number(start) + Number(count);
        for (let line = Number(start); line < end; line++) added.add(line);
      }
    }
    yield { path, text, added };
  }
}

function externalNotes(ctx, files) {
  const locations = new Map();
  function scan(path, text, added) {
    if (text.includes('\0') || !text.includes('@review-note')) return;
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if ((added === null || added.has(index + 1)) && MARKER.test(line)) {
        if (!locations.has(path)) locations.set(path, new Set());
        locations.get(path).add(index + 1);
      }
    }
  }
  for (const [path, added] of files) {
    if (added?.size !== 0 && ctx.inspectFile(path).kind === 'file') scan(path, ctx.readFile(path), added);
  }
  for (const { path, text, added } of stagedSources(ctx)) scan(path, text, added);
  const findings = [];
  const paths = [...locations.keys()];
  if (ctx.repoRoot) paths.sort();
  for (const path of paths) {
    for (const line of [...locations.get(path)].sort((a, b) => a - b)) {
      findings.push({
        severity: 'block', path, line, message: 'Added @review-note in external mode.',
        fix: 'Remove the marker and express the premise in the upstream comment style.',
      });
    }
  }
  return { status: findings.length ? 'fail' : 'pass', findings };
}

// The snapshot inspector exposes the new mode only. Look up the old mode for
// deletions and type changes against the same comparison tree as the runner.
function previousRegularFiles(ctx, candidates) {
  if (!candidates.length || !ctx.repoRoot) return new Set(candidates);
  const git = gitReader(ctx);
  let base = ctx.baseCommit;
  if (ctx.headCommit) base = git('merge-base', base, ctx.headCommit).trim();
  if (!base) {
    try {
      base = git('rev-parse', '--verify', '--quiet', 'HEAD').trim();
    } catch (error) {
      if (error.status === 1) return new Set(); // Unborn branch.
      throw error;
    }
  }
  const regular = new Set();
  for (let i = 0; i < candidates.length; i += 128) {
    const paths = candidates.slice(i, i + 128);
    const tree = git('--literal-pathspecs', 'ls-tree', '-z', base, '--', ...paths);
    for (const entry of tree.split('\0')) {
      if (/^100(?:644|755) blob /.test(entry)) regular.add(entry.slice(entry.indexOf('\t') + 1));
    }
  }
  return regular;
}

export async function run(ctx) {
  const external = ctx.activeMode === 'external';
  if (external && ctx.scope === 'repo') return { status: 'pass', findings: [] };

  const candidates = [];
  const files = new Map();
  for (const { path, status, addedLines } of ctx.changes ?? []) {
    if (status === 'deleted' || ctx.inspectFile(path).kind !== 'file') {
      if (!external && (status === 'deleted' || status === 'typechange')) candidates.push(path);
    } else {
      files.set(path, addedLines === null ? null : new Set(addedLines));
    }
  }
  if (external) return externalNotes(ctx, files);
  const issueKeys = configuredIssueKeys(ctx);
  const invalidated = previousRegularFiles(ctx, candidates);
  // Only a valid configured tracker could have exempted an unchanged citation.
  const baseline = previousKeys(ctx, issueKeys);
  const previous = baseline?.configured ? baseline : null;
  const targets = { invalidated, issueKeys, previous };
  const recheck = invalidated.size > 0 || previous !== null;
  if (ctx.scope === 'repo' || recheck) {
    for (const path of ctx.allTrackedFiles) {
      if (!files.has(path) && !invalidated.has(path)) files.set(path, ctx.scope === 'repo' ? null : new Set());
    }
  }

  const findings = [];
  for (const [path, added] of files) {
    if (/\.(?:md|markdown|mdx)$/i.test(path)) continue;
    if (!recheck && added?.size === 0) continue;
    if (ctx.inspectFile(path).kind !== 'file') continue;
    const text = ctx.readFile(path);
    if (text.includes('\0') || !text.includes('@review-note')) continue;
    const lines = text.split(/\r?\n/);
    const family = syntaxFor(path);
    let lastReported;
    const jsx = /\.tsx$/i.test(path) ? 'tsx' :
      /\.jsx$/i.test(path) || (/\.[cm]?js$/i.test(path) && /<\/[\w.:-]*\s*>/.test(text));
    const typescript = /\.(?:[cm]?ts|tsx)$/i.test(path);
    for (const { line, body } of commentNotes(lines, family, jsx, typescript)) {
      if (family === 'mixed' && line === lastReported) continue;
      const changed = added === null || added.has(line);
      if (!changed && !recheck) continue;
      const issue = checkNote(ctx, path, body, changed, targets);
      if (issue) {
        findings.push({ severity: 'block', path, line, ...issue });
        lastReported = line;
      }
    }
  }
  return { status: findings.length ? 'fail' : 'pass', findings };
}
