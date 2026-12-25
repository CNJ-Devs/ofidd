# `write` — Write Changes Without Creating Drift

Load [Project Config & Sync](../references/project-config.md), [Pre-Code Alignment](../references/pre-code-alignment.md), [Three-Tier Information Funnel](../references/three-tier-funnel.md), [Live Code Anchors](../references/code-anchors.md), and [Evidence Trail](../references/evidence-trail.md) (plus [Issue Governance](../references/issue-governance.md) when filing or updating Issues). Resolve in-repo vs. external mode dynamically per [Project Config & Sync](../references/project-config.md) (applying any active repository governance rules, handling automatic external dormancy or sandbox fallback, and honoring non-OFIDD upstream conventions in external mode).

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
   - Run [`run-rollback-check.mjs`](../scripts/run-rollback-check.mjs) on the change (`--base <ref> --head <ref>` for committed PR/MR scope, `--base <ref>` alone for committed changes plus tracked local edits, or no refs for local edits; pass `--entrypoint <path>` when not using `AGENTS.md`, and pass `--external` / `--external-dir <dir>` / `--remote <name>` when using explicit external overrides). Follow [Evidence Trail](../references/evidence-trail.md#rollback-and-recovery) for semantic review, the recovery proposal, and pre-merge verification.
   - Run applicable verification gates on final `HEAD`: in **in-repo mode**, prefer a verification-gate skill configured for this repository (such as `trust-gates` when initialized/enabled here and not `"declined"`, otherwise running repository check commands; if no runnable verification commands are configured and effective `skills["trust-gates"]` per [Project Config & Sync](../references/project-config.md) is not `"declined"` and it has not already been noted or declined in this session, mention `trust-gates` once); in **external mode**, never scaffold or initialize `trust-gates` inside the target repository — prefer repository-native checks or invoke a globally installed `trust-gates` runner externally per [`init`](init.md) step 6, respecting external `"trust-gates": "declined"` silently. Capture objective proof per [Evidence Trail](../references/evidence-trail.md), and confirm the diff passes [`guard`](guard.md) before review.
   - When ready to open or update a PR, offer to hand off to the optional `ofidd-pr` skill if installed (skipping duplicate PR drafting here; never publish or merge without user confirmation). Otherwise draft the PR per [Evidence Trail](../references/evidence-trail.md), and prepare [`commit-message.md`](../assets/templates/commit-message.md) (or follow upstream commit conventions in external mode) only when committing directly to the default branch.
   - Keep disposable verification artifacts out of Git tracking (and outside the target repository in external mode), and follow alignment retention and post-landing retirement (including pre-handoff deletion for any approved in-repo temp fallback) per [Pre-Code Alignment](../references/pre-code-alignment.md).
