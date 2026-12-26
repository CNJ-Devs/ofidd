# `guard` — Pre-Commit / PR Diff Protection

Load [Project Config & Sync](../references/project-config.md) and [Inspection Criteria](../references/inspection-criteria.md), resolving active mode and repository governance rules dynamically per [Project Config & Sync](../references/project-config.md).

## Workflow

1. **Collect Scope & Read Context**
   - Inspect the active diff (`git status`, `git diff`, or PR changeset), any PR description, Issue, or default-branch commit in scope, and all surrounding context required by **Context-First Reading** in [Inspection Criteria](../references/inspection-criteria.md) before evaluating any added or modified text, rule, or anchor.
   - For an uncommitted **external → in-repo promotion** diff, pass `--in-repo` to [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) and [`run-rollback-check.mjs`](../scripts/run-rollback-check.mjs) (never pass `--in-repo` to bypass Zone 4 leak checks on ordinary external-mode changes).
   - In external mode, run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 to check `sandboxBlocked` and `footprintLeaks` (treating incomplete footprint scans as `block`), and inspect untracked/gitignored worktree paths and `.git/info/exclude` per Zones 3–4 of [Inspection Criteria](../references/inspection-criteria.md#external-mode-scope-non-ofidd-repositories).

2. **Run Shared Inspection Checks**
   - When a rollback check is present/declared or a PR/MR or default-branch commit is in scope (and external governance is not sandbox-blocked), run [`run-rollback-check.mjs`](../scripts/run-rollback-check.mjs) for the diff (passing `--pr-body-file <path>`, `--entrypoint <path>`, and mode flags matching the active mode). When no OFIDD recovery heading is present on an external non-OFIDD repo, verify any upstream-native recovery section semantically per [Evidence Trail](../references/evidence-trail.md#rollback-and-recovery).
   - Evaluate the artifacts in scope against the shared checks and caller-neutral finding classification in [Inspection Criteria](../references/inspection-criteria.md) (applying its four-zone external scope on non-OFIDD repositories — treating every Zone 4 footprint leak or uncleaned approved temp fallback file as severity `block`, never `warn`).

3. **Output Verdict**
   - Evaluate verdicts in priority order: return `INVALID RULES` if repository governance rules discovery fails (including external sandbox read denial) or the active governance rules fail closed per [Inspection Criteria](../references/inspection-criteria.md) (fix in the active PR only if introduced there or repairing those rules is its explicit scope; if pre-existing and unrelated, stop and fix separately via an Issue/PR before re-running); map every in-scope **Rule Violation** (including every Zone 4 leak) to `block` and every **Advisory Observation** (including pre-existing unrelated findings and `UNVERIFIED (offline)` caveats) to `warn`; return `CHANGES REQUESTED` if any finding has severity `block`; otherwise return `PASS`. Report any `UNVERIFIED (offline)` remote Issue checks explicitly.
   - Omit non-issues and list only concrete, actionable findings in one table:

   ```markdown
   ### guard Verdict: PASS | CHANGES REQUESTED | INVALID RULES

   | Check | Severity | Anchor | Finding | Required Fix |
   | :--- | :--- | :--- | :--- | :--- |
   | <check> | block / warn | `<sha>:path#<target>` (or `path#<target>` for uncommitted local diff) | What drifted or violated IDD | Exact edit or Issue action |
   ```
   - When running `guard` standalone and the verdict is `PASS` with changes ready to publish, offer the optional `ofidd-pr` skill (if installed) as the next step — never push or open a PR unprompted.
