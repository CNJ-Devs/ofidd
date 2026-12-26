## `write`, `guard`, `audit`

- **Cross-skill & paired-artifact sync beyond relative links**: When changing core rules, lifecycle states, config contracts, templates, or scripts under `skills/ofidd/`, also inspect the name-referenced bundled sibling skills ([`ofidd-issue`](../skills/ofidd-issue/SKILL.md), [`ofidd-pr`](../skills/ofidd-pr/SKILL.md), [`ofidd-merge`](../skills/ofidd-merge/SKILL.md)) and paired `assets/templates/` and `scripts/` files for behavioral or terminology drift.

## `write`, `guard`

- **i18n README parity**: When changing top-level overview facts in [`README.md`](../README.md), update all `i18n/README.*.md` files in the same diff.
- **Three-home boundary & adopter portability check**: Whenever adding or modifying rules in `skills/**`, `AGENTS.md`, or `.ofidd/rules.md`, enforce the three-home boundary and closed-core, local-first admission bar in [`AGENTS.md`](../AGENTS.md) #6:
  - *For `skills/**`*: check adopter-repo portability from an unrelated adopter repository perspective (including non-skill repositories) — reject OFIDD-repo self-projection (e.g., projecting this repo's playbook/DAG structure or conflating prose docs with CI/data workflows) and borderline repo-specific rules that fail the closed-core bar, while allowing genuinely valid adopter-repo semantics (e.g., CI/IaC workflows or `skills/*` bundle exemptions).
  - *For `AGENTS.md` and `.ofidd/rules.md`*: reject core-rule duplication already owned by `skills/ofidd/` and verify exact home placement per [`AGENTS.md`](../AGENTS.md) #6.

## `write`, `guard`, `ofidd-issue`, `ofidd-pr`

- **Tiered rule-change discipline & whole-rulebase semantic scan** *(explicitly overrides the link-scoped cross-file reading default in [Inspection Criteria](../skills/ofidd/references/inspection-criteria.md#prerequisite-context-first-reading) for core normative rule edits under `skills/`, while keeping change-scoped attribution)*:
  - *Core normative rule edits* (adding, modifying, or removing obligations, prohibitions, boundaries, state transitions, or precedence under `skills/`): keep each Issue and PR to one atomic rule point (keeping tightly coupled companion updates required for self-consistency — such as templates, scripts, sibling skills, or CI tests — in the same PR, separating product and repository commits per [`AGENTS.md`](../AGENTS.md) #6), and run a whole-rulebase semantic scan across `skills/` for single-owner non-duplication and behavioral consistency. Record only the concise scan outcome in PR `Verification Evidence`.
  - *Repository-local rule edits* (`.ofidd/rules.md` and `AGENTS.md`): keep each edit to one atomic rule point and verify local-vs-core consistency plus the three-home boundary check above.
  - *Non-semantic / engineering edits* (typos, broken links, behavior-preserving script fixes, CI updates, or i18n parity): exempt from atomic splitting and whole-rulebase semantic scans; use normal `guard` and CI checks.
  - *Explicit bulk exception*: dedicated bulk cleanup or structural migration PRs are exempt from atomic splitting when explicitly scoped as such (still running the whole-rulebase semantic scan for core normative edits under `skills/`, plus local-vs-core consistency and the three-home boundary/portability checks above).
