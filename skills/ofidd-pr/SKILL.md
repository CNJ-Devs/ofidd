---
name: ofidd-pr
description: >-
  Host-agnostic Pull Request / Merge Request (PR/MR) workflow for OFIDD-governed
  and external-mode repositories. Establishes task-scoped diffs in clean or
  shared worktrees, runs applicable verification gates alongside the `ofidd`
  `guard` check on final HEAD, drafts a restrained decision-and-proof
  PR/MR honoring upstream templates in external mode, requires explicit preview
  confirmation before pushing or publishing, and verifies the published PR/MR
  state. Requires the `ofidd` skill.
---

# `ofidd-pr` — OFIDD PR/MR Operations

> **Prerequisite**: Load the `ofidd` skill as the canonical rule and template source — specifically `references/evidence-trail.md`, `references/code-anchors.md`, `references/issue-governance.md`, `references/inspection-criteria.md`, `references/pre-code-alignment.md`, `harness/project-config.md` (resolving repository governance rules, optional local overlays, rollback check, and change tiering policy), `harness/external-mode.md` (when operating in external mode on a non-OFIDD repository), `playbooks/write.md`, `playbooks/guard.md`, and `assets/templates/pull_request_template.md`. Do not restate canonical inspection criteria or template schemas here.

## Workflow

### 1. Establish Scope Before Modifying Files
- Resolve the target repository (canonical `repoId`), active mode dynamically per `ofidd`'s `harness/project-config.md`, worktree, current branch, head remote, and base branch. Honor explicit base/fork choices; otherwise query the target repository's default branch rather than assuming `origin` on a fork. Fetch the base branch before interpreting the diff (fetching never merges or rebases). Detached `HEAD` requires creating a deliberate publication branch.
- Inspect actual diffs (`git status`, staged/unstaged changes, and `<merge-base>..HEAD`), not file paths alone.
- Query the remote Git host for an existing **OPEN** PR/MR matching the exact target repository and head repository/branch, and compare its target base branch against the selected base:
  - A matching-base OPEN PR/MR means this action updates that PR/MR.
  - A different-base OPEN PR/MR is not an automatic match — surface the mismatch and confirm disposition before acting.
  - Closed or merged PRs/MRs are history, never an active PR/MR to update.
  - An API or network failure is not "no PR/MR" — stop and report it.
- Establish **task-scoped ownership**: identify only the files and hunks belonging to the current task. Never blindly stage the whole working tree in a shared checkout; preserve unrelated unstaged or staged work, and ask the user if ownership is ambiguous.

### 2. Prepare, Validate & Guard Final `HEAD`
- Run any required in-scope preparation (e.g., formatting, code generation, lint fixes) without overwriting unrelated edits, then re-inspect the resulting diff.
- Run `ofidd`'s `scripts/run-rollback-check.mjs` for the full PR/MR diff (`--base <merge-base> --head HEAD`, `--entrypoint <path>` when not using `AGENTS.md`, and mode flags matching the active mode) and apply the semantic review and recovery verification in `references/evidence-trail.md`.
- Run all applicable orthogonal checks on the final task snapshot — verification gates, post-green independent white-box review when applicable, and `ofidd`'s `guard` playbook — per `ofidd`'s `references/evidence-trail.md`, `references/code-anchors.md`, `references/inspection-criteria.md`, and `playbooks/write.md` step 6 (fresh results on an unchanged snapshot may be reused):
  - Select and run applicable verification gates (deterministic checks including any per-change gates locked before coding, plus independent blind evaluation when applicable) and apply returned promotion-vs-retirement disposition (handling companion capabilities such as `trust-gates` across in-repo and external modes) per `ofidd`'s `playbooks/write.md` step 6.
  - After deterministic verification gates pass, run any applicable independent white-box review (handling companion capabilities such as `truth-lines` across in-repo and external modes) and any required post-repair re-verification per `ofidd`'s `playbooks/write.md` step 6.
  - Results must be fresh on the final snapshot (fail-closed: stale pre-edit results, skipped checks, or unapproved gate weakening never count as passing).
  - Keep disposable verification outputs, review scratch, and unpromoted per-change gate artifacts out of Git tracking per `ofidd`'s `references/evidence-trail.md` §5 and `harness/project-config.md` (never staging them alongside promoted tracked tests or task changes).
- When committing remaining task changes, stage only verified task files/hunks, inspect the full staged diff (`git diff --cached`) before committing, and re-run affected verification gates if any tracked content changed after the last check. Never force-push or destructively reset unrelated work.

### 3. Draft, Preview & Confirm Publication
- Read the target repository's configured PR/MR template across native host locations (e.g., `.github/pull_request_template.md`, `.gitlab/merge_request_templates/`, or platform equivalent; fall back to `ofidd`'s `assets/templates/pull_request_template.md` purely at draft time if absent, writing zero repo files).
- Check changed `TODO(<issue-ref>)` / `FIXME(<issue-ref>)` against `references/code-anchors.md` (applying `harness/external-mode.md` §2 in external mode on non-OFIDD repositories). Apply `references/evidence-trail.md` to `Linked Issues`, retaining both host references and configured external keys when applicable, without substituting one service for another or inferring closure from a link. Use available CLI or MCP tooling for live external tracker reads and separately authorized writes, applying `references/issue-governance.md` when access is unavailable.
- Draft the title (following repository conventions) and body strictly from `<merge-base>..HEAD` and verified final-`HEAD` evidence, omitting base-only changes, applying `ofidd`'s recovery proposal and content-restraint rules (`references/evidence-trail.md`), plus external-mode phrasing and Zone 4 checks (`harness/external-mode.md`) when operating in external mode, and ticking pre-review checkboxes only when actually verified. Verify the drafted PR/MR description against `ofidd`'s `guard` before presenting the preview.
- Lead the local publication preview with the mechanical blast radius, computed Change Tier, and matched signals from the local preview procedure in `ofidd`’s `playbooks/write.md` step 6.
- Present one concrete publication preview: target repository, `base ← head`, create vs. update (with PR/MR identifier when updating), exact files and commit SHA being published, and the full proposed title and body in a fenced block.
- Wait for explicit user confirmation before pushing or creating/updating the PR/MR. Reuse prior explicit authorization for the same scope; never treat silence, timeouts, or tool errors as consent. Any scope expansion requires renewed confirmation.

### 4. Publish & Reconcile
- Re-check `HEAD`, worktree, and index against the approved snapshot right before publishing; if anything changed underneath, reconcile ownership and re-verify before pushing.
- Push the approved head branch to the verified head remote (report rejected pushes instead of force-pushing).
- Create or update the PR/MR via structured CLI/API arguments, stdin, or a temporary body file for multiline content (never raw shell interpolation; place any temp file in the active runtime directory per `ofidd`'s `harness/project-config.md` and `references/evidence-trail.md` §5 and delete after execution).
- Read back the published PR/MR's URL, title, body, base, head SHA, and remote CI status to confirm they match the approved publication. On uncertain create responses, query for a matching OPEN PR/MR before retrying to avoid duplicates. Report partial failures accurately (never leave an updated PR/MR description claiming changes whose push failed).
- Follow alignment retention and retirement per `ofidd`'s `references/pre-code-alignment.md` and `harness/project-config.md`.
- Publishing or updating a PR/MR never grants merge permission — stop after reporting the verified URL, pushed SHA, and check results, and note that once reviews and required checks are ready, the optional `ofidd-merge` skill (if installed) can handle the merge.
