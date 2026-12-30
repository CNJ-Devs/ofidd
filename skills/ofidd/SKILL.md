---
name: ofidd
description: >-
  Invariant-Driven Development (IDD) skill for keeping codebases self-explanatory,
  drift-free, and agent-ready without shadow spec directories. Enforces the
  three-tier information funnel (What/How/Why clarity + Single-Owner docs), verifiable
  @review-note and Issue-linked TODO/FIXME code anchors, orthogonal Type × Status
  issue governance with two-layer evidence, verification gates,
  commit-locked PR and Git history evidence trails, untracked pre-code alignment,
  project config and baseline digests (`.ofidd/config.json`), zero-footprint
  external harness mode (`<external-dir>/config.json`), atomic template upgrades
  and setup repair, pre-commit/PR guard and rule-conflict checks, and
  repo-wide audit cleanups. Use when bootstrapping, upgrading, or repairing a repo's OFIDD setup (in-repo or external mode), writing
  code/docs/issues, reviewing diffs or PRs, or auditing stale docs.
---

# OFIDD — Open Framework for Invariant-Driven Development (IDD)

Every fact has **one canonical home (SSOT)**: code, inline comments, and rare standalone docs work together so agents can unambiguously determine every part's **What, How, and Why** — while prose never mirrors what code already expresses. Eliminate parallel shadow spec directories and static future-state docs (e.g., `specs/`, `ROADMAP.md`) without losing non-derivable context.

## Core Principles & Rules

1. [Three-Tier Information Funnel](references/three-tier-funnel.md) — Three-tier admission filter, Single-Owner rules, doc headers, and exemptions.
2. [Live Code Anchors](references/code-anchors.md) — Verifiable `@review-note` assertions and `TODO(<issue-ref>)` / `FIXME(<issue-ref>)` Issue closed loops.
3. [Issue Governance](references/issue-governance.md) — Present-truth repo boundary, `Type × Status` taxonomy, and two-layer evidence.
4. [Evidence Trail](references/evidence-trail.md) — Two-track verification gates (deterministic checks and zero-context blind evaluation), independent white-box review discipline, commit-locked source anchors, objective PR proof, rollback and recovery evidence, and default-branch Git commit messages.
5. [Pre-Code Alignment](references/pre-code-alignment.md) — Untracked pre-code alignment materials, logic closure, authority escalation, and post-landing retirement.
6. [Inspection Criteria](references/inspection-criteria.md) — Evaluation integrity, context-first reading, shared inspection criteria, and caller-neutral finding classification.

## Engineering Harness & Deployment Modes

1. [Project Config & Sync](harness/project-config.md) — Active state-root model, tracked project config (`.ofidd/config.json`), local overrides, zero-footprint external harness workspace (`<external-dir>/config.json`), sandbox fallbacks, repository governance rules and optional local overlays, rollback-check discovery, baseline digests, setup lifecycle, version upgrades, change tiering policy, and per-stage execution authorization and circuit breakers.
2. [External Mode Adaptations](harness/external-mode.md) — Four-zone inspection scope, Zone 4 unconditional zero-footprint leak enforcement, and upstream-convention adaptations for code anchors, Issues, PRs/MRs, and commits on non-OFIDD repositories.

## Playbooks

| Playbook | When to Use |
| :--- | :--- |
| **[`init`](playbooks/init.md)** | Bootstrap an `uninitialized` repository for OFIDD (in-repo default or zero-footprint external binding) |
| **[`upgrade`](playbooks/upgrade.md)** | Upgrade or switch an intact (`outdated`) repository's pinned OFIDD `ref` (and in-repo templates) atomically |
| **[`repair`](playbooks/repair.md)** | Restore a `broken` in-repo or external OFIDD setup non-destructively |
| **[`write`](playbooks/write.md)** | Write code, inline comments, docs, and Issues without creating drift |
| **[`guard`](playbooks/guard.md)** | Guard uncommitted or PR diffs before commit/merge |
| **[`audit`](playbooks/audit.md)** | Audit a full repository read-only first (e.g., on brownfield adoption, major refactors/rule changes, or pre-release) and migrate stale docs |

## Execution Rule

Select the matching playbook above, load it along with its referenced rules under `harness/` and `references/` and templates under `assets/templates/`, and apply them directly — `references/` owns core IDD methodology, `harness/` owns deployment-mode and repository-setup landing rules, `assets/templates/` owns concrete artifact schemas and fields, and `scripts/` owns deterministic helper scripts (e.g., template rendering and setup inspection).
