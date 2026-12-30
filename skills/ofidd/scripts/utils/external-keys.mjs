// Dots can occur inside keys. Colons can join parts of one key or separate several keys.
const sep = ',;!?：，；、。！？…';
const trailingPunctuation = new RegExp(`[.:${sep}]+$`);
const separator = new RegExp(`[:${sep}]`);
const tokenParts = new RegExp(`[^${sep}]+`, 'g');
const keyBoundary = new RegExp(`[\\s:${sep}]`);
const leadingSlot = new RegExp(`^[\\s:${sep}]*(?:\\([^()]*\\)|\\[[^\\[\\]]*\\])`);
const leadingPunctuation = new RegExp(`^[\\s:${sep}(\\[]+`);
const markerWords = /\b(TODO|FIXME)\b/g;
const markerPunctuation = new RegExp(`\\b(?:TODO|FIXME)(?:[${sep}]|/(?:TODO|FIXME)\\b)`);
const markerDelimiter = new RegExp(`\\b(?:TODO|FIXME)[:${sep}]|[:${sep}](?:TODO|FIXME)\\b`);
const paddingChars = ['z', 'Z', '0'];

export function externalKeys({ prefixes, keyPattern, valid }) {
  if (!keyPattern) {
    const literals = prefixes.map(prefix => prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${literals.join('|')})[1-9][0-9]*(?![\\p{L}\\p{N}_]|\\.\\d)`, 'gu');
    return { valid, literal: pattern };
  }
  return { valid, prefixes };
}

function acceptsSegmentProse(ref, valid) {
  const variant = fill => ref.replace(/(TODO|FIXME)|[\p{L}\p{N}]+/gu, (segment, marker) =>
    marker ?? fill(segment.length));
  // A single capital is indistinguishable from an uppercase-only key segment.
  return valid(variant(len => 'z'.repeat(len))) || valid(variant(len => len === 1 ? 'z' : 'Z' + 'z'.repeat(len - 1)));
}

function isSelectiveMarkerKey(ref, wholeSlot, valid, prefixes) {
  if (!ref.match(markerWords) || markerPunctuation.test(ref) ||
      !/[\p{L}\p{N}]/u.test(ref.replace(markerWords, ''))) return false;
  // Check marker boundaries inside required wrappers, but validate the original key.
  const key = wholeSlot && /^[([]/.test(ref) ? ref.slice(1, -1) : ref;
  const colon = /\b(?:TODO|FIXME):/.test(key);
  if (colon && (!wholeSlot || !/^(?:TODO|FIXME):/.test(key))) return false;
  if (!/^[\p{L}\p{N}]/u.test(key) ||
      /(?:\/\/|[^\p{L}\p{N}_./-]|(?<![\p{L}\p{N}])[-./])(?:TODO|FIXME)\b/u.test(key)) return false;
  const prefixed = prefixes.some(prefix => prefix.match(markerWords) && ref.startsWith(prefix));
  if (!prefixed && (acceptsProseLength(valid, ref.length) || valid(ref.replace(/[^\p{L}]/gu, 'z')))) return false;
  return (!colon && /\p{N}/u.test(ref)) || !acceptsSegmentProse(ref, valid);
}

function beforeTrailingMarker(ref, next, valid) {
  if (!separator.test(next ?? '') && (/[)\]]$/.test(ref) || !/[(\[]/.test(next ?? ''))) return ref;
  const suffix = /\b(?:TODO|FIXME)(?=[)\]]?$)/;
  const marker = suffix.exec(ref)?.[0];
  if (!marker) return ref;
  // Also preserve the width of a five-letter suffix for fixed-length patterns.
  const probes = marker === 'FIXME' ? ['ZZZZ', 'zzzz', 'ZZZZZ', 'zzzzz'] : ['ZZZZ', 'zzzz'];
  if (!probes.some(probe => valid(ref.replace(suffix, probe)))) return ref;

  // A separate key immediately before the marker must still be valid on its own.
  const prefix = ref.replace(/[-./](?:TODO|FIXME)$/, '');
  return prefix !== ref && valid(prefix) ? prefix : null;
}

export function externalMarkers(body, { literal, prefixes, valid }) {
  const matches = [...body.matchAll(markerWords)];
  if (!matches.length) return matches;
  if (literal) {
    const offsets = new Set(Array.from(body.matchAll(literal), key => key.index));
    return matches.filter(match => !offsets.has(match.index));
  }

  // Only selective keys in a balanced slot or at a token boundary can hide a marker.
  const offsets = new Set();
  // Some comment extractors have already consumed the opener.
  const openerEnd = /^\s*(?:\/{2,}!?|#+|-{2,}|;+|\*+|!+)/.exec(body)?.[0].length ?? 0;
  for (const { ref, start, end, explicit, wholeSlot } of patternCandidates(body, valid)) {
    if (!explicit && start === openerEnd && /^(?:TODO|FIXME)\b/.test(ref)) continue;
    if (!explicit && start && !keyBoundary.test(body[start - 1])) continue;
    const key = beforeTrailingMarker(ref, body[end], valid);
    if (!key || !isSelectiveMarkerKey(key, wholeSlot, valid, prefixes)) continue;
    for (const word of key.matchAll(markerWords)) offsets.add(start + word.index);
  }
  return matches.filter(match => !offsets.has(match.index));
}

function patternCandidates(span, valid) {
  const candidates = [];
  function add(ref, start, group, wholeSlot = false) {
    if (!/[\p{L}\p{N}]/u.test(ref) || !valid(ref)) return false;
    candidates.push({ ref, start, end: start + ref.length, explicit: group !== null, wholeSlot, group });
    return true;
  }
  function token(ref, start, group, wholeSlot = false) {
    // Only a leading marker word in a complete colon key can be exempt.
    // Keep its colon so another marker immediately after it is still visible.
    const boundaries = wholeSlot ? ref.replace(/^[([]?(?:TODO|FIXME)(?=:)/, '') : ref;
    if (markerPunctuation.test(ref) || markerDelimiter.test(boundaries)) return false;
    const bare = ref.replace(trailingPunctuation, '');
    if (bare && bare !== ref) {
      if (add(bare, start, group, wholeSlot)) return true;
      const padding = ref.length - bare.length;
      if (paddingChars.some(char => valid(bare + char.repeat(padding)))) return false;
    }
    return add(ref, start, group, wholeSlot);
  }
  function colonRun(text, offset, group) {
    // Prefer the longest complete key at each boundary, including its internal colons.
    const parts = [...text.matchAll(/[^:]+/g)];
    for (let left = 0; left < parts.length; left++) {
      const start = parts[left].index;
      for (let right = parts.length - 1; right >= left; right--) {
        const end = parts[right].index + parts[right][0].length;
        if (!token(text.slice(start, end), offset + start, group)) continue;
        left = right;
        break;
      }
    }
  }
  function scan(text, offset, group) {
    for (const match of text.matchAll(/\(([^()]*)\)|\[([^[\]]*)\]|[^\s()[\]]+/g)) {
      const start = offset + match.index;
      const inner = match[1] ?? match[2];
      const raw = match[0];
      if (inner !== undefined) {
        const slot = group ?? start;
        // Keep anchored multi-word keys intact, but descend into prose and nested slots.
        if (!/[()[\]]/.test(inner) && !valid(inner + ' extra') && token(inner, start + 1, slot, true)) continue;
        if (!valid(inner) && !valid(raw + ' extra') && !paddingChars.some(char => valid(char + inner + char)) &&
            !acceptsProseLength(valid, raw.length) && token(raw, start, slot, true)) continue;
        scan(inner, start + 1, slot);
        continue;
      }
      if (!separator.test(raw[0]) && token(raw, start, group)) continue;
      if (!separator.test(raw)) continue;
      for (const part of raw.matchAll(tokenParts)) {
        const lead = /^:*(?:(?:TODO|FIXME):+)?/.exec(part[0])[0].length;
        const trimmed = part[0].slice(lead);
        const at = start + part.index + lead;
        if (!trimmed || token(trimmed, at, group) || !trimmed.includes(':')) continue;
        colonRun(trimmed, at, group);
      }
    }
  }
  scan(span, 0, null);
  return candidates;
}

function acceptsProseLength(valid, len) {
  return len <= 0 || valid('z'.repeat(len)) || valid('Z' + 'z'.repeat(len - 1)) || valid('Z'.repeat(len));
}

function structuredSlot({ explicit, ref }, valid) {
  return explicit && /\p{L}[-_/#:]\p{L}/u.test(ref) &&
    ![['z ', 'z'], ['Z ', 'z'], ['Z ', 'Z']].some(([prefix, fill]) =>
      valid(prefix + fill.repeat(Math.max(1, ref.length - 2))));
}

function primaryKey(span, candidates, valid) {
  if (!candidates.length) return undefined;
  // Neither a rejected slot nor a punctuation-padded key can promote the following prose.
  const wrapper = leadingSlot.exec(span)?.[0];
  const leading = span.slice(0, candidates[0].start).replace(leadingPunctuation, '').split(/\s/, 1)[0];
  const rejected = wrapper && candidates[0].start >= wrapper.length;
  if (rejected && !/[\p{L}\p{N}]/u.test(wrapper)) return undefined;
  const padded = /[\p{L}\p{N}]/u.test(leading) && trailingPunctuation.test(leading) && valid(leading);
  if (rejected || padded) {
    candidates = candidates.filter(candidate => {
      const { ref } = candidate;
      if (!acceptsProseLength(valid, ref.length) || structuredSlot(candidate, valid)) return true;
      return /\p{N}/u.test(ref) && !/^v?\d+(?:\.\d+)+$/i.test(ref);
    });
  }
  const slot = candidates.find(candidate => candidate.explicit);
  if (slot) return candidates.find(candidate =>
    candidate.group === slot.group && /[\p{N}\p{Lu}_/#-]/u.test(candidate.ref)) ?? slot;
  return candidates[0];
}

export function externalSpan(span, { literal, valid }) {
  const candidates = literal
    ? Array.from(span.matchAll(literal), match => ({ ref: match[0], start: match.index, end: match.index + match[0].length }))
    : patternCandidates(span, valid);
  const primary = literal ? candidates[0] : primaryKey(span, candidates, valid);

  // Candidates are disjoint and in source order. Additional structured citations
  // cannot supply a condition, but words accepted by broad patterns can.
  let remaining = '';
  let cursor = 0;
  for (const candidate of candidates) {
    if (candidate !== primary && candidate.ref !== primary?.ref) {
      const { ref, explicit } = candidate;
      if (!/\p{N}/u.test(ref) && acceptsProseLength(valid, ref.length) && !structuredSlot(candidate, valid)) continue;
      if (!explicit && !literal) {
        const tail = 'a'.repeat(Math.max(1, ref.length - 2));
        // Single-token wildcards also admit dotted versions in condition text.
        const version = /^\p{L}?\p{N}+(?:\.\p{N}+)+$/u.test(ref) && acceptsProseLength(valid, ref.length);
        if (valid('a.' + tail) && (valid('a ' + tail) || version)) continue;
      }
    }
    remaining += span.slice(cursor, candidate.start);
    cursor = candidate.end;
  }
  remaining += span.slice(cursor);
  return { ref: primary?.ref, condition: /[\p{L}\p{N}]/u.test(remaining) };
}
