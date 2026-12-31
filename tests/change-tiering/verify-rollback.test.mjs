import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runRollbackCheck } from '../../skills/ofidd/scripts/run-rollback-check.mjs';
import { answers, cli, fixture, read, suiteOptions, write } from './fixtures.mjs';

const runner = path.join(path.dirname(cli), 'run-rollback-check.mjs');
const script = '.ofidd/scripts/rollback-check.mjs';
const required = 'export default () => ({ required: true, reasons: ["recover"] });';
const silent = 'export default () => ({ required: false, reasons: [] });';

describe('deterministic rollback verification', suiteOptions, () => {
  test('both entry points reject any own rollbackVerified option', async t => {
    const { prepare, score } = fixture(t);
    const { runDir } = await prepare();
    for (const rollbackVerified of [true, false, undefined]) {
      await assert.rejects(prepare({ rollbackVerified }), /rollbackVerified/);
      await assert.rejects(score(runDir, answers(), { rollbackVerified }), /rollbackVerified/);
    }
  });

  test('trusted verification is fresh and redacts both forms of temporary path', async t => {
    const { temp, git, prepare, score } = fixture(t);
    const marker = JSON.stringify(path.join(temp, '.git', 'readiness'));
    write(temp, script, required + `
      import fs from 'node:fs';
      import { fileURLToPath } from 'node:url';
      export function verifyRollback() {
        const state = fs.readFileSync(${marker}, 'utf8');
        if (state === 'error') throw Error('failed in ' + import.meta.url);
        return { verified: state === 'ready', reasons: [state, import.meta.url, fileURLToPath(import.meta.url)] };
      }`);
    git('add', script);
    git('commit', '-qm', 'install check');
    const setState = value => write(temp, '.git/readiness', value);
    setState('ready');
    const prepared = await prepare({ base: 'HEAD' });
    assert.equal(prepared.rollback.verified, true);
    const paths = ['<rollback-root>/' + script, '<rollback-root>/' + script];
    assert.deepEqual(prepared.rollback.verification.reasons, ['ready', ...paths]);
    for (const state of ['failed', 'error']) {
      setState(state);
      const scored = await score(prepared.runDir, answers(), { keepSnapshot: true });
      assert.equal(scored.tier, 'high');
      assert.deepEqual(scored.reasons, ['rollback_unverified']);
      assert.equal(scored.rollback.verified, false);
      assert.equal(scored.rollback.verification.status, state);
      assert.deepEqual(scored.rollback.verification.reasons,
        state === 'failed' ? ['failed', ...paths] : ['failed in ' + paths[0]]);
    }
    setState('ready');
    assert.equal((await score(prepared.runDir, answers())).tier, 'medium');
  });

  for (const external of [false, true]) test('reloads the same module and helper paths, external=' + external, async t => {
    const { state, prepare, score } = fixture(t, { external });
    const check = 'scripts/rollback-check.mjs';
    const helper = 'scripts/helper.mjs';
    write(state, check, required + "\nexport { verifyRollback } from './helper.mjs';");
    write(state, helper, 'export const verifyRollback = () => ({ verified: true });');
    const first = await prepare();
    assert.equal(first.rollback.verified, true);
    write(state, helper, 'export const verifyRollback = () => ({ verified: false });');
    const second = external ? first : await prepare();
    const scored = await score(second.runDir, answers(second.units.map(unit => unit.id)), { keepSnapshot: external });
    assert.equal(scored.rollback.verification.status, 'failed');
    assert.equal(scored.tier, 'high');
    write(state, check, required + '\nexport const verifyRollback = () => ({ verified: true });');
    assert.equal((await prepare()).rollback.verified, true);
    write(state, check, required + '\nexport const verifyRollback = () => ({ verified: false });');
    const last = await prepare();
    assert.equal(last.rollback.verified, false);
    assert.equal((await score(last.runDir, answers(last.units.map(unit => unit.id)))).tier, 'high');
    if (external) {
      write(state, check, silent);
      await assert.rejects(score(first.runDir, answers()), /inputs changed/);
    }
  });

  test('inherited subprocess descriptors cannot contaminate either CLI JSON response', t => {
    const { temp, git } = fixture(t);
    write(temp, script, required + `
      import { execFileSync } from 'node:child_process';
      export function verifyRollback() {
        execFileSync(process.execPath, ['-e', 'console.log("child stdout"); console.error("child stderr")'], { stdio: 'inherit' });
        return { verified: true };
      }`);
    git('add', script);
    git('commit', '-qm', 'install noisy verifier');
    function run(...args) {
      const { status, stdout, stderr } = spawnSync(process.execPath, [...args, '--repo', temp],
        { encoding: 'utf8', input: JSON.stringify(answers()) });
      assert.equal(status, 0, stderr);
      assert.match(stderr, /child stdout/);
      assert.match(stderr, /child stderr/);
      return JSON.parse(stdout);
    }
    assert.equal(run(runner).verified, true);
    const { runDir } = run(cli, 'prepare');
    assert.equal(run(cli, 'score', '--run-dir', runDir).tier, 'medium');
    const misuse = spawnSync(process.execPath, [runner, '--internal-rollback-check'], { encoding: 'utf8' });
    assert.equal(misuse.status, 1);
    assert.match(JSON.parse(misuse.stderr).error, /Unknown option/);
  });

  test('the worker rejects direct invocation without IPC', () => {
    const worker = path.join(path.dirname(cli), 'rollback-check-worker.mjs');
    const result = spawnSync(process.execPath, [worker], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires an IPC channel/);
  });

  for (const external of [false, true]) test('rollback resolves relative reads in the target, external=' + external, t => {
    const { temp, state, git, env } = fixture(t, { external });
    const caller = path.join(temp, 'src');
    write(caller, 'stable', 'decoy');
    write(state, 'scripts/rollback-check.mjs', `
      import fs from 'node:fs';
      export default () => ({ required: true, reasons: [process.cwd()] });
      export function verifyRollback() {
        return { verified: fs.readFileSync('stable', 'utf8').trim() === 'decoy', reasons: [process.cwd()] };
      }`);
    if (!external) {
      git('add', script);
      git('commit', '-qm', 'install check');
    }
    const modes = external ? [['--external-dir', state]] : [[], ['--base', 'HEAD']];
    for (const mode of modes) {
      const run = (...args) => {
        const result = spawnSync(process.execPath, [...args, '--repo', temp, ...mode], { encoding: 'utf8', cwd: caller, env });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      };
      const check = run(runner);
      assert.deepEqual(check.reasons, [temp]);
      assert.deepEqual(check.verification.reasons, [temp]);
      assert.equal(check.verified, false);
      assert.deepEqual(run(cli, 'prepare').rollback, check);
    }
  });

  test('a detached descendant holding both pipes cannot delay settlement until it exits', t => {
    const { temp } = fixture(t);
    write(temp, script, required + `
      import { spawn } from 'node:child_process';
      export function verifyRollback() {
        const child = spawn(process.execPath, ['-e', \`
          const fs = require('node:fs');
          const timeout = setTimeout(() => process.exit(), 10000);
          const poll = setInterval(() => {
            if (!fs.existsSync('stable')) {
              clearTimeout(timeout);
              clearInterval(poll);
            }
          }, 50);
        \`], { detached: true, stdio: 'inherit' });
        child.unref();
        console.error('worker finished');
        return { verified: true };
      }`);
    const result = spawnSync(process.execPath, [runner, '--repo', temp], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(JSON.parse(result.stdout).verified, true);
    assert.equal(result.stderr, 'worker finished\n');
  });

  test('worker flushes large IPC payloads under parent event-loop stalls and detached stdio', async t => {
    const { temp } = fixture(t);
    const payload = 'r'.repeat(1024 * 1024);
    write(temp, script, required + `
      export const verifyRollback = () => ({ verified: true, reasons: [${JSON.stringify(payload)}] });`);
    const stalled = await runRollbackCheck(temp, {
      inRepo: true,
      onTrigger() {
        setTimeout(() => {
          const end = Date.now() + 300;
          while (Date.now() < end) {}
        }, 5).unref();
      },
    });
    assert.equal(stalled.verified, true);
    assert.equal(stalled.verification.status, 'verified');
    assert.deepEqual(stalled.verification.reasons, [payload]);

    write(temp, script, required + `
      import { spawn } from 'node:child_process';
      export function verifyRollback() {
        const child = spawn(process.execPath, ['-e', \`
          const fs = require('node:fs');
          const timeout = setTimeout(() => process.exit(), 10000);
          const poll = setInterval(() => {
            if (!fs.existsSync('stable')) {
              clearTimeout(timeout);
              clearInterval(poll);
            }
          }, 50);
        \`], { detached: true, stdio: 'inherit' });
        child.unref();
        console.error('worker finished');
        return { verified: true, reasons: [${JSON.stringify(payload)}] };
      }`);
    const detached = spawnSync(process.execPath, [runner, '--repo', temp],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(detached.status, 0, detached.error?.message ?? detached.stderr);
    const parsed = JSON.parse(detached.stdout);
    assert.equal(parsed.verified, true);
    assert.equal(parsed.verification.status, 'verified');
    assert.deepEqual(parsed.verification.reasons, [payload]);
    assert.equal(detached.stderr, 'worker finished\n');
  });

  for (const detached of [false, true]) test('delayed IPC delivery past the 250ms drain window settles cleanly, detached=' + detached, t => {
    const { temp } = fixture(t);
    const spawnDetached = detached ? `
      import { spawn } from 'node:child_process';
      function keepPipesOpen() {
        const child = spawn(process.execPath, ['-e', \`
          const fs = require('node:fs');
          const timeout = setTimeout(() => process.exit(), 10000);
          const poll = setInterval(() => {
            if (!fs.existsSync('stable')) {
              clearTimeout(timeout);
              clearInterval(poll);
            }
          }, 50);
        \`], { detached: true, stdio: 'inherit' });
        child.unref();
        console.error('worker finished');
      }` : 'function keepPipesOpen() {}';
    write(temp, script, required + spawnDetached + `
      export function verifyRollback() {
        keepPipesOpen();
        return { verified: true, reasons: ['delayed-ipc'] };
      }`);
    const harness = `
      import { ChildProcess } from 'node:child_process';
      import { runRollbackCheck } from ${JSON.stringify(pathToFileURL(runner).href)};
      const origEmit = ChildProcess.prototype.emit;
      function tryFlush(child, state) {
        if (state.timer || !state.exited || !state.message || !state.disconnect) return;
        state.timer = setTimeout(() => {
          state.flushed = true;
          origEmit.call(child, 'message', ...state.message);
          origEmit.call(child, 'disconnect', ...state.disconnect);
          if (state.close) origEmit.call(child, 'close', ...state.close);
        }, 350);
      }
      ChildProcess.prototype.emit = function (event, ...args) {
        if (this.send) {
          const state = this._ipcTestState ??= {
            triggered: false, exited: false, flushed: false, timer: null, message: null, disconnect: null, close: null,
          };
          if (!state.flushed) {
            if (event === 'message' && !state.triggered) {
              state.triggered = true;
              return origEmit.call(this, event, ...args);
            }
            if (state.triggered && event === 'message') {
              state.message = args;
              tryFlush(this, state);
              return true;
            }
            if (state.triggered && event === 'disconnect') {
              state.disconnect = args;
              tryFlush(this, state);
              return true;
            }
            if (state.triggered && event === 'close') {
              state.close = args;
              return true;
            }
            if (state.triggered && event === 'exit') {
              state.exited = true;
              const ret = origEmit.call(this, event, ...args);
              tryFlush(this, state);
              return ret;
            }
          }
        }
        return origEmit.call(this, event, ...args);
      };
      const result = await runRollbackCheck(${JSON.stringify(temp)}, { inRepo: true, files: ['src/ab.js'] });
      console.log(JSON.stringify(result));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', harness], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.verified, true);
    assert.equal(parsed.verification.status, 'verified');
    assert.deepEqual(parsed.verification.reasons, ['delayed-ipc']);
    if (detached) assert.equal(result.stderr, 'worker finished\n');
  });

  test('worker exits cleanly without unsettled top-level await when parent disconnects after check', async t => {
    const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ofidd-worker-')));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const worker = path.join(path.dirname(cli), 'rollback-check-worker.mjs');
    write(temp, script, required + '\nexport const verifyRollback = () => ({ verified: true });');
    const child = fork(worker, [], { cwd: temp, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdout.resume();
    const firstMessage = once(child, 'message', { signal: AbortSignal.timeout(15000) });
    child.send({ scriptRoot: temp, scriptPath: script, input: { base: null, head: null, files: ['src/ab.js'] }, trusted: false });
    const [first] = await firstMessage;
    assert.equal(first.configured, true);
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(15000) });
    const stderrEnded = once(child.stderr, 'end', { signal: AbortSignal.timeout(15000) });
    child.disconnect();
    const [[code, signal]] = await Promise.all([exited, stderrEnded]);
    assert.equal(signal, null);
    assert.equal(code, 1, stderr);
    assert.doesNotMatch(stderr, /unsettled top-level await/i);
  });

  test('interleaved partial UTF-8 sequences decode independently on both worker pipes', t => {
    const { temp } = fixture(t);
    write(temp, script, required + `
      import { writeSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      export async function verifyRollback() {
        const out = Buffer.from('界');
        const err = Buffer.from('🌱');
        writeSync(1, out.subarray(0, 1));
        await delay(30);
        writeSync(2, err.subarray(0, 2));
        await delay(30);
        writeSync(1, out.subarray(1));
        writeSync(2, err.subarray(2));
        return { verified: true };
      }`);
    const result = spawnSync(process.execPath, [runner, '--repo', temp], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).verified, true);
    assert.doesNotMatch(result.stderr, /\uFFFD/);
    assert.deepEqual([...result.stderr].sort(), ['界', '🌱'].sort());
  });

  test('the CLI preserves split UTF-8 diagnostics and drains large default failures', t => {
    const { temp } = fixture(t);
    const run = () => spawnSync(process.execPath, [runner, '--repo', temp, '--files-json', '[]'], { encoding: 'utf8' });
    write(temp, script, required + `
      export async function verifyRollback() {
        const bytes = Buffer.from('界'.repeat(30000));
        process.stdout.write(bytes.subarray(0, 16384));
        await new Promise(resolve => setTimeout(resolve, 20));
        process.stdout.write(bytes.subarray(16384));
        return { verified: true };
      }`);
    const success = run();
    assert.equal(success.status, 0);
    assert.equal(JSON.parse(success.stdout).verified, true);
    assert.doesNotMatch(success.stderr, /\uFFFD/);
    assert.equal(success.stderr, '界'.repeat(30000));
    write(temp, script, `
      export default function check() {
        process.stderr.write('x'.repeat(512 * 1024));
        throw Error('default failed');
      }`);
    const failed = run();
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    const { error, diagnostics } = JSON.parse(failed.stderr);
    assert.equal(error, 'default failed');
    assert.equal(diagnostics, 'x'.repeat(512 * 1024));
  });

  test('open handles cannot hang a verified result or mask a rejected snapshot', t => {
    const { temp, git } = fixture(t);
    write(temp, script, required + `
      process.on('SIGTERM', () => {
        if (process.connected) process.send({ error: 'late failure' });
      });
      setInterval(() => {}, 60000);
      export const verifyRollback = () => ({ verified: true });`);
    git('add', script);
    git('commit', '-qm', 'install lingering verifier');
    const run = (...args) => spawnSync(process.execPath, [...args, '--repo', temp],
      { encoding: 'utf8', input: JSON.stringify(answers()), timeout: 8000 });
    const result = run(runner);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).verified, true);
    const prepared = run(cli, 'prepare');
    assert.equal(prepared.status, 0, prepared.stderr);
    write(temp, 'src/ab.js', 'changed after prepare');
    const rejected = run(cli, 'score', '--run-dir', JSON.parse(prepared.stdout).runDir);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(JSON.parse(rejected.stderr).error, /Prepared inputs changed/);
  });

  test('a child exit fails verification closed but a default check exit rejects', async t => {
    const { temp, prepare, score } = fixture(t);
    write(temp, script, required + '\nexport const verifyRollback = () => process.exit(7);');
    const prepared = await prepare();
    const scored = await score(prepared.runDir, answers(prepared.units.map(unit => unit.id)));
    assert.equal(scored.tier, 'high');
    assert.equal(scored.rollback.verified, false);
    assert.equal(scored.rollback.verification.status, 'error');
    assert.match(scored.rollback.verification.reasons[0], /7/);
    write(temp, script, 'export default () => process.exit(8);');
    await assert.rejects(prepare(), /exited.*8/);
  });

  test('failing and malformed hooks keep the high floor', async t => {
    const { temp, prepare, score } = fixture(t);
    for (const [hook, status, reason] of [
      ['() => ({ verified: false, reasons: ["not ready"] })', 'failed', 'not ready'],
      ['async () => { throw Error(" check failed ") }', 'error', 'check failed'],
      ['() => { throw null }', 'error'],
      ['true', 'invalid', 'Expected verifyRollback export to be a function'],
      ...['null', '{}', '{ verified: "true" }', '{ verified: true, reasons: ["  "] }',
        '{ verified: true, reasons: [" padded"] }', '{ verified: true, reasons: undefined }',
        '{ verified: true, extra: 1 }', 'Object.assign(new Date(), { verified: true })',
      ].map(value => ['() => (' + value + ')', 'invalid']),
    ]) await t.test('keeps the high floor for ' + hook, async () => {
      write(temp, script, required + '\nexport const verifyRollback = ' + hook);
      const prepared = await prepare();
      const scored = await score(prepared.runDir, answers(prepared.units.map(unit => unit.id)));
      assert.deepEqual(scored.rollback, prepared.rollback);
      assert.deepEqual(scored.rollback.reasons, ['recover']);
      assert.equal(scored.rollback.verified, false);
      const verification = scored.rollback.verification;
      assert.equal(verification.configured, true);
      assert.equal(verification.status, status);
      assert.equal(verification.reasons.length, 1);
      assert.match(verification.reasons[0], /\S/);
      if (reason) assert.equal(verification.reasons[0], reason);
      assert.equal(scored.tier, 'high');
      assert.deepEqual(scored.reasons, ['rollback_unverified', 'governance_modified']);
    });
  });

  for (const stage of ['prepare', 'score']) test('semantic requirement first supplied at CLI ' + stage, t => {
    const { temp, git } = fixture(t);
    write(temp, script, silent + `
      export async function verifyRollback({ base, head, files }) {
        console.log("verifying");
        await Promise.resolve();
        process.stderr.write("done");
        return { verified: base === null && head === null && files.join() === "src/ab.js" };
      }`);
    git('add', script);
    git('commit', '-qm', 'install verifier');
    function run(command, ...args) {
      const flags = stage === command ? ['--rollback-required'] : [];
      const { status, stdout, stderr } = spawnSync(process.execPath, [cli, command, '--repo', temp, ...flags, ...args],
        { encoding: 'utf8', input: JSON.stringify(answers()) });
      assert.equal(status, 0, stderr);
      const invoked = command === 'score' || stage === 'prepare';
      assert.equal(stderr, invoked ? 'verifying\ndone' : '');
      const result = JSON.parse(stdout);
      assert.equal(result.rollback.verified, invoked);
      assert.deepEqual(result.rollback.verification, { configured: true, status: invoked ? 'verified' : 'not_run', reasons: [] });
      return result;
    }
    const prepared = run('prepare');
    const scored = run('score', '--run-dir', prepared.runDir);
    assert.equal(scored.tier, 'medium');
    assert.deepEqual(scored.reasons, ['rollback_verified']);
    assert.deepEqual(scored.rollback.reasons, ['semantic_rollback_required']);
  });

  test('a late semantic requirement checks the trusted source only after snapshot validation', async t => {
    const { git, temp, prepare, score } = fixture(t);
    write(temp, script, silent + `
      export function verifyRollback() {
        throw Error("failed at " + import.meta.url);
      }`);
    git('add', script);
    git('commit', '-qm', 'trusted verifier');
    write(temp, script, silent + '\nexport const verifyRollback = () => ({ verified: true });');
    const prepared = await prepare({ base: 'HEAD' });
    assert.equal(prepared.rollback.verification.status, 'not_run');
    const reply = answers(prepared.units.map(unit => unit.id));
    const options = { rollbackRequired: true };
    const original = read(temp, 'src/ab.js');
    write(temp, 'src/ab.js', 'changed');
    await assert.rejects(score(prepared.runDir, reply, options), /inputs changed/);
    write(temp, 'src/ab.js', original);
    const scored = await score(prepared.runDir, reply, options);
    assert.equal(scored.rollback.verification.status, 'error');
    assert.match(scored.rollback.verification.reasons[0], /<rollback-root>/);
    assert.equal(scored.tier, 'high');
    const forced = await prepare({ base: 'HEAD', ...options });
    assert.deepEqual((await score(forced.runDir, reply)).rollback, scored.rollback);
  });

  for (const trusted of ['absent', 'failed', 'verified']) test('uses only the trusted verifier when ' + trusted, async t => {
    const { git, temp, prepare, score } = fixture(t);
    const helper = '.ofidd/scripts/ready.mjs';
    const hook = trusted === 'absent' ? '' : `
      export async function verifyRollback({ base, head, files }) {
        const { ready } = await import('./ready.mjs');
        return { verified: ready && base === 'trusted' && head === 'HEAD' && files.includes('${script}') };
      }`;
    write(temp, script, required + hook);
    write(temp, helper, 'export const ready = ' + (trusted === 'verified'));
    git('add', script, helper);
    git('commit', '-qm', 'trusted check');
    git('branch', 'trusted');
    write(temp, script, required + '\nexport const verifyRollback = () => ({ verified: ' + (trusted !== 'verified') + ' });');
    write(temp, helper, 'export const ready = ' + (trusted !== 'verified'));
    git('add', '-A');
    git('commit', '-qm', 'candidate check');
    const prepared = await prepare({ base: 'trusted', head: 'HEAD' });
    const scored = await score(prepared.runDir, answers(prepared.units.map(unit => unit.id)));
    assert.equal(scored.governanceSource, 'trusted_base');
    assert.deepEqual(scored.rollback, prepared.rollback);
    assert.equal(scored.rollback.verification.status, trusted);
    assert.equal(scored.rollback.verified, trusted === 'verified');
    assert.equal(scored.governanceModified, true);
    assert.equal(scored.tier, 'high');
    assert.deepEqual(scored.reasons, [trusted === 'verified' ? 'rollback_verified' : 'rollback_unverified', 'governance_modified']);
  });
});
