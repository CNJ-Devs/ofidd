## `write`, `drift-guard`, `drift-audit`

- **Cross-skill & paired-artifact sync beyond relative links**: When changing core rules, lifecycle states, config contracts, templates, or scripts under `skills/ofidd/`, also inspect the name-referenced bundled sibling skills ([`ofidd-issue`](../skills/ofidd-issue/SKILL.md), [`ofidd-pr`](../skills/ofidd-pr/SKILL.md), [`ofidd-merge`](../skills/ofidd-merge/SKILL.md)) and paired `assets/templates/` and `scripts/` files for behavioral or terminology drift.

## `write`, `drift-guard`

- **i18n README parity**: When changing top-level overview facts in [`README.md`](../README.md), update all `i18n/README.*.md` files in the same diff.
