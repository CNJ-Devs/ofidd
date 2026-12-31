import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitEnv } from '../tests/helpers/git-fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const setupDir = path.join(root, 'tests', 'setup');
const files = fs.readdirSync(setupDir)
  .filter(name => name.endsWith('.test.mjs'))
  .sort()
  .map(name => path.join(setupDir, name));
if (files.length === 0) throw new Error('No setup test files found in tests/setup');

const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, env: createGitEnv(), stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
