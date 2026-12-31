import { markdownBody, nodes, span } from '../utils/markdown.mjs';
import { isHygieneExcluded } from '../utils/glob.mjs';
import {
  hasModifiedProjectConfig, readBaselineProjectConfig, resolveCheckHygiene, resolveManagedTemplates,
} from '../inspect-setup.mjs';

export const id = 'empty-placeholders';
export const description = 'Empty document placeholders';

const DOCUMENT = /\.(md|markdown|mdx|rst|adoc)$/i;
const EXEMPT = [
  /(?:^|\/)(?:LICENSE|COPYING|NOTICE)(?:\.[^/]+)?$/i,
  /^\.github\/(?:issue_template|pull_request_template)(?:\/|\.[^/]+$)/i,
  /^\.gitlab\/(?:issue|merge_request)_templates\//i,
];
const MARKER = /^(?:TBD|TODO|TBA|WIP|Coming soon|Placeholder|N\/A|<to be filled>|\.\.\.|…)$/i;
const PUNCTUATION = /(?:\.\.\.|[.!:…])$/;
const BREAK = /^([-*_])(?:[ \t]*\1){2,}$/;
const ADORNMENT = /^([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])\1+$/;
const LIST_ITEM = /^(?:[-+*]|\d+[.)])\s+/;

function normalizeBody(lines, format) {
  let rstComment = false;
  let comment = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!comment && format === 'rst') {
      if (!rstComment || (raw && !/^\s/.test(raw))) {
        rstComment = /^\.\.(?:\s|$)/.test(raw) && !/^\.\.\s+(?:\S+::|_|\[|\|)/.test(raw);
      }
      if (rstComment) {
        if (raw.trimEnd() === '..' && !lines[i + 1]?.trim()) rstComment = false;
        lines[i] = '';
        continue;
      }
    }
    if (!comment && format === 'adoc' && /^\/{4,}[ \t]*$/.test(raw)) {
      const delimiter = raw.trimEnd();
      const first = i;
      do { i++; } while (i < lines.length && lines[i].trimEnd() !== delimiter);
      if (i === lines.length) return false;
      lines.fill('', first, i + 1);
      continue;
    }
    if (!comment && format === 'adoc' && /^\/\/(?!\/)/.test(raw)) {
      lines[i] = '';
      continue;
    }
    if (!comment && raw.trim() && (format === 'adoc' ? /^[ \t]/ : /^(?: {4}| {0,3}\t)/).test(raw)) return false;
    lines[i] = ((comment ? '<!--' : '') + raw).replace(/(`+).*?\1|<!--.*?(-->|$)/g, (part, ticks, close) => {
      if (ticks) return part;
      comment = !close;
      return '';
    }).trim();
  }
  return !comment;
}

function isMarker(text) {
  const unlisted = text.replace(LIST_ITEM, '');
  if (MARKER.test(unlisted)) return true;
  const item = unlisted.replace(PUNCTUATION, '');
  const wrapped = /^(\*\*|__|\*|_)(.+)\1$/.exec(item);
  const label = wrapped ? wrapped[2] : item.replace(/^\[([^\]]+)\]$/, '$1');
  return MARKER.test(label) || MARKER.test(label.replace(PUNCTUATION, ''));
}

function isTitle(text, format) {
  if (!text || LIST_ITEM.test(text) || /^(?:\.\.\s|>|`|TODO\(#)/i.test(text)) return false;
  if (text.startsWith('[') && (format === 'rst' || /^\[.*?\](?:[\[(:]|$)/.test(text))) return false;
  if (format === 'mdx' && text.startsWith('{')) return false;
  return format === 'rst' || !/^(?:<[A-Za-z/!>]|<[^>]+>|!\[)/.test(text);
}

function adorns(line, title) {
  return line && line !== '...' && line.length >= title.length && ADORNMENT.test(line);
}

function inlineCodeTitle(text, underline) {
  if (!underline || !text.startsWith('`')) return null;
  const span = /^(`{1,2})(?!`)(.+?)(?<!`)\1(?!`)(.*)$/.exec(text);
  if (!span || (!span[3] && /^-{3,}$/.test(underline))) return null;
  return span[2] + span[3];
}

function hasSubstantiveMdx(block) {
  for (const node of nodes(block)) {
    if (node.type === 'mdxjsEsm' || node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') return true;
    if ((node.type === 'mdxFlowExpression' || node.type === 'mdxTextExpression') && node.data?.estree?.body?.length) return true;
  }
  return false;
}

function markdownPlaceholder(text, format) {
  const body = markdownBody(text, { jsx: format === 'mdx' });
  if (!body) return null;
  if (body.parseError) return { parseError: body.parseError };
  const { tree, lines } = body;
  let heading, marker, lastBreak;
  for (const block of tree.children) {
    const { startLine, endLine } = span(block);
    if (block.type === 'yaml') continue;
    if (block.type === 'mdxFlowExpression') {
      if (block.data?.estree?.body?.length) return null;
      continue;
    }
    if (block.type === 'mdxjsEsm' || block.type === 'mdxJsxFlowElement') return null;
    if (block.type === 'thematicBreak') {
      lastBreak = startLine;
      continue;
    }
    if (format === 'mdx' && hasSubstantiveMdx(block)) return null;
    const first = lines[startLine - 1].trim();
    if (block.type === 'heading') {
      if (startLine !== endLine) {
        const underline = lines[endLine - 1].trim();
        if (isMarker(first) && startLine + 1 === endLine) marker ??= startLine;
        else {
          if (lastBreak === startLine - 1 && /^-{3,}$/.test(underline) &&
              lines[lastBreak - 1].trim().startsWith('-')) return null;
          if (!lines.slice(startLine - 1, endLine - 1).every(line => isTitle(line.trim(), format)) &&
              !(startLine + 1 === endLine && inlineCodeTitle(first, underline))) return null;
        }
      }
      heading ??= startLine;
    } else {
      if (block.type === 'code') return null;
      for (let i = startLine; i <= endLine; i++) {
        const line = lines[i - 1].trim();
        if (!line) continue;
        if (!isMarker(line)) return null;
        marker ??= i;
      }
    }
  }
  return marker ?? heading ?? 1;
}

function placeholderLine(text, format) {
  text = text.replace(/^\uFEFF/, '');
  if (format.startsWith('m')) return markdownPlaceholder(text, format);
  const lines = text.split(/\r\n?|\n/);
  if (!normalizeBody(lines, format)) return null;
  let heading, marker;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const codeTitle = inlineCodeTitle(line, lines[i + 1]);
    if (format === 'adoc' && /^(?:-{4,}|={4,})$/.test(line)) return null;
    if (format === 'rst' && isTitle(lines[i + 1], format) && adorns(line, lines[i + 1]) && lines[i + 2] === line) {
      heading ??= i + 2;
      i += 2;
    } else if (format === 'adoc' && /^={1,6}[ \t]/.test(line)) {
      heading ??= i + 1;
    } else if (BREAK.test(line) || (format === 'adoc' && line === "'''")) {
      continue;
    } else if (format === 'rst' && (codeTitle || isTitle(line, format)) && adorns(lines[i + 1], codeTitle ?? line)) {
      heading ??= i + 1;
      i++;
    } else if (isMarker(line)) marker ??= i + 1;
    else return null;
  }
  return marker ?? heading ?? 1;
}

export async function run(ctx) {
  const hygiene = resolveCheckHygiene(ctx);
  const templates = ctx.activeMode === 'in-repo' ? new Set(resolveManagedTemplates(ctx)) : null;
  let files = ctx.scope === 'repo' ? ctx.allTrackedFiles : ctx.changes
    .filter(({ status }) => status !== 'deleted')
    .map(({ path }) => path);
  if (hasModifiedProjectConfig(ctx)) {
    const { hygiene: baseHygiene, templates: baseTemplates } = readBaselineProjectConfig(ctx);
    if (baseHygiene || baseTemplates.size) {
      const seen = new Set(ctx.changes.map(change => change.path));
      const extra = [];
      for (const path of ctx.allTrackedFiles) {
        if (seen.has(path) || !DOCUMENT.test(path) || EXEMPT.some(pattern => pattern.test(path)) ||
            templates?.has(path) || isHygieneExcluded(hygiene, id, path)) continue;
        if (isHygieneExcluded(baseHygiene, id, path) || baseTemplates.has(path)) extra.push(path);
      }
      if (extra.length) files = [...files, ...extra].sort();
    }
  }
  const findings = [];
  for (const path of files) {
    const format = DOCUMENT.exec(path)?.[1].toLowerCase();
    if (!format || EXEMPT.some(pattern => pattern.test(path)) || templates?.has(path) ||
        isHygieneExcluded(hygiene, id, path) || ctx.inspectFile(path).kind !== 'file') continue;
    const result = placeholderLine(ctx.readFile(path), format);
    if (result === null) continue;
    if (typeof result === 'object' && result.parseError) {
      findings.push({
        severity: 'block', path, line: result.parseError.line,
        message: 'Invalid MDX syntax: ' + result.parseError.message,
        fix: 'Fix the MDX syntax error so the document parses cleanly.',
      });
      continue;
    }
    findings.push({
      severity: 'block', path, line: result,
      message: 'Document is empty or contains only placeholder content.',
      fix: 'Add substantive content or remove the stub.',
    });
  }
  return { status: findings.length ? 'fail' : 'pass', findings };
}
