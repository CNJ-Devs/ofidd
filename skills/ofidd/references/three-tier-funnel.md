Owns: What / How / Why clarity standard, Three-Tier Information Filter, Single-Owner & structural rules, doc-header requirement, and exemptions.
Excludes: Doc-header fields (see ../assets/templates/doc-header.md), code marker syntax (see code-anchors.md), backlog governance (see issue-governance.md), and pre-code alignment (see pre-code-alignment.md).
Recheck when: Changing tier boundaries, doc-header rules, single-owner rules, or exemption categories — edit only if invariants are invalidated; never manufacture a text diff.

# Three-Tier Information Funnel

Coding agents imitate existing codebase patterns blindly. If a repository contains drifted documentation, narration comments, or opaque workarounds, agents treat that noise as the standard. Conversely, stripping all prose destroys constraints that code cannot express.

Every durable codebase artifact must allow humans and agents to determine three things quickly, accurately, and unambiguously:
- **What** — what it is (purpose and contract).
- **How** — how it works (mechanics, flow, and structure).
- **Why** — why it exists or is shaped this way (external constraints, trade-offs, and past-bug lessons).

Code, inline comments, and standalone docs achieve this clarity **together** — they are **not** a rigid 1-to-1 mapping where each dimension belongs exclusively to one medium. Which medium carries a given piece of *What*, *How*, or *Why* is decided solely by inferability and scope through the Three-Tier Filter below.

## Three-Tier Filter

Apply this filter in strict order before writing any text in any repository file:

### Tier 1 — Code Explains It → Zero Text

Write **nothing** in any repository doc, comment, or docstring (e.g., `README.md`, the canonical agent entrypoint, standalone spec docs, ADRs) that can be derived directly by reading code, types, routes, or config schemas.

**Make contract structure verifiable.** When introducing or refactoring a standalone contract (e.g., a configuration format or event payload) with no typed representation, express mechanically checkable structure in an artifact native to the repository's stack (e.g., code types or a schema). Enforce it through tooling or CI. Never mirror it in a prose field table.

Never add a parallel schema when strongly typed code already owns the structure. Keep typeless declarative infrastructure and gateway configs under Tier 2. Do not force a schema where none fits the stack or before an exploratory contract stabilizes.

Beside each non-obvious field, use native comments or annotations (e.g., `description`) to explain only the *What* and invariants that names and types leave unclear. Skip self-explanatory fields and constraints already enforced. Only if the format supports neither comments nor annotations should the owning doc briefly supply the missing field meaning without repeating the structure. Reserve Tier-3 contract docs for cross-file, semantic, or behavioral invariants the artifact cannot enforce.

Banned Tier-1 content:
- Directory trees, file rosters, and module/symbol inventories.
- **SSOT duplicates**: digests, version numbers, default values, port tables, or env var lists mirrored outside their authoritative config or schema.
- Line-by-line narration comments (e.g., `// increment counter`, `// check if user exists`).
- Stale codenames, historical migration chatter, and dated PoC/benchmark logs.
- Tracked future-state or backlog docs and in-doc backlog sections, classified by nature rather than filename (e.g., `ROADMAP.md` or known-issue lists) — those belong in [Issue Governance](issue-governance.md).
- **Cross-file navigation prose**: Following types, callers, validation, or symbol references across files is normal code reading, not "missing context" justifying a comment or doc.
- **Factually accurate but redundant prose**: Admission ≠ requirement — permitting a Tier-2 or Tier-3 note never makes it mandatory; reject accurate text that code already expresses.

### Tier 2 — Implementation-Coupled Non-Inferable Context → Inline Comments

Place concise inline comments **directly beside** non-obvious code or configuration whenever renaming, typing, or refactoring cannot unambiguously convey any missing *What*, *How*, or *Why*:
- Concurrency races, state-machine ordering invariants, subtle API quirks, compatibility shims, and non-obvious trade-offs from real past regressions.
- Opaque regexes, algorithms, wire layouts, or intended contracts vs. accidental behavior that reading the implementation alone cannot reliably establish.
- **Typeless declarative infra and gateway configs** (e.g., `Dockerfile*`, `compose*.yml`, `Caddyfile*`, edge proxies, CI/IaC workflows) where agents frequently break omitted fields, dual networks, header rewrites, or manual redirects.

Whenever clarity can be achieved by renaming symbols or extracting a small helper instead of writing a comment, prefer the code change and delete the comment. Do not turn a one-off reviewer misreading into a permanent code comment unless a lasting understanding gap exists; keep one-off PR scope boundaries in PR `Out of Scope` or review replies.

### Tier 3 — Implementation-Independent Invariants → Standalone Docs

Keep standalone documentation strictly for active, cross-cutting context that cannot live inside a single source file:
- Hard security, safety, or compatibility red lines.
- Macro architectural boundaries and motivation (why the system is shaped this way).
- Non-inferable CLI check entrypoints and manual operational runbooks.

Default canonical hierarchy (only add lower layers when genuinely needed):
1. Canonical agent entrypoint (default `AGENTS.md`, or the team's chosen single file) — active red lines and verification command index. Never split or duplicate shared rules across multiple agent instruction files. If a host tool requires an additional filename (e.g., `CLAUDE.md`), keep it strictly as a one-line pointer (e.g., `@AGENTS.md`) or symlink.
2. `README.md` — human overview, installation, and manual runbooks.
3. Standalone spec docs (e.g., under `docs/` or `references/`) — deep cross-cutting specifications linked from upper docs.

- **Anti-policy-inflation**: A single bug or correction is not a trigger to append permanent rules to the canonical agent entrypoint. Fix recurring issues via clearer code, types, tests, or local Tier-2 context first; global policy additions require explicit agreement.
- **Abstract, positive-first normative rules**: Express durable normative rules (policies, specs, governance rules, and agent skills) as concise, abstract principles specifying the desired contract rather than patching individual counterexamples into rule prose. When removing an unwanted carve-out or legacy behavior, delete it and close any remaining genuine gap positively, reserving explicit prohibitions for core safety, security, or fail-closed red lines.

## Single-Owner & Structural Rules

- **Single-Owner Rule**: Every invariant, contract, policy, checklist, or shared workflow boilerplate has **one** canonical home. Other files may link to that canonical file; never copy or restate it. When sibling files or workflows share rules, checklists, or procedures (e.g., repeated setup checks, rollback steps, or validation boilerplate), converge instead of maintaining parallel copies: either keep the content in one owner and reference it, or extract only the shared core to a shared layer that all siblings point to while leaving genuinely distinct deltas local. Do not force brittle over-indirection — keep legitimate thin routing lines (e.g., a one-line dispatch), preserve one-way dependency boundaries in both links and semantics (shared lower layers stay caller-neutral and never embed caller-specific workflow steps), never create empty or trivial pass-through files, and respect host-required pointers/symlinks and the exemptions below. If neither consolidation nor extraction is viable in a rare case, state briefly why the duplicate remains.
- **External Contracts by URL Only**: Reference external authoritative specs or docs via direct URLs; never copy external prose into the repository, even across access boundaries.
- **Minimal Doc Header**: Every standalone Tier-3 spec doc (excluding `README.md`, the canonical agent entrypoint, and the repository OFIDD rules entrypoint per [Project Config & Sync](project-config.md), regardless of directory — e.g., under `docs/` or `references/`) starts with the header template in [`doc-header.md`](../assets/templates/doc-header.md). Rechecking does not force an edit: if the owned invariants still hold after a trigger, leave the document untouched.
- **No Empty Placeholder Docs**: Never scaffold blank stub docs (e.g., "TBD", empty headings) during project setup. Create a Tier-3 document only when real, active invariants exist.

## Exemptions

1. **Non-inferable CLI entrypoints and manual runbooks** remain Tier 3 (cite the base config; list target deltas only).
2. **Cross-language specifications** remain Tier 3 alongside optional single-language starter scripts (prune drifted snippets only).
3. **Distributable agent skill or prompt bundles (e.g., `skills/*`)** retain self-contained runtime contracts and guardrails (exempt from Tier-1 prose stripping; still subject to internal deduplication, source-drift, and concise rule-authoring checks).
4. **Comment-free data formats and explicit example templates** (e.g., strict `.json`, lockfiles, `.env.example`, `*.example.*`) are exempt from comment and default-duplication rules.
5. **Defense-in-depth critical invariants** may coexist as a Tier-3 macro red line plus a Tier-2 local inline comment beside the enforced site.
6. **Test-locked documentation anchors (`TEST-LOCKED`)**: Headings, tool names, or flags asserted by automated tests stay intact unless paired with a test update.
