#!/usr/bin/env bash
set -euo pipefail

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ -d node_modules/esbuild ]]; then
  node scripts/build-vendor.mjs --check
  node --test tests/build-vendor.test.mjs
elif [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  echo "Missing esbuild in CI. Run npm ci before verification." >&2
  exit 1
fi

tmp_ajv="$(mktemp -d)"
tmp_ofidd_home="$(mktemp -d "${HOME}/.ofidd-verify-default-home-XXXXXX")"
trap 'rm -rf "$tmp_ajv" "$tmp_ofidd_home"' EXIT

npm --prefix "$tmp_ajv" install --no-save --no-audit --no-fund ajv@8.17.1 >/dev/null
# The setup fixtures invoke Git repeatedly. Avoid platform launcher overhead when Git bundles its executable.
git_helpers="$(env -u GIT_EXEC_PATH git --exec-path)"
if [[ "$git_helpers" = /* && -f "$git_helpers/git" && -x "$git_helpers/git" ]]; then
  export PATH="$git_helpers:$PATH"
fi
export OFIDD_HOME="$tmp_ofidd_home" TMP_AJV="$tmp_ajv"
unset XDG_CONFIG_HOME
node skills/ofidd/scripts/check-hygiene.mjs --repo . --scope repo --offline --format table
node --test tests/change-tiering/*.test.mjs &
tiering_pid=$!
node --test tests/hygiene/*.test.mjs &
hygiene_pid=$!
status=0
node scripts/verify-schemas-and-scripts.mjs || status=$?
wait "$tiering_pid" || status=$?
wait "$hygiene_pid" || status=$?
exit "$status"
