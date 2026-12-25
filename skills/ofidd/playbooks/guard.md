# `guard` — Pre-Commit / PR Diff Protection

Load [Project Config & Sync](../references/project-config.md) and [Inspection Criteria](../references/inspection-criteria.md), and follow their linked canonical references for exact rules and exemptions. Resolve in-repo vs. external mode dynamically per [Project Config & Sync](../references/project-config.md) (applying any active repository governance rules and handling automatic external dormancy or sandbox fallback).

## Workflow

1. **Collect Scope & Read Context**
   - Inspect the active diff (`git status`, `git diff`, or PR changeset), any PR description, Issue, or default-branch commit in scope, and all surrounding context required by **Context-First Reading** in [Inspection Criteria](../references/inspection-criteria.md) before evaluating any added or modified text, rule, or anchor.
   - For an uncommitted **external → in-repo promotion** diff (initiated via [`init`](init.md) `--in-repo`), pass `--in-repo` to [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) and [`run-rollback-check.mjs`](../scripts/run-rollback-check.mjs) so the newly created `.ofidd/` setup is evaluated in in-repo mode rather than blocked as Zone 4 leaks against the retiring external binding (never pass `--in-repo` to bypass Zone 4 leak checks on ordinary external-mode changes).
   - When external mode is active, run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 to check `sandboxBlocked` and scan deterministically for `footprintLeaks` (treating any `*_scan_incomplete` leak entry as `block`), and inspect untracked/gitignored worktree paths and `.git/info/exclude` for any leaked OFIDD or newly introduced `trust-gates` artifacts (per [`init`](init.md) step 6, e.g., scripts, `trust-gates.json`, `trust-gates.baseline.json`, `.trust-gates/`, or receipts; never false-blocking untouched pre-existing tracked files).

2. **Run Shared Inspection Checks**
   - When a rollback check is present or declared, or a PR/MR or default-branch commit is in scope (and external governance is not sandbox-blocked), run [`run-rollback-check.mjs`](../scripts/run-rollback-check.mjs) for the diff (pass `--pr-body-file <path>` for a PR/MR body, `--entrypoint <path>` when not using `AGENTS.md`, and `--in-repo` or `--external` / `--external-dir <dir>` / `--remote <name>` matching the active mode). On external non-OFIDD repos where `prBodyChecked` is `false` (no OFIDD recovery heading), verify any upstream-native recovery section semantically per [Evidence Trail](../references/evidence-trail.md#rollback-and-recovery).
   - Evaluate the artifacts in scope against the shared checks in [Inspection Criteria](../references/inspection-criteria.md) (applying its four-zone external scope on non-OFIDD repositories — treating every Zone 4 footprint leak or uncleaned approved temp fallback file as severity `block`, never `warn`).

3. **Output Verdict**
   - Evaluate verdicts in priority order: return `INVALID RULES` if repository governance rules discovery fails (including external sandbox read denial) or the active governance rules fail closed per [Inspection Criteria](../references/inspection-criteria.md) (fix in the active PR only if introduced there or repairing those rules is its explicit scope; if pre-existing and unrelated, stop and fix separately via an Issue/PR before re-running); otherwise return `CHANGES REQUESTED` if any in-scope finding has severity `block`; otherwise return `PASS`. Use `block` for rule violations and `warn` for non-blocking observations, and report any `UNVERIFIED (offline)` remote Issue checks explicitly.
   - Omit non-issues and list only concrete, actionable findings in one table:

   ```markdown
   ### guard Verdict: PASS | CHANGES REQUESTED | INVALID RULES

   | Check | Severity | Anchor | Finding | Required Fix |
   | :--- | :--- | :--- | :--- | :--- |
   | <check> | block / warn | `<sha>:path#<target>` (or `path#<target>` for uncommitted local diff) | What drifted or violated IDD | Exact edit or Issue action |
   ```
   - When running `guard` standalone and the verdict is `PASS` with changes ready to publish, offer the optional `ofidd-pr` skill (if installed) as the next step — never push or open a PR unprompted.
