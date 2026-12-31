import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { run } from '../../skills/ofidd/scripts/hygiene-checks/review-notes.mjs';
import { createGitFixture } from '../helpers/git-fixture.mjs';
import { assertBlocked, createHygieneContext as context, PASS as pass } from '../helpers/hygiene-context.mjs';

const assertBlocks = (result, locations) => assertBlocked(result, locations, { message: /@review-note/, fix: /\S/ });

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

test('delegates polyglot delimiter isolation, extended mode and unknown-file deduplication', async () => {
  const lines = [
    '# @review-note bad', '// @review-note bad', '/* @review-note bad */',
    '-- @review-note bad', '<!-- @review-note bad -->', '; @review-note bad',
  ].join('\n');
  for (const [file, expected] of [
    ['src/a.py', [1]], ['src/a.ts', [2, 3]], ['src/a.sql', [3, 4]], ['src/a.html', [5]], ['src/a.ini', [6]], ['Makefile', [1]],
  ]) assertBlocks(await run(context({ [file]: lines })), expected.map(line => [file, line]));

  const files = {
    'app.vue': '<template>// @review-note text</template>\n<!-- @review-note bad -->\n<script lang="ts">const x = "// @review-note literal"; // @review-note bad</script>\n<style scoped>/* @review-note bad */</style>',
    'a.css': '.a{background:url(//cdn.example.com/x)} /* @review-note bad */\n// @review-note bad',
    'input.js': '/* @review-note bad // @review-note bad\n// @review-note bad',
    unknown: '/* @review-note bad // @review-note bad\n# @review-note bad\n;; @review-note bad',
  };
  assertBlocks(await run(context(files)), [
    ['app.vue', 2], ['app.vue', 3], ['app.vue', 4], ['a.css', 1], ['a.css', 2],
    ['input.js', 1], ['input.js', 2], ['unknown', 1], ['unknown', 2], ['unknown', 3],
  ]);
});

test('diff mode preserves multiline block, literal, YAML and Lua lexical state across unchanged lines', async () => {
  const files = {
    'view.ts': 'const d = `${format({ key: "}" }, `nested ${\n  value // @review-note bad\n} // @review-note literal`)}`;',
    'settings.yml': 'steps:\n  - run: |-\n      # @review-note literal\n    # @review-note bad',
    'a.lua': '--[=[\n  @review-note bad\n]=]\nlocal s = [=[\n-- @review-note literal\n]=]',
    'source.txt': '/*\n  @review-note bad\n * @review-note TAG: hack */\n<!--\n @review-note TAG: --!>\nconst text = `\n // @review-note bad\n`;\nconst quoted = \'# @review-note bad\'; // @review-note bad',
  };
  const changes = [
    { path: 'view.ts', status: 'modified', addedLines: [2, 3] },
    { path: 'settings.yml', status: 'modified', addedLines: [3, 4] },
    { path: 'a.lua', status: 'modified', addedLines: [2, 5] },
    { path: 'source.txt', status: 'modified', addedLines: [2, 5, 7, 9] },
  ];
  assertBlocks(await run(context(files, { scope: 'diff', changes })), [
    ['view.ts', 2], ['settings.yml', 4], ['a.lua', 2], ['source.txt', 2], ['source.txt', 5], ['source.txt', 9],
  ]);
});

test('decorative block closers cannot supply a premise or extend a platitude', async () => {
  const files = {
    source: ['/** @review-note TAG: **/', '/*! @review-note TAG: hack ****/', '<!-- @review-note TAG: intentional --->',
      '<!--@review-note TAG: ----!>', '/**', ' * @review-note TAG: workaround **/'].join('\n'),
    'x.lua': ['--[[ @review-note IO: --]]', '--[=[ @review-note IO: intentional ---]=]',
      '--[[ @review-note IO: EOF drops the last write. --]] -- @review-note bad', 'local s = [[ @review-note IO: --]]'].join('\n'),
  };
  assertBlocks(await run(context(files)), [...[1, 2, 3, 4, 6].map(l => ['source', l]), ...[1, 2, 3].map(l => ['x.lua', l])]);
});

test('unknown-file scanner handles triple quotes, escapes, lifetimes, regexes, globs and operators', async () => {
  const source = [
    'doc = """', '# @review-note literal', '"""', "doc = '''", '@review-note literal', "'''",
    'x = "unfinished', '// @review-note bad', "x = 'unfinished", '# @review-note bad',
    'x = "continued\\', '// @review-note literal"; // @review-note bad',
    "x = 'continued\\", "# @review-note literal'", '// @review-note bad',
    "pattern = r'# @review-note literal'", "data = b'text // @review-note literal'",
    "let s: &'static str = name; // @review-note bad", "fn read<'a>(s: &'a str) -> &'a str {} // @review-note bad",
    're = %r{# @review-note literal}', 're = %r{[^"\'`]+}', '// @review-note bad',
    'x = /* # @review-note bad', 'count-- // @review-note bad', 'a[i]-- // @review-note bad',
    'get()-- // @review-note bad', 'n = size // 2 # @review-note bad', 'n = (size + 1) // step # @review-note bad',
  ].join('\n');
  assertBlocks(await run(context({ 'source.txt': source })), [8, 10, 12, 15, 18, 19, 22, 23, 24, 25, 26, 27, 28].map(l => ['source.txt', l]));
  for (const prefix of ['return /`/;', 'if /`/.match?(s)', 'unless /[`]/.match?(s)', 'while /`/ =~ line']) {
    assertBlocks(await run(context({ source: prefix + '\n// @review-note bad' })), [['source', 2]]);
  }
  for (const glob of ['x = /* && ok\n// @review-note bad\n/* unrelated */', 'x = /*\n# @review-note bad\n/* unrelated */']) {
    assertBlocks(await run(context({ shell: glob })), [['shell', 2]]);
  }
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
  const { repo, home, env, git, write, commit } = createGitFixture(t, {
    prefix: 'review-notes-', homePrefix: '.review-notes-',
  });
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

test('hygiene exclusions skip ignored and exempt review-notes files in-repo only, including commit snapshots', async t => {
  const hygiene = {
    ignore: ['vendor/**'],
    checks: { 'review-notes': { exempt: ['fixtures/**'] }, 'todo-anchors': { exempt: ['src/app.js'] } },
  };
  const files = {
    'vendor/lib.js': '// @review-note bad\n',
    'fixtures/sample.js': '// @review-note bad\n',
    'src/app.js': '// @review-note bad\n',
  };
  assertBlocks(await run(context(files, { hygiene })), [['src/app.js', 1]]);
  assertBlocks(await run(context(files, {
    activeMode: 'external', scope: 'diff', hygiene,
    changes: Object.keys(files).map(path => ({ path, status: 'added', addedLines: null })),
  })), [['vendor/lib.js', 1], ['fixtures/sample.js', 1], ['src/app.js', 1]]);

  const { git, write, commit, check } = gitFixture(t);
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null }, hygiene,
  }));
  const base = commit('config');
  for (const [file, content] of Object.entries(files)) write(file, content);
  await check({ scope: 'diff' }, [['src/app.js', 1]]);
  const head = commit('files');
  await check({ scope: 'repo' }, [['src/app.js', 1]]);
  git('checkout', '-q', '--detach', base);
  await check({ scope: 'diff', base, head }, [['src/app.js', 1]]);

  // Dropping hygiene exemptions in diff mode catches untouched and modified newly un-exempted files without reopening legacy debt.
  git('checkout', '-q', '--detach', head);
  write('src/app.js', '// clean\n');
  write('legacy/old.js', '// @review-note pre-existing\n');
  const seeded = commit('seed legacy debt');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null },
  }));
  write('fixtures/sample.js', '// @review-note bad\nconst edited = true;\n');
  const expected = [['fixtures/sample.js', 1], ['vendor/lib.js', 1]];
  await check({ scope: 'diff' }, expected);
  const dropped = commit('drop review-notes exemptions');
  git('checkout', '-q', '--detach', seeded);
  await check({ scope: 'diff', base: seeded, head: dropped }, expected);
});
