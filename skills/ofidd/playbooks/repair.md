# `repair` — Restore OFIDD Setup Integrity

Load [Project Config & Sync](../references/project-config.md). Limit repairs strictly to OFIDD setup integrity (codebase or doc drift stays under [`drift-guard`](drift-guard.md) / [`drift-audit`](drift-audit.md)).

## Workflow

1. **Diagnose Setup State (Read-Only First)**
   - Run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 (omitting `--target-ref` when diagnosing strictly offline at an older recorded `ref` whose local templates differ from the installed skill) to classify state, compare offline digests, and apply any active repository governance rules per [Project Config & Sync](../references/project-config.md).

2. **Route & Confirm Before Mutating**
   - **Non-`broken` states (zero edits)** — On `up-to-date`, exit; on `uninitialized`, inform the user and offer [`init`](init.md); on `outdated`, inform the user that setup is intact (`outdated`, not broken) and offer [`upgrade`](upgrade.md).
   - **`broken`** — Use the valid recorded `ref` for recovery (if templates must be restored and the installed skill is at a different immutable `ref`, ask whether to restore at the recorded `ref` or repair and upgrade atomically to the installed `ref`); otherwise resolve an immutable target `ref` per [Project Config & Sync](../references/project-config.md). Show a non-destructive plan preserving valid project settings, customized templates, and custom labels, and wait for confirmation and owner resolution of any unsafe targets/parents, invalid configs, or an invalid `rulesFile` (e.g., restoring the file vs. updating or removing `rulesFile` in `.ofidd/config.json`) before writing.

3. **Reconcile Non-Destructively**
   - Follow atomic writes, rollback, and backup cleanup per [Project Config & Sync](../references/project-config.md). **Render or write templates only when templates must be restored or upgraded** (using the confirmed target `ref`'s renderer — never mix a newer installed renderer into a non-template repair at the recorded `ref`):
     - **Only unmodified or missing templates, valid `.ofidd/config.json`, and no opt-outs** → Run `node <ofidd-skill-dir>/scripts/render-templates.mjs --host <host> --out . --overwrite` (omit `--overwrite` when none exist on disk).
     - **Any customization, opt-out, or missing/invalid `.ofidd/config.json` rebuild** → Render with `--host <host> --out <tmp>` outside Git tracking. Reconcile customizations per [Project Config & Sync](../references/project-config.md) before editing, copy only unmodified or missing templates, apply confirmed choices, leave opted-out and obsolete paths untouched, and remove `<tmp>` afterward.
     - **On a combined repair-and-upgrade** → Handle newly added paths and pre-existing conflicts on added paths per [`upgrade`](upgrade.md) step 3.
   - Restore any missing OFIDD pointer in the canonical entrypoint (see [`init`](init.md)), restore tracked `.ofidd/.gitignore` from [`ofidd.gitignore`](../assets/templates/ofidd.gitignore) non-destructively (preserving extra user lines and removing any rule that ignores tracked `.ofidd/` files), and resolve any root `.gitignore` conflict ignoring `.ofidd/` without clobbering user content. When `.ofidd/config.json` is missing, invalid, or changed, atomically write or rebuild it per [Project Config & Sync](../references/project-config.md) (preserving valid settings such as `$schema`, `host`, `skills`, and `rulesFile`); never overwrite `.ofidd/config.local.json`.
   - If authorized, sync [labels](../assets/templates/labels.yml) per [Project Config & Sync](../references/project-config.md).

4. **Verify**
   - Verify per [`init`](init.md) step 7 using the confirmed target `ref`'s renderer (ignoring retained obsolete `extra` files alongside unrelated ones) — or, when a non-template repair stays at an older recorded `ref` whose renderer is unavailable, re-run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) without `--target-ref` per [`init`](init.md) step 1 (confirming `intact: true`, `reasons: []`), check relative links in modified docs, and skip `--check`.
   - Offer [`drift-guard`](drift-guard.md) or [`drift-audit`](drift-audit.md) separately for unrelated code or doc drift noticed during inspection.
