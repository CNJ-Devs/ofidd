import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  ABSENT_VERIFICATION, IS_NON_ROOT_POSIX, NO_CHECK, NONE_FILE, STARTER_ROLLBACK,
  addCommit, assertBlocked, assertBroken, assertIntact, assertReport, assertWorktreeIsolated,
  createWorkspace, gitRun, mkdir, okFile, realSlash, symlink, withChmod, withUnlink, writeFile,
} from '../helpers/setup-assertions.mjs';
import { deriveRepoKey } from '../../skills/ofidd/scripts/inspect-setup.mjs';

describe('external worktrees, forks, repo identity, and EACCES precedence', () => {
  test('unsafe external directories, linked worktrees, multi-remote forks, and local-only/bare/submodule identity', async t => {
    const ws = createWorkspace(t, 'ofidd-ext-wt-');
    const extRepo = ws.initGitRepo('ext-wt-main', 'git@gitlab.com:Team-A/Shared/API.git');
    const repoId = 'gitlab.com/team-a/shared/api';
    ws.seedExternal(ws.inspect(extRepo, { external: true }).external.externalDir, { repoId });
    const extAuto = ws.inspect(extRepo);

    const customVol = path.join(ws.persistentRoot, 'fake-tmpdir');
    fs.mkdirSync(customVol, { recursive: true });
    for (const [opts, reason] of [
      [{ externalDir: path.join(os.tmpdir(), 'ofidd-bad-vol') }, 'volatile_temp_dir'],
      [{ externalDir: path.join(os.tmpdir(), '..evil-ofidd') }, 'volatile_temp_dir'],
      [{ externalDir: path.join(extRepo, '..evil-ext') }, 'inside_target_or_git_repo'],
      ...['TMPDIR', 'TEMP', 'TMP'].map(v => [{ externalDir: path.join(customVol, 'ext'), env: { [v]: customVol } }, 'volatile_temp_dir']),
    ]) assert.equal(ws.inspect(extRepo, opts).external.safety.reason, reason);

    const symTarget = path.join(ws.persistentRoot, 'real-ext');
    fs.mkdirSync(symTarget, { recursive: true });
    assert.equal(ws.inspect(extRepo, { externalDir: symlink(ws.persistentRoot, 'sym-ext', symTarget) }).external.safety.reason, 'symlink_external_dir');

    const symSub = ws.seedExternal(path.join(ws.persistentRoot, 'sym-sub-ext'), { repoId });
    for (const sub of ['prep', 'runtime', 'worktrees']) {
      withUnlink(symlink(symSub, sub, symTarget), () => assert.equal(ws.inspect(extRepo, { externalDir: symSub }).external.safety.reason, 'symlink_external_dir', sub));
    }

    const nonTmpParent = path.join(ws.persistentRoot, 'enclosing-parent');
    const nonTmpRepo = path.join(nonTmpParent, 'child-repo');
    fs.mkdirSync(nonTmpRepo, { recursive: true });
    gitRun(nonTmpRepo, ['init', '-q', '-b', 'main']);
    addCommit(nonTmpRepo, { 'a.txt': '1\n' }, 'init');
    assert.equal(ws.inspect(nonTmpRepo, { externalDir: nonTmpParent }).external.safety.reason, 'contains_target_repo');

    const wtB = path.join(ws.tmpRoot, 'ext-wt-b');
    gitRun(extRepo, ['worktree', 'add', '-q', '-b', 'feat/slash-branch', wtB]);
    const rWt = assertIntact(ws.inspect(wtB, { external: true }), {
      external: { isLinkedWorktree: true, externalDir: extAuto.external.externalDir, configPath: extAuto.external.configPath },
    });
    const wtKey = rWt.external.worktreeKey;
    assert.ok(wtKey);
    assert.equal(rWt.external.prepDir, path.join(extAuto.external.worktreesDir, wtKey, 'prep'));
    assert.equal(rWt.external.alignmentDir, rWt.external.prepDir);
    assert.equal(rWt.external.runtimeDir, path.join(extAuto.external.worktreesDir, wtKey, 'runtime'));
    assertWorktreeIsolated(rWt, extAuto);

    const wtBSub = path.join(wtB, 'sub', 'dir');
    fs.mkdirSync(wtBSub, { recursive: true });
    assertReport(ws.inspect(wtBSub, { external: true }), {
      external: { worktreeKey: wtKey, prepDir: rWt.external.prepDir, alignmentDir: rWt.external.alignmentDir, runtimeDir: rWt.external.runtimeDir },
    });
    writeFile(rWt.external.runtimeDir, 'receipt.json', '{}\n');
    withUnlink(path.join(rWt.external.runtimeDir, 'receipt.json'), () =>
      assertReport(ws.inspect(wtB, { external: true }), { external: { prepDraftsState: 'empty', hasPrepDrafts: false } }));

    const ruleDir = ws.seedExternal(path.join(ws.persistentRoot, 'wt-rules'), { repoId }, { 'rules.md': '# R\n', 'scripts/rollback-check.mjs': STARTER_ROLLBACK });
    assertIntact(ws.inspect(wtB, { externalDir: ruleDir }), { effective: { rulesFile: 'rules.md', rollbackCheckScript: 'scripts/rollback-check.mjs' } });
    assertBroken(ws.inspect(extRepo, { externalDir: ws.seedExternal(path.join(ws.persistentRoot, 'non-dir-wt'), { repoId }, { worktrees: 'x\n' }) }), { reason: 'unsafe_external_dir' });

    const unreadExt = ws.seedExternal(path.join(ws.persistentRoot, 'unread-drafts'), { repoId }, { 'prep/draft.md': '# D\n' });
    symlink(unreadExt, 'worktrees/a/prep', symTarget);
    assertReport(ws.inspect(extRepo, { externalDir: unreadExt }), { external: { prepDraftsState: 'unreadable', hasPrepDrafts: null } });

    for (const rel of [`worktrees/${wtKey}`, `worktrees/${wtKey}/prep`, `worktrees/${wtKey}/runtime`, 'runtime']) {
      withUnlink(symlink(symSub, rel, symTarget), () => assert.equal(ws.inspect(wtB, { externalDir: symSub }).external.safety.reason, 'symlink_external_dir', rel));
    }

    const [wtDetA, wtDetB] = ['ext-det-a', 'ext-det-b'].map(n => path.join(ws.tmpRoot, n));
    gitRun(extRepo, ['worktree', 'add', '-q', '--detach', wtDetA, 'HEAD']);
    gitRun(extRepo, ['worktree', 'add', '-q', '--detach', wtDetB, 'HEAD']);
    const [rDetA, rDetB] = [wtDetA, wtDetB].map(d => ws.inspect(d, { external: true }));
    assert.notEqual(rDetA.external.worktreeKey, rDetB.external.worktreeKey);
    assertWorktreeIsolated(rDetA, rDetB);

    withUnlink(symlink(extAuto.external.externalDir, 'runtime', symTarget), () =>
      assertBroken(ws.inspect(extRepo), { activeMode: 'external', reason: 'unsafe_external_dir' }));
    assert.equal(ws.inspect(wtB, { externalDir: path.join(extRepo, '.git', 'ofidd-ext') }).external.safety.reason, 'inside_target_or_git_repo');

    const parentRepo = ws.initGitRepo('parent-repo');
    const nestedChild = path.join(parentRepo, 'submod');
    fs.mkdirSync(nestedChild, { recursive: true });
    gitRun(nestedChild, ['init', '-q', '-b', 'main']);
    addCommit(nestedChild, { 'a.txt': 'hi\n' }, 'child');
    assert.equal(ws.inspect(nestedChild, { externalDir: path.join(parentRepo, 'ext-in-parent') }).external.safety.reason, 'inside_target_or_git_repo');

    // Multi-remote fork disambiguation
    const forkRepo = ws.initGitRepo('fork-repo', 'git@github.com:alice/tool.git');
    gitRun(forkRepo, ['remote', 'add', 'upstream', 'https://github.com/canonical/tool.git']);
    assertReport(ws.inspect(forkRepo, { external: true }), { external: { remoteAmbiguous: true, repoId: 'github.com/canonical/tool' } });
    assert.deepEqual(await ws.rollback(forkRepo, { external: true, files: ['a.js'] }), NO_CHECK);
    const forkSymHome = path.join(ws.persistentRoot, 'fork-sym-home');
    symlink(forkSymHome, path.join('projects', deriveRepoKey('github.com/alice/tool')), symTarget);
    assertBroken(ws.inspect(forkRepo, { env: { OFIDD_HOME: forkSymHome } }), { activeMode: 'external', reason: 'unsafe_external_dir' });
    assert.equal(ws.inspect(forkRepo, { external: true, remote: 'origin' }).external.repoId, 'github.com/alice/tool');
    assertIntact(ws.inspect(forkRepo, { externalDir: ws.seedExternal(path.join(ws.persistentRoot, 'fork-origin-ext'), { repoId: 'github.com/alice/tool' }) }), { external: { remoteAmbiguous: false } });

    const forkBothHome = path.join(ws.persistentRoot, 'fork-both-home');
    ws.seedExternal(path.join(forkBothHome, 'projects', deriveRepoKey('github.com/alice/tool')), { repoId: 'github.com/alice/tool' });
    ws.seedExternal(path.join(forkBothHome, 'projects', deriveRepoKey('github.com/canonical/tool')), { repoId: 'github.com/canonical/tool' }, {
      'scripts/rollback-check.mjs': 'export default () => ({ required: true, reasons: ["Should not run"] });\n',
    });
    assertBroken(ws.inspect(forkRepo, { env: { OFIDD_HOME: forkBothHome } }), { activeMode: 'external', reason: 'ambiguous_remote', effective: null, rollbackCheckScript: NONE_FILE });
    await assert.rejects(() => ws.rollback(forkRepo, { files: ['a.js'], env: { OFIDD_HOME: forkBothHome } }), /ambiguous_remote/);

    // Non-git, local-only Git + linked worktrees, --separate-git-dir, bare .git, submodule, detach/rename stability
    const nonGit = ws.makeCase('ext-nongit');
    const rNonGit = ws.inspect(nonGit, { external: true });
    assertReport(rNonGit, {
      external: { repoId: `local:${realSlash(nonGit)}`, isLinkedWorktree: false, worktreeKey: null, prepDir: path.join(rNonGit.external.externalDir, 'prep'), runtimeDir: path.join(rNonGit.external.externalDir, 'runtime') },
    });

    const localRepo = ws.initGitRepo('ext-local-only');
    const rLP = ws.inspect(localRepo, { external: true });
    assert.deepEqual([rLP.external.isLinkedWorktree, rLP.external.repoId], [false, `local:${realSlash(localRepo)}`]);
    ws.seedExternal(rLP.external.externalDir, { repoId: rLP.external.repoId }, {
      'rules.md': '# Shared\n',
      'scripts/rollback-check.mjs': 'export default ({ files }) => ({ required: files.includes("db/schema.sql"), reasons: files.includes("db/schema.sql") ? ["Schema change"] : [] });\n',
    });
    const [localWt1, localWt2] = ['ext-local-wt1', 'ext-local-wt2'].map(n => path.join(ws.tmpRoot, n));
    gitRun(localRepo, ['worktree', 'add', '-q', '-b', 'feat/local-1', localWt1]);
    gitRun(localRepo, ['worktree', 'add', '-q', '-b', 'feat/local-2', localWt2]);
    const rLW1 = assertIntact(ws.inspect(localWt1), {
      activeMode: 'external', effective: { rulesFile: 'rules.md', rollbackCheckScript: 'scripts/rollback-check.mjs' },
      external: { bindingPresent: true, isLinkedWorktree: true, repoId: rLP.external.repoId, externalDir: rLP.external.externalDir, configPath: rLP.external.configPath },
    });
    const rLW2 = ws.inspect(localWt2);
    assertWorktreeIsolated(rLW1, rLP);
    assertWorktreeIsolated(rLW2, rLW1);
    assert.deepEqual(await ws.rollback(localWt1, { files: ['db/schema.sql'] }), {
      ...NO_CHECK, configured: true, scriptPath: 'scripts/rollback-check.mjs', required: true, reasons: ['Schema change'], verification: ABSENT_VERIFICATION,
    });
    const localMiss = await ws.rollback(localWt1, { files: ['README.md'] });
    assert.deepEqual([localMiss.configured, localMiss.scriptPath, localMiss.required], [true, 'scripts/rollback-check.mjs', false]);

    for (const [label, metaRel] of [['custom', 'ext-sep-gitdir'], ['dotgit', path.join('ext-sep-meta', '.git')]]) {
      const sepPrimary = ws.makeCase(`ext-sep-p-${label}`);
      const sepMeta = path.join(ws.tmpRoot, metaRel);
      fs.mkdirSync(path.dirname(sepMeta), { recursive: true });
      gitRun(sepPrimary, ['init', '-q', '-b', 'main', '--separate-git-dir', sepMeta]);
      addCommit(sepPrimary, { 'README.md': '# sep\n' }, 'init');
      const expectedId = `local:${realSlash(label === 'dotgit' ? path.dirname(sepMeta) : sepMeta)}`;
      const rSepP = ws.inspect(sepPrimary, { external: true });
      assert.equal(rSepP.external.repoId, expectedId);
      ws.seedExternal(rSepP.external.externalDir, { repoId: expectedId });
      const sepWt = path.join(ws.tmpRoot, `ext-sep-wt-${label}`);
      gitRun(sepPrimary, ['worktree', 'add', '-q', '-b', `feat/sep-${label}`, sepWt]);
      assertWorktreeIsolated(assertIntact(ws.inspect(sepWt), { external: { repoId: expectedId } }), rSepP);
    }

    const bareDir = path.join(ws.tmpRoot, 'ext-bare-parent', '.git');
    fs.mkdirSync(path.dirname(bareDir), { recursive: true });
    gitRun(path.dirname(bareDir), ['init', '-q', '--bare', '-b', 'main', bareDir]);
    const [bareSeed, bareWt2] = ['ext-bare-seed', 'ext-bare-wt2'].map(n => path.join(ws.tmpRoot, n));
    gitRun(bareDir, ['worktree', 'add', '-q', bareSeed, '-b', 'main']);
    addCommit(bareSeed, { 'README.md': '# bare\n' }, 'init');
    gitRun(bareDir, ['worktree', 'add', '-q', '-b', 'feat/bare-2', bareWt2]);
    const bareId = `local:${realSlash(bareDir)}`;
    const [rBareDir, rBareW1, rBareW2] = [bareDir, bareSeed, bareWt2].map(d => ws.inspect(d, { external: true }));
    assert.deepEqual([rBareDir.external.repoId, rBareW1.external.repoId, rBareW2.external.repoId], [bareId, bareId, bareId]);
    assertWorktreeIsolated(rBareW1, rBareW2);

    const subHost = ws.initGitRepo('ext-sub-host');
    gitRun(subHost, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', ws.initGitRepo('ext-sub-src'), 'deps/sub']);
    const subWork = path.join(subHost, 'deps', 'sub');
    gitRun(subWork, ['remote', 'remove', 'origin']);
    const expectedSubId = `local:${realSlash(subWork)}`;
    const rSub = ws.inspect(subWork, { external: true });
    assert.equal(rSub.external.repoId, expectedSubId);
    assert.notEqual(rSub.external.repoId, `local:${realSlash(subHost)}`);
    const subWt = path.join(ws.tmpRoot, 'ext-sub-wt');
    gitRun(subWork, ['worktree', 'add', '-q', '-b', 'feat/sub-wt', subWt]);
    assertWorktreeIsolated(assertReport(ws.inspect(subWt, { external: true }), { external: { repoId: expectedSubId } }), rSub);

    const detRepo = ws.initGitRepo('ext-detached', 'https://github.com/oss/det.git');
    const rDetBefore = ws.inspect(detRepo, { external: true });
    gitRun(detRepo, ['checkout', '-q', '--detach', 'HEAD']);
    assertReport(ws.inspect(detRepo, { external: true }), { external: { isLinkedWorktree: false, prepDir: rDetBefore.external.prepDir, runtimeDir: rDetBefore.external.runtimeDir } });
    const wtStable = path.join(ws.tmpRoot, 'ext-det-stable');
    gitRun(detRepo, ['worktree', 'add', '-q', '-b', 'feat/stable-a', wtStable, 'HEAD']);
    const rStable = ws.inspect(wtStable, { external: true });
    assert.equal(rStable.external.isLinkedWorktree, true);
    for (const args of [['branch', '-m', 'feat/stable-b'], ['checkout', '-q', '--detach', 'HEAD']]) {
      gitRun(wtStable, args);
      assertReport(ws.inspect(wtStable, { external: true }), { external: { worktreeKey: rStable.external.worktreeKey, prepDir: rStable.external.prepDir, runtimeDir: rStable.external.runtimeDir } });
    }
  });

  test('sandbox EACCES read denial precedence across external, in-repo, worktrees, and leak scans', { skip: !IS_NON_ROOT_POSIX }, t => {
    const ws = createWorkspace(t, 'ofidd-ext-eacces-');
    const repoId = 'gitlab.com/team-a/shared/api';
    const extRepo = ws.initGitRepo('eacces-ext', 'git@gitlab.com:Team-A/Shared/API.git');
    const wtB = path.join(ws.tmpRoot, 'eacces-wt-b');
    gitRun(extRepo, ['worktree', 'add', '-q', '-b', 'feat/eacces', wtB]);
    const wtKey = ws.inspect(wtB, { external: true }).external.worktreeKey;
    const ruleDir = ws.seedExternal(path.join(ws.persistentRoot, 'rule-dir'), { repoId }, { 'rules.md': '# R\n' });
    const transRepo = ws.seedIntact('eacces-inrepo', 'github', { ref: 'v0.2.0', commitAll: true, remoteUrl: 'https://github.com/team/eacces-inrepo.git' });
    const transExtInit = ws.inspect(transRepo.dir, { external: true, targetRef: 'v0.2.0' });
    ws.seedExternal(transExtInit.external.externalDir, { repoId: 'github.com/team/eacces-inrepo' });
    writeFile(transExtInit.external.prepDir, 'draft.md', '# Dormant\n');

    const blockedParent = path.join(ws.persistentRoot, 'blocked-parent');
    const blockedExt = ws.seedExternal(path.join(blockedParent, 'proj'), { repoId });
    withChmod(blockedParent, 0o000, 0o700, () => {
      assertBlocked(ws.inspect(extRepo, { externalDir: blockedExt }), { activeMode: 'external', reason: 'sandbox_read_blocked' });
      assert.match(ws.cliRb(extRepo, 1, '--external-dir', blockedExt, '--files-json', '[]').error, /sandbox_read_blocked/);
      assertBlocked(ws.inspect(extRepo, { env: { OFIDD_HOME: blockedParent } }));
      assertIntact(ws.inspect(transRepo.dir, { targetRef: 'v0.2.0', env: { OFIDD_HOME: blockedParent } }), { activeMode: 'in-repo', sandboxBlocked: false });
      assertReport(ws.inspect(extRepo, { inRepo: true, env: { OFIDD_HOME: blockedParent } }), { activeMode: 'in-repo', state: 'uninitialized', sandboxBlocked: false });
    });
    withChmod(path.join(ruleDir, 'rules.md'), 0o000, 0o644, () =>
      assertBlocked(ws.inspect(extRepo, { externalDir: ruleDir }), { rulesFile: { status: 'sandbox_blocked' } }));

    const promoRepo = ws.initGitRepo('eacces-promo', 'https://github.com/team/eacces-promo.git');
    const promoInit = ws.inspect(promoRepo, { external: true });
    ws.seedExternal(promoInit.external.externalDir, { repoId: 'github.com/team/eacces-promo' }, { 'rules.md': '# R\n', 'scripts/rollback-check.mjs': STARTER_ROLLBACK });
    fs.mkdirSync(promoInit.external.prepDir, { recursive: true });
    withChmod(promoInit.external.prepDir, 0o000, 0o700, () => assertReport(ws.inspect(promoRepo, { inRepo: true }), {
      external: { prepDraftsState: 'blocked', hasPrepDrafts: null, rulesFile: okFile('rules.md'), rollbackCheckScript: okFile('scripts/rollback-check.mjs') },
    }));

    writeFile(path.join(ruleDir, 'prep', 'a-readable'), 'note.md', '# Draft\n');
    for (const [dirRel, targets] of [
      ['prep/z-blocked', [extRepo]], ['worktrees/z-blocked/prep', [extRepo]],
      [`worktrees/${wtKey}/prep`, [wtB]], ['worktrees', [extRepo, wtB]],
    ]) {
      const targetDir = path.join(ruleDir, dirRel);
      fs.mkdirSync(targetDir, { recursive: true });
      withChmod(targetDir, 0o000, 0o700, () => {
        for (const repo of targets) assertBlocked(ws.inspect(repo, { externalDir: ruleDir }), { activeMode: 'external', external: { prepDraftsState: 'blocked', hasPrepDrafts: null } }, dirRel);
      });
    }

    const symTarget = path.join(ws.persistentRoot, 'eacces-sym-target');
    fs.mkdirSync(symTarget, { recursive: true });
    const maskDir = ws.seedExternal(path.join(ws.persistentRoot, 'mask-sym-eacces'), { repoId });
    symlink(maskDir, 'prep', symTarget);
    mkdir(maskDir, 'worktrees');
    withChmod(path.join(maskDir, 'worktrees'), 0o000, 0o700, () => {
      for (const repo of [extRepo, wtB]) assertBlocked(ws.inspect(repo, { externalDir: maskDir }), { activeMode: 'external' });
    });

    const remBlockedParent = path.join(ws.persistentRoot, 'rem-blocked-parent');
    const remWtTarget = path.join(remBlockedParent, 'orig');
    const remRepo = ws.initGitRepo('rem-core-wt', 'https://github.com/oss/rem-core-wt.git');
    const remWt = path.join(ws.tmpRoot, 'rem-core-wt-linked');
    gitRun(remRepo, ['worktree', 'add', '-q', '-b', 'feat/rem', remWt]);
    fs.mkdirSync(remWtTarget, { recursive: true });
    gitRun(remRepo, ['config', 'core.worktree', remWtTarget]);
    try {
      withChmod(remBlockedParent, 0o000, 0o700, () => {
        assertReport(ws.inspect(remWt), { sandboxBlocked: false, activeMode: 'in-repo', state: 'uninitialized', gitError: null });
        assertBroken(ws.inspect(remRepo), { sandboxBlocked: false, activeMode: 'in-repo', reason: 'broken_git_repo', gitError: true });
      });
    } finally { gitRun(remRepo, ['config', '--unset', 'core.worktree']); }

    const scanErr = ws.initGitRepo('ext-scan-err', 'https://github.com/oss/scan-err.git');
    writeFile(scanErr, 'AGENTS.md', '# A\n');
    writeFile(scanErr, '.gitignore', 'dist/\n');
    writeFile(scanErr, '.gitlab/merge_request_templates/Default.md', '## MR\n');
    withChmod(path.join(scanErr, 'AGENTS.md'), 0o000, 0o644, () =>
      withChmod(path.join(scanErr, '.gitignore'), 0o000, 0o644, () =>
        withChmod(path.join(scanErr, '.gitlab/merge_request_templates'), 0o000, 0o755, () =>
          assertReport(ws.inspect(scanErr, { external: true }), { hasLeakKinds: ['entrypoint_scan_incomplete', 'gitignore_scan_incomplete', 'template_scan_incomplete'] }))));

    for (const hostDir of ['.github', '.gitlab']) {
      const locked = ws.makeCase('inrepo-locked-' + hostDir.slice(1));
      mkdir(locked, hostDir);
      withChmod(path.join(locked, hostDir), 0o000, 0o755, () => assertReport(ws.inspect(locked, { inRepo: true }), { activeMode: 'in-repo', state: 'uninitialized' }));
    }
    withChmod(transExtInit.external.prepDir, 0o000, 0o700, () =>
      assertReport(ws.inspect(transRepo.dir, { targetRef: 'v0.2.0' }), { activeMode: 'in-repo', sandboxBlocked: false, dormantExternalDrafts: null }));
  });
});
