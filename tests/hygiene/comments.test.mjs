import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { run as notes } from '../../skills/ofidd/scripts/hygiene-checks/review-notes.mjs';
import { run as todos } from '../../skills/ofidd/scripts/hygiene-checks/todo-anchors.mjs';
import { parse } from '../../skills/ofidd/scripts/utils/vendor/acorn.mjs';
import {
  commentLines, detectLanguage, extractComments, SUPPORTED_LANGUAGES,
} from '../../skills/ofidd/scripts/utils/comments.mjs';

async function findings(path, source) {
  const ctx = {
    activeMode: 'in-repo', scope: 'repo', allTrackedFiles: [path], readFile: () => source,
    inspectFile: name => ({ kind: name === path ? 'file' : 'missing' }),
  };
  return {
    todos: (await todos(ctx)).findings.map(f => [f.line, f.severity]),
    notes: (await notes(ctx)).findings.map(f => f.line),
  };
}

test('adapter and vendored lexer stay self-contained, ESM-only and keyword-free', () => {
  for (const file of ['comments.mjs', 'vendor/comment-lexer.mjs']) {
    const code = fs.readFileSync(new URL('../../skills/ofidd/scripts/utils/' + file, import.meta.url), 'utf8');
    const imports = [];
    JSON.stringify(parse(code, { sourceType: 'module', ecmaVersion: 'latest' }), (_, node) => {
      if (node?.type === 'ImportExpression' || node?.type === 'ImportDeclaration' ||
          (node?.type?.startsWith('Export') && node.source)) imports.push(node.source.value);
      if (node?.type === 'Identifier') assert.notEqual(node.name, 'require');
      return node;
    });
    assert.deepEqual(imports, file === 'comments.mjs' ? ['./vendor/comment-lexer.mjs'] : []);
    assert.doesNotMatch(code, /\b(?:TODO|FIXME)\b|@review-note/);
  }
});

test('rows preserve UTF-16 offsets, physical vs Git lines, closed flags and hashbang exclusion', async () => {
  const source = '😀\r\n/** one\r * two\r\n */ x(); // three\n/* open\ntail';
  const spans = extractComments(source, { filename: 'src/a.ts' });
  assert.deepEqual(spans.map(s => [s.startOffset, s.endOffset, s.startLine, s.endLine, s.opener]), [
    [4, 23, 2, 4, '/*'], [29, 37, 4, 4, '//'], [38, 50, 5, 6, '/*'],
  ]);
  for (const span of spans) assert.equal(source.slice(span.startOffset, span.endOffset), span.raw);
  assert.deepEqual([...commentLines(source, 'src/a.ts')], [
    { line: 2, gitLine: 2, body: '* one', opener: '/*', closed: false },
    { line: 3, gitLine: 2, body: ' * two', opener: '/*', closed: false },
    { line: 4, gitLine: 3, body: ' ', opener: '/*', closed: true },
    { line: 4, gitLine: 3, body: ' three', opener: '//', closed: false },
    { line: 5, gitLine: 4, body: ' open', opener: '/*', closed: false },
    { line: 6, gitLine: 5, body: 'tail', opener: '/*', closed: false },
  ]);

  const shebang = '#!/usr/bin/env node\r\n/// doc\n/* body */';
  assert.equal(extractComments(shebang, { filename: 'x.js' })[0].opener, '#!');
  assert.deepEqual([...commentLines(shebang, 'x.js')].map(s => [s.line, s.body, s.closed]), [[2, '/ doc', false], [3, ' body ', true]]);

  const crDiff = 'header\r// @review-note bad TODO\r\n/*\r * @review-note bad TODO\n */';
  for (const [added, expected] of [[1, 2], [2, 4]]) {
    const ctx = {
      activeMode: 'in-repo', scope: 'diff', changes: [{ path: 'x.js', status: 'modified', addedLines: [added] }],
      inspectFile: () => ({ kind: 'file' }), readFile: () => crDiff,
    };
    for (const run of [todos, notes]) assert.deepEqual((await run(ctx)).findings.map(f => f.line), [expected]);
  }
});

test('strict, extended and mixed fallback modes delegate cleanly without keyword hacks', async () => {
  const bodies = (source, filename, extended) => [...commentLines(source, filename, { extended })].map(s => s.body);
  assert.deepEqual(bodies('url(//cdn) // note', 'a.css'), []);
  assert.deepEqual(bodies('url(//cdn) // note', 'a.css', true), [' note']);
  assert.deepEqual(bodies('/* one\ntwo', 'a.js'), [' one', 'two']);
  assert.deepEqual(bodies('/* one\ntwo', 'a.js', true), [' one']);
  assert.deepEqual(bodies('// note', 'data.json', true), []);
  assert.deepEqual(bodies('// note', '.vscode/settings.json'), [' note']);

  const mixed = 'https://example.org\nsrc/**\n# one\n// two';
  assert.deepEqual(extractComments(mixed, { filename: 'unknown' }), []);
  assert.deepEqual(bodies(mixed, 'unknown'), [' one', ' two']);

  const unknown = [
    'x# @review-note bad TODO', 'y;@review-note bad TODO', '--TODO: fix', '* TODO: fix',
    'count = 1 // TODO(#22): retry', 'count = 1 # @review-note bad', 'a/* @review-note bad TODO */',
  ].join('\n');
  assert.deepEqual(await findings('unknown', unknown), { todos: [[5, 'warn'], [7, 'block']], notes: [6, 7] });
});

test('polyglot detection and OFIDD hygiene checks integrate across dotenv, hash, PHP and decorative blocks', async () => {
  for (const [filename, language, source, line] of [
    ['.env', 'dotenv', 'KEY="a\n# hidden" # note', 2],
    ['Dockerfile', 'hash', "RUN curl https://example.org/Beyoncé's#frag # note", 1],
    ['x.php', 'php', '<?php echo "// hidden"; # note', 1],
    ['x.zig', 'zig', 'const x = \\\\// hidden\n//! note', 2],
    ['x.ps1', 'powershell', '$x = @"\r\n# hidden\r\n"@\r\n<# note#>', 4],
    ['x.vue', 'vue', '<script lang="ts">let x = "// hidden";\r// note</script>', 2],
  ]) {
    assert.equal(detectLanguage(filename), language);
    assert.ok(SUPPORTED_LANGUAGES.includes(language));
    assert.deepEqual([...commentLines(source, filename)].map(s => [s.line, s.body]), [[line, ' note']], filename);
  }

  const env = [
    '\uFEFFCOLOR=#fff # @review-note bad', 'DOCS_URL=https://example.com/#@review-note',
    "NAME=Don't # @review-note bad TODO", 'A="start\n# hidden TODO\nend" # TODO: fix',
  ].join('\r\n');
  for (const file of ['.env', '.env.local']) {
    assert.equal(detectLanguage(file), 'dotenv');
    assert.deepEqual(await findings(file, env), { todos: [[3, 'block'], [6, 'block']], notes: [1, 3] }, file);
  }

  const hash = [
    "RUN curl https://example.org/Beyoncé's#frag # @review-note bad TODO",
    'RUN curl https://example.org/#@review-note', 'x="# TODO" # TODO: fix',
  ].join('\r\n');
  for (const file of ['Dockerfile', 'Makefile']) {
    assert.deepEqual(await findings(file, hash), { todos: [[1, 'block'], [3, 'block']], notes: [1] }, file);
  }

  const php = [
    '<!-- @review-note bad TODO --><?php /* @review-note bad TODO */',
    'echo "?> <!-- @review-note bad TODO -->";',
    '# @review-note bad TODO ?><div title="<!-- @review-note bad TODO -->"></div>',
    '<!--\n<?php // @review-note bad TODO\n?>\n@review-note bad TODO\n-->',
  ].join('\n');
  for (const file of ['a.php', 'a.phtml']) {
    const spans = extractComments(php, { filename: file });
    for (let i = 1; i < spans.length; i++) assert.ok(spans[i - 1].endOffset <= spans[i].startOffset, file);
    assert.deepEqual(await findings(file, php), {
      todos: [[1, 'block'], [1, 'block'], [3, 'block'], [5, 'block'], [7, 'block']], notes: [1, 1, 3, 7],
    }, file);
  }

  for (const [file, lines] of [
    ['a.hs', ['{- @review-note TAG: hack --}', '{- @review-note TAG: --}', '{-| @review-note bad -}']],
    ['a.ps1', ['<# @review-note TAG: hack ##>', '<## @review-note bad #>']],
    ['a.lisp', ['#| @review-note TAG: hack ||#', '#|| @review-note bad |#']],
    ['a.properties', ['!! @review-note bad']],
  ]) assert.deepEqual((await findings(file, lines.join('\n'))).notes, lines.map((_, i) => i + 1), file);
});
