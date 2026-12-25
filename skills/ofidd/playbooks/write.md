# `write` — Write Changes Without Creating Drift

Load [Project Config & Sync](../references/project-config.md), [Pre-Code Alignment](../references/pre-code-alignment.md), [Three-Tier Information Funnel](../references/three-tier-funnel.md), [Live Code Anchors](../references/code-anchors.md), and [Evidence Trail](../references/evidence-trail.md) (plus [Issue Governance](../references/issue-governance.md) for Issues). Resolve active mode and repository governance rules dynamically per [Project Config & Sync](../references/project-config.md).

## Workflow

1. **Align Before Editing & Respect Authority Boundaries**
   - Read primary pre-code alignment materials directly (not summaries alone) and check for contradictions before editing.
   - Own implementation details autonomously. Stop and escalate to the human owner whenever scope changes, an agreed plan hits a blocker, docs conflict with code, or a required product or architecture rule is missing — never guess or invent rules.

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
   - Run applicable verification gates on final `HEAD`, capture objective proof per [Evidence Trail](../references/evidence-trail.md), and confirm the diff passes [`guard`](guard.md) before review:
     - Prefer a verification-gate skill configured for the active setup (such as `trust-gates` when enabled/configured and effective `skills["trust-gates"]` is not `"declined"` per [Project Config & Sync](../references/project-config.md)); otherwise run repository checks.
     - In external mode, enforce the zero-footprint companion boundary in [Project Config & Sync §2](../references/project-config.md#2-external-harness-mode-zero-target-repository-footprint) (never scaffold inside the target repository).
     - If no runnable verification commands are configured and effective `skills["trust-gates"]` is not `"declined"` (nor already noted/declined this session), mention `trust-gates` once (respecting `"declined"` silently).
   - When ready to open or update a PR, offer to hand off to the optional `ofidd-pr` skill if installed (skipping duplicate PR drafting here; never publish or merge without user confirmation). Otherwise draft the PR per [Evidence Trail](../references/evidence-trail.md), and prepare [`commit-message.md`](../assets/templates/commit-message.md) (or follow upstream commit conventions in external mode) only when committing directly to the default branch.
   - Keep disposable verification artifacts in the active runtime directory per [Evidence Trail](../references/evidence-trail.md#5-boundaries), and follow alignment retention and retirement per [Pre-Code Alignment](../references/pre-code-alignment.md).
