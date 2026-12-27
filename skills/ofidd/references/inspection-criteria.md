Owns: Evaluation integrity prerequisites, context-first reading prerequisite, shared inspection criteria (including rule-consistency checks), and caller-neutral finding classification across inspection scopes.
Excludes: Caller-specific execution or disposition, concrete repository-setup or check-discovery mechanics, and underlying rule definitions (see the sibling docs under references/).
Recheck when: Adding, removing, or changing a shared inspection-check category, evaluation-integrity prerequisite, finding-classification rule, or pass/fail criterion — edit only if invariants are invalidated; never manufacture a text diff.

# Inspection Criteria

Evaluate code, configs, and docs in scope against the prerequisites and shared checks below, resolving exact rules and exemptions in the linked canonical reference.

## Prerequisite: Evaluation Integrity (Fail-Closed)

Valid inspection requires trustworthy governance rules and working deterministic checks before findings are classified:
- **Repository governance rules**: When no repository-specific governance rules exist, apply the core rules directly. When active repository governance rules are supplied, validate them before evaluating the rest of the scope: failed discovery, broken or invalid rule links, undeclared contradictions against core rules, or demonstrable internal contradictions fail closed ahead of finding classification; otherwise apply the repository's extensions and explicitly declared overrides.
- **Deterministic check execution**: Execution errors or malformed outputs from a deterministic check fail closed rather than entering finding classification, downgrading, or producing a partial pass.

## Prerequisite: Context-First Reading

Before judging whether a comment, doc section, or config note is redundant or drifted — or whether a code or config change leaves docs stale — read its surrounding implementation, callers, typed schemas, infra configs, and affected docs. Never evaluate a line or diff hunk in isolation.

When inspecting a bounded change (e.g., a diff or PR) that touches tracked normative docs or rules (e.g., agent entrypoints, repository rules, Tier-3 policy or invariant docs, or operational runbooks — not ordinary code, schema, or config changes, whose doc sync is handled by Check 2):
- **Intra-file**: Read compact modified normative docs in full; for oversized brownfield docs (e.g., >~400 lines), read the touched sections alongside definitions, exceptions, and lifecycle transitions.
- **Cross-file**: Follow explicit outbound links and inbound references (searching for the modified filename or anchor) rather than sweeping whole directories, and do not rely on doc headers as a complete cross-file index (full-corpus cross-domain sweeps apply to full-scope inspections).

When running a full-scope inspection:
- **Small repositories stay single-pass**: When the in-scope surface fits comfortably in one reliable reading pass, inspect it directly in a single pass with no unnecessary batching or intermediate summary overhead.
- **Bounded domain partitioning (large repositories)**: When the in-scope surface exceeds a single reliable reading pass (and only after validating active repository governance rules fail-closed per above), read shared cross-cutting roots up front — canonical agent entrypoint, active governance rules, top-level docs, shared contracts/configs, and repo-wide `TEST-LOCKED` checks — then partition the remaining surface into cohesive bounded batches by logical domain, service, package, or layer, keeping tightly coupled docs, configs, and surrounding source together rather than slicing docs in isolation.
- **Ephemeral per-batch summaries (zero pollution)**: Extract compact claim and ownership summaries per batch (owned invariants/contracts, doc headers, normative obligations/permissions/exemptions, cross-domain links/anchors, and candidate `TEST-LOCKED` patterns) — **no persistent external index, database, or CI scheduler is required**. Prefer keeping batch summaries in memory; if temporary disk storage is needed, keep it strictly out of Git tracking per [Evidence Trail §5](evidence-trail.md#5-boundaries) and delete it once the inspection completes.
- **Cross-domain synthesis & direct primary verification**: Run a dedicated cross-domain synthesis pass across the compact per-batch summaries to surface issues spanning separate batches — cross-domain rule contradictions (Check 7), duplicate ownership, parallel boilerplate, or circular rule-ownership dependencies (Check 6), cross-domain contract/code/config/doc sync drift and cross-batch `TEST-LOCKED` dependencies (Check 2), and cross-batch code-anchor references (Check 3). **Never confirm a cross-domain conflict, duplicate, or drift finding from batch summaries alone**: re-read the relevant primary artifacts directly to verify they actually govern the same shared contract, resource, or triggering conditions (or duplicate the same shared core without a single canonical owner), distinguishing genuine cross-domain defects from harmless domain-local variations, disjoint scopes, complementary rules, or explicitly declared overrides, precedence, and exemptions.

## Shared Checks

Classify every actionable finding from a valid evaluation into one of two caller-neutral categories:

- **Rule Violation**: A concrete breach of a check below. In bounded-change inspections, attribute only breaches introduced or invalidated by the change in scope as in-scope Rule Violations; classify pre-existing unrelated breaches surfaced nearby as **Advisory Observations** (leaving disposition to Scope Isolation in [Issue Governance](issue-governance.md)).
- **Advisory Observation**: A non-violating observation, directional or interpretive tension, minor churn or optional consolidation signal, an `UNVERIFIED (offline)` remote-check caveat, or an out-of-scope pre-existing issue in a bounded-change inspection.

### 1. Admission

Tracked text across docs, comments, and docstrings must pass the [Three-Tier Filter](three-tier-funnel.md), including its exemptions. Concrete banned Tier-1 content (even when factually accurate) is a **Rule Violation**; borderline wording polish or optional clarity tweaks are **Advisory Observations**.

### 2. Sync

Keep code, CLI flags, env contracts, schemas, templates, scripts, and infra configs in sync with every Tier-2 inline comment and Tier-3 doc that describes them: when either side changes, update or remove the affected prose (or fix inaccurate prose claims against the actual implementation), respecting the `TEST-LOCKED` exemption in [Three-Tier Information Funnel](three-tier-funnel.md). Concrete factual or contract drift is a **Rule Violation**.

- **Manual prose sync as an SSOT signal**: When tracked prose artifacts (e.g., checklists, runbooks, or guides) drift and appear to need manual synchronization with each other, treat that need-to-sync as a Single-Owner smell rather than automatically copying text to match; evaluate converging or extracting per [Three-Tier Information Funnel](three-tier-funnel.md).
- **Non-exhaustive illustrations (lightweight guidance)**: When adding a new item, leave still-accurate representative examples (e.g., items introduced with `e.g.` or `such as`) untouched instead of expanding them into exhaustive inventories. Update or remove an example only when an illustrated item is deleted, renamed, or becomes stale or misleading; keep intentionally exhaustive lists, tables, indexes, and schema enums in sync. Treat unnecessary example expansion as an **Advisory Observation** (churn/noise guidance) rather than a Rule Violation, while respecting the `TEST-LOCKED` exemption.

### 3. Anchor Liveness

Structured code markers (`@review-note`, `TODO`, and `FIXME`) must conform to [Live Code Anchors](code-anchors.md), including premise checks, Issue-linked resolution states, and offline degradation. Non-conforming markers (including static/syntax checks while offline) are **Rule Violations**; unreachable remote Issue liveness checks are **Advisory Observations** reported explicitly as `UNVERIFIED (offline)` per [Live Code Anchors](code-anchors.md#offline--no-api-degradation).

### 4. Git-Tracking Boundary

Tracked files must conform to the present-truth and Git-tracking boundaries in [Issue Governance](issue-governance.md), [Pre-Code Alignment](pre-code-alignment.md), and [Evidence Trail](evidence-trail.md#5-boundaries), judged by document nature: future-state backlogs belong in Issues; pre-code alignment materials, machine-local configuration overrides, and disposable session or verification artifacts stay out of Git tracking. Breaches of these boundaries are **Rule Violations**.

### 5. Evidence

When the scope includes PR descriptions, Issues, or commits landing on the default branch, verify they meet [Evidence Trail](evidence-trail.md) and the content-restraint and evidence rules in [Issue Governance](issue-governance.md). Missing, inaccurate, or unrestrained PR/Issue/commit content or proof, non-commit-locked source anchors, non-conforming default-branch commit formats, and tracked scratch artifacts are **Rule Violations**.

When a PR/MR is in scope, apply the [semantic review, proposal, and recovery verification](evidence-trail.md#rollback-and-recovery), treating missing or empty PR/MR declarations when triggered and unused stubs or `git revert` boilerplate when untriggered as **Rule Violations**. When default-branch commits are in scope, verify each commit includes or omits `Rollback:` per the [authoritative recovery record](evidence-trail.md#authoritative-recovery-record) (treating mismatched presence or omission as a **Rule Violation**).

### 6. Single-Owner & Doc Headers

Shared agent rules, Tier-3 invariants, and related docs, runbooks, or checklists must follow the single-owner and header rules in [Three-Tier Information Funnel](three-tier-funnel.md), including its exemptions: one canonical agent entrypoint, no duplicated Tier-3 specs or parallel rule/checklist/runbook boilerplate, no circular rule-ownership dependencies or trivial pass-through wrappers (distinguished from navigation links permitted by [Three-Tier Information Funnel](three-tier-funnel.md)), and a valid doc header on every standalone Tier-3 spec doc (per the header exemptions in [Three-Tier Information Funnel](three-tier-funnel.md)). Concrete breaches of these ownership or header rules are **Rule Violations**; optional consolidation or structural polish suggestions are **Advisory Observations**.

### 7. Rule Consistency

Tracked normative docs and rules in scope must be behaviorally self-consistent intra-file and across related normative docs.

- **Rule Violation**: Flag only demonstrable incompatible obligations, conflicting permissions under the same conditions, or an exception or safeguard silently swallowed by a broader rule or shortcut — always citing both conflicting anchors and a concrete execution scenario after resolving explicit precedence or exemptions (including explicitly declared governance overrides).
- **Advisory Observation**: Flag unresolved directional or interpretive tensions that do not rise to a hard contradiction; ignore stylistic differences, complementary/disjoint rules, and agreed precedence or exemption hierarchies.
- **Strict routing**: Route prose-vs-code, schema, template, or script drift to **Check 2 (Sync)**, and route consistent copies or conflicts caused by duplicated rules to **Check 6 (Single-Owner & Doc Headers)**.
- **Resolution**: Fix genuine conflicts in their single canonical owner (never by duplicating reconciliation prose across files), or escalate to the human owner when intended precedence is genuinely ambiguous (see [Pre-Code Alignment](pre-code-alignment.md)).
