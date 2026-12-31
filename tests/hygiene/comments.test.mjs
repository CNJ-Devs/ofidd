import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { parse } from '../../skills/ofidd/scripts/utils/vendor/acorn.mjs';
import {
  commentLines, detectLanguage, envComments, extractComments, SUPPORTED_LANGUAGES,
} from '../../skills/ofidd/scripts/utils/comments.mjs';

test('spans retain UTF-16 offsets and physical lines across mixed line endings', () => {
  const source = '😀\r\n/** one\r * two\n */ x(); // three';
  const spans = extractComments(source, { filename: 'src/a.ts' });
  assert.deepEqual(spans.map(s => [s.startOffset, s.endOffset, s.startLine, s.endLine, s.opener]), [
    [4, 22, 2, 4, '/*'], [28, 36, 4, 4, '//'],
  ]);
  for (const span of spans) assert.equal(source.slice(span.startOffset, span.endOffset), span.raw);
  assert.deepEqual([...commentLines(source, 'src/a.ts')].map(({ line, body }) => [line, body]), [
    [2, '* one'], [3, ' * two'], [4, ' '], [4, ' three'],
  ]);
});

test('strict, extended and unknown-file modes preserve distinct comment boundaries', () => {
  const bodies = (source, filename, extended) => [...commentLines(source, filename, { extended })].map(s => s.body);
  assert.deepEqual(bodies('url(//cdn) // note', 'a.css'), []);
  assert.deepEqual(bodies('url(//cdn) // note', 'a.css', true), [' note']);
  assert.deepEqual(bodies('/* one\ntwo', 'a.js'), [' one', 'two']);
  assert.deepEqual(bodies('/* one\ntwo', 'a.js', true), [' one']);
  const mixed = 'https://example.org\nsrc/**\n# one\n// two';
  assert.deepEqual(extractComments(mixed, { filename: 'unknown' }), []);
  assert.deepEqual(bodies(mixed, 'unknown'), [' one', ' two']);
  assert.deepEqual(bodies('// note', 'data.json', true), []);
  assert.deepEqual(bodies('// note', '.vscode/settings.json'), [' note']);
});

test('polyglot literals hide delimiters while real comments preserve their opening lines', () => {
  for (const [filename, language, source, line] of [
    ['x.php', 'php', '<?php echo "// hidden"; # note', 1],
    ['x.zig', 'zig', 'const x = \\\\// hidden\n//! note', 2],
    ['x.exs', 'elixir', 'x = ~s(# hidden) # note', 1],
    ['x.scala', 'scala', 'val x = """\n// hidden""" // note', 2],
    ['x.dart', 'dart', 'var x = r"// hidden"; // note', 1],
    ['x.ps1', 'powershell', '$x = @"\r\n# hidden\r\n"@\r\n<# note#>', 4],
    ['x.vue', 'vue', '<script lang="ts">let x = "// hidden";\r// note</script>', 2],
    ['x.svelte', 'svelte', '<style>url(//hidden)\n/* note*/</style>', 2],
  ]) {
    assert.equal(detectLanguage(filename), language);
    assert.ok(SUPPORTED_LANGUAGES.includes(language));
    assert.deepEqual([...commentLines(source, filename)].map(s => [s.line, s.body]), [[line, ' note']], filename);
  }
});

test('the adapter and generated lexer need only the distributed ESM bundle', () => {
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
  }
});

test('the JS hashbang is a raw span but only comments following it reach the checks', () => {
  const source = '#!/usr/bin/env node\r\n/// doc\n/* body */';
  assert.equal(extractComments(source, { filename: 'x.js' })[0].opener, '#!');
  assert.deepEqual([...commentLines(source, 'x.js')].map(s => [s.line, s.body]), [[2, '/ doc'], [3, ' body ']]);
});

test('Git counts LF hunks while both checks report physical lines including standalone CR', async () => {
  const { run: todos } = await import('../../skills/ofidd/scripts/hygiene-checks/todo-anchors.mjs');
  const { run: notes } = await import('../../skills/ofidd/scripts/hygiene-checks/review-notes.mjs');
  const source = 'header\r// @review-note bad TODO\r\n/*\r * @review-note bad TODO\n */';
  for (const [added, expected] of [[1, 2], [2, 4]]) {
    const ctx = {
      activeMode: 'in-repo', scope: 'diff', changes: [{ path: 'x.js', status: 'modified', addedLines: [added] }],
      inspectFile: () => ({ kind: 'file' }), readFile: () => source,
    };
    for (const run of [todos, notes]) {
      assert.deepEqual((await run(ctx)).findings.map(f => f.line), [expected]);
    }
  }
});

test('explicit inline notes in unknown files survive adjacent code and hash citations', async () => {
  const { run } = await import('../../skills/ofidd/scripts/hygiene-checks/review-notes.mjs');
  const files = {
    'main.tf': 'count = 1 // @review-note COMPAT [ref:#22]: hack',
    'service.proto': 'syntax = "proto3";// @review-note bad',
    unknown: [
      'value = "x;// @review-note bad"', 'x# @review-note bad', 'y;@review-note bad',
      'z-- @review-note bad', 'a/* @review-note bad */', 'a<!--@review-note TAG: hack-->',
      'text = `example', 'x;// @review-note bad', '`', 'x/*', ' * @review-note bad', ' */',
    ].join('\n'),
  };
  const result = await run({
    activeMode: 'in-repo', scope: 'diff', inspectFile: () => ({ kind: 'file' }), readFile: path => files[path],
    changes: Object.keys(files).map(path => ({ path, status: 'added', addedLines: null })),
  });
  assert.deepEqual(result.findings.map(f => [f.path, f.line]), [
    ['main.tf', 1], ['service.proto', 1], ...[2, 3, 4, 5, 6, 11].map(line => ['unknown', line]),
  ]);
  assert.match(result.findings[0].message, /platitude/);
  assert.match(result.findings[1].message, /syntax/);
});

test('an issue number in an unknown-file TODO does not turn its opener into division', async () => {
  const { run } = await import('../../skills/ofidd/scripts/hygiene-checks/todo-anchors.mjs');
  const result = await run({
    activeMode: 'in-repo', scope: 'repo', allTrackedFiles: ['unknown'], inspectFile: () => ({ kind: 'file' }),
    readFile: () => 'count = 1 // TODO(#22): retry\nmsg = "count = 1 // TODO(#22): hidden"',
  });
  assert.deepEqual(result.findings.map(f => [f.line, f.severity]), [[1, 'warn']]);
});

async function findings(path, source, targets = []) {
  const { run: todos } = await import('../../skills/ofidd/scripts/hygiene-checks/todo-anchors.mjs');
  const { run: notes } = await import('../../skills/ofidd/scripts/hygiene-checks/review-notes.mjs');
  const ctx = {
    activeMode: 'in-repo', scope: 'repo', allTrackedFiles: [path], readFile: () => source,
    inspectFile: name => ({ kind: name === path || targets.includes(name) ? 'file' : 'missing' }),
  };
  return {
    todos: (await todos(ctx)).findings.map(f => [f.line, f.severity]),
    notes: (await notes(ctx)).findings.map(f => f.line),
  };
}

test('unknown-file extraction preserves citations and comment prose verbatim', async () => {
  const citation = '// @review-note IO [ref:docs/spec.md#@review-note]: Reordering loses writes.';
  const source = [citation, 'count = 1 // example: // @review-note bad'].join('\n');
  assert.deepEqual((await findings('example.tf', source, ['docs/spec.md'])).notes, []);
  assert.deepEqual([...commentLines(source, 'example.tf', { extended: true })].map(s => s.body),
    [citation.slice(2), ' example: // @review-note bad']);
});

test('unknown-file lookalikes, contractions and globs cannot swallow real notes', async () => {
  for (const [source, line] of [
    ['x = 1 //*\n * @review-note TAG: valid premise\n// @review-note bad\n/* ok */', 3],
    ['https://@review-note-docs/path // @review-note bad', 1],
    ['x = a;@review-note-1 // @review-note bad', 1],
    ['glob = src/**@review-note-x\n// @review-note bad\n/* ok */', 2],
    ["msg = it's ok // @review-note bad", 1],
    ['a/* header\n * @review-note bad\n */', 2],
  ]) assert.deepEqual((await findings('example.tf', source)).notes, [line], source);
});

test('unknown-file inline issue anchors retain context before the marker', async () => {
  const source = [
    'count = 1 // [ops] TODO(#0): retry', 'count = 1 // (ops) TODO(#22)',
    'count = 1 // urgent TODO(#22): retry', 'name = local.foo // NOTE: FIXME(#22)',
  ].join('\r\n');
  assert.deepEqual((await findings('example.tf', source)).todos,
    [[1, 'block'], [2, 'block'], [3, 'warn'], [4, 'block']]);
  assert.deepEqual(await findings('a.proto', 'syntax = "proto3";/** docs\n * TODO: fix\n * @review-note bad\n */'),
    { todos: [[2, 'block']], notes: [3] });
  for (const file of ['a.f', 'unknown']) {
    assert.deepEqual((await findings(file, '* TODO: fix\n  x * TODO\n"// TODO"')).todos, [[1, 'block']]);
  }
});

test('PHP templates report markup and PHP comments in order, excluding literals', async () => {
  const html = '<!-- @review-note bad TODO -->';
  assert.deepEqual(await findings('a.php', '<?php echo 1; ?>\n' + html), { todos: [[2, 'block']], notes: [2] });
  const source = [
    html + '<?php /* @review-note bad TODO */',
    'echo "?> ' + html + '"; /* ?> */',
    '$value = <<<TEXT', '?> ' + html, 'TEXT;',
    '# @review-note bad TODO ?>' + html,
    '<div title="' + html + '"></div>',
    '<?php echo 1; ?>' + html,
  ].join('\r');
  const lines = [1, 1, 6, 6, 8];
  assert.deepEqual(await findings('a.phtml', source), { todos: lines.map(n => [n, 'block']), notes: lines });
});

test('environment values and hash-language URL fragments leave trailing comments visible', async () => {
  for (const file of ['.env', 'config/.env.production']) {
    const source = 'COLOR=#fff # @review-note bad\nDOCS_URL=https://example.com/#@review-note';
    assert.deepEqual((await findings(file, source)).notes, [1], file);
  }
  for (const file of ['Dockerfile', 'Makefile', 'config/app.conf']) {
    const source = [
      'RUN curl https://example.com/path#fragment # @review-note bad',
      'RUN curl https://example.com/#@review-note',
      'x=https://example.org/#one https://example.org/#two "# TODO" # TODO: fix',
      'x=https://example.org/#TODO', 'x="# @review-note bad" # @review-note bad',
    ].join('\r\n');
    assert.deepEqual(await findings(file, source), { todos: [[3, 'block']], notes: [1, 5] }, file);
  }
});

test('decorative Haskell, PowerShell, Lisp and properties delimiters cannot supply a premise', async () => {
  for (const [file, lines] of [
    ['a.hs', ['{- @review-note TAG: hack --}', '{- @review-note TAG: --}', '{-| @review-note bad -}']],
    ['a.ps1', ['<# @review-note TAG: hack ##>', '<## @review-note bad #>']],
    ['a.lisp', ['#| @review-note TAG: hack ||#', '#|| @review-note bad |#']],
    ['a.properties', ['!! @review-note bad']],
  ]) assert.deepEqual((await findings(file, lines.join('\n'))).notes, lines.map((_, i) => i + 1), file);
});

test('embedded PHP and multiline dotenv strings do not expose quoted anchors', async () => {
  const markup = '<div title="<?php echo 1; ?> <!-- @review-note bad TODO -->">x</div>';
  const env = 'A="start\nNAME=Don\'t # @review-note bad TODO\nend" # @review-note bad TODO';
  assert.deepEqual(await findings('x.php', markup), { todos: [], notes: [] });
  assert.deepEqual(await findings('.env.local', env), { todos: [[3, 'block']], notes: [3] });
  const wrapped = '<!--\n<?php // @review-note bad TODO\n?>\n@review-note bad TODO\n-->';
  assert.deepEqual(await findings('x.php', wrapped), { todos: [[2, 'block'], [4, 'block']], notes: [2, 4] });
});

test('closed adjacent blocks need neither a leading space nor a decorative star on each row', async () => {
  for (const [source, line] of [
    ['message User/*\n @review-note bad TODO\n */ {}', 2],
    ['message User/**@review-note bad TODO */ {}', 1],
    ['message User/*header\n @review-note bad TODO */ {}', 2],
  ]) assert.deepEqual(await findings('a.proto', source), { todos: [[line, 'block']], notes: [line] });
});

test('templates without PHP islands may start with text while PHP fragments retain quoted markup', async () => {
  const html = '<!-- @review-note bad TODO -->';
  for (const path of ['a.phtml', 'a.php']) {
    assert.deepEqual(await findings(path, 'Welcome <div>' + html + '</div>'), { todos: [[1, 'block']], notes: [1] });
    assert.deepEqual(await findings(path, 'Use this ' + html), { todos: [[1, 'block']], notes: [1] });
    assert.deepEqual(await findings(path, '// @review-note bad TODO <!-- text -->'), { todos: [[1, 'block']], notes: [1] });
    assert.deepEqual(await findings(path, 'echo "' + html + '";'), { todos: [], notes: [] });
  }
});

test('compact issue markers survive unknown-file directives and fixed-form comment leaders', async () => {
  const tf = ['count = 1 #TODO(#0): retry', '#FIXME(#2): retry', 'x#y=TODO', '#id{ TODO }', '#define TODO 1'];
  assert.deepEqual((await findings('main.tf', tf.join('\n'))).todos, [[1, 'block'], [2, 'warn']]);
  const fixed = ['*TODO: fix', '*FIXME(#1): retry', '**bold** TODO', '*italic* TODO', ' *TODO', '* @review-note bad'];
  assert.deepEqual(await findings('a.f', fixed.join('\r')), { todos: [[1, 'block'], [2, 'warn']], notes: [] });
});

test('a slash path or failed regex probe cannot consume the comment after it', async () => {
  const source = ['/opt', '/opt/bin', '/opt\\/', '/[broken = /['].map(root =>
    'root = ' + root + ' # @review-note bad TODO').join('\r\n');
  const lines = [1, 2, 3, 4];
  assert.deepEqual(await findings('app.cfg', source), { todos: lines.map(n => [n, 'block']), notes: lines });
});

test('dotenv distinguishes unquoted apostrophes, value fragments and literal single-quote backslashes', async () => {
  const source = [
    'COLOR=#fff # @review-note bad', 'COLOR=#@review-note', 'TAG=#TODO',
    "WIN_PATH='C:\\temp\\'", "NAME=Don't # @review-note bad TODO",
    "NAME=O'Reilly-Media", '# TODO: fix', "GREETING=Hello don't touch # @review-note bad TODO",
    "MSG=Don't! # @review-note bad TODO", 'DOCS_URL=https://example.com/#@review-note',
    'UNICODE=🪴 # end',
  ].join('\r\n');
  for (const file of ['.env', '.env.local', 'prod.env', 'config/app.env']) {
    assert.deepEqual(await findings(file, source), {
      todos: [5, 7, 8, 9].map(n => [n, 'block']), notes: [1, 5, 8, 9],
    }, file);
    for (const extended of [false, true]) {
      const rows = [...commentLines(source, file, { extended })];
      assert.deepEqual(rows.map(r => r.line), [1, 5, 7, 8, 9, 11]);
      assert.deepEqual(rows.map(r => r.body), [' @review-note bad', ' @review-note bad TODO', ' TODO: fix',
        ' @review-note bad TODO', ' @review-note bad TODO', ' end']);
    }
  }
});

test('dotenv spans retain exact UTF-16 slices across quoted rows and mixed line endings', () => {
  const source = 'A=🪴 # first\r\nB="x\r# hidden" # next\n#last';
  const spans = [...envComments(source)];
  assert.deepEqual(spans.map(s => [s.startOffset, s.endOffset, s.opener, s.raw, s.text]), [
    [5, 12, '#', '# first', ' first'], [29, 35, '#', '# next', ' next'], [36, 41, '#', '#last', 'last'],
  ]);
  for (const span of spans) assert.equal(source.slice(span.startOffset, span.endOffset), span.raw);
});

test('dotenv quotes only start at the value and double quotes and backticks can be escaped', async () => {
  for (const quote of ['"', '`']) {
    const source = 'export VAL=' + quote + 'a\\' + quote + '\r# @review-note bad TODO\nb' + quote +
      ' # @review-note bad TODO\nOTHER=x' + quote + ' # @review-note bad TODO';
    assert.deepEqual(await findings('app.env', source), { todos: [[3, 'block'], [4, 'block']], notes: [3, 4] });
  }
});

test('hash-family rescans stop URL fragments at separators and preserve quoted text', async () => {
  const source = [
    'URLS = https://a/#one https://b/wiki/Foo_(bar)#section # @review-note bad',
    'x=https://example.com/#frag;y="a # @review-note bad TODO"',
    'proxy_pass https://example.com/#frag;# @review-note bad TODO',
    "x=https://example.com/#frag,y='a # @review-note bad TODO'",
    'x=https://example.com/#frag"a # @review-note bad TODO"',
    'URLS = https://a/#one;https://b/#two,# @review-note bad TODO',
  ].join('\r');
  for (const file of ['Makefile', 'Dockerfile', 'nginx.conf', 'app.conf']) {
    assert.deepEqual(await findings(file, source), { todos: [[3, 'block'], [6, 'block']], notes: [1, 3, 6] }, file);
  }
});

test('PHP calls and template prefixes cannot expose quoted markup or comment contents', async () => {
  for (const source of [
    'printf("<!-- @review-note bad TODO -->");',
    '\\Lib\\emit("<!-- @review-note bad TODO -->");',
    'See //cdn.example.com <?php /* ?> */ echo "<!-- @review-note bad -->"; ?>',
    'Notice: "<?php /* ?> */ echo \'<!-- @review-note bad TODO -->\'; ?>"',
    'Notice: "<?php /* ?> <!-- @review-note bad --> */ ?>"',
    'See //cdn.example.com/@review-note TODO <?php echo 1; ?>',
  ]) assert.deepEqual(await findings('a.php', source), { todos: [], notes: [] }, source);
});

test('PHP masking retains closing tags in line comments and hides them in nowdocs and strings', async () => {
  const source = [
    'See //cdn.example.com <?php // @review-note bad TODO ?> <!-- @review-note bad TODO -->',
    '<?php # @review-note bad TODO ?>', "<?php $s = <<<'TEXT'", '?> <!-- @review-note bad TODO -->',
    '  TEXT;', 'echo "\\\"?> <!-- @review-note bad TODO -->"; ?>', '<!-- @review-note bad TODO -->',
  ].join('\r\n');
  const lines = [1, 1, 2, 7];
  assert.deepEqual(await findings('x.php', source), { todos: lines.map(n => [n, 'block']), notes: lines });
});

test('adversarial dotenv, fragment, slash and PHP scans scale with input length', () => {
  const cases = [
    ['prod.env', n => "NAME=O'Reilly-Media # keep\nA=\"# hidden\"\r".repeat(n) + 'B="' + '\\"'.repeat(n), n => n],
    ['Makefile', n => 'https://a/wiki/Foo_(bar)#one;'.repeat(n) + '# keep', () => 1],
    ['path.cfg', n => 'x = /a; '.repeat(n) + '# keep', () => 1],
    ['line.cfg', n => 'x = /a // '.repeat(n) + '# keep', () => 0],
    ['url.cfg', n => "https://a/Newton's_law#frag;".repeat(n) + ' # keep', () => 1],
    ['nginx.conf', n => "https://a/#Newton's_law;".repeat(n) + '# keep', () => 1],
    ['app.env', n => 'X = " # hidden" # keep\n'.repeat(n), n => n],
    ['a.phtml', n => 'Copyright (c) 2026\n' + '<!-- keep -->'.repeat(n), n => n],
    ['app.cfg', n => 'x = /[ '.repeat(n) + '# keep', () => 1],
    ['flags.cfg', n => 'x = /opt, '.repeat(n) + ' # keep', () => 1],
    ['regex.awk', n => 'x = /foo # hidden/gi; '.repeat(n) + ' # keep', () => 1],
    ['Dockerfile', n => "# https://a/\nRUN echo `foo\n# keep\n".repeat(n), n => n],
    ['nginx.conf', n => "https://a/Beyoncé's_law#one;".repeat(n) + '# keep', () => 1],
    ['bom.env', n => '\uFEFFX = "' + '# hidden\n'.repeat(n) + '" # keep', () => 1],
    ['class.phtml', n => 'class A extends B' + ' '.repeat(n) + '<!-- keep -->', () => 1],
    ['extends.phtml', n => 'class A extends ' + ' '.repeat(n) + '<!-- keep -->', () => 1],
    ['implements.phtml', n => 'class A implements ' + ' '.repeat(n) + '<!-- keep -->', () => 1],
    ['snippet.php', n => 'printf ("<?php // hidden ?>"); // keep\n'.repeat(n), n => n],
    ['bracket.cfg', n => 'x = /[ '.repeat(n) + "re = /'/; // keep", () => 1],
    ['duplicate.cfg', n => 'root = /opt # keep:/' + 's'.repeat(n) + '\n# keep', () => 1],
    ['awk.awk', n => '$0 ~ /foo # hidden/{print $0}\n# keep\n'.repeat(n), n => n],
    ['nested.php', n => 'return ' + '['.repeat(n) + '"<?php // hidden ?>"' + ']'.repeat(n) + '; // keep', () => 1],
    ['call.php', n => 'printf(\n' + 'fn('.repeat(n) + '0' + ')'.repeat(n) + '\n); // keep', () => 1],
    ['single.php', n => 'fn('.repeat(n) + '")"' + ')'.repeat(n) + '; // keep', () => 1],
    ['text.phtml', n => 'Pricing (' + '$5 '.repeat(n) + ')\n<!-- keep -->', () => 1],
    ['trailing.php', n => 'echo "hello"; ?>\n' + '<!-- keep -->'.repeat(n), n => n],
    ['class.cfg', n => 'x = /[ '.repeat(n) + '] // keep', () => 1],
    ['a.php', n => 'x <?php /* ?> */ // keep ?>'.repeat(n) + '<?php ' + '/* <? '.repeat(n), n => n],
    ['b.php', n => '<?php $s = <<<END\n?>\nEND; ?>'.repeat(n) + '<?php ' + '<<<WORD\n'.repeat(n), () => 0],
    ['c.php', n => '<?php echo "' + '\\"<? ?> '.repeat(n), () => 0],
  ];
  for (const [filename, make, expected] of cases) {
    // Compare process CPU rather than wall time while the other suites run.
    // Use the best of three to limit GC noise, with headroom for short samples.
    function measure(n) {
      const source = make(n);
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const start = process.cpuUsage();
        let count = 0;
        for (const { body } of commentLines(source, filename, { extended: true })) {
          if (body.trim() === 'keep') count++;
        }
        const { user, system } = process.cpuUsage(start);
        best = Math.min(best, user + system);
        assert.equal(count, expected(n), filename);
      }
      return best;
    }
    measure(64);
    const small = measure(1024), large = measure(8192);
    assert.ok(large < 28 * small + 5000, filename + ' grew from ' + small + ' to ' + large + ' µs for 8× input');
  }
});

test('PHP keywords at the start of prose still permit HTML comments', async () => {
  const html = '<!-- @review-note bad TODO -->';
  for (const prefix of ['Return to <a href="/">home</a>', 'Print this page', 'Include the details', 'Class schedule']) {
    assert.deepEqual(await findings('example.phtml', prefix + ' ' + html), { todos: [[1, 'block']], notes: [1] });
  }
  for (const code of [
    `return "${html}";`, `print "${html}";`, `echo "${html}";`, `return sprintf("${html}");`,
    `function render() { return "${html}"; }`,
  ]) assert.deepEqual(await findings('example.php', code), { todos: [], notes: [] });
});

test('spaced dotenv assignments protect quoted anchors across physical lines', async () => {
  const source = [
    'X = "🪴 # TODO" # @review-note bad', 'FOO = "bar # @review-note bad TODO"',
    'CERT = "-----BEGIN-----', '# @review-note bad TODO', '-----END-----"',
    "export KEY =\t' # TODO'", 'VALUE = ` # @review-note bad TODO`',
  ].join('\r\n');
  for (const file of ['.env', 'prod.env']) {
    assert.deepEqual(await findings(file, source), { todos: [], notes: [1] });
  }
  assert.deepEqual([...envComments(source)].map(s => [s.startOffset, s.raw]), [[16, '# @review-note bad']]);
});

test('hash URL masking preserves apostrophes, continued quotes and verbatim comments', async () => {
  const source = [
    "RUN curl https://en.wikipedia.org/wiki/Main#Newton's_law # @review-note bad TODO",
    "RUN curl https://en.wikipedia.org/wiki/Newton's_law#@review-note",
    'set $a https://a/#frag; set $b "start \\', 'end"; # @review-note bad TODO',
    'x="https://a/#url \\" # TODO" # keep https://b/#frag',
    "x='https://a/#url # TODO' # keep", 'x=`https://a/#url \\` # TODO` # keep',
    'x=https://a/🪴#fragment # 🪴 https://a/#fragment',
  ].join('\r\n');
  for (const file of ['Makefile', 'Dockerfile', 'nginx.conf']) {
    assert.deepEqual(await findings(file, source), { todos: [[1, 'block'], [4, 'block'], [7, 'block']], notes: [1, 4] }, file);
    assert.deepEqual([...commentLines(source, file)].map(s => [s.line, s.body]), [
      [1, ' @review-note bad TODO'], [4, ' @review-note bad TODO'], [5, ' keep https://b/#frag'],
      [6, ' keep'], [7, ' TODO` # keep'], [8, ' 🪴 https://a/#fragment'],
    ]);
  }
});

test('unknown URL boundaries leave quoted values and adjacent comments to the scanner', async () => {
  const source = [
    'url = https://example.com,"foo # @review-note bad TODO"',
    'url = https://example.com,"foo bar" // @review-note bad TODO',
    'proxy_pass https://example.com;# @review-note bad TODO',
    'proxy_pass https://example.com;// @review-note bad TODO',
    "url = https://example.com,'foo # @review-note bad TODO'",
    "url = https://example.com/Newton's_law#@review-note",
    'url = https://example.com,/* @review-note bad TODO */',
  ].join('\n');
  const lines = [2, 3, 4, 7];
  assert.deepEqual(await findings('proxy.cfg', source), { todos: lines.map(n => [n, 'block']), notes: lines });
});

test('unknown absolute paths cannot borrow a regex terminator from comments or later strings', async () => {
  const source = [
    'root = /opt # TODO: use /srv', 'root = /opt // @review-note bad TODO',
    'base = /api // @review-note bad TODO', 'base = /api /* @review-note bad TODO */',
    'root = /opt # @review-note bad (see https://example.com)', 'root = / # TODO: migrate to /var/data',
    'root = /opt; msg = "path /var # @review-note bad TODO"',
    'root = /opt; msg = "use /tmp" // @review-note bad TODO',
    "const re = /'/; // @review-note bad", 'const re = /[/*]`/;', 're = /# TODO/;',
  ].join('\n');
  assert.deepEqual(await findings('app.cfg', source), {
    todos: [1, 2, 3, 4, 6, 8].map(n => [n, 'block']), notes: [2, 3, 4, 5, 8, 9],
  });
});

test('compact dash anchors survive flags and hyphenated selectors', async () => {
  assert.deepEqual((await findings('db.vhd', '--TODO(#0): fix\n--FIXME: fix\n--flag TODO')).todos,
    [[1, 'block'], [2, 'block']]);
  assert.deepEqual((await findings('style.postcss', '#nav-bar { content: "TODO"; }\n#TODO(#0): retry')).todos,
    [[2, 'block']]);
});

test('tagless PHP statements keep embedded tags and markup inside literals', async () => {
  const tag = '<?php // @review-note bad TODO ?>';
  const html = '<!-- @review-note bad TODO -->';
  for (const code of [
    'printf("<?php echo 1; ?>");', 'printf("' + tag + '");', 'Logger::info("' + tag + '");',
    'Logger::info("' + html + '");', "return <<<'TEXT'\n" + html + '\nTEXT;',
    'class A extends B { const X = "' + html + '"; }', 'return 1;', 'return (1);',
    'yield "' + html + '";', 'throw fail("' + html + '");', 'namespace Lib; use Lib\\A;',
    'final readonly class A {}', 'abstract class A {}', 'interface A {}', 'trait A {}', 'enum A {}',
    'use Lib\\A;', 'declare(strict_types=1);', 'const VALUE = 1;', 'static $val = 1;',
    'public function run() {}', 'private $x;', 'protected $x;', '$var = "' + tag + '";',
  ]) {
    assert.deepEqual(await findings('a.php', code), { todos: [], notes: [] }, code);
    const line = code.split('\n').length;
    assert.deepEqual(await findings('a.php', code + ' // @review-note bad TODO'),
      { todos: [[line, 'block']], notes: [line] }, code);
  }
});

test('tagless templates distinguish prose, parentheticals and markup URLs from PHP', async () => {
  for (const file of ['a.phtml', 'a.php']) {
    for (const prefix of ['Copyright (c) 2026\n', 'Overview\n(beta)\n', 'Return 100% ', 'Print (draft) ']) {
      const line = prefix.split('\n').length;
      assert.deepEqual(await findings(file, prefix + '<!-- @review-note bad TODO -->'),
        { todos: [[line, 'block']], notes: [line] }, prefix);
    }
    assert.deepEqual(await findings(file, '<p>See https://example.org/TODO</p>'), { todos: [], notes: [] });
  }
});

test('a dotenv BOM preserves the opening quote and original UTF-16 offsets', async () => {
  const source = '\uFEFFX = "🪴 # TODO" # @review-note bad';
  for (const file of ['.env', 'prod.env']) {
    assert.deepEqual(await findings(file, source), { todos: [], notes: [1] });
    assert.deepEqual(await findings(file, '\uFEFFFOO = "bar # @review-note bad TODO"'), { todos: [], notes: [] });
  }
  assert.deepEqual([...envComments(source)], [{
    startOffset: 17, endOffset: source.length, opener: '#', raw: '# @review-note bad', text: ' @review-note bad',
  }]);
});

test('backticks cannot suppress hash comments after URLs or across rows', async () => {
  const source = '# See https://example.com\r\nRUN echo `foo\r\n# TODO: fix\n# @review-note bad';
  for (const file of ['Dockerfile', 'Makefile']) {
    assert.deepEqual(await findings(file, source), { todos: [[3, 'block']], notes: [4] });
  }
});

test('Unicode word apostrophes keep URL fragments separate from trailing anchors', async () => {
  for (const file of ['app.cfg', 'Makefile', 'nginx.conf']) {
    const source = [
      "url = https://example.org/Beyoncé's_discography#Albums # TODO: update",
      "url = https://example.org/数据's#@review-note # @review-note bad",
      "url = https://example.org/𝟙's#TODO",
    ].join('\n');
    assert.deepEqual(await findings(file, source), { todos: [[1, 'block']], notes: [2] }, file);
  }
});

test('regex closers protect embedded markers but leave trailing comments visible', async () => {
  for (const re of [
    '/foo # TODO/;', '/ # TODO/;', '/foo; # TODO/;', '/foo # @review-note bad/;',
    '/foo; "bar"/;', '/foo # TODO/gi;', '/foo # TODO/.match?(s)', '/foo # TODO/)',
    '/foo # TODO/', '/foo # TODO/ ', '/[/*] # TODO/u;', '/foo\\/bar # TODO/;',
  ]) assert.deepEqual(await findings('script.awk', 're = ' + re), { todos: [], notes: [] }, re);
  assert.deepEqual(await findings('app.cfg', 'const re = /foo #/; // @review-note bad'), { todos: [], notes: [1] });
});

test('unknown paths cannot consume comment anchors or slashes inside subsequent fields', async () => {
  for (const source of [
    'root = /数据 # TODO: use /srv', 'root = /opt # TODO: use /srv',
    'root = / # TODO: migrate to /var/data', 'paths = (/opt) # TODO: use /srv',
    'root = /$DIR # TODO: use /srv', 'root = /opt/bin # TODO: use /var/data',
  ]) assert.deepEqual(await findings('app.cfg', source), { todos: [[1, 'block']], notes: [] }, source);
  assert.deepEqual(await findings('app.cfg', 'root = /opt # @review-note bad (see https://example.com/)'),
    { todos: [], notes: [1] });
  for (const source of [
    'root = /opt // @review-note bad TODO', 'base = /api /* @review-note bad TODO */',
    'root = /opt; msg = "use /tmp" // @review-note bad TODO',
  ]) assert.deepEqual(await findings('app.cfg', source), { todos: [[1, 'block']], notes: [1] }, source);
  for (const path of ['/var', '/i']) {
    assert.deepEqual(await findings('app.cfg', 'paths = /opt, "path ' + path + ' # @review-note bad TODO"'),
      { todos: [], notes: [] }, path);
  }
});

test('template headings and quoted PHP islands retain HTML and PHP comments', async () => {
  for (const file of ['a.php', 'a.phtml']) {
    for (const prefix of [
      '"Notice"', "'Notice'", '`Notice`', '# Notice', 'Public notice', 'Private notice', 'Protected content',
      'Static page', 'Use this as a guide', 'Class A: Overview', 'Return 1. Overview', 'Print "Draft"',
      'Static page <?php echo $v; ?>',
    ]) assert.deepEqual(await findings(file, prefix + '\n<!-- @review-note bad TODO -->'),
      { todos: [[2, 'block']], notes: [2] }, prefix);
    assert.deepEqual(await findings(file, 'Private notice: see https://example.org/TODO'), { todos: [], notes: [] });
    assert.deepEqual(await findings(file, '"<?php // @review-note bad TODO ?>"'), { todos: [[1, 'block']], notes: [1] });
  }
});

test('tagless PHP starts in code mode and keeps physical and Git line coordinates', async () => {
  const call = 'printf ("<?php // @review-note bad TODO ?>");';
  assert.deepEqual(await findings('a.php', '$x = $a <MAX_N and $y;\nprintf("<?php // @review-note bad TODO ?>");'),
    { todos: [], notes: [] });
  assert.deepEqual(await findings('a.php', 'return true; // @review-note bad TODO'),
    { todos: [[1, 'block']], notes: [1] });
  for (const prefix of [
    '', '$x = $a <MAX_N and $y;\n', 'if ($flag) { echo 1; } ', 'Logger::info ("a"); ',
    'return true; ', 'return false; ', 'return null; ', 'return 1; ', 'return ($a); ',
    'enum A: string {} ', 'enum B : int {} ', 'class A extends B implements C, D {} ',
    'namespace Lib; ', 'use function Lib\\f as g; ', 'use const Lib\\ID; ', 'use Lib\\Foo as Bar; ',
    'function &render($a): ?Foo { return $a; } ', 'declare(strict_types=1); ',
    'public readonly int $x; ', 'private ?Foo $x; ', 'protected static $x; ', 'const VALUE = 1; ',
  ]) {
    const code = prefix + call;
    const line = code.split('\n').length;
    assert.deepEqual(await findings('a.php', code), { todos: [], notes: [] }, code);
    assert.deepEqual(await findings('a.php', code + ' // @review-note bad TODO'),
      { todos: [[line, 'block']], notes: [line] }, code);
  }
  const source = '$x = $a <MAX_N and $y;\r' + call + ' // first\r\n/* second */';
  assert.deepEqual([...commentLines(source, 'a.php')].map(s => [s.line, s.gitLine, s.body]),
    [[2, 1, ' first'], [3, 2, ' second ']]);
});

test('unknown paths leave space-preceded slashes in comments and quoted fields intact', async () => {
  for (const suffix of ['use /', 'use / instead', 'use /sys', '(mount at /)', 'ratio 1 / 2', 'mount:/sys']) {
    assert.deepEqual(await findings('app.cfg', 'root = /opt # TODO: ' + suffix),
      { todos: [[1, 'block']], notes: [] }, suffix);
  }
  const source = [
    'paths = (/opt) # TODO: use /', 'paths = /opt "path / " # @review-note bad TODO',
    'paths = /opt "path / # @review-note bad TODO"', "msg = Beyoncé's # TODO: fix",
    "msg = 𝟙's # TODO: fix",
  ].join('\r\n');
  assert.deepEqual(await findings('app.cfg', source), {
    todos: [1, 2, 4, 5].map(n => [n, 'block']), notes: [2],
  });
});

test('awk patterns and regex punctuation protect markers without hiding a later regex', async () => {
  for (const pattern of [
    '$0 ~ /foo # @review-note bad/ { print $1 }', '/foo # @review-note bad/{print $0}',
    '$0 !~ /foo # TODO/gi{print $1}', "re = /foo; ' # TODO/;", 're = /foo, " # @review-note bad/;',
  ]) assert.deepEqual(await findings('script.awk', pattern), { todos: [], notes: [] }, pattern);
  for (const prefix of ['x = /a; msg = "[";', 'x = /a; msg = "[[";', 'x = /a; msg = "quoted";']) {
    assert.deepEqual(await findings('app.cfg', prefix + " re = /'/; // @review-note bad TODO"),
      { todos: [[1, 'block']], notes: [1] }, prefix);
  }
  for (const pattern of ["re = /foo;'/;", 're = /foo,"/;', "re = /foo,'/;", 're = /foo;"/;']) {
    assert.deepEqual(await findings('app.cfg', pattern + ' // @review-note bad TODO'),
      { todos: [[1, 'block']], notes: [1] }, pattern);
  }
});

test('parenthesized template prose leaves HTML comments and embedded PHP visible', async () => {
  const html = '<!-- @review-note bad TODO -->';
  for (const file of ['a.php', 'a.phtml']) {
    for (const prose of [
      'Pricing ($5 per user)', 'Price ($10)', "Note (don't edit)", 'Warning (see "docs")', 'Status (draft; WIP)',
    ]) assert.deepEqual(await findings(file, prose + '\n' + html), { todos: [[2, 'block']], notes: [2] }, prose);
    assert.deepEqual(await findings(file, "Note (don't edit) <?php // @review-note bad TODO ?>\n" + html),
      { todos: [[1, 'block'], [2, 'block']], notes: [1, 2] });
  }
});

test('PHP arrays, multiline calls and string continuations distinguish code from quoted tags', async () => {
  const tag = '"<?php // @review-note bad TODO ?>"';
  for (const code of [
    'return [];', 'return [' + tag + '];', 'return [["]"], [' + tag + ']];',
    'printf(\n  ' + tag + '\n);', 'printf(\r\n  sprintf(")", ' + tag + ')\r\n);',
    'printf(")");', 'printf(sprintf("x"));', 'printf(") <?php // @review-note bad TODO ?>");',
    'return sprintf(")");', 'if (check($x)) { echo "ok"; }',
    'echo "a" . "b";', 'echo "a", "b";', 'echo "a" . ' + tag + ';', 'echo "a", ' + tag + ';',
  ]) {
    const line = code.split('\n').length;
    assert.deepEqual(await findings('a.php', code), { todos: [], notes: [] }, code);
    assert.deepEqual(await findings('a.php', code + ' // @review-note bad TODO'),
      { todos: [[line, 'block']], notes: [line] }, code);
  }
});

test('tagless PHP resumes markup after a real closing tag with original line coordinates', async () => {
  const html = '<!-- @review-note bad TODO -->';
  assert.deepEqual(await findings('a.php', 'echo "hello"; ?>\n' + html), { todos: [[2, 'block']], notes: [2] });
  const source = 'printf("<?php // hidden ?>"); /* ?> */ // keep ?>\r' + html + '\r\n<?php # last ?>';
  assert.deepEqual([...commentLines(source, 'a.phtml')].map(s => [s.line, s.gitLine, s.body]), [
    [1, 1, ' ?> '], [1, 1, ' keep '], [2, 1, ' @review-note bad TODO '], [3, 2, ' last '],
  ]);
});
