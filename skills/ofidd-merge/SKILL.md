---
name: ofidd-merge
description: >-
  Host-agnostic Pull Request / Merge Request (PR/MR) merge workflow for
  OFIDD-governed repositories. Verifies live CI, unresolved discussions,
  approvals, and PR/MR evidence against the current head SHA, drafts a
  restrained OFIDD-compliant default-branch commit message (preferring Squash
  while permitting other evidence-preserving merge strategies), requires
  explicit preview confirmation before executing one reconciled merge, and
  performs safe post-merge cleanup. Requires the `ofidd` skill.
---

# `ofidd-merge` — OFIDD Merge Operations

> **Prerequisite**: Load the `ofidd` skill as the canonical rule and template source — specifically `references/evidence-trail.md` and `assets/templates/commit-message.md`. Do not restate canonical commit formats or evidence rules here.

## Workflow

### 1. Identify Exact PR/MR & Verify Live Readiness
- Carry explicit `[HOST/]OWNER/REPO` and PR/MR identifier throughout; never infer a target from an unrelated checkout or assume another session's PR/MR.
- Query live PR/MR state from the remote Git host before drafting: state (`OPEN`, non-draft), exact full head SHA, base branch, mergeability/conflicts, required CI checks, unresolved review discussions, required formal approvals, and enabled repository merge methods.
- Verify the PR/MR records verification evidence and completed pre-review checks that cover the current changes (per `ofidd`'s `references/evidence-trail.md`), blocking if required evidence is missing, clearly predates the latest edits, or cites a conflicting head SHA.
- Fail closed on missing or incomplete evidence: API errors, pending/failing required checks, unresolved discussions, merge conflicts, or truncated paginated thread lists block execution — never assume unread threads are resolved or skipped checks passed.
- Never bypass branch protection or required reviews silently. Only if the sole blocker is an administrative approval/policy rule and the user explicitly chooses a host-supported elevated bypass (e.g., administrator override), disclose up front that elevated bypass can override other repository rules (such as merge queues, merge trains, or newly added protections), not approvals alone — never enable or assume elevated bypass implicitly.

### 2. Select Merge Strategy & Draft Default-Branch Commit Message
- **Default to Squash merge** when permitted by the repository so `git log` and `git blame` on the default branch land on a single clean commit following `ofidd`'s `assets/templates/commit-message.md`.
- **Fallback strategies** (only when the repository disables Squash or the user explicitly chooses another allowed method): for **merge commit**, apply `ofidd`'s `commit-message.md` (using the host's native reference convention, e.g., `PR #<n>` or `MR !<n>`) to the merge commit; for **rebase**, confirm every branch commit landing on the default branch already conforms to `commit-message.md` before merging (if WIP commits remain, rewrite/squash them first or switch to Squash / merge commit).
- **Keep the landing commit message minimal**: draft strictly from the actual diff, PR/MR, and verified final-`HEAD` evidence following `ofidd`'s `assets/templates/commit-message.md` (never invent test output or reuse stale pre-fix results). Never copy the full PR/MR body into the commit message, duplicate linked Issue closures already tracked on the PR/MR, or enumerate changed files or intermediate commit chatter.

### 3. Preview & Confirm Before Merging
- Show one concrete merge proposal: repository, PR/MR identifier and URL, `base ← head` with exact full head SHA, merge method, live readiness summary (CI checks, discussions, approvals, pre-review checks), and the proposed landing commit message in a fenced block (or the verified branch commit list when using rebase).
- Wait for explicit user confirmation before merging. Preserve exact user edits to the commit message. If the PR/MR head SHA changes before execution, stop and re-verify readiness against the new head. Neither passing CI nor formal approval grants merge consent automatically.

### 4. Execute Once, Reconcile & Clean Up
- Execute **one** merge via the host CLI or API targeting the exact repository, PR/MR identifier, and approved full head SHA (for Squash or merge commit, passing multiline commit messages via structured arguments or a temporary body file, never raw shell interpolation, and deleting temp files afterward). Never retry a merge mutation blindly.
- Reconcile actual server state rather than trusting process exit code alone:
  - **Merged**: report the PR/MR URL and verified default-branch commit SHA.
  - **Queued / merge train / auto-merge enabled**: report the pending queue or auto-merge state without submitting another merge or cancelling it.
  - **Uncertain / transport error**: query live PR/MR state first to check whether the server already completed the merge before suggesting any follow-up.
  - **Failed**: report the exact server response and distinguish causes (changed head/conflict/closed PR/MR vs. transport/rate-limit vs. permission/policy denial) without weakening checks or retrying in a loop.
- **Safe post-merge cleanup**: after confirming the merge succeeded, ensure the merged remote head branch is deleted (if applicable and not auto-deleted by the host), fast-forward the local default branch only when the local checkout is clean (skip and report if unrelated local edits exist), remove the merged local branch, retire any expired temporary pre-code alignment copies from local gitignored directories (per `ofidd`'s `references/pre-code-alignment.md`), and check default-branch post-merge CI if configured.
