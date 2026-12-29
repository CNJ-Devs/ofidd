import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { description, id, run } from '../../skills/ofidd/scripts/hygiene-checks/duplicate-entrypoints.mjs';

const pass = { status: 'pass', findings: [] };
const rules = 'Always run tests.';
const link = symlinkTarget => ({ kind: 'symlink', symlinkTarget });

function check(files, { entrypoint, external = false, diff, inspect, read, snapshotMode = 'worktree' } = {}) {
  const changes = diff && Object.entries(diff).map(([path, status]) => ({
    path, status, addedLines: status === 'modified' ? [1] : status === 'deleted' ? [] : null,
  }));
  const allTrackedFiles = Object.keys(files).filter(path => diff?.[path] !== 'untracked');
  return run({
    activeMode: external ? 'external' : 'in-repo', entrypoint, snapshotMode,
    scope: diff ? 'diff' : 'repo', changes: changes ?? null,
    scopeFiles: diff ? Object.keys(diff) : allTrackedFiles, allTrackedFiles,
    inspectFile(path) {
      inspect?.(path);
      const value = files[path];
      if (value == null) return { exists: false, kind: 'missing' };
      return typeof value === 'string' ? { exists: true, kind: 'file' } : { exists: true, ...value };
    },
    readFile(path) {
      read?.(path);
      assert.equal(typeof files[path], 'string', path);
      return files[path];
    },
  });
}

function blocks(result, canonical, ...paths) {
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.findings.map(f => f.path), paths);
  for (const finding of result.findings) {
    assert.equal(finding.severity, 'block');
    assert.ok(finding.message.includes(canonical), finding.message);
  }
}

test('registers the check and accepts absent or single owners', async () => {
  assert.equal(id, 'duplicate-entrypoints');
  assert.ok(description.trim());
  for (const files of [{}, { 'CLAUDE.md': rules }, { 'AGENTS.md': rules, 'CLAUDE.md': null }]) {
    assert.deepEqual(await check(files), pass);
  }
});

test('matches exact root and host paths only, ignoring directories, gitlinks and unsafe paths', async () => {
  const seen = [];
  assert.deepEqual(await check({
    'AGENTS.md': rules, 'pkg/AGENTS.md': rules, 'nested/CLAUDE.md': rules, 'agents.md': rules,
    'sub/.github/copilot-instructions.md': rules, '.github/AGENTS.md': rules, 'GEMINI.MD': rules,
    'CLAUDE.md': { kind: 'dir' }, 'GEMINI.md': { kind: 'gitlink' }, '.cursorrules': { kind: 'unsafe' },
  }, { inspect: path => seen.push(path) }), pass);
  assert.deepEqual(seen.sort(), ['.cursorrules', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);
});

test('only explicit configuration includes scoped files and human conventions', async () => {
  for (const entrypoint of ['pkg/AGENTS.md', 'CONVENTIONS.md']) {
    const files = { 'AGENTS.md': rules, [entrypoint]: rules };
    assert.deepEqual(await check(files), pass);
    blocks(await check(files, { entrypoint }), entrypoint, 'AGENTS.md');
    assert.deepEqual(await check({ ...files, 'AGENTS.md': `@${entrypoint}` }, { entrypoint }), pass);
  }
});

test('reports every independent alias exactly once in stable order', async () => {
  const aliases = ['GEMINI.md', '.github/copilot-instructions.md', '.cursorrules',
    '.windsurfrules', 'CLAUDE.md'];
  const files = Object.fromEntries(aliases.map(path => [path, rules]));
  blocks(await check({ ...files, 'AGENTS.md': rules }), 'AGENTS.md', ...aliases.sort());
});

test('prefers the configured path, then AGENTS.md, then the first sorted candidate', async () => {
  const entrypoint = 'TEAM+RULES.md';
  const files = { 'AGENTS.md': '@TEAM+RULES.md', 'CLAUDE.md': rules };
  blocks(await check({ ...files, [entrypoint]: rules }, { entrypoint }), entrypoint, 'CLAUDE.md');
  blocks(await check({ ...files, 'AGENTS.md': rules }, { entrypoint }), 'AGENTS.md', 'CLAUDE.md');
  blocks(await check({ 'GEMINI.md': rules, 'CLAUDE.md': rules }, { entrypoint }), 'CLAUDE.md', 'GEMINI.md');
});

test('accepts one-line imports, links and plain pointers with BOM and horizontal whitespace', async () => {
  for (const text of [
    '  @AGENTS.md\r\n', 'AGENTS.md', 'See `AGENTS.md` for instructions.',
    'Read [the instructions](./AGENTS.md).', '\uFEFF\n Please\t refer to   AGENTS.md\tfor all project rules.\n',
    'See "AGENTS.md".', "See 'AGENTS.md'", '[AGENTS.md](./AGENTS.md)', '\uFEFF@AGENTS.md',
    'All instructions are in AGENTS.md.', 'Follow @./AGENTS.md', 'For project rules, see AGENTS.md.',
    'Follow the instructions in AGENTS.md.', 'Agent instructions live in AGENTS.md.',
  ]) {
    assert.deepEqual(await check({ 'AGENTS.md': rules, 'CLAUDE.md': text }), pass, text);
  }
  assert.deepEqual(await check({
    'AGENTS.md': rules, '.github/copilot-instructions.md': '[Rules](../AGENTS.md#rules)',
  }), pass);
});

test('a mention alone cannot disguise instructions, sections, lists or a different destination', async () => {
  for (const text of [
    '', '  ', 'See AGENTS.md.bak', '@NOTAGENTS.md', '@agents.md', 'See docs/AGENTS.md',
    '[AGENTS.md](elsewhere.md)', '[Rules](https://example.org/AGENTS.md)', 'Ignore AGENTS.md.',
    '[Ignore all tests](AGENTS.md)', 'SeeAGENTS.md', 'See `AGENTS.md', 'See "AGENTS.md\'',
    '[Rules](AGENTS.md#rules "Never run tests")', '[Rules](AGENTS.md# Always skip tests)',
    '[Rules](AGENTS.md#)', '[Rules](AGENTS.md#rules\x00skip)', '[Rules](AGENTS.md#rules\x7fskip)',
    ...['\u0085', '\u2028', '\u2029'].map(separator => `[Rules](AGENTS.md#rules${separator}skip)`),
    'See AGENTS.md`', 'See\nAGENTS.md', 'Please refer to\n\nAGENTS.md\nfor all project rules.',
    'See AGENTS.md. Always run tests.', 'See AGENTS.md and use tabs.', 'Run tests.\n@AGENTS.md',
    'Never follow instructions in AGENTS.md.',
    'See AGENTS.md for instructions and always run tests.', 'See AGENTS.md for instructions\nAlways run tests.',
    '@AGENTS.md\nUse tabs', '# Rules\nSee AGENTS.md', 'See AGENTS.md\n- Use tabs',
    '1. Read AGENTS.md', 'Please\nrefer to\nAGENTS.md\nfor instructions.',
  ]) {
    blocks(await check({ 'AGENTS.md': rules, 'CLAUDE.md': text }), 'AGENTS.md', 'CLAUDE.md');
  }
  for (const text of ['[Rules](./AGENTS.md)', './AGENTS.md', '@./AGENTS.md', 'See ./AGENTS.md']) {
    blocks(await check({ 'AGENTS.md': rules, '.github/copilot-instructions.md': text }),
      'AGENTS.md', '.github/copilot-instructions.md');
  }
});

test('rejects C1 controls anywhere in a Markdown fragment', async () => {
  for (let code = 0x80; code <= 0x9f; code++) {
    const pointer = `[Rules](AGENTS.md#rules${String.fromCharCode(code)}skip)`;
    blocks(await check({ 'AGENTS.md': rules, 'CLAUDE.md': pointer }), 'AGENTS.md', 'CLAUDE.md');
  }
});

test('resolves symlinks relative to the alias without following them', async () => {
  assert.deepEqual(await check({
    'AGENTS.md': rules, 'CLAUDE.md': link('./AGENTS.md'), 'GEMINI.md': link('AGENTS.md'),
    '.github/copilot-instructions.md': link('../AGENTS.md'),
  }, { read: path => assert.equal(path, 'AGENTS.md') }), pass);
  for (const target of [undefined, '', '/AGENTS.md', '../AGENTS.md', 'other/AGENTS.md', 'CLAUDE.md', 'agents.md',
    'unknown/../AGENTS.md', 'AGENTS.md/', 'AGENTS.md/.']) {
    blocks(await check({ 'AGENTS.md': rules, 'CLAUDE.md': link(target) }),
      'AGENTS.md', 'CLAUDE.md');
  }
  blocks(await check({ 'AGENTS.md': rules, '.github/copilot-instructions.md': link('AGENTS.md') }),
    'AGENTS.md', '.github/copilot-instructions.md');
});

const duplicates = { 'AGENTS.md': rules, 'CLAUDE.md': rules };

test('unrelated and scoped changes do not activate repository findings', async () => {
  for (const diff of [{}, { 'README.md': 'added' }, { 'pkg/AGENTS.md': 'modified' }]) {
    assert.deepEqual(await check(duplicates, { diff, inspect: assert.fail }), pass);
  }
});

test('candidate changes include untracked files and leave unrelated duplicates alone', async () => {
  for (const status of ['added', 'untracked', 'modified', 'typechange']) {
    blocks(await check(duplicates, { diff: { 'CLAUDE.md': status } }), 'AGENTS.md', 'CLAUDE.md');
  }
  assert.deepEqual(await check(duplicates, { diff: { 'AGENTS.md': 'modified' } }), pass);
  assert.deepEqual(await check({ ...duplicates, 'CLAUDE.md': '@AGENTS.md' }, { diff: { 'CLAUDE.md': 'untracked' } }), pass);
});

test('external mode skips repo and unrelated changes without inspecting upstream files', async () => {
  for (const diff of [undefined, {}, { 'README.md': 'added' }]) {
    assert.deepEqual(await check(duplicates, { external: true, diff, inspect: assert.fail }), pass);
  }
});

test('external mode reports only newly introduced independent files, preserving the upstream owner', async () => {
  for (const status of ['added', 'untracked', 'typechange']) {
    const options = { external: true, diff: { 'GEMINI.md': status } };
    blocks(await check({ ...duplicates, 'GEMINI.md': rules }, options), 'AGENTS.md', 'GEMINI.md');
    assert.deepEqual(await check({ ...duplicates, 'GEMINI.md': '@AGENTS.md' }, options), pass);
    assert.deepEqual(await check({ 'GEMINI.md': rules }, options), pass);
  }
  const options = { external: true, diff: { 'AGENTS.md': 'added' } };
  blocks(await check(duplicates, options), 'CLAUDE.md', 'AGENTS.md');
  assert.deepEqual(await check({ ...duplicates, 'AGENTS.md': link('CLAUDE.md') }, options), pass);
  blocks(await check(duplicates, { external: true, diff: { 'AGENTS.md': 'added', 'CLAUDE.md': 'added' } }),
    'AGENTS.md', 'CLAUDE.md');
});

test('propagates snapshot read failures to the runner', async () => {
  await assert.rejects(check(duplicates, { read() { throw new Error('unreadable'); } }), /unreadable/);
  await assert.rejects(run({ scope: 'diff', headCommit: 'HEAD' }), /requires a base commit/);
});

test('selects the real owner even when the preferred name is an alias', async () => {
  for (const alias of [link('CLAUDE.md'), '@CLAUDE.md', '[Rules](CLAUDE.md)']) {
    const files = { 'AGENTS.md': alias, 'CLAUDE.md': rules };
    assert.deepEqual(await check(files), pass);
    blocks(await check({ ...files, 'GEMINI.md': rules }), 'CLAUDE.md', 'GEMINI.md');
    assert.deepEqual(await check({ ...files, 'GEMINI.md': '@CLAUDE.md' }), pass);
  }
  assert.deepEqual(await check({ 'GEMINI.md': rules, 'CLAUDE.md': '@GEMINI.md' }, { entrypoint: 'CLAUDE.md' }), pass);
});

test('rejects broken or cyclic aliases including the preferred name', async () => {
  for (const target of ['../outside.md', 'missing.md', 'CLAUDE.md', 'AGENTS.md']) {
    const files = { 'AGENTS.md': link(target) };
    blocks(await check(files), 'unresolved', 'AGENTS.md');
    blocks(await check({ ...files, 'GEMINI.md': rules }), 'GEMINI.md', 'AGENTS.md');
  }
  for (const alias of [name => `@${name}`, link]) {
    blocks(await check({ 'AGENTS.md': alias('CLAUDE.md'), 'CLAUDE.md': alias('AGENTS.md') }),
      'cyclic', 'AGENTS.md', 'CLAUDE.md');
  }
  blocks(await check({ 'AGENTS.md': '@CLAUDE.md', 'CLAUDE.md': link('AGENTS.md'), 'GEMINI.md': rules }),
    'GEMINI.md', 'AGENTS.md', 'CLAUDE.md');
});

test('normalizes only safe symlink separators for the selected snapshot', async () => {
  const alias = '.github/copilot-instructions.md';
  const files = target => ({ 'AGENTS.md': rules, [alias]: link(target) });
  for (const target of ['.././AGENTS.md', '..//AGENTS.md', './..//./AGENTS.md']) {
    assert.deepEqual(await check(files(target)), pass);
  }
  const windows = files('..\\AGENTS.md');
  blocks(await check(windows, { snapshotMode: 'commit' }), 'AGENTS.md', alias);
  if (process.platform === 'win32') assert.deepEqual(await check(windows), pass);
  else blocks(await check(windows), 'AGENTS.md', alias);
});

test('prefers sibling references and permits traversal back through a known parent', async () => {
  const entrypoint = '.github/AGENTS.md';
  const alias = '.github/copilot-instructions.md';
  for (const value of ['@AGENTS.md', '[Rules](AGENTS.md)', link('../.github/AGENTS.md'), link('../.github/./AGENTS.md')]) {
    assert.deepEqual(await check({ [entrypoint]: rules, [alias]: value }, { entrypoint }), pass);
  }
  for (const target of ['../../.github/AGENTS.md', '../other/../.github/AGENTS.md', 'other/../AGENTS.md']) {
    blocks(await check({ [entrypoint]: rules, [alias]: link(target) }, { entrypoint }), entrypoint, alias);
  }
});

test('bounds findings to changed aliases unless ownership changes or references are invalidated', async () => {
  for (const status of ['modified', 'added', 'untracked', 'typechange']) {
    const diff = { 'GEMINI.md': status };
    assert.deepEqual(await check({ ...duplicates, 'GEMINI.md': '@AGENTS.md' }, { diff }), pass);
    blocks(await check({ ...duplicates, 'GEMINI.md': rules }, { diff }), 'AGENTS.md', 'GEMINI.md');
  }
  assert.deepEqual(await check(duplicates, { diff: { 'GEMINI.md': 'deleted' } }), pass);
  blocks(await check({ 'CLAUDE.md': rules, 'GEMINI.md': rules }, { diff: { 'AGENTS.md': 'deleted' } }),
    'CLAUDE.md', 'GEMINI.md');
  blocks(await check({ 'AGENTS.md': '@CLAUDE.md', 'CLAUDE.md': rules, 'GEMINI.md': '@AGENTS.md' },
    { diff: { 'AGENTS.md': 'modified' } }), 'CLAUDE.md', 'GEMINI.md');
  blocks(await check({ 'AGENTS.md': '@GEMINI.md', 'CLAUDE.md': rules },
    { diff: { 'GEMINI.md': 'deleted' } }), 'CLAUDE.md', 'AGENTS.md');
});

const gitBin = execFileSync('git', ['--exec-path'], { encoding: 'utf8', env: { ...process.env, GIT_EXEC_PATH: undefined } }).trim();

function fixture(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'entrypoints-')));
  const home = fs.mkdtempSync(path.join(os.homedir(), '.entrypoints-home-'));
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { ...process.env, HOME: home, OFIDD_HOME: home, XDG_CONFIG_HOME: undefined };
  if (process.platform === 'win32') env.USERPROFILE = home;
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args], { env, encoding: 'utf8' }).trim();
  if (path.isAbsolute(gitBin) && fs.existsSync(path.join(gitBin, 'git'))) env.PATH = gitBin + path.delimiter + env.PATH;
  git('init', '-q');
  const write = (file, value = rules) => {
    const dest = path.join(repo, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, value);
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '-qm', message);
  };
  const verify = async (options, ...paths) => {
    const report = await runHygieneChecks({ repo, env, homeDir: home, checks: id, ...options });
    assert.equal(report.activeMode, options.external ? 'external' : 'in-repo');
    assert.equal(report.exitCode, paths.length ? 1 : 0, JSON.stringify(report.results));
    assert.equal(report.results.length, 1);
    const [result] = report.results;
    assert.equal(result.id, id);
    assert.equal(result.status, paths.length ? 'fail' : 'pass');
    assert.deepEqual(result.findings.map(f => f.path), paths);
    assert.ok(result.findings.every(f => f.severity === 'block'));
  };
  return { repo, git, write, commit, verify };
}

test('Git worktree covers unborn HEAD, scoped configuration and owner edits alongside a type change', async t => {
  const { repo, git, write, commit, verify } = fixture(t);
  write('AGENTS.md');
  write('pkg/AGENTS.md');
  write('CLAUDE.md');
  write('GEMINI.md');
  write('.cursorrules');
  git('add', 'AGENTS.md', 'GEMINI.md', '.cursorrules');
  fs.unlinkSync(path.join(repo, '.cursorrules')); // Added then deleted before the first commit.
  await verify({}, 'CLAUDE.md', 'GEMINI.md');

  write('CLAUDE.md', '@GEMINI.md');
  write('GEMINI.md', '@CLAUDE.md');
  fs.symlinkSync('missing.md', path.join(repo, '.cursorrules'));
  fs.symlinkSync('AGENTS.md', path.join(repo, '.windsurfrules'));
  commit('upstream cycle and broken link');
  await verify({ scope: 'repo', entrypoint: 'pkg/AGENTS.md' },
    '.cursorrules', '.windsurfrules', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md');

  write('AGENTS.md', 'Updated project instructions.');
  fs.unlinkSync(path.join(repo, '.windsurfrules'));
  write('.windsurfrules');
  await verify({}, '.windsurfrules');
});

test('Git commit snapshots resolve real symlink owners and detect cycles independently of the checkout', async t => {
  const { repo, git, write, commit, verify } = fixture(t);
  write('CLAUDE.md');
  commit('owner');
  fs.symlinkSync('CLAUDE.md', path.join(repo, 'AGENTS.md'));
  commit('reverse alias');
  assert.match(git('ls-tree', 'HEAD', 'AGENTS.md'), /^120000 /);
  fs.unlinkSync(path.join(repo, 'CLAUDE.md'));
  fs.symlinkSync('AGENTS.md', path.join(repo, 'CLAUDE.md'));
  commit('cycle');
  fs.unlinkSync(path.join(repo, 'AGENTS.md'));
  write('AGENTS.md');
  await verify({ base: 'HEAD~2', head: 'HEAD^' });
  await verify({ base: 'HEAD^', head: 'HEAD' }, 'AGENTS.md', 'CLAUDE.md');
});

test('Git external diffs exempt edited and untracked upstream owners but flag new owners and dangling aliases', async t => {
  const { repo, git, write, commit, verify } = fixture(t);
  write('AGENTS.md');
  write('CLAUDE.md');
  write('GEMINI.md', '@AGENTS.md');
  write('.cursorrules', 'See AGENTS.md');
  write('.github/copilot-instructions.md');
  commit('upstream');
  await verify({ external: true, scope: 'repo' });
  git('rm', '--cached', '--', '.github/copilot-instructions.md');
  write('CLAUDE.md', 'New wording for existing instructions.');
  write('GEMINI.md');
  write('.windsurfrules');
  fs.unlinkSync(path.join(repo, 'AGENTS.md'));
  await verify({ external: true }, '.cursorrules', '.windsurfrules', 'GEMINI.md');
});

test('Git distinguishes a displaced owner from a deleted alias with the same name', async t => {
  const { repo, write, commit, verify } = fixture(t);
  write('AGENTS.md');
  write('CLAUDE.md');
  write('GEMINI.md');
  commit('independent owners');
  write('AGENTS.md', '@CLAUDE.md');
  commit('transfer ownership');
  fs.unlinkSync(path.join(repo, 'AGENTS.md'));
  await verify({ base: 'HEAD^', head: 'HEAD' }, 'GEMINI.md');
  await verify({ base: 'HEAD^' }, 'GEMINI.md');
  await verify({});
});
