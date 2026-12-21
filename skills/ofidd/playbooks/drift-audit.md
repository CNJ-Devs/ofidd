# `drift-audit` — Whole-Repository Hygiene & Drift Audit

Load [Drift Rules](../references/drift-rules.md) and follow its linked canonical references for exact rules and exemptions (plus [Project Config & Sync](../references/project-config.md) when `ofidd.json` is present — applying any `extraRules.driftAudit` entries). Run on event-driven milestones (e.g., brownfield adoption, major refactors or rule changes, or pre-release).

**Default behavior: Read-only audit first.** Do not delete files or create or update Issues until the user confirms the triage table, unless cleanup execution was explicitly requested.

## Workflow

1. **Inventory & Read Context**
   - List tracked docs, agent entrypoints, normative rule/workflow/template files, source trees, and declarative infra configs in scope (plus PRs, Issues, or default-branch commits when explicitly included).
   - Scan automated tests, scripts, and CI workflows for static checks that lock documentation text (`TEST-LOCKED`), and apply **Context-First Reading** from [Drift Rules](../references/drift-rules.md). When batching large repositories, group by topic, extract an untracked directive ledger (`subject / action / condition / anchor`) per batch, and run a final cross-batch reconciliation pass so cross-domain conflicts between batches are not missed.

2. **Evaluate Against Shared Checks & Assign Actions**
   - Evaluate the inventory against the shared checks in [Drift Rules](../references/drift-rules.md), and assign each item an action:
     - `KEEP` — Compliant Tier-2 or Tier-3 content (summarize unchanged items briefly).
     - `KEEP [TEST-LOCKED]` — Text asserted by automated tests, left unchanged until paired with a test update.
     - `DEDUP` — Duplicated rules or agent entrypoints; consolidate into the single canonical owner and replace extras with links (or a one-line pointer or symlink for host-required aliases).
     - `DISTILL` — Tracked alignment materials, shadow specs, or temporary artifacts with surviving active invariants; extract those invariants into Tier-2 or Tier-3, then remove the file from Git tracking.
     - `MIGRATE [Tier 2]` — Implementation-coupled details inside standalone docs; move beside the relevant code or config line as a Tier-2 inline comment.
     - `ADD / TIGHTEN` — Missing, drifted, or conflicting Tier-2 comments, Tier-3 docs, normative rules, or doc headers.
     - `RESOLVE` — `@review-note` and `TODO(#id)` / `FIXME(#id)` markers resolved per [Live Code Anchors](../references/code-anchors.md) (including the Four-State Liveness Resolution Matrix).
     - `MIGRATE TO ISSUE` — Tracked future-state backlogs or unresolvable `TODO` / `FIXME` markers worth tracking; run the Pre-Issue Admission Gates first, create the Issue (using or offering the optional `ofidd-issue` skill if installed), then remove the tracked backlog item from Git tracking, or link the code marker as `TODO(#id)` / `FIXME(#id)` (deleting the marker only when no local peg is needed).
     - `DELETE` — Tier-1 noise, empty placeholders, or obsolete text with no surviving invariants to preserve.

3. **Output Triage Table & Confirm**
   - Summarize unchanged `KEEP` items briefly, and list every actionable finding in one table using commit-locked anchors per [Evidence Trail](../references/evidence-trail.md):

   ```markdown
   | Action | Check | Anchor | Finding | Proposed Change |
   | :--- | :--- | :--- | :--- | :--- |
   | <action> | <check> | `<sha>:path#<target>` | What drifted or violated IDD | Exact edit or Issue action |
   ```

   - Wait for user confirmation before executing cleanup, unless cleanup execution was explicitly requested.

4. **Post-Cleanup Verification**
   - After applying approved cleanups, re-check the shared checks from [Drift Rules](../references/drift-rules.md) (including relative links and inbound references), and run the repository's own verification checks (e.g., typecheck, lint, test, build).
   - Once cleanup checks pass and changes are ready to publish, offer the optional `ofidd-pr` skill (if installed) as the next step — never push or open a PR unprompted.
