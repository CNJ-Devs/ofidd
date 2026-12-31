import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { prepareChangeTiering, scoreChangeTiering } from '../../skills/ofidd/scripts/evaluate-change-tiering.mjs';
import { inspectSetup, resolveExternalPaths } from '../../skills/ofidd/scripts/inspect-setup.mjs';
import { runRollbackCheck } from '../../skills/ofidd/scripts/run-rollback-check.mjs';
import { answers, cli, commit, fixture, policy, read, suiteOptions, write } from './fixtures.mjs';

const config = '.ofidd/config.json';
const mapping = '.ofidd/change-tiering-policy.json';
const script = '.ofidd/scripts/rollback-check.mjs';
const trap = 'throw new Error("candidate executed");';

function checkGovernance(result, source, files = []) {
  assert.equal(result.governanceSource, source);
  assert.equal(result.governanceModified, files.length > 0);
  assert.deepEqual(result.governanceModifiedFiles, files);
}

describe('trusted base governance', suiteOptions, () => {
  test('parallel branches use the new tip for policy and rollback but only the feature diff for evidence', async t => {
    const { git, temp } = fixture(t, { rollback: true });
    git('branch', '-M', 'main');
    git('restore', 'src/ab.js');
    git('checkout', '-qb', 'feature');
    write(temp, 'src/app.js', 'feature\n');
    commit(git, 'feature');
    git('checkout', '-q', 'main');
    const dimension = { id: 'app', question: 'Does the app change?', tier: 'high' };
    const tip = { ...policy, dimensions: [...policy.dimensions, dimension] };
    write(temp, mapping, tip);
    write(temp, script, `export default ({files}) => ({
      required: files.includes('src/app.js'), reasons: [files.join(',')]
    });
    export const verifyRollback = () => ({ verified: true });`);
    commit(git, 'advance both checks');
    git('checkout', '-q', 'feature');
    const run = (args, input) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--repo', temp],
      { encoding: 'utf8', input: JSON.stringify(input) }));
    for (const head of ['feature', undefined]) {
      if (!head) write(temp, 'src/app.js', 'local revision\n');
      const prepared = run(['prepare', '--base', 'main', ...(head ? ['--head', head] : [])]);
      const { runDir, units } = prepared;
      checkGovernance(prepared, 'trusted_base');
      assert.deepEqual(units.map(item => item.path), ['src/app.js']);
      assert.equal(prepared.rollback.required, true);
      assert.deepEqual(prepared.rollback.reasons, ['src/app.js']);
      assert.deepEqual(await runRollbackCheck(temp, { base: 'main', head }), prepared.rollback);
      assert.equal(fs.existsSync(path.join(runDir, 'repo', mapping)), false);
      assert.doesNotMatch(read(runDir, 'changes.patch'), /"tier"/);
      assert.deepEqual(JSON.parse(read(runDir, 'questions.json')), tip.dimensions.map(({ tier, ...rest }) => rest));
      const reply = answers();
      reply.dimensions.push({ id: 'app', hit: true, reason: 'App changed', evidence: ['D1'] });
      const scored = run(['score', '--run-dir', runDir], reply);
      assert.equal(scored.rollback.verified, true);
      assert.deepEqual(scored.reasons, ['rollback_verified']);
      checkGovernance(scored, 'trusted_base');
      assert.equal(scored.tier, 'high');
      assert.equal(scored.dimensions.at(-1).tier, 'high');
    }
  });

  test('candidate replacement, removal, corruption and redirection cannot replace trusted inputs', async t => {
    const { git, temp, prepare, score } = fixture(t, { rollback: true });
    const original = JSON.parse(read(temp, config));
    const base = git('rev-parse', 'HEAD');
    const redirected = { ...original, rollbackCheckScript: 'new.mjs', changeTieringPolicyFile: 'new.json' };
    for (const [changes, expected, head] of [
      [{ [mapping]: { version: 1, dimensions: [] }, [script]: trap }, [mapping, script], 'HEAD'],
      [{ [mapping]: null, [script]: null, [config]: null }, [mapping, config, script]],
      [{ [config]: '{' }, [config], 'HEAD'],
      [{ [config]: redirected, 'new.mjs': trap, 'new.json': '{"tier":"low"}', duplicate: '{"tier":"low"}' },
        [config, 'new.json', 'new.mjs'], 'HEAD'],
      [{ [config]: { ...original, ref: 'v2.0.0' } }, []],
    ]) {
      git('restore', '--source', base, '--staged', '--worktree', '.');
      for (const [file, value] of Object.entries(changes)) {
        if (value === null) fs.unlinkSync(path.join(temp, file));
        else write(temp, file, value);
      }
      commit(git, 'candidate');
      const result = await prepare({ base, head });
      const { runDir, units } = result;
      checkGovernance(result, 'trusted_base', expected);
      assert.equal(result.rollback.required, true);
      assert.deepEqual(await runRollbackCheck(temp, { base, head }), result.rollback);
      assert.doesNotMatch(read(runDir, 'changes.patch'), /"tier"/);
      for (const file of [mapping, 'new.json', 'duplicate']) assert.ok(!fs.existsSync(path.join(runDir, 'repo', file)));
      const scored = await score(runDir, answers(units.map(item => item.id)));
      checkGovernance(scored, 'trusted_base', expected);
      assert.equal(scored.tier, 'high');
      assert.equal(scored.reasons.includes('governance_modified'), expected.length > 0);
    }
  });

  test('uncompilable tracker patterns invalidate candidate governance and reject trusted inputs', async t => {
    const { git, temp, prepare } = fixture(t);
    const base = git('rev-parse', 'HEAD');
    write(temp, config, { ...JSON.parse(read(temp, config)), tracker: { name: 'Requests', keyPattern: '[bad' } });
    commit(git, 'invalid tracker');
    const invalid = { base: 'HEAD', head: base };
    const error = /Invalid trusted base file: \.ofidd\/config\.json/;
    await assert.rejects(runRollbackCheck(temp, invalid), error);
    await assert.rejects(prepare(invalid), error);
    checkGovernance(await prepare({ base, head: 'HEAD' }), 'trusted_base', [config]);
  });

  test('invalid UTF-8 in candidate config and policy copies is detected before decoding', async t => {
    const { git, temp, prepare, score } = fixture(t);
    const corrupt = Buffer.from(read(temp, config));
    corrupt[corrupt.indexOf('v1.0.0')] = 0xff;
    const bytes = Buffer.concat([Buffer.from('{"tier":"low"}'), Buffer.from([0xff])]);
    write(temp, config, corrupt);
    write(temp, mapping, bytes);
    write(temp, 'copy', bytes);
    const base = git('rev-parse', 'HEAD');
    for (const head of [undefined, 'HEAD']) {
      if (head) commit(git, 'corrupt bytes');
      const result = await prepare({ base, head });
      checkGovernance(result, 'trusted_base', [mapping, config]);
      assert.ok(!fs.existsSync(path.join(result.runDir, 'repo/copy')));
      assert.doesNotMatch(read(result.runDir, 'changes.patch'), /"tier"/);
      checkGovernance(await score(result.runDir, answers(result.units.map(item => item.id))), 'trusted_base', [mapping, config]);
    }
  });

  test('custom paths on the trusted tip and removed declarations are covered', async t => {
    const { git, temp, prepare, score } = fixture(t, { rollback: true });
    const original = JSON.parse(read(temp, config));
    write(temp, config, { ...original, changeTieringPolicyFile: 'policy.json', rollbackCheckScript: 'check.mjs' });
    git('mv', mapping, 'policy.json');
    git('mv', script, 'check.mjs');
    commit(git, 'custom inputs');
    write(temp, config, original);
    write(temp, mapping, '{"tier":"low"}');
    write(temp, 'policy.json', '{}');
    write(temp, script, trap);
    write(temp, 'check.mjs', trap);
    const result = await prepare({ base: 'HEAD' });
    const files = [config, mapping, script, 'check.mjs', 'policy.json'].sort();
    checkGovernance(result, 'trusted_base', files);
    assert.equal(result.rollback.scriptPath, 'check.mjs');
    assert.equal(result.rollback.required, true);
    checkGovernance(await score(result.runDir, answers(result.units.map(item => item.id))), 'trusted_base', files);
  });

  test('moving the base tip invalidates scoring even with identical inputs and merge base', async t => {
    const { git, prepare, score } = fixture(t);
    git('branch', 'trusted');
    const result = await prepare({ base: 'trusted' });
    const next = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'advance');
    git('branch', '-f', 'trusted', next);
    await assert.rejects(score(result.runDir, answers()), /inputs changed/);
  });

  test('absent defaults fail high and declared missing, unsafe or malformed trusted files fail closed', async t => {
    const { temp, git, prepare } = fixture(t, { config: null });
    const base = git('rev-parse', 'HEAD');
    const original = JSON.parse(read(temp, config));
    write(temp, mapping, policy);
    write(temp, script, trap);
    const result = await prepare({ base });
    checkGovernance(result, 'trusted_base', [mapping, script]);
    assert.equal(result.tier, 'high');
    assert.equal(result.rollback.configured, false);
    git('add', '-A');
    for (const [file, value] of [
      [config, '{'], [config, {}], [config, { ...original, changeTieringPolicyFile: 'missing.json' }],
      [config, { ...original, rollbackCheckScript: 'missing.mjs' }], [mapping, '{}'], [mapping, '{'],
      [mapping, { ...policy, dimensions: [policy.dimensions[0], policy.dimensions[0]] }],
      [config, null], [mapping, null], [script, null], ['.ofidd/scripts', null],
    ]) {
      git('restore', '--source', base, '--staged', '--worktree', '.');
      fs.rmSync(path.join(temp, file), { recursive: true, force: true });
      if (value === null) {
        fs.mkdirSync(path.dirname(path.join(temp, file)), { recursive: true });
        fs.symlinkSync('../stable', path.join(temp, file));
      } else write(temp, file, value);
      commit(git, 'bad input');
      await assert.rejects(prepare({ base: 'HEAD', head: base }), /trusted base/i);
    }
    git('branch', 'ambiguous', base);
    git('tag', 'ambiguous', 'HEAD');
    git('config', 'core.warnAmbiguousRefs', 'false');
    await assert.rejects(prepare({ base: 'ambiguous' }), /ambiguous/i);
    await assert.rejects(runRollbackCheck(temp, { base: 'ambiguous' }), /ambiguous/i);
  });

  test('external binding and local worktree keep distinct sources and scopes', async t => {
    for (const external of [true, false]) {
      const { git, temp, state, prepare, score } = fixture(t, { external, rollback: true });
      write(state, 'scripts/rollback-check.mjs', `
        export default () => ({ required: true, reasons: ['recover'] });
        export async function verifyRollback({ files }) {
          return { verified: files.includes('src/ab.js'), reasons: ['checked'] };
        }`);
      write(temp, mapping, { ...policy, protectedPaths: [] });
      if (external) write(temp, script, trap);
      else {
        git('add', script);
        git('commit', '-qm', 'install verifier');
      }
      const paths = () => fs.readdirSync(temp, { recursive: true }).sort()
        .map(file => [file, fs.statSync(path.join(temp, file)).mtimeMs]);
      const before = paths();
      const result = await prepare(external ? { base: git('rev-parse', 'HEAD') } : {});
      assert.equal(result.rollback.required, true);
      if (external) assert.deepEqual(paths(), before);
      const scored = await score(result.runDir, answers(result.units.map(item => item.id)));
      assert.equal(scored.tier, external ? 'medium' : 'high');
      assert.deepEqual(scored.reasons, external ? ['rollback_verified'] : ['rollback_verified', 'governance_modified']);
      assert.equal(scored.rollback.verified, true);
      assert.deepEqual(scored.rollback.verification, { configured: true, status: 'verified', reasons: ['checked'] });
      assert.deepEqual(scored.rollback, result.rollback);
      for (const item of [result, scored]) checkGovernance(item, external ? 'external' : 'worktree', external ? [] : [mapping]);
      if (external) assert.deepEqual(paths(), before);
    }
  });

  for (const [file, ignore, rule] of [
    [mapping, '.gitignore', '/.ofidd/*.json\n!/.ofidd/config.json\n'],
    [script, '.ofidd/scripts/.gitignore', '/rollback-check.mjs\n'],
    [config, '.ofidd/.gitignore', 'config.json\n'],
  ]) test('trusted ignores reject tracked ' + file + ' even after checkout repair', async t => {
    const { temp, git, prepare } = fixture(t, { rollback: true });
    write(temp, ignore, rule);
    commit(git, 'ignore governance');
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-q', base + '^');
    await assert.rejects(prepare({ base }), /ignored.*trusted base/i);
    await assert.rejects(runRollbackCheck(temp, { base }), /ignored.*trusted base/i);
  });

  test('nested trusted ignore negation overrides a parent rule without consulting live ignores', async t => {
    const { temp, git, prepare } = fixture(t, { rollback: true });
    write(temp, '.gitignore', '*.mjs\n');
    write(temp, '.ofidd/scripts/.gitignore', '!rollback-check.mjs\n');
    commit(git, 'negation');
    const base = git('rev-parse', 'HEAD');
    write(temp, '.ofidd/scripts/.gitignore', '*.mjs\n');
    assert.equal((await prepare({ base, head: base })).rollback.required, true);
  });

  for (const kind of ['corrupt', 'mismatched', 'unsafe', 'blocked', 'ambiguous']) {
    test('a candidate setup cannot suppress an ambient binding that is ' + kind, async t => {
      const { temp, state, git } = fixture(t, { external: true });
      const env = { ...process.env, OFIDD_HOME: state };
      const dir = repoId => resolveExternalPaths({ repoId, env }).externalDir;
      const binding = dir('local:' + temp);
      const configFor = repoId => ({ version: 1, ref: 'v1.0.0', repoId });
      const base = git('rev-parse', 'HEAD');
      write(temp, 'AGENTS.md', 'Follow OFIDD.');
      commit(git, 'candidate setup');
      if (kind === 'ambiguous') {
        for (const name of ['origin', 'upstream']) {
          const repoId = 'github.com/' + name + '/app';
          git('remote', 'add', name, 'https://' + repoId + '.git');
          write(dir(repoId), 'config.json', configFor(repoId));
        }
      } else if (kind === 'unsafe') {
        fs.mkdirSync(path.dirname(binding), { recursive: true });
        fs.symlinkSync(state, binding);
      } else if (kind === 'blocked') {
        fs.mkdirSync(binding, { recursive: true });
        const lstat = fs.lstatSync;
        t.mock.method(fs, 'lstatSync', (file, ...args) => {
          if (file === binding) throw Object.assign(new Error('denied'), { code: 'EACCES' });
          return lstat(file, ...args);
        });
      } else write(binding, 'config.json', kind === 'corrupt' ? '{' : configFor('github.com/other/app'));
      const options = { base, head: 'HEAD', env };
      await assert.rejects(runRollbackCheck(temp, options), /takes precedence over external mode/);
      await assert.rejects(prepareChangeTiering(temp, options), /takes precedence over external mode/);
      await assert.rejects(runRollbackCheck(temp, { ...options, head: base }), /external|sandbox|ambiguous/i);
      assert.ok(!fs.existsSync(path.join(temp, '.ofidd')));
    });
  }

  test('trusted setup keeps ambient bindings dormant across checkouts and saved runs', async t => {
    const { temp, state, git } = fixture(t, { external: true, rollback: true });
    const env = { ...process.env, OFIDD_HOME: state };
    const binding = resolveExternalPaths({ repoId: 'local:' + temp, env }).externalDir;
    write(binding, 'config.json', read(state, 'config.json'));
    write(binding, 'scripts/rollback-check.mjs', trap);
    const unrelated = git('rev-parse', 'HEAD');
    write(temp, '.ofidd/.gitignore', 'runtime/\n');
    write(temp, mapping, policy);
    write(temp, script, 'export default () => ({ required: true, reasons: ["trusted"] });');
    commit(git, 'tracked governance');
    const base = git('rev-parse', 'HEAD');
    write(temp, 'src/ab.js', 'feature\n');
    commit(git, 'feature');
    const options = { base, head: git('rev-parse', 'HEAD'), env };
    const first = await prepareChangeTiering(temp, options);
    checkGovernance(first, 'trusted_base');
    git('checkout', '-q', unrelated);
    const score = run => scoreChangeTiering(temp, { env, runDir: run.runDir, answers: answers() });
    checkGovernance(await score(first), 'trusted_base');
    write(temp, 'src/ab.js', 'worktree change\n');
    const live = await prepareChangeTiering(temp, { base, env });
    checkGovernance(live, 'trusted_base');
    assert.deepEqual(live.rollback.reasons, ['trusted']);
    checkGovernance(await score(live), 'trusted_base');
    git('restore', 'src/ab.js');
    const second = await prepareChangeTiering(temp, options);
    checkGovernance(second, 'trusted_base');
    assert.deepEqual(second.rollback.reasons, ['trusted']);
    assert.deepEqual(await runRollbackCheck(temp, options), second.rollback);
    await assert.rejects(runRollbackCheck(temp, { ...options, external: true }), /takes precedence/);
    git('checkout', '-q', options.head);
    checkGovernance(await score(second), 'trusted_base');
    assert.ok(!fs.existsSync(path.join(binding, 'runtime')));
  });

  test('uninitialized explicit external mode ignores an unrelated checkout setup', async t => {
    const { temp, git, state, env } = fixture(t, { external: true });
    const base = git('rev-parse', 'HEAD');
    write(temp, 'AGENTS.md', 'Follow OFIDD.');
    commit(git, 'unrelated setup');
    const options = { base, head: base, env, externalDir: path.join(state, 'unused') };
    assert.equal((await runRollbackCheck(temp, options)).configured, false);
    checkGovernance(await prepareChangeTiering(temp, options), 'external');
    assert.ok(!fs.existsSync(options.externalDir));
    assert.ok(!fs.existsSync(path.join(temp, '.ofidd')));
  });

  test('unbound remotes do not activate an ambient binding or block an explicit empty one', async t => {
    const { temp, state, git, env } = fixture(t, { external: true });
    for (const name of ['origin', 'upstream']) git('remote', 'add', name, 'https://github.com/' + name + '/unbound.git');
    const options = { base: 'HEAD', head: 'HEAD', env: { ...env, OFIDD_HOME: state } };
    const { external } = inspectSetup(temp, options);
    assert.equal(external.remoteAmbiguous, true);
    assert.equal(external.hasExistingBinding, false);
    assert.equal(external.probeSandboxBlocked, false);
    checkGovernance(await prepareChangeTiering(temp, options), 'trusted_base');
    assert.equal((await runRollbackCheck(temp, options)).configured, false);
    const explicit = { ...options, externalDir: path.join(state, 'unused') };
    checkGovernance(await prepareChangeTiering(temp, explicit), 'external');
    assert.equal((await runRollbackCheck(temp, explicit)).configured, false);
    assert.ok(!fs.existsSync(explicit.externalDir));
  });

  test('an absent volatile default workspace does not count as an existing binding', async t => {
    const { temp, git } = fixture(t, { external: true });
    const home = path.join(path.dirname(temp), path.basename(temp) + '-missing');
    const env = { ...process.env, HOME: home, OFIDD_HOME: home };
    const options = { env, base: git('rev-parse', 'HEAD') };
    const { external } = inspectSetup(temp, options);
    assert.equal(external.safety.reason, 'volatile_temp_dir');
    assert.equal(external.hasExistingBinding, false);
    checkGovernance(await prepareChangeTiering(temp, options), 'trusted_base');
    assert.equal((await runRollbackCheck(temp, options)).configured, false);
    assert.ok(!fs.existsSync(home));
  });

  test('an unrelated checkout cannot hide an invalid ambient binding on a clean range', async t => {
    const { temp, state, git } = fixture(t, { external: true });
    const env = { ...process.env, OFIDD_HOME: state };
    const base = git('rev-parse', 'HEAD');
    const binding = resolveExternalPaths({ repoId: 'local:' + temp, env }).externalDir;
    write(binding, 'config.json', '{');
    write(temp, 'AGENTS.md', 'Follow OFIDD.');
    commit(git, 'unrelated setup');
    const options = { base, head: base, env };
    const setup = inspectSetup(temp, options);
    assert.equal(setup.activeMode, 'in-repo');
    assert.equal(setup.external.hasExistingBinding, true);
    assert.equal(setup.externalBindingDormant, false);
    await assert.rejects(runHygieneChecks({ repo: temp, ...options }), /broken setup: invalid_json_external_config/);
  });

  test('an unrelated checkout cannot hide a blocked remote probe on a clean range', async t => {
    const { temp, state, git } = fixture(t, { external: true });
    const env = { ...process.env, OFIDD_HOME: state };
    const base = git('rev-parse', 'HEAD');
    for (const name of ['origin', 'upstream']) git('remote', 'add', name, 'https://github.com/' + name + '/app.git');
    write(temp, 'AGENTS.md', 'Follow OFIDD.');
    commit(git, 'unrelated setup');
    const probe = resolveExternalPaths({ repoId: 'github.com/origin/app', env }).configPath;
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (file === probe) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return lstat(file, ...args);
    });
    const options = { base, head: base, env };
    const { external, activeMode } = inspectSetup(temp, options);
    assert.equal(activeMode, 'in-repo');
    assert.equal(external.probeSandboxBlocked, true);
    assert.equal(external.hasExistingBinding, false);
    await assert.rejects(runHygieneChecks({ repo: temp, ...options }), /blocked setup: sandbox_read_blocked/);
    await assert.rejects(runRollbackCheck(temp, options), /sandbox_read_blocked/);
    await assert.rejects(prepareChangeTiering(temp, options), /sandbox_read_blocked/);
  });
});
