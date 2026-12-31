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

export function matchesAnyGlob(patterns, file) {
  return Array.isArray(patterns) && patterns.some(pattern => matchGlob(pattern, file));
}

export function isHygieneExcluded(hygiene, checkId, file) {
  if (!hygiene || typeof hygiene !== 'object') return false;
  const check = Object.hasOwn(hygiene.checks ?? {}, checkId) ? hygiene.checks[checkId] : null;
  return matchesAnyGlob(hygiene.ignore, file) || matchesAnyGlob(check?.exempt, file);
}
