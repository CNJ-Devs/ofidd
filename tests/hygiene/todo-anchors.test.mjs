import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { previousKeys, run } from '../../skills/ofidd/scripts/hygiene-checks/todo-anchors.mjs';
import { createGitFixture } from '../helpers/git-fixture.mjs';
import { assertBlocked as assertBlockedFindings, createHygieneContext, PASS as pass } from '../helpers/hygiene-context.mjs';

const tracker = { name: 'Issues', keyPrefixes: ['ENG', 'OPS'] };
const check = (source, options = {}) => run(createHygieneContext(source, options));
const assertBlocked = (result, locations) => assertBlockedFindings(result, locations, { message: /TODO|FIXME/, fix: /\S/ });

test('valid host references report unverified liveness with and without --offline', async () => {
  for (const offline of [true, false]) {
    const result = await check('start\r\n// TODO(#142): replace fetch\r\nrun(); // FIXME(#209) reduce retries', {
      offline, inspection: { effective: null },
    });
    assert.deepEqual(result, {
      status: 'unverified',
      findings: ['#142', '#209'].map((ref, i) => ({
        severity: 'warn', path: 'source.js', line: i + 2,
        message: `UNVERIFIED (offline): remote Issue liveness not checked for ${ref}`,
      })),
    });
  }
});

test('bare, malformed and wrong-tracker markers block even offline, preserving advisories', async () => {
  const bad = [
    'TODO', 'FIXME:', 'TODO later', 'FIXME()', 'TODO(#0)', 'TODO(#01)', 'FIXME(#-1)', 'TODO(123)',
    'TODO(ENG-123)', 'TODO(foo)', 'TODO(#5x)', 'TODO( #1)', 'TODO(#3 )', 'FIXME(#1', 'TODO (#2)',
    'TODO#123', 'FIXME[ENG-1]', 'TODO-123', 'TODO：修复超时', 'TODO, fix', 'TODO/', 'FIXME!', 'TODO;',
  ];
  const source = ['// TODO(#1): valid', ...bad.map(marker => `// ${marker}: retry`)].join('\n');
  const result = await check(source, { offline: true });
  assert.deepEqual(result.findings[0], {
    severity: 'warn', path: 'source.js', line: 1,
    message: 'UNVERIFIED (offline): remote Issue liveness not checked for #1',
  });
  assertBlocked({ ...result, findings: result.findings.slice(1) }, bad.map((_, i) => ['source.js', i + 2]));
});

test('each marker needs its own same-line condition inside the comment', async () => {
  const result = await check([
    '// TODO(#1)', '// FIXME(#2):  ', '/* TODO(#3): */ doWork()', '// FIXME(#4): ---',
    '// TODO(#5): FIXME: fix timeout', '// TODO: later FIXME: do this too', '// TODO(#1): :',
  ].join('\n'));
  assertBlocked(result, [1, 2, 3, 4, 5, 5, 6, 6, 7].map(line => ['source.js', line]));
  assert.match(result.findings[0].message, /condition/);
  assert.equal((await check('// TODO(#1): 修复超时')).status, 'unverified');
  assertBlocked(await check({ 'a.html': '<!-- FIXME(#4) -->' }), [['a.html', 1]]);
});

test('configured keys match literal, case-sensitive prefixes and separators', async () => {
  for (const [keyPrefixes, keySeparator, ref] of [
    [['ENG', 'OPS'], undefined, 'OPS-123'], [['T'], '', 'T1024'], [['FS'], '#', 'FS#123'],
    [['A', 'A0'], '', 'A01'], [['A+B'], '.', 'A+B.9'],
  ]) {
    const result = await check(`// FIXME(${ref}): fix timeout`, { tracker: { ...tracker, keyPrefixes, keySeparator } });
    assert.equal(result.status, 'unverified', ref);
    assert.equal(result.findings[0].message, `UNVERIFIED (offline): remote Issue liveness not checked for ${ref}`);
  }
  const invalid = ['#123', 'eng-123', 'BUG-1', 'ENG-0', 'ENG-01', 'ENG1', 'ENG-2a', 'OPS-1.5', 'other'];
  const source = invalid.map(ref => `// TODO(${ref}): fix timeout`).join('\n');
  assertBlocked(await check(source, { tracker }), invalid.map((_, i) => ['source.js', i + 1]));
  assertBlocked(await check('// TODO(AAABx9): later', {
    tracker: { ...tracker, keyPrefixes: ['A+B'], keySeparator: '.' },
  }), [['source.js', 1]]);
});

test('custom patterns match the whole key and compose with every supplied literal constraint', async () => {
  const cases = [
    [{ keyPattern: '^REQ/2026/[0-9]+$' }, 'REQ/2026/00', ['req/2026/1', 'REQ/2025/1', 'REQ/2026/1x']],
    [{ keyPattern: 'sc-[0-9]+|REQ/[A-Z]+' }, 'sc-0', ['xsc-1', 'sc-1x', 'xREQ/A', 'REQ/A1']],
    [{ keyPattern: '.+', keyPrefixes: ['ENG', 'OPS'] }, 'OPS/abc', ['eng-1', 'XOPS-2', 'ABC-1']],
    [{ keyPattern: '.+', keyPrefixes: ['ENG'], keySeparator: '#' }, 'ENG#abc', ['ENG/abc#1', 'OPS#1']],
    [{ keyPattern: 'ENG[A-Z]+', keyPrefixes: ['ENG'], keySeparator: '' }, 'ENGX', ['ENG-1', 'ENG2']],
    [{ keyPattern: '[A-Z]+[-#]?[0-9]+', keySeparator: '#' }, 'FS#0', ['FS1', 'FS-1', 'FS#x']],
    [{ keyPattern: '(?=sc)\\w+', keySeparator: '' }, 'sc123', ['ab123', 'sc-2']],
  ];
  for (const [rules, ref, invalid] of cases) {
    const options = { tracker: { name: 'Custom', ...rules } };
    const result = await check(`// TODO(${ref}): retry`, options);
    assert.equal(result.status, 'unverified', ref);
    assert.ok(result.findings[0].message.endsWith(ref));
    const bad = invalid.map(key => `// FIXME(${key}): retry`).join('\n');
    const blocked = await check(bad, options);
    assertBlocked(blocked, invalid.map((_, i) => ['source.js', i + 1]));
    assert.match(blocked.findings[0].fix, /FIXME\(<issue-ref>\)/);
  }
  const any = { tracker: { name: 'Any', keyPattern: '.*' } };
  assertBlocked(await check('// TODO: retry\n// FIXME(): retry\n// TODO(abc):', any),
    [['source.js', 1], ['source.js', 2], ['source.js', 3]]);
});

test('delegates polyglot comment extraction in strict mode and isolates foreign delimiters', async () => {
  const files = {
    'code.js': '#private = "TODO: text";\n/*\n * TODO\n */\nx(); /* TODO */ /* FIXME */',
    'script.py': 'x = n // 3 + len("TODO: text")\ns = """\n# TODO: fixture\n"""\nrun()#[p1] TODO: fix',
    'data.sql': "SELECT '/* TODO */', 1--[p1] FIXME: retry\n/* TODO */",
    'file.xml': '<tag attr="<!-- TODO -->">don\'t</tag>\n<!--\nTODO: later\n-->',
    'project.ini': 'value = "# TODO"\n; FIXME',
    'main.go': 'x := `path\\` // FIXME: retry',
    'lib.rs': "fn consume<'a>(x: &'a str) {} // TODO\n/* outer /* inner */ FIXME */",
    'tsconfig.json': '{"a":"// TODO: text"} // TODO: config\n/* FIXME */',
    'data.json': '// TODO: ignore',
    '.env.json': '# TODO: not a hash comment',
    '.env.ini': '# TODO: ignored\n; FIXME: real',
    'style.css': '/* TODO: color */\n// TODO: not CSS',
    'README.rst': 'See https://example.org/TODO\nfoo#TODO\nx--FIXME\nnote // TODO\nnote # FIXME\nnote -- FIXME',
  };
  assertBlocked(await check(files), [
    ['code.js', 3], ['code.js', 5], ['code.js', 5], ['script.py', 5], ['data.sql', 1], ['data.sql', 2],
    ['file.xml', 3], ['project.ini', 2], ['main.go', 1], ['lib.rs', 1], ['lib.rs', 2],
    ['tsconfig.json', 1], ['tsconfig.json', 2], ['.env.ini', 2], ['style.css', 1],
    ['README.rst', 4], ['README.rst', 5], ['README.rst', 6],
  ]);
  assert.deepEqual(await check({
    'code.ts': '# TODO: foreign\n-- FIXME: foreign\n; TODO: foreign',
    'sample.py': 'x // TODO: floor\n/* FIXME */\n-- TODO',
    'sample.html': '<p>// TODO</p>\n# FIXME\n/* TODO */',
  }), pass);
});

test('preserves line mapping across embedded component sections, templates, heredocs and YAML scalars', async () => {
  const component = [
    '<template title="<script>">// TODO: text</template>',
    '<!-- <script> -->',
    '<script setup', ' lang="ts">',
    'const example = "// TODO: fixture"; // FIXME: retry',
    '/* TODO: guard */',
    '</script><style scoped>.a { content: "/* FIXME */"; } /* TODO: fix color */',
    '// TODO: not CSS',
    '</style><!-- TODO: update markup -->',
  ].join('\n');
  for (const file of ['app.vue', 'App.svelte']) {
    assertBlocked(await check({ [file]: component }), [5, 6, 7, 9].map(line => [file, line]));
    const diff = { scope: 'diff', changes: [{ path: file, status: 'modified', addedLines: [5, 7] }] };
    assertBlocked(await check({ [file]: component }, diff), [[file, 5], [file, 7]]);
  }
  const polyglot = {
    'app.ts': ['const a = `// TODO: fixture ${', '  // TODO: retry', '  { value: `nested ${ /* FIXME */ 4 }` }', '}`; // FIXME: later'].join('\n'),
    'script.sh': ["cat <<'END' # TODO: real", '# TODO: sample', 'END', '# FIXME: after'].join('\n'),
    'example.yaml': ['message: |', '  # TODO: example', '# FIXME: after'].join('\n'),
  };
  assertBlocked(await check(polyglot), [
    ['app.ts', 2], ['app.ts', 3], ['app.ts', 4], ['script.sh', 1], ['script.sh', 4], ['example.yaml', 3],
  ]);
  assert.deepEqual(await check({ 'script.sh': polyglot['script.sh'] }, {
    scope: 'diff', changes: [{ path: 'script.sh', status: 'modified', addedLines: [2] }],
  }), pass);
});

test('punctuation and tags may precede markers in comments', async () => {
  const result = await check({ 'a.py': '# - TODO: fix timeout', 'a.sql': '-- [team] FIXME: add retries' });
  assertBlocked(result, [['a.py', 1], ['a.sql', 1]]);
  assert.equal((await check({ 'a.ini': '; [team] TODO(#4): fix crash' })).status, 'unverified');
});

test('code, identifiers and strings containing comment syntax are ignored, including these fixtures', async () => {
  const source = [
    'const TODO = "fix";', 'todoAnchors(); todoList(); fixme_count++;',
    '// TODOList TODO_count TODOs preFIXME FIXME_count', 'const a = "// TODO: fixture";',
    "const b = '/* FIXME */';", 'const c = "\\" # FIXME";', 'const d = `<!-- TODO -->`;',
    'const e = `', '// TODO: example', '`;', 's = """', '# FIXME: example', '"""',
    'const f = 1; const g = "-- TODO";', 'counter--; print("// TODO");',
  ].join('\n');
  const fixtures = fs.readFileSync(new URL(import.meta.url), 'utf8');
  assert.deepEqual(await check({ 'code.js': source, 'test.mjs': fixtures }), pass);
});

test('repo checks tracked text only and never reads docs or non-regular files', async () => {
  const files = { config: '# TODO', binary: '// FIXME\0', untracked: '// FIXME' };
  const result = await check(files, {
    allTrackedFiles: ['README.md', 'guide.MARKDOWN', 'examples.MDX', 'link', 'missing', 'binary', 'config'],
    inspectFile: path => ({ kind: ({ link: 'symlink', missing: 'missing' })[path] ?? 'file' }),
  });
  assertBlocked(result, [['config', 1]]);
});

test('diff filters modified lines while retaining lexical context and scans whole new files', async () => {
  const result = await check({
    existing: '// TODO: old\nconst s = `\n// TODO: text\n`;\n/*\nFIXME: new\n*/',
    new: 'x\n// TODO', loose: '# FIXME', replacement: '-- TODO', unchanged: '// TODO',
  }, {
    scope: 'diff',
    changes: [
      { path: 'existing', status: 'modified', addedLines: [3, 6] },
      { path: 'deleted', status: 'deleted', addedLines: [] },
      { path: 'mode-only', status: 'modified', addedLines: [] },
      { path: 'new', status: 'added', addedLines: null },
      { path: 'loose', status: 'untracked', addedLines: null },
      { path: 'replacement', status: 'typechange', addedLines: null },
    ],
  });
  assertBlocked(result, [['existing', 6], ['new', 2], ['loose', 1], ['replacement', 1]]);
});

const externalDiff = (spec, paths = ['source.js']) => ({
  activeMode: 'external', scope: 'diff',
  tracker: typeof spec === 'string' ? { name: 'Team', keyPattern: spec } : spec,
  changes: paths.map(path => ({ path, status: 'added', addedLines: null })),
});
const refsOf = result => result.findings.map(f => f.message.split(' for ').at(-1));
const extValid = async (text, spec, expected) => {
  const res = await check('// ' + text, externalDiff(spec));
  assert.equal(res.status, 'unverified', text);
  assert.deepEqual(refsOf(res), Array.isArray(expected) ? expected : [expected], text);
  return res;
};
const extBlocked = async (text, spec, reason) => {
  const res = await check('// ' + text, externalDiff(spec));
  assertBlocked(res, [['source.js', 1]]);
  if (reason) assert.match(res.findings[0].message, reason, text);
};

test('external repositories preserve upstream conventions and accept literal prefix styles in diffs', async () => {
  const diff = { activeMode: 'external', tracker, scope: 'diff', changes: [{ path: 'source.js', status: 'modified', addedLines: [2] }] };
  assert.deepEqual(await check('// TODO', { activeMode: 'external', tracker }), pass);
  assert.deepEqual(await check('// TODO\n// FIXME', { ...diff, tracker: null }), pass);
  assertBlocked(await check('// TODO\n// FIXME(#1): retry', diff), [['source.js', 2]]);
  assert.equal((await check('// TODO\n// FIXME(ENG-1): retry', diff)).status, 'unverified');

  const valid = [
    ['TODO[ENG-123]: retry', 'ENG-123'], ['FIXME OPS-5: retry', 'OPS-5'], ['TODO(ENG-1): retry', 'ENG-1'],
    ['TODO: [OPS-8] fix', 'OPS-8'], ['TODO: retry on error (ENG-123)', 'ENG-123'],
    ['FIXME investigate OPS-22 before merge', 'OPS-22'], ['TODO(team): retry [ENG-5].', 'ENG-5'], ['FIXME: when ready, see ENG-42.', 'ENG-42'],
  ];
  const accepted = await check(valid.map(([s]) => '// ' + s).join('\n'), externalDiff(tracker));
  assert.equal(accepted.status, 'unverified');
  assert.deepEqual(refsOf(accepted), valid.map(([, ref]) => ref));
  for (const [keySeparator, key] of [['', 'OPS5'], ['#', 'OPS#5'], ['.', 'OPS.5']]) {
    await extValid(`FIXME: retry (${key})`, { ...tracker, keySeparator }, key);
    if (keySeparator !== '.') await extValid(`FIXME ${key}: retry`, { ...tracker, keySeparator }, key);
  }
  await extValid('TODO: retry (TODO-1) FIXME[FIXME-2]: fix', { ...tracker, keyPrefixes: ['TODO', 'FIXME'] }, ['TODO-1', 'FIXME-2']);
  for (const line of ['TODO FIXME ENG-2: retry', 'TODO: retry FIXME: clear cache (ENG-3)']) {
    assert.deepEqual((await check('// ' + line, externalDiff(tracker))).findings.map(f => f.severity), ['block', 'warn'], line);
  }
  const bad = [
    'TODO[ENG-123]:', 'TODO ENG-123: ---', 'TODO[eng-2]: fix', 'TODO ENG-0: fix', 'TODO[#3]: fix', 'TODO OTHER-1: fix',
    'TODO[ENG-1x]: fix', 'TODO ENG-1x: fix', 'FIXME later', 'TODO: retry (XENG-1)', 'TODO: fix ENG-01',
    'FIXME: retry (ENG-1x)', 'TODO: fix eng-123', 'TODO: (ENG-1).', 'TODO: retry #123', 'FIXME: remove OPS-2_foo', 'TODO: retry (ENG-1.5)',
  ];
  assertBlocked(await check(bad.map(s => '// ' + s).join('\n'), externalDiff(tracker)), bad.map((_, i) => ['source.js', i + 1]));
  assertBlocked(await check('// TODO[ENG-123]: retry\n// FIXME OPS-5: retry\n// TODO: retry (ENG-1)', { tracker }),
    [['source.js', 1], ['source.js', 2], ['source.js', 3]]);
});

test('external anchored, selective, broad and nested patterns match complete keys and preserve conditions', async () => {
  const reqOrSc = '^REQ/2026/[0-9]+$|^sc-[0-9]+$', pEng = '^ENG-[0-9]+$', pTodo = '^TODO-[0-9]+$', pColon = '^TODO:[0-9]+$';
  const pMarker = '^(?:TODO|FIXME)[_:#-][0-9]+$', pReqTodo = '^REQ/TODO-[0-9]+$';
  for (const [text, pattern, ref] of [
    ['TODO(REQ/2026/1): retry', reqOrSc, 'REQ/2026/1'], ['FIXME[sc-2]: fix', reqOrSc, 'sc-2'],
    ['TODO: retry sc-3. FIXME REQ/2026/4: fix', reqOrSc, ['sc-3', 'REQ/2026/4']],
    ['TODO(TODO-1): fix TODO-2 if needed', pTodo, 'TODO-1'], ['TODO([ENG-1]): retry', pEng, 'ENG-1'],
    ['TODO[(ENG-1)]: retry', pEng, 'ENG-1'], ['[TODO(ENG-1)] retry', pEng, 'ENG-1'],
    ['TODO([ENG-1]): retry', '^\\[ENG-[0-9]+\\]$', '[ENG-1]'], ['FIXME(TODO-123): retry', pTodo, 'TODO-123'],
    ['FIXME (TODO-123): retry', pTodo, 'TODO-123'], ['FIXME([TODO-123]): retry', pTodo, 'TODO-123'],
    ['FIXME(alice, TODO-123): retry', pTodo, 'TODO-123'], ['FIXME: retry TODO-1,TODO-2', pTodo, 'TODO-1'],
    ['FIXME: retry TODO-1;TODO-2', pTodo, 'TODO-1'], ['FIXME(TODO:123): retry', pColon, 'TODO:123'],
    ['FIXME[(TODO:123)]: retry', pColon, 'TODO:123'], ['FIXME(FIXME:123): retry', '^FIXME:[0-9]+$', 'FIXME:123'],
    ['FIXME[TODO:123]: retry', pMarker, 'TODO:123'], ['TODO: fix TODO_123', pMarker, 'TODO_123'],
    ['TODO: fix FIXME#42', pMarker, 'FIXME#42'], ['FIXME: retry TODO/123', '^TODO/[0-9]+$', 'TODO/123'],
    ['TODO: retry FIXME.42', '^FIXME\\.[0-9]+$', 'FIXME.42'], ['TODO(REQ/1): (REQ/2 is blocked)', '^REQ/.+', 'REQ/1'],
    ['TODO(REQ 12): retry', '^REQ [0-9]+$', 'REQ 12'], ['FIXME(TODO 123): retry', '^TODO [0-9]+$', 'TODO 123'],
    ['FIXME([TODO-123]): retry', '^\\[TODO-[0-9]+\\]$', '[TODO-123]'], ['FIXME([TODO:123]): retry', '^\\[TODO:[0-9]+\\]$', '[TODO:123]'],
    ['TODO((TODO:123)): retry', '^\\(TODO:[0-9]+\\)$', '(TODO:123)'], ['FIXME: retry ENG-TODO-123', '^ENG-TODO-[0-9]+$', 'ENG-TODO-123'],
    ['FIXME: retry ENG.TODO-123', '^ENG\\.TODO-[0-9]+$', 'ENG.TODO-123'], ['FIXME: retry ENG_TODO-123', '^ENG_TODO-[0-9]+$', 'ENG_TODO-123'],
    ['TODO: retry A+B.9', '^A\\+B\\.[0-9]+$', 'A+B.9'], ['TODO: retry (TODO-1) FIXME[FIXME-2]: fix', '^[A-Z]+-[0-9]+$', ['TODO-1', 'FIXME-2']],
    ['FIXME: retry REQ/TODO-123', pReqTodo, 'REQ/TODO-123'], ['FIXME(REQ/TODO-123): retry', pReqTodo, 'REQ/TODO-123'],
    ['TODO(bob, ENG-ABC): retry', '^\\S{5,}$', 'ENG-ABC'], ['TODO(alic, ENG-ABC): retry', '^\\S{6,}$', 'ENG-ABC'],
    ['TODO[alic, ENG-ABC]: retry', '^\\S{6,}$', 'ENG-ABC'], ['TODO(team): retry [ENG-B]', '^[A-Z][A-Za-z0-9_-]+$', 'ENG-B'],
    ['TODO(team): retry ENG-123', pEng, 'ENG-123'], ['TODO(team): retry ab12cd', '^[a-z0-9]{6,12}$', 'ab12cd'],
    ['TODO(team): retry deadbeef', '^[0-9a-f]{6,12}$', 'deadbeef'], ['FIXME(TODO-86a1b2): retry', '^TODO-[A-Za-z0-9]+$', 'TODO-86a1b2'],
    ['FIXME(TODO-deadbeef): retry', '^TODO-[0-9a-f]{3,8}$', 'TODO-deadbeef'], ['FIXME(TODO-abcdef): retry', '^TODO-[0-9a-f]{3,8}$', 'TODO-abcdef'],
    ['FIXME(TODO-ABC): retry', '^TODO-[A-Z]+$', 'TODO-ABC'], ['FIXME(TODO-X): retry', '^TODO-[A-Z]+$', 'TODO-X'],
  ]) await extValid(text, pattern, ref);

  for (const [text, spec] of [
    ...['TODO: retry (REQ/2026/1x)', 'FIXME xsc-2: retry', 'TODO[sc-1]:', 'FIXME sc-1.5: retry', 'TODO(sc-1): sc-2'].map(t => [t, reqOrSc]),
    ['TODO(sc-1): retry', { name: 'Requests', keyPattern: reqOrSc, keyPrefixes: ['REQ'] }], ['TODO:123', pColon],
  ]) await extBlocked(text, spec);

  const groupStyles = ['TODO(alice, ENG-123): retry', 'TODO: retry (see ENG-42)', 'TODO: retry (ENG-1, ENG-2)',
    'TODO: [see ENG-1] retry', '(TODO: retry ENG-1)', 'TODO:ENG-2 retry', 'TODO(alice,ENG-3): retry'].map(s => '// ' + s).join('\n');
  assert.deepEqual(await check(groupStyles, externalDiff(pEng)), await check(groupStyles, externalDiff(tracker)));
  assert.deepEqual(await check('// See (TODO-123)', externalDiff(pTodo)), pass);
  assert.deepEqual(await check('// See REQ/TODO-123', externalDiff(pReqTodo)), pass);
  for (const name of ['TODO', 'FIXME']) {
    assertBlocked(await check(`// FIXME ${name}:123: retry`, externalDiff(`^${name}:[0-9]+$`)), [['source.js', 1], ['source.js', 1]]);
  }

  const permissive = [
    ['TODO(REQ/2026/42): (retry after deploy)', 'REQ/2026/42'], ['TODO(REQ/2026/42): 修复超时。', 'REQ/2026/42'],
    ['TODO: retry (REQ/2026/42)', 'REQ/2026/42'], ['TODO: retry [REQ/2026/42]', 'REQ/2026/42'],
    ['TODO(ENG-1): (fix later)', 'ENG-1'], ['TODO(ENG-1): [fix later]', 'ENG-1'], ['TODO(ENG-1): (a, b)', 'ENG-1'],
    ['TODO(ENG-1): v1.2', 'ENG-1'], ['TODO:ENG-1 retry', 'ENG-1'], ['TODO(alice, ENG-1): retry', 'ENG-1'],
    ['TODO: retry (see ENG-1)', 'ENG-1'], ['TODO: [see ENG-1] retry', 'ENG-1'], ['TODO：ENG-1 retry', 'ENG-1'],
    ['TODO([ENG-1]): retry', 'ENG-1'], ['TODO[(ENG-1)]: retry', 'ENG-1'],
    ['TODO(ENG-1): fix_bug', 'ENG-1'], ['TODO(ENG-1): retry-backoff', 'ENG-1'], ['TODO(ENG-1): retry.', 'ENG-1'],
  ];
  for (const pattern of ['.+', '.*']) {
    const options = externalDiff(pattern);
    const res = await check(permissive.map(([t]) => '// ' + t).join('\n'), options);
    assert.equal(res.status, 'unverified');
    assert.deepEqual(refsOf(res), permissive.map(([, ref]) => ref));
    const bad = ['[TODO]', '(FIXME)', 'FIXME(): retry', 'TODO(!): retry', 'TODO(ENG-1):', 'TODO:ENG-1', 'TODO:fix'];
    assertBlocked(await check(bad.map(t => '// ' + t).join('\n'), options), bad.map((_, i) => ['source.js', i + 1]));
    for (const second of ['[FIXME]', 'TODO:fix', 'FIXME:ENG-2']) {
      assert.deepEqual((await check('// TODO(ENG-1): retry ' + second, options)).findings.map(f => f.severity), ['warn', 'block']);
    }
  }
  for (const pattern of ['^\\S+$', '^[A-Za-z0-9_-]+$']) {
    await extValid('TODO(ENG-1): retry', pattern, 'ENG-1');
    await extValid('FIXME: retry [ENG-1]', pattern, 'ENG-1');
    await extBlocked('TODO(ENG-1):', pattern);
  }
  const withTodoPrefix = { name: 'Team', keyPattern: '.+', keyPrefixes: ['TODO'] };
  for (const text of ['FIXME(TODO-123): retry', 'FIXME retry TODO-123']) await extValid(text, withTodoPrefix, 'TODO-123');
  await extBlocked('TODO-fix', withTodoPrefix);
});

test('glued openers, exclamation comments, decorators and colon-glued markers cannot disguise bare markers', async () => {
  const glued = {
    'source.py': '#TODO\n#TODO: fix', 'source.go': '//TODO\n///TODO\n//!FIXME', 'source.sql': '--TODO',
    'source.ini': ';TODO', 'source.java': '/**\n *TODO: fix\n */',
    'source.js': '// TODO：\n// FIXME…\n// **TODO**\n// @TODO: fix\n// TODO/FIXME: fix',
  };
  const gluedLocs = Object.entries(glued).flatMap(([f, t]) => t.split('\n').flatMap((l, i) => [...l.matchAll(/TODO|FIXME/g)].map(() => [f, i + 1])));
  for (const pattern of ['^#[A-Z]+$', '.+', '.*', '^\\S{5,}$', '^.{5,}$']) assertBlocked(await check(glued, externalDiff(pattern, Object.keys(glued))), gluedLocs);

  const bang = { 'source.js': '//!TODO-123\n/*!TODO-123 */', 'source.ts': '//!TODO-123', 'source.rs': '/*!TODO-123 */', 'source.properties': '!TODO-123\n  !TODO-123\n!!TODO-123' };
  assertBlocked(await check(bang, externalDiff('^TODO-[0-9]+$', Object.keys(bang))),
    Object.entries(bang).flatMap(([f, t]) => t.split('\n').map((_, i) => [f, i + 1])));
  assert.deepEqual(await check('//! TODO-123\n// Done!TODO-123', externalDiff('^TODO-[0-9]+$')), pass);

  const openers = {
    'source.js': '///TODO:123\n//!FIXME:ENG-2\n//TODO-123\n/**\n *TODO:123\n */', 'source.py': '#TODO:123\n#TODO-123',
    'source.go': '//TODO-123\n///TODO:123\n//!FIXME:ENG-2', 'source.sql': '--FIXME:123', 'source.ini': ';TODO-123',
    'source.lisp': ';;TODO-123\n;;;TODO-123', 'source.xyz': '  ;TODO-123',
  };
  const openerLocs = Object.entries(openers).flatMap(([f, t]) => t.split('\n').flatMap((l, i) => (/TODO|FIXME/.test(l) ? [[f, i + 1]] : [])));
  for (const p of ['^.*(?:TODO|FIXME)[:-](?:ENG-)?[0-9]+$', '^TODO-[0-9]+$', '^\\S+[-:]\\S+$']) assertBlocked(await check(openers, externalDiff(p, Object.keys(openers))), openerLocs);

  const decorated = ['@TODO:123', '@TODO-123', '**TODO:ENG-5**', 'note:TODO:123', 'ENG-1:FIXME:fix', 'retry,TODO:fix-1',
    'done;FIXME:step-2', '(note:TODO:123)', '(see,TODO:123)', '(TODO:ENG-1)', '(@TODO-123)', 'note@TODO-123',
    'note//TODO-123', '--FIXME-123', '//TODO-123', '#TODO-123', '*TODO-123', 'note--TODO-123', 'note..TODO-123'];
  for (const p of ['^.*(?:TODO|FIXME)[:-].+$', '^\\S+[-:]\\S+$', '^.*TODO[:-][0-9]+$']) {
    assertBlocked(await check(decorated.map(l => '// ' + l).join('\n'), externalDiff(p)), decorated.map((_, i) => ['source.js', i + 1]));
  }

  const colonGlued = ['@TODO:fix', '@TODO:ENG-1', '**TODO:fix**', 'TODO/FIXME:fix', 'TODO/FIXME:ENG-1', '(TODO:fix)', '[TODO:fix]',
    'TODO：fix', 'TODO：ENG-1', 'FIXME…', 'TODO:fix', 'TODO:ENG-1', 'TODO。修复1', 'TODO！修复1', 'TODO？修复1', 'TODO…ENG-1', 'TODO!ENG-1', 'TODO?ENG-1'];
  const colonLocs = colonGlued.flatMap((l, i) => [...l.matchAll(/TODO|FIXME/g)].map(() => ['source.js', i + 1]));
  for (const p of ['.+', '.*', '^\\S+$', '^\\S{5,}$', '^.{5,}$', '^.*(?:TODO|FIXME).+$']) {
    assertBlocked(await check(colonGlued.map(l => '// ' + l).join('\n'), externalDiff(p)), colonLocs);
    for (const second of ['@FIXME:ENG-2', 'TODO:fix']) {
      const mixed = await check('// TODO(ENG-1): retry ' + second, externalDiff(p));
      assert.deepEqual([mixed.findings.length, mixed.findings[1].severity], [2, 'block']);
      assert.match(mixed.findings[1].message, second.includes('FIXME') ? /^FIXME/ : /^TODO/);
    }
  }
  for (const text of ['TODO。修复1', 'TODO！修复1', 'TODO？修复1', 'TODO…ENG-1', 'TODO!ENG-1', 'TODO?ENG-1']) {
    assertBlocked(await check('// ' + text + '\n// (' + text + ')', externalDiff('^TODO[。！？…!?].*[0-9]$')), [['source.js', 1], ['source.js', 2]]);
  }
  for (const [p, t] of [
    ['^TODO-.+$', 'TODO-fix'], ['^TODO-.+$', 'TODO-later'], ['^TODO-[A-Z][a-z]+$', 'TODO-Later'], ['^(?:TODO|FIXME)-.{4,}$', 'FIXME-later'],
    ['^.*(?:TODO|FIXME)-.{4,}$', 'FIXME-urgent'], ['^TODO@.{4,}$', 'TODO@alice'], ['^TODO/.{4,}$', 'TODO/urgent'],
    ['^\\S+:\\S+$', '(TODO:fix)'], ['^\\S+:\\S{4,}$', '(TODO:later)'], ['^.{6,}$', 'TODO-!!!'],
    ...['#', '@', '*', '/', '('].map(prefix => ['^(?:TODO|FIXME)[_:#-][0-9]+$', prefix + 'TODO-123']),
  ]) await extBlocked(t, p);
});

test('punctuation, slots and padding never promote prose or hide trailing markers', async () => {
  for (const p of ['^\\S+$', '.+', '.*', '^\\S{5,}$']) {
    const res = await check('// TODO ENG-1: retry\n// TODO(ENG-1,): retry', externalDiff(p));
    assert.deepEqual([res.status, refsOf(res)], ['unverified', ['ENG-1', 'ENG-1']], p);
  }
  assert.deepEqual(refsOf(await check('// TODO ENG-1: retry\n// TODO(ENG-2,): retry', externalDiff('^ENG-[0-9]+[:,]$'))), ['ENG-1:', 'ENG-2,']);

  const paddedOrRejected = [
    ['^\\S{6,}$', ['TODO ENG-1: retry', 'TODO(ENG-1,): retry', 'TODO ENG-1: fix timeout', 'TODO, ENG-1: fix timeout', 'TODO(ENG-1): retry', 'TODO(fix): refactor']],
    ['^\\S{4,}$', ['TODO fix: retry', 'TODO(fix!): retry', 'TODO fix: on retry']],
    ['^\\S{5,}$', ['TODO(fix): retry', 'TODO(123): retry', 'TODO(x): retry', 'TODO(12): retry', "TODO(fix): don't retry", 'TODO(fix): retry-later',
      'TODO: [] retry later', 'TODO：(!) retry later', 'TODO, (!) retry later', 'TODO，(!) retry later', 'TODO! (x) retry later',
      'TODO? (x) retry later', 'TODO(x): retry after v1.2.3', 'TODO(x): retry after 1.2.3']],
    ['^[A-Z0-9:-]{6,}$', ['TODO ENG-1: retry', 'TODO，ENG-1: RETRY-LATER']],
    ['^[A-Z0-9,-]{6,}$', ['TODO(ENG-1,): retry']], ['^[0-9:]{6,}$', ['TODO 12345: retry']], ['^\\S{3,}$', ['TODO(a): retry']],
    ['^[0-9()]{5,}$', ['TODO(123): retry']], ['^[A-Z0-9()-]{6,}$', ['TODO(ENG-1): retry']],
    ['^[A-Z][A-Za-z0-9_-]+$', ['TODO(fix): Retry later']], ['^[a-z0-9]{6,12}$', ['TODO(fix): remove legacy fallback']],
    ['^ENG-[0-9]+$', ['TODO(): retry [ENG-1]']], ['^[A-Z0-9 _-]+$', ['TODO(x): [RETRY-LATER] soon']],
    ['.+', ['()', '(!)', '[]', '[!]'].flatMap(s => ['retry', "don't", 'fix_bug', 'retry-backoff', 'retry-backoff later'].map(p => 'TODO' + s + ': ' + p))],
  ];
  for (const [pattern, texts] of paddedOrRejected) {
    for (const text of texts) await extBlocked(text, pattern, /requires a valid Issue reference/);
  }

  const dashed = { name: 'Team', keyPattern: '^\\S+$', keySeparator: '-' };
  for (const text of [
    'ENG-1.FIXME:fix', 'ENG-1.TODO: fix timeout', 'ENG-1-TODO: fix', 'v1-TODO: fix', 'ENG-1.TODO。修复1',
    'step-1.FIXME: handle null', '(ENG-1.TODO!)', 'step-1.FIXME(): handle null', 'ENG-1.TODO(): fix timeout',
    'ENG-1.TODO[bad]: fix timeout', 'TODO-1.FIXME(): retry',
  ]) await extBlocked(text, dashed, /requires a valid Issue reference/);
  await extBlocked('TODO-1.FIXME: retry', dashed, /^FIXME requires/);
  await extBlocked('ENG-1.FIXME: retry', '^ENG-[0-9]+\\.[A-Z]{5}$', /^FIXME requires/);
  await extBlocked('step-1.FIXME(ENG-2):', dashed, /^FIXME is missing a remaining condition/);
  await extBlocked('(TODO-1:FIXME)', dashed, /^FIXME requires/);
  for (const [t, s, r] of [
    ['TODO-1.FIXME:ENG-456 retry', dashed, 'ENG-456'], ['TODO-1.FIXME(ENG-456): retry', dashed, 'ENG-456'],
    ['FIXME(ENG-TODO): retry', '^ENG-TODO$', 'ENG-TODO'], ['FIXME ENG-TODO: retry', '^ENG-TODO$', 'ENG-TODO'],
    ['(FIXME:TODO-123) retry', dashed, 'TODO-123'], ['(TODO-1:FIXME:TODO-123) retry', dashed, 'TODO-123'],
  ]) await extValid(t, s, r);
  assert.deepEqual(await check('// [ENG-1.TODO](url)', externalDiff('^\\[ENG-[0-9]+\\.[A-Z]+\\]$')), pass);
  for (const slot of ['(alice,TODO-1)', '(TODO-1,TODO-2)', '(TODO-1。TODO-2)']) {
    assert.deepEqual(await check('// ' + slot, externalDiff(dashed)), pass, slot);
    await extValid('FIXME' + slot + ': retry', dashed, 'TODO-1');
  }
});

test('colons, ASCII/CJK separators, selective slots and prose-length conditions preserve boundaries', async () => {
  for (const prefix of ['JIRA', 'ENG']) {
    const pattern = '^' + prefix + ':[0-9]+$', key = prefix + ':123';
    for (const t of ['TODO:' + key + ' retry', 'TODO：' + key + ' retry', 'TODO(alice,' + key + '): retry']) await extValid(t, pattern, key);
    for (const t of ['TODO(JIRA:1):JIRA:2', 'TODO(JIRA:1): JIRA:2,JIRA:3', 'TODO(JIRA:1): JIRA:2;JIRA:3', 'TODO(JIRA:1): JIRA:2:JIRA:3', 'TODO(JIRA:1):JIRA:2:JIRA:3:JIRA:4']) {
      await extBlocked(t.replaceAll('JIRA', prefix), pattern, /missing a remaining condition/);
    }
  }
  await extValid('TODO JIRA:12:34:JIRA:56 retry', '^JIRA:[0-9]+(?::[0-9]+)?$', 'JIRA:12:34');

  const multi = [{ name: 'Team', keyPattern: '.+', keyPrefixes: ['TODO', 'FIXME'] }, { name: 'Team', keyPattern: '^(?:TODO|FIXME)[:-][A-Z0-9-]+$' }, { name: 'Team', keyPattern: '.+', keySeparator: '-' }];
  for (const [text, prefix] of [['FIXME:TODO-123 retry', 'TODO'], ['FIXME：TODO-123 retry', 'TODO'], ['TODO:TODO-123 retry', 'TODO'], ['TODO:FIXME-1 retry', 'FIXME']]) {
    const base = await extValid(text, '^' + prefix + '-[0-9]+$', text.includes('FIXME-1') ? 'FIXME-1' : 'TODO-123');
    assert.deepEqual(base, await check('// ' + text, externalDiff({ name: 'Team', keyPrefixes: [prefix] })));
    for (const spec of multi) assert.deepEqual(await check('// ' + text, externalDiff(spec)), base, text);
  }
  const punctRuns = ['TODO(TODO-1): retry;FIXME:TODO-123 retry', '(a):FIXME:TODO-123 retry', 'note:FIXME:TODO-123 retry', 'retry,FIXME:TODO-123 retry', 'retry：FIXME:TODO-123 retry'];
  for (const spec of multi) {
    const res = await check(punctRuns.map(l => '// ' + l).join('\n'), externalDiff(spec));
    assert.deepEqual([res.status, refsOf(res)], ['unverified', ['TODO-1', ...punctRuns.map(() => 'TODO-123')]]);
  }
  const sepOnly = { name: 'Team', keyPattern: '.+', keySeparator: '-' };
  await extValid('TODO-1:FIXME:TODO-123 retry', sepOnly, 'TODO-123');
  await extValid('TODO-123:FIXME:ENG-456 retry', sepOnly, 'ENG-456');
  await extBlocked('TODO-1:FIXME', sepOnly, /^FIXME requires a valid Issue reference/);

  const selectiveSlots = ['(TODO:ENG-1)', '[TODO:ENG-1]', '(FIXME:p1 retry)', '(TODO:ENG-1 retry)', '(TODO:v2 retry)', 'TODO,ENG-1', 'TODO;ENG-1'];
  for (const spec of ['^\\S+:\\S+$', '^.*(?:TODO|FIXME):.+$', { name: 'Team', keyPattern: '.+', keyPrefixes: ['TODO'] }]) {
    assertBlocked(await check(selectiveSlots.map(l => '// ' + l).join('\n'), externalDiff(spec)), selectiveSlots.map((_, i) => ['source.js', i + 1]));
  }
  for (const s of ['(TODO:123)', '(TODO:123,)', '[TODO:123.]']) await extValid('FIXME' + s + ': retry', '^TODO:[0-9]+$', 'TODO:123');
  for (const [t, p] of [['(TODO:123 retry)', '^TODO:[0-9]+$'], ['(see,TODO:123)', '^TODO:[0-9]+$'], ['(TODO,ENG-1)', '^TODO[,;]ENG-[0-9]+$'], ['[TODO;ENG-1]', '^TODO[,;]ENG-[0-9]+$']]) await extBlocked(t, p);

  for (const punct of ['!', '?']) {
    await extValid('TODO' + punct + 'ENG-1 retry', '^ENG-[0-9]+$', 'ENG-1');
    await extBlocked('TODO(ENG-1): ENG-2' + punct + 'ENG-3', '^ENG-[0-9]+$', /missing a remaining condition/);
  }
  for (const t of ['TODO: sc-123。请重试。', 'TODO: 修复超时。sc-123']) await extValid(t, '^sc-[0-9]+$', 'sc-123');
  for (const sep of ['。', '，', '；', '！', '？', '、', '…']) {
    await extValid('TODO: 修复超时，见 sc-123' + sep, '^sc-[0-9]+$', 'sc-123');
    await extBlocked('TODO(sc-123): sc-456' + sep, '^sc-[0-9]+$', /missing a remaining condition/);
    await extBlocked('TODO(sc-123): sc-456' + sep + 'sc-789。', '^sc-[0-9]+$', /missing a remaining condition/);
    await extValid('FIXME: retry' + sep + 'TODO-123', '^TODO-[0-9]+$', 'TODO-123');
  }
  for (const suf of ['.', ',', ':', ';', '!', '?', '：', '…']) await extValid('TODO：ENG-1' + suf + ' retry', '^ENG-[0-9]+$', 'ENG-1');

  for (const [p, t] of [
    ['^wk_[0-9a-f]{6}$', 'TODO(wk_8f9a2b): [wk_123abc]'], ['^wk_[0-9a-f]{6}$', 'TODO(wk_8f9a2b):wk_123abc'],
    ['^ENG-[0-9]+$', 'TODO(ENG-1): ENG-2,ENG-3'], ['^ENG-[0-9]+$', 'TODO(ENG-1): ENG-2:ENG-3'],
    ['^ENG-[0-9]+$', 'TODO(ENG-1): ENG-2;ENG-3：ENG-4!'], ['^ENG-[0-9]+$', 'TODO(ENG-1): (ENG-2, ENG-3)'],
    ['^[A-Z][A-Za-z0-9_-]+$', 'TODO(ENG-1): ENG-2,ENG-3'], ['^[A-Z][A-Za-z0-9_-]+$', 'TODO(ENG-A): [ENG-B]'],
    ['^[a-z0-9]{6,12}$', 'TODO(86a1b2c3): [86a1b2c3]'], ['^[a-z0-9]{6,12}$', 'TODO(86a1b2c3): [abc123]'],
    ['^[0-9a-f]{6,12}$', 'TODO(86a1b2c3): [deadbeef]'], ['.+', 'TODO(ENG-1): [ENG-2]'], ['.*', 'TODO(ENG-1): ENG-1'],
  ]) await extBlocked(t, p, /missing a remaining condition/);

  for (const [p, k, c] of [
    ['^[a-z0-9]{6,12}$', '86a1b2c3', 'remove legacy fallback'], ['^[a-z0-9]{4,6}$', 'ab12cd', 'retry later'],
    ['^[A-Za-z0-9_-]{5,}$', 'ENG-123', 'retry after deploy'], ['^[A-Z][A-Za-z0-9_-]+$', 'ENG-1', 'Retry'],
    ['^[A-Z][A-Za-z0-9_-]+$', 'ENG-A', 'Retry'], ['^[A-Z][A-Za-z0-9 _-]+$', 'ENG-A', '[Retry-Later]'],
    ['^[A-Z0-9 _-]+$', 'ENG-1', '[RETRY-LATER]'], ['^\\S+$', 'ENG-A', '(later)'], ['.+', 'ENG-A', '[fix-later]'],
    ['.+', 'ENG-A', '(fix later)'], ['.*', 'ENG-A', '(retry after deploy)'], ['^[A-Z0-9-]+$', 'ENG-1', 'RETRY'],
    ['^\\S{5,}$', 'ENG-123', 'retry after deploy'], ['^.{5,}$', 'ENG-123', 'retry after deploy'],
    ['^\\S+$', 'REQ/2026/42', '修复超时。'], ['^\\S+$', 'ENG-1', '(修复超时。)'], ['^\\S+$', 'ENG-1', 'v1.2'],
  ]) await extValid(`TODO(${k}): ${c}`, p, k);
});

test('a wrapper cannot repair an invalid standalone pattern', async () => {
  await assert.rejects(check('// TODO(a): retry', { tracker: { name: 'Broken', keyPattern: 'a)(b' } }), SyntaxError);
});

test('snapshot config accepts missing files and fails closed on unsafe files or invalid tracker shapes', async () => {
  const options = { snapshotMode: 'commit', tracker, allTrackedFiles: ['source.js'] };
  const content = { 'source.js': '// TODO(#4): fix crash' };
  const path = '.ofidd/config.json';
  const inspect = kind => file => ({ kind: file === path ? kind : 'file' });
  const result = await check(content, { ...options, inspectFile: inspect('missing') });
  assert.equal(result.status, 'unverified');
  await assert.rejects(check(content, { ...options, inspectFile: inspect('symlink') }), /regular file/);
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null } };
  const snapshot = config => check({ ...content, [path]: JSON.stringify(config) }, options);
  assert.equal((await snapshot(project)).status, 'unverified');
  await assert.rejects(snapshot({ ...project, trackers: tracker }), /trackers/);
  await assert.rejects(snapshot({ tracker }), /missing required property/);
  await assert.rejects(snapshot({ ...project, host: 'invalid' }), /host/);
  for (const invalid of [{}, { ...tracker, keyPrefixes: [] }, { ...tracker, keySeparator: '.' },
    { ...tracker, keyPrefixes: ['ENG', 'ENG'] }, { ...tracker, keyPrefixes: ['bad'] }]) {
    await assert.rejects(snapshot({ ...project, tracker: invalid }), /tracker/);
  }
});

const cli = new URL('../../skills/ofidd/scripts/check-hygiene.mjs', import.meta.url);

function gitFixture(t) {
  const { repo, home, env, git, write, commit, runCli } = createGitFixture(t, {
    prefix: 'todo-anchors-', homePrefix: '.todo-anchors-',
  });
  const scan = options => runHygieneChecks({ repo, env, homeDir: home, checks: 'todo-anchors', ...options });
  const scanCli = (...args) => runCli(cli, '--checks', 'todo-anchors', ...args);
  return { repo, home, git, write, commit, scan, scanCli };
}

test('Git repo and worktree scopes distinguish advisories, changed lines, new files and deletions', async t => {
  const { repo, git, write, commit, scan, scanCli } = gitFixture(t);
  write('existing.js', '// TODO(#1): prior condition\n');
  write('deleted.js', '// FIXME(#2): old condition\n');
  write('guide.mdx', '# TODO: examples\n');
  commit();
  write('untracked.py', '# TODO: add tests\n');
  fs.symlinkSync('untracked.py', path.join(repo, 'link.py'));
  const reports = await Promise.all([
    scanCli('--scope', 'repo', '--offline').then(({ stdout }) => JSON.parse(stdout)),
    scan({ scope: 'repo' }),
  ]);
  for (const report of reports) {
    assert.equal(report.exitCode, 0);
    assert.equal(report.results[0].status, 'unverified');
    assert.deepEqual(report.results[0].findings.map(f => f.path), ['deleted.js', 'existing.js']);
  }
  write('staged.js', '// TODO(#3): add retries\n');
  git('add', 'staged.js', 'link.py');
  write('existing.js', '// TODO(#1): prior condition\n// FIXME#4: retry\n');
  fs.unlinkSync(path.join(repo, 'deleted.js'));
  const report = await scan({ scope: 'diff' });
  assert.equal(report.exitCode, 1);
  assert.equal(report.results[0].status, 'fail');
  assert.deepEqual(report.results[0].findings.map(f => [f.path, f.line, f.severity]), [
    ['existing.js', 2, 'block'], ['staged.js', 1, 'warn'], ['untracked.py', 1, 'block'],
  ]);
  assert.match(report.results[0].findings[1].message, /UNVERIFIED \(offline\).*#3$/);
});

test('Git diffs catch anchors exposed by deleted delimiters while retaining old comment identity', async t => {
  const { repo, write, commit, scan } = gitFixture(t);
  write('view.js', '// TODO: same\nconst text = `\n// TODO: same\n`;\n// FIXME: old\n');
  write('data.py', 'doc = """\n# FIXME(#2): expose\n"""\n# TODO: old\n');
  write('other.js', 'const drop = 1;\n// TODO: same\n');
  const base = commit();
  const files = {
    'view.js': '// TODO: same\n// TODO: same\n// FIXME: old\n',
    'data.py': 'value = 1\n# FIXME(#2): expose\n# TODO: old\n',
    'other.js': '// TODO: same\n',
  };
  for (const [file, content] of Object.entries(files)) write(file, content);
  const expected = [['data.py', 2, 'warn'], ['view.js', 2, 'block']];
  const locations = result => result.findings.map(f => [f.path, f.line, f.severity]);
  const report = await scan({ scope: 'diff' });
  assert.equal(report.exitCode, 1);
  assert.deepEqual(locations(report.results[0]), expected);
  const head = commit();
  write('view.js', '// TODO: unrelated checkout\n');
  const snapshot = await check(files, {
    scope: 'diff', repoRoot: repo, baseCommit: base, headCommit: head, snapshotMode: 'commit',
    inspectFile: path => ({ kind: path === '.ofidd/config.json' ? 'missing' : 'file' }),
    changes: Object.keys(files).sort().map(path => ({
      path, status: 'modified', addedLines: path === 'data.py' ? [1] : [],
    })),
  });
  assert.deepEqual(locations(snapshot), expected);
});

test('a config-only diff rechecks invalidated anchors without pulling in unrelated old debt', async t => {
  const { repo, write, commit, scan } = gitFixture(t);
  const config = '.ofidd/config.json';
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null } };
  const source = '// TODO(#1): host\n// FIXME: old\n// TODO(ENG-4): external\n';
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write(config, JSON.stringify(project));
  write('existing.ts', source);
  const base = commit();
  write(config, JSON.stringify({ ...project, tracker }));
  const report = await scan({ scope: 'diff' });
  assert.deepEqual(report.scopeFiles, [config]);
  assert.equal(report.exitCode, 1);
  assertBlocked(report.results[0], [['existing.ts', 1]]);
  const head = commit();
  const options = {
    repoRoot: repo, scope: 'diff', changes: [{ path: config, status: 'modified', addedLines: [1] }],
  };
  const files = { 'existing.ts': source, [config]: JSON.stringify({ ...project, tracker }) };
  const snapshot = await scan({ base, head });
  assert.equal(snapshot.exitCode, 1);
  assertBlocked(snapshot.results[0], [['existing.ts', 1]]);
  assert.deepEqual(await check(files, {
    ...options, tracker: { ...tracker, name: 'Renamed', keySeparator: '-', keyPrefixes: ['OPS', 'ENG'] },
  }), pass);
  assertBlocked(await check(files, { ...options, tracker: null }), [['existing.ts', 3]]);
  assertBlocked(await check(files, {
    ...options, tracker: { ...tracker, keyPrefixes: ['OPS'] },
    changes: [...options.changes, { path: 'existing.ts', status: 'modified', addedLines: [2] }],
  }), [['existing.ts', 2], ['existing.ts', 3]]);
});

test('Git config diffs recheck only newly invalid keys across pattern and literal changes', async t => {
  const { write, commit, scan } = gitFixture(t);
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null } };
  const configure = rules => write('.ofidd/config.json', JSON.stringify({ ...project, tracker: { name: 'Team', ...rules } }));
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('existing.ts', [
    '// TODO(ENG-1): fix', '// FIXME(OPS-2): fix', '// TODO(REQ/3): fix', '// TODO: old', '// TODO(sc-0):',
  ].join('\n'));
  configure(tracker);
  const base = commit();
  configure({ keyPattern: 'ENG-[0-9]+|REQ/[0-9]+|sc-0' });
  const worktree = await scan({ scope: 'diff' });
  assertBlocked(worktree.results[0], [['existing.ts', 2]]);
  const pattern = commit();
  configure({ keyPattern: 'REQ/[0-9]+' });
  const narrowed = commit();
  configure({ keyPattern: 'REQ/[0-9]+', keySeparator: '#' });
  const separator = commit();
  configure({ keyPattern: 'REQ/[0-9]+', keyPrefixes: ['ENG'] });
  const prefix = commit();
  configure(tracker);
  const restored = commit();
  for (const [from, head, line] of [[base, pattern, 2], [pattern, narrowed, 1], [narrowed, separator, 3],
    [narrowed, prefix, 3], [pattern, restored, 3]]) {
    const report = await scan({ base: from, head });
    assertBlocked(report.results[0], [['existing.ts', line]]);
  }
});

test('config type changes recheck unchanged anchors without reading a symlink baseline', async t => {
  const { repo, write, commit, scan } = gitFixture(t);
  const config = '.ofidd/config.json';
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  const previous = previousKeys({
    activeMode: 'in-repo', scope: 'diff', changes: [{ path: config, status: 'typechange' }],
  }, null, { read() { assert.fail('A symlink has no config blob to validate'); } });
  assert.equal(previous.valid('OPS-2'), true);
  assert.equal(previous.valid(''), false);
  fs.symlinkSync('missing', path.join(repo, config));
  write('existing.ts', '// TODO(ENG-1): retry\n// TODO(OPS-2): retry\n// FIXME: old\n');
  const base = commit();
  fs.unlinkSync(path.join(repo, config));
  write(config, JSON.stringify({ version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null },
    tracker: { name: 'Team', keyPattern: 'ENG-[0-9]+' } }));
  const head = commit();
  const report = await scan({ base, head });
  assertBlocked(report.results[0], [['existing.ts', 2]]);
});

test('Git config repairs recheck tracked keys even when the previous tracker was unreadable', async t => {
  const { write, commit, scan } = gitFixture(t);
  const config = '.ofidd/config.json';
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null } };
  const withPattern = keyPattern => JSON.stringify({ ...project, tracker: { name: 'Team', keyPattern } });
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('existing.ts', '// TODO(ENG-1): retry\n// TODO(OPS-2): retry\n// FIXME: old\n');
  for (const invalid of ['{', withPattern(''), withPattern('[unclosed'), withPattern('a)(b')]) {
    write(config, invalid);
    const base = commit();
    write(config, withPattern('ENG-[0-9]+'));
    const head = commit();
    const report = await scan({ base, head });
    assert.equal(report.exitCode, 1);
    assertBlocked(report.results[0], [['existing.ts', 2]]);
  }
});

test('Git commit ranges use the selected head tracker and reject corrupt snapshot configs', async t => {
  const { git, write, commit, scan, scanCli } = gitFixture(t);
  write('source.js', 'start\n');
  const base = commit();
  const config = '.ofidd/config.json';
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null } };
  write(config, JSON.stringify({ ...project, tracker }));
  write('source.js', 'start\n// TODO(OPS-1): fix condition\n// FIXME(#2): wrong issue\n');
  const head = commit();
  write(config, '{');
  const corrupt = commit();
  write(config, JSON.stringify({ ...project, tracker: { ...tracker, keyPrefixes: [] } }));
  const invalid = commit();
  write(config, JSON.stringify({ ...project, trackers: tracker }));
  const typo = commit();
  write(config, JSON.stringify({ ...project, tracker: { name: 'Bad', keyPattern: '[unclosed' } }));
  const regex = commit();
  git('checkout', '--detach', '-q', base);
  const failures = [[corrupt, /Invalid JSON/], [invalid, /tracker/], [typo, /trackers/], [regex, /tracker\.keyPattern/]];
  const checks = failures.map(([revision, problem]) =>
    assert.rejects(scanCli('--base', base, '--head', revision), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      const failed = JSON.parse(error.stderr);
      assert.equal(failed.status, 'error');
      assert.match(failed.error, problem);
      return true;
    }));
  const report = await scan({ base, head });
  await Promise.all(checks);
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.results[0].findings.map(f => [f.line, f.severity]), [[2, 'warn'], [3, 'block']]);
  assert.match(report.results[0].findings[0].message, /OPS-1$/);
});

test('Git external diffs retain the bound tracker across an in-repo setup leak', async t => {
  const { home, git, write, commit, scan } = gitFixture(t);
  git('remote', 'add', 'origin', 'https://example.com/team/project.git');
  write('code.js', '// TODO: upstream\n');
  const base = commit();
  const externalDir = path.join(home, 'binding');
  fs.mkdirSync(externalDir);
  fs.writeFileSync(path.join(externalDir, 'config.json'), JSON.stringify({
    version: 1, ref: 'v1', repoId: 'example.com/team/project', tracker,
  }));
  write('code.js', '// TODO: upstream\n// TODO(ENG-2): retries\n// FIXME(LOCAL-3): race\n');
  const worktree = await scan({ externalDir });
  assert.equal(worktree.activeMode, 'external');
  assert.equal(worktree.exitCode, 1);
  const expected = worktree.results[0];
  assert.equal(expected.id, 'todo-anchors');
  assert.deepEqual(expected.findings.map(f => [f.line, f.severity]), [[2, 'warn'], [3, 'block']]);
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null },
    tracker: { name: 'Local', keyPrefixes: ['LOCAL'] },
  }));
  const head = commit();
  const switched = await scan({ externalDir, base, head });
  assert.equal(switched.activeMode, 'external');
  assert.equal(switched.results[0].id, 'external-footprint');
  assert.deepEqual(switched.results[1], expected);
});

test('hygiene exclusions skip ignored and exempt todo-anchors files in-repo only, including commit snapshots', async t => {
  const hygiene = {
    ignore: ['vendor/**'],
    checks: { 'todo-anchors': { exempt: ['fixtures/**'] }, 'doc-headers': { exempt: ['src/app.js'] } },
  };
  const files = {
    'vendor/lib.js': '// TODO: vendored\n',
    'fixtures/sample.js': '// FIXME: fixture\n',
    'src/app.js': '// TODO: real\n',
  };
  assertBlocked(await check(files, { hygiene }), [['src/app.js', 1]]);
  assertBlocked(await check(files, {
    activeMode: 'external', scope: 'diff', tracker, hygiene,
    changes: Object.keys(files).map(path => ({ path, status: 'added', addedLines: null })),
  }), [['vendor/lib.js', 1], ['fixtures/sample.js', 1], ['src/app.js', 1]]);

  const { git, write, commit, scan } = gitFixture(t);
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null }, hygiene,
  }));
  const base = commit('config');
  for (const [file, content] of Object.entries(files)) write(file, content);
  const worktreeDiff = await scan({ scope: 'diff' });
  assertBlocked(worktreeDiff.results[0], [['src/app.js', 1]]);
  const head = commit('files');
  const worktreeRepo = await scan({ scope: 'repo' });
  assertBlocked(worktreeRepo.results[0], [['src/app.js', 1]]);
  git('checkout', '-q', '--detach', base);
  const snapshot = await scan({ scope: 'diff', base, head });
  assertBlocked(snapshot.results[0], [['src/app.js', 1]]);

  // Dropping hygiene exemptions in diff mode catches untouched and modified newly un-exempted files without reopening legacy debt.
  git('checkout', '-q', '--detach', head);
  write('src/app.js', '// clean\n');
  write('legacy/old.js', '// TODO: pre-existing debt\n');
  const seeded = commit('seed legacy debt');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null },
  }));
  write('fixtures/sample.js', '// FIXME: fixture\nconst edited = true;\n');
  const expected = [['fixtures/sample.js', 1], ['vendor/lib.js', 1]];
  assertBlocked((await scan({ scope: 'diff' })).results[0], expected);
  const dropped = commit('drop todo-anchors exemptions');
  git('checkout', '-q', '--detach', seeded);
  assertBlocked((await scan({ scope: 'diff', base: seeded, head: dropped })).results[0], expected);
});
