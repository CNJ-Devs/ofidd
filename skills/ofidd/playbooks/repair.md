# `repair` — Restore OFIDD Setup Integrity

Load [Project Config & Sync](../references/project-config.md). Limit repairs strictly to OFIDD setup integrity (codebase or doc drift stays under [`drift-guard`](drift-guard.md) / [`drift-audit`](drift-audit.md)).

## Workflow

1. **Diagnose Setup State (Read-Only First)**
   - Run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 (omitting `--target-ref` when diagnosing strictly offline at an older recorded `ref` whose local templates differ from the installed skill) to classify state, compare offline digests, and apply any `extraRules.repair` from a valid `ofidd.json`.

2. **Route & Confirm Before Mutating**
   - **Non-`broken` states (zero edits)** — On `up-to-date`, exit; on `uninitialized`, inform the user and offer [`init`](init.md); on `outdated`, inform the user that setup is intact (`outdated`, not broken) and offer [`upgrade`](upgrade.md).
   - **`broken`** — Classify recovery as **metadata-only** (valid complete `ofidd.json` and all non-`null` templates intact — e.g., only the entrypoint pointer, `.gitignore`, or local config needs fixing) or **template/config recovery** (templates must be restored or `ofidd.json` rebuilt/completed). Use the valid recorded `ref` for recovery — if template/config recovery is needed while the installed skill is at a different immutable `ref`, ask whether to recover at the recorded `ref` or run an atomic repair-and-upgrade to the installed `ref`; when `ofidd.json` has no valid `ref`, resolve an immutable target `ref` per [Project Config & Sync](../references/project-config.md). Show a non-destructive plan preserving valid project settings, customized templates, and custom labels, and wait for confirmation and owner resolution of any unsafe targets/parents or invalid configs before writing.

3. **Reconcile Non-Destructively**
   - Follow atomic writes, rollback, and backup cleanup per [Project Config & Sync](../references/project-config.md).
   - **Metadata-only repair** → Skip template rendering and apply only the non-template fixes below (entrypoint pointer, `.gitignore`, or owner-confirmed local-config remediation).
   - **Template/config recovery (or confirmed repair-and-upgrade)** → Use only the confirmed target `ref`'s renderer (never a newer installed renderer when staying at an older recorded `ref`):
     - **Direct overwrite** *(valid complete `ofidd.json`, no customizations or opt-outs, and every newly added path, if any, is `missing` or `equal_to_target`)* → Run `node <ofidd-skill-dir>/scripts/render-templates.mjs --host <host> --out . --overwrite` (omit `--overwrite` when none exist on disk).
     - **Safe `<tmp>` reconciliation** *(all other cases — including any customization, opt-out, missing/invalid/incomplete `ofidd.json` rebuild, or `conflict`/`unsafe` newly added path)* → Render with `--host <host> --out <tmp>` outside Git tracking, reconcile customizations and conflicts per [Project Config & Sync](../references/project-config.md) before editing, copy only unmodified, missing, or absent newly added templates (leaving `equal_to_target`, opted-out, and obsolete paths untouched), apply confirmed choices, and remove `<tmp>` afterward.
     - On a combined repair-and-upgrade, apply [`upgrade`](upgrade.md) step 3's added/obsolete path rules within the matching branch above.
   - Restore any missing OFIDD pointer in the canonical entrypoint (see [`init`](init.md)) and required `.gitignore` entries without clobbering user content. When `ofidd.json` is missing, invalid, or changed, atomically write or rebuild it per [Project Config & Sync](../references/project-config.md) (preserving valid settings such as `$schema`, `host`, `workspaceDir`, `skills`, and `extraRules`); never overwrite `ofidd.local.json`.
   - If authorized, sync [labels](../assets/templates/labels.yml) per [Project Config & Sync](../references/project-config.md).

4. **Verify**
   - Verify per [`init`](init.md) step 7 using the confirmed target `ref`'s renderer (ignoring retained obsolete `extra` files alongside unrelated ones) — or, on a **metadata-only repair** staying at an older recorded `ref` whose renderer is unavailable, re-run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) without `--target-ref` per [`init`](init.md) step 1 (confirming `intact: true`, `reasons: []`), check relative links in modified docs, and skip `--check`.
   - Offer [`drift-guard`](drift-guard.md) or [`drift-audit`](drift-audit.md) separately for unrelated code or doc drift noticed during inspection.
