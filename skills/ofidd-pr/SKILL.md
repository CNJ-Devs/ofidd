---
name: ofidd-pr
description: >-
  Host-agnostic Pull Request / Merge Request (PR/MR) workflow for OFIDD-governed
  and external-mode repositories. Establishes task-scoped diffs in clean or
  shared worktrees, runs applicable verification gates alongside the `ofidd`
  `guard` check on final HEAD, drafts a restrained decision-and-proof
  PR/MR honoring upstream templates in external mode, checks publication
  authority, and verifies the published PR/MR state. Requires the `ofidd` skill.
---

# `ofidd-pr` — OFIDD PR/MR Operations

> **Prerequisite**: Load the `ofidd` skill as the canonical rule and template source — specifically `references/evidence-trail.md`, `references/code-anchors.md`, `references/issue-governance.md`, `references/inspection-criteria.md`, `references/pre-code-alignment.md`, `harness/project-config.md` (resolving repository governance rules, optional local overlays, rollback check, and change tiering policy), `harness/external-mode.md` (when operating in external mode on a non-OFIDD repository), `playbooks/write.md`, `playbooks/guard.md`, and `assets/templates/pull_request_template.md`. Do not restate canonical inspection criteria or template schemas here.

## Workflow

### 1. Establish Scope Before Modifying Files
- Resolve the target repository (canonical `repoId`), active mode dynamically per `ofidd`'s `harness/project-config.md`, worktree, current branch, head remote, and base branch. Honor explicit base/fork choices; otherwise query the target repository's default branch rather than assuming `origin` on a fork. Fetch the base branch before interpreting the diff (fetching never merges or rebases). Detached `HEAD` requires creating a deliberate publication branch.
- Inspect actual diffs (`git status`, staged/unstaged changes, and `<merge-base>..HEAD`), not file paths alone.
- Query the remote Git host for an existing **OPEN** PR/MR matching the exact target repository and head repository/branch, and compare its target base branch against the selected base:
  - A matching-base OPEN PR/MR means this action updates that PR/MR. Check its current Draft or Ready status.
  - A different-base OPEN PR/MR is not an automatic match — surface the mismatch and confirm disposition before acting.
  - Closed or merged PRs/MRs are history, never an active PR/MR to update.
  - An API or network failure is not "no PR/MR" — stop and report it.
- Establish **task-scoped ownership**: identify only the files and hunks belonging to the current task. Never blindly stage the whole working tree in a shared checkout; preserve unrelated unstaged or staged work, and ask the user if ownership is ambiguous.

### 2. Prepare, Validate & Guard Final `HEAD`
- Run any required in-scope preparation (e.g., formatting, code generation, lint fixes) without overwriting unrelated edits, then re-inspect the resulting diff.
- Run `ofidd`'s `scripts/run-rollback-check.mjs` for the full PR/MR diff (`--base <target-base-ref> --head HEAD` with the verified target branch tip or its commit SHA, `--entrypoint <path>` when not using `AGENTS.md`, and mode flags matching the active mode) and apply the semantic review and recovery verification in `references/evidence-trail.md`.
- **Ready vs. Draft** — Publish as Ready for Review only after final-`HEAD` verification gates, applicable independent white-box review and `guard` pass. Any PR/MR opened before verification completes must be a Draft.
- Follow `ofidd`’s `playbooks/write.md` step 6 for verification, review, post-repair checks and promotion or retirement of per-change gates. Reuse fresh results only on an unchanged snapshot.
- Keep disposable verification outputs, review scratch, and unpromoted per-change gate artifacts out of Git tracking per `ofidd`'s `references/evidence-trail.md` §5 and `harness/project-config.md` (never staging them alongside promoted tracked tests or task changes).
- When committing remaining task changes, stage only verified task files/hunks, inspect the full staged diff (`git diff --cached`) before committing, and re-run affected verification gates if any tracked content changed after the last check. Never force-push or destructively reset unrelated work.

### 3. Draft, Preview & Authorize Publication
- Read the target repository's configured PR/MR template across native host locations (e.g., `.github/pull_request_template.md`, `.gitlab/merge_request_templates/`, or platform equivalent; fall back to `ofidd`'s `assets/templates/pull_request_template.md` purely at draft time if absent, writing zero repo files).
- Check changed `TODO(<issue-ref>)` / `FIXME(<issue-ref>)` against `references/code-anchors.md` (applying `harness/external-mode.md` §2 in external mode on non-OFIDD repositories). Apply `references/evidence-trail.md` to `Linked Issues`, retaining both host references and configured external keys when applicable, without substituting one service for another or inferring closure from a link. Use available CLI or MCP tooling for live external tracker reads and separately authorized writes, applying `references/issue-governance.md` when access is unavailable.
- Draft the title (following repository conventions) and body strictly from `<merge-base>..HEAD` and evidence available for that exact `HEAD`, omitting base-only changes, applying `ofidd`'s recovery proposal and content-restraint rules (`references/evidence-trail.md`), plus external-mode phrasing and Zone 4 checks (`harness/external-mode.md`) when operating in external mode, and ticking pre-review checkboxes only when actually verified. Verify the drafted PR/MR description against `ofidd`'s `guard` before presenting the preview.
- Lead the local publication preview with the mechanical blast radius, computed Change Tier, and matched signals from the local preview procedure in `ofidd`’s `playbooks/write.md` step 6.
- Present one concrete publication preview: target repository, `base ← head`, create vs. update (with PR/MR identifier when updating), Draft or Ready status, exact files and commit SHA being published, and the full proposed title and body in a fenced block.
- Apply `ofidd`’s `harness/project-config.md` §10 for `pr` authorization, status-specific circuit breakers, audit receipt and interactive or headless handoff. With Draft-only authority, park as Draft when permitted and report deferred checks separately from merge requirements.

### 4. Publish & Reconcile
- Recheck §10 against the live base tip, `HEAD`, worktree and index immediately before each push or publication. Reconcile drift and re-verify before resuming.
- Before any Draft-only push, verify every open PR/MR sharing the exact head repository and branch across all targets and bases. If any is Ready, perform and verify each separately authorized conversion to Draft first. Stop without pushing if any remains Ready or coverage is incomplete.
- Push the authorized head branch to the verified head remote (report rejected pushes instead of force-pushing).
- Create or update the PR/MR via structured CLI/API arguments, stdin, or a temporary body file for multiline content (never raw shell interpolation; place any temp file in the active runtime directory per `ofidd`'s `harness/project-config.md` and `references/evidence-trail.md` §5 and delete after execution).
- Read back the published PR/MR's URL, title, body, Draft or Ready status, base, head SHA, and remote CI status to confirm they match the authorized publication. On uncertain create responses, query for a matching OPEN PR/MR before retrying to avoid duplicates. Report partial failures accurately (never leave an updated PR/MR description claiming changes whose push failed).
- Follow alignment retention and retirement per `ofidd`'s `references/pre-code-alignment.md` and `harness/project-config.md`.
- Report the verified URL, pushed SHA, publication status and check results. Route any requested merge separately through §10 and `ofidd-merge` when installed.
