import ignore from './vendor/ignore.mjs';

// Setup reports unsupported POSIX expressions even when the matcher accepts them.
function checkBrackets(raw) {
  let inClass = false;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\') i++;
    else if (raw[i] === ']') inClass = false;
    else if (raw[i] === '[') {
      if (inClass && /^\[(?::[a-z]+:|\.[^\]]+\.|=[^\]]+=)\]/.test(raw.slice(i))) {
        const error = new Error(`Unsupported POSIX bracket expression in gitignore pattern "${raw}"`);
        error.code = 'UNSUPPORTED_GITIGNORE_SYNTAX';
        throw error;
      }
      if (!inClass) {
        if (raw[i + 1] === '!' || raw[i + 1] === '^') i++;
        if (raw[i + 1] === ']') i++;
      }
      inClass = true;
    }
  }
}

export function parseGitignoreRules(text, { caseInsensitive = false } = {}) {
  const rules = [];
  for (const line of text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    if (!line || line.startsWith('#')) continue;
    let end = line.length;
    while (line[end - 1] === ' ') end--;
    let start = end;
    while (line[start - 1] === '\\') start--;
    if (end < line.length && (end - start) % 2) end++;
    const pattern = line.slice(0, end);
    const negated = pattern.startsWith('!');
    const body = negated ? pattern.slice(1) : pattern;
    const dirOnly = body.endsWith('/');
    const raw = body.replace(/^\/|\/$/g, '');
    if (!raw) continue;
    checkBrackets(raw);
    rules.push({ raw, negated, dirOnly, anchored: body.startsWith('/') || raw.includes('/'), pattern, caseInsensitive });
  }
  return rules;
}

export function isIgnoredByGitignore(rules, relPath, options) {
  return isPathIgnoredAcrossGitignores([{ dir: '', rules }], relPath, options);
}

export function isPathIgnoredAcrossGitignores(levels, relPath, { isDir = false, caseInsensitive = false } = {}) {
  const normalized = relPath.replace(/^\/+|\/+$/g, '');
  if (!normalized) return false;
  // Give ignore one ordered rule set so parent exclusions and nested negations
  // interact before it decides whether to descend into a directory.
  const ignoreCase = caseInsensitive || levels.some(level => level.rules[0]?.caseInsensitive);
  // An array keeps line breaks in directory names literal. Reserve its first
  // slot because ignore strips a BOM there, even after we filtered comments.
  const patterns = [''];
  const key = value => ignoreCase ? value.toLowerCase() : value;
  for (const { dir, rules } of levels) {
    if (dir && !key(normalized).startsWith(key(dir) + '/')) continue;
    const prefix = dir.replace(/[\\*?\[\]]/g, '\\$&');
    for (const rule of rules) {
      if (!dir) patterns.push(rule.pattern);
      else {
        const scope = rule.anchored ? '' : '**/';
        patterns.push(`${rule.negated ? '!' : ''}/${prefix}/${scope}${rule.raw}${rule.dirOnly ? '/' : ''}`);
      }
    }
  }
  return ignore({ ignoreCase }).add(patterns).ignores(normalized + (isDir ? '/' : ''));
}
