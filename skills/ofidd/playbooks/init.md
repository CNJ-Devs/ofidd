# `init` — Bootstrap `ofidd` in a Repository

Load [Project Config & Sync](../references/project-config.md), [Three-Tier Information Funnel](../references/three-tier-funnel.md), [Issue Governance](../references/issue-governance.md), and [Pre-Code Alignment](../references/pre-code-alignment.md).

## Workflow

1. **Inspect Existing Setup (Do Not Clobber)**
   - Run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) (`node <ofidd-skill-dir>/scripts/inspect-setup.mjs --repo . [--target-ref <ref>] [--recorded-templates-dir <dir>] [--entrypoint <path>]`) to deterministically inspect the setup surface (including `rulesFile` / `.ofidd/rules.md` and `rollbackCheckScript` / `.ofidd/scripts/rollback-check.mjs`), classify state, and apply any active repository governance rules per [Project Config & Sync](../references/project-config.md) (as read-only inspection/routing context), and check for existing CI or doc-sync tests that lock documentation text (`TEST-LOCKED` anchors). Pass `--entrypoint <path>` on every call when the repository uses a canonical entrypoint other than `AGENTS.md`, and pass `--target-ref <ref>` only when `<ref>` matches the active skill's templates directory (otherwise omit `--target-ref`, or pass `--recorded-templates-dir <dir>` when verifying an older recorded `ref`'s templates locally). If the script returns `state: null` (`needsTargetRef: true`), resolve the target immutable `ref` per [Project Config & Sync](../references/project-config.md) and re-run with `--target-ref <ref>`.
   - Continue only if `uninitialized`. On `up-to-date`, skip with no edits; on `outdated`, inform the user and offer [`upgrade`](upgrade.md) (no edits); on `broken`, inform the user and offer [`repair`](repair.md) (no edits). If `rootGitignore` reports that the repository's root `.gitignore` already ignores tracked `.ofidd/` files, ask the owner to remove or narrow that conflicting entry before mutating anything — if the owner declines, stop with zero edits (setup cannot complete while root `.gitignore` ignores tracked `.ofidd/` files). Never overwrite existing config silently. Before mutating any file below, follow atomic writes, rollback, and backup cleanup per [Project Config & Sync](../references/project-config.md).

2. **Establish One Canonical Agent Entrypoint (Default `AGENTS.md`)**
   - Pick **one** canonical instruction file for shared agent rules (default `AGENTS.md`).
   - Create the file if absent, or update it in place without duplicating existing commands or rules. Keep only active repository red lines, verification commands, and — if not already present — a brief OFIDD pointer (do **not** copy rules from `references/` into `AGENTS.md`):

   ```markdown
   ## Documentation & Drift Rules (`ofidd`)

   This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.
   ```
   - **Multiple existing instruction files (e.g., `CLAUDE.md` alongside `AGENTS.md`)**: Merge active non-Tier-1 invariants into the canonical entrypoint, then delete the secondary file — or replace its body with a single-line pointer (e.g., `@AGENTS.md`) or symlink if host tooling requires that filename.

3. **Install PR/MR & Issue Templates (Non-Destructive)**
   - Render GitHub or GitLab templates non-destructively using [`render-templates.mjs`](../scripts/render-templates.mjs) (requires Node.js >= 20; zero third-party packages):
     - `node <ofidd-skill-dir>/scripts/render-templates.mjs --host <github|gitlab> --out .`
   - Handle exit `2` (`conflicts`) per [Project Config & Sync](../references/project-config.md). Keep `assets/templates/commit-message.md` inside the skill rather than copying `.gitmessage` into the repo (Git does not auto-load `.gitmessage`, non-interactive CLI commits and host squash UIs ignore it, and copying creates a duplicate to drift).
   - Only on owner opt-in, copy the [`rollback-check.mjs` starter](../assets/templates/rollback-check.mjs) to an unused path per [Project Config & Sync](../references/project-config.md#7-rollback-check-script) (recording a non-default path as `rollbackCheckScript` in `.ofidd/config.json`).

4. **Sync Orthogonal Issue Labels (Optional, Non-Destructive)**
   - If authorized to configure repository labels on GitHub or GitLab, sync the labels defined in [`assets/templates/labels.yml`](../assets/templates/labels.yml) following [Project Config & Sync](../references/project-config.md).

5. **Write `.ofidd/.gitignore` & `.ofidd/config.json`, and Avoid Placeholder Docs**
   - Do **not** create empty placeholder docs, future-state backlog docs, or blank stubs (e.g., empty files under `docs/` or a `ROADMAP.md`).
   - Only create a standalone Tier-3 spec doc (e.g., under `docs/` or `references/`) when active cross-cutting invariants exist, starting with the header template in [`assets/templates/doc-header.md`](../assets/templates/doc-header.md).
   - Write tracked `.ofidd/.gitignore` from [`ofidd.gitignore`](../assets/templates/ofidd.gitignore) per [Project Config & Sync](../references/project-config.md). Leave the repository's root `.gitignore` untouched unless removing or narrowing a conflicting entry was confirmed in step 1.
   - Write tracked `.ofidd/config.json` conforming to [`ofidd.schema.json`](../assets/templates/ofidd.schema.json) and [Project Config & Sync](../references/project-config.md), using the resolved `ref` and the baseline digests reported by `--manifest` (or `--out`), omitting unused optional keys, and recording opted-out templates as `null`.

6. **Recommend Companion Verification Gates (`trust-gates`)**
   - Check effective `skills["trust-gates"]` per [Project Config & Sync](../references/project-config.md): if set to `"declined"`, respect that preference silently without prompting again.
   - Check whether `trust-gates` (or an equivalent verification-gate setup) is already configured for this repository or explicitly chosen by the user.
   - If neither is present (including when `trust-gates` is installed globally but not yet initialized here), explicitly inform the user and ask for confirmation before installing or initializing `trust-gates` (e.g., `npx skills add CNJ-Devs/trust-gates`):
     - Explain clearly that OFIDD's end-to-end verification loop is designed to pair with `trust-gates` (repo-native deterministic gates, diff triggers, and a monotonic ratchet preventing silent test or gate weakening), and that without it — even with ordinary test scripts — OFIDD will likely not deliver its full verification capability.
     - Never install silently; if the user accepts, initialize it, record its check commands in the canonical entrypoint, record `"trust-gates": "enabled"` in `.ofidd/config.json`, and note that its `receiptPath` can be set to `.ofidd/runtime/trust-gates/receipt.json` (in `trust-gates.json` or gitignored `trust-gates.local.json`) to keep receipts out of Git tracking; if the user declines or prefers existing checks, respect that choice and offer to record `"trust-gates": "declined"` in `.ofidd/config.json` or `.ofidd/config.local.json` to avoid repeated prompts.

7. **Verify**
   - Re-run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per step 1 (passing the same `--entrypoint <path>` if non-`AGENTS.md`, and `--target-ref <ref>` matching the active renderer — confirming `intact: true`, `reasons: []`, and `state: "up-to-date"`), run post-mutation validation per [Project Config & Sync](../references/project-config.md), and verify rendered templates: when no template is customized, opted out, or intentionally preserved untouched, run `node <ofidd-skill-dir>/scripts/render-templates.mjs --host <host> --check .` to verify canonical LF byte parity — treating `missing`, `drifted`, or `symlinks` in its JSON output as failures and ignoring unrelated non-OFIDD `extra` files — and use `--out . --overwrite` only for pure line-ending drift; if any template is customized, opted out, or intentionally preserved untouched, skip `--check`, never run `--overwrite`, and validate YAML/Markdown syntax directly.
   - If bootstrapping a brownfield repo with legacy docs, offer to run [`drift-audit`](drift-audit.md) next; once setup is complete, note that optional sibling skills (`ofidd-issue`, `ofidd-pr`, `ofidd-merge`) can be used when installed.
