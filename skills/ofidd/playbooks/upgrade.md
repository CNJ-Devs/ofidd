# `upgrade` — Upgrade a Repository's OFIDD Setup & Templates

Load [Project Config & Sync](../references/project-config.md). Upgrades or switches this repository's pinned OFIDD `ref` and managed templates atomically (never modifies application code, project dependencies, or the globally installed skill).

## Workflow

1. **Diagnose Setup State (Read-Only First)**
   - Resolve the target immutable `ref` per [Project Config & Sync](../references/project-config.md), then run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 with `--target-ref <target-ref>` to resolve `activeMode`, classify state, compare offline digests or external binding integrity, inspect `targetDiff` (in-repo mode), and apply any active repository governance rules per [Project Config & Sync](../references/project-config.md).

2. **Route & Confirm Before Mutating**
   - Handle any sandbox block (`sandboxBlocked: true`) or non-blocking dormant-draft reminder (`dormantExternalDrafts !== false`: `true` when drafts exist, `null` when its inventory is blocked or unreadable) per [Project Config & Sync](../references/project-config.md) before mutating.
   - **Non-`outdated` states (zero edits)** — On `up-to-date`, exit; on `uninitialized`, inform the user and offer [`init`](init.md); on `broken`, do not upgrade directly — report the breakage and ask to run [`repair`](repair.md) first; on `blocked`, fail closed without target-repo writes.
   - **`outdated`** — Show the active mode, current and target `ref`, plus (in-repo mode) each template's status (including any obsolete paths removed in the target `ref`, noting they will not be deleted silently), and wait for user confirmation.

3. **Upgrade Atomically (Non-Destructive)**
   - Follow atomic writes, rollback, and backup cleanup per [Project Config & Sync](../references/project-config.md).
   - **External mode (`activeMode: "external"`)**: Atomically update only `ref` in `<external-dir>/config.json` per [Project Config & Sync](../references/project-config.md) (preserving valid settings such as `$schema`, `repoId`, `host`, `skills`, `rulesFile`, and `rollbackCheckScript`, keeping backups inside `<external-dir>`), making zero writes to the target repository and skipping template rendering, `.ofidd/.gitignore`, and label sync.
   - **In-repo mode (`activeMode: "in-repo"`)**: Using the target `ref`'s renderer:
     - **Only unmodified or newly added (absent on disk) templates and no opt-outs** → Run `node <ofidd-skill-dir>/scripts/render-templates.mjs --host <host> --out . --overwrite`.
     - **Any customization, pre-existing `equal_to_target`/`conflict`/`unsafe` target on an added path, or opt-out** → Render with `--host <host> --out <tmp>` outside Git tracking. Reconcile customizations and conflicts per [Project Config & Sync](../references/project-config.md) before editing, copy only unmodified or absent newly added templates, apply confirmed choices, leave `equal_to_target`, opted-out, and obsolete paths untouched, and remove `<tmp>` afterward.
     - If the target `ref`'s [`ofidd.gitignore`](../assets/templates/ofidd.gitignore) changes, update `.ofidd/.gitignore` non-destructively (preserving non-conflicting extra user lines while removing rules that ignore tracked `.ofidd/` files or negate required ignore entries); otherwise leave it intact.
     - Atomically update `.ofidd/config.json` per [Project Config & Sync](../references/project-config.md) (preserving valid settings such as `$schema`, `host`, `skills`, `rulesFile`, and `rollbackCheckScript`, and dropping obsolete keys from `templates`); never overwrite `.ofidd/config.local.json`.
     - If authorized, sync [labels](../assets/templates/labels.yml) per [Project Config & Sync](../references/project-config.md).

4. **Verify**
   - Verify per [`init`](init.md) step 7 using the target `ref`'s renderer when in-repo (confirming `state: "up-to-date"`; apply its `--check` skip rule across continuing and added templates — treating preserved `equal_to_target` templates as untouched — and ignore retained obsolete `extra` files alongside unrelated ones). In external mode, confirm `state: "up-to-date"` and `footprintLeaks: []` with zero writes to the target repository.
