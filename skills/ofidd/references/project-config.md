Owns: Project config resolution and overrides, offline baseline digest comparison, non-destructive sync, the setup lifecycle, and version upgrades.
Excludes: Config structure, field meanings, types, path syntax, defaults, and allowlists (see ../assets/templates/ofidd.schema.json and ../assets/templates/ofidd.local.schema.json), canonical .ofidd/.gitignore contents (see ../assets/templates/ofidd.gitignore), Issue taxonomy/filing rules (see issue-governance.md), template fields (see ../assets/templates/issue-templates/), and label definitions (see ../assets/templates/labels.yml).
Recheck when: Changing config precedence, digest comparison, sync rules, setup states, or version upgrade semantics — edit only if invariants are invalidated; never manufacture a text diff.

# Project Config & Sync

Field structure, types, meanings, path safety, defaults, and allowlists are owned by [`ofidd.schema.json`](../assets/templates/ofidd.schema.json) and [`ofidd.local.schema.json`](../assets/templates/ofidd.local.schema.json). This document owns only the cross-file runtime and operational rules JSON Schema cannot enforce.

## 1. Resolution & Override Chain

Resolve effective settings in ascending precedence: **Schema defaults < tracked `.ofidd/config.json` < gitignored `.ofidd/config.local.json`**.

- Keep OFIDD project state self-contained under `.ofidd/`: tracked `.ofidd/.gitignore` (concrete ignore patterns owned by [`ofidd.gitignore`](../assets/templates/ofidd.gitignore)) keeps local overrides and temporary subdirectories out of Git tracking without modifying the repository's root `.gitignore` — use `prep/` for ephemeral pre-code alignment and preparation materials and `runtime/` for tool runtime artifacts. Do not pre-create empty `prep/` or `runtime/` directories, and ensure neither `.ofidd/.gitignore` nor any root `.gitignore` ignores tracked `.ofidd/` files (such as `.ofidd/`, `.ofidd/config.json`, or `.ofidd/.gitignore`).
- Merge with RFC 7396 semantics: omitted keys inherit from the lower tier, and explicit `null` clears an inherited optional setting (falling back to any schema default).
- Fail closed on symlinks, non-regular targets or parent directories, corrupted JSON, or schema violations (only a missing optional config file or absent root `.gitignore` skips cleanly).
- Resolve an immutable `ref` from the installed release tag, full 40-char commit SHA, or lockfile; ask if unknown, and never invent a `ref` or use a moving ref.

## 2. Offline Baseline Digest Comparison

Compare the normalized content of each managed template on disk against the baseline digest stored in `templates[path]` for `ref`:

- **Equal** → unmodified baseline.
- **Different** → locally customized.
- **`null`** → explicitly opted out.
- **Missing** → a non-`null` path is absent on disk (broken managed template).

## 3. Non-Destructive Sync

- **Templates**: Never silently overwrite a file whose normalized content differs from the rendered baseline; ask the owner to merge, replace, skip, or opt out (`null` in `templates`).
- **Labels**: Create missing OFIDD labels from [`labels.yml`](../assets/templates/labels.yml) and skip identical ones. Ask before changing a customized OFIDD label and never touch unrelated project labels. On `github`, pass hex colors without a leading `#`. On `gitlab`, prefix hex colors with `#` (e.g., `"#D73A4A"`) and keep single-colon `type:*` and `status:*` names for Free-tier compatibility.
- **Atomic Writes & Rollback**: Save the original state of affected files outside Git tracking before mutating, fail closed on unsafe targets or parent directories, roll back partial changes on failure, and remove temporary backups after verification or rollback.
- **Post-Mutation Validation**: After setup changes, validate tracked `.ofidd/config.json` against [`ofidd.schema.json`](../assets/templates/ofidd.schema.json) (and any `.ofidd/config.local.json` against [`ofidd.local.schema.json`](../assets/templates/ofidd.local.schema.json)), verify the semantic rules in this document, and check relative links in modified docs.

## 4. Four-State Setup Lifecycle

Inspect the setup surface — `.ofidd/config.json`, `.ofidd/config.local.json`, `.ofidd/.gitignore`, root `.gitignore` (if present), the OFIDD pointer in `AGENTS.md` (or equivalent canonical entrypoint), and managed templates (and parent directories) under `.github/` or `.gitlab/` — failing closed per §1, then evaluate states in priority order:

1. **`uninitialized`** — No evidence of prior OFIDD setup; requires initial setup.
2. **`broken`** *(takes precedence over `outdated` and `up-to-date`)* — Setup integrity is compromised (prior OFIDD setup missing `.ofidd/config.json`; corrupt, invalid, symlinked, or non-regular `.ofidd/config.json`, `.ofidd/config.local.json`, or parent directory; missing, unsafe, incomplete, or tracked-file-ignoring `.ofidd/.gitignore`; root `.gitignore` that, if present, is unsafe or ignores tracked `.ofidd/` files; missing OFIDD pointer in `AGENTS.md` or equivalent canonical entrypoint; incomplete `templates` map for the recorded `ref` when verifiable — paths newly added in a different target `ref` do not break an intact setup; or a missing, symlinked, or non-regular non-`null` template or parent directory). Restore setup integrity non-destructively before considering upgrades.
3. **`outdated`** — Setup is intact, but the recorded `ref` differs from the target immutable `ref`. Offer a user-confirmed atomic upgrade (or version switch).
4. **`up-to-date`** — Setup is intact and the recorded `ref` matches the target. Skip with no edits; local customizations and `null` opt-outs alone do not break setup.

When the requested operation does not match the classified state, make no edits and guide the owner to the matching workflow (never bypass a `broken` setup to upgrade).

## 5. Version Upgrades

Upgrade all managed templates atomically under one immutable `ref`. Never mix baseline versions or force an automatic upgrade.

- Upgrade unmodified templates directly; handle customizations per §3 before applying changes (skipping preserves the disk file as a customization against the new baseline).
- Record the target `ref` and its baseline digests together for all managed paths, including merged or skipped files. Never substitute a customized file's digest. Leave opted-out paths untouched and keep their entries `null`. Drop previously managed template paths removed in the target `ref` from `templates` (never keep them as `null`), report them, and never delete them silently from disk.
- Apply upgraded format and template conventions forward-only to new activity; never retroactively rewrite Git history or settled records (e.g., past commits, merged PRs/MRs, or closed Issues).
