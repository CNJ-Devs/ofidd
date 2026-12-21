# `drift-guard` — Pre-Commit / PR Diff Protection

Load [Drift Rules](../references/drift-rules.md) and follow its linked canonical references for exact rules and exemptions (plus [Project Config & Sync](../references/project-config.md) when `ofidd.json` is present — applying any `extraRules.driftGuard` entries).

## Workflow

1. **Collect Scope & Read Context**
   - Inspect the active diff (`git status`, `git diff`, or PR changeset), any PR description, Issue, or default-branch commit in scope, and all surrounding context required by **Context-First Reading** in [Drift Rules](../references/drift-rules.md) before evaluating any added or modified text, rule, or anchor.

2. **Run Shared Drift Checks**
   - Evaluate the artifacts in scope against the shared checks in [Drift Rules](../references/drift-rules.md).

3. **Output Verdict**
   - Return `CHANGES REQUESTED` if any finding has severity `block`; otherwise return `PASS`. Use `block` for rule violations and `warn` for non-blocking observations, and report any `UNVERIFIED (offline)` remote Issue checks explicitly.
   - Whenever **Rule Consistency** evaluates modified normative docs, explicitly declare the cross-file coverage scope in the verdict output (e.g., `Cross-file consistency coverage: link-closure only (N linked docs inspected)`) so coverage boundaries remain explicit rather than silent.
   - Omit non-issues and list only concrete, actionable findings in one table:

   ```markdown
   ### drift-guard Verdict: PASS | CHANGES REQUESTED

   | Check | Severity | Anchor | Finding | Required Fix |
   | :--- | :--- | :--- | :--- | :--- |
   | <check> | block / warn | `<sha>:path#<target>` (or `path#<target>` for uncommitted local diff) | What drifted or violated IDD | Exact edit or Issue action |
   ```
   - When running `drift-guard` standalone and the verdict is `PASS` with changes ready to publish, offer the optional `ofidd-pr` skill (if installed) as the next step — never push or open a PR unprompted.
