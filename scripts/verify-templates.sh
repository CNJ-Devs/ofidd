#!/usr/bin/env bash
set -euo pipefail

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

node --check skills/ofidd/scripts/render-templates.mjs
node --check skills/ofidd/scripts/inspect-setup.mjs
node --check skills/ofidd/scripts/run-rollback-check.mjs
node --check skills/ofidd/scripts/rollback-check-worker.mjs
node --check skills/ofidd/scripts/check-hygiene.mjs
node --check skills/ofidd/scripts/evaluate-change-tiering.mjs
for check in skills/ofidd/scripts/utils/*.mjs skills/ofidd/scripts/utils/vendor/*.mjs skills/ofidd/scripts/hygiene-checks/*.mjs scripts/lib/*.mjs tests/helpers/*.mjs tests/hygiene/*.test.mjs tests/change-tiering/*.mjs tests/setup/*.test.mjs; do
  node --check "$check"
done
node --check skills/ofidd/assets/templates/rollback-check.mjs
node --check .ofidd/scripts/rollback-check.mjs
node --check scripts/settle-checks.mjs
node --check scripts/verify-schemas-and-scripts.mjs
node --check scripts/build-vendor.mjs
node --check tests/build-vendor.test.mjs
node --check tests/verify-ci-scripts.test.mjs
node scripts/build-vendor.mjs --verify
bash -n scripts/verify-templates.sh
bash -n scripts/verify-schemas-and-scripts.sh
ruby -c scripts/verify-yaml-and-skills.rb >/dev/null
python3 -c 'import ast, pathlib; ast.parse(pathlib.Path("scripts/verify-svg-and-markdown.py").read_text("utf-8"), filename="scripts/verify-svg-and-markdown.py")'

node skills/ofidd/scripts/render-templates.mjs --host github --check .

node -e '
  const fs = require("node:fs");
  const p = "skills/ofidd/assets/templates/ofidd.gitignore";
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error("ofidd.gitignore must be a regular non-symlink file");
  const raw = fs.readFileSync(p, "utf8");
  if (!raw.endsWith("\n") || raw.includes("\r")) throw new Error("ofidd.gitignore must use LF line endings with trailing LF");
  const lines = raw.slice(0, -1).split("\n");
  if (lines.some(l => l.trim() === "")) throw new Error("ofidd.gitignore must not contain blank lines");
  const rules = lines.filter(l => !l.startsWith("#"));
  const expected = ["*.local.*", "prep/", "runtime/"];
  if (JSON.stringify(rules) !== JSON.stringify(expected)) throw new Error(`unexpected ofidd.gitignore rules: ${JSON.stringify(rules)}`);
'

test ! -L .ofidd && test -d .ofidd && test ! -L .ofidd/.gitignore && test -f .ofidd/.gitignore
cmp -s .ofidd/.gitignore skills/ofidd/assets/templates/ofidd.gitignore

tmp_gl="$(mktemp -d)"
trap 'rm -rf "$tmp_gl"' EXIT
node skills/ofidd/scripts/render-templates.mjs --host gitlab --out "$tmp_gl"
node skills/ofidd/scripts/render-templates.mjs --host gitlab --check "$tmp_gl"
test -f "$tmp_gl/.gitlab/merge_request_templates/Default.md"
for name in Bug Feature Improvement; do
  issue="$tmp_gl/.gitlab/issue_templates/$name.md"
  test -f "$issue"
  grep -qE '^/label ~"type:[a-z]+" ~"status:[a-z]+"$' "$issue"
done
