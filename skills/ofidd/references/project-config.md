Owns: Project config resolution and overrides, offline baseline digest comparison, non-destructive sync, the setup lifecycle, version upgrades, and repository governance rules.
Excludes: Config structure, field meanings, types, path syntax, defaults, and allowlists (see ../assets/templates/ofidd.schema.json and ../assets/templates/ofidd.local.schema.json), Issue taxonomy/filing rules (see issue-governance.md), template fields (see ../assets/templates/issue-templates/), and label definitions (see ../assets/templates/labels.yml).
Recheck when: Changing config precedence, digest comparison, sync rules, setup states, version upgrade semantics, or repository governance rules semantics — edit only if invariants are invalidated; never manufacture a text diff.

# Project Config & Sync

Field structure, types, meanings, path safety, defaults, and allowlists are owned by [`ofidd.schema.json`](../assets/templates/ofidd.schema.json) and [`ofidd.local.schema.json`](../assets/templates/ofidd.local.schema.json). This document owns only the cross-file runtime and operational rules JSON Schema cannot enforce.

## 1. Resolution & Override Chain

Resolve effective settings in ascending precedence: **Schema defaults < tracked `ofidd.json` < gitignored `ofidd.local.json`**.

- Keep `ofidd.local.json` and `<workspaceDir>/` out of Git tracking (add both to `.gitignore`).
- Merge with RFC 7396 semantics: omitted keys inherit from the lower tier, and explicit `null` clears an inherited optional setting (falling back to any schema default).
- Fail closed on symlinks, non-regular targets or parent directories, corrupted JSON, or schema violations (only a missing optional config file skips cleanly).
- Resolve an immutable `ref` from the installed release tag, full 40-char commit SHA, or lockfile; ask if unknown, and never invent a `ref` or use a moving ref.

## 2. Offline Baseline Digest Comparison

Compare the normalized content of each managed template on disk against the baseline digest stored in `templates[path]` for `ref`:

- **Equal** → unmodified baseline.
- **Different** → locally customized.
- **`null`** → explicitly opted out.
- **Missing** → a non-`null` path is absent on disk (broken managed template).

## 3. Non-Destructive Sync

- **Templates**: Never silently overwrite a file whose normalized content differs from the rendered baseline; ask the owner to merge, replace, skip, or opt out (`null` in `templates`).
- **Repository Rules File**: Setup operations (`init`, `upgrade`, and `repair`) never create, overwrite, or modify the repository rules file (configured `rulesFile` or root `ofidd.rules.md`), and preserve valid `rulesFile` configuration in `ofidd.json`.
- **Labels**: Create missing OFIDD labels from [`labels.yml`](../assets/templates/labels.yml) and skip identical ones. Ask before changing a customized OFIDD label and never touch unrelated project labels. On `github`, pass hex colors without a leading `#`. On `gitlab`, prefix hex colors with `#` (e.g., `"#D73A4A"`) and keep single-colon `type:*` and `status:*` names for Free-tier compatibility.
- **Atomic Writes & Rollback**: Save the original state of affected files outside Git tracking before mutating, fail closed on unsafe targets or parent directories, roll back partial changes on failure, and remove temporary backups after verification or rollback.
- **Post-Mutation Validation**: After setup changes, validate tracked `ofidd.json` against [`ofidd.schema.json`](../assets/templates/ofidd.schema.json) (and any `ofidd.local.json` against [`ofidd.local.schema.json`](../assets/templates/ofidd.local.schema.json)), verify the semantic rules in this document, and check relative links in modified docs.

## 4. Four-State Setup Lifecycle

Inspect the setup surface — `ofidd.json`, `ofidd.local.json`, the OFIDD pointer in `AGENTS.md` (or equivalent canonical entrypoint), required `.gitignore` entries, managed templates (and parent directories) under `.github/` or `.gitlab/`, and the active repository rules file (configured `rulesFile`, or root `ofidd.rules.md` when `rulesFile` is omitted, plus parent directories) — failing closed per §1, then evaluate states in priority order:

1. **`uninitialized`** — No evidence of prior OFIDD setup (a regular root `ofidd.rules.md` alone does not indicate a prior broken setup); requires initial setup.
2. **`broken`** *(takes precedence over `outdated` and `up-to-date`)* — Setup integrity is compromised (prior OFIDD setup missing `ofidd.json`; corrupt, invalid, symlinked, or non-regular `ofidd.json`, `ofidd.local.json`, or parent directory; missing OFIDD pointer in `AGENTS.md` or equivalent canonical entrypoint; missing required `.gitignore` entry; incomplete `templates` map for the recorded `ref` when verifiable — paths newly added in a different target `ref` do not break an intact setup; a missing, symlinked, or non-regular non-`null` template or parent directory; or a missing declared `rulesFile`, or a declared `rulesFile` or auto-discovered root `ofidd.rules.md` that is symlinked, non-regular, has an unsafe parent directory, collides with a setup-managed, local, or `<workspaceDir>/` path, or is ignored by `.gitignore` or Git exclude rules). Restore setup integrity non-destructively before considering upgrades.
3. **`outdated`** — Setup is intact, but the recorded `ref` differs from the target immutable `ref`. Offer a user-confirmed atomic upgrade (or version switch).
4. **`up-to-date`** — Setup is intact and the recorded `ref` matches the target. Skip with no edits; local customizations, `null` opt-outs, and an absent root `ofidd.rules.md` when `rulesFile` is omitted do not break setup.

When the requested operation does not match the classified state, make no edits and guide the owner to the matching workflow (never bypass a `broken` setup to upgrade).

## 5. Version Upgrades

Upgrade all managed templates atomically under one immutable `ref`. Never mix baseline versions or force an automatic upgrade.

- Upgrade unmodified templates directly; handle customizations per §3 before applying changes (skipping preserves the disk file as a customization against the new baseline).
- Record the target `ref` and its baseline digests together for all managed paths, including merged or skipped files. Never substitute a customized file's digest. Leave opted-out paths untouched and keep their entries `null`. Drop previously managed template paths removed in the target `ref` from `templates` (never keep them as `null`), report them, and never delete them silently from disk.
- Apply upgraded format and template conventions forward-only to new activity; never retroactively rewrite Git history or settled records (e.g., past commits, merged PRs/MRs, or closed Issues).

## 6. Repository Governance Rules

A repository may maintain at most one tracked Markdown file for repository-specific OFIDD governance rules (tracked-only; never overridden in `ofidd.local.json`, and preserved across setup operations per §3).

- **Discovery**: When `ofidd.json` declares `rulesFile`, load that path and disable root auto-discovery. Otherwise (including when `ofidd.json` is absent or invalid), auto-discover root `ofidd.rules.md` if present. If neither exists, skip with zero overhead. Unignored working-tree files being authored before commit are accepted locally; fail closed as `broken` (per §1 and §4) on a missing declared `rulesFile`, on a symlinked or non-regular target or parent directory, or when a declared or auto-discovered rules file collides with a setup-managed, local, or `<workspaceDir>/` path or is ignored by root/nested `.gitignore` or Git exclude rules.
- **Scope Boundary**: Contains only rules that tailor, extend, or explicitly override OFIDD governance behavior — never dictating where unrelated project documentation or canonical agent entrypoint (`AGENTS.md`) content lives.
- **Single-Source Structure**: Top-level rules apply across all applicable OFIDD workflows; optional workflow-scoped headings naming one or more workflows (e.g., `## write`, `## write, drift-guard`, `## drift-audit`, `## init`, `## upgrade`, `## repair`) narrow applicability without duplicating shared rules. Every relative link must resolve to an existing tracked file. Never turn the rules file into a shadow spec or a copy of core OFIDD rules.
- **Explicit-Override Precedence**: Repository extensions apply alongside core rules. Overriding a core OFIDD rule or default requires explicitly declaring the override intent, identifying the overridden core rule or default, and stating the replacement behavior — in which case the repository rule takes precedence. Undeclared contradictions against core rules are treated as invalid rule conflicts rather than silent overrides.
