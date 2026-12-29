import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { run } from '../../skills/ofidd/scripts/hygiene-checks/git-tracking-boundary.mjs';

const localFiles = [
  '.ofidd/config.local.json', '.ofidd/rules.local.md', '.ofidd/settings.local.json', '.ofidd/notes.local.md',
  '.ofidd/nested/name.local.txt', '.ofidd/config.local.json.example', '.ofidd/sub.local.dir/file',
  '.ofidd/prep', '.ofidd/runtime', '.ofidd/prep/draft.md', '.ofidd/runtime/nested/receipt.json',
];
const rootDocs = ['TODO.md', 'ROADMAP.md', 'BACKLOG.md', 'SCRATCH.md'];

function repo(allTrackedFiles, activeMode = 'in-repo') {
  return run({ activeMode, scope: 'repo', allTrackedFiles, scopeFiles: allTrackedFiles, changes: null });
}

function diff(changes, allTrackedFiles, activeMode = 'in-repo') {
  return run({ activeMode, scope: 'diff', changes, allTrackedFiles, scopeFiles: changes.map(change => change.path) });
}

function check(result, blocks, warnings) {
  assert.equal(result.status, blocks.length ? 'fail' : 'pass');
  for (const finding of result.findings) assert.ok(finding.message.trim());
  assert.deepEqual(result.findings.map(({ path, severity }) => [path, severity]), [
    ...blocks.map(path => [path, 'block']),
    ...warnings.map(path => [path, 'warn']),
  ]);
}

test('repo blocks tracked local state in both modes and preserves the reported spelling', async () => {
  const paths = [...localFiles, '.OFIDD/config.local.json', './.ofidd//Runtime/x/', '.\\.ofidd\\Rules.Local.md'];
  for (const mode of ['in-repo', 'external']) {
    check(await repo(paths, mode), paths, []);
  }
});

test('root documents are advisory only in in-repo mode', async () => {
  const docs = [...rootDocs, './todo.md', 'roadmap.md', 'backlog.md', 'ScRaTcH.md'];
  check(await repo(docs), [], docs);
  check(await repo(docs, 'external'), [], []);
});

test('shared files, lookalike names, companion state and nested project fixtures stay clear', async () => {
  check(await repo([
    '.ofidd/config.json', '.ofidd/rules.md', '.ofidd/.gitignore', '.ofidd/settings.local',
    '.ofidd/local.json', '.ofidd/preparation/draft.md', '.ofidd/runtime-old/log', '.ofidd-backup/rules.local.md',
    '.trust-gates/runtime/log', '.truth-lines/prep/draft.md', '.truth-lines/runtime/log', 'TODO.md.bak',
    ...localFiles.map(file => path.posix.join('fixtures', file)), ...rootDocs.map(file => path.posix.join('docs', file)),
  ]), [], []);
});

test('diff matches normalized paths in the index case-sensitively before applying case-insensitive rules', async () => {
  const paths = ['./.ofidd\\prep\\new.md', '.ofidd///Rules.Local.md', '.ofidd/runtime/link/'];
  const changes = [
    { path: paths[0], status: 'added', addedLines: null },
    { path: paths[1], status: 'modified', addedLines: [] },
    { path: paths[2], status: 'typechange', addedLines: null },
    { path: '.ofidd/rules.local.md', status: 'deleted', addedLines: [] },
    { path: 'TODO.md', status: 'modified', addedLines: [3] },
  ];
  const tracked = ['.ofidd/prep/new.md', '.ofidd\\Rules.Local.md', './.ofidd/runtime/link', 'TODO.md', '.ofidd/prep/old'];
  check(await diff(changes, tracked), paths, ['TODO.md']);
  check(await diff(changes, tracked, 'external'), paths, []);
});

test('diff ignores untracked and removed paths but detects worktree deletions still in the index', async () => {
  const paths = [...localFiles, ...rootDocs];
  const deleted = paths.map(path => ({ path, status: 'deleted', addedLines: [] }));
  check(await diff(paths.map(path => ({ path, status: 'untracked', addedLines: null })), paths), [], []);
  check(await diff(deleted, []), [], []);
  check(await diff(deleted, paths), localFiles, rootDocs);
});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.ofidd-boundary-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const env = { ...process.env, HOME: home, OFIDD_HOME: path.join(home, 'state') };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  if (process.platform === 'win32') env.USERPROFILE = home;
  const gitDir = execFileSync('git', ['--exec-path'], { env, encoding: 'utf8' }).trim();
  if (path.isAbsolute(gitDir) && fs.existsSync(path.join(gitDir, 'git'))) env.PATH = [gitDir, env.PATH].join(path.delimiter);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', ...args], { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' });
  git('init', '-q');
  const write = (file, text = '{}') => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const scan = async (blocks, warnings = [], options = {}) => {
    const report = await runHygieneChecks({ repo, checks: 'git-tracking-boundary', env, homeDir: home, ...options });
    assert.equal(report.activeMode, options.external ? 'external' : 'in-repo');
    assert.equal(report.exitCode, blocks.length ? 1 : 0, JSON.stringify(report.results));
    assert.deepEqual(report.results.map(result => result.id), ['git-tracking-boundary']);
    check(report.results[0], blocks, warnings);
  };
  return { repo, git, write, scan };
}

test('Git ignores local files until forced into the index, including a staged addition deleted on disk', async t => {
  const { repo, git, write, scan } = fixture(t);
  write('.ofidd/.gitignore', fs.readFileSync(new URL('../../skills/ofidd/assets/templates/ofidd.gitignore', import.meta.url)));
  git('add', '.ofidd/.gitignore');
  git('commit', '-qm', 'ignore local state');
  const draft = '.ofidd/prep/draft.md';
  const receipt = '.ofidd/runtime/receipt.json';
  for (const file of [draft, receipt, '.ofidd/config.local.json', '.ofidd/rules.local.md']) write(file);
  await scan([]);
  git('add', '-f', draft, receipt);
  fs.unlinkSync(path.join(repo, draft));
  assert.match(git('status', '--porcelain'), /^AD \.ofidd\/prep\/draft\.md$/m);
  await scan([draft, receipt]);
  git('rm', '--cached', '-q', draft, receipt);
  await scan([]);
});

test('Git commit ranges inspect the selected tree including local overrides, case variants and a prep symlink', async t => {
  const { repo, git, write, scan } = fixture(t);
  git('commit', '--allow-empty', '-qm', 'base');
  const files = ['.OFIDD/config.local.json', '.ofidd/Runtime/x', '.ofidd/notes.local.md', '.ofidd/settings.local.json'];
  for (const file of files) write(file);
  fs.symlinkSync('missing', path.join(repo, '.ofidd/prep'));
  write('todo.md');
  // Keep both directory spellings in the commit even on case-insensitive filesystems.
  git('update-index', '--add', ...files, '.ofidd/prep', 'todo.md');
  assert.match(git('ls-files', '--stage', '.ofidd/prep'), /^120000 /);
  git('commit', '-qm', 'track local files');
  git('rm', '-qr', '--cached', '.');
  await scan([]);
  git('commit', '-qm', 'remove from index');
  await scan([...files, '.ofidd/prep'].sort(), ['todo.md'], { base: 'HEAD~2', head: 'HEAD^' });
  await scan([], [], { base: 'HEAD^', head: 'HEAD' });
});

test('Git reports a staged root TODO only in in-repo mode', async t => {
  const { git, write, scan } = fixture(t);
  write('TODO.md');
  git('add', 'TODO.md');
  await scan([], ['TODO.md']);
  await scan([], [], { external: true });
});
