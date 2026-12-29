import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { parseUntrackedDiff } from '../../skills/ofidd/scripts/evaluate-change-tiering.mjs';
import { answers, cli, fixture, floor, policy, read, write, suiteOptions } from './fixtures.mjs';

describe('working tree snapshots', suiteOptions, () => {
  for (const external of [false, true]) test(`masked local diff and cleanup (external=${external})`, async t => {
    const { temp, git, state, prepare, score, env } = fixture(t, { external, config: { ...policy, protectedPaths: [floor] } });
    write(temp, 'new file', 'four\n');
    fs.symlinkSync(path.join(state, 'change-tiering-policy.json'), path.join(temp, 'link'));
    const before = git('status', '--porcelain', '--untracked-files=all');
    const paths = () => fs.readdirSync(temp, { recursive: true }).sort();
    const tree = paths();
    const original = fs.statSync(path.join(temp, 'stable'));
    const result = await prepare();
    const { runDir, units } = result;
    assert.ok(result.needsEvaluator);
    assert.equal(path.dirname(runDir), path.join(state, 'runtime'));
    assert.deepEqual(result.blastRadius, { fileCount: 3, additions: 4, deletions: 1, topLevelDirs: ['src'] });
    assert.deepEqual(units.map(unit => unit.path), ['link', 'new file', 'src/ab.js']);
    assert.deepEqual(result.protectedPaths[0].evidence, ['D3']);
    assert.equal(fs.statSync(runDir).mode & 0o222, 0);
    assert.equal(fs.statSync(path.join(runDir, 'repo/src')).mode & 0o222, 0);
    assert.equal(read(runDir, 'repo/stable'), 'unchanged\n');
    const mirrored = fs.statSync(path.join(runDir, 'repo/stable'));
    assert.equal(mirrored.ino === original.ino && mirrored.dev === original.dev, !external);
    assert.equal(fs.statSync(path.join(temp, 'stable')).mode, original.mode);
    if (external) assert.equal(fs.statSync(path.join(temp, 'stable')).nlink, original.nlink);
    assert.equal(read(runDir, 'repo/packet.json'), '{}');
    assert.equal(read(runDir, 'repo/src/ab.js'), 'two\nthree\n');
    assert.equal(read(runDir, 'repo/new file'), 'four\n');
    assert.match(read(runDir, 'changes.patch'), /\+four/);
    assert.equal(fs.statSync(path.join(runDir, 'repo/src/ab.js')).mode & 0o222, 0);
    assert.notEqual(fs.statSync(path.join(runDir, 'repo/src/ab.js')).ino, fs.statSync(path.join(temp, 'src/ab.js')).ino);
    assert.deepEqual(JSON.parse(read(runDir, 'questions.json')), policy.dimensions.map(({ tier, ...rest }) => rest));
    assert.deepEqual(JSON.parse(read(runDir, 'packet.json')).units, units);
    for (const file of fs.readdirSync(runDir, { recursive: true })) {
      assert.doesNotMatch(file, /(^|\/)\.git(\/|$)|change-tiering-policy\.json$/);
      const stat = fs.lstatSync(path.join(runDir, file));
      assert.ok(!stat.isSymbolicLink());
      if (stat.isFile()) assert.doesNotMatch(read(runDir, file), /"tier"|"medium"|"high"|"low"/);
    }
    if (external) assert.deepEqual(paths(), tree);
    assert.equal(git('status', '--porcelain', '--untracked-files=all'), before);
    const reply = answers(units.map(u => u.id));
    if (external) {
      const args = [cli, 'score', '--repo', temp, '--external-dir', state, '--run-dir', runDir, '--keep-snapshot'];
      const input = JSON.stringify(reply);
      const fromStdin = JSON.parse(execFileSync(process.execPath, args, { input, env, encoding: 'utf8' }));
      const answerFile = path.join(state, 'runtime', 'answers.json');
      fs.writeFileSync(answerFile, input);
      try {
        const fromFile = JSON.parse(execFileSync(process.execPath, [...args, '--answers', answerFile], { env, encoding: 'utf8' }));
        assert.deepEqual(fromFile, fromStdin);
      } finally {
        fs.unlinkSync(answerFile);
      }
      assert.deepEqual(paths(), tree);
    }
    const scored = await score(runDir, reply);
    assert.equal(scored.tier, 'medium');
    assert.equal(fs.statSync(path.join(temp, 'stable')).nlink, original.nlink);
    assert.ok(!fs.existsSync(runDir) && !fs.existsSync(runDir + '.json'));
    if (external) assert.deepEqual(paths(), tree);
  });

  test('an explicit base without a head includes untracked files and their protected path floors', async t => {
    const config = { ...policy, protectedPaths: [{ ...floor, tier: 'high', paths: ['new/**'] }] };
    const { temp, prepare, score } = fixture(t, { config });
    write(temp, 'new/path', 'added\n');
    const { runDir, units, protectedPaths } = await prepare({ base: 'HEAD' });
    assert.deepEqual(units.map(item => item.path), ['new/path', 'src/ab.js']);
    assert.equal(read(runDir, 'repo/new/path'), 'added\n');
    assert.match(read(runDir, 'changes.patch'), /\+added/);
    assert.deepEqual(protectedPaths[0].evidence, ['D1']);
    assert.equal((await score(runDir, answers(['D1', 'D2']))).tier, 'high');
  });

  test('worktree mirrors omit a newly staged file subsequently deleted from disk', async t => {
    const { temp, git, prepare, score } = fixture(t);
    write(temp, 'gone', 'temp\n');
    git('add', 'gone');
    fs.unlinkSync(path.join(temp, 'gone'));
    const { runDir, units } = await prepare();
    assert.deepEqual(units.map(u => u.path), ['src/ab.js']);
    assert.ok(!fs.existsSync(path.join(runDir, 'repo/gone')));
    await score(runDir, answers());
  });

  test('empty and unborn ranges have a complete inventory', async t => {
    const { git, prepare, score } = fixture(t);
    const empty = await prepare({ base: 'HEAD', head: 'HEAD' });
    assert.deepEqual(empty.units, []);
    const reply = answers([]);
    reply.dimensions[0].hit = false;
    assert.equal((await score(empty.runDir, reply)).tier, 'low');
    git('symbolic-ref', 'HEAD', 'refs/heads/unborn');
    const { runDir, units } = await prepare();
    assert.ok(units.every(u => u.status === 'A'));
    assert.ok(units.some(u => u.path === 'stable'));
    assert.doesNotMatch(read(runDir, 'changes.patch'), /"tier"/);
    await score(runDir, answers(units.map(u => u.id)));
  });

  test('reject malformed no-index counts, mismatched names and absent patch boundaries', () => {
    const valid = '1\t0\t\0/dev/null\0file\0\0diff --git a/file b/file\n';
    assert.equal(parseUntrackedDiff(valid, 'file').item.additions, 1);
    for (const data of ['', valid.replace('1', 'x'), valid.replace('1', '-'), valid.replace('file', 'other'),
      valid.replace('\0\0', '\0'), valid.replace('/dev/null', 'source')]) {
      assert.throws(() => parseUntrackedDiff(data, 'file'), /Invalid --no-index/);
    }
  });

  test('working gitlinks mirror the checked-out commit and reject dirty or missing checkouts', async t => {
    const { temp, git, prepare, score } = fixture(t);
    git('init', '-q', 'dep');
    write(temp, 'dep/file', 'one\n');
    git('-C', 'dep', 'add', '.');
    git('-C', 'dep', 'commit', '-qm', 'one');
    const staged = git('-C', 'dep', 'rev-parse', 'HEAD');
    git('update-index', '--add', '--cacheinfo', '160000', staged, 'dep');
    git('add', 'src/ab.js');
    git('commit', '-qm', 'record dependency');
    write(temp, 'dep/file', 'two\n');
    git('-C', 'dep', 'commit', '-qam', 'two');
    const actual = git('-C', 'dep', 'rev-parse', 'HEAD');
    const { runDir, units } = await prepare();
    assert.deepEqual(units.map(u => u.path), ['dep']);
    assert.equal(read(runDir, 'repo/dep'), 'Subproject commit ' + actual + '\n');
    assert.ok(read(runDir, 'changes.patch').includes('+Subproject commit ' + actual));
    write(temp, 'dep/extra', 'dirty');
    await assert.rejects(prepare(), /[Dd]irty submodule/);
    await assert.rejects(score(runDir, answers()), /[Dd]irty submodule/);
    fs.unlinkSync(path.join(temp, 'dep/extra'));
    await score(runDir, answers());
    fs.renameSync(path.join(temp, 'dep/.git'), path.join(temp, '.git/dep-backup'));
    await assert.rejects(prepare(), /[Ss]ubmodule/);
  });

  test('an untracked directory symlink contributes only its link target', async t => {
    const { temp, git, prepare, score } = fixture(t);
    git('restore', 'src/ab.js');
    fs.symlinkSync('src', path.join(temp, 'alias'));
    const { runDir, units, blastRadius } = await prepare();
    assert.deepEqual(units.map(u => u.path), ['alias']);
    assert.deepEqual(blastRadius, { fileCount: 1, additions: 1, deletions: 0, topLevelDirs: [] });
    assert.equal(read(runDir, 'repo/alias'), 'src');
    assert.ok(fs.lstatSync(path.join(runDir, 'repo/alias')).isFile());
    const patch = read(runDir, 'changes.patch');
    assert.match(patch, /new file mode 120000\n/);
    assert.match(patch, /\n\+src\n/);
    assert.doesNotMatch(patch, /ab\.js/);
    await score(runDir, answers());
  });

  test('untracked symlink hunks preserve special characters and final newlines exactly like Git', async t => {
    const { temp, git, prepare, score } = fixture(t);
    git('restore', 'src/ab.js');
    const targets = ['"quoted"\tname\nsecond line', 'end\n\n', 'single\n'];
    targets.forEach((target, i) => fs.symlinkSync(target, path.join(temp, 'link' + i)));
    const { runDir, units, blastRadius } = await prepare();
    assert.deepEqual(units.map(u => u.additions), [2, 2, 1]);
    assert.equal(blastRadius.additions, 5);
    const patch = read(runDir, 'changes.patch');
    await score(runDir, answers(units.map(u => u.id)));
    git('add', '--', ...units.map(u => u.path));
    const staged = git('diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv');
    const hunks = text => text.split(/^diff --git /m).slice(1).map(part => part.slice(part.indexOf('@@')).trimEnd());
    assert.deepEqual(hunks(patch), hunks(staged));
  });

  test('Git recovers control characters from synthetic symlink patch paths', async t => {
    const { temp, git, prepare, score } = fixture(t);
    git('restore', 'src/ab.js');
    const file = 'alias"\x07\b\t\n\v\f\r\x1b\x7f';
    fs.symlinkSync('src', path.join(temp, file));
    const { runDir } = await prepare();
    const patch = path.join(runDir, 'changes.patch');
    assert.equal(git('apply', '--numstat', '-z', patch), '1\t0\t' + file + '\0');
    await score(runDir, answers());
  });

  test('invalid UTF-8 symlink targets fail explicitly before patch or mirror corruption', async t => {
    const { temp, git, prepare } = fixture(t);
    const link = path.join(temp, 'byte-link');
    fs.symlinkSync(Buffer.from([0x61, 0xff]), link);
    await assert.rejects(prepare(), /Invalid UTF-8 symlink target/);
    git('add', 'byte-link');
    git('commit', '-qm', 'record byte link');
    await assert.rejects(prepare(), /Invalid UTF-8 symlink target/);
    await assert.rejects(prepare({ base: 'HEAD^', head: 'HEAD' }), /Invalid UTF-8 symlink target/);
  });
});
