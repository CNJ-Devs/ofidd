Owns: Project config resolution and overrides, offline baseline digest comparison, non-destructive sync, the setup lifecycle, version upgrades, repository governance rules, and rollback-check discovery.
Excludes: Recovery evidence (see evidence-trail.md), config structure, field meanings, types, path syntax, defaults, and allowlists (see ../assets/templates/ofidd.schema.json and ../assets/templates/ofidd.local.schema.json), canonical .ofidd/.gitignore contents (see ../assets/templates/ofidd.gitignore), Issue taxonomy/filing rules (see issue-governance.md), template fields (see ../assets/templates/issue-templates/), and label definitions (see ../assets/templates/labels.yml).
Recheck when: Changing config precedence, digest comparison, sync rules, setup states, version upgrades, repository governance rules, or rollback-check discovery — edit only if invariants are invalidated.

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
- **Repository Rules Entrypoint**: Setup operations (initialization, upgrade, and repair) never create, overwrite, or modify the repository rules entrypoint (configured `rulesFile` or `.ofidd/rules.md`) or linked rule docs, and preserve valid `rulesFile` configuration in `.ofidd/config.json`.
- **Rollback Check**: Preserve valid `rollbackCheckScript` configuration. Setup operations never create automatically, overwrite, or modify the repository check. An owner may separately opt in to the starter per §7.
- **Labels**: Create missing OFIDD labels from [`labels.yml`](../assets/templates/labels.yml) and skip identical ones. Ask before changing a customized OFIDD label and never touch unrelated project labels. On `github`, pass hex colors without a leading `#`. On `gitlab`, prefix hex colors with `#` (e.g., `"#D73A4A"`) and keep single-colon `type:*` and `status:*` names for Free-tier compatibility.
- **Atomic Writes & Rollback**: Save the original state of affected files outside Git tracking before mutating, fail closed on unsafe targets or parent directories, roll back partial changes on failure, and remove temporary backups after verification or rollback.
- **Post-Mutation Validation**: After setup changes, validate tracked `.ofidd/config.json` against [`ofidd.schema.json`](../assets/templates/ofidd.schema.json) (and any `.ofidd/config.local.json` against [`ofidd.local.schema.json`](../assets/templates/ofidd.local.schema.json)), verify the semantic rules in this document, and check relative links in modified docs.

## 4. Four-State Setup Lifecycle

Inspect the setup surface — `.ofidd/config.json`, `.ofidd/config.local.json`, `.ofidd/.gitignore`, root `.gitignore` (if present), the OFIDD pointer in `AGENTS.md` (or equivalent canonical entrypoint), managed templates (and parent directories) under `.github/` or `.gitlab/`, the active repository rules entrypoint (§6), and `rollbackCheckScript` / `.ofidd/scripts/rollback-check.mjs` (§7) — failing closed per §1, then evaluate states in priority order:

1. **`uninitialized`** — No evidence of prior OFIDD setup; requires initial setup.
2. **`broken`** *(takes precedence over `outdated` and `up-to-date`)* — Setup integrity is compromised (prior OFIDD setup missing `.ofidd/config.json`; corrupt, invalid, symlinked, or non-regular `.ofidd/config.json`, `.ofidd/config.local.json`, or parent directory; missing, unsafe, incomplete, or tracked-file-ignoring `.ofidd/.gitignore`; root `.gitignore` that, if present, is unsafe or ignores tracked `.ofidd/` files; missing OFIDD pointer in `AGENTS.md` or equivalent canonical entrypoint; incomplete `templates` map for the recorded `ref` when verifiable — paths newly added in a different target `ref` do not break an intact setup; a missing, symlinked, or non-regular non-`null` template or parent directory; an invalid repository rules entrypoint per §6; or an invalid rollback check per §7). Restore setup integrity non-destructively before running standalone upgrades — except during repair when templates must be restored or `.ofidd/config.json` rebuilt while the installed skill is at a different immutable `ref`, where the owner may explicitly confirm an atomic repair-and-upgrade to that `ref`.
3. **`outdated`** — Setup is intact, but the recorded `ref` differs from the target immutable `ref`. Offer a user-confirmed atomic upgrade (or version switch).
4. **`up-to-date`** — Setup is intact and the recorded `ref` matches the target. Skip with no edits; local customizations and `null` opt-outs alone do not break setup.

When the requested operation does not match the classified state, make no edits and guide the owner to the matching workflow (never bypass a `broken` setup to run a standalone upgrade).

## 5. Version Upgrades

Upgrade all managed templates atomically under one immutable `ref`. Never mix baseline versions or force an automatic upgrade.

- Upgrade unmodified templates directly; handle customizations per §3 before applying changes (skipping preserves the disk file as a customization against the new baseline).
- Record the target `ref` and its baseline digests together for all managed paths, including merged or skipped files. Never substitute a customized file's digest. Leave opted-out paths untouched and keep their entries `null`. Drop previously managed template paths removed in the target `ref` from `templates` (never keep them as `null`), report them, and never delete them silently from disk.
- Apply upgraded format and template conventions forward-only to new activity; never retroactively rewrite Git history or settled records (e.g., past commits, merged PRs/MRs, or closed Issues).

## 6. Repository Governance Rules

A repository may maintain one canonical tracked Markdown entrypoint for repository-specific OFIDD governance rules (must not be gitignored; never overridden in `.ofidd/config.local.json`, and preserved across setup operations per §3).

- **Discovery**: Load `rulesFile` from `.ofidd/config.json` when declared (disabling `.ofidd/rules.md` auto-discovery); otherwise auto-discover `.ofidd/rules.md` if present, or skip cleanly if neither exists. Fail closed as `broken` per §1 if a declared `rulesFile` is missing or the selected file is unsafe, gitignored, or collides with the canonical agent entrypoint or OFIDD-managed/reserved paths, including the configured or default rollback check.
- **Scope Boundary**: Contains only rules that tailor, extend, or override OFIDD governance behavior.
- **Organization & Links**: Author the entrypoint freely like the canonical agent entrypoint — write rules inline, narrow applicability by workflow when helpful, or link out to modular tracked rule docs as an index. Every relative link must resolve to an existing tracked file (and linked rule docs follow standard Single-Owner and Tier-3 doc-header rules). Never copy core OFIDD rules or duplicate project specs.
- **Explicit-Override Precedence**: Repository extensions apply alongside core rules. Overriding a core OFIDD rule or default requires explicitly declaring the override intent, identifying the overridden core rule or default, and stating the replacement behavior — in which case the repository rule takes precedence. Undeclared contradictions against core rules are treated as invalid rule conflicts rather than silent overrides.

## 7. Rollback-Check Script

A repository may track one deterministic check for [rollback and recovery evidence](evidence-trail.md#rollback-and-recovery). Use `rollbackCheckScript` in `.ofidd/config.json` when declared, disabling auto-discovery. Otherwise discover `.ofidd/scripts/rollback-check.mjs` if present or skip cleanly. Never set `rollbackCheckScript` in `.ofidd/config.local.json`.

Fail closed as `broken` if the declared file is missing or the selected file is unsafe per §1, unreadable, gitignored, or collides with the canonical agent entrypoint, configured or default rules file, or OFIDD-managed or reserved paths.

The owner may copy and adapt [`rollback-check.mjs`](../assets/templates/rollback-check.mjs) on demand, including by explicit choice during initial setup. The starter is never rendered, installed automatically, or included in `templates` digests.
