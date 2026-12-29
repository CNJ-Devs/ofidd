#!/usr/bin/env bash
set -euo pipefail

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

tmp_ajv="$(mktemp -d)"
tmp_ofidd_home="$(mktemp -d "${HOME}/.ofidd-verify-default-home-XXXXXX")"
trap 'rm -rf "$tmp_ajv" "$tmp_ofidd_home"' EXIT

npm --prefix "$tmp_ajv" install --no-save --no-audit --no-fund ajv@8.17.1 >/dev/null
env -u XDG_CONFIG_HOME OFIDD_HOME="$tmp_ofidd_home" TMP_AJV="$tmp_ajv" node scripts/verify-schemas-and-scripts.mjs
