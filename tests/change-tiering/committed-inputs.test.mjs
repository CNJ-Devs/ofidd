import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { prepareChangeTiering, scoreChangeTiering } from '../../skills/ofidd/scripts/evaluate-change-tiering.mjs';
import { resolveExternalPaths } from '../../skills/ofidd/scripts/inspect-setup.mjs';
import { runRollbackCheck } from '../../skills/ofidd/scripts/run-rollback-check.mjs';
import { answers, fixture, floor, policy, read, write, suiteOptions } from './fixtures.mjs';

const reply = result => answers(result.units.map(item => item.id));

function commit(git, message) {
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

describe('committed inputs and policy tracking', suiteOptions, () => {
  test('committed range mirrors the selected head and masks custom policy edits in the patch', async t => {
    const { temp, state, name, git, prepare, score } = fixture(t, { custom: true });
    write(state, name, { ...policy, protectedPaths: [floor] });
    write(temp, 'data.bin', Buffer.from([0, 1, 2]));
    fs.unlinkSync(path.join(temp, 'stable'));
    git('add', '-A');
    git('commit', '-qm', 'candidate');
    write(temp, 'src/ab.js', 'unrelated edit');
    const { runDir, units } = await prepare({ base: 'HEAD^', head: 'HEAD' });
    assert.equal(read(runDir, 'repo/src/ab.js'), 'two\nthree\n');
    assert.ok(!fs.existsSync(path.join(runDir, 'repo/stable')));
    assert.ok(!fs.existsSync(path.join(runDir, 'repo/.ofidd', name)));
    assert.doesNotMatch(read(runDir, 'changes.patch'), /"tier"|Änderung.json|unrelated edit/);
    assert.equal(units.find(item => item.path === 'data.bin').binary, true);
    assert.equal(units.find(item => item.path === 'stable').status, 'D');
    assert.equal(units.length, 4);
    const reply = answers(units.map(u => u.id));
    reply.dimensions[1] = { ...reply.dimensions[1], hit: true, evidence: ['D1'] };
    assert.equal((await score(runDir, reply)).tier, 'high');
  });

  test('committed ranges ignore local config and policy drift outside the selected diff', async t => {
    const { state, name, git, prepare, score } = fixture(t);
    const scope = { base: 'HEAD', head: 'HEAD' };
    const { runDir } = await prepare(scope);
    const reply = answers([]);
    reply.dimensions[0].hit = false;
    const raw = read(state, 'config.json');
    write(state, 'config.json', { ...JSON.parse(raw), ref: 'v2.0.0' });
    assert.equal((await prepare(scope)).governanceModified, false);
    assert.equal((await score(runDir, reply, { keepSnapshot: true })).governanceModified, false);
    write(state, 'config.json', raw);
    write(state, name, { ...policy, protectedPaths: [floor] });
    assert.deepEqual((await prepare(scope)).governanceModifiedFiles, []);
    write(state, name, policy);
    await score(runDir, reply);
    const previous = git('rev-parse', 'HEAD');
    write(state, name, { ...policy, protectedPaths: [floor] });
    git('add', '-A');
    git('commit', '-qm', 'different checkout');
    assert.deepEqual((await prepare({ base: previous, head: previous })).governanceModifiedFiles, []);
  });

  test('committed setup accepts a CRLF checkout and ignores subsequent local drift', async t => {
    const { state, name, git, prepare, score } = fixture(t, { rollback: true });
    const files = ['config.json', name, 'scripts/rollback-check.mjs'];
    for (const file of files) write(state, file, read(state, file) + '\n');
    git('add', '-A');
    git('commit', '-qm', 'governance files with LF');
    git('config', 'core.autocrlf', 'true');
    for (const file of files) fs.unlinkSync(path.join(state, file));
    git('checkout', 'HEAD', '--', '.ofidd');
    for (const file of files) assert.match(read(state, file), /\r\n$/);
    assert.equal(git('status', '--porcelain'), '');
    const scope = { base: 'HEAD^', head: 'HEAD' };
    const { runDir, units } = await prepare(scope);
    const original = read(state, name);
    write(state, name, original.replace('"low"', '"medium"'));
    assert.deepEqual((await prepare(scope)).governanceModifiedFiles, ['.ofidd/' + name, '.ofidd/scripts/rollback-check.mjs']);
    write(state, name, original);
    await score(runDir, answers(units.map(u => u.id)));
  });

  test('external mode checks built-in setup on the reviewed commit independently of the checkout', async t => {
    const { temp, git, prepare, score } = fixture(t, { external: true });
    const withFile = (file, data, symlink = false) => {
      // Build the candidate directly in the index so the checkout never acquires setup signals.
      write(temp, '.git/test-blob', data);
      const oid = git('hash-object', '-w', '.git/test-blob');
      git('update-index', '--add', '--cacheinfo', symlink ? '120000' : '100644', oid, file);
      const head = git('commit-tree', git('write-tree'), '-p', 'HEAD', '-m', file);
      git('update-index', '--force-remove', '--', file);
      return head;
    };
    const base = 'HEAD';
    for (const [file, content, entrypoint, symlink] of [
      ['.ofidd/config.json', '{}'],
      ['.ofidd/config.json', '../config', undefined, true],
      ['.ofidd/.gitignore', '../ignore', undefined, true],
      ['.ofidd/config.json/child', 'tree'],
      ['.ofidd/.gitignore/child', 'tree'],
      ['.ofidd/config.json/child', 'ordinary text', '.ofidd/config.json/child'],
      ['.ofidd/.gitignore/child', 'ordinary text', '.ofidd/.gitignore/child'],
      ['AGENTS.md', 'docs/OfIdD.md', undefined, true],
      ['.ofidd/.gitignore', 'runtime/\n'],
      ['AGENTS.md', 'Follow OFIDD.\n'],
      ['docs/guide.md', 'Follow OfIdD.\n', 'docs/guide.md'],
    ]) {
      const head = withFile(file, content, symlink);
      await assert.rejects(prepare({ base, head, entrypoint }), /[Ii]n-repo setup.*external mode/);
    }
    const ordinaryLink = withFile('AGENTS.md', 'docs/guide.md', true);
    const linkRun = await prepare({ base, head: ordinaryLink });
    assert.equal(read(linkRun.runDir, 'repo/AGENTS.md'), 'docs/guide.md');
    await score(linkRun.runDir, answers());
    const head = withFile('AGENTS.md', 'Ordinary project instructions.\n');
    const before = git('status', '--porcelain');
    const { runDir } = await prepare({ base, head });
    assert.equal(read(runDir, 'repo/AGENTS.md'), 'Ordinary project instructions.\n');
    await score(runDir, answers());
    assert.equal(git('status', '--porcelain'), before);
  });

  test('policy tracking requires an exact regular index entry', async t => {
    const { temp, git, state, name, prepare } = fixture(t);
    const file = '.ofidd/' + name;
    git('rm', '-q', '--', file);
    write(temp, file + '/nested', 'tracked descendant');
    git('add', '--', file);
    fs.rmSync(path.join(state, name), { recursive: true });
    write(state, name, policy);
    await assert.rejects(prepare(), /unsafe_change_tiering_policy/);
    fs.unlinkSync(path.join(state, name));
    fs.symlinkSync('config.json', path.join(state, name));
    git('add', '-A', '--', file);
    fs.unlinkSync(path.join(state, name));
    write(state, name, policy);
    await assert.rejects(prepare(), /unsafe_change_tiering_policy/);
  });

  test('checked-out setup cannot suppress an explicit or ambient external binding', async t => {
    const { temp, git, state, env } = fixture(t, { external: true, rollback: true });
    const ambient = { ...env, OFIDD_HOME: state };
    const binding = resolveExternalPaths({ repoId: 'local:' + temp, env: ambient }).externalDir;
    for (const file of ['config.json', 'change-tiering-policy.json', 'scripts/rollback-check.mjs']) {
      write(binding, file, read(state, file));
    }
    const base = git('rev-parse', 'HEAD');
    const ordinary = commit(git, 'ordinary change');
    write(temp, 'AGENTS.md', 'Follow OFIDD.');
    const head = commit(git, 'add built-in setup');
    const error = /In-repo setup.*takes precedence over external mode/;
    await assert.rejects(runRollbackCheck(temp, { externalDir: state, env }), error);
    for (const options of [{ externalDir: state, env }, { env: ambient }]) {
      await assert.rejects(runRollbackCheck(temp, { ...options, base, head }), error);
      await assert.rejects(prepareChangeTiering(temp, { ...options, base, head }), error);
      const scope = { ...options, base, head: ordinary };
      const result = await prepareChangeTiering(temp, scope);
      assert.equal(result.governanceSource, 'external');
      assert.equal(result.rollback.required, true);
      assert.deepEqual(await runRollbackCheck(temp, scope), result.rollback);
      const scored = await scoreChangeTiering(temp, { ...options, runDir: result.runDir, answers: reply(result) });
      assert.equal(scored.governanceSource, 'external');
      assert.equal(scored.rollback.required, true);
    }
    git('checkout', '-q', ordinary);
    write(temp, '.ofidd/.gitignore', 'runtime/\n');
    await assert.rejects(runRollbackCheck(temp, { base, env: ambient }), error);
    await assert.rejects(prepareChangeTiering(temp, { base, env: ambient }), error);
    assert.ok(!fs.existsSync(path.join(temp, '.ofidd/runtime')));
  });

  test('case variants of governance paths are reported with the original Git spelling', async t => {
    const { temp, git, prepare } = fixture(t, { rollback: true });
    write(temp, '.ofidd/scripts/Other.mjs', 'export {};');
    const base = commit(git, 'mixed-case sibling');
    git('config', 'core.ignorecase', 'false');
    const variants = ['.OFIDD/config.json', '.ofidd/Change-Tiering-Policy.json',
      '.ofidd/scripts/Rollback-Check.mjs', '.ofidd/scripts/other.mjs'];
    const oid = git('rev-parse', 'HEAD:stable');
    for (const file of variants) git('update-index', '--add', '--cacheinfo', '100644', oid, file);
    const head = git('commit-tree', git('write-tree'), '-p', base, '-m', 'aliases');
    const result = await prepare({ base, head });
    assert.deepEqual(result.governanceModifiedFiles, variants);
    assert.deepEqual(result.units.map(unit => unit.path), variants);
    assert.ok(read(result.runDir, 'changes.patch').includes('.OFIDD/config.json'));
  });

  test('committed attributes and snapshot bytes are isolated from local drift', async t => {
    const { temp, git, prepare, score } = fixture(t);
    const base = git('rev-parse', 'HEAD');
    write(temp, '.gitattributes', 'src/ab.js diff\n');
    const head = commit(git, 'text');
    git('config', 'core.abbrev', '12');
    git('config', 'diff.noprefix', 'true');
    const result = await prepare({ base, head });
    const patch = read(result.runDir, 'changes.patch');
    write(temp, '.gitattributes', 'src/ab.js -diff\n');
    git('add', '.gitattributes');
    const local = path.join(temp, '.git/attributes');
    fs.writeFileSync(local, 'src/ab.js -diff\n');
    git('config', 'core.attributesFile', local);
    write(temp, '.git/info/attributes', 'src/ab.js -diff\n');
    const fresh = await prepare({ base, head });
    assert.deepEqual(fresh.units, result.units);
    assert.equal(read(fresh.runDir, 'changes.patch'), patch);
    await score(result.runDir, reply(result));
  });

  test('older Git reads nested committed attributes from an isolated directory', { skip: process.platform === 'win32' }, async t => {
    const { temp, git, prepare } = fixture(t);
    const base = git('rev-parse', 'HEAD');
    write(temp, 'src/.gitattributes', 'ab.js -diff\n');
    const head = commit(git, 'binary');
    write(temp, 'src/.gitattributes', 'ab.js diff\n');
    git('add', '-A');
    write(temp, '.git/info/attributes', 'src/ab.js diff\n');
    const bin = path.join(temp, '.git/bin');
    write(bin, 'git', `#!/bin/sh
for arg do
  case "$arg" in
    --attr-source=*) echo "unknown option: $arg" >&2; exit 129 ;;
    --work-tree=*) echo "$arg" > "$WORKTREE_LOG" ;;
  esac
done
PATH="$ORIGINAL_PATH" exec git "$@"
`);
    fs.chmodSync(path.join(bin, 'git'), 0o700);
    const log = path.join(bin, 'worktree');
    const env = { PATH: bin + path.delimiter + process.env.PATH, ORIGINAL_PATH: process.env.PATH, WORKTREE_LOG: log };
    const result = await prepare({ base, head, env });
    const worktree = fs.readFileSync(log, 'utf8').trim().slice('--work-tree='.length);
    assert.ok(worktree && !fs.existsSync(worktree));
    assert.equal(result.units.find(unit => unit.path === 'src/ab.js').binary, true);
    assert.match(read(result.runDir, 'changes.patch'), /Binary files a\/src\/ab.js and b\/src\/ab.js differ/);
  });

  test('committed mirror never reopens verified checkout data for copying', async t => {
    const { temp, git, prepare } = fixture(t);
    const base = git('rev-parse', 'HEAD');
    const head = commit(git, 'change');
    const copy = fs.copyFileSync;
    t.mock.method(fs, 'copyFileSync', (source, ...args) => {
      assert.notEqual(source, path.join(temp, 'stable'));
      return copy(source, ...args);
    });
    const result = await prepare({ base, head });
    assert.equal(read(result.runDir, 'repo/stable'), 'unchanged\n');
  });

  test('committed mirror falls back to Git for inaccessible and missing checkout files', async t => {
    const { temp, git, prepare } = fixture(t);
    const base = git('rev-parse', 'HEAD');
    const head = commit(git, 'change');
    fs.unlinkSync(path.join(temp, 'src/ab.js'));
    const open = fs.openSync;
    let denied = false;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === path.join(temp, 'stable')) {
        denied = true;
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      return open(file, ...args);
    });
    const result = await prepare({ base, head });
    assert.equal(denied, true);
    assert.equal(read(result.runDir, 'repo/stable'), 'unchanged\n');
    assert.equal(read(result.runDir, 'repo/src/ab.js'), 'two\nthree\n');
  });

  for (const obstruction of ['.ofidd', '.ofidd/runtime']) {
    for (const kind of ['file', 'symlink']) test('committed review bypasses a ' + kind + ' at ' + obstruction, async t => {
      const { temp, prepare, score, git } = fixture(t);
      const base = git('rev-parse', 'HEAD');
      const head = commit(git, 'ordinary change');
      const target = path.join(temp, obstruction);
      fs.rmSync(target, { recursive: true, force: true });
      if (kind === 'file') write(temp, obstruction, 'ordinary file');
      else fs.symlinkSync('absent', target);
      const run = await prepare({ base, head });
      assert.equal(path.dirname(run.runDir), path.join(temp, '.git/ofidd-runtime'));
      assert.equal((await score(run.runDir, reply(run))).tier, 'low');
      assert.equal(fs.lstatSync(target).isSymbolicLink(), kind === 'symlink');
    });
  }

  test('a JSON-only ignore rule cannot expose non-JSON snapshot files', async t => {
    const { temp, git, prepare, score } = fixture(t);
    const base = git('rev-parse', 'HEAD');
    const head = commit(git, 'ordinary change');
    write(temp, '.ofidd/.gitignore', '*.json\n');
    const run = await prepare({ base, head });
    assert.equal(path.dirname(run.runDir), path.join(temp, '.git/ofidd-runtime'));
    assert.ok(!fs.existsSync(path.join(temp, '.ofidd/runtime')));
    assert.equal((await score(run.runDir, reply(run))).tier, 'low');
  });

  test('no-policy evaluation does not inspect or create a snapshot runtime', async t => {
    const { temp, prepare } = fixture(t, { config: null });
    fs.symlinkSync('absent', path.join(temp, '.ofidd/runtime'));
    const run = await prepare({ base: 'HEAD', head: 'HEAD' });
    assert.equal(run.needsEvaluator, false);
    assert.ok(!fs.existsSync(path.join(temp, '.git/ofidd-runtime')));
  });

  for (const external of [true, false]) test('score canonicalizes the ' + (external ? 'external' : 'Git') + ' runtime parent', async t => {
    const { temp, git, prepare, score } = fixture(t, { external });
    const base = git('rev-parse', 'HEAD');
    const head = commit(git, 'ordinary change');
    if (!external) fs.unlinkSync(path.join(temp, '.ofidd/.gitignore'));
    const run = await prepare({ base, head });
    const runtime = path.dirname(run.runDir);
    // Simulate a platform alias such as /var and /private/var without requiring that layout.
    const alias = path.join(path.dirname(runtime), 'platform-alias');
    fs.symlinkSync('.', alias, 'dir');
    const realpath = fs.realpathSync;
    t.mock.method(fs, 'realpathSync', (file, ...args) => {
      const resolved = realpath(file, ...args);
      if (resolved !== runtime && !resolved.startsWith(runtime + path.sep)) return resolved;
      return path.join(alias, path.basename(runtime)) + resolved.slice(runtime.length);
    });
    assert.equal((await score(run.runDir, reply(run))).tier, 'low');
  });
});
