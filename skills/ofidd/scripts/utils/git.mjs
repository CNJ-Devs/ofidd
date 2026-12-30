import { execFileSync, spawnSync } from 'node:child_process';

export function buildSanitizedGitEnv(baseEnv = process.env, { inherit = true, noLazyFetch = false } = {}) {
  const env = inherit ? { ...process.env } : { ...baseEnv };
  if (inherit && baseEnv && baseEnv !== process.env) {
    const winFold = process.platform === 'win32';
    for (const [key, val] of Object.entries(baseEnv)) {
      if (winFold) {
        const upper = key.toUpperCase();
        for (const existingKey of Object.keys(env)) {
          if (existingKey.toUpperCase() === upper) {
            delete env[existingKey];
          }
        }
      }
      if (val === undefined) {
        delete env[key];
      } else {
        env[key] = val;
      }
    }
  }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      (upper.startsWith('GIT_') && upper !== 'GIT_EXEC_PATH') ||
      upper === 'LANGUAGE' ||
      upper === 'LANG' ||
      upper.startsWith('LC_')
    ) {
      delete env[key];
    }
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  env.LANG = 'C';
  if (noLazyFetch) env.GIT_NO_LAZY_FETCH = '1';
  return env;
}

export function records(output) {
  return output.split('\0').slice(0, -1);
}

export function fileModes(entries) {
  const modes = new Map();
  for (const entry of records(entries)) {
    const file = entry.slice(entry.indexOf('\t') + 1);
    modes.set(file, entry.slice(0, 6));
  }
  return modes;
}

// Hygiene readers take a complete environment. Setup and rollback accept partial overrides.
export function createGitReader(root, { env, literalPathspecs = true, noLazyFetch = false } = {}) {
  const gitEnv = buildSanitizedGitEnv(env ?? process.env, { inherit: false, noLazyFetch });
  const options = ['--no-optional-locks', ...(literalPathspecs ? ['--literal-pathspecs'] : []), '-C', root];
  return (...args) => execFileSync('git', [...options, ...args], {
    env: gitEnv, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024,
  });
}

// Rollback and tiering also read binary objects and inspect nonzero exit statuses.
export function createGitProcess(root, env) {
  const gitEnv = buildSanitizedGitEnv(env, { noLazyFetch: true });
  const isolatedEnv = { ...gitEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };
  return (args, { binary = false, isolated = false } = {}) => {
    return spawnSync('git', ['-C', root, '--no-replace-objects', '-c', 'core.warnAmbiguousRefs=true', ...args], {
      env: isolated ? isolatedEnv : gitEnv,
      maxBuffer: 128 * 1024 * 1024, encoding: binary ? 'buffer' : 'utf8',
    });
  };
}

// Resolve lazily. Some checks read a symbolic HEAD directly, others tolerate an unborn branch.
export function createBaselineReader(ctx, { git = createGitReader(ctx.repoRoot), verifyHead } = {}) {
  let base;
  function revision() {
    if (base !== undefined) return base;
    if (ctx.headCommit) base = git('merge-base', ctx.baseCommit, ctx.headCommit).trim();
    else if (ctx.baseCommit || !verifyHead) base = ctx.baseCommit ?? 'HEAD';
    else {
      try {
        base = git('rev-parse', '--verify', '--quiet', verifyHead).trim();
      } catch (error) {
        if (error.status !== 1) throw error;
        base = null;
      }
    }
    return base;
  }
  return {
    git, revision,
    read: path => git('cat-file', 'blob', `${revision()}:${path}`),
    patch: path => git(ctx.headCommit ? 'diff' : 'diff-index', '--no-renames', '--no-relative', '--no-ext-diff',
      '--no-textconv', '--no-color', '--patch', '-U0', '--inter-hunk-context=0',
      revision(), ...(ctx.headCommit ? [ctx.headCommit] : []), '--', path),
  };
}

// Without an explicit base, --cached compares against HEAD or the empty tree on an unborn branch.
export function* readStagedDiff(git, baseCommit) {
  const base = baseCommit ? [baseCommit] : [];
  const diff = ['diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '--no-color'];
  const entries = records(git(...diff, '--raw', '--no-abbrev', '--diff-filter=AMT', '-z', ...base, '--'));
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const [, mode, , oid, status] = entries[i].split(' ');
    const path = entries[i + 1];
    const patch = () => git(...diff, '--diff-filter=M', '--text', '-U0', '--inter-hunk-context=0', ...base, '--', path);
    yield { path, mode, oid, status, patch };
  }
}

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function hunkRange(match) {
  if (!match) return null;
  const [, oldStart, oldCount = 1, start, count = 1] = match;
  return { oldStart: Number(oldStart), oldCount: Number(oldCount), start: Number(start), count: Number(count) };
}

export function parseHunk(line) {
  return hunkRange(hunkHeader.exec(line));
}

export function* hunkLines({ start, count }) {
  for (let n = 0; n < count; n++) yield start + n;
}

export function* patchHunks(patch, { lfOnly = false } = {}) {
  for (const match of patch.matchAll(new RegExp(hunkHeader, 'gm'))) {
    // Staged patches can contain non-LF separators inside a source line.
    if (lfOnly && match.index && patch[match.index - 1] !== '\n') continue;
    yield hunkRange(match);
  }
}
