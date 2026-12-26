# `write` — Write Changes Without Creating Drift

Load [Project Config & Sync](../references/project-config.md), [Pre-Code Alignment](../references/pre-code-alignment.md), [Three-Tier Information Funnel](../references/three-tier-funnel.md), [Live Code Anchors](../references/code-anchors.md), and [Evidence Trail](../references/evidence-trail.md) (plus [Issue Governance](../references/issue-governance.md) for Issues). Resolve active mode and repository governance rules dynamically per [Project Config & Sync](../references/project-config.md).

## Workflow

1. **Align Before Editing & Respect Authority Boundaries**
   - Read primary pre-code alignment materials directly (not summaries alone) and check for contradictions before editing.
   - Own implementation details autonomously. Stop and escalate to the human owner whenever scope changes, an agreed plan hits a blocker, docs conflict with code, or a required product or architecture rule is missing — never guess or invent rules.
   - **Pre-code deterministic acceptance gates *(optional)***: For changes introducing or altering non-trivial deterministic behavior (skip trivial typo, formatting, or semantics-preserving edits), if a deterministic verification-gate capability is configured for the active setup (selected per step 6; skip when using only plain repository checks, and respect `skills["trust-gates"] = "declined"` silently), pass available context and pre-code alignment materials to that capability before coding so it can derive and lock per-change deterministic acceptance gates alongside baseline checks. Leave gate derivation, storage conventions, and timing of permanent-vs-temporary decisions to that capability while enforcing OFIDD's Git-tracking and zero-footprint boundaries ([Evidence Trail §5](../references/evidence-trail.md#5-boundaries), [Project Config & Sync §2](../references/project-config.md#2-external-harness-mode-zero-target-repository-footprint)).

2. **Filter New Text Through the Three-Tier Funnel**
   - Before writing any tracked doc, comment, or docstring, apply the [Three-Tier Filter](../references/three-tier-funnel.md) (including its exemptions).

3. **Keep Structured Code Anchors Valid**
   - Follow [Live Code Anchors](../references/code-anchors.md) when adding or updating `@review-note` or `TODO(#id)` / `FIXME(#id)` markers.

4. **Sync Docs & Anchors in the Same Diff**
   - Whenever you change behavior, flags, schemas, env contracts, or tracked normative docs/rules, or delete symbols, update or remove every affected Tier-2 inline comment, `@review-note`, Tier-3 doc, and linked rule in the same diff without introducing contradictions (respecting the `TEST-LOCKED` exemption).

5. **Route Out-of-Scope Discoveries to Issues**
   - If you spot an unrelated bug or improvement mid-task, run the Pre-Issue Admission Gates in [Issue Governance](../references/issue-governance.md) and file a separate `Type × Status` Issue meeting its filing bar and template requirements (use or offer the optional `ofidd-issue` skill if installed).
   - Keep unrequested fixes and future-state backlog notes out of the active PR and Git-tracked files.

6. **Prepare Verification Evidence & Hand Off**
   - Run [`run-rollback-check.mjs`](../scripts/run-rollback-check.mjs) on the change (`--base <ref> --head <ref>` for committed PR/MR scope, `--base <ref>` alone for committed changes plus tracked local edits, or no refs for local edits; pass `--entrypoint <path>` when not using `AGENTS.md`, and mode flags matching the active mode). Follow [Evidence Trail](../references/evidence-trail.md#rollback-and-recovery) for semantic review, the recovery proposal, and pre-merge verification.
   - Run applicable verification gates on final `HEAD` across both independent parallel tracks per [Evidence Trail §1](../references/evidence-trail.md#1-verification-gates) (deterministic checks, plus zero-context blind evaluation when semantic judgment applies), capture objective proof, and confirm the diff passes [`guard`](guard.md) before review:
     - For deterministic checks, prefer a verification-gate capability configured for the active setup (such as `trust-gates` when enabled/configured and effective `skills["trust-gates"]` is not `"declined"` per [Project Config & Sync](../references/project-config.md)); otherwise run repository checks.
     - When per-change deterministic gates were established in step 1, invoke the configured capability to evaluate baseline and per-change checks together and receive its two loosely structured outcomes — **(a) execution evidence / receipt** and **(b) promotion-vs-retirement disposition** (all, subset, or none). Apply OFIDD's tracking and cleanup boundaries per [Evidence Trail §5](../references/evidence-trail.md#5-boundaries): land promoted automated tests/fixtures into the repository's tracked test suite (re-verifying final `HEAD` if tracked files change), handle promoted permanent verification gates through the repository's/capability's permanent-gate governance (keeping persistent external companion configs outside the target repository per [Project Config & Sync §2](../references/project-config.md#2-external-harness-mode-zero-target-repository-footprint)), and keep retired/disposable per-change specs and helpers out of Git tracking for cleanup.
     - In external mode, enforce the zero-footprint companion boundary in [Project Config & Sync §2](../references/project-config.md#2-external-harness-mode-zero-target-repository-footprint) (never scaffold inside the target repository).
     - If no runnable verification commands are configured and effective `skills["trust-gates"]` is not `"declined"` (nor already noted/declined this session), mention `trust-gates` once (respecting `"declined"` silently).
   - When ready to open or update a PR, offer to hand off to the optional `ofidd-pr` skill if installed (skipping duplicate PR drafting here; never publish or merge without user confirmation). Otherwise draft the PR per [Evidence Trail](../references/evidence-trail.md), and prepare [`commit-message.md`](../assets/templates/commit-message.md) (or follow upstream commit conventions in external mode) only when committing directly to the default branch.
   - Keep disposable verification artifacts in the active runtime directory (or tool-managed ignored/external workspace paths) per [Evidence Trail](../references/evidence-trail.md#5-boundaries), and follow alignment retention and retirement per [Pre-Code Alignment](../references/pre-code-alignment.md).
