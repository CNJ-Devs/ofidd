# `audit` — Whole-Repository Hygiene & Governance Audit

Load [Project Config & Sync](../references/project-config.md) and [Inspection Criteria](../references/inspection-criteria.md), and follow their linked canonical references for exact rules and exemptions. Resolve in-repo vs. external mode dynamically per [Project Config & Sync](../references/project-config.md) (applying any active repository governance rules and handling automatic external dormancy or sandbox fallback). Run on event-driven milestones (e.g., brownfield adoption, major refactors or rule changes, or pre-release).

**Default behavior: Read-only audit first.** Do not delete files or create or update Issues until the user confirms the triage table, unless cleanup execution was explicitly requested.

## Workflow

1. **Inventory & Read Context**
   - Validate active repository governance rules per [Inspection Criteria](../references/inspection-criteria.md): if discovery fails (including external sandbox read denial) or the active governance rules fail closed, stop before evaluating the rest of the repository against untrusted rules, and report only the invalid governance-rule findings to fix first (via confirmed cleanup when repairing them is in scope, or via a separate Issue/PR) before re-running the audit.
   - List tracked docs, agent entrypoints, repository rules, templates, source trees, and declarative infra configs in scope (plus PRs, Issues, or default-branch commits when explicitly included). In external mode on a non-OFIDD repository, default to Zone 4 zero-footprint verification (running [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1) plus any area explicitly scoped by the user — never demanding `.ofidd/`, `AGENTS.md` pointers, templates, 3-line doc headers, agent-entrypoint consolidation, or uninvited upstream doc/backlog/TODO rewrites per [Inspection Criteria](../references/inspection-criteria.md).
   - Scan automated tests, scripts, and CI workflows for static checks that lock documentation text (`TEST-LOCKED`), and apply **Context-First Reading** from [Inspection Criteria](../references/inspection-criteria.md). When auditing a large repository in batches, run a cross-batch check for rule conflicts spanning batches so domain boundaries do not hide contradictions.

2. **Evaluate Against Shared Checks & Assign Actions**
   - Evaluate the inventory against the shared checks in [Inspection Criteria](../references/inspection-criteria.md), and assign each item an action:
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
   - After applying approved cleanups, re-check the shared checks from [Inspection Criteria](../references/inspection-criteria.md) (including relative links and inbound references), and run the repository's own verification checks (e.g., typecheck, lint, test, build).
   - Once cleanup checks pass and changes are ready to publish, offer the optional `ofidd-pr` skill (if installed) as the next step — never push or open a PR unprompted.
