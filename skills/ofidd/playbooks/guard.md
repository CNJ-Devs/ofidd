# `guard` — Pre-Commit / PR Diff Protection

Load [Project Config & Sync](../harness/project-config.md) and [Inspection Criteria](../references/inspection-criteria.md) (plus [External Mode Adaptations](../harness/external-mode.md) whenever operating in external mode on a non-OFIDD repository), resolving active mode, repository governance rules, and any optional local rules overlays dynamically per [Project Config & Sync](../harness/project-config.md).

## Workflow

1. **Collect Scope & Read Context**
   - Inspect the active diff (`git status`, `git diff`, or PR changeset), any PR description, Issue, or default-branch commit in scope, and all surrounding context required by **Context-First Reading** in [Inspection Criteria](../references/inspection-criteria.md) before evaluating any added or modified text, rule, or anchor.
   - Use the same mode flags for setup, hygiene, and rollback checks. In external mode pass `--external` with any `--external-dir <dir>` and `--remote <name>` overrides. Reserve `--in-repo` for an uncommitted **external → in-repo promotion** diff, never to bypass Zone 4 leak checks.
   - In external mode, run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 to check `sandboxBlocked` and `footprintLeaks` (treating incomplete footprint scans as `block`), and inspect untracked/gitignored worktree paths and `.git/info/exclude` per Zones 3–4 of [External Mode Adaptations](../harness/external-mode.md#1-four-zone-inspection-scope).

2. **Run Shared Inspection Checks**
   - Apply step 3’s `INVALID RULES` gate first, including sandbox denial of active external governance rules.
   - Run [`check-hygiene.mjs`](../scripts/check-hygiene.mjs) with `--repo . --scope diff` and the step 1 mode flags before semantic review. Add `--entrypoint <path>` for a non-default entrypoint and `--offline` when offline. Use `--base <base> --head <head>` for a committed or PR diff, `--base <base>` alone to include tracked local edits, or no refs for local changes only.
   - Map exit `2`, status `error`, malformed output, and every `block` finding to `block`. Report `warn` and unresolved `unverified` findings as `warn`, even on exit `0`.
   - For a configured external `tracker`, perform live reads per [`write`](write.md) step 3. When tracker access is available, replace `UNVERIFIED (offline)` caveats with live results per [Live Code Anchors](../references/code-anchors.md).
   - When a rollback check is present/declared or a PR/MR or default-branch commit is in scope (and external governance is not sandbox-blocked), run [`run-rollback-check.mjs`](../scripts/run-rollback-check.mjs) for the diff (passing `--pr-body-file <path>`, `--entrypoint <path>`, and mode flags matching the active mode). On an external non-OFIDD repo, follow [External Mode Adaptations §4](../harness/external-mode.md#4-prmr-descriptions--commit-messages) for upstream PR/MR recovery sections.
   - Use the results to supplement the full semantic review under [Inspection Criteria](../references/inspection-criteria.md) and, in external mode, [External Mode Adaptations](../harness/external-mode.md). Still verify rule validity and conflicts, semantic drift, Issue liveness, PR/Issue/commit accuracy, and rollback evidence in scope.

3. **Output Verdict**
   - Evaluate verdicts in priority order: return `INVALID RULES` if repository governance rules discovery fails (including external sandbox read denial, while non-blocking absence or global local-overlay sandbox degradation skips cleanly per [Project Config & Sync](../harness/project-config.md#7-repository-governance-rules)) or the active governance rules or local rules overlays fail closed per [Inspection Criteria](../references/inspection-criteria.md) and [Project Config & Sync](../harness/project-config.md#7-repository-governance-rules) (fix in the active PR only if introduced there or repairing those rules is its explicit scope; if pre-existing and unrelated, stop and fix separately via an Issue/PR before re-running); map every fail-closed check failure and every in-scope **Rule Violation** to `block` (never `warn`), and every **Advisory Observation** to `warn`; return `CHANGES REQUESTED` if any finding has severity `block`; otherwise return `PASS`.
   - Omit non-issues and list only concrete, actionable findings in one table:

   ```markdown
   ### guard Verdict: PASS | CHANGES REQUESTED | INVALID RULES

   | Check | Severity | Anchor | Finding | Required Fix |
   | :--- | :--- | :--- | :--- | :--- |
   | <check> | block / warn | `<sha>:path#<target>` (or `path#<target>` for uncommitted local diff) | What drifted or violated IDD | Exact edit or Issue action |
   ```
   - When running `guard` standalone and the verdict is `PASS` with changes ready to publish, offer the optional `ofidd-pr` skill (if installed) as the next step — never push or open a PR unprompted.
