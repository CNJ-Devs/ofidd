<p align="center">
  <img src="assets/ofidd-banner.png" alt="OFIDD — Open Framework for Invariant-Driven Development" width="100%" />
</p>

<h1 align="center">OFIDD</h1>

<p align="center">
  <strong>Specs will drift. Trust what you ship.</strong><br />
  An open framework for Invariant-Driven Development (IDD) — keep your codebase self-explanatory, drift-free, and agent-ready without shadow spec folders.
</p>

<p align="center">
  <a href=".github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/ofidd/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="https://agentskills.io"><img src="https://img.shields.io/badge/Agent_Skills-compatible-9A6700?style=plastic&labelColor=444D56" alt="Agent Skills: compatible" /></a>
  <a href="skills/ofidd/SKILL.md"><img src="https://img.shields.io/badge/Stack-agnostic-6E7781?style=plastic&labelColor=444D56" alt="Stack: agnostic" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/ofidd?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  English · <a href="i18n/README.ja.md">日本語</a> · <a href="i18n/README.ko.md">한국어</a> · <a href="i18n/README.es.md">Español</a> · <a href="i18n/README.de.md">Deutsch</a> · <a href="i18n/README.zh-CN.md">简体中文</a>
</p>

---

## Quick Start

Paste into your coding agent (e.g., Codex, Claude Code, Cursor, Antigravity, Copilot, Windsurf):

```text
Install ofidd (npx skills add CNJ-Devs/ofidd) and initialize it in this repository.
```

Or run `npx skills add CNJ-Devs/ofidd` directly, or copy `skills/ofidd/` (and any optional `skills/ofidd-*/` directories) to `~/.agents/skills/` (global) / `.agents/skills/` (project) — follows [Agent Skills](https://agentskills.io).

## Why IDD?

Keeping persistent prose specs alongside code (a pattern widely promoted under **Spec-Driven Development, SDD**) creates two sources of truth from the start, which drift apart the moment a code change misses a doc update. Meanwhile, because coding agents treat repository context as authoritative and imitate existing patterns, stale or inaccurate prose actively misleads them. Stripping all documentation and comments avoids that drift, but discards context code cannot express — causing the same mistakes to repeat.

**IDD solves this by giving every fact one canonical home** — code owns present behavior, non-derivable context lives beside the code or in rare single-owner docs, and no shadow specs, static roadmaps, or bare `TODO`s pollute the repo.

```diff
@@ repo @@
- specs/auth.md          # mirrors code; goes stale on next change
- ROADMAP.md             # future plans mixed with live truth
+ .ofidd/prep/           # gitignored alignment materials; retired once landed

@@ code @@
- // do not touch        # no falsifiable premise
- // TODO: fix later     # orphaned, no owner
+ // @review-note CONCURRENCY [ref:#418]: flush before close; client drops trailing ACK on EOF.
+ // TODO(#142): replace sequential fetch once cursor endpoint lands.

@@ commit @@
- fix: socket bug
+ fix(socket): flush queue before close
+
+ Client drops trailing ACK on EOF when closed mid-flush.
+
+ Evidence: npm test -- socket.spec.ts (red -> green, 14 passed).
+ Refs: PR #423
```

| Kind | Canonical Home |
| :--- | :--- |
| **Code-inferable behavior** | Source code, types, and authoritative configs/schemas *(zero prose)* |
| **Non-inferable local context** | Inline comment or `@review-note` |
| **Cross-cutting invariants** | Rare Tier-3 doc (`Owns` / `Excludes` / `Recheck when`) |
| **Bugs & future work** | Issue tracker (`Type × Status`, linked via `TODO(<issue-ref>)`) |
| **Pre-code alignment** | Untracked (external or gitignored, e.g., `.ofidd/prep/`), retired once landed |
| **Verification proof** | PR body & Git commit message |

*Default routing — see [Three-Tier Information Funnel](skills/ofidd/references/three-tier-funnel.md) for full rules and exemptions (e.g., typeless config comments, runbooks, `.env.example`, strict `.json`).*

## Usage

No commands needed — just ask your agent in plain language:

- **Set up a repository** — configures `AGENTS.md`, `.ofidd/`, Issue/PR templates, and optional labels without overwriting existing files (or use external mode to bind out-of-repo with zero repository footprint).
  ```text
  Initialize ofidd in this repository.
  ```
  ```text
  Initialize ofidd in external mode for this repository.
  ```
- **Write changes drift-free** — keeps code, inline comments, docs, and Issues aligned as you build.
  ```text
  Implement this change following ofidd rules.
  ```
- **Check a diff before committing** — inspects uncommitted changes or a PR diff for drift, stale docs, and bare `TODO`s.
  ```text
  Check my current diff with ofidd before I commit.
  ```
- **Audit an entire repository** — scans the repo read-only first, then helps migrate stale docs to Issues.
  ```text
  Run a read-only ofidd audit on this repository.
  ```

## Skills

Installing this repository (`npx skills add CNJ-Devs/ofidd`) provides one core skill and three optional, host-agnostic operational skills; pairing with the default companion `trust-gates` and `truth-lines` skills completes the deterministic verification and white-box alignment/review loop:

| Skill | Role |
| :--- | :--- |
| **[`ofidd`](skills/ofidd/SKILL.md)** *(core)* | Canonical IDD principles, playbooks (`init`, `upgrade`, `repair`, `write`, `guard`, `audit`), and templates |
| **[`ofidd-issue`](skills/ofidd-issue/SKILL.md)** *(optional)* | Pre-issue admission, orthogonal labels, two-layer evidence, anchor checks, and preview-confirmed Issue mutations |
| **[`ofidd-pr`](skills/ofidd-pr/SKILL.md)** *(optional)* | Task-scoped diffs, final-`HEAD` verification gates + `guard`, and preview-confirmed PR/MR publication |
| **[`ofidd-merge`](skills/ofidd-merge/SKILL.md)** *(optional)* | Fail-closed readiness checks, Squash-first merging with bounded fallbacks, and safe post-merge cleanup |
| **[`trust-gates`](https://github.com/CNJ-Devs/trust-gates)** *(default companion)* | Default swappable companion skill for deterministic verification gating — separate repo (`npx skills add CNJ-Devs/trust-gates`) |
| **[`truth-lines`](https://github.com/CNJ-Devs/truth-lines)** *(default companion)* | Default swappable companion skill for pre-code alignment, logic closure audits, and post-green independent white-box review — separate repo (`npx skills add CNJ-Devs/truth-lines`) |

*OFIDD works standalone with any check runner or review workflow; `trust-gates` and `truth-lines` are enabled by default during `init` (and remain freely replaceable or opt-outable) to deliver the full end-to-end verification and white-box review loop.*

## Architecture

<p align="center">
  <img src="assets/ofidd-architecture.png" alt="OFIDD One-Way Architecture — SKILL.md, playbooks, harness, references, and assets/templates" width="100%" />
</p>

OFIDD enforces its own single-owner rule inside `skills/ofidd/` as a strict one-way dependency graph verified by CI: lower layers never reference upper layers, and no rule is duplicated across layers.

- **Full entrypoint & rule index:** [`skills/ofidd/SKILL.md`](skills/ofidd/SKILL.md)
- **Canonical rules, harness & templates:** [`skills/ofidd/references/`](skills/ofidd/references/) · [`skills/ofidd/harness/`](skills/ofidd/harness/) · [`skills/ofidd/assets/templates/`](skills/ofidd/assets/templates/)

## Scope

- **Owns:** codebase clarity, drift prevention, issue governance, and evidence provenance — agnostic to language, application framework, test runner, or CI stack.
- **Prerequisites:** Git, Node.js >= 20 (for deterministic helper scripts; zero third-party packages), GitHub Pull Requests or GitLab Merge Requests (for the full loop), and a coding agent.
- **Issue tracking** defaults to the Git host (`TODO(#142)`). Set [`tracker`](skills/ofidd/harness/project-config.md) in the active `config.json` to use external keys (e.g., `TODO(ENG-142)`) in code and PR/MR links.
- **Not yet supported:** hosts other than GitHub and GitLab or repos without a PR/MR workflow.
- **Out of scope:** upstream specification repos (RFCs, protocol standards) where prose is the primary deliverable.

## License

[MIT](LICENSE)
