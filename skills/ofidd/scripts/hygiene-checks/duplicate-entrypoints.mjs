import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';

export const id = 'duplicate-entrypoints';
export const description = 'Duplicate agent entrypoints';

const rootNames = [
  'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md',
  '.cursorrules', '.windsurfrules',
];

const subject = /(?:(?:all|the|agent|project|repository|shared|canonical|full|coding|more|further) )*(?:instructions|rules|guidelines|conventions|details|guidance|information)/.source;
const direction = `(?:for ${subject},? )?(?:please )?(?:see|read|follow|consult|refer to|use):?`;
const location = `(?:follow )?${subject}(?: are| live| can be found)?(?: in| at|:)`;
const prefix = new RegExp(`^(?:${location}|${direction}) `, 'i');
const suffix = new RegExp(`(?: for ${subject})?[.!]?$`, 'i');
const neutralLabel = new RegExp(`^${subject}$`, 'i');

export function pointerTarget(content, path, names) {
  const text = content.trim();
  if (!text || /[\r\n\u0085\u2028\u2029]/.test(text)) return null;

  const token = text.replace(/[ \t]+/g, ' ').replace(prefix, '').replace(suffix, '').replace(/^([`"'])(.+)\1$/, '$2');
  const link = /^\[([^[\]]+)\]\(([^)#]+)(?:#[^\s\x00-\x1f\x7f-\x9f)]+)?\)$/.exec(token);
  const target = link ? link[2] : token.replace(/^@/, '');
  for (const name of names) {
    const relative = posix.relative(posix.dirname(path), name);
    if (target !== relative && target !== `./${relative}`) continue;
    if (link && ![target, name, posix.basename(name)].includes(link[1]) && !neutralLabel.test(link[1])) continue;
    return name;
  }
  return !link && names.has(target) ? target : null;
}

function symlinkTarget(snapshotMode, path, target, names) {
  if (!target) return undefined;
  if (process.platform === 'win32' && snapshotMode === 'worktree') target = target.replaceAll('\\', '/');
  if (target.startsWith('/') || target.endsWith('/') || target.endsWith('/.')) return undefined;
  // Never cancel dir/.. across an intermediate directory that could itself be a symlink.
  const parts = target.split('/').filter(part => part && part !== '.');
  const parent = path.split('/').slice(0, -1);
  let up = 0;
  while (parts[up] === '..') up++;
  if (up > parent.length || parts.includes('..', up)) return undefined;
  const resolved = [...parent.slice(0, parent.length - up), ...parts.slice(up)].join('/');
  return names.has(resolved) ? resolved : undefined;
}

function owner(targets, entrypoint, upstream) {
  const owners = [...targets.keys()].filter(path => targets.get(path) === null).sort();
  const existing = upstream ? owners.filter(path => upstream.get(path) === null) : [];
  const paths = existing.length ? existing : owners;
  return [entrypoint, 'AGENTS.md'].find(path => paths.includes(path)) ?? paths[0];
}

// Reuse unchanged snapshot entries and read only the changed candidates' previous Git objects.
function baselineTargets(ctx, names, changes, targets) {
  const before = new Map(targets);
  const paths = [];
  for (const [path, status] of changes) {
    before.delete(path);
    // An untracked worktree file can still exist in HEAD after git rm --cached.
    if (status !== 'added') paths.push(path);
  }
  if (!paths.length) return before;
  if (!ctx.repoRoot) {
    for (const path of paths) if (['modified', 'deleted'].includes(changes.get(path))) before.set(path, null);
    return before;
  }

  const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) && key.toUpperCase() !== 'GIT_EXEC_PATH') delete env[key];
  }
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', ctx.repoRoot, ...args],
    { env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 });
  let base = ctx.baseCommit;
  if (ctx.headCommit) {
    base = git('merge-base', base, ctx.headCommit).trim();
  } else if (!base) {
    try {
      base = git('rev-parse', '--verify', '--quiet', 'HEAD').trim();
    } catch (error) {
      if (error.status === 1) return before; // Unborn HEAD.
      throw error;
    }
  }
  for (const record of git('ls-tree', '-z', base, '--', ...paths).split('\0')) {
    const match = /^(100644|100755|120000) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
    if (!match) continue;
    const [, mode, oid, path] = match;
    const content = git('cat-file', 'blob', oid);
    before.set(path, mode === '120000' ? symlinkTarget('commit', path, content, names) : pointerTarget(content, path, names));
  }
  return before;
}

export async function run(ctx) {
  const pass = { status: 'pass', findings: [] };
  const external = ctx.activeMode === 'external';
  if (external && ctx.scope === 'repo') return pass;
  if (ctx.headCommit && !ctx.baseCommit) throw new Error('A head commit requires a base commit');

  const names = new Set(rootNames);
  if (ctx.entrypoint) names.add(ctx.entrypoint);
  const changes = new Map();
  for (const { path, status } of ctx.changes ?? []) {
    if (names.has(path)) changes.set(path, status);
  }
  if (ctx.scope === 'diff' && !changes.size) return pass;

  const candidates = new Set(changes.keys());
  for (const path of ctx.allTrackedFiles) {
    if (names.has(path)) candidates.add(path);
  }
  // null denotes a regular owner. Unresolved symlinks must never be promoted to owners.
  const targets = new Map();
  for (const path of [...candidates].sort()) {
    if (changes.get(path) === 'deleted') continue;
    const info = ctx.inspectFile(path);
    if (info.kind === 'file') targets.set(path, pointerTarget(ctx.readFile(path), path, names));
    if (info.kind === 'symlink') targets.set(path, symlinkTarget(ctx.snapshotMode, path, info.symlinkTarget, names));
  }

  const before = baselineTargets(ctx, names, changes, targets);
  const canonical = owner(targets, ctx.entrypoint, external ? before : null);
  const shifted = canonical !== owner(before, ctx.entrypoint);
  const findings = [];
  for (const [path, target] of targets) {
    if (path === canonical || (canonical && target === canonical)) continue;
    if (external) {
      const dangling = before.get(target) === null && targets.get(target) !== null;
      if (before.has(path) && before.get(path) === target && !dangling) continue;
    } else if (ctx.scope === 'diff' && !changes.has(path) && !shifted && before.get(target) === targets.get(target)) {
      continue;
    }
    const message = canonical ? `Duplicate agent entrypoint alongside ${canonical}` :
      'Agent entrypoint has a cyclic or unresolved alias';
    findings.push({ severity: 'block', path, message });
  }
  return { status: findings.length ? 'fail' : 'pass', findings };
}
