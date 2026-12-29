Owns: Present-truth repo boundary, orthogonal Type × Status principle, outcome-first Issue content restraint, two-layer Issue evidence, status:ready gate, filing bars, and pre-issue admission gates.
Excludes: Concrete label definitions (see ../assets/templates/labels.yml), Issue form fields (see ../assets/templates/issue-templates/), code anchor syntax (see code-anchors.md), and PR/Git commit evidence (see evidence-trail.md).
Recheck when: Changing Issue taxonomy rules, content-restraint rules, readiness gate rules, transition evidence rules, filing bars, or pre-issue admission gates — edit only if invariants are invalidated; never manufacture a text diff.

# Issue Governance

## Present-Truth Repository Boundary

Git-tracked repository files store **present truth only** — working code, active shared configuration (keeping machine-local configuration overrides out of Git tracking), and active Tier-2/Tier-3 invariants.

All defects, partial regressions, tech debt, optimizations, and future capabilities live in **Issues**, never in tracked future-state docs or in-doc backlog sections — classified by nature rather than format or filename (e.g., roadmaps such as `ROADMAP.md`, or known-issue lists). Moving future-state lists outside the repo eliminates dual-source drift without suppressing backlog capture.

## Orthogonal Taxonomy (`Type × Status`)

Never mix *what kind of item it is* with *how complete its evidence is*. On the Git host (default), every Issue carries one mutually exclusive `type:*` label and one mutually exclusive `status:*` label as defined in [`labels.yml`](../assets/templates/labels.yml). When an external tracker is configured, use it for project Issue governance. Map its labels or fields to exactly one value per dimension, preserving the same meanings, readiness gates and evidence requirements. Keep open/closed state distinct from evidence status.

Each `type:*` maps to a template defining its fields and per-field requirements: [`bug.json`](../assets/templates/issue-templates/bug.json), [`improvement.json`](../assets/templates/issue-templates/improvement.json), and [`feature.json`](../assets/templates/issue-templates/feature.json).

> **Anti-misclassification rule**: Never file an unconfirmed, hard-to-reproduce, or intermittent failure under `type:improvement` just because the root cause is not yet localized. Keep its identity as `type:bug` and express uncertainty through `status:unconfirmed`.

## Outcome-First Content Restraint

Across all Issue types (`type:*`), keep Issues focused on **what must be true when done**, not how to code it: state the concrete problem or gap, the desired outcome, explicit scope boundaries (including non-goals), observed evidence, and observable acceptance criteria as applicable to the Issue type and lifecycle stage. Avoid bloating Issues with implementation blueprints or internal code designs unless a technical constraint is itself part of the required outcome (e.g., a mandated migration target, compatibility contract, or required structural end-state) or explicitly requested.

For non-trivial Issues, make acceptance criteria falsifiable. Cover **positive** behavior (what must succeed), **negative** behavior (what must be rejected or left untouched), and **boundary** behavior (what happens at relevant limits or transitions) where applicable. State concrete, measurable passing criteria or thresholds in the Issue body and keep detailed untracked case matrices in [pre-code alignment](pre-code-alignment.md#alignment-discipline).

## Two-Layer Issue Evidence Model

An Issue serves two audiences: **auditors** tracing why state changed over time, and **implementers** (humans or agents) picking up ready work without digging through twenty triage replies. IDD separates those concerns cleanly:

| Layer | Carrier | Responsibility | Rule |
| :--- | :--- | :--- | :--- |
| **Transition Trail** | **Timeline Comments** (append-only) | Prove *why* each lifecycle step happened | Every lifecycle transition (`unconfirmed → triage`, `→ ready`, `→ parked`, `reopen`, `close`) appends a concise comment with supporting evidence (e.g., intermittent logs, ruled-out paths, reopen repro, or manual-close rationale) — except when PR/MR auto-closure already records the closing link on the Issue timeline. |
| **Canonical Readiness Snapshot** | **Issue Body** (single-owner, updated on `status:ready`) | Self-contained readiness snapshot | Promoting an Issue to `status:ready` requires consolidating the readiness-required fields for that type (e.g., confirmed scope, observed/repro evidence, source anchor, and acceptance criteria — strictly following [Outcome-First Content Restraint](#outcome-first-content-restraint)) into the Issue body rather than leaving them scattered across timeline comments. Leave triage history, design brainstorming, and ruled-out paths in timeline comments. |

### `status:ready` Consolidation Bar

- **Hard gate**: Never assign `status:ready` until every `status:ready` field required by that type's template is consolidated into the Issue body.
- **Reopen loop**: Reopening a closed Issue adds transition evidence in a comment; returning it to `status:ready` refreshes the Issue body with updated evidence (including a current commit-locked source anchor when applicable).

## Human Quick Capture vs. Agent Filing Bar

- **Human Quick Capture** (`status:unconfirmed`): Humans who spot a transient UI or runtime problem mid-flow should capture it immediately instead of dropping it, filling only the required initial fields in [`bug.json`](../assets/templates/issue-templates/bug.json).
- **Agent-Filed Bug Reports**: Agents must satisfy the agent-filed confirmed-bug field requirements in [`bug.json`](../assets/templates/issue-templates/bug.json) up front, or explicitly mark `status:unconfirmed` when reporting an unlocalized external or intermittent observation.
- **Handling `status:unconfirmed` Bugs**: Never feed an unconfirmed bug straight into speculative root-cause fixes (manual or automated). When an intermittent failure cannot yet be reproduced reliably, a narrowly scoped diagnostic-only patch (e.g., targeted logging or instrumentation without altering business behavior) is acceptable to capture live evidence before promoting the Issue to `status:ready`.

## Pre-Issue Admission Gates

Before creating any Issue (especially during automated or agent-assisted workflows):
1. **Reality Check**: Verify the issue actually exists on the default branch (not already fixed or caused by stale local state), except for `status:unconfirmed` quick-capture reports of transient or intermittent observations that cannot yet be reproduced locally.
2. **Deduplication Search**: Search open and recently closed Issues first; update or reopen a matching Issue instead of creating duplicates.
3. **Scope Isolation**: Unrelated bugs discovered mid-task must be filed as separate Issues — never smuggle unrelated fixes into an active PR, and never leave silent bugs unfiled.

When live Issue tracker access is unavailable or a target is ambiguous, report live checks as `UNVERIFIED (offline)` while continuing static checks, block dependent mutations, and never substitute another service.

## Closing Issues

When a PR/MR resolves an Issue, link it per [Evidence Trail](evidence-trail.md) and clean up associated [code anchors](code-anchors.md). If merging does not close it automatically, close it on the service that owns the Issue with transition evidence linking back to the merged PR/MR.
