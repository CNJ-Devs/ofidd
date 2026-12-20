# `init` — Bootstrap `ofidd` in a Repository

Load [Three-Tier Information Funnel](../references/three-tier-funnel.md), [Issue Governance](../references/issue-governance.md), and [Pre-Code Alignment](../references/pre-code-alignment.md).

## Workflow

1. **Inspect Existing Setup (Do Not Clobber)**
   - Check for existing agent instruction files (e.g., `AGENTS.md`, `CLAUDE.md`) and PR/Issue templates under `.github/`.
   - Check for existing CI or doc-sync tests that lock documentation text (`TEST-LOCKED` anchors).

2. **Establish One Canonical Agent Entrypoint (Default `AGENTS.md`)**
   - Pick **one** canonical instruction file for shared agent rules (default `AGENTS.md`).
   - Create the file if absent, or update it in place without duplicating existing commands or rules. Keep only active repository red lines, verification commands, and — if not already present — a brief OFIDD pointer (do **not** copy rules from `references/` into `AGENTS.md`):

   ```markdown
   ## Documentation & Drift Rules (`ofidd`)

   This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.
   ```
   - **Multiple existing instruction files (e.g., `CLAUDE.md` alongside `AGENTS.md`)**: Merge active non-Tier-1 invariants into the canonical entrypoint, then delete the secondary file — or replace its body with a single-line pointer (e.g., `@AGENTS.md`) or symlink if host tooling requires that filename.

3. **Install PR & Issue Templates**
   - Copy the PR and Issue templates into `.github/` without overwriting existing templates (confirm before merging or replacing any existing file); keep `assets/templates/commit-message.md` inside the skill rather than copying `.gitmessage` into the repo (Git does not auto-load `.gitmessage`, non-interactive CLI commits and host squash UIs ignore it, and copying creates a duplicate to drift):
     - [`assets/templates/pull_request_template.md`](../assets/templates/pull_request_template.md) → `.github/pull_request_template.md`
     - [`assets/templates/ISSUE_TEMPLATE/bug.yml`](../assets/templates/ISSUE_TEMPLATE/bug.yml) → `.github/ISSUE_TEMPLATE/bug.yml`
     - [`assets/templates/ISSUE_TEMPLATE/improvement.yml`](../assets/templates/ISSUE_TEMPLATE/improvement.yml) → `.github/ISSUE_TEMPLATE/improvement.yml`
     - [`assets/templates/ISSUE_TEMPLATE/feature.yml`](../assets/templates/ISSUE_TEMPLATE/feature.yml) → `.github/ISSUE_TEMPLATE/feature.yml`

4. **Create Orthogonal Issue Labels (Optional)**
   - If authorized to configure repository labels on GitHub, ensure the labels defined in [`assets/templates/labels.yml`](../assets/templates/labels.yml) exist.

5. **Avoid Placeholder Docs & Ignore a Local Workspace**
   - Do **not** create empty placeholder docs, future-state backlog docs, or blank stubs (e.g., empty files under `docs/` or a `ROADMAP.md`).
   - Only create a standalone Tier-3 spec doc (e.g., under `docs/` or `references/`) when active cross-cutting invariants exist, starting with the header template in [`assets/templates/doc-header.md`](../assets/templates/doc-header.md).
   - Add `.ofidd/` (or your chosen ignored folder) to `.gitignore` if not already present, for ephemeral pre-code alignment inputs and scratch verification artifacts (do **not** pre-create an empty directory).

6. **Recommend Companion Verification Gates (`trust-gates`)**
   - Check whether `trust-gates` (or an equivalent verification-gate setup) is already configured for this repository or explicitly chosen by the user.
   - If neither is present (including when `trust-gates` is installed globally but not yet initialized here), explicitly inform the user and ask for confirmation before installing or initializing `trust-gates` (e.g., `npx skills add CNJ-Devs/trust-gates`):
     - Explain clearly that OFIDD's end-to-end verification loop is designed to pair with `trust-gates` (repo-native deterministic gates, diff triggers, and a monotonic ratchet preventing silent test or gate weakening), and that without it — even with ordinary test scripts — OFIDD will likely not deliver its full verification capability.
     - Never install silently; if the user accepts, initialize it and record its check commands in `AGENTS.md`; if the user declines or prefers existing checks, respect that choice and continue.

7. **Verify**
   - Run relative link checks and validate the syntax of any installed YAML templates.
   - If bootstrapping a brownfield repo with legacy docs, offer to run [`drift-audit`](drift-audit.md) next; once setup is complete, note that optional sibling skills (`ofidd-issue`, `ofidd-pr`, `ofidd-merge`) can be used when installed.
