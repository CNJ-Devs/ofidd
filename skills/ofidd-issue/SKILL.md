---
name: ofidd-issue
description: >-
  Host-agnostic Issue workflow for OFIDD-governed and external-mode repositories.
  Runs pre-issue admission checks (default-branch reality check and duplicate
  search), enforces outcome-first content restraint, honors upstream templates
  and labels in external mode or orthogonal Type × Status governance in-repo,
  resolves commit-locked source anchors, checks Issue-linked TODO/FIXME liveness
  on transitions, and checks stage authorization before mutating Issues.
  Requires the `ofidd` skill.
---

# `ofidd-issue` — OFIDD Issue Operations

> **Prerequisite**: Load the `ofidd` skill as the canonical rule and template source — specifically `references/issue-governance.md`, `references/code-anchors.md`, `references/evidence-trail.md`, `references/inspection-criteria.md`, `harness/project-config.md` (applying any active repository governance rules and optional local overlays), `harness/external-mode.md` (when operating in external mode on a non-OFIDD repository), `assets/templates/labels.yml`, and `assets/templates/issue-templates/`. Do not invent or restate parallel schemas here.

## Workflow

### 1. Resolve Target Repository & Operation
- Establish the explicit target repository (canonical `repoId`), default branch, and active mode dynamically per `ofidd`'s `harness/project-config.md`, plus the requested operation (**create**, **triage / promote to `status:ready`**, **park**, **append a comment**, **reopen**, or **close**). Never assume `origin` on a fork or reuse another checkout's Issue reference implicitly.
- Resolve the active Issue tracker independently of the Git remote. For a configured `tracker`, identify the intended project and use available environment CLI or MCP tooling for new Issues, `TODO(<issue-ref>)` / `FIXME(<issue-ref>)` checks, and configured-tracker operations, while routing explicitly targeted existing Issues to their owning service. When a target is ambiguous or access is unavailable, apply `ofidd`'s `references/issue-governance.md` offline and mutation-blocking rule.
- Fetch the target repository's default branch before inspecting code (fetching never merges or rebases).
- Inspect the active tracker's labels or fields and Issue templates (e.g., `.github/ISSUE_TEMPLATE/`, `config.yml` or `.gitlab/issue_templates/` for host-native Issues). If absent, use `ofidd`'s templates only at draft time, writing zero repo files. In-repo, report missing labels or field mappings per `references/issue-governance.md` without inventing substitutes. In external mode on a non-OFIDD repository, follow `harness/external-mode.md`.

### 2. Run Read-Only Pre-Action Checks
- **Before creating**: execute `ofidd`'s Pre-Issue Admission Gates (`references/issue-governance.md`) against the fetched default branch and live Issue tracker (reality check with its `status:unconfirmed` exception, duplicate search across open and recently closed Issues, and scope isolation from any active PR/MR). Treat API or network errors as `UNVERIFIED (offline)` / blocked, never as "no duplicates found".
- **Commit-locked source anchors**: whenever citing source code, resolve an actual commit SHA on the default branch and confirm the referenced file, symbol/section, or line range exists on that commit before drafting (following `ofidd`'s `references/evidence-trail.md`).
- **Before promoting to `status:ready` or reopening to ready**: confirm every required readiness field from the matching Issue template is gathered so it can be consolidated into the Issue body (per `ofidd`'s Two-Layer Issue Evidence model).
- **Before closing, reopening or reconciling code anchors**: search the repository for `TODO(<issue-ref>)` and `FIXME(<issue-ref>)` markers referencing the Issue and handle them per `ofidd`'s `references/code-anchors.md` four-state liveness matrix (applying `harness/external-mode.md` §2 in external mode on non-OFIDD repositories). If remote Issue state cannot be queried, report `UNVERIFIED (offline)` explicitly; on trackers without a distinct closure reason, inspect closing comments or linked PRs/MRs rather than guessing.

### 3. Draft, Preview & Authorize
- Apply `ofidd`'s outcome-first content restraint (`references/issue-governance.md`) across all Issue types.
- Prepare the exact mutation proposal: target repository and tracker, operation (and full Issue reference when updating), title matching the active template or convention, labels or fields per the applicable governance rules (replace superseded values on transitions), and complete Markdown payload:
  - **Create**: body matching the active template (distinguishing human quick capture from the agent filing bar per `ofidd`'s `references/issue-governance.md`, and applying draft-time upstream adaptation on non-OFIDD repos in external mode per `ofidd`'s `harness/external-mode.md`).
  - **State transition**: concise append-only transition comment with supporting evidence, plus the updated canonical Issue body whenever promoting or returning an Issue to `status:ready` (where permitted).
- In external mode, verify the drafted Issue payload against `ofidd`'s `harness/external-mode.md` Zone 4 zero-footprint checks before presenting the preview; block any leak until removed.
- Apply `ofidd`’s `harness/project-config.md` §10 to the complete preview for `issue` authorization, circuit breakers, audit receipt and interactive or headless handoff.

### 4. Execute & Verify
- Recheck the target and §10 conditions immediately before the tracker write. Submit multiline bodies and comments via structured CLI/API arguments, stdin, or temporary body files (never raw shell interpolation; place any temp file in the active runtime directory per `ofidd`'s `harness/project-config.md` and `references/evidence-trail.md` §5 and delete after execution).
- Never edit already-closed Issues retroactively (per `ofidd`'s immutability rule in `references/evidence-trail.md`); reopen with transition evidence or append a forward-only comment instead.
- Read back the created or updated Issue's reference, URL, state, labels or fields, and body/comment to confirm they match the authorized proposal. On uncertain creation responses, search existing Issues before retrying so duplicates are never created. Report any partial failure accurately.
- Once an Issue is in `status:ready` (and you are not mid-task on another change), optionally offer starting implementation under `ofidd` (`write`) — never begin code edits unprompted.
