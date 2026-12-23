# `drift-guard` — Pre-Commit / PR Diff Protection

Load [Drift Rules](../references/drift-rules.md) and follow its linked canonical references for exact rules and exemptions (including any active repository governance rules per [Project Config & Sync](../references/project-config.md)).

## Workflow

1. **Collect Scope & Read Context**
   - Inspect the active diff (`git status`, `git diff`, or PR changeset), any PR description, Issue, or default-branch commit in scope, and all surrounding context required by **Context-First Reading** in [Drift Rules](../references/drift-rules.md) before evaluating any added or modified text, rule, or anchor.

2. **Run Shared Drift Checks**
   - When a rollback check is present or declared, or a PR/MR or default-branch commit is in scope, run [`run-rollback-check.mjs`](../scripts/run-rollback-check.mjs) for the diff (pass `--pr-body-file <path>` for a PR/MR body, and `--entrypoint <path>` when not using `AGENTS.md`).
   - Evaluate the artifacts in scope against the shared checks in [Drift Rules](../references/drift-rules.md).

3. **Output Verdict**
   - Evaluate verdicts in priority order: return `INVALID RULES` if repository governance rules discovery fails or the active governance rules fail closed per [Drift Rules](../references/drift-rules.md) (following its remediation scope rule); otherwise return `CHANGES REQUESTED` if any in-scope finding has severity `block`; otherwise return `PASS`. Use `block` for rule violations and `warn` for non-blocking observations, and report any `UNVERIFIED (offline)` remote Issue checks explicitly.
   - Omit non-issues and list only concrete, actionable findings in one table:

   ```markdown
   ### drift-guard Verdict: PASS | CHANGES REQUESTED | INVALID RULES

   | Check | Severity | Anchor | Finding | Required Fix |
   | :--- | :--- | :--- | :--- | :--- |
   | <check> | block / warn | `<sha>:path#<target>` (or `path#<target>` for uncommitted local diff) | What drifted or violated IDD | Exact edit or Issue action |
   ```
   - When running `drift-guard` standalone and the verdict is `PASS` with changes ready to publish, offer the optional `ofidd-pr` skill (if installed) as the next step — never push or open a PR unprompted.
