Owns: Behavioral adaptations of core IDD methodology for external harness mode on non-OFIDD repositories (four-zone inspection scope, Zone 4 unconditional zero-footprint enforcement, and upstream conventions for code anchors, Issues, PRs/MRs, and commits).
Excludes: External directory layout, bindings, repoId, dormancy/promotion, companion-capability storage layout, 4-tier sandbox fallbacks, setup lifecycle, and rules/rollback discovery (see project-config.md), plus core IDD methodology (see ../references/).
Recheck when: Changing external-mode inspection zones, zero-footprint leak attribution, or upstream-convention adaptations for non-OFIDD repositories — edit only if invariants are invalidated.

# External Mode Adaptations (Non-OFIDD Repositories)

When operating in external harness mode on a repository without built-in OFIDD governance ([Project Config & Sync](project-config.md)), preserve all core IDD methodology principles under `../references/` while applying the repository-facing adaptations and zero-footprint rules below so active work stays high-signal without imposing OFIDD syntax or footprint on upstream repositories.

## 1. Four-Zone Inspection Scope

Evaluate the shared checks in [Inspection Criteria](../references/inspection-criteria.md) across four explicit zones so inspections protect active changes without false positives on upstream conventions:

1. **Zone 1 — New code & docs we create**: Apply substantive Admission, Sync, verifiable-comment discipline (§2), Git-tracking hygiene, Evidence (§3, §4), Single-Owner restraint, and Rule Consistency, while exempting OFIDD-specific syntax (`@review-note`, 3-line doc headers, `commit-message.md` trailers).
2. **Zone 2 — Existing upstream code & docs we modify**: Apply the same substantive rules strictly to changed/added hunks and invalidated contracts (respecting `TEST-LOCKED`), preserving existing upstream comment and header style.
3. **Zone 3 — Untouched upstream files**: Exempt untouched upstream files from OFIDD-specific syntax conventions and uninvited rewrites. Full-scope inspections remain read-only across the repository by default (substantive checks plus Zone 4 footprint checks), matching in-repo mode's default full-scope behavior.
4. **Zone 4 — Zero-footprint leak checks**: Inspect tracked files, untracked or gitignored worktree files, `.git/info/exclude`, diffs, and drafted PR/MR/Issue/commit payloads. Unconditionally classify as an in-scope **Rule Violation** (never an Advisory Observation — even in bounded-change inspections or when pre-existing in the worktree) any newly introduced, modified, untracked, or gitignored-in-worktree target-repo artifact prohibited by [Project Config & Sync §2](project-config.md#2-external-harness-mode-zero-target-repository-footprint) (including uncleaned approved temp fallback files and target-repo companion-capability artifacts), as well as any OFIDD syntax or branding leaks in the diff or drafted payloads (`@review-note`, 3-line doc headers, OFIDD branding/jargon, GitLab `/label` quick actions, or host-local / external workspace paths).

## 2. Code Anchors in Upstream Style

Adapting [Live Code Anchors](../references/code-anchors.md) for non-OFIDD repositories: preserve the substantive discipline in upstream style — express non-obvious Tier-2 invariants with verifiable premises using idiomatic upstream comments (never `@review-note`), follow repository tracking conventions for `TODO` / `FIXME` (avoiding unlinked bare markers when none exist) and use the configured Issue keys when an external tracker is selected, and leave untouched upstream markers alone.

## 3. Issues on Non-OFIDD Repositories

Adapting [Issue Governance](../references/issue-governance.md) for non-OFIDD repositories: keep Pre-Issue Admission Gates, outcome-first restraint, and commit-locked source anchors while adapting repository-facing format to upstream conventions:

- **Templates**: Honor the active tracker's Issue templates and config (e.g., `.github/ISSUE_TEMPLATE/`, `config.yml`, `.gitlab/issue_templates/`) with zero writes. When absent, apply OFIDD template structure purely at draft time (zero repo files) using upstream-natural phrasing compliant with Zone 4 zero-footprint checks (§1).
- **Labels**: Never create or sync OFIDD labels on non-OFIDD repositories; reuse matching existing tracker labels or fields when permitted (or omit them) without blocking on missing `type:*` or `status:*` labels.

## 4. PR/MR Descriptions & Commit Messages

Adapting [Evidence Trail](../references/evidence-trail.md) for non-OFIDD repositories:

- **PR/MR templates & phrasing**: Honor existing GitHub/GitLab PR/MR templates (including alternative native locations) with zero writes. When no repository template exists, apply [`pull_request_template.md`](../assets/templates/pull_request_template.md) purely at draft time (zero repo files) using upstream-natural phrasing — omitting OFIDD branding (e.g., replacing OFIDD-specific check wording with plain verification wording) and never leaking host-local or external workspace paths. When no OFIDD recovery heading exists in an upstream PR/MR, verify any upstream-native recovery section semantically per [Evidence Trail](../references/evidence-trail.md#rollback-and-recovery).
- **Upstream commit style precedence**: Documented or established repository commit conventions (e.g., `CONTRIBUTING.md`) override [`commit-message.md`](../assets/templates/commit-message.md) trailers while preserving concise, factual commit messages.
