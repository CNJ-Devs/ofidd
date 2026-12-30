Owns: Syntax, semantics, premise verification, and lifecycle resolution rules for @review-note and Issue-linked TODO(<issue-ref>)/FIXME(<issue-ref>) anchors.
Excludes: General prose admission (see three-tier-funnel.md), Issue taxonomy/evidence (see issue-governance.md), and commit-locked source anchors (see evidence-trail.md).
Recheck when: Changing structured marker syntax, premise-expiration safety rules, or Issue state resolution actions — edit only if invariants are invalidated; never manufacture a text diff.

# Live Code Anchors

Unstructured workaround and deferral comments rot silently because nobody knows whether a workaround is still required or whether a `TODO` still matters. Alongside ordinary Tier-2 inline comments ([Three-Tier Information Funnel](three-tier-funnel.md)), IDD permits only two structured anchor forms in source and config files.

## 1. `@review-note` — Verifiable Invariant Assertions

Use `@review-note` to defend non-obvious invariants or intentional boundaries that must survive future edits:

```text
@review-note <SEMANTIC-TAG> [ref:<symbol|issue|url>] [until:<pkg@ver>]: <verifiable premise>
```

Any self-explanatory uppercase hyphenated semantic tag is valid (e.g., `CONCURRENCY`, `COMPAT`, `SECURITY`, `PERF`, `WORKAROUND`, `PORTABILITY`).

### Examples

```ts
// @review-note CONCURRENCY [ref:#418]: Must flush queue before closing socket; client drops trailing ACK on EOF.
// @review-note COMPAT [ref:RFC-9110#section-9.3] [until:upstream-proxy@3.0]: Keep legacy header casing for upstream proxy v2 compatibility.
```

### Rules

- **Anti-platitude**: Reject bare defensive comments (e.g., `// intentional`, `// do not touch`, `// legacy workaround`) with no falsifiable premise. Every `@review-note` must state *what breaks if changed* and include a literal `[ref:...]` citation or `[until:<pkg@ver>]` expiry condition when applicable (omit either when it does not apply).
- **Premise verification before writing**: Verify third-party API, runtime, or upstream premises against authoritative docs or a minimal test before writing a `@review-note` or workaround.
- **Anchor liveness & safe expiration**: If the referenced symbol, issue constraint, upstream version, or call path expires or disappears, update or delete the stale `@review-note` and **independently reassess the implementation** — never mechanically delete code merely because an old comment expired.
- **Reviewer challengeable**: A reviewer may challenge any `@review-note` whose premise no longer holds under current code; it is a falsifiable claim, not an immunity badge.

## 2. `TODO(<issue-ref>)` / `FIXME(<issue-ref>)` — Issue-Linked Closed Loop

Temporary deferrals in merged code must point to a live Issue so tracking stays out of Git-tracked files and never turns into orphaned code graffiti.

Match the **entire** `<issue-ref>` against the active Issue tracker, even offline. All configured constraints apply together.

- **Git host (default)** — Use `#` followed by a positive decimal integer (`[1-9][0-9]*`).
- **External tracker without `keyPattern`** — Use one literal, case-sensitive `keyPrefixes` entry, the effective `keySeparator` (see the [schema default](../assets/templates/ofidd.schema.json)), then a positive decimal integer (e.g., `ENG-123`, `T1024` or `FS#123`).
- **External tracker with `keyPattern`** — The team owns the regular expression, which must match the full key (e.g., `REQ/2026/42`). If prefixes are configured, start with one exact prefix followed by the separator only when specified. Without prefixes, any specified nonempty separator must occur somewhere in the key.

```text
TODO(#142): Replace sequential batch fetch once pagination cursor endpoint lands.
FIXME(#209): Retry loop overflows timeout budget under cold-start jitter.
```

### Rules

- **Bare `TODO` / `FIXME` banned**: Merged code must never contain unlinked `TODO` or `FIXME` markers without a valid `(<issue-ref>)`.
- **Anti-spam rule**: *If a deferred note is not worth opening an Issue, finish it now or do not write it.*
- **Keep code clean**: Link the Issue ID and state the concrete remaining condition in one line — never dump investigation prose into inline `TODO`s.

### Four-State Liveness Resolution Matrix

When inspecting a `TODO(<issue-ref>)` / `FIXME(<issue-ref>)`, resolve it strictly by the live Issue state:

| Issue State | Meaning | Required Action |
| :--- | :--- | :--- |
| **Open** (`OPEN`) | Work is legitimately still pending | **Keep** as a valid temporary peg. Verify the cited condition still matches reality. |
| **Completed** (`CLOSED`) | Issue claims the fix/work landed | **Inspect current code**: if truly resolved, **delete** the stale anchor; if the defect/gap still exists in code, **reopen** the Issue with fresh evidence (or file a new Issue and update `<issue-ref>`). |
| **Not Planned / Won't Fix** (`CLOSED`) | Team intentionally chose not to change behavior | If the code comment marks a permanent intentional boundary, **convert** it to `@review-note <SEMANTIC-TAG> [ref:<issue-ref>]: <verifiable premise>`; otherwise **delete** it. |
| **Ghost / Missing ID** | Issue does not exist on a reachable tracker or the ID reference is malformed | **Violation** — resolve only by linking an existing matching Issue, filing and linking a new one (per the Pre-Issue Admission Gates in [Issue Governance](issue-governance.md)), or deleting the marker. *(When the tracker is unreachable or lacks credentials, follow [Offline / No-API Degradation](#offline--no-api-degradation) instead of treating it as a ghost ID.)* |

If the tracker provides no closure reason, inspect closing comments, labels (e.g., `status:parked`), or linked merged PRs/MRs to distinguish **Completed** from **Not Planned / Won't Fix**. Never infer the reason from `closed` alone.

### Offline / No-API Degradation

When the remote Issue tracker is unreachable or no API credentials are available, still run all static/syntax checks (bare or malformed `TODO`/`FIXME`, platitude `@review-note`, local symbol `ref:`), and explicitly report remote Issue liveness checks as `UNVERIFIED (offline)` — never silently pass them.
