Owns: Verification gates, independent white-box review discipline, rollback and recovery evidence, PR/MR and default-branch commit content, commit-locked source anchors, and evidence boundaries (Git tracking and immutability).
Excludes: Concrete rollback-check discovery mechanics, PR/MR section layout (see ../assets/templates/pull_request_template.md), commit message format (see ../assets/templates/commit-message.md), Issue taxonomy and two-layer Issue evidence (see issue-governance.md), and pre-code alignment materials (see pre-code-alignment.md).
Recheck when: Changing verification gates, white-box review discipline, rollback triggers or recovery records, PR/MR proof, commit rules, source anchor syntax, or evidence boundaries — edit only if invariants are invalidated.

# Evidence Trail

IDD records verification evidence in **Git commit messages, PR/MR bodies, and Issue timelines** rather than in tracked repository files. Artifacts such as logs, scratch reports, and screenshots only capture a single run — committing them pollutes the codebase, while discarding them leaves nothing to trace later.

*(For Issue timeline evidence, see [Issue Governance](issue-governance.md).)*

## 1. Verification Gates

A **verification gate** is any objective, repeatable check verifying that a change meets its behavioral, contract, or safety bar. IDD verification runs along **two independent parallel tracks** — each evaluated on its own applicability:

1. **Deterministic checks**: repository-configured deterministic checks (e.g., build, lint, typecheck, automated tests, CI or diff/ratchet gates, or an external verification-gate runner) plus any change-specific deterministic acceptance gates derived from available context and [Pre-Code Alignment](pre-code-alignment.md). When a change introduces or alters non-trivial deterministic behavior, per-change acceptance gates may be derived and locked before coding and evaluated alongside baseline checks after coding; after verification, only checks warranted for ongoing protection are promoted into tracked tests or permanent gates (all, a subset, or none), while disposable per-change gate specs and helpers stay out of Git tracking and are cleaned up per [§5](#5-boundaries).
2. **Zero-context blind evaluation**: triggered independently whenever a change introduces or alters behavior whose correctness requires semantic judgment (regardless of file type — e.g., normative docs, governance rules, prompts embedded in code, or Agent Skills). Run a **repeatable zero-context blind evaluation matrix** alongside any applicable deterministic checks (sizing the case set proportionally to the change):
   - **Black-box task execution**: Run realistic end-to-end inputs in a fresh, zero-context session containing only the target artifact(s) and case inputs, scoring actual behavior and outputs against [pre-locked expected verdicts](pre-code-alignment.md#alignment-discipline).
   - **Baseline comparison (control group)**: When modifying an existing behavioral artifact, run paired before-vs-after checks against the pre-change baseline on key target cases and negative controls to confirm genuine improvement without regression. Omit when creating a brand-new artifact (or compare against the unassisted default when meaningful).
   - **Regression vs. held-out generalization**: After any edit triggered by a failing candidate case, re-run the full locked/regression set and evaluate fresh, unseen held-out scenarios (pre-locked verdicts, including negative controls). Diagnose the root cause of every failing held-out case (using targeted reproduction when needed to separate reproducible defects from low-frequency stochastic variance): if diagnosis confirms a failing case relies solely on a premise that falls under an explicit non-goal or lies outside the artifact's declared scope or trust/operating boundary (as established before execution, not invented post-hoc) and exposes no underlying in-scope defect, treat it as an invalid test premise and replace it with a fresh valid in-scope case — or transparently exclude it before checking the locked threshold only when sufficient valid in-scope held-out coverage (including negative controls) still remains — rather than blocking delivery or forcing speculative hardening. If the remaining valid in-scope cases miss the pre-locked threshold (or regress in aggregate against baseline), or if any failing case violates an in-scope hard invariant (e.g., safety, authorization, data integrity, or attribution), exposes a reproducible in-scope regression or systemic defect, or (for an invalid-premise probe) exposes a confirmed underlying in-scope defect, fix the underlying defect(s), promote the failing in-scope case(s) (or a valid in-scope repro of any defect exposed by an invalid-premise probe) into the regression set, and pass a fresh unseen held-out run after the edit; if root cause remains uncertain after diagnosis, or if repeated fixes keep spawning same-class failure variants without converging (signaling an underlying structural flaw or misdrawn boundary), escalate to human decision rather than passing or stacking ad-hoc patches. Otherwise — when none of those blocking or escalation conditions apply and every remaining failure is confirmed to be a non-blocking miss within the locked tolerance (such as a known capability boundary or low-frequency stochastic variance) — the run passes without forced regression-set promotion, artifact edits, or another rework round.
   - **Concise reporting & boundaries**: Explain every sub-100% result — including each failing case's root cause, nature, and impact boundary — as well as any excluded or replaced invalid-premise held-out case and its pre-established boundary basis explicitly even under a relaxed pre-locked threshold or when remaining valid cases score 100%, and record noteworthy or recurring non-blocking misses in a separate tracker (e.g., follow-up Issue or independent evaluation set) to prevent silent accumulation. Report quantitative outcomes separately for locked/regression, held-out, and baseline runs (when applicable) against any locked threshold in PR/MR evidence, keeping detailed matrices and disposable fixtures out of Git tracking (see [§5](#5-boundaries)).

Changes that neither introduce nor alter behavior requiring semantic judgment (e.g., typo or formatting fixes, or semantics-preserving refactors) do not trigger a blind evaluation matrix.

Passing bar (tool- and runner-agnostic):
- **Fresh on final `HEAD`**: Run applicable gates after the final edit; results from an earlier commit or dirty pre-edit state do not count.
- **Fail-closed (no fake green)**: Skipped or bypassed checks, zero-check no-op runs, and unapproved weakening of existing tests or gates never count as passing (intentional weakening or gate policy changes require explicit human approval).
- **Objective proof recorded**: Record concrete verification outcomes — exact command(s) or gate runner invocation and observed result, concise blind-evaluation outcomes, or the factual basis when neither gate applies — in the PR/MR body and default-branch commit `Evidence:`. Keep raw logs, receipts, and screenshots out of Git tracking (see Boundaries below).

Verification gates are orthogonal to [Inspection Criteria](inspection-criteria.md) and to independent white-box review below: verification gates establish observable acceptance and safety behavior, inspection checks verify documentation, code-anchor, governance, and tracking hygiene, and white-box review verifies internal logic soundness and design fidelity.

### Independent White-Box Review

For non-trivial changes (skip trivial typo, formatting, or purely mechanical edits), black-box verification gates alone cannot prove semantic soundness, internal logic closure, or fidelity to the agreed technical path. Run an **independent white-box review** after applicable deterministic verification gates pass:

- **Independent, snapshot-bound, all-artifact coverage**: Do not rely solely on self-review by the author of the edits. Review an exact final snapshot independently across all changed artifacts — code logic, schemas/configs, and normative docs or comments — checking both semantic soundness (edge cases, error/concurrency paths, invariants) and bidirectional fidelity against raw primary [Pre-Code Alignment](pre-code-alignment.md) materials or the linked Issue (supplying the confirmed goal, declared trust/operating boundaries, and explicit non-goals up front, requesting separate in-scope vs. out-of-scope reporting, and never substituting a PR summary for primary sources).
- **Goal-bounded convergence & scope isolation**: Judge findings strictly by the linked Issue or confirmed alignment goal, declared trust/operating boundaries, and explicit non-goals — neither by which files were touched nor by an arbitrary round cap, staying anchored on the original goal across rounds rather than pivoting onto incidental prior-round fixes. Resolve every genuine in-scope defect before handoff (escalating to human decision if repeated fixes stall or keep spawning same-class variants without converging), isolate unrelated pre-existing debt on touched files into separate Issues per [Issue Governance](issue-governance.md), and dismiss hypothetical scenarios outside the stated threat model.
- **Verify claims before editing & re-green after every repair**: Treat review findings from any source (local reviewers, human peers, or external tools) as claims to verify against primary code and confirmed scope before modifying files (distinguishing confirmed fixes, declined false positives, deferred out-of-scope items, and owner decisions). Whenever any review-driven edit changes tracked files, **re-run affected deterministic verification gates to green on the updated snapshot** before starting the next review round, and ensure all applicable verification gates (including zero-context blind evaluation when semantic behavior changed, per **Fresh on final `HEAD`** above) pass freshly on final `HEAD` before PR/MR review handoff — keeping disposable review artifacts out of Git tracking per [§5](#5-boundaries).

## 2. PR/MR Description & Verification Proof

Follow the section structure and field-level instructions in [`pull_request_template.md`](../assets/templates/pull_request_template.md). Link or close related Issues in the PR/MR body. Report available results and identify pending checks, leaving them unchecked. By review handoff, record objective proof from applicable verification gates and any required independent white-box review against final `HEAD`, omit inapplicable items and complete both pre-review checks (verification gates and [Inspection Criteria](inspection-criteria.md)).

In **Linked Issues**, native Git host references and full [configured external keys](code-anchors.md) may coexist (e.g., `ENG-123` and `#456`). Distinguish resolved work from related or partial work for each Issue. Claim automatic closure only when verified for that Issue's integration. Otherwise follow [Issue Governance](issue-governance.md#closing-issues) for closure.

- **Content restraint (decision & proof only)**: Keep PR/MR descriptions strictly focused on decision rationale, scope boundaries, recovery proposals when required, and objective proof. Never mirror the Git diff (no per-file or per-function recaps), pad with background essays, leave unused optional stubs, or dump raw full logs into the body.

### Rollback and Recovery

Use two layers to decide whether the PR/MR needs a reviewable recovery proposal.

1. **Repository check** — A positive result from an optional repository-configured deterministic rollback check requires an explicit declaration. If the check matched a path but the entire change is provably safe to revert, a one-line justification suffices.
2. **Semantic review** — Even with a negative result or no check, require a plan whenever plain `git revert` cannot safely restore the pre-change state. Consider destructive changes, mutations to persisted or external state, and recovery steps that must run in order. Even additive changes can become unsafe to revert once new writes or consumers depend on them.

When either layer triggers, complete **Rollback / Recovery** with the justification above or the recovery steps and preconditions for running the old version again. If downgrade is unsafe, declare **forward-fix only** and give the repair path. When neither triggers, remove the section and omit `git revert` boilerplate.

Before merge, verify every testable recovery path and compatibility precondition through the repository's [verification gates](#1-verification-gates) (e.g., migration-and-revert or compatibility tests). Record commands and outcomes in **Verification Evidence**. For anything that cannot be tested before merge, state the preconditions and manual steps explicitly. Keep one-off scripts and logs out of PR/MR bodies and follow [§5](#5-boundaries) for Git tracking.

## 3. Git Commit Message

Pull Request and Merge Request threads live on the Git hosting platform. **Git commit messages travel with the repository offline forever**. Follow the commit message format in [`commit-message.md`](../assets/templates/commit-message.md) on commits landing on the default branch so `git blame` and `git log` stay self-contained.

- **Content restraint (compact offline record)**: Never copy the full PR/MR body into the commit message, repeat linked Issue closures already tracked on the PR/MR, or enumerate changed files or intermediate commit chatter.
- **`Refs:`**: Link the commit to the PR/MR that introduced it (`PR #<n>` or `MR !<n>`). The PR/MR body already links the Issues, completing the `Commit → PR/MR → Issue` chain. Use `None` when no PR/MR exists (e.g., initial repository setup).

### Authoritative Recovery Record

The default-branch commit's `Rollback:` is the single immutable offline source of recovery instructions after landing. Include it **only** when blind `git revert` is unsafe. Omit it whenever plain revert suffices, including justified repository-check hits. Never delegate recovery to a PR/MR link or repeat `Refs: PR #<n>` / `MR !<n>` inside it.

Adopt the approved [proposal](#rollback-and-recovery) or finalize the instructions at merge time for a squash or merge commit. For rebase, verify the record on each commit introducing the risk before it lands. Apply the same rule to direct commits with `Refs: None`. Keep long scripts and runbooks tracked in the repository and cite their paths in proposals and commits.

## 4. Commit-Locked Source Anchors

Raw line numbers drift on the next unrelated commit. When citing code (e.g., in an Issue, PR/MR description, or audit report), lock the anchor to a commit on the default branch using a single format (wrap it in inline backticks when embedding in prose):

```text
<short-or-full-commit-sha>:path/to/file.ext#<target>
```

Supported `<target>` forms (use the first that fits):
- **`#SymbolOrSection`** *(preferred)*: A named symbol (e.g., function, method, constant) or section (e.g., config block, heading).
- **`#L<line>` or `#L<start>-L<end>`**: A specific line or line range when no clear symbol or section exists, or when an exact span is needed.

Examples:
- `a1b2c3d:src/auth/session.ts#refreshAccessToken`
- `9f8e7d6:infra/Caddyfile#handle_api_proxy`
- `3c4d5e6:scripts/deploy.sh#L18-L25`

- **Optional clickable permalink**: Teams using a Git hosting web UI may optionally wrap the anchor as a clickable permalink pointing to the exact **full default-branch commit SHA** and verified line span (e.g., `[a1b2c3d:src/auth/session.ts#refreshAccessToken](https://<host>/<owner>/<repo>/blob/<full-commit-sha>/src/auth/session.ts#L42-L58)`), keeping the anchor syntax as the link label and verifying line numbers against that immutable commit rather than a dirty working tree.

## 5. Boundaries

- **One-off artifacts stay out of Git tracking**: Keep disposable verification and CLI artifacts (e.g., logs, gate receipts, disposable review scratch, disposable per-change gate specs/helpers, temporary payload files, throwaway repro scripts, scratch benchmark dumps, ad-hoc session reports, or manual test screenshots) out of Git tracking in a gitignored local folder or out-of-repo runtime location — preferring stdout or stdin/structured arguments when no file is needed — and clean up unpromoted disposable per-change verification artifacts once no longer needed.
- **Promoted tests, fixtures, and permanent gates stay tracked**: Automated tests, test fixtures, and permanent verification gates intentionally adopted into the repository's suite are source code, not scratch evidence.
- **Landed history stays immutable**: Never rewrite already-landed commits or edit merged PRs/MRs and closed Issues. Address missing historical evidence forward-only (e.g., via a comment or follow-up Issue when risk remains), updating only active open PRs/MRs and Issues.
