import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  IS_NON_ROOT_POSIX, NONE_FILE, STARTER_ROLLBACK,
  assertBlocked, assertBroken, assertIntact, assertReport, createGitEnv, createWorkspace,
  gitRun, mkdir, okFile, symlink, unlink, unsafeFile, withChmod, withEnv, withUnlink, writeFile,
} from '../helpers/setup-assertions.mjs';

function countOverlayReads(targetFile, fn) {
  const targetReal = fs.realpathSync(targetFile);
  let reads = 0;
  const origOpen = fs.openSync;
  const origRead = fs.readFileSync;
  const hit = p => { if (typeof p !== 'string') return false; try { return fs.realpathSync(p) === targetReal; } catch { return path.resolve(p) === targetReal; } };
  fs.openSync = function (p, ...r) { if (hit(p)) reads++; return origOpen.call(this, p, ...r); };
  fs.readFileSync = function (p, ...r) { if (hit(p)) reads++; return origRead.call(this, p, ...r); };
  try { return { result: fn(), reads }; } finally { fs.openSync = origOpen; fs.readFileSync = origRead; }
}

describe('optional local rules overlays (Section 50)', () => {
  test('in-repo, external, and global overlay discovery, safety, collisions, sandbox, and CLI', t => {
    const ws = createWorkspace(t, 'ofidd-overlay-');
    const overlayHome = path.join(ws.persistentRoot, 'overlay-home');
    const overlayFakeHome = path.join(ws.persistentRoot, 'overlay-fake-home');
    fs.mkdirSync(overlayHome, { recursive: true });
    fs.mkdirSync(overlayFakeHome, { recursive: true });
    const overlayEnv = { OFIDD_HOME: overlayHome, PATH: ws.extEnv.PATH };
    const globalPath = path.join(fs.realpathSync(overlayHome), 'rules.local.md');
    const check = (repo, extra = {}) => ws.inspect(repo, { env: overlayEnv, homeDir: overlayFakeHome, ...extra });

    // 50a-50b: absent -> valid both -> custom rulesFile -> uninitialized
    const s50 = ws.seedIntact('s50-inrepo', 'github', { commitAll: true });
    assertIntact(check(s50.dir), { globalRulesFile: NONE_FILE, localRulesFile: NONE_FILE, effective: { globalRulesFile: null, localRulesFile: null } });

    writeFile(overlayHome, 'rules.local.md', '# Global\n');
    writeFile(s50.dir, '.ofidd/rules.local.md', '# Repo local\n');
    assertIntact(check(s50.dir), {
      globalRulesFile: okFile(globalPath), localRulesFile: okFile('.ofidd/rules.local.md'),
      effective: { globalRulesFile: globalPath, localRulesFile: '.ofidd/rules.local.md' },
    });

    const s50Custom = ws.seedIntact('s50-custom', 'github', { extraConfig: { rulesFile: 'docs/team-rules.md' } });
    writeFile(s50Custom.dir, 'docs/team-rules.md', '# Team\n');
    writeFile(s50Custom.dir, '.ofidd/rules.local.md', '# Local\n');
    assertIntact(check(s50Custom.dir), {
      rulesFile: okFile('docs/team-rules.md', 'config'), localRulesFile: okFile('.ofidd/rules.local.md'), globalRulesFile: okFile(globalPath),
    });

    const s50Uninit = ws.makeCase('s50-uninit');
    writeFile(s50Uninit, '.ofidd/rules.local.md', '# Uninit\n');
    assertReport(check(s50Uninit), {
      state: 'uninitialized', priorEvidence: [], exactReasons: [],
      globalRulesFile: okFile(globalPath), localRulesFile: okFile('.ofidd/rules.local.md'),
    });

    // 50c-50d: tracked/deleted, symlink, dir, broken .git, entrypoint & rulesFile collisions
    gitRun(s50.dir, ['add', '-f', '.ofidd/rules.local.md']);
    assertBroken(check(s50.dir), { reason: 'unsafe_local_rules_file', localRulesFile: unsafeFile('.ofidd/rules.local.md', 'tracked'), effective: { localRulesFile: null } });
    unlink(s50.dir, '.ofidd/rules.local.md');
    assertBroken(check(s50.dir), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'tracked' } });
    gitRun(s50.dir, ['rm', '--cached', '-q', '.ofidd/rules.local.md']);

    withUnlink(symlink(s50.dir, '.ofidd/rules.local.md', ws.secretFile), () =>
      assertBroken(check(s50.dir), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'symlink' } }));
    mkdir(s50.dir, '.ofidd/rules.local.md');
    assertBroken(check(s50.dir), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'not_file' } });
    fs.rmdirSync(path.join(s50.dir, '.ofidd/rules.local.md'));

    const s50GitErr = ws.seedIntact('s50-broken-git');
    writeFile(s50GitErr.dir, '.git', 'gitdir: /nonexistent-ofidd-local-gitdir\n');
    writeFile(s50GitErr.dir, '.ofidd/rules.local.md', '# Broken\n');
    assertBroken(check(s50GitErr.dir), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'git_error' } });
    assertBroken(check(s50.dir, { entrypoint: '.ofidd/rules.local.md' }), { reasons: ['unsafe_entrypoint', 'unsafe_local_rules_file'], localRulesFile: { targetState: 'collision' } });
    assertBroken(check(ws.seedIntact('s50-rcol', 'github', { extraConfig: { rulesFile: '.ofidd/rules.local.md' } }).dir), {
      reasons: ['unsafe_rules_file', 'unsafe_local_rules_file'], localRulesFile: { targetState: 'collision' },
    });

    // 50e: external mode overlays (primary + linked worktree), collision, symlink, mismatch, promotion
    const repoId = 'gitlab.com/team-a/shared/api';
    const extRepo = ws.initGitRepo('s50-ext', 'git@gitlab.com:Team-A/Shared/API.git');
    const wtB = path.join(ws.tmpRoot, 's50-wt-b');
    gitRun(extRepo, ['worktree', 'add', '-q', '-b', 'feat/s50', wtB]);
    const extRuleDir = ws.seedExternal(path.join(ws.persistentRoot, 'ext-rule-dir'), { repoId }, { 'rules.md': '# Ext\n' });
    writeFile(extRuleDir, 'rules.local.md', '# Ext local\n');
    withUnlink(path.join(extRuleDir, 'rules.local.md'), () => {
      for (const target of [extRepo, wtB]) {
        assertIntact(check(target, { externalDir: extRuleDir }), {
          activeMode: 'external', footprintLeaks: [],
          globalRulesFile: okFile(globalPath), localRulesFile: okFile('rules.local.md'),
          external: { localRulesFile: okFile('rules.local.md') },
          effective: { globalRulesFile: globalPath, localRulesFile: 'rules.local.md' },
        });
      }
      ws.seedExternal(extRuleDir, { repoId, rulesFile: 'rules.local.md' });
      assertBroken(check(extRepo, { externalDir: extRuleDir }), {
        reasons: ['unsafe_rules_file', 'unsafe_local_rules_file'],
        rulesFile: { targetState: 'collision' }, localRulesFile: { targetState: 'collision' },
      });
      ws.seedExternal(extRuleDir, { repoId });
    });
    withUnlink(symlink(extRuleDir, 'rules.local.md', ws.secretFile), () =>
      assertBroken(check(extRepo, { externalDir: extRuleDir }), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'symlink' } }));
    assertBroken(check(extRepo, { externalDir: ws.seedExternal(path.join(ws.persistentRoot, 'mismatch'), { repoId: 'github.com/other/repo' }, { 'rules.local.md': '# W\n' }) }), { localRulesFile: NONE_FILE });

    const promoRepo = ws.initGitRepo('s50-promo', 'https://github.com/team/s50-promo.git');
    ws.seedExternal(ws.inspect(promoRepo, { external: true }).external.externalDir, { repoId: 'github.com/team/s50-promo' }, { 'rules.local.md': '# Promo\n' });
    writeFile(ws.ofiddHome, 'rules.local.md', '# Global promo\n');
    withUnlink(path.join(ws.ofiddHome, 'rules.local.md'), () => assertReport(ws.inspect(promoRepo, { inRepo: true }), {
      activeMode: 'in-repo', state: 'uninitialized', localRulesFile: NONE_FILE,
      external: { localRulesFile: okFile('rules.local.md') },
      globalRulesFile: okFile(path.join(fs.realpathSync(ws.ofiddHome), 'rules.local.md')),
    }));

    // 50f: global overlay safety
    const symEmptyTarget = path.join(ws.persistentRoot, 'sym-empty-target');
    fs.mkdirSync(symEmptyTarget, { recursive: true });
    const symEmptyLink = symlink(ws.persistentRoot, 'sym-empty-link', symEmptyTarget);
    assertIntact(check(s50.dir, { env: { OFIDD_HOME: symEmptyLink } }), { globalRulesFile: NONE_FILE });
    writeFile(symEmptyTarget, 'rules.local.md', '# Behind sym\n');
    assertBroken(check(s50.dir, { env: { OFIDD_HOME: symEmptyLink } }), { reason: 'unsafe_global_rules_file', globalRulesFile: { targetState: 'symlink' } });

    const symGlobalHome = path.join(ws.persistentRoot, 'sym-global-file');
    symlink(symGlobalHome, 'rules.local.md', ws.secretFile);
    const dirGlobalHome = path.join(ws.persistentRoot, 'dir-global-home');
    mkdir(dirGlobalHome, 'rules.local.md');
    const insideRepoHome = path.join(s50.dir, '.tmp-ofidd-home');
    writeFile(insideRepoHome, 'rules.local.md', '# Inside\n');
    const encParent = path.join(ws.persistentRoot, 'enc-parent');
    const encRepo = path.join(encParent, 'child');
    fs.mkdirSync(encRepo, { recursive: true });
    gitRun(encRepo, ['init', '-q', '-b', 'main']);
    writeFile(encParent, 'rules.local.md', '# Enc\n');
    try {
      for (const [label, repo, opts, targetState] of [
        ['sym-file', s50.dir, { env: { OFIDD_HOME: symGlobalHome } }, 'symlink'],
        ['not-file', s50.dir, { env: { OFIDD_HOME: dirGlobalHome } }, 'not_file'],
        ['inside', s50.dir, { env: { OFIDD_HOME: insideRepoHome } }, 'inside_target_or_git_repo'],
        ['enclosing', encRepo, { inRepo: true, env: { OFIDD_HOME: encParent } }, 'contains_target_repo'],
      ]) assertBroken(check(repo, opts), { reason: 'unsafe_global_rules_file', globalRulesFile: { targetState } }, label);
    } finally {
      fs.rmSync(insideRepoHome, { recursive: true, force: true });
      unlink(encParent, 'rules.local.md');
    }

    // 50g: non-blocking global sandbox denial vs blocking active external local overlay denial
    if (IS_NON_ROOT_POSIX) {
      const lockedGlobal = path.join(ws.persistentRoot, 'locked-global');
      writeFile(lockedGlobal, 'rules.local.md', '# Locked\n');
      withChmod(lockedGlobal, 0o000, 0o700, () => {
        for (const [repo, extra] of [[s50.dir, {}], [extRepo, { externalDir: extRuleDir }]]) {
          assertIntact(check(repo, { ...extra, env: { OFIDD_HOME: lockedGlobal } }), {
            sandboxBlocked: false, globalRulesFile: { status: 'sandbox_blocked' }, effective: { globalRulesFile: null },
          });
        }
      });
      const lockedExtLocal = path.join(extRuleDir, 'rules.local.md');
      writeFile(extRuleDir, 'rules.local.md', '# Locked\n');
      withUnlink(lockedExtLocal, () => withChmod(lockedExtLocal, 0o000, 0o600, () =>
        assertBlocked(check(extRepo, { externalDir: extRuleDir }), { activeMode: 'external', localRulesFile: { status: 'sandbox_blocked' } })));
    }

    // 50h: CLI end-to-end output includes globalRulesFile & localRulesFile
    writeFile(s50.dir, '.ofidd/rules.local.md', '# CLI\n');
    withUnlink(path.join(s50.dir, '.ofidd/rules.local.md'), () => {
      assertIntact(ws.cliInspect(s50.dir, ['--target-ref', 'v0.1.0'], {
        env: createGitEnv({ OFIDD_HOME: overlayHome, XDG_CONFIG_HOME: undefined }),
      }).result, {
        globalRulesFile: { path: globalPath, status: 'ok' }, localRulesFile: okFile('.ofidd/rules.local.md'),
        effective: { globalRulesFile: globalPath, localRulesFile: '.ofidd/rules.local.md' },
      });
    });
  });

  test('overlay hardening regressions (50i-50k): ignorecase, collisions, coincident roots, single-read, and rollback', async t => {
    const ws = createWorkspace(t, 'ofidd-overlay-hard-');
    const overlayHome = path.join(ws.persistentRoot, 'ov-home');
    const overlayFakeHome = path.join(ws.persistentRoot, 'ov-fake-home');
    fs.mkdirSync(overlayHome, { recursive: true });
    fs.mkdirSync(overlayFakeHome, { recursive: true });
    writeFile(overlayHome, 'rules.local.md', '# Global\n');
    const overlayEnv = { OFIDD_HOME: overlayHome, PATH: ws.extEnv.PATH };
    const check = (repo, extra = {}) => ws.inspect(repo, { env: overlayEnv, homeDir: overlayFakeHome, ...extra });
    const rb = (repo, extra = {}) => ws.rollback(repo, { env: overlayEnv, homeDir: overlayFakeHome, ...extra });

    const repoId = 'gitlab.com/team-a/shared/api';
    const extRepo = ws.initGitRepo('s50h-ext', 'git@gitlab.com:Team-A/Shared/API.git');
    const extRuleDir = ws.seedExternal(path.join(ws.persistentRoot, 's50h-ext-dir'), { repoId }, { 'rules.md': '# Ext\n', 'scripts/rollback-check.mjs': STARTER_ROLLBACK });
    const s50 = ws.seedIntact('s50h-inrepo', 'github', { commitAll: true });

    // 50i(1) & 50j(1): case-insensitive tracked .OFIDD/rules.local.md + core.ignorecase=yes + GIT_LITERAL_PATHSPECS=1
    const sCase = ws.seedIntact('s50-case', 'github', { commitAll: true });
    gitRun(sCase.dir, ['config', 'core.ignorecase', 'true']);
    writeFile(sCase.dir, '.ofidd/rules.local.md', '# Case\n');
    const blob = gitRun(sCase.dir, ['hash-object', '-w', '.ofidd/rules.local.md']).trim();
    gitRun(sCase.dir, ['update-index', '--add', '--cacheinfo', `100644,${blob},.OFIDD/rules.local.md`]);
    assertBroken(check(sCase.dir), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'tracked' } });
    unlink(sCase.dir, '.ofidd/rules.local.md');
    assertBroken(check(sCase.dir), { localRulesFile: { targetState: 'tracked' } });
    gitRun(sCase.dir, ['config', 'core.ignorecase', 'yes']);
    withEnv({ GIT_LITERAL_PATHSPECS: '1' }, () => assertBroken(check(sCase.dir), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'tracked' } }));

    const sMissingGit = ws.seedIntact('s50-missing-git');
    writeFile(sMissingGit.dir, '.git', 'gitdir: /nonexistent-ofidd-missing-gitdir\n');
    assertBroken(check(sMissingGit.dir), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'git_error' } });

    // 50i(2): ignore coverage gap omitting rules.local.md
    const sUnig = ws.seedIntact('s50-unig', 'github', { ofiddGitignore: 'config.local.json\n__ofidd_probe__.local.md\nprep/\nruntime/\n', git: true });
    writeFile(sUnig.dir, '.ofidd/rules.local.md', '# Unig\n');
    assertBroken(check(sUnig.dir), { reasons: ['missing_ofidd_gitignore_entries', 'unsafe_local_rules_file'], localRulesFile: { targetState: 'not_ignored' }, effective: { localRulesFile: null } });

    // 50i(3), 50j(5), 50k(5): cross-layer collision + single-read across active/promo/dormant
    const crossExt = path.join(ws.persistentRoot, 'cross-ext');
    const crossGlobal = path.join(crossExt, 'personal');
    ws.seedExternal(crossExt, { repoId, rulesFile: 'personal/rules.local.md' });
    writeFile(crossGlobal, 'rules.local.md', '# Cross\n');
    const crossFile = path.join(crossGlobal, 'rules.local.md');
    const rCA = countOverlayReads(crossFile, () => check(extRepo, { externalDir: crossExt, env: { OFIDD_HOME: crossGlobal } }));
    assertBroken(rCA.result, { reasons: ['unsafe_global_rules_file', 'unsafe_rules_file'], globalRulesFile: { targetState: 'collision' }, rulesFile: { targetState: 'collision' }, external: { rulesFile: { targetState: 'collision' } } });
    assert.equal(rCA.reads, 1);
    const rCP = countOverlayReads(crossFile, () => check(extRepo, { inRepo: true, externalDir: crossExt, env: { OFIDD_HOME: crossGlobal } }));
    assertReport(rCP.result, { activeMode: 'in-repo', globalRulesFile: { status: 'ok' }, external: { bindingPresent: true, rulesFile: { status: 'unsafe', targetState: 'collision' } } });
    assert.equal(rCP.reads, 1);

    const dormantColRepo = ws.seedIntact('s50-dormant-col', 'github', { commitAll: true, remoteUrl: 'https://github.com/oss/dormant-col.git' });
    const dormantColExt = path.join(ws.persistentRoot, 'dormant-col-ext');
    const dormantColGlobal = path.join(dormantColExt, 'personal');
    ws.seedExternal(dormantColExt, { repoId: 'github.com/oss/dormant-col', rulesFile: 'personal/rules.local.md' });
    writeFile(dormantColGlobal, 'rules.local.md', '# Dormant\n');
    const rCD = countOverlayReads(path.join(dormantColGlobal, 'rules.local.md'), () => check(dormantColRepo.dir, { externalDir: dormantColExt, env: { OFIDD_HOME: dormantColGlobal } }));
    assertIntact(rCD.result, { activeMode: 'in-repo', externalBindingDormant: true, globalRulesFile: { status: 'ok' }, external: { rulesFile: { targetState: 'collision' } } });
    assert.equal(rCD.reads, 1);

    // 50i(4), 50j(2), 50j(6): coincident externalDir === OFIDD_HOME + symlink check + single-read
    const sharedRoot = ws.seedExternal(path.join(ws.persistentRoot, 'coinc-root'), { repoId }, { 'rules.local.md': '# Shared\n' });
    const sharedFile = path.join(sharedRoot, 'rules.local.md');
    const rAct = countOverlayReads(sharedFile, () => check(extRepo, { externalDir: sharedRoot, env: { OFIDD_HOME: sharedRoot } }));
    assertIntact(rAct.result, { activeMode: 'external', globalRulesFile: NONE_FILE, localRulesFile: okFile('rules.local.md'), effective: { globalRulesFile: null, localRulesFile: 'rules.local.md' } });
    assert.equal(rAct.reads, 1);
    withUnlink(symlink(sharedRoot, 'prep', ws.persistentRoot), () => {
      const rU = countOverlayReads(sharedFile, () => check(extRepo, { externalDir: sharedRoot, env: { OFIDD_HOME: sharedRoot } }));
      assertBroken(rU.result, { reason: 'unsafe_external_dir', globalRulesFile: { status: 'none' } });
      assert.equal(rU.reads, 1);
    });
    const rP = countOverlayReads(sharedFile, () => check(extRepo, { inRepo: true, externalDir: sharedRoot, env: { OFIDD_HOME: sharedRoot } }));
    assertReport(rP.result, { activeMode: 'in-repo', globalRulesFile: { status: 'ok' }, external: { localRulesFile: { status: 'ok' } } });
    assert.equal(rP.reads, 1);
    const dormantShared = ws.seedExternal(path.join(ws.persistentRoot, 'dormant-shared'), { repoId: 'github.com/oss/dormant-col' }, { 'rules.local.md': '# D\n' });
    const rD = countOverlayReads(path.join(dormantShared, 'rules.local.md'), () => check(dormantColRepo.dir, { externalDir: dormantShared, env: { OFIDD_HOME: dormantShared } }));
    assertIntact(rD.result, { activeMode: 'in-repo', externalBindingDormant: true, globalRulesFile: { status: 'ok' }, external: { localRulesFile: { status: 'ok' } } });
    assert.equal(rD.reads, 1);
    withUnlink(symlink(ws.persistentRoot, 'sym-home-coinc', sharedRoot), () =>
      assertBroken(check(extRepo, { externalDir: sharedRoot, env: { OFIDD_HOME: path.join(ws.persistentRoot, 'sym-home-coinc') } }), {
        activeMode: 'external', reason: 'unsafe_global_rules_file', globalRulesFile: { targetState: 'symlink' },
      }));

    // 50i(5) & 50k(1): malformed OFIDD_HOME='~/' across all modes + CLI
    const forkRepo = ws.initGitRepo('s50-fork', 'git@github.com:alice/s50-tool.git');
    gitRun(forkRepo, ['remote', 'add', 'upstream', 'https://github.com/canonical/s50-tool.git']);
    for (const [repo, extra] of [[extRepo, { externalDir: extRuleDir }], [s50.dir, { inRepo: true }], [s50.dir, {}], [extRepo, { external: true }], [forkRepo, { inRepo: true }]]) {
      assertBroken(check(repo, { ...extra, env: { OFIDD_HOME: '~/' } }), { reason: 'unsafe_global_rules_file', globalRulesFile: { targetState: 'invalid_external_root' } });
    }
    assertBroken(ws.cliInspect(s50.dir, ['--in-repo', '--target-ref', 'v0.1.0'], {
      env: createGitEnv({ OFIDD_HOME: '~/', XDG_CONFIG_HOME: undefined }),
    }).result, { globalRulesFile: { targetState: 'invalid_external_root' } });

    // 50i(6): XDG & default home discovery, non-derivation, dormant unsafe overlay isolation
    const xdgRoot = path.join(ws.persistentRoot, 'xdg-ov');
    writeFile(xdgRoot, 'ofidd/rules.local.md', '# XDG\n');
    assertIntact(check(s50.dir, { env: { XDG_CONFIG_HOME: xdgRoot } }), { globalRulesFile: { status: 'ok', path: path.join(fs.realpathSync(xdgRoot), 'ofidd', 'rules.local.md') } });
    writeFile(overlayFakeHome, '.config/ofidd/rules.local.md', '# Def\n');
    assertIntact(check(s50.dir, { env: {} }), { globalRulesFile: { status: 'ok', path: path.join(fs.realpathSync(overlayFakeHome), '.config', 'ofidd', 'rules.local.md') } });
    const noDerive = ws.seedIntact('s50-noderive', 'github', { extraConfig: { rulesFile: 'docs/team-rules.md' } });
    writeFile(noDerive.dir, 'docs/team-rules.md', '# T\n');
    writeFile(noDerive.dir, 'docs/team-rules.local.md', '# No\n');
    assertIntact(check(noDerive.dir), { localRulesFile: NONE_FILE });
    const dormantSymDir = ws.inspect(dormantColRepo.dir, { external: true }).external.externalDir;
    ws.seedExternal(dormantSymDir, { repoId: 'github.com/oss/dormant-col' });
    withUnlink(symlink(dormantSymDir, 'rules.local.md', ws.secretFile), () => assertIntact(ws.inspect(dormantColRepo.dir), { activeMode: 'in-repo' }));

    // 50i(7): file-level chmod 000 + runRollbackCheck interactions
    if (IS_NON_ROOT_POSIX) {
      const lockedGHome = path.join(ws.persistentRoot, 'locked-gfile');
      writeFile(lockedGHome, 'rules.local.md', '# L\n');
      await withChmod(path.join(lockedGHome, 'rules.local.md'), 0o000, 0o600, async () => {
        assertIntact(check(s50.dir, { env: { OFIDD_HOME: lockedGHome } }), { sandboxBlocked: false, globalRulesFile: { status: 'sandbox_blocked' } });
        const r = await rb(extRepo, { externalDir: extRuleDir, files: ['README.md'], env: { OFIDD_HOME: lockedGHome } });
        assert.deepEqual([r.configured, r.required], [true, false]);
      });
      await withChmod(sharedFile, 0o000, 0o600, async () => {
        assertBlocked(check(extRepo, { externalDir: sharedRoot, env: { OFIDD_HOME: sharedRoot } }), { localRulesFile: { status: 'sandbox_blocked' } });
        await assert.rejects(() => rb(extRepo, { externalDir: sharedRoot, files: ['README.md'], env: { OFIDD_HOME: sharedRoot } }), /sandbox_read_blocked/);
      });
      const inRepoLocked = path.join(s50.dir, '.ofidd/rules.local.md');
      writeFile(s50.dir, '.ofidd/rules.local.md', '# U\n');
      await withUnlink(inRepoLocked, () => withChmod(inRepoLocked, 0o000, 0o600, async () => {
        assertBroken(check(s50.dir), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'unreadable' } });
        await assert.rejects(() => rb(s50.dir, { files: ['README.md'] }), /unsafe_local_rules_file/);
      }));
    }

    writeFile(extRuleDir, 'rules.local.md', '# Valid\n');
    await withUnlink(path.join(extRuleDir, 'rules.local.md'), async () => {
      const r = await rb(extRepo, { externalDir: extRuleDir, files: ['README.md'] });
      assert.deepEqual([r.configured, r.required], [true, false]);
    });
    const symGlobalHome = path.join(ws.persistentRoot, 'sym-g-rb');
    symlink(symGlobalHome, 'rules.local.md', ws.secretFile);
    await assert.rejects(() => rb(extRepo, { externalDir: extRuleDir, files: ['README.md'], env: { OFIDD_HOME: symGlobalHome } }), /unsafe_global_rules_file/);

    // 50j(4) & 50k(2): deleted config+gitignore unignored local + worktree-inherited core.ignorecase=yes
    const sDelCfg = ws.seedIntact('s50-del-cfg', 'github', { commitAll: true });
    unlink(sDelCfg.dir, '.ofidd/config.json');
    unlink(sDelCfg.dir, '.ofidd/.gitignore');
    writeFile(sDelCfg.dir, '.ofidd/rules.local.md', '# Unig\n');
    assertBroken(check(sDelCfg.dir), { reasons: ['missing_ofidd_config', 'unsafe_local_rules_file'], localRulesFile: { targetState: 'not_ignored' } });
    await assert.rejects(() => rb(sDelCfg.dir, { files: ['README.md'] }), /unsafe_local_rules_file/);

    const sInh = ws.seedIntact('s50-inh-case', 'github', { git: true });
    gitRun(sInh.dir, ['config', 'extensions.worktreeConfig', 'true']);
    try { gitRun(sInh.dir, ['config', '--local', '--unset', 'core.ignorecase']); } catch {}
    gitRun(sInh.dir, ['config', '--worktree', 'core.ignorecase', 'yes']);
    gitRun(sInh.dir, ['add', '.']);
    gitRun(sInh.dir, ['commit', '-q', '-m', 'init']);
    writeFile(sInh.dir, '.ofidd/rules.local.md', '# Inh\n');
    const inhBlob = gitRun(sInh.dir, ['hash-object', '-w', '.ofidd/rules.local.md']).trim();
    gitRun(sInh.dir, ['update-index', '--add', '--cacheinfo', `100644,${inhBlob},.OFIDD/rules.local.md`]);
    assertBroken(check(sInh.dir), { reason: 'unsafe_local_rules_file', localRulesFile: { targetState: 'tracked' } });

    // 50j(3), 50k(3), 50k(4): host FS case-sensitivity independence + coincident case-aliased symlink projection
    const [caseL, caseU] = ['case-host-ofidd', 'case-host-OFIDD'].map(n => path.join(ws.persistentRoot, n));
    fs.mkdirSync(caseL, { recursive: true });
    fs.mkdirSync(caseU, { recursive: true });
    const hostCaseSensitive = (() => {
      try { const l = fs.lstatSync(caseL, { bigint: true }), u = fs.lstatSync(caseU, { bigint: true }); return l.dev !== u.dev || l.ino !== u.ino; }
      catch { return false; }
    })();

    if (hostCaseSensitive) {
      const chRepo = ws.initGitRepo('s50-ch', 'https://gitlab.com/team-a/shared/case-host.git');
      gitRun(chRepo, ['config', 'core.ignorecase', 'true']);
      ws.seedExternal(caseL, { repoId: 'gitlab.com/team-a/shared/case-host' }, { 'rules.local.md': '# L\n' });
      writeFile(caseU, 'rules.local.md', '# U\n');
      assertIntact(check(chRepo, { externalDir: caseL, env: { OFIDD_HOME: caseU } }), {
        activeMode: 'external', globalRulesFile: { status: 'ok', path: path.join(fs.realpathSync(caseU), 'rules.local.md') }, localRulesFile: { status: 'ok', path: 'rules.local.md' },
      });
      const csExt = ws.seedExternal(path.join(ws.persistentRoot, 'cs-ext'), { repoId: 'gitlab.com/team-a/shared/cs-ext', rulesFile: 'Rules.local.md' }, { 'Rules.local.md': '# U\n', 'rules.local.md': '# L\n' });
      const csRepo = ws.initGitRepo('s50-cs', 'https://gitlab.com/team-a/shared/cs-ext.git');
      gitRun(csRepo, ['config', 'core.ignorecase', 'yes']);
      assertIntact(check(csRepo, { externalDir: csExt }), { rulesFile: okFile('Rules.local.md', 'config'), localRulesFile: okFile('rules.local.md') });
    } else {
      const ciExt = ws.seedExternal(path.join(ws.persistentRoot, 'ci-ext'), { repoId: 'gitlab.com/team-a/shared/ci-ext', rulesFile: 'Rules.local.md' }, { 'Rules.local.md': '# S\n' });
      const ciRepo = ws.initGitRepo('s50-ci', 'https://gitlab.com/team-a/shared/ci-ext.git');
      gitRun(ciRepo, ['config', 'core.ignorecase', 'false']);
      assertBroken(check(ciRepo, { externalDir: ciExt }), { rulesFile: { targetState: 'collision' }, localRulesFile: { targetState: 'collision' } });
    }

    const symCoinc = ws.seedExternal(path.join(ws.persistentRoot, 'coinc-sym-leaf'), { repoId });
    symlink(symCoinc, 'rules.local.md', ws.secretFile);
    const symAlias = hostCaseSensitive ? symCoinc : path.join(ws.persistentRoot, 'COINC-SYM-LEAF');
    assertReport(check(extRepo, { inRepo: true, externalDir: symCoinc, env: { OFIDD_HOME: symAlias } }), {
      external: { localRulesFile: { status: 'unsafe', targetState: 'symlink', symlinkPath: 'rules.local.md' } },
    });
  });
});
