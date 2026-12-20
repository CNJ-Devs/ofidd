# AGENTS.md

This repository is the canonical home of **Invariant-Driven Development (IDD)** and the `ofidd` Agent Skill suite, and follows its own rules via [`skills/ofidd/SKILL.md`](skills/ofidd/SKILL.md) (when editing this repository, load it as the authoritative rule source).

## Repository Invariants

1. **Single-Owner Specs (One-Way DAG)**: `skills/ofidd/assets/templates/` owns concrete artifact fields, formats, and label definitions (standalone, copyable, versionable, zero relative outgoing links). `skills/ofidd/references/*.md` owns core principles, concepts, and lifecycle rules, linking only to `references/` or `assets/templates/` rather than restating fields. `skills/ofidd/playbooks/*.md` owns thin execution workflows, linking only to `playbooks/`, `references/`, or `assets/templates/` without restating rules or hardcoding check lists/counts. `skills/ofidd/SKILL.md` is the top-level routing entrypoint (linking only inside `skills/ofidd/` so the skill directory stays self-contained). Do not duplicate rule prose into `README.md` or other files.
2. **Bundled Operational Skills (`skills/ofidd-*`)**: Optional task-focused sibling skills live in isolated directories named `skills/ofidd-<name>/` (with matching frontmatter `name`). Each sibling skill must remain self-contained (no relative links outside its own directory), follow the same one-way DAG if it adds `playbooks/`, `references/`, or `assets/templates/`, and declare `ofidd` as a prerequisite skill by name rather than copying canonical rules or templates from `skills/ofidd/`.
3. **Canonical English + Thin i18n**: `README.md` is canonical. Files under `i18n/README.*.md` translate only the top-level overview and link directly to the canonical files under `../skills/ofidd/`.
4. **Template Parity**: `.github/pull_request_template.md` and `.github/ISSUE_TEMPLATE/*.yml` must remain byte-identical to their counterparts under `skills/ofidd/assets/templates/`.
5. **Tool & Stack Neutrality**: Keep all references, playbooks, and templates language-, application-framework-, agent-host-, and CI-stack-agnostic (outside the explicitly supported Git hosting platform, currently GitHub). Maintain shared agent rules in one canonical entrypoint (`AGENTS.md`); any host-required alias (such as `CLAUDE.md`) must be a one-line pointer or symlink, never a parallel copy. Define rules for non-OFIDD files, paths, and tools by nature rather than closed checklists (mark illustrations with `e.g.,` / `such as` and avoid project-specific names). Core `references/` and `assets/templates/` stay strictly tool-neutral; `playbooks/` and bundled operational skills may recommend optional first-party companion skills (such as `trust-gates`) and sibling skills by name as non-mandatory defaults.

## Verification Checks

Before committing or opening a PR, run all checks defined in [`.github/workflows/verify.yml`](.github/workflows/verify.yml) (the single source of truth for all automated repository checks).
