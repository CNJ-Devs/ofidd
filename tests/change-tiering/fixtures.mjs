import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareChangeTiering, scoreChangeTiering } from '../../skills/ofidd/scripts/evaluate-change-tiering.mjs';
import { commit, createGitFixture, readFile as read, removeFixture, writeFile as write } from '../helpers/git-fixture.mjs';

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
export { commit, read, write };

export function fixture(t, { external = false, config = policy, custom = false, rollback = false } = {}) {
  // External setup rejects volatile directories. Standalone runs use the test checkout's ignored runtime.
  const home = process.env.OFIDD_HOME || fileURLToPath(new URL('../../.ofidd/runtime/', import.meta.url));
  const { repo: temp, git, env } = createGitFixture(t, {
    prefix: 'tier-repo-', home: false, ofiddHome: external ? home : undefined, email: 'test@example.org',
  });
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
