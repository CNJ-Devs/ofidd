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

> **Prerequisite**: Load the `ofidd` skill as the canonical rule and template source — specifically `references/evidence-trail.md`, `references/issue-governance.md`, `references/inspection-criteria.md`, `harness/project-config.md` (resolving repository governance rules, optional local overlays, rollback check, and change tiering policy), `harness/external-mode.md` (when operating in external mode on a non-OFIDD repository), `references/pre-code-alignment.md`, `playbooks/write.md` step 6 (local preview), and `assets/templates/commit-message.md`. Do not restate canonical commit formats or evidence rules here.

## Workflow

### 1. Identify Exact PR/MR & Verify Live Readiness
- Carry explicit target repository (canonical `repoId`) and PR/MR identifier throughout, resolving active mode dynamically per `ofidd`'s `harness/project-config.md`; never infer a target from an unrelated checkout or assume another session's PR/MR.
- Query live PR/MR state from the remote Git host before drafting: state (`OPEN`, non-draft), exact full head SHA, base branch (and its current tip SHA), mergeability/conflicts, required CI checks, unresolved review discussions, required formal approvals, linked auto-closing Issues, enabled repository merge methods, and the PR/MR diff. For configured external Issue keys, check closure claims against `references/evidence-trail.md` independently of the host's auto-closing list. Merge consent alone never authorizes separate tracker writes.
- Verify before archival that the PR/MR description accurately and restrainedly reflects the final diff, and records any required recovery proposal, verification evidence, and completed pre-review checks covering the current changes (per `ofidd`'s `references/evidence-trail.md` — on non-OFIDD repositories in external mode, apply `harness/external-mode.md` to verify substantive accuracy and proof under the repository's own PR/MR template rather than demanding OFIDD-specific section headings), blocking if the description misrepresents or bloats the diff, or if required evidence is missing, clearly predates the latest edits, or cites a conflicting head SHA.
- Fail closed on missing or incomplete evidence: API errors, pending/failing required checks, unresolved discussions, merge conflicts, or truncated paginated thread lists block execution — never assume unread threads are resolved or skipped checks passed.
- In external mode, run `ofidd`'s `scripts/inspect-setup.mjs` and verify the PR/MR diff and drafted landing commit message against `ofidd`'s `harness/external-mode.md` Zone 4 zero-footprint checks before presenting the merge proposal; block on any leak.
- Never bypass branch protection or required reviews silently. Only if the sole blocker is an administrative approval/policy rule and the user explicitly chooses a host-supported elevated bypass (e.g., administrator override), disclose up front that elevated bypass can override other repository rules (such as merge queues, merge trains, or newly added protections), not approvals alone — never enable or assume elevated bypass implicitly.

### 2. Select Merge Strategy & Draft Default-Branch Commit Message
- **Default to Squash merge** when permitted by the repository so `git log` and `git blame` on the default branch land on a single clean commit following `ofidd`'s `assets/templates/commit-message.md` (or following upstream commit conventions on non-OFIDD repositories in external mode per `harness/external-mode.md`).
- **Fallback strategies** (only when Squash is disabled or the user chooses another allowed method; prefer **merge commit** over **rebase** unless branch commits already conform or the user asks for rebase):
  - **Merge commit**: Apply `ofidd`'s `commit-message.md` (`PR #<n>` / `MR !<n>`) or upstream commit style in external mode (`harness/external-mode.md`).
  - **Rebase (in-repo)**: Confirm every landing commit conforms to `commit-message.md`; otherwise block, ask confirmation to rewrite/squash and push with `--force-with-lease`, and re-run `ofidd-merge` after checks/approvals pass on the new head SHA.
  - **Rebase (external)**: Judge branch commits against the repository's documented or observed commit convention.
- Draft the landing commit message strictly from the actual diff, PR/MR, and verified final-`HEAD` evidence following `ofidd`'s `assets/templates/commit-message.md` (or upstream commit conventions in external mode per `harness/external-mode.md`) and commit content-restraint rules (`references/evidence-trail.md`) — never invent test output or reuse stale pre-fix results.
- Per `ofidd`'s `references/evidence-trail.md`, finalize the authoritative `Rollback:` for Squash or merge commit only when blind `git revert` is unsafe. For rebase, verify it on the branch commit introducing each risk.

### 3. Preview & Confirm Before Merging
- Lead the local merge preview with the mechanical blast radius, computed Change Tier, and matched signals from the local preview procedure in `ofidd`’s `playbooks/write.md` step 6.
- Show one concrete merge proposal: repository, PR/MR identifier and URL, `base ← head` with exact full head SHA, merge method, live readiness summary (CI checks, discussions, approvals, pre-review checks, auto-closing Issues if any), and the proposed landing commit message in a fenced block (or the verified branch commit list when using rebase).
- Wait for explicit user confirmation before merging. Preserve exact user edits to the commit message. If the PR/MR head SHA changes or the target base branch advances before execution, stop and re-verify readiness against the current head and base. Neither passing CI nor formal approval grants merge consent automatically.

### 4. Execute Once, Reconcile & Clean Up
- Execute **one** merge via the host CLI or API targeting the exact repository, PR/MR identifier, and approved full head SHA (passing multiline commit messages via structured arguments, stdin, or a temp body file — never raw shell interpolation; place any temp file in the active runtime directory per `ofidd`'s `harness/project-config.md` and `references/evidence-trail.md` §5 and delete afterward). Never retry a merge mutation blindly.
- Reconcile actual server state rather than trusting process exit code alone:
  - **Merged**: confirm the landed recovery record or its omission against the approved message(s), then report the PR/MR URL, verified default-branch commit SHA, and any resolved Issues that still need closing or a recorded PR/MR link on their owning service per `ofidd`'s `references/issue-governance.md` (requiring separate confirmation before tracker writes, e.g., via `ofidd-issue`).
  - **Queued / merge train / auto-merge enabled**: report the pending queue or auto-merge state without submitting another merge or cancelling it.
  - **Uncertain / transport error**: query live PR/MR state first to check whether the server already completed the merge before suggesting any follow-up.
  - **Failed**: report the exact server response and distinguish causes (changed head/conflict/closed PR/MR vs. transport/rate-limit vs. permission/policy denial) without weakening checks or retrying in a loop.
- **Safe post-merge cleanup**: After confirming the merge succeeded:
  - Delete the merged remote head branch if applicable and not auto-deleted by the host.
  - Only when the local checkout is clean and compatible with linked worktrees (skip and report if unrelated edits or locks exist), switch to and fast-forward the default branch and remove the merged local branch (for Squash/rebase where `git branch -d` refuses, verify local tip matches the merged head SHA before force-deleting; leave intact if diverged).
  - Retire expired temporary pre-code alignment drafts and clean up any unpromoted disposable per-change verification artifacts strictly for the merged worktree per `ofidd`'s `references/pre-code-alignment.md`, `references/evidence-trail.md` §5, and `harness/project-config.md`, and check default-branch post-merge CI if configured.
- If out-of-scope follow-ups surface during merge verification or cleanup, offer the optional `ofidd-issue` skill (if installed) to track them separately.
