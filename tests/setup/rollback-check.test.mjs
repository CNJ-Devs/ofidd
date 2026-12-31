import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  ABSENT_VERIFICATION, DEFAULT_CHECK, NO_CHECK, REPO_ROOT, STARTER_ROLLBACK,
  addCommit, assertBroken, assertIntact, checkBatch, createWorkspace, gitRun, mkdir,
  okFile, readFile, settleChecks, symlink, unlink, writeFile,
} from '../helpers/setup-assertions.mjs';

describe('in-repo rollback check discovery, isolation, PR body, and Git diff', () => {
  test('optional check discovery, precedence, path safety, and schema rejections', async t => {
    const ws = createWorkspace(t, 'ofidd-rb-disc-');
    const gh = ws.seedIntact('s31-gh');
    const prior = ws.makeCase('s31-prior');
    writeFile(prior, 'AGENTS.md', 'Follow OFIDD rules.\n');

    assert.deepEqual(await ws.rollback(gh.dir, { forceVerify: true }), { ...NO_CHECK, verification: ABSENT_VERIFICATION });
    assert.deepEqual(await ws.rollback(gh.dir), NO_CHECK);
    assert.deepEqual(ws.cliRb(prior, 0).result, NO_CHECK);

    const customScript = 'checks/rollback.mjs';
    const { dir, cfg } = ws.seedIntact('s31-check');
    const setCfg = extra => writeFile(dir, '.ofidd/config.json', { ...cfg, ...extra });
    const check = (extra = {}) => ws.inspect(dir, { targetRef: cfg.ref, ...extra });

    writeFile(dir, DEFAULT_CHECK, STARTER_ROLLBACK);
    assertIntact(check(), { rollbackCheckScript: okFile(DEFAULT_CHECK), effective: { rollbackCheckScript: DEFAULT_CHECK } });
    assert.deepEqual(await ws.rollback(dir, { files: ['migrations/001'] }), { ...NO_CHECK, configured: true, scriptPath: DEFAULT_CHECK });

    setCfg({ rollbackCheckScript: customScript });
    assertBroken(check(), {
      reason: 'missing_rollback_check_script',
      rollbackCheckScript: { path: customScript, source: 'config', status: 'missing' }, effective: { rollbackCheckScript: null },
    });
    assert.match(ws.cliRb(dir, 1).error, /missing_rollback_check_script/);

    unlink(dir, DEFAULT_CHECK);
    symlink(dir, DEFAULT_CHECK, ws.secretFile);
    writeFile(dir, customScript, STARTER_ROLLBACK);
    assertIntact(check(), { rollbackCheckScript: okFile(customScript, 'config'), effective: { rollbackCheckScript: customScript } });
    assert.deepEqual(await ws.rollback(dir, { files: [] }), { ...NO_CHECK, configured: true, scriptPath: customScript });
    assert.equal(ws.cliRb(dir, 0, '--files-json', '[]').result.scriptPath, customScript);
    assert.equal(check({ entrypoint: DEFAULT_CHECK }).entrypoint.targetState, 'collision');

    const assertUnsafe = (targetState, extra) => assertBroken(check(extra), {
      reason: 'unsafe_rollback_check_script', rollbackCheckScript: { status: 'unsafe', targetState }, effective: { rollbackCheckScript: null },
    });
    assertUnsafe('collision', { entrypoint: customScript });
    writeFile(dir, 'checks/.gitignore', '*.mjs\n');
    assertUnsafe('ignored');
    setCfg({});
    assertUnsafe('symlink');
    assert.match(ws.cliRb(dir, 1).error, /unsafe_rollback_check_script/);
    assert.ok(assertUnsafe('collision', { entrypoint: DEFAULT_CHECK }).reasons.includes('unsafe_entrypoint'));
    setCfg({ templates: { ...cfg.templates, [DEFAULT_CHECK]: null } });
    assertUnsafe('collision');
    for (const rollbackCheckScript of ['.ofidd/prep/x.mjs', '.ofidd/runtime/x.mjs', '.ofidd/x.local.mjs']) {
      setCfg({ rollbackCheckScript });
      assertUnsafe('collision');
    }
    for (const extra of [
      ...['.ofidd/config.json', '.ofidd/config.local.json', '.gitignore', '.ofidd/.gitignore',
        '.github/pull_request_template.md', '.ofidd/rules.md'].map(rollbackCheckScript => ({ rollbackCheckScript })),
      { rulesFile: DEFAULT_CHECK }, { rulesFile: customScript, rollbackCheckScript: customScript },
    ]) {
      setCfg(extra);
      assertBroken(check(), { reason: 'schema_invalid_main_config' }, JSON.stringify(extra));
    }
  });

  test('repository check, auto-discovery without config, stdout/stderr isolation, and verifyRollback hook', async t => {
    const ws = createWorkspace(t, 'ofidd-rb-iso-');
    for (const file of [
      'skills/ofidd/assets/templates/ofidd.schema.json', 'skills/ofidd/assets/templates/ofidd.local.schema.json',
      'skills/ofidd/assets/templates/ofidd.external.schema.json', 'skills/ofidd/assets/templates/ofidd.change-tiering-policy.schema.json',
      'skills/ofidd/assets/templates/ofidd.gitignore', 'skills/ofidd/assets/templates/labels.yml', 'skills/ofidd/scripts/render-templates.mjs',
    ]) {
      const hit = await ws.rollback(REPO_ROOT, { files: [file] });
      assert.deepEqual([hit.required, hit.reasons.length], [true, 1], file);
    }
    assert.equal(ws.cliRb(REPO_ROOT, 0, '--files-json', '["./skills/ofidd/assets/templates/labels.yml"]').result.required, true);
    assert.deepEqual(await ws.rollback(REPO_ROOT, { files: [
      'skills/ofidd/scripts/inspect-setup.mjs', 'skills/ofidd/scripts/run-rollback-check.mjs',
      'skills/ofidd/references/evidence-trail.md', 'README.md', 'skills/ofidd/assets/templates/rollback-check.mjs',
    ] }), { ...NO_CHECK, configured: true, scriptPath: DEFAULT_CHECK });

    const noCfg = ws.makeCase('s32-no-config');
    writeFile(noCfg, 'AGENTS.md', 'Follow OFIDD.\n');
    writeFile(noCfg, DEFAULT_CHECK, [
      'console.log("imported");',
      'export default async ({ base, head, files }) => {',
      '  console.log("log"); await Promise.resolve(); console.info("info"); console.debug("debug");',
      '  if (files.includes("print")) { console.dir("dir value"); console.table(["table value"]); }',
      '  if (files.includes("fail")) { console.warn("warn value"); console.error("error value"); throw Error("noisy failure"); }',
      '  return { required: true, reasons: [JSON.stringify({base, head, files})] };',
      '}',
    ].join('\n'));
    assertBroken(ws.inspect(noCfg, { targetRef: undefined }), { reason: 'missing_ofidd_config' });
    const noisy = ws.cliRb(noCfg, 0, '--files-json', JSON.stringify(['./nested\\file']));
    assert.deepEqual([noisy.stderr, noisy.result.required, JSON.parse(noisy.result.reasons[0])], [
      'imported\nlog\ninfo\ndebug\n', true, { base: null, head: null, files: ['nested/file'] },
    ]);
    assert.match(ws.cliRb(noCfg, 2, '--files-json', '["print"]', '--pr-body-file', path.join(REPO_ROOT, '.github/pull_request_template.md')).stderr, /dir value[\s\S]*table value/);
    assert.deepEqual(ws.cliRb(noCfg, 1, '--files-json', '["fail"]'), {
      status: 'error', error: 'noisy failure', diagnostics: noisy.stderr + 'warn value\nerror value\n',
    });

    writeFile(noCfg, DEFAULT_CHECK, [
      'export default () => ({ required: true, reasons: ["recover"] });',
      'export async function verifyRollback({ files }) { process.stdout.write("verifying"); await Promise.resolve(); console.error(" done"); return { verified: true, reasons: files }; }',
    ].join('\n'));
    const verified = ws.cliRb(noCfg, 0, '--files-json', '["./nested/file"]');
    assert.deepEqual([verified.stderr, verified.result.verified, verified.result.verification], [
      'verifying done\n', true, { configured: true, status: 'verified', reasons: ['nested/file'] },
    ]);

    const forced = ws.makeCase('s32-force-verify');
    writeFile(forced, DEFAULT_CHECK, STARTER_ROLLBACK + '\nexport const verifyRollback = 42;');
    const idle = await ws.rollback(forced, { files: [] });
    assert.deepEqual([idle.verified, idle.verification], [false, { configured: true, status: 'not_run', reasons: [] }]);
    const badHook = await ws.rollback(forced, { files: [], forceVerify: true });
    assert.deepEqual([badHook.required, badHook.verified, badHook.verification], [
      false, false, { configured: true, status: 'invalid', reasons: ['Expected verifyRollback export to be a function'] },
    ]);

    writeFile(noCfg, DEFAULT_CHECK, 'export default async ({ files }) => { if (files.includes("fail")) throw Error("check failed"); await new Promise(r => setImmediate(r)); return { required: false, reasons: [] }; };');
    const origConsole = Object.fromEntries(['log', 'info', 'debug', 'warn', 'error', 'dir', 'table'].map(k => [k, console[k]]));
    for (const fail of [false, true]) {
      const first = ws.rollback(noCfg, { files: fail ? ['fail'] : [] });
      await settleChecks([fail ? assert.rejects(first, /check failed/) : first, ws.rollback(noCfg, { files: [] })]);
      for (const [k, orig] of Object.entries(origConsole)) assert.equal(console[k], orig);
    }
  });

  test('invalid check modules, malformed inputs, and clean CommonMark PR body integration', async t => {
    const ws = createWorkspace(t, 'ofidd-rb-val-');
    await checkBatch([
      'export default 42', "export default () => { throw Error('failed') }", 'export default () => null',
      'export default () => ({ required: 1, reasons: [] })', 'export default () => ({ required: true, reasons: [] })',
      'export default () => ({ required: false })', "export default () => ({ required: true, reasons: 'text' })",
      'export default () => Object.assign(new Date(), { required: false, reasons: [] })',
      ...[null, '', ' ', ' padded '].map(r => `export default () => ({ required: true, reasons: [${JSON.stringify(r)}] })`),
    ], async (source, idx) => {
      const dir = ws.makeCase('s33-inv-' + idx);
      writeFile(dir, 'AGENTS.md', 'Follow OFIDD.\n');
      writeFile(dir, DEFAULT_CHECK, source);
      await ws.cliRbAsync(dir, 1, '--files-json', '[]');
    });

    const noCfg = ws.makeCase('s33-inputs');
    writeFile(noCfg, 'AGENTS.md', 'Follow OFIDD.\n');
    writeFile(noCfg, DEFAULT_CHECK, STARTER_ROLLBACK);
    await checkBatch(['[', 'null', '{}', '[1]', '[""]', '["./"]', '["."]', JSON.stringify(['a\0b'])],
      raw => ws.cliRbAsync(noCfg, 1, '--files-json', raw));
    writeFile(noCfg, '.ofidd/config.local.json', { rollbackCheckScript: DEFAULT_CHECK });
    assert.match(ws.cliRb(noCfg, 1).error, /schema_invalid/);
    const badMain = ws.seedIntact('s33-bad-json');
    writeFile(badMain.dir, '.ofidd/config.json', '{broken');
    assert.match(ws.cliRb(badMain.dir, 1).error, /invalid_json/);
    assert.match(ws.cliRb(ws.seedIntact('s33-bad-schema', 'github', { extraConfig: { rulesFile: DEFAULT_CHECK } }).dir, 1).error, /schema_invalid/);

    // Clean CommonMark PR body integration smoke (parser edge cases live in tests/hygiene/markdown.test.mjs)
    const prRepo = ws.makeCase('s34-pr-body');
    writeFile(prRepo, DEFAULT_CHECK, 'export default ({ files }) => ({ required: files.length > 0, reasons: files.length ? ["triggered"] : [] });');
    const missingBody = path.join(ws.tmpRoot, 'missing-body.md');
    ws.cliRb(prRepo, 1, '--files-json', '["triggered"]', '--pr-body-file', missingBody);
    const skipped = ws.cliRb(prRepo, 0, '--files-json', '[]', '--pr-body-file', missingBody).result;
    assert.deepEqual([skipped.prBodyChecked, skipped.prBodyValid], [false, null]);

    const h = '## Rollback / Recovery (optional)\n';
    const checkBodies = (valid, bodies) => checkBatch(bodies, async (body, idx) => {
      const file = path.join(ws.tmpRoot, `body-${valid}-${idx}.md`);
      fs.writeFileSync(file, body);
      const { result } = await ws.cliRbAsync(prRepo, valid ? 0 : 2, '--files-json', '["triggered"]', '--pr-body-file', file);
      assert.deepEqual([result.prBodyChecked, result.prBodyValid], [true, valid]);
    });
    await checkBodies(false, [
      '', '## Verification Evidence\nPassed', h + '### Recovery steps\n<!-- fill -->\n- [ ]\n---',
      '```md\n' + h + 'fake\n```', readFile(REPO_ROOT, '.github/pull_request_template.md'),
    ]);
    await checkBodies(true, [
      h + '- Restore backed-up state.', h + '### Rollback steps\nRevert the migration.\n---',
      'Earlier `<!--` literal\n\n' + h + 'Restore the snapshot.',
      '> ~~~\n> example\n> ~~~\n## rollback/recovery\r\nForward-fix only.', '## Rollback / Recovery ##\nForward-fix only.',
    ]);
  });

  test('Git diff paths, renames, submodules, broken setup fail-closed, traversal, and console isolation', async t => {
    const ws = createWorkspace(t, 'ofidd-rb-git-');
    const repo = ws.makeCase('s35-git');
    const git = (...args) => gitRun(repo, args).trim();
    git('init', '-q');
    const protectedFile = 'skills/ofidd/assets/templates/labels.yml';
    const base = addCommit(repo, {
      [DEFAULT_CHECK]: `export default input => ({ required: input.files.includes(${JSON.stringify(protectedFile)}), reasons: [JSON.stringify(input)] })`,
      [protectedFile]: 'tracked labels', 'README.md': 'tracked path',
    }, 'base');
    const head = addCommit(repo, { 'space and\nnewline': 'tracked' }, 'head');
    git('mv', protectedFile, 'other.yml');
    git('config', 'status.showUntrackedFiles', 'no');
    writeFile(repo, 'untracked/nested/new.txt', 'new');

    assert.deepEqual(JSON.parse(ws.cliRb(repo, 0, '--base', base, '--head', head).result.reasons[0]), { base, head, files: ['space and\nnewline'] });
    const assertRename = (result, ...extra) => {
      assert.equal(result.required, true);
      assert.deepEqual(JSON.parse(result.reasons[0]).files.sort(), [protectedFile, 'other.yml', ...extra].sort());
    };
    assertRename(await ws.rollback(repo, { base }), 'space and\nnewline');
    assertRename(await ws.rollback(repo), 'untracked/nested/new.txt');
    git('commit', '-qm', 'rename');
    assertRename(ws.cliRb(repo, 0, '--base', head, '--head', 'HEAD').result);

    await checkBatch([
      ['--base', 'README.md'], ['--base', 'HEAD:README.md'], ['--base', 'HEAD', '--head', 'HEAD:README.md', '--files-json', '[]'],
      ['--base', 'README.md', '--files-json', '[]'], ['--base', 'unknown-ref'], ['--base=-bad'], ['--base', base, '--head=-bad'],
    ], args => ws.cliRbAsync(repo, 1, ...args));
    assert.equal(ws.cliRb(repo, 0, '--base', base, '--head', head, '--files-json', '[]').result.required, false);
    assert.match(ws.cliRb(repo, 1, '--head', 'HEAD').error, /--head requires --base/);

    git('checkout', '-qb', 'divergent-base', base);
    const divergentBase = addCommit(repo, { [protectedFile]: 'base-only change' }, 'base-only');
    assert.equal(ws.cliRb(repo, 0, '--base', divergentBase, '--head', head).result.required, false);

    git('config', 'diff.ignoreSubmodules', 'all');
    git('update-index', '--add', '--cacheinfo', `160000,${base},sub`);
    mkdir(repo, 'sub');
    git('commit', '-qm', 'add gitlink');
    const beforeSub = git('rev-parse', 'HEAD');
    git('update-index', '--cacheinfo', `160000,${head},sub`);
    assert.ok(JSON.parse((await ws.rollback(repo)).reasons[0]).files.includes('sub'));
    git('commit', '-qm', 'bump gitlink');
    assert.ok(JSON.parse(ws.cliRb(repo, 0, '--base', beforeSub, '--head', 'HEAD').result.reasons[0]).files.includes('sub'));

    const missingIg = ws.seedIntact('s36-missing-ig');
    writeFile(missingIg.dir, DEFAULT_CHECK, 'export default () => ({ required: false, reasons: [] });\n');
    unlink(missingIg.dir, '.ofidd/.gitignore');
    assert.match(ws.cliRb(missingIg.dir, 1).error, /missing_ofidd_gitignore/);
    const unsafeRules = ws.makeCase('s36-unsafe-rules');
    writeFile(unsafeRules, 'AGENTS.md', 'Follow OFIDD.\n');
    symlink(unsafeRules, '.ofidd/rules.md', ws.secretFile);
    assert.match(ws.cliRb(unsafeRules, 1).error, /unsafe_rules_file/);
    const unsafeEntry = ws.makeCase('s36-unsafe-entry');
    symlink(unsafeEntry, 'AGENTS.md', ws.secretFile);
    assert.match(ws.cliRb(unsafeEntry, 1).error, /unsafe_entrypoint/);

    await checkBatch(['../outside.mjs', '/absolute/file', 'C:\\tmp\\file', 'other/../migrations/x.sql', '//server/share', 'db/./migrations/001.sql', 'db/migrations/.'],
      async bad => assert.match((await ws.cliRbAsync(repo, 1, '--files-json', JSON.stringify([bad]))).error, /repository-relative/));
    assert.match(ws.cliRb(ws.seedIntact('s36-uncfg').dir, 1, '--files-json', '["../bad"]').error, /repository-relative/);

    const namedOk = ws.makeCase('s36-named-ok');
    writeFile(namedOk, DEFAULT_CHECK, 'import { log, info } from "node:console"; log("named-log"); export default () => { info("named-info"); return { required: false, reasons: [] }; };\n');
    assert.equal(ws.cliRb(namedOk, 0, '--files-json', '["./docs/a..b.md"]').result.required, false);
    const namedErr = ws.makeCase('s36-named-err');
    writeFile(namedErr, DEFAULT_CHECK, 'import { warn, error } from "node:console"; warn("named-warn"); export default () => { error("named-err"); process.stderr.write("raw-stderr\\n"); throw new Error("boom"); };\n');
    const errRes = ws.cliRb(namedErr, 1, '--files-json', '["docs/a.md"]');
    assert.equal(errRes.error, 'boom');
    assert.match(errRes.diagnostics, /named-warn[\s\S]*named-err[\s\S]*raw-stderr/);

    const libNoise = ws.makeCase('s36-lib-noise');
    writeFile(libNoise, DEFAULT_CHECK, 'import { log, error } from "node:console"; export default () => { log("lib-log"); error("lib-err"); console.error("lib-console-err"); return { required: false, reasons: [] }; };\n');
    const libRun = spawnSync(process.execPath, [
      '--input-type=module', '-e',
      'import { runRollbackCheck } from "./skills/ofidd/scripts/run-rollback-check.mjs"; process.stdout.write(JSON.stringify(await runRollbackCheck(process.argv[1], { files: ["docs/a.md"] })));',
      libNoise,
    ], { cwd: REPO_ROOT, encoding: 'utf8', env: ws.cliEnv });
    assert.equal(libRun.status, 0, libRun.stderr);
    assert.equal(JSON.parse(libRun.stdout).required, false);
    assert.match(libRun.stderr, /lib-log[\s\S]*lib-err[\s\S]*lib-console-err/);

    const customEntry = ws.seedIntact('s36-custom-entry');
    fs.renameSync(path.join(customEntry.dir, 'AGENTS.md'), path.join(customEntry.dir, 'CLAUDE.md'));
    assert.match(ws.cliRb(customEntry.dir, 1, '--files-json', '[]').error, /missing_entrypoint/);
    assert.equal(ws.cliRb(customEntry.dir, 0, '--entrypoint', 'CLAUDE.md', '--files-json', '[]').result.configured, false);
  });
});
