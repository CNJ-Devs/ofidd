Owns: Project config resolution/override chain (ofidd.json + ofidd.local.json), offline baseline digest comparison, and non-destructive setup/label sync rules.
Excludes: Config structure, field meanings, types, path syntax, defaults, and allowlists (see ../assets/templates/ofidd.schema.json and ../assets/templates/ofidd.local.schema.json), Issue taxonomy/filing rules (see issue-governance.md), template fields (see ../assets/templates/issue-templates/), and label definitions (see ../assets/templates/labels.yml).
Recheck when: Changing config override precedence/semantics, offline baseline digest comparison, or non-destructive sync rules — edit only if invariants are invalidated; never manufacture a text diff.

# Project Config & Sync

Field structure, types, meanings, path safety, defaults, and allowlists are owned by [`ofidd.schema.json`](../assets/templates/ofidd.schema.json) and [`ofidd.local.schema.json`](../assets/templates/ofidd.local.schema.json). This document owns only the cross-file runtime and operational rules JSON Schema cannot enforce.

## 1. Resolution & Override Chain

Resolve effective settings in ascending precedence: **Schema defaults < tracked `ofidd.json` < gitignored `ofidd.local.json`**.

- Keep `ofidd.local.json` and `<workspaceDir>/` out of Git tracking (add both to `.gitignore`).
- Merge with RFC 7396 semantics: omitted keys inherit from the lower tier, and explicit `null` clears an inherited optional setting (falling back to any schema default).
- Fail closed on symlinks, corrupted JSON, or schema violations (only a missing optional config file skips cleanly).

## 2. Offline Baseline Digest Comparison

Compare the normalized content of each managed template on disk against the baseline digest stored in `templates[path]` for `ref`:

- **Equal** → unmodified baseline.
- **Different** → locally customized.
- **`null`** → explicitly opted out.

## 3. Non-Destructive Sync

- **Templates**: Never silently overwrite a file whose normalized content differs from the rendered baseline; ask the owner to merge, replace, skip, or opt out (`null` in `templates`).
- **Labels**: Create missing OFIDD labels from [`labels.yml`](../assets/templates/labels.yml) and skip identical ones. Ask before changing a customized OFIDD label and never touch unrelated project labels. On `github`, pass hex colors without a leading `#`. On `gitlab`, prefix hex colors with `#` (e.g., `"#D73A4A"`) and keep single-colon `type:*` and `status:*` names for Free-tier compatibility.
