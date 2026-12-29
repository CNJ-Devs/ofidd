export const id = 'git-tracking-boundary';
export const description = 'Tracked local state and root-level planning documents';

const rootDocs = new Set(['todo.md', 'roadmap.md', 'backlog.md', 'scratch.md']);

function normalize(path) {
  return path.replace(/[\\/]+/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
}

function trackedPaths(ctx) {
  if (ctx.scope === 'repo') return ctx.allTrackedFiles;

  // A worktree deletion can leave a staged file in the index.
  const tracked = new Set(ctx.allTrackedFiles.map(normalize));
  return ctx.changes
    .filter(({ path, status }) => status !== 'untracked' && tracked.has(normalize(path)))
    .map(({ path }) => path);
}

export async function run(ctx) {
  const findings = [];
  for (const path of trackedPaths(ctx)) {
    const lower = normalize(path).toLowerCase();
    const [root, entry] = lower.split('/', 2);
    if (root === '.ofidd' && (entry === 'prep' || entry === 'runtime' || lower.includes('.local.'))) {
      findings.push({ severity: 'block', path, message: 'Git tracks local configuration or temporary state' });
    } else if (ctx.activeMode === 'in-repo' && rootDocs.has(lower)) {
      findings.push({ severity: 'warn', path, message: 'Possible backlog or scratch document at repository root' });
    }
  }
  return { status: findings.some(f => f.severity === 'block') ? 'fail' : 'pass', findings };
}
