import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { description, id, run } from '../../skills/ofidd/scripts/hygiene-checks/doc-links.mjs';

function snapshot(files, { tracked = Object.keys(files), changes = null, activeMode = 'in-repo' } = {}) {
  const reads = [];
  const inspections = [];
  const ctx = {
    activeMode, scope: changes ? 'diff' : 'repo', allTrackedFiles: tracked,
    scopeFiles: changes?.map(change => change.path) ?? tracked, changes,
    inspectFile(file) {
      inspections.push(file);
      const value = Object.hasOwn(files, file) ? files[file] : undefined;
      return { kind: typeof value === 'string' ? 'file' : value?.kind ?? 'missing' };
    },
    readFile(file) {
      assert.equal(typeof files[file], 'string', `Unexpected read of ${file}`);
      assert.ok(inspections.includes(file), `Read before inspection of ${file}`);
      reads.push(file);
      return files[file];
    },
  };
  return { ctx, reads, inspections };
}

async function check(files, options) {
  const { ctx, reads, inspections } = snapshot(files, options);
  const { status, findings } = await run(ctx);
  assert.equal(status, findings.length ? 'fail' : 'pass');
  for (const finding of findings) {
    assert.equal(finding.severity, 'block');
    assert.ok(Number.isInteger(finding.line) && finding.line > 0);
    assert.ok(files[finding.path]);
    assert.match(finding.message, /\S/);
    assert.match(finding.fix, /\S/);
  }
  return { findings, reads, inspections };
}

test('repo inspects regular tracked Markdown only, including mixed case extensions', async () => {
  assert.equal(id, 'doc-links');
  assert.match(description, /\S/);
  const files = {
    'a.MD': '[one](missing)', 'b.Markdown': '\n[two](missing)', 'file.txt': '[skip](bad)',
    'link.md': { kind: 'symlink' }, 'dir.md': { kind: 'dir' }, 'sub.md': { kind: 'gitlink' },
    'unsafe.md': { kind: 'unsafe' },
  };
  const { findings, reads } = await check({ ...files, 'untracked.md': '[skip](bad)' }, {
    tracked: [...Object.keys(files), 'absent.md'],
  });
  assert.deepEqual(reads, ['a.MD', 'b.Markdown']);
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['a.MD', 1], ['b.Markdown', 2]]);
});

test('diff checks whole added, replaced and untracked documents but only affected links on modified ones', async () => {
  const changes = ['added', 'modified', 'typechange', 'untracked'].map(status => ({
    path: `${status}.md`, status, addedLines: status === 'modified' ? [2] : null,
  }));
  const files = Object.fromEntries(changes.map(({ path }) => [path, '[missing](bad)\ntext']));
  const { findings, reads } = await check({ ...files, 'other.md': '[ignored](stale)' }, {
    tracked: ['modified.md', 'other.md'], changes, activeMode: 'external',
  });
  assert.deepEqual(reads.sort(), [...Object.keys(files), 'other.md'].sort());
  assert.deepEqual(findings.map(f => f.path).sort(), ['added.md', 'typechange.md', 'untracked.md']);
});

test('deletions include only broken inbound links on unchanged sources and never duplicate changed ones', async () => {
  const { findings, reads, inspections } = await check({
    'docs/index.md': [
      '[old](old.md)', '[removed](../a%20b.md?view=1#here)', '[image]: ../old.png',
      '[older](#broken)', '[escape](../../old.png)', '[different](old.png)',
    ].join('\n'),
    'changed.md': '[bad](old.png) [other](unrelated)',
    'new.md': '[bad](a%20b.md)', 'ignored.md': '[ignored](old.png)',
  }, {
    tracked: ['docs/index.md', 'changed.md', 'a b.md'],
    changes: [
      { path: 'a b.md', status: 'deleted' }, { path: 'old.png', status: 'deleted' },
      { path: 'changed.md', status: 'modified', addedLines: [1] }, { path: 'new.md', status: 'untracked' },
    ],
  });
  assert.deepEqual(reads.sort(), ['changed.md', 'docs/index.md', 'new.md']);
  assert.ok(!inspections.includes('docs/old.md'));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [
    ['docs/index.md', 2], ['docs/index.md', 3], ['changed.md', 1], ['changed.md', 1], ['new.md', 1],
  ]);
});

test('a non-Markdown deletion alone triggers the inbound scan', async () => {
  const { findings } = await check({ 'a.md': '![icon](img/logo.svg)' }, {
    changes: [{ path: 'img/logo.svg', status: 'deleted' }],
  });
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /img\/logo.svg/);
});

test('fence character, minimum length, info string and blockquote depth determine the end', async () => {
  const { findings } = await check({ 'doc.md': [
    '````js', '```', '[hidden](1)', '~~~~', '[hidden](2)', '```` more', '[hidden](3)', '`````',
    '[visible](4)', '> ~~~ sample', '> ```', '> [hidden](5)', '> ~~~', '> [visible](6)',
    '> > ```', '> > [hidden](7)', '> [visible](8)', '~~~', '[hidden](9)',
  ].join('\r\n') });
  assert.deepEqual(findings.map(f => f.line), [9, 14, 17]);
});

test('code spans and comments hide links, definitions, headings and HTML anchors without shifting lines', async () => {
  const { findings } = await check({ 'doc.md': [
    '`[skip](a)` ``a ` [skip](b)`` [ok](#real)', '<!--', '```', '[skip]: nope', '# Hidden',
    '--> [bad](#hidden)', '# Real', '`<a id="fake">` [bad](#fake)', '`<!--` [bad](nope)',
    '<!-- ` --> [bad](bad)', '`span', '[skip](other)` [bad](end)', '[`label`](missing)',
    '~~~', '# Also hidden', '<a name="fake">', '~~~', '[bad](#also-hidden)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [6, 8, 9, 10, 12, 13, 18]);
});

test('handles angle destinations, quoted titles, images, nested parentheses and reference definitions', async () => {
  const { findings } = await check({
    'doc.md': [
      '[ok](<some file.md> "title") ![image](file(1).png \'title\')',
      '[label]: <some file.md> "title"', '> [label]: file(1).png \'title\'',
      '[bad](<no such.md> "title") [bad](missing(1).md)', '[bad]: <absent.md> \'title\'',
      '> - [ref]:', '>   <missing file.md> "title"', '[^note]: this is a footnote',
      '\\[example](fake) [unclosed](fake', '[a [nested] label](nope)',
    ].join('\n'),
    'some file.md': '', 'file(1).png': '',
  });
  assert.deepEqual(findings.map(f => f.line), [4, 4, 5, 6, 10]);
  assert.match(findings[1].message, /missing\(1\)\.md/);
  assert.match(findings[3].message, /missing file.md/);
});

test('schemes, network paths, query-only links and placeholders require no target lookup', async () => {
  const targets = [
    'http://host', 'HTTPS://host/a', 'data:image/svg+xml,example', 'mailto:me@example.org',
    'tel:123', 'ftp://host', 'app+test.1-x:value', '//host/path', '?query', '', '#',
    '<...>', '<…>', 'docs/<name>.md', '<https://host/path>',
  ];
  const { findings, inspections } = await check({
    'doc.md': targets.map(target => `[label](${target})`).join('\n') + '\n[ref]: <...>',
  });
  assert.deepEqual(findings, []);
  assert.deepEqual(inspections, ['doc.md']);
});

test('normalizes local paths, splits queries before decoding and tolerates malformed percent escapes', async () => {
  const { findings, reads } = await check({
    'docs/guide.md': [
      '[relative](./sub/../../a%20b%23c%3F.md?query=1#ok)', '[dir](../docs/)', '[root](../)',
      '[gitlink](../submodule)', '[malformed](invalid%.md)', '[asset](../file.txt#L1)',
      '[missing](%ZZ.md)', '[missing](../a%20b%23c%3F.md#%ZZ)',
    ].join('\n'),
    'a b#c?.md': '# OK', docs: { kind: 'dir' }, submodule: { kind: 'gitlink' },
    'docs/invalid%.md': '', 'file.txt': '',
  }, { tracked: ['docs/guide.md'] });
  assert.deepEqual(reads, ['docs/guide.md', 'a b#c?.md']);
  assert.deepEqual(findings.map(f => f.line), [7, 8]);
});

test('rejects root escapes before inspection and blocks missing, symlink and unsafe targets without reads', async () => {
  const { findings, inspections, reads } = await check({
    'docs/doc.md': '[a](../../outside) [b](%2E%2E/%2e%2e)\n[c](bad.md#anchor) [d](link.md) [e](none.md)',
    'docs/bad.md': { kind: 'unsafe' }, 'docs/link.md': { kind: 'symlink' },
  });
  assert.deepEqual(inspections, ['docs/doc.md', 'docs/bad.md', 'docs/link.md', 'docs/none.md']);
  assert.deepEqual(reads, ['docs/doc.md']);
  assert.deepEqual(findings.map(f => f.line), [1, 1, 2, 2, 2]);
  assert.match(findings[0].message, /escape/i);
});

test('validates formatted, Unicode, setext, duplicate and colliding heading slugs per document', async () => {
  const { findings, reads } = await check({
    'doc.md': [
      '# Hello, **World**! ###', '# Hello World', '## Hello World', '## Hello World-1',
      '[a](#hello-world) [b](#hello-world-1) [c](#hello-world-2) [d](#hello-world-1-1)',
      '[bad](#hello-world-3)', '[code](other.markdown#use-my_func--%E7%8C%AB)',
      '[setext](other.markdown#overview)', '[bad](other.markdown#hello-world)',
      '[same](other.markdown#overview-1)',
    ].join('\n'),
    'other.markdown': '# Use `my_func` & 猫\nOverview\n===\n# Overview',
  });
  assert.deepEqual(reads, ['doc.md', 'other.markdown']);
  assert.deepEqual(findings.map(f => f.line), [6, 9]);
  assert.deepEqual(findings[1], {
    path: 'doc.md', line: 9, severity: 'block', message: 'Missing anchor #hello-world in other.markdown',
    fix: 'Correct the fragment or restore the heading or HTML anchor.',
  });
});

test('explicit HTML id and name anchors are case-sensitive and do not allocate heading suffixes', async () => {
  const { findings } = await check({ 'doc.md': [
    '<a class="x" id="MiXeD"></a> <A NAME=\'intro\'></A>', '# Intro',
    '[a](#MiXeD) [b](#intro)', '[bad](#mixed) [bad](#intro-1)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [4, 4]);
});

test('snapshot read failures propagate to the hygiene runner', async () => {
  const { ctx } = snapshot({ 'source.md': '[a](target.md#intro)', 'target.md': '' });
  const read = ctx.readFile;
  ctx.readFile = file => {
    if (file === 'target.md') throw new Error('snapshot changed');
    return read(file);
  };
  await assert.rejects(run(ctx), /snapshot changed/);
});

test('multiline labels and destinations report the opening line, including quoted definitions', async () => {
  const { findings } = await check({ 'doc.md': [
    '[link on', 'two lines](', '<missing doc.md> "title")', '> [long', '> label]:',
    '>   missing.md', '[another](missing)', '[inline](`placeholder`)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [1, 4, 7]);
});

test('decodes valid escapes beside literal percent signs and handles heading formatting', async () => {
  const { findings } = await check({
    'docs/doc.md': [
      '[file](../100%%20ready.md#links--more)', '[malformed](../bad%E0%A4%A)',
      '[link](../100%%20ready.md#broken)',
    ].join('\n'),
    '100% ready.md': '## [Links](./docs/doc.md) &amp; _More_',
    'bad%E0%A4%A': '',
  });
  assert.deepEqual(findings.map(f => f.line), [3]);
  assert.match(findings[0].message, /#broken/);
});

test('unmatched ticks stop at block boundaries and quoted fences allow three spaces after the prefix', async () => {
  const { findings } = await check({ 'doc.md': [
    'Before `', '', '~~~', '`', '[hidden](missing.md)', '~~~', '[visible](also.md)',
    '>    ~~~', '> [hidden](missing)', '>    ~~~', '[visible](missing)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [7, 11]);
});

test('formatted heading links use the label even when destinations contain parentheses', async () => {
  const { findings } = await check({ 'doc.md': [
    '# [**Start**](https://site/a(b)c) and [End](https://site/b)', '[ok](#start-and-end)',
    '[bad](#startc-and-end)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [3]);
});

test('HTML anchor attributes may span lines but quoted attribute contents cannot define anchors', async () => {
  const { findings } = await check({ 'doc.md': [
    '<a', ' id="here"></a>', '[ok](#here)', '<a data-value="stuff id=hidden ">hello</a>',
    '[bad](#hidden)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [5]);
});

test('linked images are checked independently and angle placeholders are ignored', async () => {
  const { findings } = await check({ 'doc.md': [
    '[![Logo](missing.png)](https://host.example)', '[x](<...>)', '[ref]: <...>',
    '[![Logo](image.png)](missing.md)',
  ].join('\n'), 'image.png': '' });
  assert.deepEqual(findings.map(f => f.line), [1, 4]);
  assert.match(findings[0].message, /missing\.png/);
});

test('MDX hides JSX comments only in MDX and checks fragments in both directions', async () => {
  const { findings } = await check({
    'index.md': '{/* [real](missing) */}\n[ok](page.MDX#title) [broken](page.MDX#hidden)',
    'page.MDX': [
      '# Title', '{/* [ignored](bad)', '# Hidden', '*/}', '[one](missing.md)',
      '`{/*` [two](index.md#missing) {/* [hidden](bad) */}',
    ].join('\n'),
  });
  assert.deepEqual(findings.map(f => [f.path, f.line]), [
    ['index.md', 1], ['index.md', 2], ['page.MDX', 5], ['page.MDX', 6],
  ]);
});

test('diff attribution uses complete link spans and only invalidated targets outside edited lines', async () => {
  const files = {
    'doc.md': [
      '[pre-existing](stale)', '[split', 'label](missing)', '[title](other',
      ' "new title")', '[ref]:', '   <absent>', '[self](#renamed)', '[old](guide.mdx#removed)',
      '[old](other.md#stale)', '[direct](deleted)', '[unchanged](guide.mdx)',
    ].join('\n'),
    'guide.mdx': '# New', 'other.md': '# Other', 'inbound.md': '[old](guide.mdx#removed)',
  };
  const changes = [
    { path: 'doc.md', status: 'modified', addedLines: [3, 5, 7] },
    { path: 'guide.mdx', status: 'modified', addedLines: [1] },
    { path: 'deleted', status: 'deleted', addedLines: [] },
  ];
  for (const activeMode of ['external', 'in-repo']) {
    const { findings, inspections } = await check(files, { changes, activeMode });
    const expected = [2, 4, 6, 9, 11].map(line => ['doc.md', line]);
    if (activeMode === 'in-repo') expected.push(['inbound.md', 1]);
    assert.deepEqual(findings.map(f => [f.path, f.line]), expected);
    assert.ok(!inspections.includes('stale'));
  }
});

test('references resolve the first normalized definition, including escaped labels and multiline titles', async () => {
  const files = { 'doc.md': [
    '[Guide][a  b]', '[collapsed][]', '![Img][logo]', '[escape][a\\]x]', '[good][first]',
    '[A B]: missing1', '[collapsed]: missing2', '[logo]: missing3', '[a\\]x]: missing4',
    '[first]: ok', '[FIRST]: invalid', '[untouched]: stale', '[title]: missing5 "Part',
    'two"', '[shortcut]', '[shortcut]: missing6', '[other]: missing7', '  "continued title"',
  ].join('\n'), ok: '' };
  const repo = await check(files);
  assert.deepEqual(repo.findings.map(f => f.line), [6, 7, 8, 9, 12, 13, 16, 17]);
  assert.ok(!repo.inspections.includes('invalid'));
  const diff = await check(files, {
    changes: [{ path: 'doc.md', status: 'modified', addedLines: [1, 2, 3, 4, 5, 14, 15, 18] }],
  });
  assert.deepEqual(diff.findings.map(f => f.line), [1, 2, 3, 4, 13, 15, 17]);
  assert.ok(!diff.inspections.includes('stale'));
});

test('checks missing directory ancestors, surviving directories and type changes on untouched sources', async () => {
  const { findings } = await check({
    'doc.md': '[a](old/nested/) [b](old) [c](kept/) [d](changed) [e](elsewhere)',
    kept: { kind: 'dir' }, changed: { kind: 'symlink' },
  }, { changes: [
    { path: 'old/nested/a.txt', status: 'deleted' }, { path: 'kept/file', status: 'deleted' },
    { path: 'changed', status: 'typechange' },
  ] });
  assert.deepEqual(findings.map(f => f.message.split(': ').at(-1)), ['old/nested/', 'old', 'changed']);
});

test('directory intent, extensionless angle destinations and CommonMark punctuation escapes', async () => {
  const { findings } = await check({
    'doc.md': [
      '[a](<LICENSE>) [b](<my docs>)', '[ok](<README>) [ok](<real dir>)',
      '[bad](other.md/) [bad](other.md%2F#part)', '[dir](dir/) [git](submodule/)',
      '[file](foo\\_bar.md)', '\\[escaped](missing) \\\\[visible](missing.md)',
    ].join('\n'),
    README: '', 'real dir': { kind: 'dir' }, 'other.md': '# Part', dir: { kind: 'dir' },
    submodule: { kind: 'gitlink' }, 'foo_bar.md': '',
  });
  assert.deepEqual(findings.map(f => f.line), [1, 1, 3, 3, 6]);
});

test('list fences, nested fences, indented examples, empty comments and escape parity', async () => {
  const { findings } = await check({ 'doc.md': [
    '- ~~~md', '  [hidden](a)', '  ~~~', '[visible](b)',
    '- ```md', '  [hidden](c)', '  ```', '[visible](d)',
    '- outer', '  - inner', '    ```md', '    [hidden](e)', '    ```', '[visible](f)',
    '', '    [indented](g)', '\t[indented](h)', '', '[visible](i)',
    '<!--> [visible](j)', '<!---> [visible](k)', '\\\\`[hidden](l)`', '\\`[visible](m)`',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [4, 8, 14, 19, 20, 21, 23]);
});

test('unmatched ticks cannot swallow links across block boundaries', async () => {
  for (const boundary of ['# Section', '- Item', '1. Item', '---', '* * *', '___']) {
    const { findings } = await check({ 'doc.md': `before \`\n` + boundary + '\n[visible](missing)`' });
    assert.deepEqual(findings.map(f => f.line), [3], boundary);
  }
});

test('heading text excludes markup, frontmatter and list items, and honors HTML ids on any element', async () => {
  const { findings } = await check({ 'doc.md': [
    '---', 'title: YAML', '---', '- List item', '---', '## [Install][setup]', '[setup]: doc.md',
    '## Overview <a id="x"></a>', '## `` code `` and _my_func_', '## Title <img alt="noise">',
    '<div id="part"></div><h2 id="other">Other</h2><a id=foo/>',
    '[a](#install) [b](#overview) [c](#code-and-my_func) [d](#title)',
    '[e](#x) [f](#part) [g](#other) [h](#foo)', '[bad](#title-yaml)', '[bad](#list-item)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [14, 15]);
});

function gitFixture(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doc-links-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  // External bindings must reside outside the system temporary directory.
  const home = fs.mkdtempSync(path.join(os.homedir(), '.doc-links-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, OFIDD_HOME: home, XDG_CONFIG_HOME: undefined };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  if (process.platform === 'win32') env.USERPROFILE = home;
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c',
    'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args], { env, encoding: 'utf8', stdio: 'pipe' });
  const helpers = git('--exec-path').trim();
  if (path.isAbsolute(helpers) && fs.existsSync(path.join(helpers, 'git'))) {
    // Use the same Git binary for the fixture, runner and baseline reader.
    // This also bypasses slow platform launchers on each blob lookup.
    const originalPath = process.env.PATH;
    t.after(() => { process.env.PATH = originalPath; });
    env.PATH = [helpers, env.PATH].join(path.delimiter);
    process.env.PATH = env.PATH;
  }
  git('init', '-q');
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD').trim();
  };
  const inspect = async options => {
    const report = await runHygieneChecks({ repo, env, homeDir: home, checks: id, ...options });
    assert.equal(report.activeMode, options.external ? 'external' : 'in-repo');
    assert.deepEqual(report.results.map(r => r.id), [id]);
    const [result] = report.results;
    assert.equal(result.status, result.findings.length ? 'fail' : 'pass', JSON.stringify(result));
    assert.equal(report.exitCode, result.findings.length ? 1 : 0);
    return result.findings.map(f => [f.path, f.line]);
  };
  return { repo, git, write, commit, inspect };
}

test('real Git repo, worktree, external mode and commit ranges use the selected snapshot', async t => {
  const { repo, write, commit, inspect } = gitFixture(t);
  write('top.md', '# Top');
  write('docs/old/a.md', '# Old');
  write('guide.mdx', '# Before\n{/* [hidden](missing) */}');
  write('target.md', '# Regular');
  write('docs/source.md', [
    '[stale](stale.md)', '[split', 'link](/top.md)', '[ref]: missing.md',
    '[root](/top.md#top) [directory](/docs)',
  ].join('\n'));
  write('inbound.md', [
    '[old](docs/old/a.md)', '[dir](docs/old/)', '[dir](docs/old)',
    '[target](target.md)', '[heading](guide.mdx#before)', '[stale](other.mdx#old)',
    '<img src="docs/old/a.md">', '<a href="guide.mdx#before">Guide</a>',
  ].join('\n'));
  const base = commit('initial fixture');
  assert.deepEqual(await inspect({ scope: 'repo' }), [
    ['docs/source.md', 1], ['docs/source.md', 4], ['inbound.md', 6],
  ]);

  fs.rmSync(path.join(repo, 'docs/old'), { recursive: true });
  fs.unlinkSync(path.join(repo, 'target.md'));
  fs.symlinkSync('top.md', path.join(repo, 'target.md'));
  write('guide.mdx', '# After\n{/* [hidden](missing) */}\n[broken](gone.md)');
  write('docs/source.md', [
    '[stale](stale.md)', '[split', 'link](/absent.md)', '[ref]: missing.md',
    '[root](/top.md#top) [directory](/docs)', '[new][ref]', '[ok](/guide.mdx#after)',
    '[root](/top.md) [dir](/docs) [bad](/top.md/)',
  ].join('\n'));
  const worktree = [
    ['docs/source.md', 2], ['docs/source.md', 6], ['docs/source.md', 8], ['guide.mdx', 3],
    ['inbound.md', 1], ['inbound.md', 2], ['inbound.md', 3], ['inbound.md', 4], ['inbound.md', 5],
    ['inbound.md', 7], ['inbound.md', 8],
  ];
  assert.deepEqual(await inspect({ scope: 'diff' }), worktree);
  assert.deepEqual(await inspect({ scope: 'diff', external: true }),
    worktree.filter(([file, line]) => file !== 'inbound.md' || ![5, 8].includes(line)));

  const head = commit('change targets');
  fs.unlinkSync(path.join(repo, 'target.md'));
  write('target.md', '# Regular');
  write('docs/old/a.md', '# Restored');
  write('guide.mdx', '# Before');
  write('docs/source.md', '[live only](missing)');
  write('inbound.md', '');
  assert.deepEqual(await inspect({ scope: 'diff', base, head }), worktree);
});

test('distinguishes indented examples from list continuations and reference destinations', async () => {
  const { findings } = await check({ 'doc.md': [
    '    - [hidden](missing)', '    ```md', '    [hidden](bad)', '', '[visible](yes)',
    '- parent', '    [nested](missing)', '    - inner', '      ~~~md', '      [hidden](bad)',
    '      ~~~', '      [nested](missing)', '', '[label]:', '    missing.md', '[wrap [bad](bad)]',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [5, 7, 12, 14, 16]);
});

test('fences respect closing indentation and end at the boundary of a list item', async () => {
  const { findings } = await check({ 'doc.md': [
    '~~~md', '    ~~~', '[hidden](missing)', '~~~', '[visible](broken)',
    '- ~~~md', '  [hidden](missing)', '- [visible](broken)',
    '- parent', '  - child', '    ```', '    [hidden](missing)', '  - [visible](broken)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [5, 8, 13]);
});

test('empty frontmatter and greater-than signs in HTML attributes preserve prose and headings', async () => {
  const { findings } = await check({ 'doc.md': [
    '---', '---', '[visible](bad)', '---', '[visible](another)',
    '## Overview <img alt="a > b">', '[ok](#overview)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [3, 5]);
});

test('indented continuation lines remain part of open link titles', async () => {
  const { findings } = await check({ 'doc.md': [
    '[ref]: missing "first', '    second"', '', '[text][ref]', '',
    '[x](missing "title', '    continued")',
  ].join('\n') }, { changes: [{ path: 'doc.md', status: 'modified', addedLines: [2, 7] }] });
  assert.deepEqual(findings.map(f => f.line), [1, 6]);
});

test('paragraph continuations preserve indentation without opening phantom fences or headings', async () => {
  const { findings } = await check({ 'doc.md': [
    'paragraph', '    ```bash', '[visible](missing)', '', 'more text', '    # Foo', '[bad](#foo)',
    'paragraph', '    `[hidden](x)` [visible](no)', '    <!-- [hidden](x) --> [visible](no)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [3, 7, 9, 10]);
});

test('nested containers isolate fence contents, list headings and blockquote depth', async () => {
  const { findings } = await check({ 'doc.md': [
    '- - ~~~md', '    [hidden](bad)', '    ~~~', '[visible](bad)',
    '- > ~~~md', '  > [hidden](bad)', '  > ~~~', '[visible](bad)',
    '> - item', '    [indented example](hidden)', '', '1. ## Install', '[valid](#install)',
    '~~~md', '- item', '~~~', '    [example](hidden)', '', '[visible](bad)',
    '- ```md', '  > - inside', '  ```', '- [visible](bad)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [4, 8, 19, 23]);
});

test('setext and thematic breaks reset paragraphs even with trailing spaces', async () => {
  for (const marker of ['===  ', '***  ', '___  ', '---  ', '* * *  ']) {
    const { findings } = await check({ 'doc.md': ['paragraph', marker, '    [hidden](bad)', '[visible](bad)'].join('\n') });
    assert.deepEqual(findings.map(f => f.line), [4], marker);
  }
});

test('JSX whitespace on either side of a comment preserves later MDX links', async () => {
  const { findings } = await check({ 'doc.mdx': [
    '{ /* [hidden](bad) */ } [visible](a)', '{/* hide */ } [visible](b)',
    '{  /*', '[hidden](bad)', '*/   } [visible](c)', '{', ' /* [hidden](bad) */', '} [visible](d)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [1, 2, 5, 8]);
});

test('inline code in reference labels matches across occurrences and respects the first definition', async () => {
  const files = { 'doc.md': [
    '[a][`foo`]', '[`foo`]: missing', '[`foo`]: ignored', '[`bar`]: valid', '[`bar`]: ignored',
  ].join('\n'), valid: '' };
  const repo = await check(files);
  assert.deepEqual(repo.findings.map(f => f.line), [2]);
  const diff = await check(files, { changes: [{ path: 'doc.md', status: 'modified', addedLines: [1] }] });
  assert.deepEqual(diff.findings.map(f => f.line), [1]);
});

test('image alt text is absent from slugs and malformed outer links leave inner links visible', async () => {
  const { findings } = await check({
    'doc.md': '## Overview ![Logo](icon.png)\n[ok](#overview)\n[bad](#overview-logo)\n[outer [inner](missing.md)](unclosed',
    'icon.png': '',
  });
  assert.deepEqual(findings.map(f => f.line), [3, 4]);
  assert.match(findings[1].message, /missing\.md/);
});

test('directory and gitlink type changes agree with repo scope and swaps invalidate inbound paths', async () => {
  const files = {
    'doc.md': [
      '[dir](dir/) [sub](sub/) [dir](dir) [sub](sub)', '[file](docs)', '[old directory](docs/)',
      '[old file](target.md#old)', '[directory](target.md/)',
    ].join('\n'),
    dir: { kind: 'dir' }, sub: { kind: 'gitlink' }, docs: 'now a file',
    'target.md': { kind: 'dir' }, 'target.md/a.md': '',
  };
  const changes = [
    { path: 'dir', status: 'typechange' }, { path: 'sub', status: 'typechange' },
    { path: 'docs/item.md', status: 'deleted' }, { path: 'docs', status: 'added' },
    { path: 'target.md', status: 'deleted' }, { path: 'target.md/a.md', status: 'added' },
  ];
  const repo = await check(files);
  assert.deepEqual(repo.findings.map(f => f.line), [3, 4]);
  assert.deepEqual((await check(files, { changes })).findings, repo.findings);
});

test('real Git attributes removed anchors, unmasked links, definitions and uses without activating stale debt', async t => {
  const { write, commit, inspect } = gitFixture(t);
  const before = [
    '# Here', '<div id="removed" />', '[stale](#never)', '[ref][x]', '[x]: valid', '[x]: missing',
    'old prose', '[self](#removed)',
  ];
  write('doc.mdx', before.join('\n'));
  write('valid', '');
  const usages = ['[Guide][docs]', '[DOCS][]', '![image][Docs]', '[docs]', '[unrelated][stale]',
    '[Guide][`one', 'two', 'three`]', ''];
  write('refs.md', [...usages, '[docs]: valid', '[`one two three`]: valid'].join('\n'));
  write('inbound.md', [
    '[stale](doc.mdx#never)', '[was valid](doc.mdx#removed)',
    '[pre-existing](headings.md#foo)', '[removed](headings.md#first-second)',
  ].join('\n'));
  const file = process.platform === 'win32' ? '0.mdx' : ':(glob)*.mdx';
  const masked = [
    '[stale](missing)', '~~~md', '[unmasked](missing)', '~~~', '{/*', '[html]: hidden.md', '*/}',
    '{ /*', '[jsx](hidden.mdx)', '*/ }', '[use]: existing', '[use]: shadowed', '[go][use]',
    '[old]: untouched', '{/*', '[new][old]', '*/}', '[stale-definition]: missing',
    '~~~', '[another](missing)', '~~~', 'unchanged prose',
    '~~~', '[duplicate](bad)', '~~~', 'between', '[duplicate](bad)',
    '{/*', '[replaced](bad)', '*/}', 'last', '[replaced](bad)',
  ];
  write(file, masked.join('\n') + '\n');
  write('existing', 'ok');
  write('headings.md', '> Foo\n---\n\nFirst\nSecond\n---\n');
  const base = commit('baseline');
  write('doc.mdx', before.join('\n').replace('old prose', 'new prose') + '\n');
  assert.deepEqual(await inspect({ scope: 'diff' }), []);
  assert.deepEqual(await inspect({ scope: 'diff', external: true }), []);
  write('doc.mdx', before.filter(line => !line.startsWith('<div') && line !== '[x]: valid').join('\n'));
  write('refs.md', usages.join('\n').replace('[Guide][docs]', '[new manual][DOCS]'));
  const delimiters = new Set(['~~~md', '~~~', '{/*', '*/}', '{ /*', '*/ }', '[use]: existing']);
  write(file, masked.slice(0, -1).filter(line => !delimiters.has(line)).join('\n') + '\n');
  write('headings.md', '> Bar\n---\n\nChanged\nSecond\n---\n');
  const expected = [2, 3, 4, 5, 8, 10, 12, 15].map(line => [file, line]);
  expected.push(['doc.mdx', 4], ['doc.mdx', 6], ['inbound.md', 2], ['inbound.md', 4],
    ['refs.md', 1], ['refs.md', 2], ['refs.md', 3], ['refs.md', 4], ['refs.md', 6]);
  assert.deepEqual(await inspect({ scope: 'diff' }), expected);
  const head = commit('remove masks, first definitions and anchors');
  write(file, '');
  write('doc.mdx', '# unrelated checkout');
  assert.deepEqual(await inspect({ scope: 'diff', base, head }), expected);
});

test('linked images contribute neither their alt text nor their destination to a heading slug', async () => {
  const { findings } = await check({
    'doc.md': [
      '# Overview [![Logo](icon.png)](https://example.com)', '[ok](#overview)',
      '# Overview [![Logo][icon]](https://example.com)', '[ok](#overview-1)', '[icon]: icon.png',
      '# [Install ![Logo](icon.png)](doc.md)', '[ok](#install)',
    ].join('\n'),
    'icon.png': '',
  });
  assert.deepEqual(findings, []);
});

test('unborn HEAD accepts new documents and treats modified documents without a baseline as new', async t => {
  const { repo, git, write, inspect } = gitFixture(t);
  const files = { 'staged.md': '[new](missing.md)', 'untracked.mdx': '[bad](absent)' };
  for (const [file, content] of Object.entries(files)) write(file, content);
  git('add', 'staged.md');
  assert.deepEqual(await inspect({ scope: 'diff' }), [['staged.md', 1], ['untracked.mdx', 1]]);

  // Git normally reports staged additions here. Also exercise the reader's
  // missing-base branch with a modified-file inventory and a real unborn HEAD.
  const { ctx } = snapshot(files, { changes: [{ path: 'staged.md', status: 'modified', addedLines: [] }] });
  const result = await run({ ...ctx, repoRoot: repo });
  assert.deepEqual(result.findings.map(f => f.path), ['staged.md']);
});

test('MDX comments inside expressions leave JSX links visible and JS strings opaque', async () => {
  const { findings } = await check({ 'doc.mdx': [
    '{/* comment */ <Link href="missing" />}', '[visible](after)',
    '{ /* [hidden](no) */ "[ignored](not-a-link)" }', '{/* hidden */ } [visible](last)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [1, 2, 4]);
});

test('Setext slugs consume the whole paragraph within one container', async () => {
  const { findings } = await check({ 'doc.md': [
    '> Foo', '---', '', 'First', 'Second', '---', '', '> Quoted', '> Words', '> ===',
    '', '- List', '  Heading', '  ---', '', 'Separate', '> ---', '',
    '[ok](#first-second) [ok](#quoted-words) [ok](#list-heading)',
    '[bad](#foo)', '[bad](#second)', '[bad](#words)', '[bad](#separate)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [20, 21, 22, 23]);
});

test('short Setext underlines take precedence over list markers and close the paragraph', async () => {
  for (const underline of ['-', '--', '=', '==']) {
    const { findings } = await check({
      'doc.md': ['Title', underline, '    [code](missing)', '[ok](#title)', '[visible](bad)'].join('\n'),
    });
    assert.deepEqual(findings.map(f => f.line), [5], underline);
  }
});

test('innermost links win over outer links, while linked images keep both targets', async () => {
  const { findings } = await check({
    'doc.md': [
      '[outer [inner](missing)](exists)', '[outer [inner](exists)](ignore-me)',
      '[outer [plain] words](outer)', '[![alt](image)](target)',
      '[outer [inner][id]](ignore-ref)', '[id]: broken-ref',
    ].join('\n'), exists: '',
  });
  assert.deepEqual(findings.map(f => f.message.split(': ').at(-1)), ['missing', 'outer', 'image', 'target', 'broken-ref']);
});

test('Setext heading paragraphs exclude definitions and comments and retain lazy quote continuations', async () => {
  const { findings } = await check({
    'doc.md': [
      'first', '<!-- comment -->', 'Title', '---', '[ok](#title)', '',
      '[ref]: ok', 'Second', '---', '[ok](#second)', '',
      '> first', 'next', '> ---', '[ok](#first-next)', '',
      '[ref2]:', '  ok "continued"', 'Third', '--', '[ok](#third)',
    ].join('\n'), ok: '',
  });
  assert.deepEqual(findings, []);
});

test('HTML and MDX static attributes support outbound, inbound and line-bounded checks', async () => {
  const files = {
    'docs/page.mdx': [
      '<img src="../assets/lost.png" />', '<A href=\'guide.md#absent\'>guide</A>',
      '<a href="guide.md#here">valid</a>', '<Image', '    src = "lost.jpg"', '    alt="src=ignore" />',
      '<Link href={route} /> <Image src={getAsset()} />', '<a data-href="ignore" title=" href=ignore ">text</a>',
      '<a HREF="https://example.org"><IMG SRC="//host/img" /></a>', '<Link href={"gone.md"} />',
      '<img alt="[sample](ignore)" src="/ok.png" />', '<a href="../../outside">outside</a>',
      '<a href="guide.md#here" title=">">OK</a>', '<Component src={base + "/icon"} />',
    ].join('\n'),
    'docs/guide.md': '# Here', 'ok.png': '',
    'readme.md': '<img src="assets/lost.png"> <a href="docs/guide.md#here">text</a>',
  };
  const repo = await check(files);
  assert.deepEqual(repo.findings.map(f => [f.path, f.line]), [
    ['docs/page.mdx', 1], ['docs/page.mdx', 2], ['docs/page.mdx', 5],
    ['docs/page.mdx', 10], ['docs/page.mdx', 12], ['readme.md', 1],
  ]);
  const diff = await check(files, { changes: [
    { path: 'assets/lost.png', status: 'deleted' }, { path: 'assets/moved.png', status: 'added' },
    { path: 'docs/page.mdx', status: 'modified', addedLines: [5] },
  ] });
  assert.deepEqual(diff.findings.map(f => [f.path, f.line]), [
    ['docs/page.mdx', 1], ['docs/page.mdx', 5], ['readme.md', 1],
  ]);
});

test('preformatted blocks, comments, spans and fences hide Markdown and HTML without shifting lines', async () => {
  const { findings } = await check({ 'doc.md': [
    '<pre><code>', '[example](gone.md)', '<img src="gone">', '[x]: gone', '# Hidden', '</code></pre>',
    '<PRE class="demo">[sample](bad)</PRE> [visible](missing)', '<prelude> [visible](missing)',
    '`<pre>` <!-- <img src="gone"> -->', '~~~', '<pre>', '~~~',
    '<img src="visible"> [bad](#hidden)', '<pre>[x](bad)</pre><a href="bad">visible</a>',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [7, 8, 13, 13, 14]);
});

test('angle destinations with queries or tag-like names remain Markdown links', async () => {
  const { findings } = await check({ 'doc.md': [
    '[query](<missing.md?x=1>)', '[pre](<pre>)', '[ref]: <pre>', '[after](bad)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [1, 2, 3, 4]);
});

test('adjacent brackets fall back to inline links only when the reference is undefined', async () => {
  const { findings } = await check({ 'doc.md': [
    '[v1][Guide](gone.md)', '[v1][Valid](ignored.md)', '[valid]: doc.md',
    '[a][b][c](lost.md)', '[v1][Guide](doc.md)', '[v1][Guide](missing "title")',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [1, 4, 6]);
});

test('extractors decode named and numeric references in targets, HTML ids and heading text', async () => {
  const { findings } = await check({
    'doc.markdown': [
      '[doc](R&amp;D.md#caf&#233;)', '[ref]: R&#38;D.md#part-2', '<a href="R&amp;D.md#x&amp;y">ok</a>',
      '[hex](R&#x26;D.md#caf%C3%A9)', '[broken](R&amp;D.md#missing)', '[bad](&#x2e;&#46;/outside)',
      '[invalid](#&#x110000;)', '[code](R&amp;D.md#amp)',
    ].join('\n'),
    'R&D.md': '# Caf&#xE9;\n# Part &#50;\n<a id="x&amp;y"></a>\n# `&amp;`',
  });
  assert.deepEqual(findings.map(f => f.line), [5, 6, 7]);
  assert.match(findings[1].message, /escapes/);
});

test('multiline code spans and comments preserve Setext paragraphs and single join spaces', async () => {
  const { findings } = await check({ 'doc.md': [
    'First `two', 'words`', '---', '[ok](#first-two-words)', '',
    'Next <!--', 'hidden', '-->', 'Title', '===', '[ok](#next-title)', '[bad](#next--title)', '',
    'Before <!--', 'hidden', '-->', '---', '[ok](#before)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [12]);
});

test('image labels can contain links and shortcut references can contain escaped brackets', async () => {
  const files = { 'doc.md': [
    '![outer [inner](exists.md)](missing.png)', '![outer [inner](ignored)](exists.md)',
    '\\![outer [inner](gone)](ignored)', '[a \\[b\\]]', '[a \\[b\\]]: missing-ref',
  ].join('\n'), 'exists.md': '' };
  const repo = await check(files);
  assert.deepEqual(repo.findings.map(f => f.message.split(': ').at(-1)), ['missing.png', 'gone', 'missing-ref']);
  const diff = await check(files, { changes: [{ path: 'doc.md', status: 'modified', addedLines: [4] }] });
  assert.deepEqual(diff.findings.map(f => f.line), [4]);
});

test('HTML tags keep literal pre text and JSX expressions isolated from neighboring attributes', async () => {
  const { findings } = await check({
    'doc.md': [
      '<img alt="literal <pre>" src="gone.png">', '[real](gone.md)',
      '<pre id="sample">[ignored](bad)</pre>', '[ok](#sample)',
      '\\<img src="ignored.png"> \\<pre>', '[visible](bad)',
    ].join('\n'),
    'doc.mdx': [
      '<img alt="literal <pre>" src="gone.png" />', '[real](gone.md)',
      '<Link onClick={() => go()} href="missing.md">Guide</Link>',
      '<Link onClick={() => { show("text") }} href="missing2.md">Guide</Link>',
      '\\<img src="ignored.png" />', '[visible](bad)',
    ].join('\n'),
  });
  assert.deepEqual(findings.map(f => [f.path, f.line]), [
    ['doc.md', 1], ['doc.md', 2], ['doc.md', 6],
    ['doc.mdx', 1], ['doc.mdx', 2], ['doc.mdx', 3], ['doc.mdx', 4], ['doc.mdx', 6],
  ]);
});

test('angle destinations spanning lines take precedence over HTML tokenization', async () => {
  const { findings } = await check({ 'doc.md': [
    '[x](', '<pre>)', '[after](bad)', '[a](<my docs.md?x=1>)', '[ref]:', '  <pre>',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [1, 3, 4, 5]);
});

test('Markdown inline and definition titles keep HTML-looking text literal', async () => {
  const { findings } = await check({ 'doc.md': [
    '[link](ok "Use <pre> here") [visible](one)', '[image](ok \'<img src="ignored">\')',
    '[two](<some file> "title', 'with <script> here") [visible](two)',
    '[ref]: ok "An <a href=\'ignored\'> example"', '[ref2]: ok', '  "Another <pre> example"',
    '[visible](three)', '[bad](missing "Use <style>")',
    '> [quoted](ok', '> "<pre>")', '> [visible](four)', '[x](`placeholder` "text")',
  ].join('\n'), ok: '', 'some file': '' });
  assert.deepEqual(findings.map(f => f.line), [1, 4, 8, 9, 12]);
});

test('HTML comments respect escape parity and raw script and style bodies stay opaque', async () => {
  const { findings } = await check({ 'doc.md': [
    '\\<!--', '[visible](one)', '-->', '\\\\<!-- [hidden](missing) --> [visible](two)',
    '<script src="gone.js">', 'const text = "[example](missing.md)";', '</script> [visible](three)',
    '<STYLE id="css">a { content: "[example](missing)" }</STYLE>', '[ok](#css)',
    '<script>const html = \'<img src="ignored">\';</script> [visible](four)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [2, 4, 5, 7, 10]);
});

test('prose comparisons cannot consume links and quoted multiline tags retain physical lines', async () => {
  const { findings } = await check({ 'doc.md': [
    'If count <limit then see [guide](missing.md) -> retry.', 'A <limit', '', '[two](bad) ->',
    '> <a', '>   href="missing.md">Guide</a>', '> <img', '>   src="gone.jpg" />',
    '> > <a', '> >   href="nested.md">Nested</a>',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [1, 4, 6, 8, 10]);
});

test('inline spans end at their originating heading or paragraph boundary', async () => {
  for (const prefix of [
    '# Heading `', '> ## Heading `', '- # Heading `', 'Heading `\n===', 'text `\n<!-- break -->',
    'text `\n<PRE>example</PRE>',
  ]) {
    const { findings } = await check({ 'doc.md': prefix + '\n[visible](missing) `text`' });
    assert.deepEqual(findings.map(f => f.line), [prefix.split('\n').length + 1], prefix);
  }
  const { findings } = await check({ 'doc.md': 'text `\n> [visible](bad) `end`' });
  assert.deepEqual(findings.map(f => f.line), [2]);
});

test('only Markdown unwraps angle destinations and backslash escapes', async () => {
  const { findings, inspections } = await check({ 'doc.mdx': [
    '<a href="<url>">placeholder</a> <img src="<path>" />', '<Link href={"<url>"} />',
    '<img src="foo\\_bar.png" />', '[ok](foo\\_bar.png)', '[bad](<url>)',
  ].join('\n'), 'foo_bar.png': '' });
  assert.deepEqual(findings.map(f => f.line), [3, 5]);
  assert.ok(inspections.includes('foo\\_bar.png'));
  assert.ok(!inspections.includes('path'));
});

test('unquoted HTML URLs preserve directory intent beside self-closing anchors', async () => {
  const { findings } = await check({
    'doc.md': [
      '<a href=ok/>', '<img src=ok/>', '<a href="ok/">', '<img src="ok/"/>',
      '<a href=ok />', '<a href=dir/>', '<a id=anchor/> <a name=other/>', '[ok](#anchor) [ok](#other)',
    ].join('\n'), ok: '', dir: { kind: 'dir' },
  });
  assert.deepEqual(findings.map(f => f.line), [1, 2, 3, 4]);
});

test('raw blocks reset indentation and keep later Setext headings independent', async () => {
  for (const tag of ['pre', 'script', 'style']) {
    const { findings } = await check({ 'doc.md': [
      'Prior', '<' + tag + ' id="raw">', 'hidden', '</' + tag + '>', '    [code](missing)',
      'First', 'Second', '---', '[ok](#first-second) [ok](#raw)', '[visible](bad)',
    ].join('\n') });
    assert.deepEqual(findings.map(f => f.line), [10], tag);
  }
});

test('unresolved reference text stays literal in ATX and Setext slugs', async () => {
  const { findings } = await check({ 'doc.md': [
    '# [Alpha][Beta]', '[valid](#alphabeta)', '[bad](#alpha)', '',
    '[Gamma][Delta]', '---', '[valid](#gammadelta)', '# [Install][setup]', '[ok](#install)',
    '[setup]: doc.md', '# [Alpha][Beta]', '[valid](#alphabeta-1)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [3]);
});

test('only real Markdown destinations protect angle brackets and quoted HTML in titles', async () => {
  const { findings } = await check({ 'doc.md': [
    '[^note]: <img src="footnote.png">', 'Step [1]: <a href="step.md">go</a>',
    '\\[example](<img src="escaped.png">)', ']: <a href="stray.md">go</a>',
    '[^other]: ok "<img src=\'note.png\'>"', 'Step [2]: ok "<img src=\'step.png\'>"',
    '\\[example](ok "<img src=\'escaped2.png\'>")', '[link](ok "Use <pre> here")',
    '[label]: <some file> "Use <pre> here"', '[visible](gone.md)',
    '[valid](<pre>)', '\\\\[valid](<pre>)', '> [id]:', '>   <pre> "literal <pre>"',
  ].join('\n'), ok: '', pre: '', 'some file': '' });
  assert.deepEqual(findings.map(f => f.line), [1, 2, 3, 4, 5, 6, 7, 10]);
});

test('malformed titles cannot hide later paragraphs or unescaped parenthesized text', async () => {
  const { findings } = await check({ 'doc.md': [
    '[x](ok "open', '', '[visible](first)', 'end")', '[y]: ok \'open', '   ', '[visible](second)', "end'",
    '[z](ok (open ( [visible](third) ))', '[ok](ok (escaped \\( literal))',
    '[ok](ok "multiline', '[hidden](missing) title")', '[visible](fourth)',
  ].join('\n'), ok: '' });
  assert.deepEqual(findings.map(f => f.line), [3, 7, 9, 13]);
});

test('lazy list code spans stay inline and multiline pre tags start a new block', async () => {
  const { findings } = await check({ 'doc.md': [
    '- Use `[example](fake.md)', 'here` in docs.', '- [visible](one)', '',
    '1. Use `[example](fake.md)', 'here` too.', '', 'before `', '<pre', '  id="sample">',
    'example` [hidden](bad)', '</pre>', '[ok](#sample) [visible](two)', '',
    '- opening `', '- [visible](three) `text`',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [3, 13, 16]);
});

test('MDX module, expression, template and comment boundaries keep JSX links visible and JS strings opaque', async () => {
  const { findings } = await check({ 'doc.mdx': [
    'export const sample = "[x](file.md)" // [hidden](comment)', "import data from '[x](data.md)'", '',
    'export function Nav() {', '  // Navigation', '  return <Link href={`nav.md`}>Guide</Link>', '}', '',
    '<Code>{"[x](file.md)"}</Code> [visible](one)', '{flag ? "[x](yes)" : \'[x](no)\'}',
    '{show && <Link href="three">Go</Link>}', '{/* note */ <Link href="four" />}',
    '<Link href="five" options={{theme: {color: "red"}}}>go</Link>',
    '<Link {...{props: {a: {b: 1}}}} href={"six"} />', '<Link href={dynamic({a: {b: 1}})} />',
    '<CodeBlock>{`\n# Hidden\n- [hidden](first)\n`}</CodeBlock>',
    '```jsx', '<Link href="fenced-code.md" />', '```',
    '"[visible](seven)" [bad](#hidden)',
  ].join('\n'), 'doc.md': 'export const literal = "[visible](eight)"' });
  assert.deepEqual(findings.map(f => [f.path, f.line]), [
    ['doc.mdx', 6], ['doc.mdx', 9], ['doc.mdx', 11], ['doc.mdx', 12],
    ['doc.mdx', 13], ['doc.mdx', 14], ['doc.mdx', 23], ['doc.mdx', 23], ['doc.md', 1],
  ]);
});

test('balanced labels support nested brackets, inner links, headings and escaped closers', async () => {
  const { findings } = await check({ 'doc.md': [
    '[Map[String, List[Int]]](missing.md)', '# [Map[String, List[Int]]](ok)', '[ok](#mapstring-listint)',
    '[deep [a [b [c]]]](another)', '[outer [inner [type]](bad)](ignore)', '[a [b \\] c]](last)',
    '[Map[String, List[Int]]][ref]', '[ref]: ok', '[unclosed [inner](missing)',
  ].join('\n'), ok: '' });
  assert.deepEqual(findings.map(f => f.message.split(': ').at(-1)), ['missing.md', 'another', 'bad', 'last', 'missing']);
});

test('multiline inline masks preserve enclosing link spans without bridging real blank lines', async () => {
  const files = { 'doc.md': [
    '[Use `first', 'second', 'third`](missing.md)', '[Use <span', '  class="small"', '  id="key">tag</span>](second.md)',
    '[bad', '', 'label](ignore)', '[visible](third.md)', '[valid](#key)',
    '[Use `first', 'second', 'third`', 'here](fourth.md)', '[Use <span', ' class="wide">',
    'here</span>](fifth.md)',
    '[Use <!-- comment', 'continued', '--> text](sixth.md)',
  ].join('\n') };
  assert.deepEqual((await check(files)).findings.map(f => f.line), [1, 4, 10, 12, 16, 19]);
  const diff = await check(files, { changes: [{ path: 'doc.md', status: 'modified', addedLines: [2, 5] }] });
  assert.deepEqual(diff.findings.map(f => f.line), [1, 4]);
});

test('heading emphasis preserves escaped underscores without exposing escape characters', async () => {
  const { findings } = await check({ 'doc.md': [
    '# \\_private\\_', '[ok](#_private_)', '[bad](#private)', '# _public_', '[ok](#public)',
    '# \\*stars\\*', '[ok](#stars)', '# \\\\_italic_', '[ok](#italic)', '# `_literal_`', '[ok](#_literal_)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [3]);
});

test('a blank line inside a quote terminates a malformed title before subsequent HTML', async () => {
  const { findings } = await check({ 'doc.md': [
    '> [x](ok "open', '>', "> <img src='gone'>", '> end")', '',
    '> > [def]: ok "open', '> > ', '> > <a href=lost>Go</a>', '> > end"', '',
    '> [valid](ok "open', '> <img src=ignored> end")', '> [visible](last)',
  ].join('\n'), ok: '' });
  assert.deepEqual(findings.map(f => f.line), [3, 8, 13]);
});

test('multiline raw HTML blocks leave a lazy quote and retain their opening attributes', async () => {
  for (const tag of ['pre', 'SCRIPT', 'Style']) {
    const { findings } = await check({ 'doc.md': [
      '> paragraph', '<' + tag, '  id="sample">', '[hidden](bad)', '</' + tag + '>',
      '[ok](#sample)', '[visible](gone)',
    ].join('\n') });
    assert.deepEqual(findings.map(f => f.line), [7], tag);
  }
});

test('multiline masked reference labels resolve against single-line broken definitions', async () => {
  const files = { 'doc.md': [
    '[guide][`one', 'two', 'three`]', '[`one two three`]: gone.md', '',
    '[image][<span', '  class="a"', '  id="b">]', '[<span class="a" id="b">]: gone.png',
    '[suffix][`one', 'two', 'three`post]', '[`one two three`post]: suffix.md',
    '[break][`one', 'two', 'three`', 'post]', '[`one two three` post]: spaced.md',
  ].join('\n') };
  const diff = await check(files, { changes: [{ path: 'doc.md', status: 'modified', addedLines: [2, 7, 11, 15] }] });
  assert.deepEqual(diff.findings.map(f => f.line), [1, 6, 10, 14]);
});

test('labels, reference definitions and destinations cannot cross Markdown block boundaries', async () => {
  const { findings } = await check({ 'doc.md': [
    '- [left', '- right](missing.md)', '# [heading', 'text](ignore)', '[before', '## heading](ignore)',
    '[a](missing.md', '', ')', '- [b](', '- missing.md)', '[c](', '> missing.md)', '',
    '[d]:', '- missing.md', '[e](missing.md', '# title)', '[visible](first)',
    '- [same', '  item](second)', '[wrapped](third', ')', '> [same', '> quote](fourth)',
    '', '[reference]:', '  fifth', '[after](sixth)',
  ].join('\n') });
  assert.deepEqual(findings.map(f => f.line), [19, 20, 22, 24, 27, 29]);
});

test('static JSX templates are checked while interpolated destinations are ignored', async () => {
  const { findings, inspections } = await check({ 'doc.mdx': [
    '<Link href={`gone.md`}>Guide</Link>', '<Image src={ `missing.png` } />',
    '<Link href={`ok.md#heading`} />', '<Link href={`ok.md#absent`} />',
    '<Link href={`docs/${page}.md`} />', '<Image src={`${dir}/img.png`} />',
    '<Link href={`https://example.org`} />', '<Link href={`$name.md`} />',
  ].join('\n'), 'ok.md': '# Heading' });
  assert.deepEqual(findings.map(f => f.line), [1, 2, 4, 8]);
  assert.ok(inspections.every(file => !file.includes('${')));
});

test('inline raw tags preserve wrapped labels before and around the tag', async () => {
  for (const tag of ['pre', 'script', 'style']) {
    const raw = '<' + tag + '>[hidden](fake)</' + tag + '>';
    const { findings } = await check({ 'doc.md': [
      'Use ' + raw + ' [split', 'link](one)', '', '[See ' + raw, 'details](two)',
      '', raw, '    [indented](ignore)', '[visible](three)',
    ].join('\n') });
    assert.deepEqual(findings.map(f => f.line), [1, 4, 9], tag);
  }
});

test('prose after multiline comment closers starts a new block for wrapped links', async () => {
  const md = await check({ 'doc.md': [
    'Previous [unclosed', '<!--', '[hidden](ignore)', '--> earlier](ignore) [split',
    'link](missing.md)', '', '<!--', 'hidden', '--> [other', 'link](second.md)',
  ].join('\n') });
  assert.deepEqual(md.findings.map(f => f.line), [4, 9]);
  const mdx = await check({ 'doc.mdx': [
    '{/*', '[hidden](ignore)', '*/}', '[split', 'link](missing.md)', '', '{/*', 'hidden', '*/} [other', 'link](second.md)',
  ].join('\n') });
  assert.deepEqual(mdx.findings.map(f => f.line), [4, 9]);
});

test('invalid MDX syntax blocks in-scope repo and diff files with exact line numbers', async () => {
  const bad = {
    'unclosed-img.mdx': '# Title\n\n<img src="missing.png">',
    'bad-expr.mdx': "Pass {user's id}\n[ok](ok.md)",
    'html-comment.mdx': '# Guide\n<!-- illegal in MDX -->',
    'unclosed-tag.mdx': '<Link href="a.md"',
  };
  const expected = [
    ['unclosed-img.mdx', 3], ['bad-expr.mdx', 1], ['html-comment.mdx', 2], ['unclosed-tag.mdx', 1],
  ];
  const repo = await check(bad);
  assert.deepEqual(repo.findings.map(f => [f.path, f.line]), expected);
  for (const f of repo.findings) assert.match(f.message, /^Invalid MDX syntax:/);

  const changes = Object.keys(bad).map(path => ({ path, status: 'added', addedLines: null }));
  const diff = await check(bad, { changes });
  assert.deepEqual(diff.findings.map(f => [f.path, f.line]), expected);
});

test('untouched invalid MDX files do not crash or block diff-mode inbound scans or baselines', async t => {
  const { findings } = await check({
    'broken.mdx': '<!-- invalid in MDX -->\n<img src="deleted.png">',
    'valid.md': '[gone](deleted.png)',
  }, {
    tracked: ['broken.mdx', 'valid.md'],
    changes: [{ path: 'deleted.png', status: 'deleted' }],
  });
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['valid.md', 1]]);

  const { write, commit, inspect } = gitFixture(t);
  write('page.mdx', '<!-- broken baseline -->\n<img src="a.png">');
  write('other.md', '# Other');
  commit('broken mdx baseline');
  write('page.mdx', '<img src="missing.png" />');
  assert.deepEqual(await inspect({ scope: 'diff' }), [['page.mdx', 1]]);
});

test('hygiene exclusions skip excluded doc-links sources in-repo only while preserving target checks and external mode', async t => {
  const files = {
    'vendor/broken.md': '# Vendor\n[dead](missing.md)',
    'fixtures/sample.md': '[dead](missing.md)',
    'docs/guide.md': '[ok](../vendor/broken.md#vendor) [broken](../vendor/broken.md#absent)',
  };
  const hygiene = {
    ignore: ['vendor/**'],
    checks: { 'doc-links': { exempt: ['fixtures/**'] }, 'doc-headers': { exempt: ['docs/guide.md'] } },
  };
  const inRepo = await run({ ...snapshot(files).ctx, hygiene });
  assert.deepEqual(inRepo.findings.map(f => [f.path, f.line]), [['docs/guide.md', 1]]);
  const external = await run({ ...snapshot(files, { activeMode: 'external' }).ctx, hygiene });
  assert.deepEqual(external.findings.map(f => [f.path, f.line]), [
    ['vendor/broken.md', 2], ['fixtures/sample.md', 1], ['docs/guide.md', 1],
  ]);

  const { git, write, commit, inspect } = gitFixture(t);
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null }, hygiene,
  }));
  const base = commit('config');
  for (const [file, content] of Object.entries(files)) write(file, content);
  assert.deepEqual(await inspect({ scope: 'diff' }), [['docs/guide.md', 1]]);
  const head = commit('docs');
  assert.deepEqual(await inspect({ scope: 'repo' }), [['docs/guide.md', 1]]);
  git('checkout', '-q', '--detach', base);
  assert.deepEqual(await inspect({ scope: 'diff', base, head }), [['docs/guide.md', 1]]);

  // Dropping hygiene exemptions in diff mode catches both untouched and modified newly un-exempted files without reopening legacy debt.
  git('checkout', '-q', '--detach', head);
  write('docs/guide.md', '[ok](../vendor/broken.md#vendor)\n');
  write('legacy/old.md', '[stale](missing.md)\n');
  const seeded = commit('seed legacy broken doc');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null },
  }));
  write('fixtures/sample.md', '[dead](missing.md)\nEdited second line.\n');
  const expected = [['fixtures/sample.md', 1], ['vendor/broken.md', 2]];
  assert.deepEqual(await inspect({ scope: 'diff' }), expected);
  const dropped = commit('drop doc-links exemptions');
  git('checkout', '-q', '--detach', seeded);
  assert.deepEqual(await inspect({ scope: 'diff', base: seeded, head: dropped }), expected);
});
