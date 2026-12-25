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
- **Lock cases before execution**: When deriving test or evaluation cases before implementation, record the detailed case matrix in untracked alignment materials. Lock each expected verdict and any passing thresholds before the first run. Never set or relax expectations after seeing the output.
- **Consistency & authority boundary**: Minimize unnecessary overlap across materials and check for contradictions before coding. When materials conflict or a required product/architecture rule is missing, do not guess, pick a side, or invent rules — stop and escalate to the human owner.

## Boundary — Keep Out of Git Tracking

Alignment materials represent **Truth for That Moment**, not durable tracked repository state.

- Keep pre-code alignment files **out of Git tracking** so they never turn into a parallel shadow spec directory or a dual source of truth.
- If an agent needs local read access during active work, place temporary inputs outside Git tracking — either in a gitignored repo directory (in-repo mode, default `.ofidd/prep/`, or any ignored folder) or in the isolated out-of-repo `<external-dir>/prep/<worktree-branch-key>/` directory (external mode, per [Project Config & Sync](project-config.md)) — ephemeral inputs only, never durable shared invariants. When a sandbox blocks persistent out-of-repo writes, follow the sandbox fallback rules in [Project Config & Sync](project-config.md) (preferring session memory).
- Keep temporary alignment artifacts intact during any PR/MR review; retire them (including case matrices) from the active alignment workspace only once the change passes verification and lands on the default branch with proof in Git commit history (and the PR/MR when one exists, per [Evidence Trail](evidence-trail.md)). In external mode, remove only the landed worktree/branch's ephemeral drafts — never remove persistent external configuration, rules, rollback checks, or another concurrent worktree/branch's active drafts. For last-resort user-approved temporary in-repo fallback files under a blocked sandbox, delete them and verify clean `git status` **before** commit or PR/MR handoff rather than retaining them during review.
- If specifications are maintained long-term outside the repository, running code remains authoritative for present state whenever conflicts arise.
