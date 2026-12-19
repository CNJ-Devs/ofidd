Owns: PR verification principles, default-branch Git commit message principle, commit-locked source anchor syntax, and evidence boundaries (Git-tracking and immutability).
Excludes: PR section layout (see ../assets/templates/pull_request_template.md), commit message format (see ../assets/templates/commit-message.md), Issue taxonomy and two-layer Issue evidence (see issue-governance.md), and pre-code alignment materials (see pre-code-alignment.md).
Recheck when: Changing PR proof principles, Git commit message rules, source anchor syntax, or evidence boundaries — edit only if invariants are invalidated; never manufacture a text diff.

# Evidence Trail

IDD records verification evidence in **Git commit messages, PR bodies, and Issue timelines** rather than in tracked repository files. Artifacts such as logs, scratch reports, and screenshots only capture a single run — committing them pollutes the codebase, while discarding them leaves nothing to trace later.

*(For Issue timeline evidence, see [Issue Governance](issue-governance.md).)*

## 1. PR Description & Verification Proof

Follow the section structure and field-level instructions in [`pull_request_template.md`](../assets/templates/pull_request_template.md). Record objective verification proof against final `HEAD` (omitting items whose condition does not apply), confirm the checks in [Drift Rules](drift-rules.md) before review, and link or close related Issues in the PR body.

## 2. Git Commit Message

Pull Request threads live on the Git hosting platform; **Git commit messages travel with the repository offline forever**. Follow the commit message format in [`commit-message.md`](../assets/templates/commit-message.md) on commits landing on the default branch so `git blame` and `git log` stay self-contained.

- **`Refs:`**: Links the commit to the PR that introduced it. Because linked Issues are already recorded in the PR body, pointing here completes the `Commit → PR → Issue` chain without repeating them. Use `None` when no PR exists (e.g., initial repository setup).

## 3. Commit-Locked Source Anchors

Raw line numbers drift on the next unrelated commit. When citing code (e.g., in an Issue, PR description, or audit report), lock the anchor to a commit on the default branch using a single format (wrap it in inline backticks when embedding in prose):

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

## 4. Boundaries

- **One-off artifacts stay out of Git tracking**: Do not commit disposable verification outputs as tracked files (e.g., verification logs, throwaway repro scripts, scratch benchmark dumps, ad-hoc session reports, or manual test screenshots).
- **Real test fixtures stay tracked**: Automated test fixtures intentionally exercised by the test suite are source code, not scratch evidence.
- **Landed history stays immutable**: Never rewrite already-landed commits or edit merged PRs and closed Issues; address missing historical evidence forward-only (e.g., via a comment or follow-up Issue when risk remains), updating only active open PRs and Issues.
