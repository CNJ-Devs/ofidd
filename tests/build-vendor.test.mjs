import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('vendor check detects drift, missing files and extras without rewriting them', t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ofidd-vendor-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const script = 'scripts/build-vendor.mjs';
  const dir = 'skills/ofidd/scripts/utils/vendor';
  fs.mkdirSync(path.join(temp, 'scripts'));
  fs.copyFileSync(path.join(root, script), path.join(temp, script));
  const modules = path.join(temp, 'node_modules');
  fs.symlinkSync(path.join(root, 'node_modules'), modules, 'junction');
  function run(expected, ...args) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: temp, encoding: 'utf8' });
    assert.equal(result.status, expected, result.stderr);
  }
  run(0);
  run(0, '--check');
  for (const file of ['acorn.mjs', 'ajv.mjs', 'comment-lexer.mjs', 'ignore.mjs', 'markdown.mjs', 'yaml.mjs', 'MANIFEST.json']) {
    const target = path.join(temp, dir, file);
    const original = fs.readFileSync(path.join(root, dir, file));
    assert.deepEqual(fs.readFileSync(target), original);
    fs.appendFileSync(target, '\n');
    run(1, '--check');
    assert.equal(fs.statSync(target).size, original.length + 1);
    fs.writeFileSync(target, original);
  }
  const extra = path.join(temp, dir, 'extra');
  fs.mkdirSync(extra);
  run(1, '--check');
  fs.rmdirSync(extra);
  const bundle = path.join(temp, dir, 'ignore.mjs');
  fs.unlinkSync(bundle);
  run(1, '--check');
  run(0);
  fs.unlinkSync(modules);
  run(0, '--verify');
  const manifest = path.join(temp, dir, 'MANIFEST.json');
  const original = fs.readFileSync(manifest);
  const metadata = JSON.parse(original);
  metadata['acorn.mjs'].version = '0.0.0';
  fs.writeFileSync(manifest, JSON.stringify(metadata));
  run(1, '--verify');
  fs.writeFileSync(manifest, original);
  const changed = fs.readFileSync(bundle);
  changed[0] ^= 1;
  fs.writeFileSync(bundle, changed);
  run(1, '--verify');
});
