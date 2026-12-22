Owns: Context-first reading prerequisite and shared drift-check criteria for diff checks and whole-repository audits.
Excludes: Playbook execution steps and underlying rule definitions (see the sibling docs under references/).
Recheck when: Adding, removing, or changing a shared drift-check category or pass/fail criterion — edit only if invariants are invalidated; never manufacture a text diff.

# Drift Rules

Both pre-commit/PR diff checks and whole-repository audits evaluate code, docs, and workflows against the same prerequisite and six checks. Apply each check to the artifacts in scope, and resolve exact rules and exemptions in the linked canonical reference. When an active repository governance rules entrypoint exists per [Project Config & Sync](project-config.md), follow its extensions (including any linked tracked rule docs) and explicitly declared overrides, verify relative links, and flag broken or untracked links or undeclared contradictions against core rules as blocking.

## Prerequisite: Context-First Reading

Before judging whether a comment, doc section, or config note is redundant or drifted, read its surrounding implementation, callers, typed schemas, and infra configs. Never evaluate a line in isolation.

## Shared Checks

### 1. Admission

Tracked text across docs, comments, and docstrings must pass the [Three-Tier Filter](three-tier-funnel.md), including its exemptions. Flag Tier-1 content that code or authoritative config already expresses, even when factually accurate.

### 2. Sync

When code, CLI flags, env contracts, schemas, or infra configs change, every affected Tier-2 inline comment and Tier-3 doc must be updated or removed to match, respecting the `TEST-LOCKED` exemption in [Three-Tier Information Funnel](three-tier-funnel.md).

- **Manual prose sync as an SSOT signal**: When tracked prose artifacts (e.g., checklists, workflows, or guides) drift and appear to need manual synchronization with each other, treat that need-to-sync as a Single-Owner smell rather than automatically copying text to match; evaluate converging or extracting per [Three-Tier Information Funnel](three-tier-funnel.md).
- **Non-exhaustive illustrations (lightweight guidance)**: When adding a sibling item, leave still-accurate representative examples (e.g., items introduced with `e.g.` or `such as`) untouched instead of expanding them into exhaustive inventories. Update or remove an example only when an illustrated item is deleted, renamed, or becomes stale or misleading; keep intentionally exhaustive lists, tables, indexes, and schema enums in sync. Treat unnecessary example expansion as non-blocking churn/noise guidance rather than a blocking failure, while respecting the `TEST-LOCKED` exemption.

### 3. Anchor Liveness

Structured code markers (`@review-note`, `TODO`, and `FIXME`) must conform to [Live Code Anchors](code-anchors.md), including premise checks, Issue-linked resolution states, and explicit `UNVERIFIED (offline)` reporting when the remote Issue tracker is unreachable or lacks credentials.

### 4. Git-Tracking Boundary

Tracked files must conform to the present-truth and Git-tracking boundaries in [Issue Governance](issue-governance.md), [Pre-Code Alignment](pre-code-alignment.md), and [Project Config & Sync](project-config.md), judged by document nature. Future-state backlogs belong in Issues; pre-code alignment materials, local config overrides, and temporary session or investigation artifacts (e.g., `.ofidd/config.local.json`, `.ofidd/prep/`, `.ofidd/runtime/`) stay out of Git tracking.

### 5. Evidence

When the scope includes PR descriptions, Issues, or commits landing on the default branch, verify they meet [Evidence Trail](evidence-trail.md) and the content-restraint and evidence rules in [Issue Governance](issue-governance.md). Check that Issue, PR, and default-branch commit content stays restrained and evidence is complete, source anchors follow the commit-locked format, default-branch commits follow the commit message format, and scratch artifacts stay out of Git tracking.

### 6. Single-Owner & Doc Headers

Shared agent rules, Tier-3 invariants, and sibling workflows or checklists must follow the single-owner and header rules in [Three-Tier Information Funnel](three-tier-funnel.md), including its exemptions: one canonical agent entrypoint, no duplicated Tier-3 specs or parallel rule/checklist/workflow boilerplate, and a valid doc header on every standalone Tier-3 spec doc (per the header exemptions in [Three-Tier Information Funnel](three-tier-funnel.md)).
