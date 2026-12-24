Owns: Context-first reading prerequisite and shared inspection criteria (including rule-consistency checks) for diff checks and whole-repository audits.
Excludes: Playbook execution steps and underlying rule definitions (see the sibling docs under references/).
Recheck when: Adding, removing, or changing a shared inspection-check category or pass/fail criterion — edit only if invariants are invalidated; never manufacture a text diff.

# Inspection Criteria

Both pre-commit/PR diff checks and whole-repository audits evaluate code, docs, and workflows against the prerequisite and shared checks below. Apply each check to the artifacts in scope, and resolve exact rules and exemptions in the linked canonical reference. Resolve repository governance rules per [Project Config & Sync](project-config.md): if neither `rulesFile` is declared nor `.ofidd/rules.md` exists, skip cleanly; if discovery fails or an active governance entrypoint or its linked rule docs contain a broken or untracked link, an undeclared contradiction against core rules, or a demonstrable internal contradiction within the active governance ruleset (after resolving explicit precedence or exemptions), fail closed (invalid governance rules) — fix in the active PR only if introduced there or repairing those rules is its explicit scope; if pre-existing and unrelated, stop and fix separately via an Issue/PR before re-running. Otherwise follow the active entrypoint's extensions (including linked tracked rule docs) and explicitly declared overrides.

## Prerequisite: Context-First Reading

Before judging whether a comment, doc section, or config note is redundant or drifted — or whether a code or config change leaves docs stale — read its surrounding implementation, callers, typed schemas, infra configs, and affected docs. Never evaluate a line or diff hunk in isolation.

When a diff touches tracked normative docs or rules (e.g., agent entrypoints, repository rules, Tier-3 policy or invariant docs, or operational runbooks — not ordinary code, schema, or config changes, whose doc sync is handled by Check 2):
- **Intra-file**: Read compact modified normative docs in full; for oversized brownfield docs (e.g., >~400 lines), read the touched sections alongside definitions, exceptions, and lifecycle transitions.
- **Cross-file**: In diff checks, follow explicit outbound links and inbound references (searching for the modified filename or anchor) rather than sweeping whole directories, and do not rely on doc headers as a complete cross-file index. Exhaustive cross-domain sweeps belong to whole-repository audits.
- **Diff scope**: In diff checks, `block` only rule conflicts introduced or modified by hunks in the active diff (invalid repository governance rules or failed governance discovery always fail closed per above); report other pre-existing unrelated conflicts as `warn` or route them to a separate Issue per Scope Isolation ([Issue Governance](issue-governance.md)).

## Shared Checks

### 1. Admission

Tracked text across docs, comments, and docstrings must pass the [Three-Tier Filter](three-tier-funnel.md), including its exemptions. Flag Tier-1 content that code or authoritative config already expresses, even when factually accurate.

### 2. Sync

Keep code, CLI flags, env contracts, schemas, templates, scripts, and infra configs in sync with every Tier-2 inline comment and Tier-3 doc that describes them: when either side changes, update or remove the affected prose (or fix inaccurate prose claims against the actual implementation), respecting the `TEST-LOCKED` exemption in [Three-Tier Information Funnel](three-tier-funnel.md).

- **Manual prose sync as an SSOT signal**: When tracked prose artifacts (e.g., checklists, workflows, or guides) drift and appear to need manual synchronization with each other, treat that need-to-sync as a Single-Owner smell rather than automatically copying text to match; evaluate converging or extracting per [Three-Tier Information Funnel](three-tier-funnel.md).
- **Non-exhaustive illustrations (lightweight guidance)**: When adding a sibling item, leave still-accurate representative examples (e.g., items introduced with `e.g.` or `such as`) untouched instead of expanding them into exhaustive inventories. Update or remove an example only when an illustrated item is deleted, renamed, or becomes stale or misleading; keep intentionally exhaustive lists, tables, indexes, and schema enums in sync. Treat unnecessary example expansion as non-blocking churn/noise guidance rather than a blocking failure, while respecting the `TEST-LOCKED` exemption.

### 3. Anchor Liveness

Structured code markers (`@review-note`, `TODO`, and `FIXME`) must conform to [Live Code Anchors](code-anchors.md), including premise checks, Issue-linked resolution states, and explicit `UNVERIFIED (offline)` reporting when the remote Issue tracker is unreachable or lacks credentials.

### 4. Git-Tracking Boundary

Tracked files must conform to the present-truth and Git-tracking boundaries in [Issue Governance](issue-governance.md), [Pre-Code Alignment](pre-code-alignment.md), and [Project Config & Sync](project-config.md), judged by document nature. Future-state backlogs belong in Issues; pre-code alignment materials, local config overrides, and temporary session or investigation artifacts (e.g., `.ofidd/config.local.json`, `.ofidd/prep/`, `.ofidd/runtime/`) stay out of Git tracking.

### 5. Evidence

When the scope includes PR descriptions, Issues, or commits landing on the default branch, verify they meet [Evidence Trail](evidence-trail.md) and the content-restraint and evidence rules in [Issue Governance](issue-governance.md). Check that Issue, PR, and default-branch commit content stays restrained and evidence is complete, source anchors follow the commit-locked format, default-branch commits follow the commit message format, and scratch artifacts stay out of Git tracking.

Whenever a deterministic rollback check runs (including local diffs), block check errors or malformed results. When a PR/MR is in scope, apply the [semantic review, proposal, and recovery verification](evidence-trail.md#rollback-and-recovery), blocking missing or empty PR/MR declarations when triggered and unused stubs or `git revert` boilerplate when untriggered. When default-branch commits are in scope, verify each commit includes or omits `Rollback:` per the [authoritative recovery record](evidence-trail.md#authoritative-recovery-record).

### 6. Single-Owner & Doc Headers

Shared agent rules, Tier-3 invariants, and sibling workflows or checklists must follow the single-owner and header rules in [Three-Tier Information Funnel](three-tier-funnel.md), including its exemptions: one canonical agent entrypoint, no duplicated Tier-3 specs or parallel rule/checklist/workflow boilerplate, and a valid doc header on every standalone Tier-3 spec doc (per the header exemptions in [Three-Tier Information Funnel](three-tier-funnel.md)).

### 7. Rule Consistency

Tracked normative docs and rules in scope must be behaviorally self-consistent intra-file and across related normative docs.

- **`block`**: Flag only demonstrable incompatible obligations, conflicting permissions under the same conditions, or an exception/safety guard silently swallowed by a broader rule or shortcut — always citing both conflicting anchors and a concrete execution scenario after resolving explicit precedence or exemptions (including explicitly declared overrides per [Project Config & Sync](project-config.md)).
- **`warn`**: Flag unresolved directional or interpretive tensions that do not rise to a hard contradiction; ignore stylistic differences, complementary/disjoint rules, and agreed precedence or exemption hierarchies.
- **Strict routing**: Route prose-vs-code, schema, template, or script drift to **Check 2 (Sync)**, and route consistent copies or conflicts caused by duplicated rules to **Check 6 (Single-Owner & Doc Headers)**.
- **Resolution**: Fix genuine conflicts in their single canonical owner (never by duplicating reconciliation prose across files), or escalate to the human owner when intended precedence is genuinely ambiguous (see [Pre-Code Alignment](pre-code-alignment.md)).
