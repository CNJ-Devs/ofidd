import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatTable, HYGIENE_CHECKS, runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { inspectSetup, resolveExternalPaths } from '../../skills/ofidd/scripts/inspect-setup.mjs';
import { buildManifest, CASE_FOLD, renderTemplates } from '../../skills/ofidd/scripts/render-templates.mjs';
import { createGitReader, fileModes, hunkLines, patchHunks } from '../../skills/ofidd/scripts/utils/git.mjs';
import { externalKeys, externalMarkers, externalSpan } from '../../skills/ofidd/scripts/utils/external-keys.mjs';
import { createGitFixture } from '../helpers/git-fixture.mjs';

const script = new URL('../../skills/ofidd/scripts/check-hygiene.mjs', import.meta.url);
const ids = [
  'doc-headers', 'doc-links', 'empty-placeholders', 'duplicate-entrypoints',
  'git-tracking-boundary', 'review-notes', 'todo-anchors',
];
const warn = { severity: 'warn', path: 'a.txt', line: null, message: 'warning', fix: 'fix' };
const block = { severity: 'block', path: 'b.txt', line: 1, message: 'blocking' };
const check = (id, status, ...findings) => ({ id, run: async () => ({ status, findings }) });

function fixture(t) {
  const { repo, home, env, git, write, commit, runNode: node, runCli } = createGitFixture(t, {
    prefix: 'hygiene-', homePrefix: '.ofidd-hygiene-test-',
  });
  const cli = (...args) => runCli(script, ...args);
  const run = options => runHygieneChecks({ repo, env, homeDir: home, ...options });
  const context = async (options = {}) => {
    let captured;
    const report = await run({
      ...options,
      modules: [{ id: 'probe', run(ctx) { captured = ctx; return { status: 'pass', findings: [] }; } }],
    });
    assert.equal(report.exitCode, 0, JSON.stringify(report.results));
    return captured;
  };
  return { repo, home, env, git, write, commit, cli, node, run, context };
}

test('Git utility preserves NUL-delimited paths, LF-only hunks, and no-lazy-fetch defaults', t => {
  const file = 'folder/a\tb\nc';
  const entries = '100644 blob abc\t' + file + '\0' + '120000 blob def\tlink\0';
  assert.deepEqual([...fileModes(entries)], [[file, '100644'], ['link', '120000']]);
  const patch = '@@ -1 +1 @@ title\n+@@ -1 +99 @@\n@@ -3,2 +2,0 @@\n@@ -6,0 +5,2 @@\n';
  for (const sep of ['\r', '\u2028', '\u2029']) {
    assert.deepEqual([...patchHunks(`+text${sep}@@ -1 +99 @@`)], []);
  }
  const hunks = [...patchHunks(patch)];
  assert.deepEqual(hunks.map(hunk => [...hunkLines(hunk)]), [[1], [], [5, 6]]);
  assert.deepEqual(hunks.map(({ oldStart, oldCount }) => [oldStart, oldCount]), [[1, 1], [3, 2], [6, 0]]);

  // Verify createGitReader and offline check-hygiene preserve GIT_NO_LAZY_FETCH=1 on every Git call.
  const { repo, write, commit, run } = fixture(t);
  write('README.md', '# ok\n');
  const base = commit('base');
  write('README.md', '# ok\nmore\n');
  const head = commit('head');
  const seen = [];
  const origExecFileSync = childProcess.execFileSync;
  const origSpawnSync = childProcess.spawnSync;
  const spyExec = t.mock.method(childProcess, 'execFileSync', (cmd, args, opts) => {
    if (cmd === 'git') seen.push(opts?.env?.GIT_NO_LAZY_FETCH ?? 'MISSING');
    return origExecFileSync(cmd, args, opts);
  });
  const spySpawn = t.mock.method(childProcess, 'spawnSync', (cmd, args, opts) => {
    if (cmd === 'git') seen.push(opts?.env?.GIT_NO_LAZY_FETCH ?? 'MISSING');
    return origSpawnSync(cmd, args, opts);
  });
  syncBuiltinESMExports();
  t.after(() => { spyExec.mock.restore(); spySpawn.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(createGitReader(repo)('rev-parse', '--is-inside-work-tree').trim(), 'true');
  return run({ scope: 'diff', base, head, offline: true, checks: 'doc-links' }).then(() => {
    assert.ok(seen.length >= 2);
    assert.ok(seen.every(v => v === '1'), `expected GIT_NO_LAZY_FETCH=1 on all Git calls, saw: ${seen.join(',')}`);
  });
});

test('external key utility separates marker words inside tracker keys from conditions', () => {
  const keyPattern = 'TODO-[0-9]+';
  const keys = externalKeys({ keyPattern, prefixes: ['TODO-'], valid: ref => /^TODO-[0-9]+$/.test(ref) });
  const body = 'FIXME (TODO-42): retry';
  assert.deepEqual(externalMarkers(body, keys).map(match => match[0]), ['FIXME']);
  assert.deepEqual(externalSpan(' (TODO-42): retry', keys), { ref: 'TODO-42', condition: true });
  assert.deepEqual(externalSpan(' (TODO-42)', keys), { ref: 'TODO-42', condition: false });
});

for (const id of ['todo-anchors', 'review-notes']) {
  test(`${id} uses the sanitized Git environment and literal pathspecs`, async t => {
    const { repo, git, write, commit } = fixture(t);
    const file = 'a[1].js';
    const source = '// TODO(#4): finish migration\n';
    write(file, source);
    commit('baseline');
    const updated = source + '// @review-note IO: Closing early drops writes.\n';
    write(file, updated);
    git('add', '-A');

    const calls = [];
    const original = childProcess.execFileSync;
    const spy = t.mock.method(childProcess, 'execFileSync', (command, args, options) => {
      if (command === 'git') calls.push({ args, env: options.env });
      return original(command, args, options);
    });
    const saved = process.env;
    try {
      process.env = { ...saved, GIT_EXEC_PATH: git('--exec-path').trim(), GIT_DIR: 'wrong',
        LANG: 'fr_FR', LC_ALL: 'fr_FR', LANGUAGE: 'fr', LC_MESSAGES: 'fr_FR' };
      syncBuiltinESMExports();
      const result = await HYGIENE_CHECKS.find(check => check.id === id).run({
        repoRoot: repo, scope: 'diff', snapshotMode: 'worktree',
        activeMode: id === 'todo-anchors' ? 'in-repo' : 'external',
        changes: [{ path: file, status: 'modified', addedLines: [2] }],
        inspectFile: () => ({ kind: 'file' }), readFile: () => updated,
      });
      assert.equal(result.status, id === 'todo-anchors' ? 'pass' : 'fail');
      assert.ok(calls.some(({ args }) => args.includes('cat-file')));
      assert.ok(calls.some(({ args }) => args.includes(file) && args.includes('-U0')));
      for (const { args, env } of calls) {
        assert.equal(env.GIT_EXEC_PATH, process.env.GIT_EXEC_PATH);
        assert.equal(env.GIT_DIR, undefined);
        assert.equal(env.LC_ALL, 'C');
        assert.equal(env.LANG, 'C');
        assert.equal(env.LANGUAGE, undefined);
        assert.equal(env.LC_MESSAGES, undefined);
        assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
        if (id === 'todo-anchors') assert.equal(env.GIT_NO_LAZY_FETCH, '1');
        assert.ok(args.includes('--literal-pathspecs'));
      }
    } finally {
      process.env = saved;
      spy.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test('CLI registers seven modules, validates every selection and keeps registry order', async t => {
  const { cli } = fixture(t);
  assert.ok(Object.isFrozen(HYGIENE_CHECKS));
  assert.deepEqual(HYGIENE_CHECKS.map(check => check.id), ids);
  for (const module of HYGIENE_CHECKS) {
    assert.ok(module.description.trim());
    assert.equal(typeof module.run, 'function');
  }
  const invalid = [
    ['--unknown'], ['--checks', 'invalid', '--checks', 'doc-links'], ['--in-repo', '--external'], ['--format', 'invalid'],
  ];
  const [help, json, table] = await Promise.all([
    cli('--help'),
    cli('--offline', '--checks', 'doc-links', '--checks', 'doc-headers,doc-links', '--format', 'json'),
    cli('--format', 'table', '--checks', 'doc-links'),
    ...invalid.map(args => assert.rejects(cli(...args), err =>
      err.code === 2 && err.stdout === '' && JSON.parse(err.stderr).status === 'error', args.join(' '))),
  ]);
  assert.match(help.stdout, /Usage: check-hygiene\.mjs/);
  for (const id of ids) assert.ok(help.stdout.includes(id));
  const report = JSON.parse(json.stdout);
  assert.equal(report.scope, 'diff');
  assert.equal(report.activeMode, 'in-repo');
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.scopeFiles, []);
  assert.deepEqual(report.results.map(r => r.id), ['doc-headers', 'doc-links']);
  assert.equal(table.stdout, 'CHECK\tSTATUS\tFINDINGS\ndoc-links\tpass\t0\n');
});

test('API rejects invalid arguments, non-root paths and broken setup', async t => {
  const { run, write, repo, home } = fixture(t);
  write('nested/file');
  for (const options of [
    { checks: '' }, { checks: 'doc-links,invalid' }, { inRepo: true, externalDir: home }, { scope: 'invalid' },
    { head: 'HEAD' }, { scope: 'repo', base: 'HEAD' }, { base: 'unknown-ref' }, { repo: home },
    { repo: path.join(repo, 'nested') }, { entrypoint: '../outside' }, { externalDir: repo }, { remote: 'absent' },
  ]) await assert.rejects(run(options));
  write('.ofidd/config.json', '{');
  await assert.rejects(run({ inRepo: true }), /broken setup/);
  await assert.rejects(run({ env: { PATH: home } }), { code: 'ENOENT' });
});

test('unborn HEAD, frozen helpers, case-insensitive roots and in-repo path tracking', async t => {
  const { repo, run, write, git, commit, env } = fixture(t);
  write('.ofidd/rules.md', 'Rules');
  await assert.rejects(run({ inRepo: true }), /Untracked rules file/);
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('.ofidd/scripts/rollback-check.mjs', 'throw new Error("must not execute")');
  git('add', '.ofidd');
  write('new.txt');
  const alternate = path.join(path.dirname(repo), path.basename(repo).toUpperCase());
  const seen = [];
  const result = await run({
    repo: fs.existsSync(alternate) ? alternate : repo, inRepo: true, offline: true, entrypoint: 'CUSTOM.md',
    env: { ...env, GIT_DIR: '/invalid', GIT_WORK_TREE: '/invalid' },
    modules: ['one', 'two'].map(id => ({ id, run(ctx) { seen.push(ctx); return { status: 'pass', findings: [] }; } })),
  });
  assert.equal(result.exitCode, 0);
  const [ctx, other] = seen;
  assert.equal(ctx, other);
  assert.equal(fs.statSync(ctx.repoRoot).ino, fs.statSync(repo).ino);
  assert.equal(ctx.entrypoint, 'CUSTOM.md');
  assert.equal(ctx.rulesFile, '.ofidd/rules.md');
  assert.equal(ctx.rollbackCheckScript, '.ofidd/scripts/rollback-check.mjs');
  assert.equal(ctx.externalDir, null);
  assert.equal(ctx.offline, true);
  assert.equal(ctx.baseCommit, null);
  assert.equal(ctx.headCommit, null);
  assert.deepEqual(ctx.changes.map(c => c.status), ['added', 'added', 'added', 'untracked']);
  assert.ok(ctx.changes.every(c => c.addedLines === null));
  for (const value of [ctx, ctx.scopeFiles, ctx.allTrackedFiles, ctx.changes, ctx.changes[0], ctx.inspectFile,
    ctx.readFile, ctx.inspection, ctx.inspection.config.main]) assert.ok(Object.isFrozen(value));
  write('.ofidd/config.json', '{}');
  commit('track config');
  git('rm', '-q', '.ofidd/config.json');
  await assert.rejects(run({ inRepo: true }), /missing_ofidd_config/);
});

test('historical inventory, blob reads, and changed line numbers come from the selected commits', async t => {
  const { repo, write, git, commit, context, run } = fixture(t);
  const odd = 'nested/tab\tand\nnewline.txt';
  write('a.txt', 'one\ntwo\nthree\nfour\nfive\n');
  write(odd, 'before\n');
  write('removed');
  write('changed-type');
  const base = commit('base');
  write('a.txt', 'first\ntwo\nthree\nextra\nfour\nlast\n');
  write(odd, 'after\nsecond\n');
  git('rm', '-q', 'removed', 'changed-type');
  fs.symlinkSync('a.txt', path.join(repo, 'changed-type'));
  write('only at head');
  git('update-index', '--add', '--cacheinfo', `160000,${base},submodule`);
  git('add', 'a.txt', odd, 'changed-type', 'only at head');
  git('commit', '-qm', 'selected head');
  const head = git('rev-parse', 'HEAD').trim();
  git('rm', '-q', 'only at head', 'changed-type');
  write('changed-type', 'now regular');
  write('a.txt', 'later\n');
  write('later');
  fs.mkdirSync(path.join(repo, '.ofidd'));
  fs.symlinkSync('../a.txt', path.join(repo, '.ofidd/rules.md'));
  git('add', 'changed-type', 'later', 'a.txt', '.ofidd/rules.md');
  git('commit', '-qm', 'different checkout');
  fs.unlinkSync(path.join(repo, '.ofidd/rules.md'));
  write('staged');
  git('add', 'staged');

  const ctx = await context({ base: 'HEAD^^', head: 'HEAD^' });
  assert.equal(ctx.snapshotMode, 'commit');
  assert.equal(ctx.baseCommit, base);
  assert.equal(ctx.headCommit, head);
  assert.deepEqual(ctx.allTrackedFiles, ['a.txt', 'changed-type', odd, 'only at head', 'submodule']);
  assert.deepEqual(ctx.changes, [
    { path: 'a.txt', status: 'modified', addedLines: [1, 4, 6] },
    { path: 'changed-type', status: 'typechange', addedLines: null },
    { path: odd, status: 'modified', addedLines: [1, 2] },
    { path: 'only at head', status: 'added', addedLines: null },
    { path: 'removed', status: 'deleted', addedLines: [] },
    { path: 'submodule', status: 'added', addedLines: null },
  ]);
  assert.deepEqual(ctx.scopeFiles, ctx.changes.map(c => c.path));
  assert.ok(Object.isFrozen(ctx.changes[0].addedLines));
  assert.equal(ctx.readFile('a.txt'), 'first\ntwo\nthree\nextra\nfour\nlast\n');
  assert.equal(ctx.readFile('only at head'), 'only at head');
  assert.equal(ctx.inspectFile('a.txt').kind, 'file');
  assert.deepEqual(ctx.inspectFile('nested'), { exists: true, kind: 'dir' });
  assert.equal(ctx.inspectFile('SUBMODULE').kind, 'missing');
  for (const file of ['a.txt/child', 'changed-type/child', 'submodule/child']) {
    assert.equal(ctx.inspectFile(file).kind, 'unsafe');
    assert.throws(() => ctx.readFile(file));
  }
  assert.deepEqual(ctx.inspectFile('changed-type'), { exists: true, kind: 'symlink', symlinkTarget: 'a.txt' });
  assert.equal(ctx.inspectFile('submodule').kind, 'gitlink');
  for (const file of ['removed', 'staged', 'later']) assert.deepEqual(ctx.inspectFile(file), { exists: false, kind: 'missing' });
  for (const file of ['../outside', '.git/config', 'changed-type', 'removed', 'submodule']) assert.throws(() => ctx.readFile(file));
  write('.ofidd/rules.md');
  git('add', '.ofidd/rules.md');
  await assert.rejects(run({ base, head }), /Untracked rules file/);
  await assert.rejects(run({ base, head: 'HEAD' }), /regular file/);
});

test('worktree combines staged and unstaged edits, guards symlinks and keeps repo scope tracked', async t => {
  const { repo, write, git, commit, context } = fixture(t);
  write('a.txt', 'a\nb\nc\n');
  write('deleted');
  write('changed-type');
  const base = commit('base');
  git('update-index', '--add', '--cacheinfo', `160000,${base},submodule`);
  write('a.txt', 'A\nb\nc\n');
  write('staged');
  git('add', 'a.txt', 'staged');
  write('a.txt', 'A\nb\nC\n');
  git('rm', '-q', 'deleted');
  fs.unlinkSync(path.join(repo, 'changed-type'));
  fs.symlinkSync('a.txt', path.join(repo, 'changed-type'));
  write('nested/new\nfile');
  fs.symlinkSync('nested', path.join(repo, 'linked-dir'));
  fs.mkdirSync(path.join(repo, 'submodule'));
  const ctx = await context();
  assert.equal(ctx.snapshotMode, 'worktree');
  assert.deepEqual(ctx.changes, [
    { path: 'a.txt', status: 'modified', addedLines: [1, 3] },
    { path: 'changed-type', status: 'typechange', addedLines: null },
    { path: 'deleted', status: 'deleted', addedLines: [] },
    { path: 'linked-dir', status: 'untracked', addedLines: null },
    { path: 'nested/new\nfile', status: 'untracked', addedLines: null },
    { path: 'staged', status: 'added', addedLines: null },
    { path: 'submodule', status: 'added', addedLines: null },
  ]);
  assert.equal(ctx.inspectFile('nested').kind, 'dir');
  assert.equal(ctx.inspectFile('submodule').kind, 'gitlink');
  assert.equal(ctx.inspectFile('deleted').kind, 'missing');
  assert.equal(ctx.inspectFile('a.txt').kind, 'file');
  assert.deepEqual(ctx.inspectFile('changed-type'), { exists: true, kind: 'symlink', symlinkTarget: 'a.txt' });
  assert.equal(ctx.readFile('a.txt'), 'A\nb\nC\n');
  for (const file of ['../outside', '.git/config', 'linked-dir/new\nfile']) assert.equal(ctx.inspectFile(file).kind, 'unsafe');
  for (const file of ['deleted', 'changed-type', 'submodule', 'linked-dir/new\nfile', '.git/config']) assert.throws(() => ctx.readFile(file));
  const from = await context({ base });
  assert.equal(from.snapshotMode, 'worktree');
  assert.equal(from.headCommit, null);
  assert.deepEqual(from.scopeFiles, ['a.txt', 'changed-type', 'deleted', 'staged', 'submodule']);
  const all = await context({ scope: 'repo' });
  assert.equal(all.changes, null);
  assert.deepEqual(all.scopeFiles, ['a.txt', 'changed-type', 'staged', 'submodule']);
  assert.deepEqual(all.scopeFiles, all.allTrackedFiles);
  write('submodule/private.txt');
  const alias = CASE_FOLD ? 'SUBMODULE' : 'submodule';
  assert.equal(ctx.inspectFile(alias + '/private.txt').kind, 'unsafe');
  assert.throws(() => ctx.readFile(alias + '/private.txt'));
  if (fs.existsSync(path.join(repo, alias))) assert.equal(ctx.inspectFile(alias).kind, 'gitlink');
  fs.rmSync(path.join(repo, 'submodule'), { recursive: true });
  assert.deepEqual(ctx.inspectFile('submodule'), { exists: false, kind: 'missing' });
  fs.symlinkSync('nested', path.join(repo, 'submodule'));
  assert.deepEqual(ctx.inspectFile('submodule'), { exists: true, kind: 'symlink', symlinkTarget: 'nested' });
  fs.unlinkSync(path.join(repo, 'submodule'));
  write('submodule', 'not a directory');
  assert.equal(ctx.inspectFile('submodule').kind, 'unsafe');
  assert.throws(() => ctx.readFile('submodule'));
});

test('modified lines stay aligned across reverted, binary, mode-only and deletion-only changes', async t => {
  const { repo, git, write, commit, context } = fixture(t);
  git('config', 'diff.autoRefreshIndex', 'false');
  git('config', 'core.filemode', 'true');
  write('binary', 'old\0blob');
  write('deleted-lines', 'keep\nremove\n');
  write('mode');
  write('reverted', 'original');
  write('text', 'same\nold\n');
  commit('base');
  write('reverted', 'staged');
  git('add', 'reverted');
  write('reverted', 'original');
  write('binary', 'new\0blob');
  write('deleted-lines', 'keep\n');
  fs.chmodSync(path.join(repo, 'mode'), 0o755);
  write('text', 'same\nnew\n');
  const index = fs.readFileSync(path.join(repo, '.git/index'));
  const ctx = await context();
  assert.deepEqual(ctx.changes, ['binary', 'deleted-lines', 'mode', 'reverted', 'text'].map(path => ({
    path, status: 'modified', addedLines: path === 'text' ? [2] : [],
  })));
  const fromHead = await context({ base: 'HEAD' });
  assert.deepEqual(fromHead.changes, ctx.changes.filter(change => change.path !== 'reverted'));
  assert.deepEqual(fs.readFileSync(path.join(repo, '.git/index')), index);
});

test('external binding paths stay separate and footprint enforcement is independent of selection', async t => {
  const { repo, home, git, write, commit, run, context } = fixture(t);
  write('a.txt');
  commit('initial');
  git('remote', 'add', 'upstream', 'https://example.com/team/project.git');
  write('a.txt', 'changed');
  const externalDir = path.join(home, 'binding');
  fs.mkdirSync(path.join(externalDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(externalDir, 'rules.md'), 'Rules');
  fs.writeFileSync(path.join(externalDir, 'scripts/rollback-check.mjs'), 'throw new Error("must not execute")');
  const options = { externalDir, remote: 'upstream' };
  const snapshot = () => fs.readdirSync(repo, { recursive: true }).sort().map(name => {
    const file = path.join(repo, name);
    const stat = fs.statSync(file);
    return [name, stat.mtimeMs, stat.isFile() ? fs.readFileSync(file) : null];
  });
  const before = snapshot();
  const unbound = await context(options);
  assert.equal(unbound.activeMode, 'external');
  assert.equal(unbound.inspection.state, 'uninitialized');
  assert.equal(unbound.externalDir, null);
  assert.equal(unbound.externalRulesFile, null);
  assert.equal(unbound.externalRollbackCheckScript, null);
  fs.writeFileSync(path.join(externalDir, 'config.json'), JSON.stringify({
    version: 1, ref: 'v0.1.0', repoId: 'example.com/team/project',
  }));
  const bound = await context(options);
  assert.equal(bound.externalDir, externalDir);
  assert.equal(bound.externalRulesFile, 'rules.md');
  assert.equal(bound.externalRollbackCheckScript, 'scripts/rollback-check.mjs');
  for (const ctx of [unbound, bound]) {
    assert.equal(ctx.rulesFile, null);
    assert.equal(ctx.rollbackCheckScript, null);
    assert.equal(ctx.offline, false);
    assert.deepEqual(ctx.scopeFiles, ['a.txt']);
  }
  assert.deepEqual(snapshot(), before);
  write('ofidd.json', '{}');
  git('add', 'ofidd.json');
  const selection = { ...options, checks: 'chosen', modules: [check('chosen', 'pass'), check('other', 'pass')] };
  const report = await run({ ...selection, base: 'HEAD' });
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.results.map(r => r.id), ['external-footprint', 'chosen']);
  assert.equal(report.results[0].status, 'fail');
  assert.equal(report.results[0].findings.length, 1);
  assert.equal(report.results[0].findings[0].severity, 'block');
  assert.equal(report.results[0].findings[0].path, 'ofidd.json');
  write('ofidd.local.json', '{}');
  write('ofidd.external.json', '{}');
  write('nested/ofidd.json', '{}');
  commit('committed footprint');
  const range = await run({ ...selection, external: true, base: 'HEAD^', head: 'HEAD' });
  assert.equal(range.exitCode, 1);
  assert.equal(range.results[0].id, 'external-footprint');
  assert.deepEqual(range.results[0].findings.map(f => f.path).sort(), ['ofidd.external.json', 'ofidd.json', 'ofidd.local.json']);
  write('.ofidd/rules.md', 'Local rules');
  const withRules = commit('add in-repo rules');
  git('rm', '-q', '.ofidd/rules.md', 'ofidd.json', 'ofidd.local.json', 'ofidd.external.json');
  git('commit', '-qm', 'remove footprint');
  // The clean checkout keeps the live directory scan from satisfying the historical assertion.
  const historical = await run({ ...selection, external: true, base: 'HEAD~3', head: withRules });
  assert.equal(historical.exitCode, 1);
  assert.equal(historical.results[0].id, 'external-footprint');
  assert.deepEqual(historical.results[0].findings.map(f => f.path).sort(),
    ['.ofidd', 'ofidd.external.json', 'ofidd.json', 'ofidd.local.json']);
  assert.equal((await run({ ...selection, base: 'HEAD^', head: 'HEAD' })).exitCode, 0);
  write('.git/info/exclude', '[[:alpha:]]mp/\n');
  await assert.rejects(run(selection), /git_exclude_scan_incomplete/);
});

test('external ranges inspect committed ignore rules, rendered templates and the selected entrypoint', async t => {
  const { home, git, write, commit, run, cli } = fixture(t);
  git('remote', 'add', 'origin', 'https://example.com/team/project.git');
  const externalDir = path.join(home, 'binding');
  const entrypoint = 'GUIDE.md';
  write(entrypoint, 'Project guide');
  const base = commit('clean base');
  const copied = '.github/ISSUE_TEMPLATE/feature.yml';
  const edited = '.gitlab/merge_request_templates/Default.md';
  write(entrypoint, 'Follow ofidd here');
  write('.gitignore', '/nested/.OFIDD/\n');
  write(copied, renderTemplates('github')[copied].replaceAll('\n', '\r\n'));
  write(edited, 'Custom Commit-Locked Source Anchor');
  write('.github/pull_request_template.md', 'Project template');
  const head = commit('add external footprint');
  write('.gitignore', '[[:alpha:]]mp/\n');
  const unsupported = commit('unsupported ignore syntax');
  write(entrypoint, 'Project guide');
  write('.gitignore', '!ofidd.json\n');
  write(copied, 'Custom feature');
  write(edited, 'Custom merge request');
  commit('clean checkout');
  const options = { external: true, externalDir, base, entrypoint, checks: 'doc-links' };
  const report = await run({ ...options, head });
  assert.equal(report.activeMode, 'external');
  assert.equal(report.exitCode, 1);
  assert.equal(report.results[0].id, 'external-footprint');
  assert.deepEqual(report.results[0].findings.map(f => f.path).sort(), ['.gitignore', copied, edited, entrypoint].sort());
  assert.equal((await run({ ...options, head: 'HEAD' })).exitCode, 0);
  await assert.rejects(cli('--external', '--external-dir', externalDir, '--entrypoint', entrypoint,
    '--base', base, '--head', unsupported), err =>
    err.code === 2 && err.stdout === '' && /Unsupported POSIX/.test(JSON.parse(err.stderr).error));
});

test('committed promotion requires explicit in-repo routing and preserves dormant binding checks', async t => {
  const { repo, env, write, commit, run, cli, node } = fixture(t);
  write('src.txt');
  const base = commit('upstream');
  const repoId = 'local:' + repo;
  const { externalDir, configPath } = resolveExternalPaths({ repoId, env });
  fs.mkdirSync(externalDir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1, ref: 'v0.1.0', repoId, changeTieringPolicyFile: 'policy.json',
  }));
  const policy = path.join(externalDir, 'policy.json');
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v0.1.0', host: 'github', templates: buildManifest('github').templates,
  }));
  for (const [file, body] of Object.entries(renderTemplates('github'))) write(file, body);
  const head = commit('promote');
  assert.equal(inspectSetup(repo, { env }).externalBindingDormant, true);
  const check = () => run({ base, head, checks: 'doc-links' });
  await assert.rejects(check(), /broken setup: invalid_external_files/);
  fs.symlinkSync('config.json', policy);
  await assert.rejects(check(), /broken setup: invalid_external_files/);
  fs.unlinkSync(policy);
  for (const invalid of ['{', '{}']) {
    fs.writeFileSync(policy, invalid);
    await assert.rejects(check(), /broken setup: invalid_external_files/);
  }
  fs.writeFileSync(policy, JSON.stringify({ version: 1, dimensions: [] }));
  const implicit = await check();
  assert.equal(implicit.activeMode, 'external');
  assert.equal(implicit.results[0].id, 'external-footprint');
  assert.equal(implicit.exitCode, 1);

  const args = ['--in-repo', '--base', base, '--head', head];
  const hygiene = JSON.parse((await cli('--offline', ...args)).stdout);
  assert.equal(hygiene.activeMode, 'in-repo');
  assert.equal(hygiene.exitCode, 0);
  const invoke = async (file, ...prefix) =>
    JSON.parse((await node(fileURLToPath(new URL(file, script)), ...prefix, ...args)).stdout);
  const rollback = await invoke('run-rollback-check.mjs');
  const tiering = await invoke('evaluate-change-tiering.mjs', 'prepare');
  assert.equal(tiering.governanceSource, 'trusted_base');
  assert.equal(rollback.configured, false);
  assert.deepEqual(tiering.rollback, rollback);
});

test('external mode still flags committed entrypoint pointer and .ofidd/.gitignore on checked-out HEAD', async t => {
  const { run, write, commit, home } = fixture(t);
  const externalDir = path.join(home, 'binding');
  write('AGENTS.md', 'Project notes\n');
  const base = commit('clean external base');
  write('AGENTS.md', 'Follow OFIDD in this repo\n');
  write('.ofidd/.gitignore', 'config.local.json\nprep/\nruntime/\n');
  commit('committed external setup leak');

  const commitMode = await run({ external: true, externalDir, base, head: 'HEAD', checks: 'doc-links' });
  assert.equal(commitMode.activeMode, 'external');
  assert.equal(commitMode.exitCode, 1);
  assert.equal(commitMode.results[0].id, 'external-footprint');
  assert.deepEqual(commitMode.results[0].findings.map(f => f.path).sort(), ['.ofidd', 'AGENTS.md']);

  const worktreeMode = await run({ external: true, externalDir, base, checks: 'doc-links' });
  assert.equal(worktreeMode.activeMode, 'external');
  assert.equal(worktreeMode.exitCode, 1);
  assert.deepEqual(worktreeMode.results[0].findings.map(f => f.path).sort(), ['.ofidd', 'AGENTS.md']);

  // Without --base, external mode must never silently pass as configless in-repo.
  await assert.rejects(run({ external: true, externalDir, checks: 'doc-links' }), /broken setup: missing_ofidd_config/);

  // Unsafe global rules must still fail closed (exit 2) during external-mode transition.
  await assert.rejects(
    run({ external: true, externalDir, base, head: 'HEAD', checks: 'doc-links', env: { ...process.env, OFIDD_HOME: '~' } }),
    /broken setup: unsafe_global_rules_file/,
  );

  // Committed deletion of .ofidd/config.json must never pass via configless or from an intact checkout.
  const ofiddGitignore = fs.readFileSync(new URL('../../skills/ofidd/assets/templates/ofidd.gitignore', import.meta.url), 'utf8');
  const writeValidSetup = target => {
    target.write('AGENTS.md', 'Follow OFIDD\n');
    target.write('.ofidd/.gitignore', ofiddGitignore);
    for (const [rel, body] of Object.entries(renderTemplates('github'))) target.write(rel, body);
    target.write('.ofidd/config.json', JSON.stringify({
      version: 1, ref: 'v0.1.0', host: 'github', templates: buildManifest('github').templates,
    }));
  };
  const deletedFixture = fixture(t);
  writeValidSetup(deletedFixture);
  const withConfig = deletedFixture.commit('add config');
  fs.rmSync(path.join(deletedFixture.repo, '.ofidd/config.json'));
  const deletedCommit = deletedFixture.commit('delete config');
  await assert.rejects(
    deletedFixture.run({ base: withConfig, head: 'HEAD', checks: 'doc-links' }),
    /broken setup: missing_ofidd_config/,
  );
  // Restoring an intact in-repo setup on live HEAD must still reject historical --base/--head deletion.
  writeValidSetup(deletedFixture);
  deletedFixture.commit('restore intact setup on live checkout');
  await assert.rejects(
    deletedFixture.run({ base: withConfig, head: deletedCommit, checks: 'doc-links' }),
    /broken setup: missing_ofidd_config/,
  );

  // Staged-only external footprint leaks (AD and staged edit reverted in worktree) must be flagged in both worktree and commit-range modes.
  const stagedFixture = fixture(t);
  const stagedExt = path.join(stagedFixture.home, 'binding');
  stagedFixture.write('AGENTS.md', 'Project notes\n');
  const stagedBase = stagedFixture.commit('clean base');
  stagedFixture.write('README.md', 'clean commit\n');
  const stagedHead = stagedFixture.commit('clean head');
  stagedFixture.write('ofidd.json', '{}');
  stagedFixture.write('AGENTS.md', 'Follow OFIDD\n');
  stagedFixture.git('add', 'ofidd.json', 'AGENTS.md');
  fs.rmSync(path.join(stagedFixture.repo, 'ofidd.json'));
  stagedFixture.write('AGENTS.md', 'Project notes\n');
  for (const extra of [{}, { base: stagedBase, head: stagedHead }]) {
    const stagedReport = await stagedFixture.run({ external: true, externalDir: stagedExt, checks: 'doc-links', ...extra });
    assert.equal(stagedReport.activeMode, 'external');
    assert.equal(stagedReport.exitCode, 1);
    assert.equal(stagedReport.results[0].id, 'external-footprint');
    assert.deepEqual(stagedReport.results[0].findings.map(f => f.path).sort(), ['AGENTS.md', 'ofidd.json']);
  }

  // Diverged feature branch forked before base added .ofidd/config.json must use merge-base, not flag false deletion.
  const diverged = fixture(t);
  diverged.write('AGENTS.md', 'Follow OFIDD\n');
  const fork = diverged.commit('shared fork');
  diverged.git('checkout', '-qb', 'feature');
  diverged.write('app.txt', 'feature change\n');
  const featureHead = diverged.commit('feature commit');
  diverged.git('checkout', '-q', fork);
  writeValidSetup(diverged);
  const baseWithConfig = diverged.commit('base adds config');
  const divergedReport = await diverged.run({ base: baseWithConfig, head: featureHead, checks: 'doc-links' });
  assert.equal(divergedReport.activeMode, 'in-repo');
  assert.equal(divergedReport.exitCode, 0);
});

test('external diffs leaking .ofidd/config.json with hygiene still ignore leaked exemptions across all checks', async t => {
  const { repo, home, write, commit, run } = fixture(t);
  const externalDir = path.join(home, 'binding');
  fs.mkdirSync(externalDir, { recursive: true });
  fs.writeFileSync(path.join(externalDir, 'config.json'), JSON.stringify({
    version: 1, ref: 'v0.1.0', repoId: 'local:' + repo,
    tracker: { name: 'Team', keyPrefixes: ['ENG'] },
  }));
  write('README.md', '# Upstream\n');
  const base = commit('upstream base');
  // Leak an in-repo .ofidd/config.json declaring hygiene exemptions alongside defects under vendor/.
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v0.1.0', host: 'github', templates: { 'template.md': null },
    hygiene: {
      ignore: ['vendor/**'],
      checks: {
        'doc-headers': { exempt: ['vendor/**'] },
        'doc-links': { exempt: ['vendor/**'] },
        'empty-placeholders': { exempt: ['vendor/**'] },
        'todo-anchors': { exempt: ['vendor/**'] },
        'review-notes': { exempt: ['vendor/**'] },
      },
    },
  }));
  write('vendor/leaked-header.md', 'Owns: Scope\nExcludes: Other\nRecheck when: Changes\n\nBody.\n');
  write('vendor/empty.md', 'TBD\n');
  write('vendor/broken-link.md', '[dead](missing.md)\n');
  write('vendor/todo.js', '// TODO: missing external issue key\n');
  write('vendor/note.js', '// @review-note IO: leaks in external mode\n');
  const head = commit('leak config and defects');
  for (const extra of [{ base }, { base, head }]) {
    const report = await run({ external: true, externalDir, scope: 'diff', ...extra });
    assert.equal(report.activeMode, 'external');
    assert.equal(report.exitCode, 1);
    const byId = Object.fromEntries(report.results.map(r => [r.id, r]));
    assert.equal(byId['external-footprint'].status, 'fail');
    assert.deepEqual(byId['doc-headers'].findings.map(f => f.path), ['vendor/leaked-header.md']);
    assert.deepEqual(byId['empty-placeholders'].findings.map(f => f.path), ['vendor/empty.md']);
    assert.deepEqual(byId['doc-links'].findings.map(f => f.path), ['vendor/broken-link.md']);
    assert.deepEqual(byId['todo-anchors'].findings.map(f => f.path), ['vendor/todo.js']);
    assert.deepEqual(byId['review-notes'].findings.map(f => f.path), ['vendor/note.js']);
  }
});

test('overlapping checks isolate noise without mutating globals at import or leaving them wrapped', async t => {
  const { node } = fixture(t);
  const child = await node('--input-type=module', '-e', `
    const originalWrite = process.stdout.write;
    const originalErrWrite = process.stderr.write;
    const originalConsole = globalThis.console;
    const { runHygieneChecks } = await import(${JSON.stringify(script.href)});
    if (process.stdout.write !== originalWrite || process.stderr.write !== originalErrWrite || globalThis.console !== originalConsole) {
      throw new Error('globals mutated on import');
    }
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const slow = runHygieneChecks({ modules: [{
      id: 'slow', async run() {
        await pending;
        console.log('slow noise');
        return { status: 'pass', findings: [] };
      }
    }] });
    const report = await runHygieneChecks({ modules: [{
      id: 'noisy', async run() {
        console.log('console noise');
        await Promise.resolve();
        process.stdout.write('stream noise');
        throw new Error('fault');
      }
    }] });
    console.log(JSON.stringify(report));
    process.stdout.write('unrelated\\n');
    release();
    await slow;
    if (process.stdout.write !== originalWrite || process.stderr.write !== originalErrWrite || globalThis.console !== originalConsole) {
      throw new Error('globals not restored');
    }
  `);
  assert.match(child.stderr, /console noise\nstream noiseslow noise/);
  const [json, unrelated, end] = child.stdout.split('\n');
  assert.equal(JSON.parse(json).exitCode, 2);
  assert.equal(unrelated, 'unrelated');
  assert.equal(end, '');
});

test('interleaved rollback and hygiene runs leave stdout usable for later calls', async t => {
  const { node, write, commit } = fixture(t);
  write('.ofidd/scripts/rollback-check.mjs', `
    export default async () => {
      console.log('rollback noise');
      return { required: false, reasons: [] };
    };
  `);
  commit('configure rollback');
  const rollback = new URL('./run-rollback-check.mjs', script);
  const child = await node('--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { runHygieneChecks } from ${JSON.stringify(script.href)};
    import { runRollbackCheck } from ${JSON.stringify(rollback.href)};
    const [first, result] = await Promise.all([runHygieneChecks({ checks: 'doc-links' }), runRollbackCheck('.')]);
    assert.equal(first.exitCode, 0);
    assert.equal(result.configured, true);
    assert.equal((await runHygieneChecks({ checks: 'doc-links' })).exitCode, 0);
    process.stdout.write('ok\\n');
    console.log('done');
  `);
  assert.equal(child.stdout, 'ok\ndone\n');
  assert.equal(child.stderr, 'rollback noise\n');
});

test('lazy hygiene import during rollback preserves capture after rollback completes', async t => {
  const { node, write, commit } = fixture(t);
  write('.ofidd/scripts/rollback-check.mjs', `
    import fs from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    export default async () => {
      fs.writeFileSync('started', '');
      for (let i = 0; !fs.existsSync('release'); i++) {
        if (i === 1000) throw new Error('rollback was not released');
        await delay(10);
      }
      console.log('rollback noise');
      return { required: false, reasons: [] };
    };
  `);
  commit('configure async rollback');
  const rollback = new URL('./run-rollback-check.mjs', script);
  const child = await node('--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { runRollbackCheck } from ${JSON.stringify(rollback.href)};
    import fs from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    const running = runRollbackCheck('.');
    for (let i = 0; !fs.existsSync('started'); i++) {
      if (i === 1000) throw new Error('rollback did not start');
      await delay(10);
    }
    const { runHygieneChecks } = await import(${JSON.stringify(script.href)});
    const noisy = () => runHygieneChecks({ modules: [{
      id: 'noisy', async run() {
        console.log('console noise');
        await Promise.resolve();
        process.stdout.write('stream noise\\n');
        return { status: 'pass', findings: [] };
      }
    }] });
    assert.equal((await noisy()).exitCode, 0);
    console.log('unrelated');
    fs.writeFileSync('release', '');
    assert.equal((await running).configured, true);
    assert.equal((await noisy()).exitCode, 0);
    process.stdout.write('ok\\n');
  `);
  assert.equal(child.stdout, 'unrelated\nok\n');
  assert.equal(child.stderr, 'console noise\nstream noise\nrollback noise\nconsole noise\nstream noise\n');
});

test('table cells cannot inject columns, rows or terminal control sequences', () => {
  const table = formatTable({ results: [
    { id: 'bad\tid', status: 'error', findings: [], error: 'error\r\n\x1b' },
    { id: 'warn', status: 'pass', findings: [{ ...warn, path: 'a\nb', message: 'a\tb', fix: 'c\rd\u2028' }] },
  ] });
  const rows = table.split('\n');
  assert.equal(rows.length, 4);
  for (const row of rows) assert.equal(row.split('\t').length, 3);
  assert.equal(rows[1], 'bad\\tid\terror\terror\\r\\n\\u001b');
  assert.equal(rows[3], '  warn\ta\\nb\ta\\tb — c\\rd\\u2028');
});

test('advisories, explicit failures and blocking findings determine exit codes', async t => {
  const { run } = fixture(t);
  const advisory = await run({ modules: [check('a', 'pass', warn), check('b', 'unverified', warn)] });
  assert.equal(advisory.exitCode, 0);
  assert.deepEqual(advisory.results[1], { id: 'b', status: 'unverified', findings: [warn] });
  assert.equal((await run({ modules: [check('a', 'unverified', block)] })).exitCode, 1);
  assert.equal((await run({ modules: [check('b', 'fail', warn)] })).exitCode, 1);
});

test('invalid results fail closed and preserve valid error diagnostics across later failures', async t => {
  const { run } = fixture(t);
  const invalid = [
    null, [], undefined, {}, { status: 'unknown', findings: [] }, { status: 'pass', findings: {} },
    { status: 'pass', findings: [], extra: true }, { status: 'pass', findings: Array(1) },
    { status: 'pass', findings: [block] }, { status: 'fail', findings: [] }, { status: 'unverified', findings: [] },
    { status: 'pass', findings: [], error: undefined }, { status: 'fail', findings: [block], error: 'fault' },
    { status: 'error', findings: [] }, ...['', '  ', ' padded', 'padded ', 1].map(error => ({ status: 'error', findings: [], error })),
    ...[null, {}, { ...warn, severity: 'info' }, { ...warn, path: 42 }, { ...warn, path: '  ' }, { ...warn, path: 'a\0b' },
      { ...warn, line: 1.5 }, { ...warn, line: 0 }, { ...warn, message: '' }, { ...warn, fix: null },
      { ...warn, fix: ' \t ' }, { ...warn, extra: 1 },
    ].map(finding => ({ status: 'pass', findings: [warn, finding] })),
  ];
  const modules = invalid.map((value, i) => ({ id: String(i), run: () => value }));
  modules.push(
    { id: 'non-stringifiable', run() { throw Object.create(null); } },
    { id: 'throws', async run() { throw new Error('fault'); } },
    { id: 'explicit', run: () => ({ status: 'error', findings: [], error: 'diagnostic' }) },
    check('last', 'fail', block),
  );
  const report = await run({ modules });
  assert.equal(report.exitCode, 2);
  assert.equal(report.results.length, modules.length);
  for (const [index, value] of invalid.entries()) {
    assert.notEqual(report.results[index].error, value?.error);
  }
  for (const result of report.results.slice(0, -1)) {
    assert.equal(result.status, 'error', result.id);
    assert.ok(result.error);
    assert.deepEqual(result.findings, []);
  }
  assert.equal(report.results.at(-3).error, 'fault');
  assert.equal(report.results.at(-2).error, 'diagnostic');
  assert.equal(report.results.at(-1).status, 'fail');
});
