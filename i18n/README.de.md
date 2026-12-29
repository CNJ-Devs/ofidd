<p align="center">
  <img src="../assets/ofidd-banner.png" alt="OFIDD — Open Framework for Invariant-Driven Development" width="100%" />
</p>

<h1 align="center">OFIDD</h1>

<p align="center">
  <strong>Specs will drift. Trust what you ship.</strong><br />
  Offenes Framework für Invariant-Driven Development (IDD) — hält Codebases selbsterklärend, driftfrei und agentenbereit, ohne parallele Spec-Verzeichnisse pflegen zu müssen.
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/ofidd/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="https://agentskills.io"><img src="https://img.shields.io/badge/Agent_Skills-compatible-9A6700?style=plastic&labelColor=444D56" alt="Agent Skills: compatible" /></a>
  <a href="../skills/ofidd/SKILL.md"><img src="https://img.shields.io/badge/Stack-agnostic-6E7781?style=plastic&labelColor=444D56" alt="Stack: agnostic" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/ofidd?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · Deutsch · <a href="README.zh-CN.md">简体中文</a>
</p>

> Dies ist eine Übersichtsübersetzung der kanonischen englischen [README](../README.md). Alle normativen Spezifikationen, Harness-Regeln und Vorlagen liegen direkt unter `skills/ofidd/references/`, `skills/ofidd/harness/` und `skills/ofidd/assets/templates/`.

---

## Schnellstart

In deinen Coding-Agenten einfügen (z. B. Codex, Claude Code, Cursor, Antigravity, Copilot, Windsurf):

```text
Install ofidd (npx skills add CNJ-Devs/ofidd) and initialize it in this repository.
```

Oder direkt `npx skills add CNJ-Devs/ofidd` ausführen bzw. `skills/ofidd/` (sowie optionale `skills/ofidd-*/`-Verzeichnisse) nach `~/.agents/skills/` (global) oder `.agents/skills/` (Projekt) kopieren — folgt dem [Agent Skills](https://agentskills.io)-Standard.

## Warum IDD?

Wer dauerhafte Prosa-Spezifikationen parallel zum Code pflegt (ein Muster, das unter **Spec-Driven Development, SDD** weit verbreitet ist), schafft von Anfang an zwei Wahrheitsquellen, die auseinanderdriften, sobald eine Codeänderung das Dokument-Update verpasst. Da Coding-Agenten den Repository-Kontext als maßgeblich behandeln und vorhandene Muster nachahmen, führt veraltete oder ungenaue Prosa sie unmittelbar in die Irre. Streicht man hingegen alle Dokumentation und Kommentare, vermeidet man zwar diesen Drift, verliert aber Kontext, den der Code selbst nicht ausdrücken kann — sodass sich dieselben Fehler wiederholen.

**IDD löst dies, indem jeder Fakt genau einen kanonischen Ort erhält** — der Code besitzt das aktuelle Verhalten, nicht ableitbarer Kontext steht direkt am Code oder in seltenen Single-Owner-Dokumenten, und weder Schattenspezifikationen noch statische Roadmaps oder lose `TODO`s verschmutzen das Repository.

```diff
@@ repo @@
- specs/auth.md          # spiegelt Code; veraltet bei der nächsten Änderung
- ROADMAP.md             # Zukunftspläne vermischt mit aktuellem Stand
+ .ofidd/prep/           # gitignorierte Abstimmungsmaterialien; nach der Übernahme entfernt

@@ code @@
- // do not touch        # keine falsifizierbare Prämisse
- // TODO: fix later     # verwaist, ohne Owner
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

| Informationsart | Kanonischer Ort |
| :--- | :--- |
| **Aus dem Code ableitbares Verhalten** | Quellcode, Typen und maßgebliche Configs/Schemas *(keine Prosa)* |
| **Nicht ableitbarer lokaler Kontext** | Inline-Kommentar oder `@review-note` |
| **Übergreifende Invarianten** | Seltene Tier-3-Docs (`Owns` / `Excludes` / `Recheck when`) |
| **Bugs & zukünftige Arbeit** | Issue-Tracker (`Type × Status`, verknüpft via `TODO(<issue-ref>)`) |
| **Pre-Code-Abstimmung** | Nicht von Git getrackt (extern oder gitignoriert, z. B. `.ofidd/prep/`), nach der Übernahme entfernt |
| **Verifikationsnachweis** | PR-Beschreibung & Git-Commit-Nachricht |

*Standard-Routing — vollständige Regeln und Ausnahmen (z. B. Kommentare in untypisierten Configs, Runbooks, `.env.example`, striktes `.json`) siehe [Dreistufiger Informationstrichter](../skills/ofidd/references/three-tier-funnel.md).*

## Verwendung

Keine Befehle nötig — sprich deinen Agenten einfach in natürlicher Sprache an:

- **Repository einrichten** — richtet `AGENTS.md`, `.ofidd/`, Issue-/PR-Templates und optionale Labels ein, ohne bestehende Dateien zu überschreiben (oder nutze den externen Modus für eine Bindung außerhalb des Repositories ohne Spuren im Ziel-Repo).
  ```text
  Initialize ofidd in this repository.
  ```
  ```text
  Initialize ofidd in external mode for this repository.
  ```
- **Änderungen driftfrei umsetzen** — hält Code, Inline-Kommentare, Docs und Issues während der Entwicklung synchron.
  ```text
  Implement this change following ofidd rules.
  ```
- **Diff vor dem Commit prüfen** — untersucht uncommittete Änderungen oder PR-Diffs auf Drift, veraltete Docs und lose `TODO`s.
  ```text
  Check my current diff with ofidd before I commit.
  ```
- **Gesamtes Repository auditieren** — scannt das Repository zunächst schreibgeschützt und hilft anschließend beim Auslagern veralteter Docs in Issues.
  ```text
  Run a read-only ofidd audit on this repository.
  ```

## Skills

Die Installation dieses Repositories (`npx skills add CNJ-Devs/ofidd`) stellt einen Kern-Skill und drei optionale, plattformunabhängige Betriebs-Skills bereit; die Kombination mit den Standard-Begleit-Skills `trust-gates` und `truth-lines` vervollständigt den deterministischen Verifikations- und White-Box-Abstimmungs-/Review-Kreislauf:

| Skill | Aufgabe |
| :--- | :--- |
| **[`ofidd`](../skills/ofidd/SKILL.md)** *(Kern)* | Kanonische IDD-Prinzipien, Playbooks (`init`, `upgrade`, `repair`, `write`, `guard`, `audit`) und Vorlagen |
| **[`ofidd-issue`](../skills/ofidd-issue/SKILL.md)** *(optional)* | Vorprüfungen für Issues, orthogonale Labels, zweischichtige Evidenz, Anker-Checks und Autorisierung von Issue-Änderungen |
| **[`ofidd-pr`](../skills/ofidd-pr/SKILL.md)** *(optional)* | Aufgabenspezifische Diffs, Verifikations-Gates + `guard` auf dem finalen `HEAD` und Autorisierung der PR/MR-Veröffentlichung |
| **[`ofidd-merge`](../skills/ofidd-merge/SKILL.md)** *(optional)* | Fail-closed-Bereitschaftsprüfung, Squash als Standard mit begrenzten Alternativen und sicheres Cleanup nach dem Merge |
| **[`trust-gates`](https://github.com/CNJ-Devs/trust-gates)** *(Standard-Begleiter)* | Austauschbarer Standard-Begleit-Skill für deterministische Verifikations-Gates — separates Repository (`npx skills add CNJ-Devs/trust-gates`) |
| **[`truth-lines`](https://github.com/CNJ-Devs/truth-lines)** *(Standard-Begleiter)* | Austauschbarer Standard-Begleit-Skill für Pre-Code-Abstimmung, Logik-Vollständigkeits-Audits und unabhängiges White-Box-Review nach grünem Gate — separates Repository (`npx skills add CNJ-Devs/truth-lines`) |

*OFIDD funktioniert eigenständig mit jedem Check-Runner oder Review-Workflow; `trust-gates` und `truth-lines` werden während `init` standardmäßig aktiviert (und bleiben jederzeit frei austauschbar oder abwählbar), um den vollständigen Ende-zu-Ende-Verifikations- und White-Box-Review-Kreislauf bereitzustellen.*

## Architektur

<p align="center">
  <img src="../assets/ofidd-architecture.png" alt="Einseitige OFIDD-Architektur — SKILL.md, playbooks, harness, references und assets/templates" width="100%" />
</p>

OFIDD erzwingt seine eigene Single-Owner-Regel innerhalb von `skills/ofidd/` als strikt einseitigen Abhängigkeitsgraphen, der durch die CI geprüft wird: tiefere Schichten verweisen niemals auf höhere, und keine Regel wird über Schichten hinweg dupliziert.

- **Vollständiger Einstiegspunkt & Regelindex:** [`skills/ofidd/SKILL.md`](../skills/ofidd/SKILL.md)
- **Kanonische Regeln, Harness & konkrete Vorlagen:** [`skills/ofidd/references/`](../skills/ofidd/references/) · [`skills/ofidd/harness/`](../skills/ofidd/harness/) · [`skills/ofidd/assets/templates/`](../skills/ofidd/assets/templates/)

## Geltungsbereich

- **Regelt (`Owns`):** Codebase-Verständlichkeit, Drift-Vermeidung, Issue-Governance und Evidenz-Herkunft — unabhängig von Programmiersprache, Anwendungs-Framework, Test-Runner oder CI-Stack.
- **Voraussetzungen:** Git, Node.js >= 20 (für deterministische Hilfsskripte; ohne Drittanbieter-Pakete), GitHub Pull Requests oder GitLab Merge Requests (für den vollständigen Kreislauf) sowie ein Coding-Agent.
- **Issue-Tracking** erfolgt standardmäßig beim Git-Host (`TODO(#142)`). Mit [`tracker`](../skills/ofidd/harness/project-config.md) in der aktiven `config.json` lassen sich externe Schlüssel (z. B. `TODO(ENG-142)`) im Code und in PRs/MRs verwenden.
- **Derzeit nicht unterstützt:** andere Hoster als GitHub und GitLab oder Repositories ohne PR/MR-Workflow.
- **Nicht anwendbar:** Upstream-Spezifikations-Repositories (RFCs, Protokollstandards), bei denen Prosa das primäre Lieferobjekt ist.

## Lizenz

[MIT](../LICENSE)
