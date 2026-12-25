# `guard` — Pre-Commit / PR Diff Protection

Load [Inspection Criteria](../references/inspection-criteria.md) and follow its linked canonical references for exact rules and exemptions (including any active repository governance rules per [Project Config & Sync](../references/project-config.md)).

## Workflow

1. **Collect Scope & Read Context**
   - Inspect the active diff (`git status`, `git diff`, or PR changeset), any PR description, Issue, or default-branch commit in scope, and all surrounding context required by **Context-First Reading** in [Inspection Criteria](../references/inspection-criteria.md) before evaluating any added or modified text, rule, or anchor.

2. **Run Shared Inspection Checks**
   - When a rollback check is present or declared, or a PR/MR or default-branch commit is in scope, run [`run-rollback-check.mjs`](../scripts/run-rollback-check.mjs) for the diff (pass `--pr-body-file <path>` for a PR/MR body, and `--entrypoint <path>` when not using `AGENTS.md`).
   - Evaluate the artifacts in scope against the shared checks in [Inspection Criteria](../references/inspection-criteria.md).

3. **Output Verdict**
   - Evaluate verdicts in priority order: return `INVALID RULES` if repository governance rules discovery fails or the active governance rules fail closed per [Inspection Criteria](../references/inspection-criteria.md) (fix in the active PR only if introduced there or repairing those rules is its explicit scope; if pre-existing and unrelated, stop and fix separately via an Issue/PR before re-running); otherwise return `CHANGES REQUESTED` if any in-scope finding has severity `block`; otherwise return `PASS`. Use `block` for rule violations and `warn` for non-blocking observations, and report any `UNVERIFIED (offline)` remote Issue checks explicitly.
   - Omit non-issues and list only concrete, actionable findings in one table:

   ```markdown
   ### guard Verdict: PASS | CHANGES REQUESTED | INVALID RULES

   | Check | Severity | Anchor | Finding | Required Fix |
   | :--- | :--- | :--- | :--- | :--- |
   | <check> | block / warn | `<sha>:path#<target>` (or `path#<target>` for uncommitted local diff) | What drifted or violated IDD | Exact edit or Issue action |
   ```
   - When running `guard` standalone and the verdict is `PASS` with changes ready to publish, offer the optional `ofidd-pr` skill (if installed) as the next step — never push or open a PR unprompted.
