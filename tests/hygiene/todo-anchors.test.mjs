import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { previousKeys, run } from '../../skills/ofidd/scripts/hygiene-checks/todo-anchors.mjs';

const pass = { status: 'pass', findings: [] };
const tracker = { name: 'Issues', keyPrefixes: ['ENG', 'OPS'] };

function check(source, { tracker = null, ...options } = {}) {
  const files = typeof source === 'string' ? { 'source.js': source } : source;
  return run({
    activeMode: 'in-repo', scope: 'repo', allTrackedFiles: Object.keys(files), changes: null,
    inspection: { activeMode: options.activeMode ?? 'in-repo', effective: { tracker } }, offline: false,
    inspectFile: () => ({ kind: 'file' }),
    readFile: path => {
      assert.ok(Object.hasOwn(files, path), `Unexpected read of ${path}`);
      return files[path];
    },
    ...options,
  });
}

function assertBlocked(result, locations) {
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.findings.map(f => [f.path, f.line]), locations);
  for (const finding of result.findings) {
    assert.equal(finding.severity, 'block');
    assert.match(finding.message, /TODO|FIXME/);
    assert.match(finding.fix, /\S/);
  }
}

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

test('comment families keep real comments separate from operators, globs and other delimiters', async () => {
  const files = {
    'code.js': '#private = "TODO: text";\nwhile (i-- > 0) log("TODO: fixture");\n/*\n * TODO\n */\nx(); /* TODO */ /* FIXME */',
    'script.py': 'x = n // 3 + len("TODO: text")\ns = """\n# TODO: fixture\n"""\nrun()#[p1] TODO: fix',
    'data.sql': "SELECT '/* TODO */', 1--[p1] FIXME: retry\n/* TODO */",
    'file.xml': '<tag attr="<!-- TODO -->">don\'t</tag>\n<!--\nTODO: later\n-->',
    'header.h': '#define EXAMPLE "// TODO: fixture"\n// TODO',
    'project.ini': 'value = "# TODO"\n; FIXME',
    'example.el': '(print "; TODO") ; TODO',
    'main.go': 'x := `path\\` // FIXME: retry',
    'lib.rs': "fn consume<'a>(x: &'a str) {} // TODO\nfn read(x: &'a str) {} // FIXME",
  };
  assertBlocked(await check(files), [
    ['code.js', 4], ['code.js', 6], ['code.js', 6], ['script.py', 5], ['data.sql', 1], ['data.sql', 2],
    ['file.xml', 3], ['header.h', 2], ['project.ini', 2], ['example.el', 1], ['main.go', 1], ['lib.rs', 1], ['lib.rs', 2],
  ]);
});

test('hash comments retain apostrophes and cannot be hidden by globs or foreign delimiters', async () => {
  const names = ['a.sh', 'a.yml', 'a.yaml', 'a.rb', 'a.pl', 'Makefile', 'Dockerfile', 'a.toml'];
  const source = "files=src/*\nrun --help // text\n# Don't merge yet; TODO: fix race; it's broken\n#[p1] FIXME";
  assertBlocked(await check(Object.fromEntries(names.map(name => [name, source]))),
    names.flatMap(name => [[name, 3], [name, 4]]));
});

test('shell parameters, literal backslashes and apostrophes do not change comment boundaries', async () => {
  const files = {
    'run.sh': [
      'if [ $# -eq 0 ]; then echo "TODO: usage"; fi',
      'echo ${#name} "TODO: example"',
      "echo 'abc\\' # TODO: fix timeout",
      'echo $# "TODO: text" #[p1] FIXME: retry',
    ].join('\n'),
    'data.yaml': "title: Don't panic\n# TODO: fix retry\nname: 'Don''t # TODO: fixture' # FIXME",
    'example.hs': "let x' = 1 -- TODO: fix",
    'script.sql': "-- Don't deploy; TODO: fix race; it's broken",
    'settings.ini': "; Don't deploy; FIXME: fix race; it's broken",
  };
  assertBlocked(await check(files), [
    ['run.sh', 3], ['run.sh', 4], ['data.yaml', 2], ['data.yaml', 3], ['example.hs', 1], ['script.sql', 1], ['settings.ini', 1],
  ]);
});

test('Vue and Svelte switch between markup, script and style without losing source lines', async () => {
  const source = [
    '<template title="<script>">// TODO: text</template>',
    '<!-- <script> -->',
    '<script setup', ' lang="ts">',
    'const example = "// TODO: fixture"; // FIXME: retry',
    '/* TODO: guard */',
    '</script><style scoped>.a { content: "/* FIXME */"; } /* TODO: fix color */',
    '// TODO: not CSS',
    '</style><!-- TODO: update markup -->',
    '<script> // TODO: retry</script><p>// FIXME: text</p>',
  ].join('\n');
  for (const path of ['app.vue', 'App.svelte']) {
    assertBlocked(await check({ [path]: source }), [5, 6, 7, 9, 10].map(line => [path, line]));
    const diff = { scope: 'diff', changes: [{ path, status: 'modified', addedLines: [5, 7] }] };
    assertBlocked(await check({ [path]: source }, diff), [[path, 5], [path, 7]]);
  }
});

test('unquoted shell escapes and config contractions cannot hide real comments', async () => {
  const names = ['Makefile', 'Dockerfile', 'a.conf', '.env'];
  const files = Object.fromEntries(names.map(name => [name, "NAME=Don't # TODO: fix\nTITLE=Can't\n# FIXME"]));
  files['run.sh'] = 'echo \\"hello\\" # TODO\necho don\\\'t\n# FIXME\necho \\# TODO';
  assertBlocked(await check(files), [
    ...names.flatMap(name => [[name, 1], [name, 3]]), ['run.sh', 1], ['run.sh', 3],
  ]);
});

test('properties comments start with a hash or exclamation after optional whitespace', async () => {
  const source = [
    'page=https://example.org/#TODO', 'title=hello ! FIXME', 'name=Don\'t # TODO: example',
    '  # TODO: change host', '\t! FIXME: change URL', '\\# TODO=literal key',
    'message=first\\', '  ! TODO: continued value', '# TODO: real',
  ].join('\n');
  assertBlocked(await check({ 'app.properties': source }), [4, 5, 9].map(n => ['app.properties', n]));
});

test('YAML distinguishes plain text, quoted strings, URL fragments and indented block scalars', async () => {
  const source = [
    'url: https://example.com/docs#TODO',
    "title: Rock 'n roll # TODO: retry",
    "title: a '70s hit", '# FIXME',
    'message: |', '  # TODO: example', '', '  more # FIXME: example',
    'next: >- # TODO: change wording', '  # TODO: example',
    'list:', '  - |2', '    # TODO: text', '  # TODO: update list',
    "name: 'real # TODO: string' # FIXME",
    'nested: ["# TODO", {text: "# FIXME"}]', '# TODO',
  ].join('\n');
  assertBlocked(await check({ 'example.yaml': source }), [2, 4, 9, 14, 15, 17].map(n => ['example.yaml', n]));
});

test('YAML punctuation in plain text and node properties preserve scalar boundaries', async () => {
  const source = [
    "title: Rock, 'n roll", '# TODO: fix',
    "title: Best of the 60s - '70s", '# TODO: fix',
    'message: &msg |', '  # TODO: example',
    'message: !!str >-', '  # TODO: example',
    'alias: &value !!str "text # TODO: example" # FIXME',
    '- message: !!str &msg |2-', '    # TODO: example', '  # TODO: outside',
    'title: line one', "  '70s and up", '# FIXME: next',
  ].join('\n');
  assertBlocked(await check({ 'a.yml': source }), [2, 4, 9, 12, 15].map(n => ['a.yml', n]));
});

test('JS carries division and regex context across newlines and block comments', async () => {
  const source = [
    'const ratio = total', '  / count; // TODO: guard zero',
    'const ratio2 = total /* comment */ / count; // FIXME',
    'const pattern =', '/* c */ /[\'"]/.test(value); // TODO: retry',
    'const other = /* c */ /[/*]/; // FIXME',
    'const text = "// TODO";',
  ].join('\n');
  assertBlocked(await check(source), [2, 3, 5, 6].map(line => ['source.js', line]));
});

test('Rust raw strings and nested comments preserve the outer comment and string boundaries', async () => {
  const source = [
    'let a = r"ends in \\"; // TODO',
    'let b = r##"quoted "# // TODO: text', '/* FIXME: raw */"##; // FIXME',
    'let c = br#" " // TODO: bytes "#;',
    '/* outer /* inner */ TODO: outer', '/* TODO: nested */', 'FIXME: still outer */',
    'let d = "TODO: text"; // FIXME',
  ].join('\n');
  assertBlocked(await check({ 'lib.rs': source }), [1, 3, 5, 6, 7, 8].map(n => ['lib.rs', n]));
});

test('quoted Lisp symbols, Go line boundaries and extensionless names respect their syntax', async () => {
  const names = ['a.el', 'a.clj', 'a.scm', 'a.lisp'];
  const files = Object.fromEntries(names.map(name => [name, "(use 'symbol) ; TODO: fix"]));
  files['main.go'] = 'x := "unfinished\n// FIXME';
  files['src/js'] = '# TODO: unknown syntax';
  files['.env.json'] = '# TODO: not a hash comment';
  assertBlocked(await check(files), [...names.map(name => [name, 1]), ['main.go', 2], ['src/js', 1]]);
});

test('JSX tags and rendered text are distinct from expression comments', async () => {
  const source = [
    'const el = <span>hello</span>; // TODO: fix',
    'const frag = <>hello</>; // FIXME: fix',
    '<div><span>hello</span> {/* TODO: fix */}</div>;',
    'const text = <div>// TODO: example</div>;',
    'const view = <Box', '  title="// FIXME: sample">',
    "  It's /* TODO: rendered */",
    '  {ok ? <Child value={{ text: "// FIXME" }} /> : <i>// TODO</i>}',
    '  {items.map(x => <b>{/* FIXME: real */ x}</b>)}',
    '</Box>; // TODO: after element',
  ].join('\n');
  for (const file of ['app.jsx', 'app.tsx']) {
    assertBlocked(await check({ [file]: source }), [1, 2, 3, 9, 10].map(n => [file, n]));
  }
});

test('TSX generic arrow parameters leave following code and JSX comments visible', async () => {
  const source = [
    'const identity = <T extends unknown>(x: T) => x; // TODO: fix',
    '// FIXME: later',
    'const component = <T,>(x: T) => <p>// TODO: text</p>; // FIXME',
    'const other = <const T extends {}>(x: T) => <p>{/* TODO */ x}</p>;',
    'const multiline = <T', '  extends unknown>(x: T) => x; // TODO: fix', '// FIXME: later',
  ].join('\n');
  assertBlocked(await check({ 'app.tsx': source }), [1, 2, 3, 4, 6, 7].map(n => ['app.tsx', n]));
});

test('TSX generic function signatures and typed JSX components have separate angle boundaries', async () => {
  const source = [
    'type Identity = <T>(x: T) => T;', '// TODO: fix',
    'interface Fn { <T>(x: T): T; } // FIXME: signature',
    'type Apply = <T>(cb: (v: T) => T) => T; // TODO: callback',
    'const a = <List<Item> items={xs} />; // FIXME: page',
    'const b = <List<Item>>// TODO: rendered</List>; // TODO: after',
    'const c = <List<Map<K, V>> items={xs}>/* TODO: text */</List>;',
    'const d = <span>(text) // TODO: example</span>;',
    'type Side = <T>(x: T, side: ")") => T;', '// FIXME: side',
    'type Wrapped = <T>(x: T /* ) */) /* comment */ => T;', '// TODO: wrapped',
  ].join('\n');
  assertBlocked(await check({ 'types.tsx': source }), [2, 3, 4, 5, 6, 10, 12].map(n => ['types.tsx', n]));
});

test('TSX rendered signatures and quoted generic arguments preserve JSX boundaries', async () => {
  const lines = [
    "const el = <span>(Note): It's fine</span>; // TODO: fix",
    'const note = <span>(Note): // TODO: rendered</span>;',
    'const code = <code>(x) => // TODO: rendered</code>;',
    'const route = <Route<`/users/${string}`> path="/users/1" />; // FIXME: route',
    "const text = <Box<'it\\'s'> />; // TODO: box",
    'const nested = <Box<`x${`y${string}`}`>>// TODO: rendered</Box>; // FIXME: real',
    'type Fn = <T>(x: T) => T;', '// TODO: type', 'const view = <T>(Note): // TODO: text</T>;',
  ];
  assertBlocked(await check({ 'app.tsx': lines.join('\n') }), [1, 4, 5, 6, 8].map(n => ['app.tsx', n]));
  const lookalikes = [
    'const card = <span>(Note): {"<span>"} It\'s fine</span>; // TODO: fix',
    'const tip = <span>(Note): {"<span>"} // TODO: rendered</span>;',
    'const code = <code>(x) => {/* <code> */} // TODO: rendered</code>;',
    'type Render = <T>(x: T) => T; // TODO: first',
    'const closingTag = "</T>"; // TODO: second',
    'type Identity = <U>(x: U) => U; /* </U> */ // FIXME: last',
    'const child = <Box>{<span>(Note): // TODO: text</span>}</Box>;',
    'const alt = ok ? render() : <span>(Note): // TODO: text</span>;',
    'type Factory = <T>() => T; // TODO: factory',
    'const fn: <T>() => T = create; // TODO: callback',
    'const name = "</T>"; // TODO: label',
    'function use(make: <T>() => T) {} // TODO: factory',
    'const time = <span>(10:30): // TODO: rendered</span>;',
    "const stamp = <span>(10:30): It's fine</span>; // TODO: fix",
    'interface Service { name: string; make: <T>() => T; } // TODO: fix',
    'const convert = (make: <T>() => T) => make(); // TODO: fix',
    'const wrapped = (ok ? value : <span>(Note): // TODO: example</span >);',
  ];
  assertBlocked(await check({ 'tags.tsx': lookalikes.join('\n') }),
    [1, 4, 5, 6, 9, 10, 11, 12, 14, 15, 16].map(n => ['tags.tsx', n]));
});

test('postfix assertions, ASI and generic constraints retain division and regex context', async () => {
  const lines = [
    'const percent = completed! / total; // TODO: guard zero',
    'const ok = !/["\']/.test(s); // FIXME: prefix',
    'const x = 1', 'function reset() {}', '/["\']/.test(s); // TODO: fix',
    'function register<T extends () => void>(fn: T) {}', '/[/*]/.test(s); // TODO: fix',
    'const sample = "TODO: example";',
    'const fn =', 'function <T extends (x: number) => void>() {} / count; // TODO: fix',
  ];
  for (const file of ['app.ts', 'app.tsx']) {
    assertBlocked(await check({ [file]: lines.join('\n') }), [1, 2, 5, 7, 10].map(n => [file, n]));
  }
});

test('class declarations admit regexes and object property names do not leak declaration state', async () => {
  const lines = [
    'class Matcher {}', '/["\']/.test(value); // TODO: retry',
    'export default class Other extends Matcher {}', '/[/*]/.test(value); // FIXME: test',
    'const example = "TODO: text";',
    'const ratio = class {} / count; // TODO: zero',
    'const map = { function: { name: "get" } };', 'if (ok) /["\']/.test(s); // FIXME: condition',
    'const obj = { function: 0 };', 'if (x < y) /["\']/.test(s); // TODO: compare',
  ];
  for (const file of ['code.js', 'code.ts']) {
    assertBlocked(await check({ [file]: lines.join('\n') }), [2, 4, 6, 8, 10].map(n => [file, n]));
  }
  assertBlocked(await check({ 'code.ts': 'class Impl<T> implements A, B {} /["\']/.test(s); // TODO: fix' }),
    [['code.ts', 1]]);
});

test('TSX type keywords and generic trivia stay local to the declaration', async () => {
  const lines = [
    'const fields = {', '  type: <span>(Note): // TODO: rendered</span>,',
    '  interface: <code>(x) => // TODO: rendered</code>,', '}; // FIXME: real',
    'type Alias = string', 'render(<span>(Note): // TODO: rendered</span>); // TODO: after',
    'const id = <T /* note */ extends string>(t: T) => t; // TODO: generic',
    'const other = <T /* FIXME: real */,>(t: T) => t; // TODO: after',
    'type Fn = <T /* note */> /* note */ (x: T) => T;', '// FIXME: later',
  ];
  assertBlocked(await check({ 'a.tsx': lines.join('\n') }), [4, 6, 7, 8, 8, 10].map(n => ['a.tsx', n]));
  for (const type of ['void', 'Promise<void>']) {
    const alias = `type Alias = ${type}\n`;
    assertBlocked(await check({ 'a.ts': alias + 'class C {}\n/["\']/.test(s); // TODO: real' }), [['a.ts', 3]]);
    const view = await check({ 'a.tsx': alias + 'render(<span>(Note): // TODO: rendered</span>); // FIXME: real' });
    assertBlocked(view, [['a.tsx', 2]]);
    assert.match(view.findings[0].message, /FIXME/);
  }
});

test('JSX opening tag comments stop before attribute values and rendered text', async () => {
  const source = [
    'const view = <Button', "  // don't remove > this", '  // TODO: remove prop',
    '  /* > FIXME: update', "     don't remove */", '  title="// TODO: label" disabled',
    '/>; // TODO: after tag', 'const b = <Box /* TODO: fix */>// FIXME: example</Box>;',
  ].join('\n');
  for (const path of ['app.jsx', 'app.tsx']) {
    assertBlocked(await check({ [path]: source }), [3, 4, 7, 8].map(n => [path, n]));
  }
});

test('JS statement blocks permit a regex while expression braces retain division', async () => {
  const source = [
    'if (enabled) {} /[\'"]/.test(s); // TODO: fix',
    'if (enabled) {} /[/*]/.test(s);', 'const sample = "TODO: example";',
    'function reset() {}', '/["\']/.test(s); // FIXME: reset',
    'const ratio = {} / count; // TODO: zero',
    'const value = function () {} / count; // FIXME: zero',
    'if (a) { if (b) {} } /* note */ /["\']/.test(s); // TODO: retry',
    'for await (const item of items) /["\']/.test(item); // FIXME: item',
    'switch (value) {} /["\']/.test(s); // TODO: fix',
    'try {} catch {} /["\']/.test(s); // FIXME: fix',
    'const x = async function () {} / count; // TODO: zero',
    'switch (value) {} /[/*]/.test(s);', 'const sample2 = "TODO: example";',
  ].join('\n');
  assertBlocked(await check(source), [1, 5, 6, 7, 8, 9, 10, 11, 12].map(n => ['source.js', n]));
  const typed = 'function reset(): void {}\n/["\']/.test(s); // TODO: fix';
  assertBlocked(await check({ 'app.ts': typed }), [['app.ts', 2]]);
});

test('optional calls and index expressions allow regex and JSX operands', async () => {
  const source = [
    'fn?.(/["\']/.test(s)); // TODO: fix',
    'arr?.[/["\']/.test(s) ? 0 : 1]; // TODO: fix',
    'render?.(<Box>hello</Box>); // TODO: fix',
    'render?.(<Box>// FIXME: rendered</Box>);',
    'const ratio = obj?.return / count; // FIXME: zero',
  ].join('\n');
  assertBlocked(await check({ 'index.tsx': source }), [1, 2, 3, 5].map(n => ['index.tsx', n]));
});

test('component script language selects JSX and TSX without leaking into markup', async () => {
  for (const [file, lang] of [['app.vue', '"tsx"'], ['app.svelte', 'jsx']]) {
    const source = [
      `<script lang=${lang}>`, 'const item = <b>// TODO: example</b>;',
      'render?.(<Box>text</Box>); // FIXME: retry', '</script>',
      '<p>// TODO: text</p><!-- TODO: markup -->',
    ].join('\n');
    assertBlocked(await check({ [file]: source }), [[file, 3], [file, 5]]);
  }
});

test('JS regexes after control heads and keywords differ from division after properties and calls', async () => {
  const prefixes = ['if (ok)', 'if (fn(x))', 'while (ready)', 'for (;;)', 'with (scope)', 'export default',
    'if (x) a(); else', 'do', 'x in', 'x instanceof', 'for (const item of'];
  const lines = prefixes.map(prefix => `${prefix} /['"]/.test(s); // TODO: retry`);
  for (const operand of ['obj.return', 'obj?.default', 'obj.of', 'obj.if(x)', 'fn(ok)']) {
    lines.push(`const ratio = ${operand} / count; // FIXME: zero`);
  }
  assertBlocked(await check(lines.join('\n')), lines.map((_, i) => ['source.js', i + 1]));
  assert.deepEqual(await check('if (x) /[/*] TODO:/.test(s);\nconst x = "TODO: example";'), pass);
});

test('shell heredocs ignore payloads and resume after each exact delimiter', async () => {
  const lines = [
    "cat <<'END' # TODO: real", "Don't panic", '# TODO: sample', 'END',
    'cat <<A <<-"B"', '# TODO: first', 'A', '\t# FIXME: second', '\tB',
    'cat <<\\STOP', '# TODO: sample', 'STOP', '# FIXME: after data',
    'cat <<< "# TODO: text"', '# TODO: after here-string',
    'echo "<<EOF"', '# TODO: after quoted operator',
  ];
  assertBlocked(await check({ 'script.sh': lines.join('\n') }), [1, 13, 15, 17].map(n => ['script.sh', n]));
  assert.deepEqual(await check({ 'script.sh': lines.join('\n') }, {
    scope: 'diff', changes: [{ path: 'script.sh', status: 'modified', addedLines: [3, 6, 8, 11] }],
  }), pass);
});

test('heredoc delimiters concatenate quoted and unquoted word segments', async () => {
  for (const delimiter of ['E"OF"', "'E'OF", 'E\\OF', 'E"O"\\F', "$'EOF'", "E$'\\x4f'F"]) {
    const source = `cat <<${delimiter}\n# TODO: fixture\nEOF\n# FIXME: fix`;
    assertBlocked(await check({ 'run.sh': source }), [['run.sh', 4]]);
  }
});

test('shell ANSI-C quotes interpret escapes only after an unescaped dollar', async () => {
  const source = ["echo $'it\\'s fine' # TODO: fix", "sep=$'\\''", '# TODO: fix',
    "echo \\$'abc\\' # FIXME: fix", "echo $'example # TODO: inside'"].join('\n');
  assertBlocked(await check({ 'test.bash': source }), [1, 3, 4].map(n => ['test.bash', n]));
});

test('shell command substitutions have their own quoting and escaped separators remain in words', async () => {
  const lines = [
    'value="$(echo start', '# TODO: fix', 'echo "$(echo inner', '# FIXME: nested', ')"',
    'echo "# TODO: text"', ') # TODO: quoted" # TODO: real',
    'echo foo\\ # TODO: part of the word', 'echo foo\\  # FIXME: separate word',
    'echo "\\$(not-a-command # TODO: text)"', "echo '$(echo # TODO: text)'",
    'echo "$(echo $(pwd)) # FIXME: quoted" # TODO: outside',
    'echo $(pwd)# TODO: part of the word',
  ];
  assertBlocked(await check({ 'run.sh': lines.join('\n') }), [2, 4, 7, 9, 12].map(n => ['run.sh', n]));
});

test('shell case patterns and nested arithmetic keep their enclosing substitution open', async () => {
  const lines = [
    'out="$(case "$env" in', '  prod) echo esac ;; # TODO: deploy',
    '  (dev) echo no ;;', '  *) echo default ;;', 'esac', '# FIXME: before close',
    ') # TODO: quoted" # TODO: real',
    'echo "$(if (( (a + (b)) << 1 )); then', '# TODO: check', 'fi',
    'n=$(( ((1 + 2)) ))', '# FIXME: after arithmetic', ') # TODO: quoted"',
    'echo "$(( ((1 + 2)) )) # TODO: text" # TODO: actual',
    'echo "$(echo case) # TODO: text"',
  ];
  assertBlocked(await check({ 'run.sh': lines.join('\n') }), [2, 6, 7, 9, 12, 14].map(n => ['run.sh', n]));
});

test('shell case endings and nested extended globs preserve quoted command substitution', async () => {
  for (const command of [
    'case "$v" in prod) esac',
    'case "$v" in prod) run ;& dev) next ;; esac',
    '{ case "$v" in prod) run ;; esac; }',
    'case "$v" in @(dev|staging)) run ;; esac',
    'case "$v" in @(@(dev|qa)|staging)) run ;; esac',
  ]) {
    const source = ['v="$(' + command, '# TODO: inside', ') # FIXME: quoted" # TODO: after'].join('\n');
    assertBlocked(await check({ 'run.sh': source }), [['run.sh', 2], ['run.sh', 3]]);
  }
});

test('C++ digit separators are numeric while character and string literals remain quoted', async () => {
  const source = [
    "auto timeout = 1'000; // TODO: make configurable",
    "auto mask = 0xff'ff; // FIXME: mask",
    "auto limit = 1'000'000; /* TODO: tune */",
    "char c = 'a'; auto s = \"// TODO: example\";",
    "auto c = u8'a'; // FIXME: after literal",
    "auto bits = 0b1010'0001; // TODO: mask",
    "auto scale = 1e1'0; // TODO: tune",
    "auto fraction = 0xff.a'bp5; // FIXME: round",
  ].join('\n');
  assertBlocked(await check({ 'numbers.cpp': source }), [1, 2, 3, 5, 6, 7, 8].map(n => ['numbers.cpp', n]));
});

test('Lua long strings and comments use the exact matching bracket width', async () => {
  const source = [
    'local example = [[-- TODO: sample]]',
    'local sample = [=[', '-- FIXME: fixture ]]', ']=] -- TODO: after',
    '--[=[ comment', 'TODO: inside ]]', 'FIXME: still inside', ']=] local text = "-- TODO: fixture"',
    '--[[ TODO: first ]] local more = [[-- FIXME: sample]] -- TODO: second',
    'local x = [==[-- TODO: fixture]==] -- FIXME: end',
  ].join('\n');
  assertBlocked(await check({ 'lib.lua': source }), [4, 6, 7, 9, 9, 10].map(n => ['lib.lua', n]));
});

test('Haskell nested block comments preserve the outer scope and ignore quoted delimiters', async () => {
  const source = [
    's = "{- TODO: fixture -}"', '{- outer', '{- FIXME: nested -}', 'TODO: still outer',
    '-} x = "-- TODO: fixture" -- TODO: after',
    '{- TODO: inline -} {- FIXME: next -}',
  ].join('\n');
  assertBlocked(await check({ 'lib.hs': source }), [3, 4, 5, 6, 6].map(n => ['lib.hs', n]));
});

test('markup comparisons and component CSS dialects preserve comment boundaries', async () => {
  const source = [
    '{#if count < 10}', "  It's low", '  <!-- TODO: fix -->', '{/if}',
    '<style lang="scss">// FIXME: scss</style>', "<style scoped lang='less'>// FIXME: less</style>",
    '<style lang=SCSS>// TODO: unquoted</style>', '<style lang=css>// TODO: text</style>',
    '<style data-lang="scss">// TODO: text</style>', '<style>/* FIXME: CSS */</style>',
    '<style title="use lang=css here" lang="scss">// TODO: fix</style>',
    '<style title="use lang=scss here">// TODO: fixture</style>',
  ].join('\n');
  for (const file of ['example.vue', 'example.svelte', 'example.html']) {
    const expected = file.endsWith('.html') ? [3] : [3, 5, 6, 7, 10, 11];
    assertBlocked(await check({ [file]: source }), expected.map(line => [file, line]));
  }
});

test('YAML flow anchors and document markers do not consume subsequent scalar boundaries', async () => {
  const source = [
    'a: [&x]', 'message: |', '  # TODO: sample', '# TODO: after scalar',
    '--- |', '  # FIXME: sample', '--- "foo # TODO"', "--- 'bar # FIXME' # TODO: real",
    '---key: value # FIXME: real', '---', 'next: !<tag:example.org,2025:x> >-', '  # FIXME: text',
  ].join('\n');
  assertBlocked(await check({ 'data.yaml': source }), [4, 8, 9].map(n => ['data.yaml', n]));
});

test('Java and Kotlin text blocks and C++ raw strings ignore apparent comments', async () => {
  const files = {};
  for (const file of ['Main.java', 'Main.kt', 'script.kts']) {
    files[file] = 'val x = """\n// TODO: text\n/* FIXME: text */\n"""; // TODO: real';
  }
  files['a.cpp'] = 'const auto x = R"tag(\n" // TODO: text\n)" /* FIXME */\n)tag"; // FIXME: real';
  files['a.hpp'] = 'auto y = u8R"(" // TODO: text\n)"; /* TODO: real */';
  assertBlocked(await check(files), Object.keys(files).map(file => [file, file === 'a.hpp' ? 2 : 4]));
});

test('language-specific nested blocks, operators and multiline literals retain real comments', async () => {
  const files = {
    'library.hs': 'x = a /* b\ns = "TODO: example"\n-- TODO: after',
    'library.lua': 'x = 1 /* TODO: not a comment */\n-- TODO: after',
    'query.sql': 'SELECT 1 /* TODO: SQL */',
    'main.kt': '/* outer /* inner */ TODO: outer */ val s = "TODO: text"',
    'main.swift': '/* outer /* inner */ FIXME: outer */\nlet s = """\n// TODO: text\n""" // TODO: after',
    'main.cs': 'var s = """\n// TODO: text\n"""; // TODO: after\nvar t = """"\n""" // FIXME: text\n""""; // FIXME: after',
  };
  assertBlocked(await check(files), [['library.hs', 3], ['library.lua', 2], ['query.sql', 1],
    ['main.kt', 1], ['main.swift', 1], ['main.swift', 4], ['main.cs', 3], ['main.cs', 6]]);
});

test('comment-enabled JSON configs and unknown-file globs use separate comment boundaries', async () => {
  const names = ['tsconfig.json', 'src/tsconfig.app.json', 'jsconfig.test.json',
    '.vscode/settings.json', 'src/.devcontainer/devcontainer.json', 'a.jsonc'];
  const files = Object.fromEntries(names.map(name => [name, '{"a":"// TODO: text"} // TODO: config\n/* FIXME */']));
  files['data.json'] = '// TODO: ignore';
  files['.gitignore'] = 'dist/*\nTODO.txt\n# TODO: fix\n/*\nTODO.txt\nfoo#TODO';
  files['example.rst'] = 'path/*\nTODO.txt\nnote /* TODO: real */';
  assertBlocked(await check(files), [...names.flatMap(name => [[name, 1], [name, 2]]),
    ['.gitignore', 3], ['example.rst', 3]]);
});

test('Swift raw delimiters and C# verbatim quotes protect examples and release trailing comments', async () => {
  const swift = [
    'let s = #"say " // TODO: example"# // TODO: actual',
    'let two = ##"x "# // FIXME: text"## // FIXME: actual',
    'let block = #"""', '""" // TODO: text', '// TODO: text', '"""# // TODO: after',
    'let plain = "// FIXME: example"',
    'let escaped = #"say \\#"# // TODO: example"#',
    'let message = ##"say \\##"## // TODO: example"## // FIXME: real',
    'let quote = #"""# // TODO: real',
    'let pair = ##""""## // FIXME: real',
  ];
  assertBlocked(await check({ 'a.swift': swift.join('\n') }), [1, 2, 6, 9, 10, 11].map(n => ['a.swift', n]));
  const cs = [
    'var a = @"""hello"; // TODO: actual', 'var b = @"one ""two""',
    '// TODO: example', 'end"; // FIXME: after',
    'var c = $@"{n}', '// TODO: text', 'end"; // TODO: after',
    'var d = @$"path\\', '/* FIXME: example */', 'end"; // TODO: after',
    'var raw = """', '// TODO: text', '"""; // FIXME: raw',
  ];
  assertBlocked(await check({ 'a.cs': cs.join('\n') }), [1, 4, 7, 10, 13].map(n => ['a.cs', n]));
});

test('known extensions override filename conventions and unknown syntax preserves URLs', async () => {
  const files = {
    '.env.ini': '# TODO: ignored\n; FIXME: real',
    'Dockerfile.xml': '# TODO: ignored\n<!-- TODO: real -->',
    'README.rst': 'See https://example.org/TODO for details.\nfoo#TODO\nx--FIXME\nnote // TODO\nnote # TODO\nnote -- FIXME',
  };
  assertBlocked(await check(files), [['.env.ini', 2], ['Dockerfile.xml', 2],
    ['README.rst', 4], ['README.rst', 5], ['README.rst', 6]]);
});

test('foreign comment syntax alone cannot produce findings in known languages', async () => {
  const files = {};
  for (const ext of ['js', 'ts', 'c', 'java', 'go', 'rs', 'swift', 'kt', 'cs']) {
    files['code.' + ext] = '# TODO: note\n-- FIXME: task\n; TODO: example';
  }
  for (const ext of ['py', 'sh', 'toml', 'yaml']) files['sample.' + ext] = 'x // TODO: floor\n/* FIXME */\n-- TODO';
  for (const ext of ['sql', 'lua', 'hs']) files['sample.' + ext] = 'x // TODO: text\n# FIXME\n; TODO';
  for (const ext of ['html', 'svg', 'xml']) files['sample.' + ext] = '<p>// TODO</p>\n# FIXME\n/* TODO */';
  assert.deepEqual(await check(files), pass);
});

test('operators and regular expressions do not turn code or quoted fixtures into comments', async () => {
  const source = [
    'while (i-- > 0) log("// TODO: example");',
    '; (function () { return "// TODO: example" })();',
    '; console.log("// TODO: example");',
    'const re = /[/*]/;',
    'const sample = "TODO: example";',
    'const pattern = /# FIXME: example/;',
  ].join('\n');
  assert.deepEqual(await check(source), pass);
  assertBlocked(await check(`const quote = /["']/; // TODO: fix`), [['source.js', 1]]);
});

test('JS regex expression contexts and nested template substitutions preserve comment state', async () => {
  const prefixes = ['s =>', 'return', '[', '{', '?', ';', '&&', '||', '(', '=', ':', ',', '!'];
  const lines = prefixes.map(prefix => `${prefix} /['"]/.test(s); // FIXME: retry`);
  assertBlocked(await check(lines.join('\n')), lines.map((_, i) => ['source.js', i + 1]));
  assert.deepEqual(await check('s => /# TODO:/.test(s)'), pass);
  const source = [
    'const a = `// TODO: fixture ${', '  // TODO: retry',
    '  { value: `nested ${', '    /* FIXME */ 4', '  } // TODO: text` }',
    '} // TODO: fixture`; // FIXME: later',
  ].join('\n');
  assertBlocked(await check({ 'app.ts': source }), [['app.ts', 2], ['app.ts', 4], ['app.ts', 6]]);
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

test('external repositories preserve upstream conventions except configured tracker diffs', async () => {
  const options = { activeMode: 'external', tracker };
  const diff = { ...options, scope: 'diff', changes: [{ path: 'source.js', status: 'modified', addedLines: [2] }] };
  assert.deepEqual(await check('// TODO', options), pass);
  assert.deepEqual(await check('// TODO\n// FIXME', { ...diff, tracker: null }), pass);
  assertBlocked(await check('// TODO\n// FIXME(#1): retry', diff), [['source.js', 2]]);
  assert.equal((await check('// TODO\n// FIXME(ENG-1): retry', diff)).status, 'unverified');
});

test('configured external diffs accept upstream key styles with exact keys and a condition', async () => {
  const options = {
    activeMode: 'external', tracker, scope: 'diff',
    changes: [{ path: 'source.js', status: 'added', addedLines: null }],
  };
  const styles = ['TODO[ENG-123]: retry', 'FIXME OPS-5: retry', 'TODO(ENG-1): retry', 'TODO: [OPS-8] fix'];
  const result = await check(styles.map(s => '// ' + s).join('\n'), options);
  assert.equal(result.status, 'unverified');
  assert.deepEqual(result.findings.map(f => f.message.split(' ').at(-1)), ['ENG-123', 'OPS-5', 'ENG-1', 'OPS-8']);
  const mixed = await check('// TODO FIXME ENG-2: retry', options);
  assert.deepEqual(mixed.findings.map(f => f.severity), ['block', 'warn']);
  for (const [keySeparator, key] of [['', 'OPS5'], ['#', 'OPS#5']]) {
    const custom = await check(`// FIXME ${key}: retry`, { ...options, tracker: { ...tracker, keySeparator } });
    assert.equal(custom.status, 'unverified');
  }
  const bad = ['TODO[ENG-123]:', 'TODO ENG-123: ---', 'TODO[eng-2]: fix', 'TODO ENG-0: fix',
    'TODO[#3]: fix', 'TODO OTHER-1: fix', 'TODO[ENG-1x]: fix', 'TODO ENG-1x: fix', 'FIXME later'];
  assertBlocked(await check(bad.map(s => '// ' + s).join('\n'), options), bad.map((_, i) => ['source.js', i + 1]));
  assertBlocked(await check('// TODO[ENG-123]: retry\n// FIXME OPS-5: retry', { tracker }),
    [['source.js', 1], ['source.js', 2]]);
});

test('external markers accept literal keys throughout their own remaining condition', async () => {
  const options = {
    activeMode: 'external', tracker, scope: 'diff',
    changes: [{ path: 'source.js', status: 'added', addedLines: null }],
  };
  const valid = ['TODO: retry on error (ENG-123)', 'FIXME investigate OPS-22 before merge',
    'TODO(team): retry [ENG-5].', 'FIXME: when ready, see ENG-42.'];
  const result = await check(valid.map(s => '// ' + s).join('\n'), options);
  assert.equal(result.status, 'unverified');
  assert.deepEqual(result.findings.map(f => f.message.split(' ').at(-1)), ['ENG-123', 'OPS-22', 'ENG-5', 'ENG-42']);
  for (const [keySeparator, key] of [['', 'OPS5'], ['#', 'OPS#5'], ['.', 'OPS.5']]) {
    const custom = await check(`// FIXME: retry (${key})`, { ...options, tracker: { ...tracker, keySeparator } });
    assert.equal(custom.status, 'unverified');
  }
  const bad = ['TODO: retry (XENG-1)', 'TODO: fix ENG-01', 'FIXME: retry (ENG-1x)', 'TODO: fix eng-123',
    'TODO: (ENG-1).', 'TODO: retry #123', 'FIXME: remove OPS-2_foo', 'TODO: retry (ENG-1.5)'];
  assertBlocked(await check(bad.map(s => '// ' + s).join('\n'), options), bad.map((_, i) => ['source.js', i + 1]));
  const mixed = await check('// TODO: retry FIXME: clear cache (ENG-3)', options);
  assert.deepEqual(mixed.findings.map(f => f.severity), ['block', 'warn']);
  const names = await check('// TODO: retry (TODO-1) FIXME[FIXME-2]: fix', {
    ...options, tracker: { ...tracker, keyPrefixes: ['TODO', 'FIXME'] },
  });
  assert.equal(names.status, 'unverified');
  assert.deepEqual(names.findings.map(f => f.message.split(' ').at(-1)), ['TODO-1', 'FIXME-2']);
  assertBlocked(await check('// TODO: retry (ENG-1)', { tracker }), [['source.js', 1]]);
});

test('external diffs apply anchored patterns to complete upstream keys and preserve marker boundaries', async () => {
  const options = {
    activeMode: 'external', scope: 'diff', changes: [{ path: 'source.js', status: 'added', addedLines: null }],
    tracker: { name: 'Requests', keyPattern: '^REQ/2026/[0-9]+$|^sc-[0-9]+$' },
  };
  const result = await check([
    '// TODO(REQ/2026/1): retry', '// FIXME[sc-2]: fix', '// TODO: retry sc-3. FIXME REQ/2026/4: fix',
  ].join('\n'), options);
  assert.equal(result.status, 'unverified');
  assert.deepEqual(result.findings.map(f => f.message.split(' ').at(-1)), ['REQ/2026/1', 'sc-2', 'sc-3', 'REQ/2026/4']);
  const bad = ['TODO: retry (REQ/2026/1x)', 'FIXME xsc-2: retry', 'TODO[sc-1]:', 'FIXME sc-1.5: retry'];
  assertBlocked(await check(bad.map(line => '// ' + line).join('\n'), options),
    bad.map((_, i) => ['source.js', i + 1]));
  assertBlocked(await check('// TODO(sc-1): sc-2', options), [['source.js', 1]]);
  const names = { ...options, tracker: { name: 'Team', keyPattern: '^TODO-[0-9]+$' } };
  const multiple = await check('// TODO(TODO-1): fix TODO-2 if needed', names);
  assert.equal(multiple.status, 'unverified');
  assert.deepEqual(multiple.findings.map(f => f.message.split(' ').at(-1)), ['TODO-1']);
  const permissive = { ...options, tracker: { name: 'Custom', keyPattern: '.+' } };
  assert.equal((await check('// TODO(REQ/5): retry', permissive)).status, 'unverified');
  assertBlocked(await check('// TODO(REQ/5):', permissive), [['source.js', 1]]);
  const restricted = { ...options, tracker: { ...options.tracker, keyPrefixes: ['REQ'] } };
  assertBlocked(await check('// TODO(sc-1): retry', restricted), [['source.js', 1]]);
});

test('external patterns find keys within upstream groups and prefer complete marker-shaped keys', async () => {
  const options = {
    activeMode: 'external', scope: 'diff', changes: [{ path: 'source.js', status: 'added', addedLines: null }],
    tracker: { name: 'Team', keyPattern: '^ENG-[0-9]+$' },
  };
  const styles = ['TODO(alice, ENG-123): retry', 'TODO: retry (see ENG-42)', 'TODO: retry (ENG-1, ENG-2)',
    'TODO: [see ENG-1] retry', '(TODO: retry ENG-1)', 'TODO:ENG-2 retry', 'TODO(alice,ENG-3): retry'];
  const source = styles.map(text => '// ' + text).join('\n');
  assert.deepEqual(await check(source, options), await check(source, { ...options, tracker }));
  for (const name of ['TODO', 'FIXME']) {
    const selective = externalDiff(`^${name}:[0-9]+$`);
    const result = await check(`// FIXME(${name}:123): retry`, selective);
    assert.equal(result.status, 'unverified');
    assert.deepEqual(result.findings.map(f => f.message.split(' ').at(-1)), [`${name}:123`]);
    assertBlocked(await check(`// FIXME ${name}:123: retry`, selective), [['source.js', 1], ['source.js', 1]]);
  }
});

test('broad external patterns preserve markers, punctuation and remaining conditions', async () => {
  for (const keyPattern of ['.*', '.+']) {
    const options = {
      activeMode: 'external', scope: 'diff', changes: [{ path: 'source.js', status: 'added', addedLines: null }],
      tracker: { name: 'Any', keyPattern },
    };
    const bad = ['[TODO]', '(FIXME)', 'FIXME(): retry', 'TODO(!): retry', 'TODO(ENG-1):'];
    assertBlocked(await check(bad.map(text => '// ' + text).join('\n'), options),
      bad.map((_, i) => ['source.js', i + 1]));
    const mixed = await check('// TODO(ENG-1): retry [FIXME]', options);
    assert.deepEqual(mixed.findings.map(f => f.severity), ['warn', 'block']);
    for (const condition of ['fix_bug', 'retry-backoff', 'v2', '(later)', 'retry.']) {
      const result = await check(`// TODO(ENG-1): ${condition}`, options);
      assert.equal(result.status, 'unverified', condition);
      assert.match(result.findings[0].message, /ENG-1$/);
    }
  }
});

function externalDiff(keyPattern, paths = ['source.js']) {
  return {
    activeMode: 'external', scope: 'diff', tracker: { name: 'Team', keyPattern },
    changes: paths.map(path => ({ path, status: 'added', addedLines: null })),
  };
}

test('glued comment prefixes and punctuation cannot hide external markers', async () => {
  const files = {
    'source.py': '#TODO\n#TODO: fix', 'source.go': '//TODO\n///TODO\n//!FIXME',
    'source.sql': '--TODO', 'source.ini': ';TODO', 'source.java': '/**\n *TODO: fix\n */',
    'source.js': '// TODO：\n// FIXME…\n// **TODO**\n// @TODO: fix\n// TODO/FIXME: fix',
  };
  const locations = Object.entries(files).flatMap(([file, source]) => source.split('\n').flatMap((line, i) =>
    [...line.matchAll(/TODO|FIXME/g)].map(() => [file, i + 1])));
  for (const pattern of ['^#[A-Z]+$', '.+', '.*', '^\\S{5,}$', '^.{5,}$']) {
    assertBlocked(await check(files, externalDiff(pattern, Object.keys(files))), locations);
  }
});

test('exclamation comment openers preserve glued markers and allow separate references', async () => {
  const files = {
    'source.js': '//!TODO-123\n/*!TODO-123 */', 'source.ts': '//!TODO-123',
    'source.rs': '/*!TODO-123 */', 'source.properties': '!TODO-123\n  !TODO-123\n!!TODO-123',
  };
  const pattern = '^TODO-[0-9]+$';
  const result = await check(files, externalDiff(pattern, Object.keys(files)));
  assertBlocked(result, Object.entries(files).flatMap(([file, text]) => text.split('\n').map((_, i) => [file, i + 1])));
  assert.deepEqual(await check('//! TODO-123\n// Done!TODO-123', externalDiff(pattern)), pass);
});

test('decorators and comment openers cannot become part of a marker-shaped key', async () => {
  const files = {
    'source.js': '///TODO:123\n//!FIXME:ENG-2\n//TODO-123\n/**\n *TODO:123\n */',
    'source.py': '#TODO:123\n#TODO-123', 'source.go': '//TODO-123\n///TODO:123\n//!FIXME:ENG-2',
    'source.sql': '--FIXME:123', 'source.ini': ';TODO-123',
    'source.lisp': ';;TODO-123\n;;;TODO-123', 'source.xyz': '  ;TODO-123',
  };
  const locations = Object.entries(files).flatMap(([path, text]) => text.split('\n').flatMap((line, i) =>
    /TODO|FIXME/.test(line) ? [[path, i + 1]] : []));
  for (const pattern of ['^.*(?:TODO|FIXME)[:-](?:ENG-)?[0-9]+$', '^TODO-[0-9]+$', '^\\S+[-:]\\S+$']) {
    assertBlocked(await check(files, externalDiff(pattern, Object.keys(files))), locations);
  }
  const lines = ['@TODO:123', '@TODO-123', '**TODO:ENG-5**', 'note:TODO:123', 'ENG-1:FIXME:fix',
    'retry,TODO:fix-1', 'done;FIXME:step-2', '(note:TODO:123)', '(see,TODO:123)', '(TODO:ENG-1)',
    '(@TODO-123)', 'note@TODO-123', 'note//TODO-123', '--FIXME-123', '//TODO-123', '#TODO-123',
    '*TODO-123', 'note--TODO-123', 'note..TODO-123'];
  for (const pattern of ['^.*(?:TODO|FIXME)[:-].+$', '^\\S+[-:]\\S+$', '^.*TODO[:-][0-9]+$']) {
    assertBlocked(await check(lines.map(line => '// ' + line).join('\n'), externalDiff(pattern)),
      lines.map((_, i) => ['source.js', i + 1]));
  }
});

test('decorated and colon-glued markers survive even when the entire token is a valid key', async () => {
  const lines = ['@TODO:fix', '@TODO:ENG-1', '**TODO:fix**', 'TODO/FIXME:fix', 'TODO/FIXME:ENG-1',
    '(TODO:fix)', '[TODO:fix]', 'TODO：fix', 'TODO：ENG-1', 'FIXME…', 'TODO:fix', 'TODO:ENG-1',
    'TODO。修复1', 'TODO！修复1', 'TODO？修复1', 'TODO…ENG-1', 'TODO!ENG-1', 'TODO?ENG-1'];
  const locations = lines.flatMap((line, i) => [...line.matchAll(/TODO|FIXME/g)].map(() => ['source.js', i + 1]));
  for (const pattern of ['.+', '.*', '^\\S+$', '^\\S{5,}$', '^.{5,}$', '^.*(?:TODO|FIXME).+$']) {
    const options = externalDiff(pattern);
    assertBlocked(await check(lines.map(line => '// ' + line).join('\n'), options), locations);
    for (const second of ['@FIXME:ENG-2', 'TODO:fix']) {
      const mixed = await check('// TODO(ENG-1): retry ' + second, options);
      assert.equal(mixed.findings.length, 2);
      assert.equal(mixed.findings[1].severity, 'block');
      assert.match(mixed.findings[1].message, second.includes('FIXME') ? /^FIXME/ : /^TODO/);
    }
  }
});

test('selective marker-word keys require a genuine slot or a standalone key token', async () => {
  const options = externalDiff('^(?:TODO|FIXME)[_:#-][0-9]+$');
  for (const [text, ref] of [
    ['FIXME(TODO-123): retry', 'TODO-123'], ['TODO(TODO:123): retry', 'TODO:123'],
    ['FIXME[TODO:123]: retry', 'TODO:123'], ['TODO: fix TODO-123', 'TODO-123'],
    ['TODO: fix TODO_123', 'TODO_123'], ['TODO: fix FIXME#42', 'FIXME#42'],
  ]) {
    const result = await check('// ' + text, options);
    assert.equal(result.status, 'unverified', text);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), [ref]);
  }
  for (const prefix of ['#', '@', '*', '/', '(']) {
    assertBlocked(await check('// ' + prefix + 'TODO-123', options), [['source.js', 1]]);
  }
  const combined = externalDiff('.+');
  combined.tracker.keyPrefixes = ['TODO'];
  const prefixed = await check('// FIXME retry TODO-123', combined);
  assert.deepEqual(prefixed.findings.map(f => f.message.split(' for ').at(-1)), ['TODO-123']);
  const embedded = await check('// FIXME(REQ/TODO-123): retry', externalDiff('^REQ/TODO-[0-9]+$'));
  assert.deepEqual(embedded.findings.map(f => f.message.split(' for ').at(-1)), ['REQ/TODO-123']);
  assertBlocked(await check('// TODO-!!!', externalDiff('^.{6,}$')), [['source.js', 1]]);
});

test('external keys discard trailing prose punctuation unless the pattern requires it', async () => {
  for (const pattern of ['^\\S+$', '.+', '.*', '^\\S{5,}$']) {
    const result = await check('// TODO ENG-1: retry\n// TODO(ENG-1,): retry', externalDiff(pattern));
    assert.equal(result.status, 'unverified', pattern);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), ['ENG-1', 'ENG-1']);
  }
  const required = await check('// TODO ENG-1: retry\n// TODO(ENG-2,): retry', externalDiff('^ENG-[0-9]+[:,]$'));
  assert.deepEqual(required.findings.map(f => f.message.split(' for ').at(-1)), ['ENG-1:', 'ENG-2,']);
});

test('trailing punctuation cannot pad a short key or promote the following prose', async () => {
  for (const [min, text] of [
    [6, 'TODO ENG-1: retry'], [6, 'TODO(ENG-1,): retry'],
    [4, 'TODO fix: retry'], [4, 'TODO(fix!): retry'],
    [6, 'TODO ENG-1: fix timeout'], [4, 'TODO fix: on retry'],
    [6, 'TODO, ENG-1: fix timeout'],
  ]) {
    const result = await check('// ' + text, externalDiff('^\\S{' + min + ',}$'));
    assertBlocked(result, [['source.js', 1]]);
    assert.match(result.findings[0].message, /requires a valid Issue reference/, text);
  }
  for (const [pattern, text] of [
    ['^[A-Z0-9:-]{6,}$', 'TODO ENG-1: retry'], ['^[A-Z0-9,-]{6,}$', 'TODO(ENG-1,): retry'],
    ['^[0-9:]{6,}$', 'TODO 12345: retry'],
    ['^[A-Z0-9:-]{6,}$', 'TODO，ENG-1: RETRY-LATER'],
  ]) {
    const result = await check('// ' + text, externalDiff(pattern));
    assertBlocked(result, [['source.js', 1]]);
    assert.match(result.findings[0].message, /requires a valid Issue reference/, text);
  }
});

test('empty and rejected leading slots cannot turn ordinary condition words into keys', async () => {
  for (const slot of ['()', '(!)', '[]', '[!]']) {
    for (const prose of ['retry', "don't", 'fix_bug', 'retry-backoff', 'retry-backoff later']) {
      const result = await check('// TODO' + slot + ': ' + prose, externalDiff('.+'));
      assertBlocked(result, [['source.js', 1]]);
      assert.match(result.findings[0].message, /requires a valid Issue reference/);
    }
  }
  for (const [pattern, text] of [
    ['^\\S{5,}$', 'TODO(x): retry'], ['^\\S{5,}$', 'TODO(12): retry'], ['^\\S{5,}$', 'TODO(a): retry'],
    ['^\\S{6,}$', 'TODO(fix): refactor'], ['^\\S{5,}$', "TODO(fix): don't retry"],
    ['^\\S{5,}$', 'TODO(fix): retry-later'], ['^[A-Z][A-Za-z0-9_-]+$', 'TODO(fix): Retry later'],
    ['^[a-z0-9]{6,12}$', 'TODO(fix): remove legacy fallback'],
    ['^ENG-[0-9]+$', 'TODO(): retry [ENG-1]'],
    ['^\\S{5,}$', 'TODO: [] retry later'], ['^\\S{5,}$', 'TODO：(!) retry later'],
    ['^\\S{5,}$', 'TODO, (!) retry later'], ['^\\S{5,}$', 'TODO，(!) retry later'],
    ['^\\S{5,}$', 'TODO! (x) retry later'], ['^\\S{5,}$', 'TODO? (x) retry later'],
    ['^\\S{5,}$', 'TODO(x): retry after v1.2.3'], ['^\\S{5,}$', 'TODO(x): retry after 1.2.3'],
    ['^[A-Z0-9 _-]+$', 'TODO(x): [RETRY-LATER] soon'],
  ]) {
    const result = await check('// ' + text, externalDiff(pattern));
    assertBlocked(result, [['source.js', 1]]);
    assert.match(result.findings[0].message, /requires a valid Issue reference/, text);
  }
  for (const [pattern, key] of [
    ['^ENG-[0-9]+$', 'ENG-123'], ['^[a-z0-9]{6,12}$', 'ab12cd'], ['^[0-9a-f]{6,12}$', 'deadbeef'],
  ]) {
    const result = await check('// TODO(team): retry ' + key, externalDiff(pattern));
    assert.equal(result.status, 'unverified');
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), [key]);
  }
});

test('an owner or rejected slot preserves a later explicit structured key', async () => {
  for (const [pattern, text, key] of [
    ['^\\S{5,}$', 'TODO(bob, ENG-ABC): retry', 'ENG-ABC'],
    ['^\\S{6,}$', 'TODO(alic, ENG-ABC): retry', 'ENG-ABC'],
    ['^\\S{6,}$', 'TODO[alic, ENG-ABC]: retry', 'ENG-ABC'],
    ['^[A-Z][A-Za-z0-9_-]+$', 'TODO(team): retry [ENG-B]', 'ENG-B'],
  ]) {
    const result = await check('// ' + text, externalDiff(pattern));
    assert.equal(result.status, 'unverified', text);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), [key]);
  }
});

test('slot delimiters cannot pad short references to the minimum key length', async () => {
  for (const [min, ref] of [[5, 'fix'], [5, '123'], [6, 'ENG-1'], [3, 'a']]) {
    const result = await check('// TODO(' + ref + '): retry', externalDiff('^\\S{' + min + ',}$'));
    assertBlocked(result, [['source.js', 1]]);
    assert.match(result.findings[0].message, /requires a valid Issue reference/);
  }
  for (const [key, pattern] of [['123', '^[0-9()]{5,}$'], ['ENG-1', '^[A-Z0-9()-]{6,}$']]) {
    const result = await check('// TODO(' + key + '): retry', externalDiff(pattern));
    assertBlocked(result, [['source.js', 1]]);
    assert.match(result.findings[0].message, /requires a valid Issue reference/);
  }
  const required = await check('// TODO([ENG-1]): retry', externalDiff('^\\[ENG-[0-9]+\\]$'));
  assert.equal(required.status, 'unverified');
  assert.match(required.findings[0].message, /\[ENG-1\]$/);
});

test('internal colons survive marker delimiters and punctuation between distinct keys', async () => {
  for (const prefix of ['JIRA', 'ENG']) {
    const options = externalDiff('^' + prefix + ':[0-9]+$');
    const key = prefix + ':123';
    const styles = ['TODO:' + key + ' retry', 'TODO：' + key + ' retry', 'TODO(alice,' + key + '): retry'];
    const result = await check(styles.map(line => '// ' + line).join('\n'), options);
    assert.equal(result.status, 'unverified');
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), styles.map(() => key));
    const onlyKeys = ['TODO(JIRA:1):JIRA:2', 'TODO(JIRA:1): JIRA:2,JIRA:3', 'TODO(JIRA:1): JIRA:2;JIRA:3',
      'TODO(JIRA:1): JIRA:2:JIRA:3', 'TODO(JIRA:1):JIRA:2:JIRA:3:JIRA:4'];
    const blocked = await check(onlyKeys.map(line => '// ' + line.replaceAll('JIRA', prefix)).join('\n'), options);
    assertBlocked(blocked, onlyKeys.map((_, i) => ['source.js', i + 1]));
    for (const finding of blocked.findings) assert.match(finding.message, /missing a remaining condition/);
  }
  const greedy = await check('// TODO JIRA:12:34:JIRA:56 retry', externalDiff('^JIRA:[0-9]+(?::[0-9]+)?$'));
  assert.equal(greedy.status, 'unverified');
  assert.match(greedy.findings[0].message, /JIRA:12:34$/);
});

test('colon-adjacent marker keys follow the same boundaries as literal prefixes', async () => {
  for (const [text, prefix] of [
    ['FIXME:TODO-123 retry', 'TODO'], ['FIXME：TODO-123 retry', 'TODO'],
    ['TODO:TODO-123 retry', 'TODO'], ['TODO:FIXME-1 retry', 'FIXME'],
  ]) {
    const options = externalDiff('^' + prefix + '-[0-9]+$');
    const source = '// ' + text;
    const result = await check(source, options);
    assert.equal(result.status, 'unverified', text);
    assert.deepEqual(result, await check(source, { ...options, tracker: { name: 'Team', keyPrefixes: [prefix] } }));
    for (const constraints of [
      { keyPattern: '.+', keyPrefixes: ['TODO', 'FIXME'] },
      { keyPattern: '^(?:TODO|FIXME)[:-][A-Z0-9-]+$' },
      { keyPattern: '.+', keySeparator: '-' },
    ]) {
      assert.deepEqual(await check(source, { ...options, tracker: { name: 'Team', ...constraints } }), result, text);
    }
  }
});

test('markers within punctuation runs keep the next complete marker-word key', async () => {
  const lines = ['TODO(TODO-1): retry;FIXME:TODO-123 retry', '(a):FIXME:TODO-123 retry',
    'note:FIXME:TODO-123 retry', 'retry,FIXME:TODO-123 retry', 'retry：FIXME:TODO-123 retry'];
  for (const constraints of [
    { keyPattern: '.+', keyPrefixes: ['TODO', 'FIXME'] },
    { keyPattern: '^(?:TODO|FIXME)[:-][A-Z0-9-]+$' },
    { keyPattern: '.+', keySeparator: '-' },
  ]) {
    const result = await check(lines.map(line => '// ' + line).join('\n'), {
      ...externalDiff(constraints.keyPattern), tracker: { name: 'Team', ...constraints },
    });
    assert.equal(result.status, 'unverified', JSON.stringify(constraints));
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), ['TODO-1', ...lines.map(() => 'TODO-123')]);
  }
});

test('a key before a colon cannot consume the next marker', async () => {
  const options = externalDiff('.+');
  options.tracker.keySeparator = '-';
  for (const [text, ref] of [
    ['TODO-1:FIXME:TODO-123 retry', 'TODO-123'], ['TODO-123:FIXME:ENG-456 retry', 'ENG-456'],
  ]) {
    const result = await check('// ' + text, options);
    assert.equal(result.status, 'unverified', text);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), [ref]);
  }
  const missing = await check('// TODO-1:FIXME', options);
  assertBlocked(missing, [['source.js', 1]]);
  assert.match(missing.findings[0].message, /^FIXME requires a valid Issue reference/);
});

test('ASCII sentence separators split a marker from its key and adjacent citations', async () => {
  const options = externalDiff('^ENG-[0-9]+$');
  for (const punctuation of ['!', '?']) {
    const linked = await check('// TODO' + punctuation + 'ENG-1 retry', options);
    assert.equal(linked.status, 'unverified');
    assert.match(linked.findings[0].message, /ENG-1$/);
    const repeated = await check('// TODO(ENG-1): ENG-2' + punctuation + 'ENG-3', options);
    assertBlocked(repeated, [['source.js', 1]]);
    assert.match(repeated.findings[0].message, /missing a remaining condition/);
  }
});

test('a permissive key suffix cannot hide a marker followed by punctuation', async () => {
  const options = externalDiff('^\\S+$');
  options.tracker.keySeparator = '-';
  for (const text of ['ENG-1.FIXME:fix', 'ENG-1.TODO: fix timeout', 'ENG-1-TODO: fix',
    'v1-TODO: fix', 'ENG-1.TODO。修复1', 'step-1.FIXME: handle null', '(ENG-1.TODO!)']) {
    const result = await check('// ' + text, options);
    assertBlocked(result, [['source.js', 1]]);
    assert.match(result.findings[0].message, /requires a valid Issue reference/, text);
  }
  const missing = await check('// TODO-1.FIXME: retry', options);
  assertBlocked(missing, [['source.js', 1]]);
  assert.match(missing.findings[0].message, /^FIXME requires/);
  const linked = await check('// TODO-1.FIXME:ENG-456 retry', options);
  assert.equal(linked.status, 'unverified');
  assert.deepEqual(linked.findings.map(f => f.message.split(' for ').at(-1)), ['ENG-456']);
  const fixedWidth = await check('// ENG-1.FIXME: retry', externalDiff('^ENG-[0-9]+\\.[A-Z]{5}$'));
  assertBlocked(fixedWidth, [['source.js', 1]]);
  assert.match(fixedWidth.findings[0].message, /^FIXME requires/);
  const selective = externalDiff('^ENG-TODO$');
  for (const text of ['FIXME(ENG-TODO): retry', 'FIXME ENG-TODO: retry']) {
    const result = await check('// ' + text, selective);
    assert.equal(result.status, 'unverified', text);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), ['ENG-TODO']);
  }
});

test('opening a slot exposes a trailing marker but preserves a closed key before a link', async () => {
  const options = externalDiff('^\\S+$');
  options.tracker.keySeparator = '-';
  for (const text of ['step-1.FIXME(): handle null', 'ENG-1.TODO(): fix timeout',
    'ENG-1.TODO[bad]: fix timeout', 'TODO-1.FIXME(): retry']) {
    const result = await check('// ' + text, options);
    assertBlocked(result, [['source.js', 1]]);
    assert.match(result.findings[0].message, /requires a valid Issue reference/, text);
  }
  const missing = await check('// step-1.FIXME(ENG-2):', options);
  assertBlocked(missing, [['source.js', 1]]);
  assert.match(missing.findings[0].message, /^FIXME is missing a remaining condition/);
  const linked = await check('// TODO-1.FIXME(ENG-456): retry', options);
  assert.equal(linked.status, 'unverified');
  assert.deepEqual(linked.findings.map(f => f.message.split(' for ').at(-1)), ['ENG-456']);
  assert.deepEqual(await check('// [ENG-1.TODO](url)', externalDiff('^\\[ENG-[0-9]+\\.[A-Z]+\\]$')), pass);
});

test('composite slots expose individual marker-word keys and real markers', async () => {
  const options = externalDiff('^\\S+$');
  options.tracker.keySeparator = '-';
  for (const slot of ['(alice,TODO-1)', '(TODO-1,TODO-2)', '(TODO-1。TODO-2)']) {
    assert.deepEqual(await check('// ' + slot, options), pass, slot);
    const result = await check('// FIXME' + slot + ': retry', options);
    assert.equal(result.status, 'unverified', slot);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), ['TODO-1']);
  }
  for (const slot of ['(FIXME:TODO-123)', '(TODO-1:FIXME:TODO-123)']) {
    const result = await check('// ' + slot + ' retry', options);
    assert.equal(result.status, 'unverified', slot);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), ['TODO-123']);
  }
  const missing = await check('// (TODO-1:FIXME)', options);
  assertBlocked(missing, [['source.js', 1]]);
  assert.match(missing.findings[0].message, /^FIXME requires/);
});

test('sentence punctuation cannot turn a marker into a selective key', async () => {
  const lines = ['TODO。修复1', 'TODO！修复1', 'TODO？修复1', 'TODO…ENG-1', 'TODO!ENG-1', 'TODO?ENG-1'];
  for (const text of lines) {
    const options = externalDiff('^TODO[。！？…!?].*[0-9]$');
    assertBlocked(await check('// ' + text + '\n// (' + text + ')', options), [['source.js', 1], ['source.js', 2]]);
  }
});

test('Chinese punctuation separates external keys from prose and other citations', async () => {
  const options = externalDiff('^sc-[0-9]+$');
  for (const text of ['TODO: sc-123。请重试。', 'TODO: 修复超时。sc-123']) {
    const result = await check('// ' + text, options);
    assert.equal(result.status, 'unverified', text);
    assert.match(result.findings[0].message, /sc-123$/);
  }
  for (const suffix of ['。', '，', '；', '！', '？', '、', '…']) {
    const linked = await check('// TODO: 修复超时，见 sc-123' + suffix, options);
    assert.equal(linked.status, 'unverified', suffix);
    assert.match(linked.findings[0].message, /sc-123$/);
    const repeated = await check('// TODO(sc-123): sc-456' + suffix, options);
    assertBlocked(repeated, [['source.js', 1]]);
    assert.match(repeated.findings[0].message, /missing a remaining condition/);
  }
  for (const separator of ['，', '；', '、', '。', '！', '？', '…']) {
    const result = await check('// TODO(sc-123): sc-456' + separator + 'sc-789。', options);
    assertBlocked(result, [['source.js', 1]]);
    assert.match(result.findings[0].message, /missing a remaining condition/);
    const linked = await check('// FIXME: retry' + separator + 'TODO-123', externalDiff('^TODO-[0-9]+$'));
    assert.equal(linked.status, 'unverified', separator);
    assert.match(linked.findings[0].message, /TODO-123$/);
  }
});

test('only a complete selective slot may hide a colon-glued marker', async () => {
  const lines = ['(TODO:ENG-1)', '[TODO:ENG-1]', '(FIXME:p1 retry)', '(TODO:ENG-1 retry)',
    '(TODO:v2 retry)', 'TODO,ENG-1', 'TODO;ENG-1'];
  for (const constraints of [
    { keyPattern: '^\\S+:\\S+$' }, { keyPattern: '^.*(?:TODO|FIXME):.+$' },
    { keyPattern: '.+', keyPrefixes: ['TODO'] },
  ]) {
    const result = await check(lines.map(line => '// ' + line).join('\n'), {
      ...externalDiff(constraints.keyPattern), tracker: { name: 'Team', ...constraints },
    });
    assertBlocked(result, lines.map((_, i) => ['source.js', i + 1]));
  }
  const selective = externalDiff('^TODO:[0-9]+$');
  for (const slot of ['(TODO:123)', '(TODO:123,)', '[TODO:123.]']) {
    const linked = await check('// FIXME' + slot + ': retry', selective);
    assert.deepEqual(linked.findings.map(f => f.message.split(' for ').at(-1)), ['TODO:123']);
  }
  for (const text of ['(TODO:123 retry)', '(see,TODO:123)']) {
    assertBlocked(await check('// ' + text, selective), [['source.js', 1]]);
  }
  for (const text of ['(TODO,ENG-1)', '[TODO;ENG-1]']) {
    assertBlocked(await check('// ' + text, externalDiff('^TODO[,;]ENG-[0-9]+$')), [['source.js', 1]]);
  }
});

test('marker keys distinguish same-length prose from selective and numeric suffixes', async () => {
  for (const [pattern, key] of [
    ['^TODO-[A-Za-z0-9]+$', 'TODO-123'], ['^TODO-[A-Za-z0-9]+$', 'TODO-86a1b2'],
    ['^TODO-[0-9a-f]{3,8}$', 'TODO-123'], ['^TODO-[0-9a-f]{3,8}$', 'TODO-86a1b2'],
    ['^TODO-[0-9a-f]{3,8}$', 'TODO-deadbeef'], ['^TODO-[0-9a-f]{3,8}$', 'TODO-abcdef'],
    ['^TODO-[A-Z]+$', 'TODO-ABC'], ['^TODO-[A-Z]+$', 'TODO-X'], ['^TODO:[0-9]+$', 'TODO:123'],
  ]) {
    const result = await check('// FIXME(' + key + '): retry', externalDiff(pattern));
    assert.equal(result.status, 'unverified', key);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), [key]);
  }
  for (const [pattern, text] of [
    ['^TODO-.+$', 'TODO-fix'], ['^TODO-.+$', 'TODO-later'], ['^TODO-[A-Z][a-z]+$', 'TODO-Later'],
    ['^(?:TODO|FIXME)-.{4,}$', 'FIXME-later'], ['^.*(?:TODO|FIXME)-.{4,}$', 'FIXME-urgent'],
    ['^TODO@.{4,}$', 'TODO@alice'], ['^TODO/.{4,}$', 'TODO/urgent'],
    ['^\\S+:\\S+$', '(TODO:fix)'], ['^\\S+:\\S{4,}$', '(TODO:later)'],
  ]) {
    assertBlocked(await check('// ' + text, externalDiff(pattern)), [['source.js', 1]]);
  }
});

test('selective marker-word keys work in spaced, non-adjacent, multi-word and wrapped slots', async () => {
  for (const [text, pattern, keys] of [
    ['FIXME (TODO-123): retry', '^TODO-[0-9]+$', ['TODO-123']],
    ['FIXME(TODO 123): retry', '^TODO [0-9]+$', ['TODO 123']],
    ['FIXME([TODO-123]): retry', '^\\[TODO-[0-9]+\\]$', ['[TODO-123]']],
    ['FIXME([TODO:123]): retry', '^\\[TODO:[0-9]+\\]$', ['[TODO:123]']],
    ['TODO((TODO:123)): retry', '^\\(TODO:[0-9]+\\)$', ['(TODO:123)']],
    ['FIXME: retry ENG-TODO-123', '^ENG-TODO-[0-9]+$', ['ENG-TODO-123']],
    ['FIXME: retry ENG.TODO-123', '^ENG\\.TODO-[0-9]+$', ['ENG.TODO-123']],
    ['FIXME: retry ENG_TODO-123', '^ENG_TODO-[0-9]+$', ['ENG_TODO-123']],
    ['TODO: retry A+B.9', '^A\\+B\\.[0-9]+$', ['A+B.9']],
    ['TODO: retry (TODO-1) FIXME[FIXME-2]: fix', '^[A-Z]+-[0-9]+$', ['TODO-1', 'FIXME-2']],
    ['FIXME: retry REQ/TODO-123', '^REQ/TODO-[0-9]+$', ['REQ/TODO-123']],
    ['FIXME: retry TODO-1,TODO-2', '^TODO-[0-9]+$', ['TODO-1']],
    ['FIXME: retry TODO-1;TODO-2', '^TODO-[0-9]+$', ['TODO-1']],
  ]) {
    const result = await check('// ' + text, externalDiff(pattern));
    assert.equal(result.status, 'unverified', text);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), keys);
  }
  assert.deepEqual(await check('// See (TODO-123)', externalDiff('^TODO-[0-9]+$')), pass);
  assert.deepEqual(await check('// See REQ/TODO-123', externalDiff('^REQ/TODO-[0-9]+$')), pass);
});

test('broad patterns preserve prose markers even with a configured marker prefix', async () => {
  const combined = externalDiff('.+');
  combined.tracker.keyPrefixes = ['TODO'];
  for (const text of ['FIXME(TODO-123): retry', 'FIXME retry TODO-123']) {
    const result = await check('// ' + text, combined);
    assert.equal(result.status, 'unverified', text);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), ['TODO-123']);
  }
  assertBlocked(await check('// TODO-fix', combined), [['source.js', 1]]);
  assertBlocked(await check('// TODO-fix', externalDiff('^.*(?:TODO|FIXME).+$')), [['source.js', 1]]);
  assertBlocked(await check('// (TODO:fix)', externalDiff('^\\S+:\\S+$')), [['source.js', 1]]);
});

test('secondary citations cannot supply conditions when separated by punctuation', async () => {
  for (const [keyPattern, text] of [
    ['^wk_[0-9a-f]{6}$', 'TODO(wk_8f9a2b): [wk_123abc]'],
    ['^wk_[0-9a-f]{6}$', 'TODO(wk_8f9a2b):wk_123abc'],
    ['^ENG-[0-9]+$', 'TODO(ENG-1): ENG-2,ENG-3'],
    ['^ENG-[0-9]+$', 'TODO(ENG-1): ENG-2:ENG-3'],
    ['^[A-Z][A-Za-z0-9_-]+$', 'TODO(ENG-1): ENG-2,ENG-3'],
    ['^[A-Z][A-Za-z0-9_-]+$', 'TODO(ENG-A): [ENG-B]'],
    ['^[a-z0-9]{6,12}$', 'TODO(86a1b2c3): [86a1b2c3]'],
    ['^[a-z0-9]{6,12}$', 'TODO(86a1b2c3): [abc123]'],
    ['^[0-9a-f]{6,12}$', 'TODO(86a1b2c3): [deadbeef]'],
    ['.+', 'TODO(ENG-1): [ENG-2]'],
    ['.*', 'TODO(ENG-1): ENG-1'],
    ['^ENG-[0-9]+$', 'TODO(ENG-1): ENG-2;ENG-3：ENG-4!'],
    ['^ENG-[0-9]+$', 'TODO(ENG-1): (ENG-2, ENG-3)'],
  ]) {
    const result = await check('// ' + text, externalDiff(keyPattern));
    assertBlocked(result, [['source.js', 1]]);
    assert.match(result.findings[0].message, /missing a remaining condition/);
  }
  for (const suffix of ['.', ',', ':', ';', '!', '?', '：', '…']) {
    const result = await check('// TODO：ENG-1' + suffix + ' retry', externalDiff('^ENG-[0-9]+$'));
    assert.equal(result.status, 'unverified');
    assert.match(result.findings[0].message, /ENG-1$/);
  }
});

test('prose matching the configured key length remains visible after the primary reference', async () => {
  for (const [pattern, key, condition] of [
    ['^[a-z0-9]{6,12}$', '86a1b2c3', 'remove legacy fallback'],
    ['^[a-z0-9]{4,6}$', 'ab12cd', 'retry later'],
    ['^[A-Za-z0-9_-]{5,}$', 'ENG-123', 'retry after deploy'],
    ['^[A-Z][A-Za-z0-9_-]+$', 'ENG-1', 'Retry'],
    ['^[A-Z][A-Za-z0-9_-]+$', 'ENG-A', 'Retry'],
    ['^[A-Z][A-Za-z0-9 _-]+$', 'ENG-A', '[Retry-Later]'],
    ['^[A-Z0-9 _-]+$', 'ENG-1', '[RETRY-LATER]'],
    ['^\\S+$', 'ENG-A', '(later)'],
    ['.+', 'ENG-A', '[fix-later]'],
    ['.+', 'ENG-A', '(fix later)'],
    ['.*', 'ENG-A', '(retry after deploy)'],
    ['^[A-Z0-9-]+$', 'ENG-1', 'RETRY'],
    ['^\\S{5,}$', 'ENG-123', 'retry after deploy'],
    ['^.{5,}$', 'ENG-123', 'retry after deploy'],
    ['^\\S+$', 'REQ/2026/42', '修复超时。'],
    ['^\\S+$', 'ENG-1', '(修复超时。)'],
    ['^\\S+$', 'ENG-1', 'v1.2'],
  ]) {
    const result = await check(`// TODO(${key}): ${condition}`, externalDiff(pattern));
    assert.equal(result.status, 'unverified', pattern);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), [key]);
  }
});

test('permissive patterns select one key per marker and prefer explicit slots over prose', async () => {
  const cases = [
    ['TODO(REQ/2026/42): (retry after deploy)', 'REQ/2026/42'],
    ['TODO(REQ/2026/42): 修复超时。', 'REQ/2026/42'],
    ['TODO: retry (REQ/2026/42)', 'REQ/2026/42'], ['TODO: retry [REQ/2026/42]', 'REQ/2026/42'],
    ['TODO(ENG-1): (fix later)', 'ENG-1'], ['TODO(ENG-1): [fix later]', 'ENG-1'],
    ['TODO(ENG-1): (a, b)', 'ENG-1'], ['TODO(ENG-1): v1.2', 'ENG-1'], ['TODO:ENG-1 retry', 'ENG-1'],
    ['TODO(alice, ENG-1): retry', 'ENG-1'], ['TODO: retry (see ENG-1)', 'ENG-1'],
    ['TODO: [see ENG-1] retry', 'ENG-1'], ['TODO：ENG-1 retry', 'ENG-1'],
    ['TODO([ENG-1]): retry', 'ENG-1'], ['TODO[(ENG-1)]: retry', 'ENG-1'],
  ];
  for (const pattern of ['.+', '.*']) {
    const options = externalDiff(pattern);
    const result = await check(cases.map(([text]) => '// ' + text).join('\n'), options);
    assert.equal(result.status, 'unverified');
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), cases.map(([, key]) => key));
    const bad = ['TODO(ENG-1):', 'TODO:ENG-1', 'TODO:fix'];
    assertBlocked(await check(bad.map(text => '// ' + text).join('\n'), options),
      bad.map((_, i) => ['source.js', i + 1]));
    for (const second of ['TODO:fix', 'FIXME:ENG-2']) {
      const mixed = await check('// TODO(ENG-1): retry ' + second, options);
      assert.deepEqual(mixed.findings.map(f => f.severity), ['warn', 'block']);
      assert.ok(mixed.findings[1].message.startsWith(second.split(':')[0]));
    }
  }
});

test('permissive single-token patterns leave prose after a key visible', async () => {
  for (const pattern of ['^\\S+$', '^[A-Za-z0-9_-]+$']) {
    const options = externalDiff(pattern);
    for (const text of ['TODO(ENG-1): retry', 'FIXME: retry [ENG-1]']) {
      const result = await check('// ' + text, options);
      assert.equal(result.status, 'unverified');
      assert.match(result.findings[0].message, /ENG-1$/);
    }
    assertBlocked(await check('// TODO(ENG-1):', options), [['source.js', 1]]);
  }
});

test('selective external patterns distinguish nested keys, repeated keys and parenthetical prose', async () => {
  const options = externalDiff('^ENG-[0-9]+$');
  for (const text of ['TODO([ENG-1]): retry', 'TODO[(ENG-1)]: retry', '[TODO(ENG-1)] retry']) {
    const result = await check('// ' + text, options);
    assert.equal(result.status, 'unverified', text);
    assert.match(result.findings[0].message, /ENG-1$/);
  }
  for (const [text, pattern, ref] of [
    ['TODO([ENG-1]): retry', '^\\[ENG-[0-9]+\\]$', '[ENG-1]'],
    ['FIXME(TODO-123): retry', '^TODO-[0-9]+$', 'TODO-123'],
    ['FIXME(TODO:123): retry', '^TODO:[0-9]+$', 'TODO:123'],
    ['FIXME: retry TODO/123', '^TODO/[0-9]+$', 'TODO/123'],
    ['TODO: retry FIXME.42', '^FIXME\\.[0-9]+$', 'FIXME.42'],
    ['FIXME([TODO-123]): retry', '^TODO-[0-9]+$', 'TODO-123'],
    ['FIXME[(TODO:123)]: retry', '^TODO:[0-9]+$', 'TODO:123'],
    ['FIXME(alice, TODO-123): retry', '^TODO-[0-9]+$', 'TODO-123'],
    ['TODO(REQ/1): (REQ/2 is blocked)', '^REQ/.+', 'REQ/1'],
    ['TODO(REQ 12): retry', '^REQ [0-9]+$', 'REQ 12'],
  ]) {
    const result = await check('// ' + text, externalDiff(pattern));
    assert.equal(result.status, 'unverified', text);
    assert.deepEqual(result.findings.map(f => f.message.split(' for ').at(-1)), [ref]);
  }
  assertBlocked(await check('// TODO(wk_8f9a2b): [wk_123abc]', externalDiff('^wk_[0-9a-f]{6}$')),
    [['source.js', 1]]);
  assertBlocked(await check('// TODO:123', externalDiff('^TODO:[0-9]+$')), [['source.js', 1]]);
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

const cli = fileURLToPath(new URL('../../skills/ofidd/scripts/check-hygiene.mjs', import.meta.url));
const exec = promisify(execFile);
const helpers = execFileSync('git', ['--exec-path'], { encoding: 'utf8', env: { ...process.env, GIT_EXEC_PATH: undefined } }).trim();

function gitFixture(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'todo-anchors-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.todo-anchors-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, OFIDD_HOME: home, XDG_CONFIG_HOME: undefined };
  if (process.platform === 'win32') env.USERPROFILE = home;
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  if (path.isAbsolute(helpers) && fs.existsSync(path.join(helpers, 'git'))) {
    env.PATH = [helpers, env.PATH].join(path.delimiter);
  }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', ...args], { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q');
  function write(file, text) {
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  function commit() {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  const scan = options => runHygieneChecks({ repo, env, homeDir: home, checks: 'todo-anchors', ...options });
  const scanCli = (...args) => exec(process.execPath, [cli, '--checks', 'todo-anchors', ...args], { cwd: repo, env });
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
      const failed = JSON.parse(error.stdout);
      assert.equal(failed.exitCode, 2);
      assert.equal(failed.results[0].status, 'error');
      assert.match(failed.results[0].error, problem);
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
