import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const win32 = process.platform === 'win32';

function resolveGitSearchPath() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  const current = Object.entries(env).find(([key]) => /^PATH$/i.test(key))?.[1];
  const dir = execFileSync('git', ['--exec-path'], { env, encoding: 'utf8' }).trim();
  const binary = path.join(dir, win32 ? 'git.exe' : 'git');
  try {
    if (!path.isAbsolute(dir) || !fs.statSync(binary).isFile()) return current;
    if (!win32) fs.accessSync(binary, fs.constants.X_OK);
    return [dir, current].filter(Boolean).join(path.delimiter);
  } catch {
    return current;
  }
}

export const gitSearchPath = resolveGitSearchPath();

export function createGitEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) || (win32 && /^PATH$/i.test(key))) delete env[key];
  }
  if (gitSearchPath !== undefined) env.PATH = gitSearchPath;
  for (const [key, value] of Object.entries(overrides)) {
    if (win32) {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === upper) delete env[existing];
      }
    }
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

export const gitEnv = Object.freeze(createGitEnv());

export function removeFixture(root) {
  function unlock(dir) {
    fs.chmodSync(dir, 0o700);
    for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
      if (child.isDirectory()) unlock(path.join(dir, child.name));
    }
  }
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) unlock(root);
  fs.rmSync(root, { force: true, recursive: true });
}

export function writeFile(root, file, data = file) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
}

export const readFile = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');

export function commit(git, message = 'fixture') {
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD').trim();
}

export function createGitFixture(t, {
  prefix = 'ofidd-test-', home: homeOption = true, homePrefix = '.ofidd-test-',
  ofiddHome, defaultContent, email = 'test@example.com', init = true,
} = {}) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => removeFixture(repo));
  const home = !homeOption ? null : typeof homeOption === 'string' ? homeOption
    : fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), homePrefix)));
  if (home && typeof homeOption !== 'string') t.after(() => removeFixture(home));
  const env = createGitEnv(home
    ? { HOME: home, OFIDD_HOME: ofiddHome ?? home, XDG_CONFIG_HOME: undefined, ...(win32 ? { USERPROFILE: home } : {}) }
    : ofiddHome !== undefined ? { OFIDD_HOME: ofiddHome } : {});
  const git = (...args) => execFileSync('git', [
    '-C', repo, '-c', 'user.name=Test', '-c', `user.email=${email}`, '-c', 'commit.gpgSign=false', ...args,
  ], { env, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
  if (init) git('init', '-q');
  const write = (file, data = defaultContent ?? file) => writeFile(repo, file, data);
  const read = file => readFile(repo, file);
  const runNode = (...args) => exec(process.execPath, args, { cwd: repo, env });
  const runCli = (script, ...args) => runNode(script instanceof URL ? fileURLToPath(script) : script, ...args);
  return { repo, home, env, git, write, read, commit: (msg = 'fixture') => commit(git, msg), runNode, runCli };
}
