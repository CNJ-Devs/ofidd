Owns: Unified active state-root model, project config resolution and overrides, zero-footprint external harness mode (bindings, precedence, automatic dormancy, external-to-in-repo promotion, sandbox fallback), offline baseline digest comparison, non-destructive sync, the setup lifecycle, version upgrades, repository governance rules, and rollback-check discovery.
Excludes: Recovery evidence (see evidence-trail.md), config structure, field meanings, types, path syntax, defaults, and allowlists (see ../assets/templates/ofidd.schema.json, ../assets/templates/ofidd.local.schema.json, and ../assets/templates/ofidd.external.schema.json), canonical .ofidd/.gitignore contents (see ../assets/templates/ofidd.gitignore), Issue taxonomy/filing rules (see issue-governance.md), template fields (see ../assets/templates/issue-templates/), and label definitions (see ../assets/templates/labels.yml).
Recheck when: Changing the active state-root model, config precedence, external-mode bindings, promotion semantics, sandbox fallbacks, digest comparison, sync rules, setup states, version upgrades, repository governance rules, or rollback-check discovery — edit only if invariants are invalidated.

# Project Config & Sync

Field structure, types, meanings, path safety, defaults, and allowlists are owned by [`ofidd.schema.json`](../assets/templates/ofidd.schema.json), [`ofidd.local.schema.json`](../assets/templates/ofidd.local.schema.json), and [`ofidd.external.schema.json`](../assets/templates/ofidd.external.schema.json). This document owns only the cross-file runtime and operational rules JSON Schema cannot enforce.

## 1. Resolution, Mode Precedence & Override Chain

OFIDD separates two orthogonal axes over one core rule set: **repository governance** (whether the target repository tracks in-repo OFIDD setup, where repository conventions always win) and **harness storage** (standard **in-repo mode**, the default, vs. zero-footprint **external mode** storing state outside the target repository).

Both storage modes operate over one logical **active state root (`<state-root>`)** — `.ofidd/` inside the target worktree in in-repo mode, or `<external-dir>/` outside the target repository in external mode:
- **Shared persistent layer (`<state-root>/`)**: `config.json` (plus optional gitignored `.ofidd/config.local.json` override in-repo), optional default `rules.md` (§7), and optional default `scripts/rollback-check.mjs` (§8).
- **Active worktree ephemeral directories** *(never tracked; never pre-created empty)*: `prep/` (pre-code alignment materials) and `runtime/` (disposable tool runtime artifacts and per-run receipts) — directly under `.ofidd/` per worktree in in-repo mode, or mirrored per primary/linked worktree under `<external-dir>/` per §2 in external mode.

Evaluate mode **dynamically on every operation** against the live target repository (never relying solely on cached state from initial setup):

- **Built-in in-repo setup always wins**: Check the target repository for tracked `.ofidd/config.json`, tracked `.ofidd/.gitignore`, or a tracked OFIDD pointer in the canonical agent entrypoint first. Fail closed on symlinks, non-regular targets or parents, corrupt JSON, or schema violations (absent optional config or root `.gitignore` skips cleanly) — never bypass a broken tracked setup with an external binding.
- **Automatic external dormancy & wake-up**: When tracked in-repo setup exists, use only the in-repo `.ofidd/` chain and ignore any matching external binding. Leave the external binding untouched on disk, emit a single non-blocking reminder only when unretired drafts exist in external `prep/` directories (per §2) or their inventory is blocked/unreadable, and allow voluntary removal. When tracked setup is absent (e.g., team removal or an older branch), the dormant binding wakes up automatically.
- **External → in-repo promotion**: When a maintainer initiates standard in-repo setup with no tracked setup but an existing local external binding, treat the repository as `uninitialized` for in-repo setup. Surface transferable local assets (`skills`, rules file, rollback check, and unretired external `prep/` drafts per §2) and let the owner either keep the external binding dormant untouched *(safe default)* or migrate confirmed items non-destructively into `.ofidd/` and optionally retire the superseded binding after verification (never silently deleting any external `prep/` directory when unretired drafts exist or its inventory is blocked/unreadable).
- **In-repo override chain & storage**: Resolve effective settings as **Schema defaults < tracked `.ofidd/config.json` < gitignored `.ofidd/config.local.json`**. Keep OFIDD state self-contained under `.ofidd/` using tracked `.ofidd/.gitignore` ([`ofidd.gitignore`](../assets/templates/ofidd.gitignore)) without modifying root `.gitignore`. Ensure neither `.ofidd/.gitignore` nor root `.gitignore` ignores tracked `.ofidd/` files.
- **RFC 7396 merge semantics**: Omitted keys inherit from the lower tier, and explicit `null` clears an inherited optional setting (falling back to any schema default).
- **Immutable `ref`**: Resolve an immutable `ref` from the installed release tag, full 40-char commit SHA, or lockfile; ask if unknown, and never invent a `ref` or use a moving ref.

## 2. External Harness Mode (Zero Target-Repository Footprint)

External mode activates when the target repository has no built-in tracked OFIDD setup and either the user requests external mode or an external binding already exists for the repository. It enforces **zero target-repository footprint** across both GitHub (`.github/`) and GitLab (`.gitlab/`): never create or modify `.ofidd/`, `ofidd.json`, `ofidd.local.json`, `ofidd.external.json`, canonical agent entrypoint pointers, `.gitignore`, `.git/info/exclude`, copied templates, or companion verification-gate scripts, configs, or receipts inside the target worktree or `.git/`.

### External Directory Resolution & Symmetrical Layout

- **Directory precedence**: Explicit per-repo external directory override (supporting `~/`) **>** `OFIDD_HOME` **>** `$XDG_CONFIG_HOME/ofidd` **>** default `~/.config/ofidd`.
- **Canonical `repoId`**: Derive canonical `repoId` by normalizing Git remote URLs (stripping credentials and trailing `.git`, lowercasing host and path across SSH/HTTPS variants, preserving non-default ports, self-hosted hostnames, and full nested GitLab subgroups as `[host/]<full-repo-path>`), or `local:<realpath>` for local-only repositories (using the primary checkout path, or bare repository / shared Git anchor, across linked Git worktrees). When multiple distinct remotes exist (e.g., `origin` and `upstream`) and no existing binding disambiguates them, confirm the canonical remote during initial setup.
- **External mapping of `<state-root>` (`<external-dir>/`)** (by default `<externalRoot>/projects/<repo-key>/`, where `<repo-key>` is a collision-safe flat slug + SHA-256 prefix of `repoId`):
  - **Protected persistent layer** *(unique at `<external-dir>/`, never copied per worktree)*: `config.json` conforms to [`ofidd.external.schema.json`](../assets/templates/ofidd.external.schema.json) (never persisting ephemeral inspection state such as active mode, dormancy flags, lifecycle state, footprint leaks, or sandbox status); optional `rulesFile` / `rules.md` (§7) and `rollbackCheckScript` / `scripts/rollback-check.mjs` (§8) resolve relative to `<external-dir>/`.
  - **Worktree-isolated ephemeral directories** *(mirroring Git primary vs. linked worktrees)*: primary (and non-Git) checkouts use `<external-dir>/prep/` and `<external-dir>/runtime/`; linked Git worktrees isolate on demand under `<external-dir>/worktrees/<worktree-key>/prep/` and `<external-dir>/worktrees/<worktree-key>/runtime/` (keyed by linked worktree path so concurrent linked worktrees never collide while sharing the persistent layer above). Do not pre-create empty `worktrees/`.
  - External draft inventory scans `<external-dir>/prep/` (including legacy subdirectories) and `<external-dir>/worktrees/*/prep/` while ignoring `runtime/`.
- **Path & symlink safety (fail closed)**: External directories (including `prep/`, `runtime/`, `worktrees/`, and active `worktrees/<worktree-key>/{prep,runtime}/`) and binding files must be non-symlink regular paths residing strictly outside the target worktree, its `.git` file/directory, its Git common directory (for linked worktrees), any enclosing parent repository (for submodules), and volatile temporary directories (e.g., `/tmp`, `$TMPDIR`). Missing, unreadable, symlinked, corrupt, schema-invalid, or `repoId`-mismatched bindings fail closed and ask the user rather than guessing or writing into the target repository.
- **Companion verification-gate boundary**: External mode uses the same verification-gate selection rules as in-repo mode (no mode-specific downgrade) while enforcing zero target-repository footprint. Never scaffold or initialize companion verification-gate scripts, configs, baselines, or receipts inside the target repository; run companion verification gates externally, keeping per-run receipts and disposable runtime artifacts in the active worktree's `runtime/` (or stdout-only) and any optional cross-worktree persistent companion config/baselines in a shared non-ephemeral subdirectory under `<external-dir>/` (e.g., `<external-dir>/skills/<name>/`).

### Four-Tier Sandbox Ergonomics & Fail-Closed Fallback

When a runtime sandbox restricts out-of-repo access, minimize interruptions without ever sneaking files into the target repository:

1. **Tier 0 (Configured external workspace)**: Use the resolved persistent external directory normally (zero repo writes).
2. **Tier 1 (Auto — host-writable persistent external dir)**: If the default external root is sandbox-blocked but the runtime exposes a writable, persistent, non-symlink, non-volatile directory outside the target repository and `.git/`, use it automatically and disclose the path.
3. **Tier 2 (Auto — zero-file mode for non-persistent operations)**: When no persistent out-of-repo directory is writable and the operation needs no cross-session persistence (e.g., read-only diff/repo inspections when no existing binding read was denied, remote Issue/PR/MR actions passed via stdin or structured API arguments, or single-session in-memory alignment), proceed with zero disk writes and note concisely that state is session-only.
4. **Tier 3 (Fail closed & ask user)**: Stop and ask the user whenever persistence or reading an existing binding is genuinely blocked (e.g., external setup/upgrade/repair, sandbox read denial on an existing external workspace — never misclassifying read denial as `uninitialized` — or multi-session artifacts). Offer: (a) granting access to a persistent out-of-repo directory *(recommended)*, (b) confirming zero-file session-memory mode, or (c) *(last resort, explicit user approval only)* temporary in-repo scratch files under strict guardrails: never edit `.gitignore` or `.git/info/exclude`, never stage (`git add`) them, and delete them with a verified clean `git status` **before** commit or PR/MR handoff.

## 3. Offline Baseline Digest Comparison *(In-Repo Mode)*

Compare the normalized content of each managed template on disk against the baseline digest stored in `templates[path]` for `ref`:

- **Equal** → unmodified baseline.
- **Different** → locally customized.
- **`null`** → explicitly opted out.
- **Missing** → a non-`null` path is absent on disk (broken managed template).

## 4. Non-Destructive Sync

- **Templates *(in-repo mode only)***: Never silently overwrite a file whose normalized content differs from the rendered baseline; ask the owner to merge, replace, skip, or opt out (`null` in `templates`). In external mode, never write or copy templates into the target repository.
- **Repository Rules Entrypoint**: Setup operations (initialization, upgrade, and repair) never create, overwrite, or modify the active rules entrypoint (configured `rulesFile` or `<state-root>/rules.md`) or linked rule docs, and preserve valid `rulesFile` configuration in `<state-root>/config.json`.
- **Rollback Check**: Preserve valid `rollbackCheckScript` configuration. Setup operations never create automatically, overwrite, or modify the active rollback check. An owner may separately opt in to the starter per §8.
- **Labels *(in-repo mode only)***: Create missing OFIDD labels from [`labels.yml`](../assets/templates/labels.yml) and skip identical ones. Ask before changing a customized OFIDD label and never touch unrelated project labels. On `github`, pass hex colors without a leading `#`. On `gitlab`, prefix hex colors with `#` (e.g., `"#D73A4A"`) and keep single-colon `type:*` and `status:*` names for Free-tier compatibility. In external mode on non-OFIDD repositories, never create or sync labels.
- **`.ofidd/.gitignore` Reconciliation *(in-repo mode only)***: Restore or update `.ofidd/.gitignore` from [`ofidd.gitignore`](../assets/templates/ofidd.gitignore) non-destructively, preserving non-conflicting user lines while removing rules that ignore tracked `.ofidd/` files or negate required ignore entries.
- **Atomic Writes & Rollback**: Save the original state of affected files outside Git tracking (inside a safe external directory in external mode) before mutating, fail closed on unsafe targets or parent directories, roll back partial changes on failure, and remove temporary backups after verification or rollback.
- **Post-Mutation Validation**: Validate `<state-root>/config.json` against the active mode's schema ([`ofidd.schema.json`](../assets/templates/ofidd.schema.json) in-repo, [`ofidd.external.schema.json`](../assets/templates/ofidd.external.schema.json) externally). In-repo mode also validates any `.ofidd/config.local.json` against [`ofidd.local.schema.json`](../assets/templates/ofidd.local.schema.json), checks semantic rules in this document, and verifies relative links in modified docs; external mode also verifies path safety and confirms zero target-repository footprint leaks.

## 5. Setup Lifecycle

Evaluate states in priority order strictly against the active mode's setup surface:
- **In-repo surface**: `.ofidd/config.json`, `.ofidd/config.local.json`, `.ofidd/.gitignore`, root `.gitignore` (if present), canonical agent entrypoint pointer, managed templates and parent directories under `.github/` or `.gitlab/`, rules entrypoint (§7), and rollback check (§8).
- **External surface**: external directory safety, `<external-dir>/config.json`, external rules entrypoint (§7), and external rollback check (§8).

1. **`blocked`** *(external mode only, sandbox read denial)* — External workspace access (including `config.json`, rules file, rollback check, `prep/`, `runtime/`, or `worktrees/`) was denied by the runtime sandbox; fail closed per §2 (never classify as `uninitialized`).
2. **`uninitialized`** — No evidence of prior OFIDD setup in the active mode; requires initial setup.
3. **`broken`** *(takes precedence over `outdated` and `up-to-date`)* — Setup integrity is compromised:
   - *In-repo*: prior OFIDD setup missing `.ofidd/config.json`; corrupt, invalid, symlinked, or non-regular `.ofidd/config.json`, `.ofidd/config.local.json`, or parent directory; missing, unsafe, incomplete, or tracked-file-ignoring `.ofidd/.gitignore`; root `.gitignore` that, if present, is unsafe or ignores tracked `.ofidd/` files; missing OFIDD pointer in `AGENTS.md` or equivalent canonical entrypoint; incomplete `templates` map for the recorded `ref` when verifiable (paths newly added in a different target `ref` do not break an intact setup); a missing, symlinked, or non-regular non-`null` template or parent directory; an invalid repository rules entrypoint per §7; or an invalid rollback check per §8.
   - *External*: unsafe external directory (symlink, inside target repo/`.git/`/main checkout/enclosing repo, volatile temp dir, or non-directory); ambiguous multi-remote bindings; symlinked, corrupt, schema-invalid, or `repoId`-mismatched `<external-dir>/config.json`; an invalid external rules entrypoint per §7; or an invalid external rollback check per §8.
   Restore setup integrity non-destructively (mutating only external state in external mode) before running standalone upgrades — except during in-repo repair when templates must be restored or `.ofidd/config.json` rebuilt while the installed skill is at a different immutable `ref`, where the owner may explicitly confirm an atomic repair-and-upgrade to that `ref`.
4. **`outdated`** — Setup is intact, but the recorded `ref` differs from the target immutable `ref`. Offer a user-confirmed atomic upgrade (or version switch).
5. **`up-to-date`** — Setup is intact and the recorded `ref` matches the target. Skip with no edits; local customizations and `null` opt-outs alone do not break in-repo setup.

When the requested operation does not match the classified state, make no edits and guide the owner to the matching workflow (never bypass a `broken` setup to run a standalone upgrade).

## 6. Version Upgrades

Upgrade atomically under one immutable `ref`. Never mix baseline versions or force an automatic upgrade.

- **In-repo mode**: Upgrade unmodified templates directly; handle customizations per §4 before applying changes (skipping preserves the disk file as a customization against the new baseline). Record the target `ref` and its baseline digests together for all managed paths, including merged or skipped files; never substitute a customized file's digest. Leave opted-out paths untouched and keep their entries `null`. Drop previously managed template paths removed in the target `ref` from `templates` (never keep them as `null`), report them, and never delete them silently from disk.
- **External mode**: Atomically update only `ref` in `<external-dir>/config.json` (preserving valid settings such as `$schema`, `repoId`, `host`, `skills`, `rulesFile`, and `rollbackCheckScript`), making zero writes to the target repository.
- Apply upgraded format and template conventions forward-only to new activity; never retroactively rewrite Git history or settled records (e.g., past commits, merged PRs/MRs, or closed Issues).

## 7. Repository Governance Rules

A repository (or an external binding) may maintain one canonical Markdown entrypoint for repository-specific OFIDD governance rules (preserved across setup operations per §4).

- **Discovery**: Load `rulesFile` from `<state-root>/config.json` when declared (disabling default auto-discovery); otherwise auto-discover `<state-root>/rules.md` if present, or skip cleanly if neither exists.
  - *In-repo*: `rulesFile` is repo-relative, must be tracked and non-gitignored (never overridden in `.ofidd/config.local.json`), and must not collide with the canonical agent entrypoint or OFIDD-managed/reserved paths (including the configured or default rollback check); any violation (or missing declared, unsafe, or unreadable target) fails closed as `broken` per §5.
  - *External*: `rulesFile` is `<external-dir>`-relative (not subject to Git tracking or `.gitignore`), and must not collide with `config.json`, `prep/`, `runtime/`, `worktrees/`, or the configured or default rollback check; fail closed as `blocked` on sandbox read denial, or `broken` per §5 on any violation (including missing declared, unsafe, or unreadable targets).
- **Scope Boundary**: Contains only rules that tailor, extend, or override OFIDD governance behavior.
- **Organization & Links**: Author the entrypoint freely like the canonical agent entrypoint — write rules inline, narrow applicability by OFIDD workflow when helpful, or link out to modular rule docs as an index. Every relative link must resolve to an existing regular non-symlink file: a tracked file in-repo (where linked rule docs follow standard Single-Owner and Tier-3 doc-header rules), or a file inside `<external-dir>` outside `prep/`, `runtime/`, and `worktrees/` externally. Never copy core OFIDD rules or duplicate project specs.
- **Explicit-Override Precedence**: Repository extensions apply alongside core rules. Overriding a core OFIDD rule or default requires explicitly declaring the override intent, identifying the overridden core rule or default, and stating the replacement behavior — in which case the repository rule takes precedence. Undeclared contradictions against core rules are treated as invalid rule conflicts rather than silent overrides.

## 8. Rollback-Check Script

A repository (or an external binding) may maintain one deterministic check for [rollback and recovery evidence](evidence-trail.md#rollback-and-recovery).

- **Discovery**: Use `rollbackCheckScript` from `<state-root>/config.json` when declared (disabling default auto-discovery); otherwise auto-discover `<state-root>/scripts/rollback-check.mjs` if present, or skip cleanly if neither exists.
  - *In-repo*: `rollbackCheckScript` is repo-relative, must be readable and non-gitignored (never set in `.ofidd/config.local.json`), and must not collide with the canonical agent entrypoint, the configured or default rules file, or OFIDD-managed/reserved paths; any violation (or missing declared, unsafe, or unreadable target) fails closed as `broken` per §5.
  - *External*: `rollbackCheckScript` is `<external-dir>`-relative, must be readable and safe, and must not collide with `config.json`, `prep/`, `runtime/`, `worktrees/`, or the configured or default rules file; fail closed as `blocked` on sandbox read denial, or `broken` per §5 on any violation (including missing declared, unsafe, or unreadable targets).

The owner may copy and adapt [`rollback-check.mjs`](../assets/templates/rollback-check.mjs) on demand (default `<state-root>/scripts/rollback-check.mjs`, or another unused path declared via `rollbackCheckScript`), including by explicit choice during initial setup. The starter is never rendered, installed automatically, or included in `templates` digests.
