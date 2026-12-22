---
name: ofidd-issue
description: >-
  Host-agnostic Issue workflow for OFIDD-governed repositories. Runs pre-issue
  admission checks (default-branch reality check and duplicate search), enforces
  outcome-first content restraint, orthogonal Type × Status labels, and
  two-layer Issue evidence, resolves commit-locked source anchors, checks
  TODO(#id)/FIXME(#id) liveness on transitions, and requires explicit preview
  confirmation before creating, promoting, parking, reopening, or closing
  Issues. Requires the `ofidd` skill.
---

# `ofidd-issue` — OFIDD Issue Operations

> **Prerequisite**: Load the `ofidd` skill as the canonical rule and template source — specifically `references/issue-governance.md`, `references/code-anchors.md`, `references/evidence-trail.md`, `references/project-config.md` (applying any active repository governance rules), `assets/templates/labels.yml`, and `assets/templates/issue-templates/`. Do not invent or restate parallel schemas here.

## Workflow

### 1. Resolve Target Repository & Operation
- Establish the explicit target repository (`[HOST/]OWNER/REPO`), default branch, and requested operation (**create**, **triage / promote to `status:ready`**, **park**, **reopen**, or **close**). Never assume `origin` on a fork or reuse another checkout's Issue number implicitly.
- Fetch the target repository's default branch before inspecting code (fetching never merges or rebases).
- Inspect the repository's active labels and configured Issue templates (e.g., `.github/ISSUE_TEMPLATE/`, `.gitlab/issue_templates/`, or platform equivalent; fall back to `ofidd`'s templates if none are installed). If required `type:*` / `status:*` labels are missing, report the gap rather than silently substituting ad-hoc labels.

### 2. Run Read-Only Pre-Action Checks
- **Before creating**: execute `ofidd`'s Pre-Issue Admission Gates (`references/issue-governance.md`) against the fetched default branch and live Git host (reality check with its `status:unconfirmed` exception, duplicate search across open and recently closed Issues, and scope isolation from any active PR/MR). Treat API or network errors as `UNVERIFIED` / blocked, never as "no duplicates found".
- **Commit-locked source anchors**: whenever citing source code, resolve an actual commit SHA on the default branch and confirm the referenced file, symbol/section, or line range exists on that commit before drafting (following `ofidd`'s `references/evidence-trail.md`).
- **Before promoting to `status:ready` or reopening to ready**: confirm every required readiness field from the matching Issue template is gathered so it can be consolidated into the Issue body (per `ofidd`'s Two-Layer Issue Evidence model).
- **Before closing or reconciling code anchors**: search the repository for `TODO(#id)` and `FIXME(#id)` markers referencing the Issue and handle them per `ofidd`'s `references/code-anchors.md` four-state liveness matrix. If remote Issue state cannot be queried, report `UNVERIFIED (offline)` explicitly; on hosts without a distinct closure reason, inspect closing comments or linked PRs/MRs rather than guessing.

### 3. Draft, Preview & Confirm
- Apply `ofidd`'s outcome-first content restraint (`references/issue-governance.md`) across all Issue types.
- Prepare the exact mutation proposal: target repository, operation (and Issue `#` when updating), title matching the repository's template prefix, exact mutually exclusive `type:*` + `status:*` label pair (removing any superseded label in the same dimension on transitions), and complete Markdown payload:
  - **Create**: body matching the active template (distinguishing human quick capture from the agent filing bar per `ofidd`'s `references/issue-governance.md`).
  - **State transition**: concise append-only transition comment with supporting evidence, plus the updated canonical Issue body whenever promoting or returning an Issue to `status:ready`.
- Show the complete preview to the user and await explicit confirmation before mutating the remote host. Reuse prior explicit authorization for the same scope; never treat silence, timeouts, or tool errors as approval.

### 4. Execute & Verify
- Submit multiline bodies and comments via the host CLI or API using structured arguments or temporary body files (never raw shell interpolation; keep temp files outside Git tracking and remove them after execution).
- Never edit already-closed Issues retroactively (per `ofidd`'s immutability rule in `references/evidence-trail.md`); reopen with transition evidence or append a forward-only comment instead.
- Read back the created or updated Issue's URL, state, labels, and body/comment to confirm they match the approved proposal. On uncertain creation responses, search existing Issues before retrying so duplicates are never created. Report any partial failure accurately.
- Once an Issue is in `status:ready` (and you are not mid-task on another change), optionally offer starting implementation under `ofidd` (`write`) — never begin code edits unprompted.
