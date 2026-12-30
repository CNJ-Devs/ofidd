# `upgrade` — Upgrade a Repository's OFIDD Setup & Templates

Load [Project Config & Sync](../harness/project-config.md). Upgrades or switches this repository's pinned OFIDD `ref` and managed templates atomically (never modifies application code, project dependencies, or the globally installed skill).

## Workflow

1. **Diagnose Setup State (Read-Only First)**
   - Resolve the target immutable `ref` per [Project Config & Sync](../harness/project-config.md). Ask the owner if the target is missing or ambiguous.
   - Run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 with `--target-ref <target-ref>`.

2. **Route & Confirm Blocking Decisions Only**
   - Handle `sandboxBlocked: true` and any non-blocking `dormantExternalDrafts` reminder per [Project Config & Sync](../harness/project-config.md) before mutating.
   - **Non-`outdated` states (zero edits)** — On `up-to-date`, exit; on `uninitialized`, inform the user and offer [`init`](init.md); on `broken`, do not upgrade directly — report the breakage and ask to run [`repair`](repair.md) first; on `blocked`, fail closed without target-repo writes.
   - **`outdated` without an explicit upgrade or version switch request** — Report the active mode, current → target `ref`, and any detected conflicts. Offer `upgrade` and stop with zero edits.
   - **`outdated` with an explicit upgrade or version switch request** — Confirm first if the change would be an unrequested downgrade or if the owner requested an upgrade without naming the target and version order cannot be verified. An explicit switch or downgrade to a named `ref` already confirms the direction.
     - **External mode** — Proceed directly to step 3 only after a complete footprint scan with `footprintLeaks: []`. If the scan finds leaks, is incomplete, or cannot be read, report the problem and stop before updating the external config.
     - **In-repo mode** — Run these read-only checks and proceed directly to step 3 if clear. For any flagged conflict, show the affected paths or labels and wait for the owner's decision **before any writes**.
       - **Templates** — Flag customizations (`templates[path].status: "different"`), `targetDiff.added` entries with `diskStatus` of `conflict` or `unsafe`, and every `targetDiff.obsolete` path. Require owner resolution of unsafe targets or parents. Continuing `null` opt-outs and added `equal_to_target` files need no confirmation and stay untouched via step 3's `<tmp>` branch.
       - **Ignore rules** — If `.ofidd/.gitignore` already satisfies the target `ref`'s required [ignore entries](../assets/templates/ofidd.gitignore), plan no changes. Otherwise evaluate the effective rules with the proposed additions. Flag any update that would alter or remove a user line or ignore any tracked `.ofidd/` file, including a tracked `rulesFile`, `rollbackCheckScript`, or `changeTieringPolicyFile`. Purely additive updates passing both checks need no confirmation.
       - **Labels** — For host-native Issues only (no configured `tracker`), attempt a best-effort inspection of remote labels when authorized. If inspection or sync is unavailable (e.g., offline, unauthenticated, or lacking permission), skip sync without blocking the local upgrade and record the reason for step 4. Otherwise compare against the target [`labels.yml`](../assets/templates/labels.yml) per [Project Config & Sync §4](../harness/project-config.md#4-non-destructive-sync). Plan missing labels and skip identical ones without prompting. Flag only proposed changes to customized OFIDD labels for owner confirmation.
   - **During `repair`** — When offering the recorded `ref` versus atomic repair-and-upgrade, show the proposed `ref` change and applicable conflicts in the repair plan. Flag any downgrade or unverifiable direction and confirm the plan even if conflict-free.

3. **Upgrade Atomically (Non-Destructive)**
   - Follow atomic writes, rollback, and backup cleanup per [Project Config & Sync](../harness/project-config.md).
   - **External mode (`activeMode: "external"`)**: Atomically update only `ref` in `<external-dir>/config.json` per [Project Config & Sync](../harness/project-config.md) (preserving valid settings including `autonomy`), with zero writes to the target repository.
   - **In-repo mode (`activeMode: "in-repo"`)**: Using the target `ref`'s renderer:
     - **Only unmodified or newly added (absent on disk) templates and no opt-outs** → Run `node <ofidd-skill-dir>/scripts/render-templates.mjs --host <host> --out . --overwrite`.
     - **Any customization, pre-existing `equal_to_target`/`conflict`/`unsafe` target on an added path, or opt-out** → Render with `--host <host> --out <tmp>` outside Git tracking. Reconcile customizations and conflicts per [Project Config & Sync](../harness/project-config.md) before editing, copy only unmodified or absent newly added templates, apply confirmed choices, leave `equal_to_target` and opted-out paths untouched, and remove `<tmp>` afterward.
     - Retain obsolete files on disk unless the owner explicitly confirmed their removal in step 2.
     - Reconcile `.ofidd/.gitignore` per [Project Config & Sync §4](../harness/project-config.md#4-non-destructive-sync) only for updates identified in step 2. Otherwise leave it intact.
     - Atomically update `.ofidd/config.json` per [Project Config & Sync](../harness/project-config.md) (preserving valid settings such as `$schema`, `host`, `tracker`, `skills`, `autonomy`, `rulesFile`, `rollbackCheckScript`, and `changeTieringPolicyFile`, and dropping obsolete keys from `templates`); never overwrite `.ofidd/config.local.json` or `.ofidd/rules.local.md`.

4. **Verify**
   - Verify per [`init`](init.md) step 7 using the target `ref`'s renderer when in-repo (confirming `state: "up-to-date"`; apply its `--check` skip rule across continuing and added templates — treating preserved `equal_to_target` templates as untouched — and ignore retained obsolete `extra` files alongside unrelated ones). In external mode, confirm `state: "up-to-date"` and `footprintLeaks: []` with zero writes to the target repository.
   - After local verification succeeds (in-repo mode with host-native Issues only), for authorized sync verified in step 2, create missing OFIDD labels and apply owner-confirmed changes per [Project Config & Sync §4](../harness/project-config.md#4-non-destructive-sync); otherwise skip sync. If a remote write fails, record the reason and any partial changes for the receipt below without reverting the verified local upgrade.
   - On success, give a concise **upgrade receipt** with the active mode, old → new `ref`, the applicable outcome, and label sync status — `synced` for completed changes, `unchanged` when no changes were needed or approved, `unverified` with the reason and any partial changes when sync was unavailable or failed, or `skipped` for external mode or a configured `tracker`.
     - **External** — Updated external config path and zero target-repository writes.
     - **In-repo** — Updated and unchanged paths, continuing `null` opt-outs, preserved `equal_to_target` paths, obsolete paths dropped from management (retained on disk, already absent, or removed with confirmation), and `.ofidd/.gitignore` changes or unchanged status.
