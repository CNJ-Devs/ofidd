import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareChangeTiering, scoreChangeTiering } from '../../skills/ofidd/scripts/evaluate-change-tiering.mjs';

// Separate test files let Node run synchronous Git operations in parallel processes.
export const suiteOptions = { concurrency: Math.min(4, os.availableParallelism?.() ?? 4) };
export const cli = fileURLToPath(new URL('../../skills/ofidd/scripts/evaluate-change-tiering.mjs', import.meta.url));
export const policy = {
  version: 1,
  dimensions: [
    { id: 'exports', question: 'Does an export change?', criteria: 'Inspect declarations.', tier: 'low' },
    { id: 'format', question: 'Does a stored format change?', tier: 'high' },
  ],
};
export const floor = { id: 'contracts', tier: 'medium', paths: ['src/**/a?.js'] };
export const write = (root, file, data) => {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
};
export const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');

function removeFixture(root) {
  function unlock(dir) {
    fs.chmodSync(dir, 0o700);
    for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
      if (child.isDirectory()) unlock(path.join(dir, child.name));
    }
  }
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) unlock(root);
  fs.rmSync(root, { force: true, recursive: true });
}

export function fixture(t, { external = false, config = policy, custom = false, rollback = false } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tier-repo-')));
  t.after(() => removeFixture(temp));
  const git = (...args) => execFileSync('git', ['-C', temp, '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  // External setup rejects volatile directories. Standalone runs use the test checkout's ignored runtime.
  const home = process.env.OFIDD_HOME || fileURLToPath(new URL('../../.ofidd/runtime/', import.meta.url));
  const env = external ? { ...process.env, OFIDD_HOME: home } : process.env;
  if (external) fs.mkdirSync(home, { recursive: true });
  const state = external ? fs.mkdtempSync(path.join(home, 'tier-ext-')) : path.join(temp, '.ofidd');
  if (external) t.after(() => removeFixture(state));
  const options = external ? { external: true, externalDir: state, env } : { inRepo: true };
  const name = custom ? 'config/Änderung.json' : 'change-tiering-policy.json';
  const setup = { version: 1, ref: 'v1.0.0' };
  if (external) setup.repoId = 'local:' + temp;
  else {
    write(temp, 'AGENTS.md', 'Follow OFIDD.\n');
    write(state, '.gitignore', '*.local.*\nprep/\nruntime/\n');
    Object.assign(setup, { host: 'github', templates: { 'template.md': null } });
  }
  if (custom) setup.changeTieringPolicyFile = (external ? '' : '.ofidd/') + name;
  write(state, 'config.json', setup);
  if (config) write(state, name, config);
  if (rollback) write(state, 'scripts/rollback-check.mjs', 'export default () => ({ required: true, reasons: ["recover"] });');
  write(temp, 'src/ab.js', 'one\n');
  write(temp, 'stable', 'unchanged\n');
  write(temp, 'packet.json', '{}');
  git('add', '.');
  git('commit', '-qm', 'base');
  write(temp, 'src/ab.js', 'two\nthree\n');
  const prepare = extra => prepareChangeTiering(temp, { ...options, ...extra });
  const score = (runDir, answers, extra) => scoreChangeTiering(temp, { ...options, runDir, answers, ...extra });
  return { temp, git, state, name, prepare, score, env };
}

export function answers(ids = ['D1']) {
  return {
    dimensions: [
      { id: 'exports', hit: true, evidence: ids, reason: 'Declaration changed' },
      { id: 'format', hit: false, evidence: [], reason: 'Storage unchanged' },
    ],
    coveredUnits: [...ids], uncoveredUnits: [],
  };
}
