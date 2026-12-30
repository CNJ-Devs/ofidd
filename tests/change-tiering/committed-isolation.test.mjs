import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { runRollbackCheck } from '../../skills/ofidd/scripts/run-rollback-check.mjs';
import { answers, fixture, read, suiteOptions, write } from './fixtures.mjs';

describe('committed evidence isolation', suiteOptions, () => {
  test('repository and global Git settings cannot alter committed counts or patch hunks', async t => {
    const { temp, git, prepare, score } = fixture(t);
    const lines = Array.from({ length: 24 }, (_, i) => 'line ' + i + '\n');
    write(temp, 'src/ab.js', lines.join(''));
    git('commit', '-qam', 'text');
    lines[1] = lines[19] = 'edited\n';
    write(temp, 'src/ab.js', lines.join(''));
    write(temp, 'large.txt', 'a'.repeat(2048) + '\n');
    git('add', '-A');
    git('commit', '-qm', 'two hunks and large text');
    const range = { base: 'HEAD^', head: 'HEAD' };
    const baseline = await prepare(range);
    const patch = read(baseline.runDir, 'changes.patch');
    assert.equal(baseline.units.find(item => item.path === 'large.txt').binary, false);
    assert.equal(patch.match(/^@@ /gm).length, 3);
    git('config', 'core.bigFileThreshold', '1k');
    git('config', 'diff.interHunkContext', '24');
    const local = await prepare(range);
    assert.deepEqual(local.units, baseline.units);
    assert.equal(read(local.runDir, 'changes.patch'), patch);
    const env = { HOME: path.join(temp, '.git/test-home') };
    write(env.HOME, '.gitconfig', '[core]\nbigFileThreshold = 1k\n[diff]\ninterHunkContext = 24\n');
    write(temp, '.git/info/attributes', 'src/ab.js -diff\n');
    const global = await prepare({ ...range, env });
    assert.deepEqual(global.units, baseline.units);
    assert.equal(read(global.runDir, 'changes.patch'), patch);
    assert.equal((await score(baseline.runDir, answers(['D1', 'D2']), { env })).tier, 'low');
  });

  test('standalone rollback ignores missing and custom Git order files just like prepare', async t => {
    const { temp, git, prepare } = fixture(t, { rollback: true });
    write(temp, '.ofidd/scripts/rollback-check.mjs', 'export default ({ files }) => ({ required: true, reasons: files });');
    git('commit', '-qam', 'report paths');
    for (const file of ['z', 'a', 'a.txt', 'src/ab.js']) write(temp, file, 'changed');
    git('add', '-A');
    git('commit', '-qm', 'ordered files');
    const range = { base: 'HEAD^', head: 'HEAD', inRepo: true };
    const order = path.join(temp, '.git/order');
    git('config', 'diff.orderFile', order);
    const result = await prepare(range);
    const expected = result.units.map(item => item.path);
    assert.deepEqual(result.rollback.reasons, expected);
    assert.deepEqual((await runRollbackCheck(temp, range)).reasons, expected);
    write(temp, '.git/order', 'z\nsrc/*\n');
    assert.deepEqual((await runRollbackCheck(temp, range)).reasons, expected);
  });

  test('incomplete ignore rules leave no newly created .ofidd parent', async t => {
    const { temp, git, prepare } = fixture(t);
    git('commit', '-qam', 'candidate');
    fs.rmSync(path.join(temp, '.ofidd'), { recursive: true });
    write(temp, '.gitignore', '.ofidd/runtime/*\n');
    const run = await prepare({ base: 'HEAD^', head: 'HEAD' });
    assert.equal(path.dirname(run.runDir), path.join(temp, '.git/ofidd-runtime'));
    assert.ok(!fs.existsSync(path.join(temp, '.ofidd')));
  });

  test('a read-only runtime or a denied snapshot creation falls back to Git', async t => {
    const { temp, git, prepare, score } = fixture(t);
    git('commit', '-qam', 'candidate');
    const runtime = path.join(temp, '.ofidd/runtime');
    fs.mkdirSync(runtime, { mode: 0o500 });
    const access = fs.accessSync;
    const mkdtemp = fs.mkdtempSync;
    let denial;
    const attempts = [];
    t.mock.method(fs, 'accessSync', (file, mode) => {
      if (file === runtime && mode === (fs.constants.W_OK | fs.constants.X_OK)) {
        attempts.push('access');
        if (!denial && !(fs.statSync(runtime).mode & 0o200)) throw Object.assign(new Error('read-only'), { code: 'EACCES' });
      }
      return access(file, mode);
    });
    t.mock.method(fs, 'mkdtempSync', (prefix, ...args) => {
      if (path.dirname(prefix) === runtime) {
        attempts.push(denial);
        if (denial) throw Object.assign(new Error(denial), { code: denial });
      }
      return mkdtemp(prefix, ...args);
    });
    for (denial of [null, 'EACCES', 'EPERM']) {
      if (denial) fs.chmodSync(runtime, 0o700);
      const run = await prepare({ base: 'HEAD^', head: 'HEAD' });
      assert.equal(path.dirname(run.runDir), path.join(temp, '.git/ofidd-runtime'));
      assert.deepEqual(fs.readdirSync(runtime), []);
      assert.equal((await score(run.runDir, answers())).tier, 'low');
    }
    assert.deepEqual(attempts, ['access', 'access', 'EACCES', 'access', 'EPERM']);
  });

  for (const rule of ['runtime/*\n!runtime/change-tiering-*/', 'runtime/*']) {
    test('snapshot requires exclusion of the runtime directory under ' + JSON.stringify(rule), async t => {
      const { temp, git, prepare, score } = fixture(t);
      git('commit', '-qam', 'candidate');
      write(temp, '.ofidd/.gitignore', rule + '\n');
      const run = await prepare({ base: 'HEAD^', head: 'HEAD' });
      assert.equal(path.dirname(run.runDir), path.join(temp, '.git/ofidd-runtime'));
      assert.ok(!fs.existsSync(path.join(temp, '.ofidd/runtime')));
      assert.equal((await score(run.runDir, answers())).tier, 'low');
    });
  }

  test('runtime probe permission errors fall back to Git', async t => {
    const { temp, git, prepare, score } = fixture(t);
    git('commit', '-qam', 'candidate');
    const runtime = path.join(temp, '.ofidd/runtime');
    fs.mkdirSync(runtime);
    const lstat = fs.lstatSync;
    let code;
    const denied = [];
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (file === path.join(runtime, '.probe')) {
        denied.push(code);
        throw Object.assign(new Error(code), { code });
      }
      return lstat(file, ...args);
    });
    for (code of ['EACCES', 'EPERM']) {
      const run = await prepare({ base: 'HEAD^', head: 'HEAD' });
      assert.equal(path.dirname(run.runDir), path.join(temp, '.git/ofidd-runtime'));
      assert.deepEqual(fs.readdirSync(runtime), []);
      assert.equal((await score(run.runDir, answers())).tier, 'low');
    }
    assert.deepEqual(denied, ['EACCES', 'EPERM']);
  });
});
