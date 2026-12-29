<p align="center">
  <img src="../assets/ofidd-banner.png" alt="OFIDD — Open Framework for Invariant-Driven Development" width="100%" />
</p>

<h1 align="center">OFIDD</h1>

<p align="center">
  <strong>Specs will drift. Trust what you ship.</strong><br />
  Invariant-Driven Development（IDD：不変条件駆動開発）のためのオープンフレームワーク — 影の仕様書フォルダ（Shadow Spec）を増やすことなく、コードベースを自己説明的・ドリフトゼロ・AI エージェント適応状態に保ちます。
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/ofidd/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="https://agentskills.io"><img src="https://img.shields.io/badge/Agent_Skills-compatible-9A6700?style=plastic&labelColor=444D56" alt="Agent Skills: compatible" /></a>
  <a href="../skills/ofidd/SKILL.md"><img src="https://img.shields.io/badge/Stack-agnostic-6E7781?style=plastic&labelColor=444D56" alt="Stack: agnostic" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/ofidd?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · 日本語 · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.de.md">Deutsch</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

> 本ドキュメントは概要翻訳です。英語版の [README](../README.md) を正本（Canonical）とし、詳細な規範・ハーネス規則・テンプレートはすべて `skills/ofidd/references/`、`skills/ofidd/harness/`、`skills/ofidd/assets/templates/` を直接参照してください。

---

## クイックスタート

お使いのコーディングエージェント（例：Codex、Claude Code、Cursor、Antigravity、Copilot、Windsurf）にそのまま貼り付けてください：

```text
Install ofidd (npx skills add CNJ-Devs/ofidd) and initialize it in this repository.
```

直接 `npx skills add CNJ-Devs/ofidd` を実行するか、`skills/ofidd/`（および任意の `skills/ofidd-*/` ディレクトリ）を `~/.agents/skills/`（グローバル）または `.agents/skills/`（プロジェクトローカル）にコピーして導入することもできます（[Agent Skills](https://agentskills.io) 標準準拠）。

## なぜ IDD なのか？

コードと並走する永続的な仕様ドキュメントを維持する手法（**Spec-Driven Development / SDD** で広く推奨されるパターン）は、最初から 2 つの真実のソースを生み出します。コード変更時にドキュメント更新を 1 回でも見落とせば、両者はたちまち乖離（ドリフト）します。一方、コーディングエージェントはリポジトリ内の記述を正規の情報源として扱い既存パターンを模倣するため、陳腐化したり不正確になったりした記述はそのまま誤誘導につながります。かといってドキュメントやコメントをすべて削除すればドリフトは防げますが、コードからは導出できない文脈が失われ、同じ過ちが繰り返されます。

**IDD はすべての事実に唯一の正規の置き場を与えることでこれを解決します** — 現在の振る舞いはコードが所有し、コードから導出できない文脈はコードのすぐそばか少数の単一所有者ドキュメントに置きます。シャドウ仕様、静的ロードマップ、Issue 紐づけのない裸の `TODO` はリポジトリに残しません。

```diff
@@ repo @@
- specs/auth.md          # コードのミラー；次の変更で陳腐化
- ROADMAP.md             # 将来計画と現在の真実が混在
+ .ofidd/prep/           # gitignore 対象の整合資料；取り込み後に退役

@@ code @@
- // do not touch        # 反証可能な前提がない
- // TODO: fix later     # 孤立したまま担当者不在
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

| 情報の種別 | IDD における正規の置き場 |
| :--- | :--- |
| **コードから推論可能な振る舞い** | ソースコード・型・正規の設定/スキーマ *（散文なし）* |
| **コードから推論できない局所的文脈** | 近傍のインラインコメントまたは `@review-note` |
| **モジュール横断の不変条件** | 少数の Tier-3 ドキュメント（`Owns` / `Excludes` / `Recheck when`） |
| **不具合と今後の課題** | Issue トラッカー（`Type × Status`、`TODO(<issue-ref>)` で紐づけ） |
| **実装前アラインメント** | Git 追跡外（外部または gitignore、例：`.ofidd/prep/`）、取り込み後に退役 |
| **検証エビデンス** | PR 本文および Git コミットメッセージ |

*上記は既定の振り分けです。型のない設定コメント、運用ランブック、`.env.example`、厳密な `.json` などの例外を含む完全なルールは [3 層情報ファネル](../skills/ofidd/references/three-tier-funnel.md) を参照してください。*

## 使い方

コマンド入力は不要です。自然な言葉でエージェントに指示してください：

- **リポジトリを初期セットアップする** — 既存ファイルを上書きせず、`AGENTS.md`、`.ofidd/`、Issue/PR テンプレート、任意のラベルを構成します（または外部モードでリポジトリ外にバインドし、対象リポジトリに痕跡を残しません）。
  ```text
  Initialize ofidd in this repository.
  ```
  ```text
  Initialize ofidd in external mode for this repository.
  ```
- **ドリフトなしで変更を実装する** — 実装に合わせてコード、インラインコメント、ドキュメント、Issue の整合を保ちます。
  ```text
  Implement this change following ofidd rules.
  ```
- **コミット前に差分（diff）を確認する** — 未コミットの変更や PR の差分から、ドリフト・陳腐化した記述・裸の `TODO` を検出します。
  ```text
  Check my current diff with ofidd before I commit.
  ```
- **リポジトリ全体を監査する** — まず読み取り専用で全体をスキャンし、陳腐化したドキュメントの Issue 移行を支援します。
  ```text
  Run a read-only ofidd audit on this repository.
  ```

## Skills

このリポジトリをインストール（`npx skills add CNJ-Devs/ofidd`）すると、1 つのコア Skill と 3 つの任意・ホスト非依存の操作 Skill が提供されます。既定コンパニオンの `trust-gates` および `truth-lines` Skill と組み合わせることで、決定論的検証とホワイトボックス整合・レビューのループが完成します：

| Skill | 役割 |
| :--- | :--- |
| **[`ofidd`](../skills/ofidd/SKILL.md)** *（コア）* | IDD の正規原則、Playbooks（`init`、`upgrade`、`repair`、`write`、`guard`、`audit`）、テンプレート |
| **[`ofidd-issue`](../skills/ofidd-issue/SKILL.md)** *（任意）* | Issue 作成前ゲート、直交ラベル、二層証跡、アンカー確認、プレビュー確認付き変更 |
| **[`ofidd-pr`](../skills/ofidd-pr/SKILL.md)** *（任意）* | タスク単位の差分、最終 `HEAD` の検証ゲート + `guard`、プレビュー確認付き PR/MR 公開 |
| **[`ofidd-merge`](../skills/ofidd-merge/SKILL.md)** *（任意）* | fail-closed の準備確認、Squash 優先（制限付きフォールバックあり）、安全なマージ後クリーンアップ |
| **[`trust-gates`](https://github.com/CNJ-Devs/trust-gates)** *（既定コンパニオン）* | 決定論的検証ゲート用の既定・差し替え可能コンパニオン Skill — 別リポジトリ（`npx skills add CNJ-Devs/trust-gates`） |
| **[`truth-lines`](https://github.com/CNJ-Devs/truth-lines)** *（既定コンパニオン）* | 実装前アラインメント・論理閉包監査・グリーン後の独立ホワイトボックスレビュー用既定・差し替え可能コンパニオン Skill — 別リポジトリ（`npx skills add CNJ-Devs/truth-lines`） |

*OFIDD は任意のチェックランナーやレビュー手順と単独でも動作します。`trust-gates` と `truth-lines` は `init` 時に既定で有効化され（いつでも自由に差し替え・オプトアウト可能）、完全なエンドツーエンドの検証・ホワイトボックスレビューループを提供します。*

## アーキテクチャ

<p align="center">
  <img src="../assets/ofidd-architecture.png" alt="OFIDD 単方向依存アーキテクチャ — SKILL.md、playbooks、harness、references、assets/templates" width="100%" />
</p>

OFIDD は `skills/ofidd/` 内部にも自身の単一所有者ルールを適用しており、CI が厳格な単方向依存グラフを検証します。下位層は上位層を参照せず、どのルールも層をまたいで重複しません。

- **全体のエントリーポイントとルール索引：** [`skills/ofidd/SKILL.md`](../skills/ofidd/SKILL.md)
- **正規ルール・ハーネス・各種テンプレート：** [`skills/ofidd/references/`](../skills/ofidd/references/) · [`skills/ofidd/harness/`](../skills/ofidd/harness/) · [`skills/ofidd/assets/templates/`](../skills/ofidd/assets/templates/)

## 適用範囲

- **対象（Owns）：** コードベースの明瞭性、ドリフト防止、Issue ガバナンス、証跡の来歴管理 — プログラミング言語、アプリケーションフレームワーク、テストランナー、CI スタックに依存しません。
- **前提条件：** Git、Node.js >= 20（決定論的な補助スクリプト向け・サードパーティパッケージ不要）、GitHub の Pull Requests または GitLab の Merge Requests（完全な閉ループ向け）、およびコーディングエージェント。
- **Issue 管理**には既定で Git ホストを使用します（`TODO(#142)`）。有効な `config.json` に [`tracker`](../skills/ofidd/harness/project-config.md) を設定すると、コードや PR/MR のリンクで外部の Issue キー（例 `TODO(ENG-142)`）を使用できます。
- **現時点で未対応：** GitHub と GitLab 以外のホスティング先、または PR/MR ワークフローを持たないリポジトリ。
- **対象外：** 散文ドキュメントそのものが主成果物となる上流仕様リポジトリ（RFC やプロトコル標準など）。

## ライセンス

[MIT](../LICENSE)
