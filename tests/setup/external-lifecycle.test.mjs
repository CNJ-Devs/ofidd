import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  ABSENT_VERIFICATION, CANONICAL_OFIDD_GITIGNORE, INVALID_REGEX_TRACKER, IS_NON_ROOT_POSIX,
  LEGACY_STAGES, NO_CHECK, NONE_FILE, SAMPLE_POLICY, STARTER_ROLLBACK, TRACKER_BASE,
  TRACKER_CASES, VALID_EXTERNAL_BASE, addCommit, assertBlocked, assertBroken, assertIntact,
  assertLegacyConfigRejected, assertReport, createWorkspace, expectedTracker, gitRun,
  okFile, readFile, symlink, unlink, withChmod, withUnlink, writeFile,
} from '../helpers/setup-assertions.mjs';
import {
  deriveRepoKey, inspectSetup, normalizeRepoId, resolveExternalRoot,
} from '../../skills/ofidd/scripts/inspect-setup.mjs';
import { writeTemplates } from '../../skills/ofidd/scripts/render-templates.mjs';

describe('external harness lifecycle, precedence, and footprint leaks', () => {
  test('normalizeRepoId, deriveRepoKey, and resolveExternalRoot precedence', t => {
    const ws = createWorkspace(t, 'ofidd-ext-id-');
    const ghId = 'github.com/cnj-devs/ofidd';
    const glA = 'gitlab.com/team-a/shared/api';
    const glB = 'gitlab.com/team-b/shared/api';
    const glSelf = 'gitlab.corp.local:8443/team-a/shared/api';

    for (const [input, expected] of [
      ['git@github.com:CNJ-Devs/OFIDD.git', ghId], ['https://GITHUB.COM/cnj-devs/ofidd', ghId],
      ['ssh://git@github.com/CNJ-Devs/ofidd.git', ghId], ['git@gitlab.com:Team-A/Shared/API.git', glA],
      ['https://gitlab.com/team-b/shared/api', glB], ['https://gitlab.corp.local:8443/team-a/shared/api.git', glSelf],
      [glSelf, glSelf], ['local:/Users/alice/My Projects/demo', 'local:/Users/alice/My Projects/demo'],
      ['file:///Users/alice/My%20Projects/demo', 'local:/Users/alice/My Projects/demo'],
      ['file:///Users/alice/repo/', 'local:/Users/alice/repo'], ['file:///C:/Users/alice/repo', 'local:C:/Users/alice/repo'],
      ['https://github.com/org/repo?x=/..', 'github.com/org/repo'],
    ]) assert.equal(normalizeRepoId(input), expected, input);

    for (const bad of [
      '/Users/alice/bare-origin.git', 'C:foo/bar', 'https://github.com/org/repo.git.git',
      'https://github.com/org/../other/repo', 'https://github.com/org/%2e%2e/other/repo',
      'https://github.com/org/repo\\..\\other', 'https://github.com/org/repo%5c..%5cother',
      'file:///tmp/a/../b', 'file:///tmp/a\\..\\b', 'file:///tmp/a%5c..%5cb', 'file://evil.example/etc/passwd',
    ]) assert.equal(normalizeRepoId(bad), null, bad);
    assert.notEqual(deriveRepoKey(glA), deriveRepoKey(glB));
    assert.notEqual(deriveRepoKey(glA), deriveRepoKey(glSelf));

    const xdgHome = path.join(ws.persistentRoot, 'xdg-home');
    for (const [env, expected] of [
      [{ OFIDD_HOME: ws.ofiddHome, XDG_CONFIG_HOME: xdgHome }, ws.ofiddHome],
      [{ XDG_CONFIG_HOME: xdgHome }, path.join(xdgHome, 'ofidd')],
      [{ XDG_CONFIG_HOME: 'relative/xdg' }, path.join(ws.fakeHome, '.config', 'ofidd')],
      [{}, path.join(ws.fakeHome, '.config', 'ofidd')],
    ]) assert.equal(resolveExternalRoot({ env, homeDir: ws.fakeHome }).externalRoot, expected);
  });

  test('external lifecycle, legacy/tracker/policy configs, optional assets, rollback execution, and CLI flags', async t => {
    const ws = createWorkspace(t, 'ofidd-ext-life-');
    const extRepo = ws.initGitRepo('ext-gitlab-sub', 'git@gitlab.com:Team-A/Shared/API.git');
    const repoId = 'gitlab.com/team-a/shared/api';

    assert.throws(() => inspectSetup(extRepo, { inRepo: true, external: true }), /mutually exclusive/);
    const uninit = assertReport(ws.inspect(extRepo, { external: true }), {
      activeMode: 'external', state: 'uninitialized', sandboxBlocked: false, footprintLeaks: [],
      external: { repoId, isLinkedWorktree: false, worktreeKey: null },
    });
    assert.equal(path.basename(uninit.external.configPath), 'config.json');
    assert.equal(uninit.external.prepDir, path.join(uninit.external.externalDir, 'prep'));
    assert.equal(uninit.external.alignmentDir, uninit.external.prepDir);
    assert.equal(uninit.external.runtimeDir, path.join(uninit.external.externalDir, 'runtime'));

    ws.seedExternal(uninit.external.externalDir, { repoId, host: 'gitlab', skills: { companion: 'declined' } });
    assertIntact(ws.inspect(extRepo), {
      activeMode: 'external', footprintLeaks: [], noExecutionSettings: true,
      effective: { skills: { companion: 'declined' }, rulesFile: null, tracker: null, rollbackCheckScript: null },
    });
    assertReport(ws.inspect(extRepo, { targetRef: 'v0.2.0' }), { state: 'outdated' });
    assertReport(ws.inspect(extRepo, { targetRef: undefined }), { state: null, needsTargetRef: true });

    const legacyDir = path.join(ws.persistentRoot, 'legacy-binding');
    const legacyCfg = { ...VALID_EXTERNAL_BASE, repoId, skills: { companion: 'enabled' } };
    ws.seedExternal(legacyDir, { ...legacyCfg, autonomy: LEGACY_STAGES });
    const badLegacy = ws.inspect(extRepo, { externalDir: legacyDir });
    assert.equal(badLegacy.activeMode, 'external');
    assertLegacyConfigRejected(badLegacy, 'external');
    assert.equal(badLegacy.effective, null);
    ws.seedExternal(legacyDir, legacyCfg);
    assertIntact(ws.inspect(extRepo, { externalDir: legacyDir }), {
      config: { external: { value: legacyCfg } }, effective: { skills: legacyCfg.skills }, footprintLeaks: [], noExecutionSettings: true,
    });
    ws.seedExternal(legacyDir, { ...legacyCfg, hygiene: { ignore: ['vendor/**'] } });
    assertBroken(ws.inspect(extRepo, { externalDir: legacyDir }), {
      activeMode: 'external', reason: 'schema_invalid_external_config',
      config: { external: { status: 'schema_invalid', valid: false } }, effective: null,
    });
    ws.seedExternal(legacyDir, legacyCfg);

    const trackerDir = path.join(ws.persistentRoot, 'tracker-binding');
    const checkTr = tracker => { ws.seedExternal(trackerDir, { ...VALID_EXTERNAL_BASE, repoId, tracker }); return ws.inspect(extRepo, { externalDir: trackerDir }); };
    for (const tracker of TRACKER_CASES) {
      assertIntact(checkTr(tracker), {
        activeMode: 'external', footprintLeaks: [], effective: { host: 'gitlab', tracker: expectedTracker(tracker) },
        config: { external: { value: { ...VALID_EXTERNAL_BASE, repoId, tracker } } },
      });
    }
    for (const tracker of [{ name: 'Missing' }, INVALID_REGEX_TRACKER]) {
      const r = assertBroken(checkTr(tracker), { config: { external: { status: 'schema_invalid' } }, effective: null });
      if (tracker === INVALID_REGEX_TRACKER) assert.match(r.config.external.errors.join(' '), /tracker\.keyPattern/);
    }
    assertBroken(checkTr({ ...TRACKER_BASE, keySeparator: '/' }), { reason: 'schema_invalid_external_config', effective: null });

    const mismatchDir = ws.seedExternal(path.join(ws.persistentRoot, 'custom-ext'), { repoId: 'github.com/other/repo' }, { 'rules.md': '# Wrong\n' });
    assertBroken(ws.inspect(extRepo, { externalDir: mismatchDir }), { activeMode: 'external', reason: 'repo_id_mismatch', rulesFile: NONE_FILE, effective: null });
    ws.seedExternal(path.join(ws.fakeHome, 'tilde-ext'), { repoId });
    assertIntact(ws.inspect(extRepo, { externalDir: '~/tilde-ext' }));
    assert.throws(() => ws.inspect(extRepo, { externalDir: '~/' }));
    assert.throws(() => ws.inspect(extRepo, { externalDir: '~' }));

    const polDir = path.join(ws.persistentRoot, 'ext-policy');
    const setPol = extra => ws.seedExternal(polDir, { repoId, ...extra });
    const checkPol = () => ws.inspect(extRepo, { externalDir: polDir });
    setPol({});
    writeFile(polDir, 'change-tiering-policy.json', SAMPLE_POLICY);
    assert.equal(checkPol().effective.changeTieringPolicyFile, 'change-tiering-policy.json');
    setPol({ changeTieringPolicyFile: 'custom.json' });
    assert.equal(checkPol().changeTieringPolicyFile.status, 'missing');
    writeFile(polDir, 'custom.json', '{}');
    assertBroken(checkPol());
    writeFile(polDir, 'custom.json', SAMPLE_POLICY);
    assert.equal(checkPol().effective.changeTieringPolicyFile, 'custom.json');
    if (IS_NON_ROOT_POSIX) {
      withChmod(path.join(polDir, 'custom.json'), 0o000, 0o600, () => assertBlocked(checkPol(), { changeTieringPolicyFile: { status: 'sandbox_blocked' } }));
    }
    unlink(polDir, 'custom.json');
    symlink(polDir, 'custom.json', 'change-tiering-policy.json');
    assert.equal(checkPol().changeTieringPolicyFile.targetState, 'symlink');
    for (const changeTieringPolicyFile of ['config.json', 'runtime/x.json', 'worktrees/x.json', 'prep/x.json']) {
      setPol({ changeTieringPolicyFile });
      assert.equal(checkPol().changeTieringPolicyFile.targetState, 'collision');
    }

    const ruleDir = ws.seedExternal(path.join(ws.persistentRoot, 'ext-rules-rb'), { repoId }, {
      'rules.md': '# Ext\n',
      'scripts/rollback-check.mjs': 'export default ({ files }) => ({ required: files.includes("db/schema.sql"), reasons: files.includes("db/schema.sql") ? ["Schema change"] : [] });\n',
    });
    assertIntact(ws.inspect(extRepo, { externalDir: ruleDir }), {
      rulesFile: okFile('rules.md'), rollbackCheckScript: okFile('scripts/rollback-check.mjs'),
      effective: { rulesFile: 'rules.md', rollbackCheckScript: 'scripts/rollback-check.mjs' },
    });
    assert.deepEqual(await ws.rollback(extRepo, { externalDir: ruleDir, files: ['db/schema.sql'] }), {
      ...NO_CHECK, configured: true, scriptPath: 'scripts/rollback-check.mjs', required: true, reasons: ['Schema change'], verification: ABSENT_VERIFICATION,
    });
    assert.equal((await ws.rollback(extRepo, { externalDir: ruleDir, files: ['README.md'] })).required, false);
    assert.equal(ws.cliRb(extRepo, 0, '--external-dir', ruleDir, '--files-json', '["db/schema.sql"]').result.required, true);

    for (const [extra, spec, cliErr] of [
      [{ rulesFile: 'missing.md' }, { reason: 'missing_rules_file' }, false],
      [{ rulesFile: 'prep/bad.md' }, { rulesFile: { targetState: 'collision' } }, false],
      [{ rollbackCheckScript: 'runtime/bad.mjs' }, { rollbackCheckScript: { targetState: 'collision' } }, true],
      [{ rulesFile: 'worktrees/wt/bad.md' }, { rulesFile: { targetState: 'collision' } }, false],
      [{ rollbackCheckScript: 'worktrees/wt/bad.mjs' }, { rollbackCheckScript: { targetState: 'collision' } }, true],
    ]) {
      ws.seedExternal(ruleDir, { repoId, ...extra });
      assertBroken(ws.inspect(extRepo, { externalDir: ruleDir }), spec);
      if (cliErr) assert.match(ws.cliRb(extRepo, 1, '--external-dir', ruleDir, '--files-json', '[]').error, /unsafe_rollback_check_script/);
    }
    ws.seedExternal(ruleDir, { repoId, rulesFile: 'custom/r.md', rollbackCheckScript: 'custom/r.mjs' }, { 'custom/r.md': '# C\n' });
    symlink(ruleDir, 'custom/r.mjs', ws.secretFile);
    assert.equal(ws.inspect(extRepo, { externalDir: ruleDir }).rollbackCheckScript.targetState, 'symlink');
    ws.seedExternal(ruleDir, { repoId });
    unlink(ruleDir, 'custom/r.mjs');

    const unboundRb = path.join(ws.persistentRoot, 'ext-unbound-rb');
    writeFile(unboundRb, 'scripts/rollback-check.mjs', 'export default () => ({ required: true, reasons: ["Should not run"] });\n');
    assert.deepEqual(await ws.rollback(extRepo, { externalDir: unboundRb, files: ['db/schema.sql'] }), NO_CHECK);

    for (const [name, content, exitCode, checked, valid] of [
      ['ofidd-pr.md', '## Rollback / Recovery\nRevert migration 001.\n', 0, true, true],
      ['empty-pr.md', '## Rollback / Recovery\n<!-- TODO -->\n', 2, true, false],
      ['upstream-pr.md', '## Recovery Plan\nRevert migration 001.\n', 0, false, null],
    ]) {
      const f = path.join(ws.tmpRoot, name);
      fs.writeFileSync(f, content);
      const api = await ws.rollback(extRepo, { externalDir: ruleDir, files: ['db/schema.sql'], prBodyFile: f });
      assert.deepEqual([api.required, api.prBodyChecked, api.prBodyValid], [true, checked, valid], name);
      assert.equal(ws.cliRb(extRepo, exitCode, '--external-dir', ruleDir, '--files-json', '["db/schema.sql"]', '--pr-body-file', f).result.prBodyValid, valid, name);
    }

    const promoRepo = ws.initGitRepo('ext-promo', 'https://github.com/team/promo-app.git');
    const promoInit = ws.inspect(promoRepo, { external: true });
    ws.seedExternal(promoInit.external.externalDir, { repoId: 'github.com/team/promo-app', skills: { 'trust-gates': 'enabled' } }, {
      'rules.md': '# Local\n', 'scripts/rollback-check.mjs': STARTER_ROLLBACK,
    });
    writeFile(promoInit.external.alignmentDir, 'notes.md', '# Draft\n');
    assertReport(ws.inspect(promoRepo, { inRepo: true }), {
      activeMode: 'in-repo', state: 'uninitialized', rulesFile: NONE_FILE, effective: null,
      external: { bindingPresent: true, hasPrepDrafts: true, rulesFile: okFile('rules.md'), rollbackCheckScript: okFile('scripts/rollback-check.mjs') },
    });

    const unboundCli = ws.initGitRepo('ext-cli-unbound', 'https://github.com/oss/unbound.git');
    assertReport(ws.cliInspect(unboundCli, ['--external', '--target-ref', 'v0.1.0']).result, { activeMode: 'external', state: 'uninitialized' });
    assertReport(ws.cliInspect(extRepo, ['--external', '--target-ref', 'v0.1.0']).result, { activeMode: 'external', state: 'up-to-date' });
    assertReport(ws.cliInspect(promoRepo, ['--in-repo', '--target-ref', 'v0.1.0']).result, {
      activeMode: 'in-repo', state: 'uninitialized', external: { bindingPresent: true },
    });
  });

  test('built-in precedence, dormancy/wake-up, footprint leaks, and provenance', t => {
    const ws = createWorkspace(t, 'ofidd-ext-dormant-');
    const transRepo = ws.initGitRepo('ext-dormancy', 'https://github.com/team/core-svc.git');
    const transInit = ws.inspect(transRepo, { external: true });
    const extRaw = JSON.stringify({ version: 1, ref: 'v0.1.0', repoId: 'github.com/team/core-svc', skills: { companion: 'declined' } });
    writeFile(transInit.external.externalDir, 'config.json', extRaw);
    writeFile(transInit.external.externalDir, 'rules.md', '# Stale\n');
    assert.equal(ws.inspect(transRepo).activeMode, 'external');

    const rendered = writeTemplates('github', transRepo);
    addCommit(transRepo, {
      'AGENTS.md': '# Rules\nFollow OFIDD.\n',
      '.ofidd/.gitignore': CANONICAL_OFIDD_GITIGNORE,
      '.ofidd/config.json': { version: 1, ref: 'v0.2.0', host: 'github', templates: rendered.templates, skills: { teamgate: 'enabled' } },
    }, 'adopt ofidd');

    for (const external of [false, true]) {
      assertIntact(ws.inspect(transRepo, { external, targetRef: 'v0.2.0' }), {
        activeMode: 'in-repo', externalBindingDormant: true, dormantExternalDrafts: false, sandboxBlocked: false,
        footprintLeaks: [], effective: { ref: 'v0.2.0', skills: { teamgate: 'enabled' }, rulesFile: null },
      });
    }
    assert.equal(fs.readFileSync(transInit.external.configPath, 'utf8'), extRaw);

    writeFile(path.join(transInit.external.worktreesDir, 'wt-rt', 'runtime'), 'receipt.json', '{}\n');
    assert.equal(ws.inspect(transRepo, { targetRef: 'v0.2.0' }).dormantExternalDrafts, false);
    const linkedPrep = path.join(transInit.external.worktreesDir, 'wt-draft', 'prep');
    writeFile(linkedPrep, 'notes.md', '# Linked\n');
    assert.equal(ws.inspect(transRepo, { targetRef: 'v0.2.0' }).dormantExternalDrafts, true);
    unlink(linkedPrep, 'notes.md');
    assert.equal(ws.inspect(transRepo, { targetRef: 'v0.2.0' }).dormantExternalDrafts, false);

    const draftDir = path.join(transInit.external.prepDir, 'wt-old');
    fs.mkdirSync(draftDir, { recursive: true });
    assert.equal(ws.inspect(transRepo, { targetRef: 'v0.2.0' }).dormantExternalDrafts, false);
    withUnlink(symlink(draftDir, 'sym.md', ws.secretFile), () => {
      assert.equal(ws.inspect(transRepo, { targetRef: 'v0.2.0' }).dormantExternalDrafts, false);
    });
    writeFile(draftDir, 'plan.md', '# Draft\n');
    assertReport(ws.inspect(transRepo, { targetRef: 'v0.2.0' }), { externalBindingDormant: true, dormantExternalDrafts: true });

    gitRun(transRepo, ['checkout', '-q', 'HEAD~1']);
    assertIntact(ws.inspect(transRepo), { activeMode: 'external', externalBindingDormant: false, effective: { skills: { companion: 'declined' }, rulesFile: 'rules.md' } });
    gitRun(transRepo, ['checkout', '-q', 'main']);

    const savedCfg = readFile(transRepo, '.ofidd/config.json');
    const validCfgCopy = path.join(ws.tmpRoot, 'saved-config.json');
    fs.writeFileSync(validCfgCopy, savedCfg, 'utf8');
    writeFile(transRepo, '.ofidd/config.json', '{corrupt');
    assertBroken(ws.inspect(transRepo, { external: true, targetRef: 'v0.2.0' }), { activeMode: 'in-repo', externalBindingDormant: true });
    unlink(transRepo, '.ofidd/config.json');
    symlink(transRepo, '.ofidd/config.json', validCfgCopy);
    assertBroken(ws.inspect(transRepo, { external: true, targetRef: 'v0.2.0' }), {
      activeMode: 'in-repo', externalBindingDormant: true, reason: 'unsafe_main_config',
    });
    unlink(transRepo, '.ofidd/config.json');
    assertBroken(ws.inspect(transRepo, { external: true, targetRef: 'v0.2.0' }), { activeMode: 'in-repo', reason: 'missing_ofidd_config' });
    assertBroken(ws.inspect(transRepo, { inRepo: true, targetRef: 'v0.2.0' }), { activeMode: 'in-repo', reason: 'missing_ofidd_config', hasPriorEvidence: ['HEAD:.ofidd/config.json'] });
    writeFile(transRepo, '.ofidd/config.json', savedCfg);

    const onlyCfg = ws.initGitRepo('ext-only-head-cfg', 'https://github.com/team/only-cfg.git');
    addCommit(onlyCfg, { '.ofidd/config.json': savedCfg }, 'only config');
    unlink(onlyCfg, '.ofidd/config.json');
    assertBroken(ws.inspect(onlyCfg, { inRepo: true, targetRef: 'v0.2.0' }), {
      activeMode: 'in-repo', reason: 'missing_ofidd_config', priorEvidence: ['HEAD:.ofidd/config.json'],
    });

    const leakRepo = ws.initGitRepo('ext-leaks', 'https://github.com/oss/upstream.git');
    addCommit(leakRepo, {
      'AGENTS.md': '# Upstream\nRun pytest.\n',
      '.github/pull_request_template.md': '## Summary\nDescribe changes.\n',
      '.gitlab/merge_request_templates/Default.md': '## MR Summary\n',
    }, 'upstream');
    assert.deepEqual(ws.inspect(leakRepo, { external: true }).footprintLeaks, []);
    for (const [f, v] of [['.ofidd/plan.md', 'd'], ['ofidd.json', '{}'], ['ofidd.local.json', '{}'], ['ofidd.external.json', '{}'],
      ['AGENTS.md', '# Upstream\nFollow OFIDD.\n'], ['.gitignore', '.ofidd/\n'], ['.git/info/exclude', 'ofidd.local.json\n']]) writeFile(leakRepo, f, v);
    writeTemplates('gitlab', leakRepo);
    assertReport(ws.inspect(leakRepo, { external: true }), {
      hasLeakKinds: ['ofidd_dir', 'project_config', 'local_config', 'external_config', 'entrypoint_pointer', 'gitignore', 'git_exclude', 'template'],
    });

    const provRepo = ws.initGitRepo('ext-prov', 'https://github.com/oss/prov.git');
    addCommit(provRepo, {
      '.github/pull_request_template.md': '## Checklist\n- Commit-Locked Source Anchor\n',
      '.gitignore': '.ofidd/\n', 'ofidd.json': '{}\n',
    }, 'upstream');
    assertReport(ws.inspect(provRepo, { external: true }), { activeMode: 'external', footprintLeaks: [] });
    writeFile(provRepo, 'ofidd.json', '{"modified":true}\n');
    assertReport(ws.inspect(provRepo, { external: true }), { hasLeakKinds: ['project_config'] });
    gitRun(provRepo, ['checkout', '-q', '--', 'ofidd.json']);
    writeFile(provRepo, '.gitignore', '[[:alpha:]]mp/\n');
    assertReport(ws.inspect(provRepo, { external: true }), { activeMode: 'external', hasLeakKinds: ['gitignore_scan_incomplete'] });
    writeFile(provRepo, '.git/info/exclude', '[[:alpha:]]mp/\n');
    assertReport(ws.inspect(provRepo, { external: true }), { activeMode: 'external', hasLeakKinds: ['git_exclude_scan_incomplete'] });

    const unborn = ws.makeCase('ext-unborn');
    gitRun(unborn, ['init', '-q', '-b', 'main']);
    writeFile(unborn, 'AGENTS.md', '# Project\nRun tests.\n');
    gitRun(unborn, ['add', 'AGENTS.md']);
    writeFile(unborn, 'AGENTS.md', '# Project\nFollow OFIDD.\n');
    assertReport(ws.inspect(unborn, { external: true }), { activeMode: 'external', hasLeakKinds: ['entrypoint_pointer'] });
  });
});
