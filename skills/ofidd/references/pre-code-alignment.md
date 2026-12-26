Owns: Untracked pre-implementation alignment materials (suggested breakdown), alignment discipline, and Git-tracking boundary / retirement rules.
Excludes: Tracked documentation tiers (see three-tier-funnel.md), backlog tracking (see issue-governance.md), and post-implementation proof (see evidence-trail.md).
Recheck when: Changing pre-code alignment guidance, authority boundaries, or Git-tracking boundary rules — edit only if invariants are invalidated; never manufacture a text diff.

# Pre-Code Alignment

Coding against ambiguous requirements leads to invented rules and rework; conversely, committing upfront design docs into Git turns them into shadow specs that drift from code. When a change's behavior, architecture, or UI/UX is not yet unambiguous, provide enough pre-code alignment materials outside Git tracking to derive concrete acceptance criteria and verification gates, and retire temporary artifacts once verified and landed.

## Suggested Reference Breakdown

The following three dimensions are a suggested way to organize pre-code alignment materials and check for missing context. Combine, omit, or add other materials (e.g., derived verification gates or migration checklists) as needed — during implementation, all provided materials serve as alignment references regardless of how they are split:
1. **Functional Specification** — Fulfills the behavioral role traditionally covered by a PRD: system behavior, domain objects and relations, permissions, state transitions, edge cases, and observable acceptance criteria. Excludes visual layout and implementation mechanics.
2. **Tech Plan** — How the change lands in the codebase and architecture: module boundaries, API and data contracts, state/concurrency mechanics, compatibility and migration order, and key trade-offs.
3. **UI/UX Anchor** — Fulfills the role of visual and interaction design specs (e.g., mocks, wireframes, or prototypes): layout, visual states, navigation, and interaction flows.

## Alignment Discipline

- **Raw sources beat summaries**: Read primary source documents directly; never treat an AI summary as authoritative over its underlying source.
- **Separate locked vs. open**: Explicitly distinguish locked product/architecture rules, implementation freedom, and deferred items (route deferred work to Issues via [Issue Governance](issue-governance.md)).
- **Lock cases before execution**: When deriving an untracked case matrix before implementation (e.g., acceptance checklists or blind-evaluation cases), keep it in untracked alignment materials and lock each expected verdict and any passing threshold before the first run — never set or relax expectations after seeing the output. (Tracked automated tests and fixtures are source code owned by the repository's test suite or deterministic verification gates, not alignment drafts; see [Evidence Trail](evidence-trail.md#5-boundaries).)
- **Consistency & authority boundary**: Minimize unnecessary overlap across materials and check for contradictions before coding. When materials conflict or a required product/architecture rule is missing, do not guess, pick a side, or invent rules — stop and escalate to the human owner.

## Boundary — Keep Out of Git Tracking

Alignment materials represent **Truth for That Moment**, not durable tracked repository state.

- Keep pre-code alignment files **out of Git tracking** so they never turn into a parallel shadow spec directory or a dual source of truth.
- Place local active-work alignment inputs strictly outside Git tracking — a gitignored repo folder (in-repo default `.ofidd/prep/`) or the active external prep directory per [Project Config & Sync](project-config.md) (following its sandbox fallback rules when out-of-repo writes are blocked) — ephemeral inputs only, never durable shared invariants.
- Keep temporary alignment artifacts intact during PR/MR review and retire them (including case matrices) once verified and landed on the default branch with proof per [Evidence Trail](evidence-trail.md). In external mode, remove only the landed worktree's drafts (leaving persistent external files and concurrent worktrees untouched); delete any user-approved blocked-sandbox in-repo fallback files **before** commit or PR/MR handoff per [Project Config & Sync](project-config.md).
- If specifications are maintained long-term outside the repository, running code remains authoritative for present state whenever conflicts arise.
