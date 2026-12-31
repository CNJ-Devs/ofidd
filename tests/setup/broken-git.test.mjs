import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  IS_NON_ROOT_POSIX, addCommit, assertBlocked, assertBroken, assertReport,
  createWorkspace, gitRun, mkdir, realSlash, symlink, withChmod, withEnv, writeFile,
} from '../helpers/setup-assertions.mjs';
import { deriveRepoKey, detectRepoIdentity, scanFootprintLeaks } from '../../skills/ofidd/scripts/inspect-setup.mjs';

describe('broken .git gitfiles, corrupt metadata, and Git env shims (Section 51)', () => {
  test('broken .git fixtures fail closed while valid non-standard Git layouts remain clean', async t => {
    const ws = createWorkspace(t, 'ofidd-broken-git-');
    const localeEnv = { ...ws.extEnv, LC_ALL: 'zh_CN.UTF-8', LANG: 'de_DE.UTF-8', GIT_DIR: '/nonexistent-ambient-git-dir' };

    // 51a: genuine non-Git dir stays clean under non-C locale + bogus ambient GIT_DIR
    const plain = ws.makeCase('s51-plain');
    assertReport(ws.inspect(plain, { env: localeEnv }), { state: 'uninitialized', gitError: null });
    assertReport(ws.inspect(plain, { external: true, env: localeEnv }), {
      state: 'uninitialized', gitError: null, external: { repoId: `local:${realSlash(plain)}` },
    });

    // 51b-51f: stale gitfile, malformed gitfile, empty .git/, corrupt HEAD, intact+broken .git, dangling symlink
    const stale = ws.makeCase('s51-stale-wt');
    const staleSub = path.join(stale, 'src/nested');
    fs.mkdirSync(staleSub, { recursive: true });
    writeFile(stale, '.git', `gitdir: ${path.join(ws.tmpRoot, 'deleted-main/.git/worktrees/stale-wt')}\n`);
    for (const target of [stale, staleSub]) {
      for (const external of [false, true]) {
        assertBroken(ws.inspect(target, { external, env: localeEnv }), {
          ...(external ? { activeMode: 'external' } : {}),
          reason: 'broken_git_repo', gitError: /git rev-parse|not a git repository/i,
        });
      }
    }
    for (const external of [true, false]) {
      await assert.rejects(() => ws.rollback(stale, { external, files: ['README.md'] }), /broken_git_repo/);
    }

    const malformed = ws.makeCase('s51-malformed');
    writeFile(malformed, '.git', 'not-a-valid-gitfile\n');
    assertBroken(ws.inspect(malformed, { external: true }), { reason: 'broken_git_repo', gitError: /git rev-parse|gitfile/i });

    const emptyGit = ws.makeCase('s51-empty-git');
    const emptyGitSub = path.join(emptyGit, 'pkg/app');
    mkdir(emptyGit, '.git');
    fs.mkdirSync(emptyGitSub, { recursive: true });
    for (const target of [emptyGit, emptyGitSub]) {
      for (const external of [false, true]) {
        assertBroken(ws.inspect(target, { external }), { reason: 'broken_git_repo', gitError: /Corrupt or unreadable Git metadata/i });
      }
    }

    const corruptHead = ws.makeCase('s51-corrupt-head');
    mkdir(corruptHead, '.git/objects');
    mkdir(corruptHead, '.git/refs');
    writeFile(corruptHead, '.git/HEAD', 'garbage\n');
    assertBroken(ws.inspect(corruptHead), { reason: 'broken_git_repo', gitError: /Corrupt or unreadable Git metadata/i });

    const intactBroken = ws.seedIntact('s51-intact-broken');
    mkdir(intactBroken.dir, '.git');
    assertBroken(ws.inspect(intactBroken.dir), { intact: false, reason: 'broken_git_repo' });

    if (process.platform !== 'win32') {
      const symGit = ws.makeCase('s51-dangling-sym');
      symlink(symGit, '.git', path.join(ws.tmpRoot, 'missing-git-target'));
      assertBroken(ws.inspect(symGit, { external: true }), { reason: 'broken_git_repo', gitError: /Corrupt or unreadable Git metadata/i });
    }

    // 51g: broken .git/ or dangling symlink nested inside valid enclosing repo fails closed
    const outer = ws.initGitRepo('s51-outer', 'https://github.com/oss/outer-valid.git');
    const validSub = path.join(outer, 'packages/app');
    fs.mkdirSync(validSub, { recursive: true });
    assertReport(ws.inspect(validSub, { external: true }), { state: 'uninitialized', gitError: null, external: { repoId: 'github.com/oss/outer-valid' } });

    const nestedEmpty = path.join(outer, 'nested-empty-git');
    const nestedEmptySub = path.join(nestedEmpty, 'src');
    mkdir(nestedEmpty, '.git');
    fs.mkdirSync(nestedEmptySub, { recursive: true });
    const nestedTargets = [nestedEmpty, nestedEmptySub];
    if (process.platform !== 'win32') {
      const nestedSym = path.join(outer, 'nested-dangling-sym');
      symlink(nestedSym, '.git', path.join(ws.tmpRoot, 'missing-nested-target'));
      const outerSpace = ws.initGitRepo('s51-outer-space ', 'https://github.com/oss/outer-space.git');
      const spaceNested = path.join(outerSpace, 'nested-empty');
      mkdir(spaceNested, '.git');
      nestedTargets.push(nestedSym, spaceNested);
    }
    for (const target of nestedTargets) {
      assertBroken(ws.inspect(target, { external: true }), {
        reason: 'broken_git_repo', gitError: /skipped during Git discovery in favor of parent repository/i,
      });
    }

    // 51h: bare, core.worktree, separate-git-dir, relative gitfile, symlink-to-gitfile, corrupt bare
    const bareParent = ws.makeCase('s51-bare-parent');
    const bareDotGit = path.join(bareParent, '.git');
    fs.mkdirSync(bareDotGit, { recursive: true });
    gitRun(bareDotGit, ['init', '-q', '--bare']);
    const bareSubBroken = path.join(bareParent, 'sub');
    mkdir(bareSubBroken, '.git');
    assertBroken(ws.inspect(bareSubBroken, { external: true }), { reason: 'broken_git_repo' });

    const wtChildParent = ws.makeCase('s51-core-wt-child');
    const wtChild = path.join(wtChildParent, 'work');
    fs.mkdirSync(wtChild, { recursive: true });
    gitRun(wtChildParent, ['init', '-q', '-b', 'main']);
    gitRun(wtChildParent, ['config', 'core.worktree', '../work']);
    assertReport(ws.inspect(wtChild, { external: true }), { state: 'uninitialized', gitError: null });
    mkdir(wtChild, '.git');
    assertBroken(ws.inspect(wtChild, { external: true }), { reason: 'broken_git_repo' });

    const wtAncStore = path.join(ws.makeCase('s51-core-wt-anc'), 'nested/store');
    fs.mkdirSync(wtAncStore, { recursive: true });
    gitRun(wtAncStore, ['init', '-q', '-b', 'main']);
    gitRun(wtAncStore, ['config', 'core.worktree', '../..']);
    const validLayouts = [wtAncStore];

    if (process.platform !== 'win32') {
      const sepBase = ws.makeCase('s51-sep-space');
      const sepStore = path.join(sepBase, 'nested/work');
      fs.mkdirSync(sepStore, { recursive: true });
      gitRun(sepStore, ['init', '-q', '-b', 'main', `--separate-git-dir=${path.join(sepBase, 'gitdir ')}`]);
      gitRun(sepStore, ['config', 'core.worktree', '../..']);

      const leadBase = ws.makeCase('s51-lead-space');
      gitRun(leadBase, ['init', '-q', '-b', 'main', `--separate-git-dir=${path.join(leadBase, ' meta')}`]);
      writeFile(leadBase, '.git', 'gitdir:  meta\n');

      const slinkBase = ws.makeCase('s51-slink-gf');
      const slinkDeep = path.join(slinkBase, 'deep/actual/sub');
      const slinkWork = path.join(slinkBase, 'work');
      fs.mkdirSync(slinkDeep, { recursive: true });
      fs.mkdirSync(slinkWork, { recursive: true });
      gitRun(slinkWork, ['init', '-q', '-b', 'main', `--separate-git-dir=${path.join(slinkBase, 'deep/actual/meta.git')}`]);
      symlink(slinkWork, 'link', slinkDeep);
      writeFile(slinkWork, '.git', 'gitdir: link/../meta.git\n');

      const symGfWork = ws.makeCase('s51-sym-to-gf');
      gitRun(symGfWork, ['init', '-q', '-b', 'main', `--separate-git-dir=${path.join(ws.tmpRoot, 's51-sym-gf-meta')}`]);
      const extGf = path.join(ws.tmpRoot, 's51-ext-gf');
      fs.renameSync(path.join(symGfWork, '.git'), extGf);
      symlink(symGfWork, '.git', extGf);

      validLayouts.push(sepStore, leadBase, slinkWork, symGfWork);
    }
    for (const dir of validLayouts) assertReport(ws.inspect(dir, { external: true }), { state: 'uninitialized', gitError: null });

    const corruptBare = ws.makeCase('s51-corrupt-bare');
    mkdir(corruptBare, 'objects');
    mkdir(corruptBare, 'refs');
    writeFile(corruptBare, 'HEAD', 'garbage\n');
    assertBroken(ws.inspect(corruptBare, { external: true }), { reason: 'broken_git_repo' });

    // 51i: unresolved identity + explicit --external-dir EACCES precedence + git_exclude_scan_incomplete
    const staleLocalId = `local:${realSlash(stale)}`;
    ws.seedExternal(path.join(ws.ofiddHome, 'projects', deriveRepoKey(staleLocalId)), { repoId: staleLocalId });
    assert.equal(detectRepoIdentity(stale).repoId, null);
    assertBroken(ws.inspect(stale, { external: true }), {
      reason: 'broken_git_repo', external: { repoId: null, repoKey: null, externalDir: null },
      config: { external: { status: 'uninspected' } }, hasLeakKinds: ['git_exclude_scan_incomplete'],
    });
    writeFile(corruptHead, '.git/info/exclude', '.ofidd/\n');
    assert.ok(scanFootprintLeaks(corruptHead).some(l => l.kind === 'git_exclude_scan_incomplete'));

    if (IS_NON_ROOT_POSIX) {
      const blockedHome = path.join(ws.persistentRoot, 'blocked-home-51');
      fs.mkdirSync(blockedHome, { recursive: true });
      withChmod(blockedHome, 0o000, 0o700, () => {
        assertBroken(ws.inspect(stale, { external: true, env: { OFIDD_HOME: blockedHome } }), {
          sandboxBlocked: false, external: { safety: { sandboxBlocked: false } },
        });
        for (const [label, dir, mode] of [
          ['parent-000', path.join(blockedHome, 'explicit-ext'), 0o000],
          ['self-000', blockedHome, 0o000],
          ['self-0444', blockedHome, 0o444],
        ]) {
          fs.chmodSync(blockedHome, mode);
          assertBlocked(ws.inspect(emptyGit, { externalDir: dir }), { reason: 'sandbox_read_blocked', external: { safety: { sandboxBlocked: true } } }, label);
        }
      });
      const lockedCfgDir = ws.seedExternal(path.join(ws.persistentRoot, 'locked-cfg-51'), { repoId: 'github.com/oss/x' });
      withChmod(path.join(lockedCfgDir, 'config.json'), 0o000, 0o600, () =>
        assertBlocked(ws.inspect(stale, { externalDir: lockedCfgDir }), { reason: 'sandbox_read_blocked', external: { safety: { sandboxBlocked: true } } }));
    }
  });

  test('caller env.PATH threading and child Git env sanitization shims (51j)', t => {
    const ws = createWorkspace(t, 'ofidd-git-shim-');
    const plain = ws.makeCase('s51j-plain');
    const validRepo = ws.initGitRepo('s51j-valid', 'https://github.com/oss/s51j-valid.git');

    assertReport(ws.inspect(plain, { env: { ...ws.extEnv, PATH: '' } }), { state: 'uninitialized', gitError: null });
    assertBroken(ws.inspect(validRepo, { external: true, env: { ...ws.extEnv, PATH: '' } }), { reason: 'broken_git_repo' });

    const headSub = path.join(ws.seedIntact('s51j-head', 'github', { commitAll: true }).dir, 'sub');
    fs.mkdirSync(headSub, { recursive: true });
    const tplRepo = ws.initGitRepo('s51j-tpl', 'https://github.com/oss/s51j-tpl.git');
    addCommit(tplRepo, { '.github/pull_request_template.md': '# Upstream PR template mentioning OFIDD\n' }, 'upstream pr');

    const savedPath = process.env.PATH;
    withEnv({ PATH: path.join(ws.tmpRoot, 'nonexistent-bin-dir') }, () => {
      assertBroken(ws.inspect(headSub, { external: true, env: { ...ws.extEnv, PATH: savedPath } }), { activeMode: 'in-repo', hasPriorEvidence: ['HEAD:.ofidd/config.json'] });
      assertReport(ws.inspect(tplRepo, { external: true, env: { ...ws.extEnv, PATH: savedPath } }), { activeMode: 'external', footprintLeaks: [] });
    });

    if (process.platform !== 'win32') {
      const shimDir = ws.makeCase('git-env-shim');
      const shimLog = path.join(ws.tmpRoot, 'git-env-shim.json');
      fs.writeFileSync(path.join(shimDir, 'git'),
        `#!/bin/sh\nprintf '{"LC_ALL":"%s","LANG":"%s","GIT_OPTIONAL_LOCKS":"%s","GIT_DIR":"%s"}\\n' "$LC_ALL" "$LANG" "$GIT_OPTIONAL_LOCKS" "$GIT_DIR" > "${shimLog}"\nexit 128\n`,
        { mode: 0o755 });
      ws.inspect(plain, { env: { ...ws.extEnv, PATH: shimDir, LC_ALL: 'fr_FR.UTF-8', LANG: 'de_DE.UTF-8', GIT_DIR: '/leaked-git-dir' } });
      assert.deepEqual(JSON.parse(fs.readFileSync(shimLog, 'utf8')), { LC_ALL: 'C', LANG: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_DIR: '' });

      const badDirShim = ws.makeCase('git-bad-dir-shim');
      fs.writeFileSync(path.join(badDirShim, 'git'),
        `#!/bin/sh\nfor arg in "$@"; do\n  case "$arg" in\n    --is-inside-work-tree) echo "false"; exit 0 ;;\n    --is-bare-repository) echo "true"; exit 0 ;;\n    --git-dir) echo "${path.join(ws.tmpRoot, 'missing-git-dir')}"; exit 0 ;;\n  esac\ndone\nexit 1\n`,
        { mode: 0o755 });
      assertBroken(ws.inspect(plain, { external: true, env: { ...ws.extEnv, PATH: badDirShim } }), { reason: 'broken_git_repo', gitError: /missing or unreadable/i });
    }
  });
});
