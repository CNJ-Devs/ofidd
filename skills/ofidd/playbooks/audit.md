# `audit` — Whole-Repository Hygiene & Governance Audit

Load [Project Config & Sync](../harness/project-config.md), [Inspection Criteria](../references/inspection-criteria.md), and [Evidence Trail](../references/evidence-trail.md) (plus [External Mode Adaptations](../harness/external-mode.md) whenever operating in external mode on a non-OFIDD repository), resolving active mode, repository governance rules, and any optional local rules overlays dynamically per [Project Config & Sync](../harness/project-config.md). Run on event-driven milestones (e.g., brownfield adoption, major refactors or rule changes, or pre-release).

**Default behavior: Read-only audit first.** Do not delete files or create or update Issues until the user confirms the triage table, unless cleanup execution was explicitly requested.

## Workflow

1. **Inventory & Read Context**
   - Validate active repository governance rules and any fail-closed local rules overlays per [Inspection Criteria](../references/inspection-criteria.md) and [Project Config & Sync](../harness/project-config.md#7-repository-governance-rules): if discovery fails (including external sandbox read denial, while non-blocking absence or global local-overlay sandbox degradation skips cleanly) or the active rules fail closed, stop before evaluating the rest of the repository against untrusted rules, and report only the invalid governance-rule findings to fix first (via confirmed cleanup when repairing them is in scope, or via a separate Issue/PR) before re-running the audit.
   - List tracked docs, agent entrypoints, repository rules, templates, source trees, and declarative infra configs in scope (plus PRs, Issues, or default-branch commits when explicitly included), identically across storage modes; in external mode, also run Zone 4 zero-footprint verification ([`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1) and honor Zone 3 and upstream adaptations per [External Mode Adaptations](../harness/external-mode.md) alongside canonical-reference exemptions.
   - Scan automated tests, scripts, and CI workflows for static checks that lock documentation text (`TEST-LOCKED`), and apply **Context-First Reading** for full-scope inspections from [Inspection Criteria](../references/inspection-criteria.md#prerequisite-context-first-reading): inspect small repositories in one lightweight pass; on large multi-domain repositories, run read-only bounded domain batches anchored by shared cross-cutting roots followed by the cross-domain synthesis pass.

2. **Evaluate Against Shared Checks & Assign Actions**
   - After step 1 validates governance rules, run [`check-hygiene.mjs`](../scripts/check-hygiene.mjs) with `--repo . --scope repo` for all registered checks. Pass `--entrypoint <path>` for a non-default entrypoint, `--offline` when offline, and the active setup mode flags (including `--external` with any `--external-dir <dir>` and `--remote <name>` overrides in external mode).
   - For step 3, record exit `2`, status `error`, or malformed output as `high`. Prioritize each `block` finding as `high` or `medium` by impact. Verify `UNVERIFIED (offline)` anchors live when possible per [Live Code Anchors](../references/code-anchors.md), following [`write`](write.md) step 3 for external tracker reads and approved cleanup writes. Assign remaining `warn` and `unverified` findings `low` priority.
   - Complete the semantic review of the full inventory against [Inspection Criteria](../references/inspection-criteria.md) (applying [External Mode Adaptations](../harness/external-mode.md) on non-OFIDD repositories in external mode), and assign each item an action:
     - `KEEP` — Compliant Tier-2 or Tier-3 content (summarize unchanged items briefly).
     - `KEEP [TEST-LOCKED]` — Text asserted by automated tests, left unchanged until paired with a test update.
     - `DEDUP` — Duplicated rules, agent entrypoints, or parallel Tier-3 specs, runbooks, or checklists; consolidate into the single canonical owner (or extract only the shared core while keeping genuine local deltas) and replace extras with links (or a one-line pointer or symlink for host-required aliases).
     - `DISTILL` — Tracked alignment materials, shadow specs, or temporary artifacts with surviving active invariants; extract those invariants into Tier-2 or Tier-3, then remove the file from Git tracking.
     - `MIGRATE [Tier 2]` — Implementation-coupled details inside standalone docs; move beside the relevant code or config line as a Tier-2 inline comment.
     - `ADD / TIGHTEN` — Missing, drifted, or conflicting Tier-2 comments, Tier-3 docs, normative rules, or doc headers.
     - `RESOLVE` — `@review-note` and `TODO(<issue-ref>)` / `FIXME(<issue-ref>)` markers resolved per [Live Code Anchors](../references/code-anchors.md) (including the Four-State Liveness Resolution Matrix).
     - `MIGRATE TO ISSUE` — Tracked future-state backlogs or unresolvable `TODO` / `FIXME` markers worth tracking; run the Pre-Issue Admission Gates first, create the Issue (using or offering the optional `ofidd-issue` skill if installed), then remove the tracked backlog item from Git tracking, or link the code marker as `TODO(<issue-ref>)` / `FIXME(<issue-ref>)` (deleting the marker only when no local peg is needed).
     - `DELETE` — Tier-1 noise, empty placeholders, or obsolete text with no surviving invariants to preserve.
     - `EXEMPT` — Verified non-owned code, test fixtures, or runtime/prompt assets caught by content hygiene checks (in-repo only); propose minimal repository-relative exemptions in `.ofidd/config.json` per [Project Config & Sync §11](../harness/project-config.md#11-hygiene-scope--exemptions).

3. **Output Triage Table & Confirm**
   - Summarize unchanged `KEEP` items briefly, and consolidate and deduplicate all actionable findings (within-batch and cross-domain) into one read-only triage table ordered `high → medium → low` using commit-locked anchors per [Evidence Trail](../references/evidence-trail.md); once emitted, remove this inspection's temporary batch summaries (including any sandbox fallback copy per [Project Config & Sync](../harness/project-config.md)). Do **not** use change-gate `block` / `warn` verdicts on read-only triage rows (reserve pre-evaluation halts strictly for invalid governance rules in step 1):
     - `high` — Fail-closed check failures per [Inspection Criteria](../references/inspection-criteria.md) and high-impact **Rule Violations** (safety, security, or compatibility red lines, hard contradictions, materially misleading behavioral contracts, and external-mode Zone 4 zero-footprint leaks per [External Mode Adaptations](../harness/external-mode.md#1-four-zone-inspection-scope) — explicitly note that fail-closed check failures and Zone 4 leaks require mandatory remediation before handoff).
     - `medium` — All other **Rule Violations**.
     - `low` — **Advisory Observations** and minor optional cleanups.

   ```markdown
   | Priority | Action | Check | Anchor | Finding | Proposed Change |
   | :--- | :--- | :--- | :--- | :--- | :--- |
   | high / medium / low | <action> | <check> | `<sha>:path#<target>` | What drifted or violated IDD | Exact edit or Issue action |
   ```

   - Wait for user confirmation before executing cleanup, unless cleanup execution was explicitly requested; edits to `.ofidd/config.json` or other tracked governance enforcement inputs always require explicit per-change owner confirmation per [Project Config & Sync §§9–10](../harness/project-config.md#10-per-stage-execution-authorization--circuit-breakers) even when general cleanup execution was requested.

4. **Post-Cleanup Verification**
   - After applying approved cleanups, rerun `check-hygiene.mjs` as in step 2, repeat the semantic checks from [Inspection Criteria](../references/inspection-criteria.md) (including cross-domain relative links and inbound references), and run the repository's own verification checks (e.g., typecheck, lint, test, build).
   - Once cleanup checks pass and changes are ready to publish, offer the optional `ofidd-pr` skill (if installed) as the next step — never push or open a PR unprompted.
