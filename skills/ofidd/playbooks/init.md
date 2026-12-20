# `init` — Bootstrap `ofidd` in a Repository

Load [Project Config & Sync](../references/project-config.md), [Three-Tier Information Funnel](../references/three-tier-funnel.md), [Issue Governance](../references/issue-governance.md), and [Pre-Code Alignment](../references/pre-code-alignment.md).

## Workflow

1. **Inspect Existing Setup (Do Not Clobber)**
   - Check for existing `ofidd.json` / `ofidd.local.json`, agent instruction files (e.g., `AGENTS.md`, `CLAUDE.md`), and templates for Issues and PRs/MRs under `.github/` or `.gitlab/`.
   - Check for existing CI or doc-sync tests that lock documentation text (`TEST-LOCKED` anchors).
   - If `ofidd.json` already exists, apply any `extraRules.init` entries, do not overwrite it silently — report the current `ref`, `host`, and template state, and confirm before making any changes.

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

4. **Sync Orthogonal Issue Labels (Optional, Non-Destructive)**
   - If authorized to configure repository labels on GitHub or GitLab, sync the labels defined in [`assets/templates/labels.yml`](../assets/templates/labels.yml) following [Project Config & Sync](../references/project-config.md).

5. **Write `ofidd.json`, Ignore Local Workspace & Avoid Placeholder Docs**
   - Do **not** create empty placeholder docs, future-state backlog docs, or blank stubs (e.g., empty files under `docs/` or a `ROADMAP.md`).
   - Only create a standalone Tier-3 spec doc (e.g., under `docs/` or `references/`) when active cross-cutting invariants exist, starting with the header template in [`assets/templates/doc-header.md`](../assets/templates/doc-header.md).
   - Add `<workspaceDir>/` (default `.ofidd/`, per [Pre-Code Alignment](../references/pre-code-alignment.md)) and `ofidd.local.json` to `.gitignore` if not already present (do **not** pre-create an empty directory).
   - Write tracked `ofidd.json` conforming to [`ofidd.schema.json`](../assets/templates/ofidd.schema.json) and [Project Config & Sync](../references/project-config.md), using the baseline digests reported by `--manifest` (or `--out`) and omitting unused optional keys. Resolve `ref` from the installed skill source's release tag/commit or package lockfile, or ask the user if unavailable; never invent a `ref`. Record opted-out templates as `null`.

6. **Recommend Companion Verification Gates (`trust-gates`)**
   - Check effective `skills["trust-gates"]` per [Project Config & Sync](../references/project-config.md): if set to `"declined"`, respect that preference silently without prompting again.
   - Check whether `trust-gates` (or an equivalent verification-gate setup) is already configured for this repository or explicitly chosen by the user.
   - If neither is present (including when `trust-gates` is installed globally but not yet initialized here), explicitly inform the user and ask for confirmation before installing or initializing `trust-gates` (e.g., `npx skills add CNJ-Devs/trust-gates`):
     - Explain clearly that OFIDD's end-to-end verification loop is designed to pair with `trust-gates` (repo-native deterministic gates, diff triggers, and a monotonic ratchet preventing silent test or gate weakening), and that without it — even with ordinary test scripts — OFIDD will likely not deliver its full verification capability.
     - Never install silently; if the user accepts, initialize it, record its check commands in `AGENTS.md`, record `"trust-gates": "enabled"` in `ofidd.json`, and note that its `receiptPath` can be set to `<workspaceDir>/trust-gates/receipt.json` (in `trust-gates.json` or gitignored `trust-gates.local.json`) to keep receipts out of Git tracking; if the user declines or prefers existing checks, respect that choice and offer to record `"trust-gates": "declined"` in `ofidd.json` or `ofidd.local.json` to avoid repeated prompts.

7. **Verify**
   - Validate `ofidd.json` against [`ofidd.schema.json`](../assets/templates/ofidd.schema.json) (and `ofidd.local.json` against [`ofidd.local.schema.json`](../assets/templates/ofidd.local.schema.json) when present) plus the semantic rules in [Project Config & Sync](../references/project-config.md), run relative link checks, and verify rendered templates (when no templates were customized or opted out, `node <ofidd-skill-dir>/scripts/render-templates.mjs --host <host> --check .` verifies canonical LF byte parity and `--out . --overwrite` fixes pure line-ending drift; if any template is customized or opted out, skip `--check` and never run `--overwrite` — validate YAML/Markdown syntax directly instead).
   - If bootstrapping a brownfield repo with legacy docs, offer to run [`drift-audit`](drift-audit.md) next; once setup is complete, note that optional sibling skills (`ofidd-issue`, `ofidd-pr`, `ofidd-merge`) can be used when installed.
