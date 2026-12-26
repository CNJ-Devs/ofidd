Owns: Context-first reading prerequisite, repository governance-rule validity, and shared inspection criteria (including rule-consistency checks) across inspection scopes.
Excludes: Playbook execution steps and underlying rule definitions (see the sibling docs under references/).
Recheck when: Adding, removing, or changing a shared inspection-check category or pass/fail criterion — edit only if invariants are invalidated; never manufacture a text diff.

# Inspection Criteria

Evaluate code, configs, and docs in scope against the prerequisite and shared checks below, resolving exact rules and exemptions in the linked canonical reference. Resolve repository governance rules per [Project Config & Sync](project-config.md):
- If neither `rulesFile` is declared nor the active default rules entrypoint exists (`.ofidd/rules.md` in-repo, or `<external-dir>/rules.md` externally), skip cleanly.
- If discovery fails (including external sandbox read denial) or an active governance entrypoint or linked rule doc has a broken/invalid link (untracked in-repo, or outside `<external-dir>` / inside `prep/`, `runtime/`, or `worktrees/` externally), an undeclared contradiction against core rules, or a demonstrable internal contradiction, fail closed (invalid governance rules).
- Otherwise follow the active entrypoint's extensions (including linked rule docs) and explicitly declared overrides.

## Prerequisite: Context-First Reading

Before judging whether a comment, doc section, or config note is redundant or drifted — or whether a code or config change leaves docs stale — read its surrounding implementation, callers, typed schemas, infra configs, and affected docs. Never evaluate a line or diff hunk in isolation.

When inspecting a bounded change (e.g., a diff or PR) that touches tracked normative docs or rules (e.g., agent entrypoints, repository rules, Tier-3 policy or invariant docs, or operational runbooks — not ordinary code, schema, or config changes, whose doc sync is handled by Check 2):
- **Intra-file**: Read compact modified normative docs in full; for oversized brownfield docs (e.g., >~400 lines), read the touched sections alongside definitions, exceptions, and lifecycle transitions.
- **Cross-file**: Follow explicit outbound links and inbound references (searching for the modified filename or anchor) rather than sweeping whole directories, and do not rely on doc headers as a complete cross-file index (full-corpus cross-domain sweeps apply to full-scope inspections).
- **Change-scoped attribution**: Treat only rule conflicts introduced or modified by the change in scope as `block` (invalid repository governance rules or failed governance discovery always fail closed per above); classify pre-existing unrelated conflicts as `warn` (leaving disposition to Scope Isolation in [Issue Governance](issue-governance.md)).

When running a full-scope inspection (honoring [External Mode Scope](#external-mode-scope-non-ofidd-repositories) on non-OFIDD repositories rather than sweeping untouched upstream domains uninvited):
- **Small repositories stay single-pass**: When the in-scope surface fits comfortably in one reliable reading pass, inspect it directly in a single pass with no unnecessary batching or intermediate summary overhead.
- **Bounded domain partitioning (large repositories)**: When the in-scope surface exceeds a single reliable reading pass (and only after validating active repository governance rules fail-closed per above), read shared cross-cutting roots up front — canonical agent entrypoint, active governance rules, top-level docs, shared contracts/configs, and repo-wide `TEST-LOCKED` checks — then partition the remaining surface into cohesive bounded batches by logical domain, service, package, or layer, keeping tightly coupled docs, configs, and surrounding source together rather than slicing docs in isolation.
- **Ephemeral per-batch summaries (zero pollution)**: Extract compact claim and ownership summaries per batch (owned invariants/contracts, doc headers, normative obligations/permissions/exemptions, cross-domain links/anchors, and candidate `TEST-LOCKED` patterns) — **no persistent external index, database, or CI scheduler is required**. Prefer keeping batch summaries in memory; if temporary disk storage is needed, place them strictly in the active runtime directory per [Evidence Trail §5](evidence-trail.md#5-boundaries) and [Project Config & Sync §2](project-config.md#2-external-harness-mode-zero-target-repository-footprint) (never in Git tracking, and in external mode never inside the target repository, `.git/`, or volatile temp directories, following the sandbox fallback tiers if out-of-repo writes are blocked) and delete them once the inspection completes.
- **Cross-domain synthesis & direct primary verification**: Run a dedicated cross-domain synthesis pass across the compact per-batch summaries to surface issues spanning separate batches — cross-domain rule contradictions (Check 7), duplicate ownership, parallel boilerplate, or circular references (Check 6), cross-domain contract/code/config/doc sync drift and cross-batch `TEST-LOCKED` dependencies (Check 2), and cross-batch code-anchor references (Check 3). **Never confirm a cross-domain conflict, duplicate, or drift finding from batch summaries alone**: re-read the relevant primary artifacts directly to verify they actually govern the same shared contract, resource, or triggering conditions (or duplicate the same shared core without a single canonical owner), distinguishing genuine cross-domain defects from harmless domain-local variations, disjoint scopes, complementary rules, or explicitly declared overrides, precedence, and exemptions.

## Shared Checks

### 1. Admission

Tracked text across docs, comments, and docstrings must pass the [Three-Tier Filter](three-tier-funnel.md), including its exemptions. Flag Tier-1 content that code or authoritative config already expresses, even when factually accurate.

### 2. Sync

Keep code, CLI flags, env contracts, schemas, templates, scripts, and infra configs in sync with every Tier-2 inline comment and Tier-3 doc that describes them: when either side changes, update or remove the affected prose (or fix inaccurate prose claims against the actual implementation), respecting the `TEST-LOCKED` exemption in [Three-Tier Information Funnel](three-tier-funnel.md).

- **Manual prose sync as an SSOT signal**: When tracked prose artifacts (e.g., checklists, runbooks, or guides) drift and appear to need manual synchronization with each other, treat that need-to-sync as a Single-Owner smell rather than automatically copying text to match; evaluate converging or extracting per [Three-Tier Information Funnel](three-tier-funnel.md).
- **Non-exhaustive illustrations (lightweight guidance)**: When adding a new item, leave still-accurate representative examples (e.g., items introduced with `e.g.` or `such as`) untouched instead of expanding them into exhaustive inventories. Update or remove an example only when an illustrated item is deleted, renamed, or becomes stale or misleading; keep intentionally exhaustive lists, tables, indexes, and schema enums in sync. Treat unnecessary example expansion as non-blocking churn/noise guidance rather than a blocking failure, while respecting the `TEST-LOCKED` exemption.

### 3. Anchor Liveness

Structured code markers (`@review-note`, `TODO`, and `FIXME`) must conform to [Live Code Anchors](code-anchors.md), including premise checks, Issue-linked resolution states, and explicit `UNVERIFIED (offline)` reporting when the remote Issue tracker is unreachable or lacks credentials.

### 4. Git-Tracking Boundary

Tracked files — and in external mode, untracked/gitignored worktree files and `.git/info/exclude` — must conform to the present-truth, Git-tracking, and zero-footprint boundaries in [Issue Governance](issue-governance.md), [Pre-Code Alignment](pre-code-alignment.md), and [Project Config & Sync](project-config.md), judged by document nature. Future-state backlogs belong in Issues; pre-code alignment materials, local config overrides, and temporary session or investigation artifacts (e.g., `.ofidd/config.local.json`, `.ofidd/prep/`, `.ofidd/runtime/`) stay out of Git tracking.

### 5. Evidence

When the scope includes PR descriptions, Issues, or commits landing on the default branch, verify they meet [Evidence Trail](evidence-trail.md) and the content-restraint and evidence rules in [Issue Governance](issue-governance.md). Check that Issue, PR, and default-branch commit content stays restrained and evidence is complete, source anchors follow the commit-locked format, default-branch commits follow the commit message format, and scratch artifacts stay out of Git tracking.

Whenever a deterministic rollback check runs (including local diffs), block check errors or malformed results. When a PR/MR is in scope, apply the [semantic review, proposal, and recovery verification](evidence-trail.md#rollback-and-recovery), blocking missing or empty PR/MR declarations when triggered and unused stubs or `git revert` boilerplate when untriggered. When default-branch commits are in scope, verify each commit includes or omits `Rollback:` per the [authoritative recovery record](evidence-trail.md#authoritative-recovery-record).

### 6. Single-Owner & Doc Headers

Shared agent rules, Tier-3 invariants, and related docs, runbooks, or checklists must follow the single-owner and header rules in [Three-Tier Information Funnel](three-tier-funnel.md), including its exemptions: one canonical agent entrypoint, no duplicated Tier-3 specs or parallel rule/checklist/runbook boilerplate, acyclic doc references without trivial pass-through wrappers, and a valid doc header on every standalone Tier-3 spec doc (per the header exemptions in [Three-Tier Information Funnel](three-tier-funnel.md)).

### 7. Rule Consistency

Tracked normative docs and rules in scope must be behaviorally self-consistent intra-file and across related normative docs.

- **`block`**: Flag only demonstrable incompatible obligations, conflicting permissions under the same conditions, or an exception/safety guard silently swallowed by a broader rule or shortcut — always citing both conflicting anchors and a concrete execution scenario after resolving explicit precedence or exemptions (including explicitly declared overrides per [Project Config & Sync](project-config.md)).
- **`warn`**: Flag unresolved directional or interpretive tensions that do not rise to a hard contradiction; ignore stylistic differences, complementary/disjoint rules, and agreed precedence or exemption hierarchies.
- **Strict routing**: Route prose-vs-code, schema, template, or script drift to **Check 2 (Sync)**, and route consistent copies or conflicts caused by duplicated rules to **Check 6 (Single-Owner & Doc Headers)**.
- **Resolution**: Fix genuine conflicts in their single canonical owner (never by duplicating reconciliation prose across files), or escalate to the human owner when intended precedence is genuinely ambiguous (see [Pre-Code Alignment](pre-code-alignment.md)).

## External Mode Scope (Non-OFIDD Repositories)

When operating in external mode on a repository without built-in OFIDD governance ([Project Config & Sync](project-config.md)), evaluate the seven shared checks across four explicit zones so inspections protect active changes without false positives on upstream conventions:

1. **Zone 1 — New code & docs we create**: Apply substantive Admission, Sync, verifiable-comment discipline ([Live Code Anchors](code-anchors.md)), Git-tracking hygiene, Evidence ([Evidence Trail](evidence-trail.md)), Single-Owner restraint, and Rule Consistency, while exempting OFIDD-specific syntax (`@review-note`, 3-line doc headers, `commit-message.md` trailers).
2. **Zone 2 — Existing upstream code & docs we modify**: Apply the same substantive rules strictly to changed/added hunks and invalidated contracts (respecting `TEST-LOCKED`), preserving existing upstream comment and header style.
3. **Zone 3 — Untouched upstream files**: Exempt untouched upstream files from OFIDD conventions and uninvited rewrites. Whole-repo inspections remain read-only and scope by default to Zone 4 footprint checks plus explicitly user-requested targets.
4. **Zone 4 — Zero-footprint leak checks**: Treat as `block` (never `warn`) any newly introduced, modified, untracked, or gitignored-in-worktree target-repo artifact prohibited by [Project Config & Sync](project-config.md#2-external-harness-mode-zero-target-repository-footprint) (including uncleaned approved temp fallback files), as well as OFIDD syntax or branding leaks in the diff or drafted PR/MR/Issue payloads (`@review-note`, 3-line doc headers, OFIDD branding/jargon, GitLab `/label` quick actions, or external workspace paths).
