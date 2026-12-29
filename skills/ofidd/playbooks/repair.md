# `repair` — Restore OFIDD Setup Integrity

Load [Project Config & Sync](../harness/project-config.md). Limit repairs strictly to OFIDD setup integrity (codebase or doc drift stays under [`guard`](guard.md) / [`audit`](audit.md)).

## Workflow

1. **Diagnose Setup State (Read-Only First)**
   - Run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 (omitting `--target-ref` when diagnosing strictly offline at an older recorded `ref` whose local templates differ from the installed skill).

2. **Route & Confirm Before Mutating**
   - Handle `sandboxBlocked: true` and any non-blocking `dormantExternalDrafts` reminder per [Project Config & Sync](../harness/project-config.md) before mutating.
   - **Non-`broken` states (zero edits)** — On `up-to-date`, exit; on `uninitialized`, inform the user and offer [`init`](init.md); on `outdated`, inform the user that setup is intact (`outdated`, not broken) and offer [`upgrade`](upgrade.md); on `blocked`, fail closed without target-repo writes.
   - **`broken` — External mode**: Show a non-destructive external-only plan resolving the diagnosed breakage per [Project Config & Sync](../harness/project-config.md) (including owner-confirmed `rulesFile`/`globalRulesFile`/`localRulesFile`/`rollbackCheckScript`/`changeTieringPolicyFile` remediation or rebinding an unsafe external dir) while preserving valid preferences, and wait for confirmation.
   - **`broken` — In-repo mode**:
     - Classify recovery as **metadata-only** (valid complete `.ofidd/config.json` and intact non-`null` templates — e.g., entrypoint pointer, `.gitignore`, local config, or owner-confirmed `rulesFile`/`globalRulesFile`/`localRulesFile`/`rollbackCheckScript`/`changeTieringPolicyFile` fixes) or **template/config recovery** (templates must be restored or `.ofidd/config.json` rebuilt/completed).
     - Use the valid recorded `ref`; when template/config recovery runs under a different installed immutable `ref`, offer staying at recorded `ref` vs. atomic repair-and-upgrade per [`upgrade`](upgrade.md) step 2 (or resolve a `ref` per [Project Config & Sync](../harness/project-config.md) if none is valid).
     - Present a non-destructive plan preserving valid settings, customized templates, and custom labels, and wait for confirmation and owner resolution of any unsafe targets/parents or invalid configs/`rulesFile`/`globalRulesFile`/`localRulesFile`/`rollbackCheckScript`/`changeTieringPolicyFile`.

3. **Reconcile Non-Destructively**
   - Follow atomic writes, rollback, and backup cleanup per [Project Config & Sync](../harness/project-config.md).
   - **External mode (`activeMode: "external"`)**: Repair or rebuild only `<external-dir>/config.json` (and move/rebind external workspace if unsafe, or apply owner-confirmed `rulesFile`/`globalRulesFile`/`localRulesFile`/`rollbackCheckScript`/`changeTieringPolicyFile` remediation) preserving valid external settings including `autonomy` per [Project Config & Sync](../harness/project-config.md), with zero writes to the target repository.
   - **In-repo mode (`activeMode: "in-repo"`)**:
     - **Metadata-only repair** → Skip template rendering and apply only the non-template fixes below (entrypoint pointer, `.gitignore`, owner-confirmed `rulesFile`, `rollbackCheckScript`, or `changeTieringPolicyFile` update/removal in `.ofidd/config.json`, or owner-confirmed local-config / local-overlay remediation).
     - **Template/config recovery (or confirmed repair-and-upgrade)** → Use only the confirmed target `ref`'s renderer (never a newer installed renderer when staying at an older recorded `ref`) and follow [`upgrade`](upgrade.md) step 3's direct-overwrite vs. safe `<tmp>` reconciliation branches with these recovery deltas:
       - Direct `--out .` also covers missing non-`null` managed templates (omitting `--overwrite` when no target templates exist on disk) when all other direct-branch conditions in [`upgrade`](upgrade.md) step 3 hold, while missing/invalid/incomplete `.ofidd/config.json` rebuilds or any `unsafe` managed template require the safe `<tmp>` branch.
       - Inside `<tmp>` reconciliation, restore missing templates (and leave unmodified `equal` templates untouched when staying at the recorded `ref`, copying unmodified recorded-baseline templates only on a confirmed repair-and-upgrade).
     - Restore any missing OFIDD pointer in the canonical entrypoint ([`init`](init.md)), reconcile tracked `.ofidd/.gitignore` per [Project Config & Sync](../harness/project-config.md#4-non-destructive-sync), and resolve any root `.gitignore` conflict ignoring `.ofidd/` without clobbering user content.
     - Atomically write or rebuild `.ofidd/config.json` when missing, invalid, or changed (preserving valid settings including `autonomy` and applying confirmed changes per [Project Config & Sync](../harness/project-config.md)). Modify `.ofidd/config.local.json` only for owner-confirmed remediation of a regular invalid file; fail closed on unsafe targets or parent directories per [Project Config & Sync](../harness/project-config.md).
     - For host-native Issues, if authorized, sync [labels](../assets/templates/labels.yml) per [Project Config & Sync](../harness/project-config.md).

4. **Verify**
   - In **external mode**, re-run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 (confirming `intact: true`, `reasons: []`, and `footprintLeaks: []`) and validate `<external-dir>/config.json` per [Project Config & Sync](../harness/project-config.md).
   - In **in-repo mode (metadata-only repair)**: Skip template rendering and `--check`; re-run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) per [`init`](init.md) step 1 (passing `--target-ref <ref>` only when matching the active renderer; confirming `intact: true`, `reasons: []`), run post-mutation validation per [Project Config & Sync](../harness/project-config.md), and check relative links in modified docs.
   - In **in-repo mode (template/config recovery or repair-and-upgrade)**: Verify per [`init`](init.md) step 7 using the confirmed target `ref`'s renderer (treating preserved `equal`/`equal_to_target` templates as untouched under its `--check` skip rule, and ignoring retained obsolete `extra` files).
   - Offer [`guard`](guard.md) or [`audit`](audit.md) separately for unrelated code or doc drift noticed during inspection.
