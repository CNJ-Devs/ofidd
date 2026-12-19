# `write` — Write Changes Without Creating Drift

Load [Pre-Code Alignment](../references/pre-code-alignment.md), [Three-Tier Information Funnel](../references/three-tier-funnel.md), [Live Code Anchors](../references/code-anchors.md), and [Evidence Trail](../references/evidence-trail.md) (plus [Issue Governance](../references/issue-governance.md) when filing or updating Issues).

## Workflow

1. **Align Before Editing & Respect Authority Boundaries**
   - Read primary pre-code alignment materials directly (not summaries alone) and check for contradictions before editing.
   - Own implementation details autonomously. Stop and escalate to the human owner whenever scope changes, an agreed plan hits a blocker, docs conflict with code, or a required product or architecture rule is missing — never guess or invent rules.

2. **Filter New Text Through the Three-Tier Funnel**
   - Before writing any tracked doc, comment, or docstring, apply the [Three-Tier Filter](../references/three-tier-funnel.md) (including its exemptions).

3. **Keep Structured Code Anchors Valid**
   - Follow [Live Code Anchors](../references/code-anchors.md) when adding or updating `@review-note` or `TODO(#id)` / `FIXME(#id)` markers.

4. **Sync Docs & Anchors in the Same Diff**
   - Whenever you change behavior, flags, schemas, or env contracts, or delete symbols, update or remove every affected Tier-2 inline comment, `@review-note`, and Tier-3 doc in the same diff (respecting the `TEST-LOCKED` exemption).

5. **Route Out-of-Scope Discoveries to Issues**
   - If you spot an unrelated bug or improvement mid-task, run the Pre-Issue Admission Gates in [Issue Governance](../references/issue-governance.md) and file a separate `Type × Status` Issue meeting its filing bar and template requirements.
   - Keep unrequested fixes and future-state backlog notes out of the active PR and Git-tracked files.

6. **Prepare Verification Evidence & Retire Temporary Files**
   - Run applicable deterministic verification gates on final `HEAD` (or record `N/A` when none apply), capture objective proof per [Evidence Trail](../references/evidence-trail.md) and [`pull_request_template.md`](../assets/templates/pull_request_template.md), and confirm the diff passes [`drift-guard`](drift-guard.md) before review.
   - Draft the PR using [`pull_request_template.md`](../assets/templates/pull_request_template.md) and prepare the Git commit message from [`commit-message.md`](../assets/templates/commit-message.md) for commits landing on the default branch (per [Evidence Trail](../references/evidence-trail.md)).
   - Keep disposable verification artifacts out of Git tracking. Once the derived verification gates pass and proof lands in the PR and Git history, remove expired temporary alignment copies from any local gitignored directory.
