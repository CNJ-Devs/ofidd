import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { run } from '../../skills/ofidd/scripts/hygiene-checks/review-notes.mjs';

const pass = { status: 'pass', findings: [] };

function context(files, options = {}) {
  return {
    activeMode: 'in-repo',
    scope: 'repo',
    allTrackedFiles: Object.keys(files),
    changes: null,
    inspectFile(path) {
      const kind = typeof files[path] === 'string' ? 'file' : files[path]?.kind ?? 'missing';
      return { exists: kind !== 'missing', kind };
    },
    readFile(path) {
      assert.equal(typeof files[path], 'string', `Unexpected read of ${path}`);
      return files[path];
    },
    ...options,
  };
}

function assertBlocks(result, locations) {
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.findings.map(({ path, line }) => [path, line]), locations);
  for (const { severity, message, fix } of result.findings) {
    assert.equal(severity, 'block');
    assert.match(message, /@review-note/);
    assert.match(fix, /\S/);
  }
}

test('accepts verifiable notes with optional citations and expiries', async () => {
  const source = [
    '// @review-note CONCURRENCY [ref:#418]: Closing early drops trailing ACKs.',
    '# @review-note COMPAT [ref:RFC-9110#section-9.3] [until:proxy@3.0]: v2 rejects lowercase headers.',
    '-- @review-note V2-WRITE [until:db@2]: Reordering loses updates.',
    '/* @review-note CACHE [ref:flushQueue]: A stale key masks later writes. */',
    '/** @review-note IO [ref:https://example.org/spec.txt#delay]: EOF races the last write. */',
    '//! @review-note NET-2 [until:@scope/pkg@2.0]: v1 drops unknown headers.',
    '/// @review-note NET [until:node@22]: Older versions close the stream early.',
    '; @review-note PARSER: Legacy workaround prevents truncation at the first colon: x.',
    '<!-- @review-note ORDER: Reordering changes precedence. -->',
  ].join('\n');
  assert.deepEqual(await run(context({ source })), pass);
});

test('rejects malformed notes on every supported comment prefix with exact CRLF line numbers', async () => {
  const lines = [
    '  // @review-note',
    '#@review-note lowercase: Drops writes.',
    '-- @review-note 3RD: Drops writes.',
    '/* @review-note NO_UNDERSCORE: Drops writes. */',
    ' /* @review-note TAG missing colon */',
    '; @review-note TAG:   ',
    '<!-- @review-note TAG: -->',
    '/* @review-note TAG: */',
    ' /** @review-note TAG: */',
    ' // @review-note TAG-: Drops writes.',
    ' // @review-note A--B: Drops writes.',
  ];
  const result = await run(context({ config: ['header', ...lines].join('\r\n') }));
  assertBlocks(result, lines.map((_, i) => ['config', i + 2]));
});

test('code or markup after a closed comment cannot supply a missing premise', async () => {
  const source = [
    '/* @review-note IO: */ flush();',
    '/* @review-note IO: intentional */ flush(); /* writes */',
    ' /*! @review-note IO: hack */ flush();',
    '<!-- @review-note IO: --><div></div>',
    '<!-- @review-note IO: Legacy --> <!-- markup -->',
    '/* @review-note IO: Delaying flush loses pending writes. */ flush();',
  ].join('\n');
  assertBlocks(await run(context({ source })), [1, 2, 3, 4, 5].map(line => ['source', line]));
});

test('rejects empty, unknown, malformed and duplicate attributes', async () => {
  const attributes = [
    '[ref:]', '[until:]', '[until:  ]', '[ref:  ]', '[foo:x]', '[ref=x]', '[ref:x',
    'ref:x]', '[ref:[nested]]', '[ref:x] extra', '[ref:x] [ref:y]', '[until:x] [until:y]',
    '[until:tomorrow]', '[until:pkg@]', '[until:@2.0]', '[until:bad pkg@1]', '[until:pkg@two words]',
  ];
  const source = attributes.map(attr => `// @review-note TAG ${attr}: EOF drops the last write.`).join('\n');
  assertBlocks(await run(context({ source })), attributes.map((_, i) => ['source', i + 1]));
});

test('blocks only whole-rationale platitudes, including punctuation and closing delimiters', async () => {
  const bare = [
    'Intentional.', 'do not touch', 'legacy', 'Legacy   workaround!', 'workaround',
    'hack', 'magic', 'keep as is', "don't touch", 'don’t touch',
  ];
  const source = [
    ...bare.map(text => `/* @review-note COMPAT [ref:#1]: ${text} */`),
    '<!-- @review-note COMPAT: intentional -->',
    '// @review-note COMPAT: Intentional. Removing this workaround drops trailing ACKs.',
  ].join('\n');
  const result = await run(context({ source }));
  assertBlocks(result, Array.from({ length: bare.length + 1 }, (_, i) => ['source', i + 1]));
  for (const { message } of result.findings) assert.match(message, /premise|platitude/i);
});

test('repo scope checks tracked regular text only and ignores literals and documented syntax', async () => {
  const bad = '// @review-note invalid';
  const ctx = context({
    'README.md': bad,
    'notes.MARKDOWN': bad,
    'guide.mdx': bad,
    'skills/ofidd/references/code-anchors.md': bad,
    'binary.dat': bad + '\n\0',
    link: { kind: 'symlink' },
    submodule: { kind: 'gitlink' },
    directory: { kind: 'dir' },
    unsafe: { kind: 'unsafe' },
    'example.test.mjs': [`const note = "${bad}";`, "'# @review-note invalid'", '// @review-notebook'].join('\n'),
    source: '\n' + bad,
  });
  ctx.allTrackedFiles.push('missing');
  assertBlocks(await run(ctx), [['source', 2]]);
});

test('diff scope uses added lines for modifications and all lines for new or replaced files', async () => {
  const text = '# @review-note bad\nother\n# @review-note bad';
  const files = Object.fromEntries(['old', 'edit', 'new', 'local', 'replaced', 'mode'].map(name => [name, text]));
  const ctx = context(files, {
    scope: 'diff',
    changes: [
      { path: 'edit', status: 'modified', addedLines: [2, 3] },
      { path: 'new', status: 'added', addedLines: null },
      { path: 'local', status: 'untracked', addedLines: null },
      { path: 'replaced', status: 'typechange', addedLines: null },
      { path: 'mode', status: 'modified', addedLines: [] },
      { path: 'old', status: 'deleted', addedLines: [] },
    ],
  });
  assertBlocks(await run(ctx), [
    ['edit', 3], ['new', 1], ['new', 3], ['local', 1], ['local', 3], ['replaced', 1], ['replaced', 3],
  ]);
});

test('verifies local file targets without reading targets or resolving external citations', async () => {
  const refs = [
    'src/queue#flush', './config.ini', 'absent.js#L10', 'missing/path', 'dir/file', 'link.js',
    'RFC-9110#section-9.3', 'org/repo#418', 'https://example.org/file.js', 'flushQueue', '#12',
  ];
  const source = refs.map(ref => `// @review-note IO [ref:${ref}]: EOF drops trailing data.`).join('\n');
  const ctx = context({
    source, 'src/queue': '', 'config.ini': '', 'dir/file': { kind: 'dir' }, 'link.js': { kind: 'symlink' },
  }, { allTrackedFiles: ['source'], offline: true });
  const inspected = [];
  const result = await run({
    ...ctx,
    inspectFile(path) { inspected.push(path); return ctx.inspectFile(path); },
    readFile(path) { assert.equal(path, 'source'); return source; },
  });
  assertBlocks(result, [3, 4, 5, 6].map(line => ['source', line]));
  assert.deepEqual(inspected, ['source', 'src/queue', 'config.ini', 'absent.js', 'missing/path', 'dir/file', 'link.js']);
  assert.match(result.findings[0].message, /absent\.js/);
});

test('external diffs block new markers regardless of grammar or comment position', async () => {
  const note = '// @review-note IO [ref:missing/file]: EOF drops trailing data.';
  const result = await run(context({
    edited: [note, 'other', note].join('\n'),
    added: 'value = "@review-note"\n# @review-note',
    'notes.md': note,
    'notes.MDX': note,
    'notes.markdown': note,
    'unrelated': '@review-note-helper user@review-note.com .@review-note @_review-note abc-@review-note',
    binary: note + '\0',
  }, {
    activeMode: 'external',
    scope: 'diff',
    changes: [
      { path: 'edited', status: 'modified', addedLines: [2, 3] },
      ...['added', 'notes.md', 'notes.MDX', 'notes.markdown', 'binary', 'unrelated']
        .map(path => ({ path, status: 'added', addedLines: null })),
    ],
  }));
  assertBlocks(result, [
    ['edited', 3], ['added', 1], ['added', 2], ['notes.md', 1], ['notes.MDX', 1], ['notes.markdown', 1],
  ]);
  for (const { message } of result.findings) assert.match(message, /external/i);
});

test('external repo scope leaves pre-existing upstream files untouched', async () => {
  const ctx = context({ upstream: '# @review-note stale' }, {
    activeMode: 'external',
    inspectFile() { assert.fail('Unexpected upstream inspection'); },
  });
  assert.deepEqual(await run(ctx), pass);
});

test('recognizes documentation and trailing comments, including multiple blocks per line', async () => {
  const lines = [
    '/// @review-note bad', '//! @review-note bad', '/** @review-note bad */', '/*! @review-note bad */',
    '## @review-note bad', ';; @review-note bad', '--- @review-note bad',
    'flush(); // @review-note bad', 'x = 1 # @review-note bad', 'select 1 -- @review-note bad',
    'remaining--; // @review-note bad',
    'const s = "/* @review-note bad */"; /* @review-note bad */',
    '/* other */ /** @review-note TAG: */ flush();',
    '<!-- @review-note TAG: --!><span></span>',
    '<!-- other --!><!-- @review-note TAG: intentional -->',
    '/* @review-note IO: EOF drops data. */ /* @review-note bad */',
    '/* @review-note bad */ <!-- @review-note bad -->',
  ];
  assertBlocks(await run(context({ source: lines.join('\n') })), lines.map((_, i) => ['source', i + 1]));
});

test('each file family recognizes only its own comment delimiters', async () => {
  const lines = ['# @review-note bad', '// @review-note bad', '/* @review-note bad */',
    '-- @review-note bad', '<!-- @review-note bad -->', '; @review-note bad'];
  const groups = [
    ['py sh bash zsh yml yaml rb pl toml env conf properties', [1]],
    ['js mjs cjs ts mts cts jsx tsx java c cc cpp h hpp cs go rs swift kt css scss', [2, 3]],
    ['sql lua hs', [3, 4]],
    ['html htm xml svg vue svelte', [5]],
    ['ini el clj scm lisp asm', [6]],
  ];
  for (const [extensions, expected] of groups) {
    for (const ext of extensions.split(' ')) {
      const file = 'src/example.' + ext;
      assertBlocks(await run(context({ [file]: lines.join('\n') })), expected.map(line => [file, line]));
    }
  }
  for (const file of ['.env', 'src/Makefile', 'Dockerfile', 'example.YAML']) {
    assertBlocks(await run(context({ [file]: lines.join('\n') })), [[file, 1]]);
  }
});

test('hash comments survive globs, paths and floor division without interpreting foreign delimiters', async () => {
  const source = [
    'paths: src/**', 'paths: src/**/*.test.js', 'path: /tmp # @review-note bad',
    'path: /tmp # @review-note bad /home', 'ratio = size // 2  # @review-note bad',
    'src/** # @review-note bad', 'echo -- /* # @review-note bad',
    'ignored = "text # @review-note literal"', '#NOTE: see /*', '# @review-note bad', '*/',
  ].join('\n');
  for (const file of ['config.yaml', 'script.sh', 'source.py']) {
    const input = file.endsWith('.yaml') ? source.replace('ignored =', 'ignored:') : source;
    assertBlocks(await run(context({ [file]: input })), [3, 4, 5, 6, 7, 10].map(line => [file, line]));
  }
  const files = {
    'values.yml': [
      'url: https://example.com/path#fragment # @review-note bad',
      "description: it's ready # @review-note bad",
      "description: users' sessions # @review-note bad",
      "description: 'text # @review-note literal'",
    ].join('\n'),
    'args.sh': 'echo $# # @review-note bad',
    'sample.py': 'doc = """\n# @review-note literal\n"""\n# @review-note bad',
  };
  assertBlocks(await run(context(files)), [
    ['values.yml', 1], ['values.yml', 2], ['values.yml', 3], ['args.sh', 1], ['sample.py', 4],
  ]);
});

test('slash comments end at newline and closed blocks after identifiers are not globs', async () => {
  const source = [
    'const a = 1 // see #42 for /* delimiters', '// @review-note bad',
    'const value = foo/*', ' * @review-note bad', ' */;',
    'count --; // @review-note bad', 'return flush() // see #418 for `', '// @review-note bad',
    'const text = prefix + /`/.source; // @review-note bad', '// @review-note bad',
    'const s = "/* @review-note literal */";', '// prose # @review-note example',
  ].join('\n');
  for (const file of ['source.ts', 'source.js']) {
    assertBlocks(await run(context({ [file]: source })), [2, 4, 6, 8, 9, 10].map(line => [file, line]));
  }
});

test('script division and expression-start regexes preserve trailing comments', async () => {
  const source = [
    'items[0] / 2; // @review-note bad', 'i++ / 2; // @review-note bad',
    'const n = { x: 3 } / 2; // @review-note bad',
    ...['export default', 'else', 'do', 'await', 'typeof', 'void', 'delete', 'in', 'of', 'prefix +', 'value <']
      .map(prefix => prefix + ' /`/.test(x); // @review-note bad'),
  ];
  for (const file of ['input.js', 'input.ts']) {
    assertBlocks(await run(context({ [file]: source.join('\n') })), source.map((_, i) => [file, i + 1]));
    assert.deepEqual(await run(context({ [file]: 'const pattern = /[/*] @review-note literal/;' })), pass);
  }
});

test('template interpolation tracks nested templates, braces, escapes and changed lines', async () => {
  const file = 'view.ts';
  const source = [
    'const a = `literal // @review-note bad`;',
    'const b = `${value /* @review-note bad */}`;',
    'const c = `${`nested /* @review-note literal */`} end // @review-note literal`;',
    'const d = `${format({ key: "}" }, `nested ${',
    '  value // @review-note bad',
    '} // @review-note literal`)} tail /* @review-note literal */`;',
    'const e = `\\${ /* @review-note literal */ }`;',
    'const f = `${ /}/.test(s) /* @review-note bad */ }`; // @review-note bad',
  ].join('\n');
  const ctx = context({ [file]: source });
  assertBlocks(await run(ctx), [2, 5, 8, 8].map(line => [file, line]));
  const changes = [{ path: file, status: 'modified', addedLines: [3, 5, 6] }];
  assertBlocks(await run({ ...ctx, scope: 'diff', changes }), [[file, 5]]);
});

test('JSX text and quoted attributes are separate from JavaScript expressions', async () => {
  const source = [
    "const el = <p>Don't close</p>; // @review-note bad",
    '<Button onClick={save} /> {/* @review-note bad */}',
    'const view = <><p title="// @review-note literal">Don\'t // @review-note text</p>',
    '  {ok && <Button title={`text /* @review-note literal */`} /> /* @review-note bad */}',
    '  <em>{/* @review-note bad */}</em></>;',
    "const label = 'value // @review-note literal'; // @review-note bad",
  ].join('\n');
  for (const file of ['view.jsx', 'view.tsx']) {
    assertBlocks(await run(context({ [file]: source })), [1, 2, 4, 5, 6].map(line => [file, line]));
  }
  const typed = [
    'const id = <T,>(x: T) => x; // @review-note bad',
    'const show = <T extends unknown>(x: T) => x; // @review-note bad',
    'const el = <Table<Row> label="// @review-note literal" />; // @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ 'view.tsx': typed })), [1, 2, 3].map(line => ['view.tsx', line]));
});

test('TypeScript generics stay in code even with JSX-like strings and nested TSX type arguments', async () => {
  const text = 'const text = "</div>"; const id = <T>(x: T) => x; // @review-note bad';
  for (const file of ['view.ts', 'view.mts', 'view.cts']) {
    assertBlocks(await run(context({ [file]: text })), [[file, 1]]);
  }
  const source = [
    'type Fn = <T>(x: T) => T; // @review-note bad',
    'type Obj = <T>(x: { a: T; b: T }) => T; // @review-note bad',
    'interface Fn { <T>(x: T): T } // @review-note bad',
    'const id = <const T,>(x: T) => x; // @review-note bad',
    'const a = <Table<Record<string, unknown>> data={rows} />; // @review-note bad',
    'const b = <Table<() => void> data={rows} />; // @review-note bad',
    'const c = <Text>(title) // @review-note literal</Text>; // @review-note bad',
    'const d = <T>(Example): // @review-note literal</T>; // @review-note bad',
  ];
  assertBlocks(await run(context({ 'view.tsx': source.join('\n') })), source.map((_, i) => ['view.tsx', i + 1]));
  const multiline = [
    'type Fn = <T>(', '  value: T, // @review-note bad', '  cb: (arg: T) => ")",',
    ') => T;', '// @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ 'view.tsx': multiline })), [['view.tsx', 2], ['view.tsx', 5]]);
});

test('JSX tag comments hide punctuation and quoted props hide markers', async () => {
  const source = [
    'const el = <Button', '  // @review-note bad', "  // Don't disable >",
    '  /* @review-note bad */ label="// @review-note literal"', '/>; // @review-note bad',
    'const p = <p>Don\'t // @review-note literal</p>; // @review-note bad',
    'const example = <p>(Example): // @review-note literal</p>;',
    'const more = <Label>(Details): // @review-note literal', '</Label>; // @review-note bad',
  ].join('\n');
  for (const file of ['a.jsx', 'a.tsx', 'a.js', 'a.mjs', 'a.cjs']) {
    assertBlocks(await run(context({ [file]: source })), [2, 4, 5, 6, 9].map(line => [file, line]));
  }
});

test('member division and regex statements after conditions retain trailing comments', async () => {
  const source = [
    'mod.default / 2; // @review-note bad', 'bytes.in / seconds; // @review-note bad',
    'call(ok) / 2; // @review-note bad', 'if (ok) /`/.test(s); // @review-note bad',
    'if (ready(x)) /[/*] @review-note literal/.test(s); // @review-note bad',
    "if (text.includes(')')) /`/.test(s); // @review-note bad",
    'if (test(/[(]/, value) /* ) */) /`/.test(s); // @review-note bad',
    '// @review-note bad',
  ];
  assertBlocks(await run(context({ 'mod.js': source.join('\n') })), source.map((_, i) => ['mod.js', i + 1]));
});

test('division on a continuation line preserves comments without exposing expression-start regexes', async () => {
  const source = [
    'const ratio = total', '  / count; // @review-note bad',
    'const avg = compute() // cached', '', '  /* denominator */', '  / size; // @review-note bad',
    'const other = values[0]', '  / n; /* @review-note bad */',
    'const pattern =', '  /[/*] @review-note literal/.test(s); // @review-note bad',
    'if (ok)', '  /`/.test(s); // @review-note bad',
    'const label = "123"', '  / n; // @review-note bad',
    'const ratio2 = mod.', '  default', '  / count; // @review-note bad',
    'function done() {}', '/`/.test(s); // @review-note bad',
    'if (ok) { done(); }', '/`/.test(s); // @review-note bad',
    'const obj = { value: 3 }', '  / count; // @review-note bad',
    'const circumference = π', '  / count; // @review-note bad',
    'const unit = 1.', '  / count; // @review-note bad',
  ].join('\n');
  for (const file of ['ratio.js', 'ratio.ts', 'ratio.tsx']) {
    const ctx = context({ [file]: source });
    assertBlocks(await run(ctx), [2, 6, 8, 10, 12, 14, 17, 19, 21, 23, 25, 27].map(line => [file, line]));
    const changes = [{ path: file, status: 'modified', addedLines: [2] }];
    assertBlocks(await run({ ...ctx, scope: 'diff', changes }), [[file, 2]]);
  }
});

test('TypeScript non-null assertions preserve division while unary negation allows a regex', async () => {
  const source = [
    'const ratio = total!', '  / count; // @review-note bad',
    'const mean = compute()!', '  / count; // @review-note bad',
    'const noMatch = !', '  /`/.test(s); // @review-note bad',
    'compute()', '!/`/.test(s); // @review-note bad',
    'compute()', '/* comment */ !/`/.test(s); // @review-note bad',
  ].join('\n');
  for (const file of ['n.ts', 'n.mts', 'n.cts', 'n.tsx']) {
    assertBlocks(await run(context({ [file]: source })), [2, 4, 6, 8, 10].map(line => [file, line]));
  }
});

test('Rust and Ruby ordinary multiline strings protect markers until the closing quote', async () => {
  const files = {
    'src.rs': ['let s = "open', '// @review-note literal', '/* @review-note literal */',
      'end\\" still open', 'end"; // @review-note bad', "let c = 'x'; // @review-note bad"].join('\n'),
    'src.rb': ['s = "open', '# @review-note literal', 'end" # @review-note bad',
      "s = 'open", '# @review-note literal', "end' # @review-note bad"].join('\n'),
  };
  assertBlocks(await run(context(files)), [['src.rs', 5], ['src.rs', 6], ['src.rb', 3], ['src.rb', 6]]);
});

test('Ruby heredocs respect quoting, exact terminators, indentation and shift expressions', async () => {
  const source = [
    'msg = <<EOF # @review-note bad', '  EOF', '# @review-note literal', 'EOF', '# @review-note bad',
    'msg = <<~TEXT', '  # @review-note literal', '  TEXT', '# @review-note bad',
    'msg = <<-TEXT', '# @review-note literal', '    TEXT', '# @review-note bad',
    "msg = <<'RAW'", '# @review-note literal', 'RAW', '# @review-note bad',
    'warn <<~"END"', '# @review-note literal', '  END', '# @review-note bad',
    'mask = 1 << bits', '# @review-note bad',
    'mask = 1<<bits', '# @review-note bad', 'bits',
    'msg=<<DOC', '# @review-note literal', 'DOC', '# @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ 'app.rb': source })), [1, 5, 9, 13, 17, 21, 23, 25, 30].map(line => ['app.rb', line]));
});

test('Ruby and Perl regexes do not expose markers or hide real hash comments', async () => {
  const source = [
    "re = /'/ # @review-note bad", 're = /[`"]/.match(s) # @review-note bad',
    're = %r{["\']{1,2}} # @review-note bad', 'if /# @review-note literal/.match?(value)',
    're = %r{# @review-note literal}', 'value = "text # @review-note literal"',
  ].join('\n');
  for (const file of ['filter.rb', 'filter.pl']) {
    assertBlocks(await run(context({ [file]: source })), [1, 2, 3].map(line => [file, line]));
  }
});

test('triple and raw quotes respect TOML, Python and shell boundaries', async () => {
  const files = {
    'settings.toml': [
      "path = 'dir\\' # @review-note bad", "multi = '''", '# @review-note literal',
      "dir\\''' # @review-note bad", 'message = """', '# @review-note literal', '""" # @review-note bad',
    ].join('\n'),
    'module.py': ["s = '''", '# @review-note literal', "''' # @review-note bad"].join('\n'),
    'env.sh': ['msg="""$var"', '# @review-note bad', "x=''''", '# @review-note bad'].join('\n'),
  };
  assertBlocks(await run(context(files)), [
    ['settings.toml', 1], ['settings.toml', 4], ['settings.toml', 7],
    ['module.py', 3], ['env.sh', 2], ['env.sh', 4],
  ]);
});

test('YAML block scalars preserve indentation and resume comments on dedent', async () => {
  const file = 'settings.yml';
  const source = [
    'steps:', '  - run: |-', '      # @review-note literal', '', '      text',
    '    # @review-note bad', 'message: >+ # @review-note bad', '  # @review-note literal',
    '# @review-note bad', 'values:', '  - |2', '    # @review-note literal', '  # @review-note bad',
    "path: 'C:\\' # @review-note bad", 'normal: "not |"', '  # @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ [file]: source })), [6, 7, 9, 13, 14, 16].map(line => [file, line]));
  const changes = [{ path: file, status: 'modified', addedLines: [3, 6, 8, 12] }];
  assertBlocks(await run(context({ [file]: source }, { scope: 'diff', changes })), [[file, 6]]);
});

test('YAML node properties and quotes in plain scalars do not change comment boundaries', async () => {
  const file = 'example.yaml';
  const source = [
    'script: &default |', '  # @review-note literal', '# @review-note bad',
    'tagged: !!str &message >-', '  # @review-note literal', '# @review-note bad',
    "description: Use a single quote ' here", '# @review-note bad',
    'description: Use a double quote " here', '# @review-note bad',
    "quoted: &q 'it''s # @review-note literal", "still quoted' # @review-note bad",
  ].join('\n');
  assertBlocks(await run(context({ [file]: source })), [3, 6, 8, 10, 12].map(line => [file, line]));
});

test('punctuation in YAML plain scalars does not start quoted nodes or flow collections', async () => {
  const source = [
    'description: A double quote, ", must be escaped', '# @review-note bad',
    "description: A single quote, ', is allowed", '# @review-note bad',
    'example: text [ " unmatched', '# @review-note bad',
    "example: text - ' unmatched", '# @review-note bad',
    'list: [one, "a # @review-note literal', '  # @review-note literal', '  end"] # @review-note bad',
    'mapping: {x: 1, y: "value # @review-note literal"} # @review-note bad',
    '  - &label "a', '    # @review-note literal', '    b" # @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ 'config.yml': source })), [2, 4, 6, 8, 11, 12, 15].map(line => ['config.yml', line]));
});

test('multiline shell and SQL strings, parameter expansions and non-escaping attributes', async () => {
  const shell = [
    'value="before', '# @review-note literal', 'after" # @review-note bad',
    "value='before", '# @review-note literal', "dir\\' # @review-note bad",
    'echo ${path##*/} # @review-note bad', 'echo ${file#*.} # @review-note bad',
    'echo "${file#*.} # @review-note literal"', 'echo $# # @review-note bad',
  ].join('\n');
  for (const file of ['run.sh', 'run.zsh', 'run.bash']) {
    assertBlocks(await run(context({ [file]: shell })), [3, 6, 7, 8, 10].map(line => [file, line]));
  }
  const sql = ["select 'can''t", '-- @review-note literal', '/* @review-note literal */', "dir\\'; -- @review-note bad"].join('\n');
  const markup = '<div title="dir\\"><!-- @review-note bad --></div>';
  assertBlocks(await run(context({ 'q.sql': sql, 'a.html': markup, 'b.vue': markup })), [
    ['q.sql', 4], ['a.html', 1], ['b.vue', 1],
  ]);
});

test('quoted YAML mapping keys allow hash characters before block scalars', async () => {
  const source = [
    '"docs#example": |', '  # @review-note literal', '# @review-note bad',
    "  - 'docs''#sample': >- # @review-note bad", '      # @review-note literal',
    '    # @review-note bad', '# "ignored#key": |', '  # @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ 'a.yml': source })), [3, 4, 6, 8].map(line => ['a.yml', line]));
});

test('shell ANSI quotes, escaped dollars and Perl array indices preserve hash comments', async () => {
  const shell = ["q=$'\\''", '# @review-note bad', "q=\\$'dir\\' # @review-note bad", "q=$'# @review-note literal'"];
  const files = { 'run.sh': shell.join('\n'), 'filter.pl': 'my $last = $#items; # @review-note bad' };
  assertBlocks(await run(context(files)), [['run.sh', 2], ['run.sh', 3], ['filter.pl', 1]]);
});

test('heredocs suppress literal markers until each exact delimiter', async () => {
  const source = [
    "cat <<'END' # @review-note bad", 'END extra', '# @review-note literal', 'END', '# @review-note bad',
    'cat <<-EOF <<"TWO"', '\t# @review-note literal', '\tEOF', '# @review-note literal', 'TWO',
    'cat <<<"word" # @review-note bad', 'echo $((1 << bits)) # @review-note bad', '# @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ 'a.bash': source })), [1, 5, 11, 12, 13].map(line => ['a.bash', line]));
});

test('shell shifts cannot open heredocs even when an operand later appears by itself', async () => {
  const source = [
    'n=$((1 << shift))', '# @review-note bad', 'shift',
    '(( mask = (1 + 2) << bits )) # @review-note bad', '# @review-note bad', 'bits',
    '(( n =', '   1 << limit ))', '# @review-note bad', 'limit',
    'n=$((1 << shift)); cat <<END', '# @review-note literal', 'END', '# @review-note bad',
  ].join('\n');
  for (const file of ['run.sh', 'run.bash', 'run.zsh']) {
    assertBlocks(await run(context({ [file]: source })), [2, 4, 5, 9, 14].map(line => [file, line]));
  }
});

test('Ruby character and percent literals protect quotes without hiding subsequent comments', async () => {
  const literals = [
    "%(don't)", '%q{a " quote}', "%Q(nested (don't))", "%w(can't won't ')", '%W["]',
    "%i{a b '}", '%I<">', "%x!don't!", '%s(:")', '%q|a " # @review-note literal|',
    "%q{escaped \\} don't}", "?'", '?"', "?\\'", '?\\"',
  ];
  for (const literal of literals) {
    const source = 'value = ' + literal + ' # @review-note bad\n# @review-note bad';
    assertBlocks(await run(context({ 'value.rb': source })), [['value.rb', 1], ['value.rb', 2]]);
  }
  const source = [
    'msg = %Q{start {nested}', '# @review-note literal', 'end} # @review-note bad',
    'mask = value % 4 # @review-note bad', 're = %r{["\']{1,2}} # @review-note bad',
    'counter %= 4 # @review-note bad', '# @review-note bad',
    "value = %=don't= # @review-note bad",
  ].join('\n');
  assertBlocks(await run(context({ 'value.rb': source })), [3, 4, 5, 6, 7, 8].map(line => ['value.rb', line]));
});

test('Rust raw C strings match their exact closing hashes', async () => {
  const source = [
    'let path = cr"dir\\"; // @review-note bad',
    'let message = cr##"before " // @review-note literal', '"# /* @review-note literal */',
    '"##; // @review-note bad', 'let bytes = br#"quote " // @review-note literal"#; // @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ 'main.rs': source })), [1, 4, 5].map(line => ['main.rs', line]));
});

test('C# verbatim multiline literals use doubled quotes and literal backslashes', async () => {
  const source = [
    'var s = @"first ""quoted""', '// @review-note literal', '/* @review-note literal */',
    'dir\\"; // @review-note bad', 'var t = $@"{name}', '// @review-note literal',
    '""end"""; /* @review-note bad */', 'var u = @$"more', '// @review-note literal',
    'text"; // @review-note bad', "var ch = '\"'; // @review-note bad",
  ].join('\n');
  assertBlocks(await run(context({ 'App.cs': source })), [4, 7, 10, 11].map(line => ['App.cs', line]));
});

test('multiline raw delimiters close exactly and resume scanning the same line', async () => {
  for (const [file, open, wrong, close, comment] of [
    ['a.sql', 'SELECT $$', '$tag$', '$$;', '--'],
    ['a.sql', 'SELECT $body$', '$$ $BODY$', '$body$;', '--'],
    ['a.lua', 'local a = [[', ']=]', ']]', '--'],
    ['a.lua', 'local a = [=[', ']]', ']=]', '--'],
    ['a.cpp', 'auto a = R"delim(', ')"', ')delim";', '//'],
    ['a.hpp', 'auto a = u8R"(', ')other"', ')";', '//'],
  ]) {
    const marker = comment + ' @review-note bad';
    const source = [open, marker, wrong, marker, close + ' ' + marker, marker].join('\n');
    assertBlocks(await run(context({ [file]: source })), [[file, 5], [file, 6]]);
    const changes = [{ path: file, status: 'modified', addedLines: [2, 4] }];
    assert.deepEqual(await run(context({ [file]: source }, { scope: 'diff', changes })), pass);
  }
});

test('stylesheet URLs, recursive globs and unclosed comments preserve one finding per anchor', async () => {
  const style = [
    '.hero { background: url(https://example.com/bg.png); /* @review-note bad */ }',
    '.icon { background: url("https://example.com/a"); } // @review-note bad',
    '.item { content: "/* @review-note literal */"; }',
  ].join('\n');
  const files = {
    'x.css': style, 'x.scss': style, unknown: 'src/**\n# @review-note bad\n/* unrelated */',
    'input.js': '/* @review-note bad // @review-note bad\n// @review-note bad',
    'switch.c': 'case 1:// @review-note bad',
    'component.vue': '<style>' + style + '</style>',
  };
  assertBlocks(await run(context(files)), [
    ['x.css', 1], ['x.css', 2], ['x.scss', 1], ['x.scss', 2], ['unknown', 2], ['input.js', 1], ['input.js', 2],
    ['switch.c', 1], ['component.vue', 1], ['component.vue', 2],
  ]);
});

test('C++ numeric separators do not consume character quotes or trailing comments', async () => {
  const source = [
    "constexpr int timeout = 30'000; // @review-note bad",
    "auto bits = 0xCA'FE; /* @review-note bad */",
    "auto n = 1'000'000; char c = '/'; // @review-note bad",
    "auto text = u8'1'; // @review-note bad",
    "auto freq = 1e1'0; // @review-note bad",
    "auto factor = 0x1.F'0p2; // @review-note bad",
    'auto text = "30\'000 // @review-note literal";',
  ].join('\n');
  for (const file of ['n.cpp', 'n.hpp']) {
    assertBlocks(await run(context({ [file]: source })), [1, 2, 3, 4, 5, 6].map(line => [file, line]));
  }
});

test('protocol-relative stylesheet URLs preserve subsequent comments and quoted content', async () => {
  const source = [
    '.a{background:url(//cdn.example.com/x)} /* @review-note bad */',
    '.b{background:URL( //cdn.example.com/x )} // @review-note bad',
    '.c{background:url("//cdn.example.com/x /* @review-note literal */")}',
    '// @review-note bad',
    '.d{background:url(', '  //cdn.example.net/bg.svg)} /* @review-note bad */',
    '.e{background:url(', '  "a)b /* @review-note literal */")} /* @review-note bad */',
  ].join('\n');
  for (const file of ['a.css', 'a.scss', 'a.vue']) {
    const text = file.endsWith('.vue') ? '<style>' + source + '</style>' : source;
    assertBlocks(await run(context({ [file]: text })), [1, 2, 4, 6, 8].map(line => [file, line]));
  }
});

test('Lua long comments check notes until the matching closer while long strings stay literal', async () => {
  const source = [
    '--[[', '  @review-note bad', ']]', '--[=[ @review-note bad', ']]',
    '-- @review-note bad', '@review-note bad', ']=] -- @review-note bad',
    'local text = [=[', '-- @review-note literal', ']=] --[[ @review-note bad ]]',
    '--[==[ @review-note IO: EOF drops the last write. ]==]',
    '--[[ @review-note IO: ]]',
  ].join('\n');
  const ctx = context({ 'a.lua': source });
  assertBlocks(await run(ctx), [2, 4, 6, 7, 8, 11, 13].map(line => ['a.lua', line]));
  const changes = [{ path: 'a.lua', status: 'modified', addedLines: [7, 10] }];
  assertBlocks(await run({ ...ctx, scope: 'diff', changes }), [['a.lua', 7]]);
});

test('Lua decorative long-comment closers cannot supply a rationale', async () => {
  const source = [
    '--[[ @review-note IO: --]]', '--[=[ @review-note IO: intentional ---]=]',
    '--[[ @review-note IO: EOF drops the last write. --]] -- @review-note bad',
    'local s = [[ @review-note IO: --]]',
  ].join('\n');
  assertBlocks(await run(context({ 'x.lua': source })), [1, 2, 3].map(line => ['x.lua', line]));
});

test('numeric dots and spread syntax do not turn subsequent keywords into JS properties', async () => {
  for (const prefix of ['const n = 1.', 'const args = [...']) {
    const source = [prefix, 'typeof /`/.test(s); // @review-note bad', '// @review-note bad'].join('\n');
    assertBlocks(await run(context({ 'a.js': source })), [['a.js', 2], ['a.js', 3]]);
  }
  const member = 'const ratio = obj1.\ndefault / 2; // @review-note bad';
  assertBlocks(await run(context({ 'a.js': member })), [['a.js', 2]]);
});

test('JSX expressions after block comments retain text and expression boundaries', async () => {
  const source = [
    'const el = /* comment */ <div>text // @review-note literal</div>;',
    'const next = /* one */ /* two */ <p>Don\'t /* @review-note literal */</p>; // @review-note bad',
    'const inner = <Box>{/* hint */ <span> // @review-note literal</span>}</Box>; // @review-note bad',
    'const value = `${/* hint */ <div> // @review-note literal</div>}`; // @review-note bad',
    'if (ok) {}', '<div> // @review-note literal </div>;',
    'if (ok) /* hi */ <p> // @review-note literal</p>;',
    'const cmp = x /* compare */ <limit; // @review-note bad',
  ].join('\n');
  for (const file of ['view.js', 'view.jsx', 'view.tsx']) {
    assertBlocks(await run(context({ [file]: source })), [2, 3, 4, 8].map(line => [file, line]));
  }
});

test('unquoted YAML keys may contain embedded hashes while comments cannot open scalars', async () => {
  const source = [
    'docs#example: |', '  # @review-note literal', '# @review-note bad',
    '  - a#b#c: >- # @review-note bad', '      # @review-note literal', '    # @review-note bad',
    'docs #example: |', '  # @review-note bad', '#ignored: |', '  # @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ 'docs.yml': source })), [3, 4, 6, 8, 10].map(line => ['docs.yml', line]));
});

test('component script language applies only to its own section', async () => {
  const source = [
    '<script lang="ts">const avg = total! / count; // @review-note bad</script>',
    "<script setup", "  lang='tsx'>", 'const id = <T,>(x: T) => x; // @review-note bad',
    'const view = <Box<string>> // @review-note literal</Box>; // @review-note bad', '</script>',
    '<script lang=jsx>const el = <div> // @review-note literal</div>; // @review-note bad</script>',
    '<script data-lang="jsx">const pair = a < b; // @review-note bad</script>',
    '<script>const check = !/`/.test(s); // @review-note bad</script>',
    '<script setup lang=', '  "ts"> const avg = total! / count; // @review-note bad</script>',
    '<script data-note="lang=tsx">const cmp = x<limit; // @review-note bad</script>',
  ].join('\n');
  for (const file of ['panel.vue', 'panel.svelte']) {
    assertBlocks(await run(context({ [file]: source })), [1, 4, 5, 7, 8, 9, 11, 12].map(line => [file, line]));
  }
});

test('raw Go and Rust strings and Rust lifetimes preserve subsequent comments', async () => {
  const rust = [
    "fn keep<T: Send + 'static>() {} // @review-note bad",
    "fn keep<'a, 'b>() where 'a: 'b {} // @review-note bad",
    "let x: &'a str = value; // @review-note bad",
    'let path = r"dir\\"; // @review-note bad',
    'let raw = r##"text " // @review-note literal', '/* @review-note literal */', '"##; // @review-note bad',
    "let c = '/'; // @review-note bad",
  ].join('\n');
  const go = ['s := `dir\\` // @review-note bad', 's = `raw', '// @review-note literal', '` // @review-note bad'].join('\n');
  assertBlocks(await run(context({ 'src.rs': rust, 'src.go': go })), [
    ...[1, 2, 3, 4, 7, 8].map(line => ['src.rs', line]), ['src.go', 1], ['src.go', 4],
  ]);
});

test('component markup switches syntax only inside script and style sections', async () => {
  const source = [
    '<template>// @review-note text</template>', '<!-- @review-note bad -->',
    '<script lang="ts">', 'const x = "// @review-note literal"; // @review-note bad',
    '# @review-note foreign', '</script>', '// @review-note text',
    '<style scoped>/* @review-note bad */</style>', '/* @review-note text */',
    '<script>// @review-note bad</script>', '// @review-note text',
    '<style>', '// @review-note bad', '</style>', '<!--@review-note bad-->',
  ].join('\n');
  for (const file of ['component.vue', 'component.svelte']) {
    assertBlocks(await run(context({ [file]: source })), [2, 4, 8, 10, 13, 15].map(line => [file, line]));
  }
  assertBlocks(await run(context({ 'index.html': source })), [['index.html', 2], ['index.html', 15]]);
  const markup = ['<div title="<!-- @review-note literal -->">', "It's visible <!-- @review-note bad -->"].join('\n');
  assertBlocks(await run(context({ 'page.htm': markup })), [['page.htm', 2]]);
});

test('unknown files recover from unclosed blocks and avoid duplicate findings on a line', async () => {
  const source = ['/* @review-note bad // @review-note bad', '# @review-note bad', ';; @review-note bad'].join('\n');
  assertBlocks(await run(context({ source })), [1, 2, 3].map(line => ['source', line]));
});

test('component sections require exact tag names and support multiline opening attributes', async () => {
  const source = [
    '<script-setup>// @review-note text</script-setup>',
    '<style-guide>/* @review-note text */</style-guide>',
    '<script', '  data-test="> // @review-note attribute"', '  lang="ts">', '// @review-note bad', '</script>',
    '<style', '  scoped', '>/* @review-note bad */</style>',
    '<script src="bundle.js" />', '// @review-note text', '<!-- @review-note bad -->',
  ].join('\n');
  for (const file of ['page.vue', 'page.svelte']) {
    assertBlocks(await run(context({ [file]: source })), [6, 10, 13].map(line => [file, line]));
  }
});

test('code tokens resembling comments do not hide trailing notes or multiline literals', async () => {
  const source = [
    'class Queue {',
    '  #field = 1; // @review-note bad',
    '  #example = `',
    '  // @review-note literal',
    '  `;',
    '  drain() { --this.#field; /* @review-note bad */ }',
    '}',
  ].join('\n');
  const styles = 'a { color: #fff; /* @review-note bad */ }\nb { --color: #fff; /* @review-note bad */ }';
  assertBlocks(await run(context({ source, styles })), [['source', 2], ['source', 6], ['styles', 1], ['styles', 2]]);
});

test('tracks block and literal state across unchanged lines in a diff', async () => {
  const source = [
    '/*', '  @review-note bad', ' * @review-note TAG: hack */',
    '<!--', ' @review-note TAG: --!>',
    'const text = `', ' // @review-note bad', '/* @review-note bad */', '`;',
    'doc = """', '# @review-note bad', '"""',
    "doc = '''", '@review-note bad', "'''",
    'const escaped = "quote \\" // @review-note bad";',
    'const quoted = \'# @review-note bad\'; // @review-note bad',
    '* @review-note bad', '@review-note bad', '// @review-note-helper', '// user@review-note.com',
    "pattern = r'# @review-note bad'", "data = b'text // @review-note bad'",
    "const examples = ['first', 'count-- // @review-note bad'];",
    "const sample = { text: 'value # @review-note bad' };",
    'const lines = "first\\', '/* @review-note bad */', 'last";',
  ].join('\n');
  const ctx = context({ 'source.txt': source });
  assertBlocks(await run(ctx), [2, 3, 5, 17].map(line => ['source.txt', line]));
  const changes = [{ path: 'source.txt', status: 'modified', addedLines: [2, 5, 7, 8, 11, 14, 16, 18, 19, 20, 21] }];
  assertBlocks(await run({ ...ctx, scope: 'diff', changes }), [['source.txt', 2], ['source.txt', 5]]);
});

test('ordinary quotes reset at EOL while escaped newlines retain literal state', async () => {
  const source = [
    'x = "unfinished', '// @review-note bad',
    "x = 'unfinished", '# @review-note bad',
    'x = "continued\\', '// @review-note literal"; // @review-note bad',
    "x = 'continued\\", "# @review-note literal'", '// @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ source })), [2, 4, 6, 9].map(line => ['source', line]));
});

test('regex literals, lifetimes and comment prose cannot hide subsequent anchors', async () => {
  const prefixes = [
    "const re = /'/;", 'const re = /[\\r\\n"`\'\\\\]/g;', 'return /`/;',
    'const re = /[/*]`/;', 'value.match?(/["\'`]/)', 're = %r{[^"\'`]+}',
    'if /`/.match?(s)', 'unless /[`]/.match?(s)', 'while /`/ =~ line',
    "let s: &'static str = name;", "fn read<'a>(s: &'a str) -> &'a str {}",
    "#NOTE: users' sessions", ";; users' sessions", '#NOTE: `unfinished', ';; `unfinished',
    "users' sessions aren't shared", 'x = 1 # users’ sessions',
  ];
  for (const prefix of prefixes) {
    const source = prefix + '\n// @review-note bad';
    assertBlocks(await run(context({ source })), [['source', 2]]);
  }
  const inline = ["const re = /'/;", 'const re = /["`]/;', "fn read<'a>() {}", "let s: &'static str = name;"];
  const source = inline.map(prefix => prefix + ' // @review-note bad').join('\n');
  assertBlocks(await run(context({ source })), inline.map((_, i) => ['source', i + 1]));
});

test('unclosed openers, path globs and comment prose do not start multiline blocks', async () => {
  for (const prefix of ['/*', '<!--', 'dir/*', 'for file in src/*.js; do', 'if [[ "$bin" = /* && -x "$bin" ]]; then']) {
    const source = prefix + '\n// @review-note bad';
    assertBlocks(await run(context({ source })), [['source', 2]]);
  }
  for (const prefix of ['dir/*', 'paths: dir/*.js', 'x = /* && ok', '#NOTE: /*', ';; example /*', '# comment <!--']) {
    const source = [prefix, '// @review-note bad', '/* unrelated */', '<!-- unrelated -->'].join('\n');
    assertBlocks(await run(context({ source })), [['source', 2]]);
  }
  for (const prefix of ['const size = /*', 'const size = /* explanation']) {
    const source = [prefix, ' * @review-note bad', ' */ 42;'].join('\n');
    assertBlocks(await run(context({ source })), [['source', 2]]);
  }
  const shell = 'x = /*\n# @review-note bad\n/* unrelated */';
  assertBlocks(await run(context({ shell })), [['shell', 2]]);
  const globs = ['dir/* # @review-note bad', 'x = /* # @review-note bad', 'dir/* /* @review-note bad */'];
  assertBlocks(await run(context({ source: globs.join('\n') })), globs.map((_, i) => ['source', i + 1]));
  for (const prefix of ['/*', '<!--']) {
    const source = prefix + ' @review-note bad\n// @review-note bad';
    assertBlocks(await run(context({ source })), [['source', 1], ['source', 2]]);
  }
});

test('decorative block closers cannot supply a premise or extend a platitude', async () => {
  const source = [
    '/** @review-note TAG: **/', '/*! @review-note TAG: hack ****/',
    '<!-- @review-note TAG: intentional --->', '<!--@review-note TAG: ----!>',
    '/**', ' * @review-note TAG: workaround **/',
  ].join('\n');
  assertBlocks(await run(context({ source })), [1, 2, 3, 4, 6].map(line => ['source', line]));
});

test('URLs, floor division and postfix decrement preserve trailing comments', async () => {
  const lines = [
    'url: https://example.com # @review-note bad', 'https://example.com/path#fragment # @review-note bad',
    'n = size // 2  # @review-note bad', 'n = (size + 1) // step # @review-note bad',
    'count-- // @review-note bad', 'if (i-- > 0) // @review-note bad',
    'count-- /* @review-note bad */', 'a[i]-- // @review-note bad', 'get()-- // @review-note bad',
  ];
  assertBlocks(await run(context({ source: lines.join('\n') })), lines.map((_, i) => ['source', i + 1]));
});

test('external compact comment openers allow markers but still exclude lookalikes', async () => {
  const source = [
    '<!--@review-note IO: EOF drops writes. -->', '--@review-note bad', 'select 1 --@review-note bad',
    '<!--@review-note-->', '<!--@review-note--!>', '<!--@review-note--->', '<!--@review-note----!>',
    '<!--@review-note-helper-->', '--@review-note-helper', 'user@review-note.com', 'prefix-@review-note',
  ].join('\n');
  const result = await run(context({ source }, {
    scope: 'diff', activeMode: 'external', changes: [{ path: 'source', status: 'added', addedLines: null }],
  }));
  assertBlocks(result, [1, 2, 3, 4, 5, 6, 7].map(line => ['source', line]));
});

function note(ref) {
  return '// @review-note IO [ref:' + ref + ']: EOF drops the last write.';
}

test('dot segments cannot form issue references and a fragment-only target is named', async () => {
  const source = ['src/./queue.js#123', 'src/../absent#42', '#L10', 'org/project.name#42'].map(note).join('\n');
  const result = await run(context({ source }));
  assertBlocks(result, [1, 2, 3].map(line => ['source', line]));
  assert.match(result.findings[2].message, /#L10/);
});

test('deleted dotted root targets invalidate unchanged references but missing symbols stay ambiguous', async () => {
  const source = ['config.ini', 'queue.js#flush', '.gitignore', '.gitignore#rules', '.editorconfig', '.env.example',
    'Socket.end', 'Queue.flush'].map(note).join('\n');
  const changes = ['config.ini', 'queue.js', '.gitignore', '.editorconfig', '.env.example']
    .map(path => ({ path, status: 'deleted', addedLines: [] }));
  assertBlocks(await run(context({ source }, { scope: 'diff', changes })), [1, 2, 3, 4, 5, 6].map(line => ['source', line]));
  assert.deepEqual(await run(context({ source })), pass);
});

test('distinguishes complete citations and qualified symbols from path-shaped targets', async () => {
  const accepted = [
    'Socket.end', 'fs.lstatSync', 'Queue.flush', 'TLSv1.3', 'RFC-9110#section-9.3',
    'gh+ssh://host/src/file', 'org/repo#12', 'org/team/repo!123', '!77', 'PROJ_A-10', '@scope/pkg',
    './present.js', '../shared.js#L7', 'lib/file#fn',
  ];
  const blocked = [
    'src/RFC-parser.js', './src/absent.js#123', './', './#sec', '.', '..', '../../outside',
    '/absolute/file', 'README#L3', 'org/repo#12more', 'RFC-12/path', 'missing/path#symbol',
    'link.js', 'dir.js', 'submodule.js', 'unsafe.js',
  ];
  const file = 'src/main.js';
  const ctx = context({
    [file]: [...accepted, ...blocked].map(note).join('\n'),
    'src/present.js': '', 'shared.js': '', 'lib/file': '',
    'link.js': { kind: 'symlink' }, 'dir.js': { kind: 'dir' },
    'submodule.js': { kind: 'gitlink' }, 'unsafe.js': { kind: 'unsafe' },
  }, { allTrackedFiles: [file] });
  assertBlocks(await run(ctx), blocked.map((_, i) => [file, accepted.length + i + 1]));
});

test('diff invalidation checks only affected references and scans each surviving source once', async () => {
  const files = {
    'src/file': [note('../gone/file'), '// @review-note old', note('gone/file'), note('other/missing')].join('\n'),
    'src/other': [note('./target'), '// @review-note old'].join('\n'),
    'src/target': { kind: 'symlink' },
    'doc.mdx': note('gone/file'),
  };
  const reads = [];
  const ctx = context(files, {
    scope: 'diff',
    changes: [
      { path: 'gone/file', status: 'deleted', addedLines: [] },
      { path: 'src/file', status: 'modified', addedLines: [3] },
      { path: 'src/target', status: 'typechange', addedLines: null },
    ],
    readFile(path) { reads.push(path); return files[path]; },
  });
  assertBlocks(await run(ctx), [['src/file', 1], ['src/file', 3], ['src/other', 1]]);
  assert.deepEqual(reads.sort(), ['src/file', 'src/other']);
});

test('changed symlinks and gitlinks do not trigger unrelated source scans', async () => {
  const files = { 'read.js': note('./link'), link: { kind: 'symlink' }, sub: { kind: 'gitlink' } };
  for (const status of ['modified', 'added', 'untracked']) {
    const changes = ['link', 'sub'].map(path => ({ path, status, addedLines: null }));
    assert.deepEqual(await run(context(files, {
      scope: 'diff', changes, readFile() { assert.fail('Unchanged source scanned'); },
    })), pass);
  }
});

function gitFixture(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-notes-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.review-notes-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, OFIDD_HOME: home, XDG_CONFIG_HOME: undefined };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c',
    'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args], { env, encoding: 'utf8', stdio: 'pipe' });
  const bin = git('--exec-path').trim();
  if (path.isAbsolute(bin) && fs.existsSync(path.join(bin, 'git'))) env.PATH = bin + path.delimiter + env.PATH;
  git('init', '-q');
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD').trim();
  };
  const check = async (options, locations) => {
    const report = await runHygieneChecks({ repo, env, homeDir: home, checks: 'review-notes', ...options });
    assert.equal(report.activeMode, options.external ? 'external' : 'in-repo');
    assert.equal(report.exitCode, locations.length ? 1 : 0, JSON.stringify(report));
    assert.deepEqual(report.results.map(result => result.id), ['review-notes']);
    if (locations.length) assertBlocks(report.results[0], locations);
    else assert.deepEqual(report.results[0].findings, []);
  };
  return { repo, git, write, commit, check };
}

test('Git review notes distinguish active tracker keys from local paths in each snapshot', async t => {
  const { write, commit, check, git } = gitFixture(t);
  const config = '.ofidd/config.json';
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null } };
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write(config, JSON.stringify(project));
  const base = commit();
  const tracker = { name: 'Requests', keyPattern: '^[A-Z]+/2026/[0-9]+$', keyPrefixes: ['REQ'] };
  write(config, JSON.stringify({ ...project, tracker }));
  write('api.js', ['REQ/2026/42', 'OTHER/2026/42', 'REQ/2025/1', 'src/missing.js'].map(note).join('\n'));
  const expected = [2, 3, 4].map(line => ['api.js', line]);
  await check({ scope: 'diff' }, expected);
  const head = commit();
  git('checkout', '-q', base);
  await check({ scope: 'diff', base, head }, expected);
});

test('tracker-only diffs invalidate previously exempt citations without reopening unrelated path debt', async t => {
  const { repo, write, commit, check, git } = gitFixture(t);
  const config = '.ofidd/config.json';
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null } };
  const requests = year => JSON.stringify({ ...project, tracker: { name: 'Requests', keyPattern: `^REQ/${year}/[0-9]+$` } });
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('api.js', ['REQ/2026/42', 'REQ/2027/7', 'src/missing.js', 'other/missing', './gone'].map(note).join('\n'));
  const start = commit();
  write(config, requests(2026));
  const base = commit();
  await check({ scope: 'diff', base: start, head: base }, []);
  write(config, requests(2027));
  await check({ scope: 'diff' }, [['api.js', 1]]);
  const narrowed = commit();
  write(config, JSON.stringify(project));
  const removed = commit();
  await check({ scope: 'diff', base, head: narrowed }, [['api.js', 1]]);
  await check({ scope: 'diff', base: narrowed, head: removed }, [['api.js', 2]]);
  await check({ scope: 'diff', base, head: removed }, [['api.js', 1]]);
  git('checkout', '-q', base);
  fs.unlinkSync(path.join(repo, config));
  const deleted = await run(context({ 'api.js': fs.readFileSync(path.join(repo, 'api.js'), 'utf8') }, {
    repoRoot: repo, scope: 'diff', changes: [{ path: config, status: 'deleted', addedLines: [] }],
  }));
  assertBlocks(deleted, [['api.js', 1]]);
});

test('broken or symlink config repairs do not reopen untouched numeric paths or other citations', async t => {
  const { repo, write, commit, check } = gitFixture(t);
  const config = '.ofidd/config.json';
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('api.js', ['fixtures/2024/42', 'REQ/2026/42', 'REQ/2027/1', 'src/missing.js', 'other/missing', '../gone'].map(note).join('\n'));
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null } };
  for (const old of [null, '{', JSON.stringify({ ...project, tracker: { name: 'Broken', keyPattern: '[' } })]) {
    if (old === null) fs.symlinkSync('missing', path.join(repo, config));
    else write(config, old);
    const base = commit();
    fs.unlinkSync(path.join(repo, config));
    write(config, JSON.stringify({ ...project, tracker: { name: 'Team', keyPattern: '^REQ/2027/[0-9]+$' } }));
    await check({ scope: 'diff' }, []);
    const head = commit();
    await check({ scope: 'diff', base, head }, []);
  }
});

test('Git worktree attributes staged, unstaged, untracked and invalidated notes to the diff', async t => {
  const { repo, git, write, commit, check } = gitFixture(t);
  const consumer = 'src/consumer.ts';
  write(consumer, [note('../lib/io'), note('./target'), '// @review-note old', note('.gitignore#rules'),
    note('Makefile#build'), note('flushQueue')].join('\n'));
  write('Makefile', 'build:\n');
  write('.gitignore', '# rules\n');
  write('src/target', 'regular');
  write('lib/io', 'regular');
  write('edit', 'baseline\n');
  commit();
  write('edit', 'baseline\n# @review-note staged\n');
  git('add', 'edit');
  write('edit', 'baseline\n# @review-note staged\n# @review-note unstaged\n');
  write('new', note('../escape'));
  git('rm', '-q', 'lib/io', '.gitignore', 'Makefile');
  fs.unlinkSync(path.join(repo, 'src/target'));
  fs.symlinkSync('../edit', path.join(repo, 'src/target'));
  await check({ scope: 'diff' }, [
    ['edit', 2], ['edit', 3], ['new', 1], [consumer, 1], [consumer, 2], [consumer, 4], [consumer, 5],
  ]);
  await check({ scope: 'repo' }, [['edit', 2], ['edit', 3], [consumer, 1], [consumer, 2], [consumer, 3]]);
});

test('Git worktree and commit ranges invalidate regular deletions but ignore pre-existing symlinks', async t => {
  const { repo, git, write, commit, check } = gitFixture(t);
  write('src/consumer', [note('../lib/old'), note('./link'), note('./gone')].join('\n'));
  write('lib/old', 'old');
  for (const link of ['src/link', 'src/gone']) fs.symlinkSync('../lib/old', path.join(repo, link));
  const base = commit();
  git('rm', '-q', 'lib/old');
  for (const link of ['src/link', 'src/gone']) fs.unlinkSync(path.join(repo, link));
  fs.symlinkSync('../lib/new', path.join(repo, 'src/link'));
  write('lib/new', 'new');
  write('src/new', [note('../lib/new'), note('../lib/old')].join('\n'));
  const expected = [['src/new', 2], ['src/consumer', 1]];
  await check({ scope: 'diff' }, expected);
  const head = commit();
  git('checkout', '-q', base);
  assert.equal(fs.existsSync(path.join(repo, 'lib/old')), true);
  assert.equal(fs.existsSync(path.join(repo, 'lib/new')), false);
  await check({ scope: 'diff', base, head }, expected);
});

test('external diffs inspect staged additions deleted from the worktree without following symlinks', async t => {
  const { repo, git, write, commit, check } = gitFixture(t);
  write('upstream.js', '// @review-note existing\n');
  const base = commit();
  write('new.js', 'code\n// @review-note staged\n');
  write('clean.js', 'code\n');
  fs.symlinkSync('@review-note', path.join(repo, 'link'));
  git('add', 'new.js', 'clean.js', 'link');
  for (const file of ['new.js', 'clean.js', 'link', 'upstream.js']) fs.unlinkSync(path.join(repo, file));
  const index = fs.readFileSync(path.join(repo, '.git/index'));
  for (const extra of [{}, { base }]) {
    await check({ external: true, scope: 'diff', ...extra }, [['new.js', 2]]);
  }
  assert.deepEqual(fs.readFileSync(path.join(repo, '.git/index')), index);
});

test('external diffs inspect staged additions and regular type changes independently of the worktree', async t => {
  const { repo, git, write, commit, check } = gitFixture(t);
  for (const file of ['td', 'tm', 'tt']) fs.symlinkSync('target', path.join(repo, file));
  const base = commit();
  for (const file of ['td', 'tm', 'tt']) fs.unlinkSync(path.join(repo, file));
  for (const file of ['added', 'am', 'td', 'tm', 'tt']) write(file, 'one\n// @review-note staged\n');
  write('binary', 'binary\0@review-note\n');
  git('add', '-A');
  write('am', 'clean\n');
  write('tm', 'clean\n');
  for (const file of ['binary', 'td', 'tt']) fs.unlinkSync(path.join(repo, file));
  fs.symlinkSync('target', path.join(repo, 'tt'));
  const expected = ['added', 'am', 'td', 'tm', 'tt'].map(file => [file, 2]);
  for (const extra of [{}, { base }]) await check({ external: true, scope: 'diff', ...extra }, expected);
  await check({ external: true, scope: 'diff', base, head: base }, []);
});

test('external staged modifications report only new lines and deduplicate shared locations', async t => {
  const { repo, git, write, commit, check } = gitFixture(t);
  const upstream = '// @review-note existing\ncode\n';
  for (const file of ['md', 'mm', 'same', 'upstream']) write(file, upstream);
  const base = commit();
  for (const file of ['md', 'mm', 'same']) write(file, upstream + '// @review-note staged\n');
  // A CR inside added content does not start a Git hunk for the unchanged marker.
  write('upstream', upstream + 'more code\r@@ -1 +1 @@\n');
  git('add', '-A');
  fs.unlinkSync(path.join(repo, 'md'));
  write('mm', upstream + 'clean\n// @review-note worktree\n');
  write('upstream', upstream);
  const expected = [['md', 3], ['mm', 3], ['mm', 4], ['same', 3]];
  for (const extra of [{}, { base }]) await check({ external: true, scope: 'diff', ...extra }, expected);
});

test('external staged re-additions compare to the selected base even when absent from HEAD and disk', async t => {
  const { repo, git, write, commit, check } = gitFixture(t);
  const file = 'prior [1].js';
  const upstream = '// @review-note existing\n';
  write(file, upstream);
  const base = commit();
  fs.unlinkSync(path.join(repo, file));
  commit();
  write(file, upstream + '// @review-note staged\n');
  git('add', file);
  fs.unlinkSync(path.join(repo, file));
  await check({ external: true, scope: 'diff', base }, [[file, 2]]);
  await check({ external: true, scope: 'diff' }, [[file, 1], [file, 2]]);
});

test('external diffs scan the unborn index when a staged marker is removed from disk', async t => {
  const { git, write, check } = gitFixture(t);
  write('initial', '// @review-note staged\n');
  git('add', 'initial');
  write('initial', 'clean\n');
  await check({ external: true, scope: 'diff' }, [['initial', 1]]);
});

test('Git external diff blocks Markdown and MDX leaks while repo scope leaves upstream alone', async t => {
  const { write, commit, check } = gitFixture(t);
  write('README.md', 'upstream @review-note\n');
  commit();
  write('README.md', 'upstream @review-note\nnew @review-note\n');
  write('guide.mdx', '`@review-note`');
  await check({ external: true, scope: 'diff' }, [['README.md', 2], ['guide.mdx', 1]]);
  await check({ external: true, scope: 'repo' }, []);
});
