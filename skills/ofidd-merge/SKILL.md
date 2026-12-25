---
name: ofidd-merge
description: >-
  Host-agnostic Pull Request / Merge Request (PR/MR) merge workflow for
  OFIDD-governed and external-mode repositories. Verifies live CI, unresolved
  discussions, approvals, and PR/MR evidence against the current head SHA,
  drafts a restrained default-branch commit message honoring `commit-message.md`
  in-repo or upstream commit conventions in external mode, requires explicit
  preview confirmation before executing one reconciled merge, and performs safe
  post-merge cleanup. Requires the `ofidd` skill.
---

# `ofidd-merge` — OFIDD Merge Operations

> **Prerequisite**: Load the `ofidd` skill as the canonical rule and template source — specifically `references/evidence-trail.md`, `references/project-config.md` (resolving repository governance rules and the optional rollback check), `references/pre-code-alignment.md`, and `assets/templates/commit-message.md`. Do not restate canonical commit formats or evidence rules here.

## Workflow

### 1. Identify Exact PR/MR & Verify Live Readiness
- Carry explicit `[HOST/]<REPO-PATH>` (preserving nested GitLab subgroups and self-hosted hosts) and PR/MR identifier throughout, and resolve in-repo vs. external mode dynamically per `ofidd`'s `references/project-config.md` (handling automatic external dormancy or sandbox fallback); never infer a target from an unrelated checkout or assume another session's PR/MR.
- Query live PR/MR state from the remote Git host before drafting: state (`OPEN`, non-draft), exact full head SHA, base branch (and its current tip SHA), mergeability/conflicts, required CI checks, unresolved review discussions, required formal approvals, linked auto-closing Issues, enabled repository merge methods, and the PR/MR diff.
- Verify before archival that the PR/MR description accurately and restrainedly reflects the final diff, and records any required recovery proposal, verification evidence, and completed pre-review checks covering the current changes (per `ofidd`'s `references/evidence-trail.md` — on non-OFIDD repositories in external mode, verify substantive accuracy and proof under the repository's own PR/MR template rather than demanding OFIDD-specific section headings), blocking if the description misrepresents or bloats the diff, or if required evidence is missing, clearly predates the latest edits, or cites a conflicting head SHA.
- Fail closed on missing or incomplete evidence: API errors, pending/failing required checks, unresolved discussions, merge conflicts, or truncated paginated thread lists block execution — never assume unread threads are resolved or skipped checks passed.
- In external mode, verify the PR/MR diff and drafted landing commit message against `ofidd`'s `references/inspection-criteria.md` Zone 4 zero-footprint checks (running `ofidd`'s `scripts/inspect-setup.mjs` and checking the diff/commit message for leaked OFIDD artifacts, trailers, branding, or external workspace paths) before presenting the merge proposal; block on any leak.
- Never bypass branch protection or required reviews silently. Only if the sole blocker is an administrative approval/policy rule and the user explicitly chooses a host-supported elevated bypass (e.g., administrator override), disclose up front that elevated bypass can override other repository rules (such as merge queues, merge trains, or newly added protections), not approvals alone — never enable or assume elevated bypass implicitly.

### 2. Select Merge Strategy & Draft Default-Branch Commit Message
- **Default to Squash merge** when permitted by the repository so `git log` and `git blame` on the default branch land on a single clean commit following `ofidd`'s `assets/templates/commit-message.md` (or following upstream commit conventions on non-OFIDD repositories in external mode per `references/evidence-trail.md`).
- **Fallback strategies** (only when the repository disables Squash or the user explicitly chooses another allowed method — prefer **merge commit** over **rebase** when both are enabled unless branch commits already conform or the user asks for rebase): for **merge commit**, apply `ofidd`'s `commit-message.md` (using the host's native reference convention, e.g., `PR #<n>` or `MR !<n>`) or upstream commit style in external mode; for **rebase**, in standard in-repo mode confirm every branch commit landing on the default branch already conforms to `commit-message.md` before merging — if any commit does not, block the merge rather than rewriting inline, and ask explicit confirmation to rewrite/squash, push with `--force-with-lease`, and re-run `ofidd-merge` once checks and approvals pass on the new head SHA; on non-OFIDD repositories in external mode, honor the repository's documented/observed commit convention instead of blocking rebase solely for missing OFIDD trailers.
- Draft the landing commit message strictly from the actual diff, PR/MR, and verified final-`HEAD` evidence following `ofidd`'s `assets/templates/commit-message.md` (or upstream commit conventions in external mode) and commit content-restraint rules (`references/evidence-trail.md`) — never invent test output or reuse stale pre-fix results.
- Per `ofidd`'s `references/evidence-trail.md`, finalize the authoritative `Rollback:` for Squash or merge commit only when blind `git revert` is unsafe. For rebase, verify it on the branch commit introducing each risk.

### 3. Preview & Confirm Before Merging
- Show one concrete merge proposal: repository, PR/MR identifier and URL, `base ← head` with exact full head SHA, merge method, live readiness summary (CI checks, discussions, approvals, pre-review checks, auto-closing Issues if any), and the proposed landing commit message in a fenced block (or the verified branch commit list when using rebase).
- Wait for explicit user confirmation before merging. Preserve exact user edits to the commit message. If the PR/MR head SHA changes or the target base branch advances before execution, stop and re-verify readiness against the current head and base. Neither passing CI nor formal approval grants merge consent automatically.

### 4. Execute Once, Reconcile & Clean Up
- Execute **one** merge via the host CLI or API targeting the exact repository, PR/MR identifier, and approved full head SHA (for Squash or merge commit, passing multiline commit messages via structured arguments, stdin, or a temporary body file, never raw shell interpolation; in external mode prefer structured args/stdin or place temp files strictly under `<external-dir>/runtime/` and delete them afterward). Never retry a merge mutation blindly.
- Reconcile actual server state rather than trusting process exit code alone:
  - **Merged**: confirm the landed recovery record or its omission against the approved message(s), then report the PR/MR URL and verified default-branch commit SHA.
  - **Queued / merge train / auto-merge enabled**: report the pending queue or auto-merge state without submitting another merge or cancelling it.
  - **Uncertain / transport error**: query live PR/MR state first to check whether the server already completed the merge before suggesting any follow-up.
  - **Failed**: report the exact server response and distinguish causes (changed head/conflict/closed PR/MR vs. transport/rate-limit vs. permission/policy denial) without weakening checks or retrying in a loop.
- **Safe post-merge cleanup**: after confirming the merge succeeded, ensure the merged remote head branch is deleted (if applicable and not auto-deleted by the host); only when the local checkout is clean and compatible with any linked worktrees (skip and report if unrelated local edits or worktree locks exist), switch to and fast-forward the local default branch and remove the merged local branch (for Squash or rebase merges where `git branch -d` refuses, verify the local branch tip matches the merged PR/MR head SHA before force-deleting; leave it intact and report if diverged), retire expired temporary pre-code alignment drafts strictly for the merged branch/worktree (in external mode, only `<external-dir>/prep/<worktree-branch-key>/`, preserving persistent `<external-dir>/config.json`, rules, rollback checks, and concurrent branch drafts per `ofidd`'s `references/pre-code-alignment.md`), and check default-branch post-merge CI if configured.
- If out-of-scope follow-ups surface during merge verification or cleanup, offer the optional `ofidd-issue` skill (if installed) to track them separately.
