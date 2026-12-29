<p align="center">
  <img src="../assets/ofidd-banner.png" alt="OFIDD — Open Framework for Invariant-Driven Development" width="100%" />
</p>

<h1 align="center">OFIDD</h1>

<p align="center">
  <strong>Specs will drift. Trust what you ship.</strong><br />
  面向不变量驱动开发（Invariant-Driven Development，IDD）的开放框架——让代码库保持自解释、零漂移且对 AI Agent 高度友好，无需维护平行的影子规范目录。
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/ofidd/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="https://agentskills.io"><img src="https://img.shields.io/badge/Agent_Skills-compatible-9A6700?style=plastic&labelColor=444D56" alt="Agent Skills: compatible" /></a>
  <a href="../skills/ofidd/SKILL.md"><img src="https://img.shields.io/badge/Stack-agnostic-6E7781?style=plastic&labelColor=444D56" alt="Stack: agnostic" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/ofidd?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.de.md">Deutsch</a> · 简体中文
</p>

> 本文为英文主文档 [README](../README.md) 的概览译本。所有规范细则、工程落地规则与模板以英文版及 `skills/ofidd/references/`、`skills/ofidd/harness/`、`skills/ofidd/assets/templates/` 下的唯一真相源为准。

---

## 快速开始

复制发给你的编程助手（例如 Codex、Claude Code、Cursor、Antigravity、Copilot、Windsurf）：

```text
Install ofidd (npx skills add CNJ-Devs/ofidd) and initialize it in this repository.
```

也可直接运行 `npx skills add CNJ-Devs/ofidd`，或将 `skills/ofidd/`（及可选的 `skills/ofidd-*/` 目录）手动复制到 `~/.agents/skills/`（全局）/ `.agents/skills/`（项目级），遵循 [Agent Skills](https://agentskills.io) 标准。

## 为什么是 IDD？

在代码之外长期维护平行的规范文档（即 **Spec-Driven Development，SDD** 中常见的一类做法），从一开始就形成了两个真相源；只要代码改动稍一疏忽漏改文档，两者就会开始漂移。与此同时，因为编程 Agent 会把仓库中的现有文本视为权威并加以模仿，过期或不准确的文档会直接误导它。反过来，如果删光所有文档与注释，虽然避免了漂移，却会丢掉无法从代码推导出来的信息——导致同样的错误反复出现。

**IDD 通过为每条事实只保留唯一归属来解决这个问题**——当下行为归代码，无法从代码推导的上下文就近留在代码旁或极少数单所有权文档中；仓库里不留影子规范、静态路线图或无编号的裸 `TODO`。

```diff
@@ repo @@
- specs/auth.md          # 代码镜像；下一次改动就可能过期
- ROADMAP.md             # 未来规划与当下真相混杂
+ .ofidd/prep/           # gitignore 的临时对齐资料；合入后退场

@@ code @@
- // do not touch        # 缺少可证伪前提
- // TODO: fix later     # 孤儿标记，无人认领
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

| 类型 | 唯一归属 |
| :--- | :--- |
| **代码可推断的行为** | 源码、类型与权威配置/Schema *（零散文）* |
| **无法从代码推断的局部上下文** | 就近行内注释或 `@review-note` |
| **跨模块不变量** | 极少量 Tier-3 文档（`Owns` / `Excludes` / `Recheck when`） |
| **缺陷与未来工作** | Issue 追踪器（`Type × Status`，通过 `TODO(<issue-ref>)` 关联） |
| **编码前对齐资料** | 不进 Git 追踪（外部或 gitignore，如 `.ofidd/prep/`），合入后退场 |
| **验证实证** | PR 正文与 Git 提交信息 |

*以上为默认路由；完整规则与豁免（如无类型配置注释、运维 runbook、`.env.example`、严格 `.json` 等）见 [三层信息漏斗](../skills/ofidd/references/three-tier-funnel.md)。*

## 使用方式

无需输入命令，直接用自然语言告诉你的 Agent：

- **初始化仓库**——配置 `AGENTS.md`、`.ofidd/`、Issue/PR 模板与可选标签，不覆盖已有文件（或使用外部模式在仓外绑定，目标仓库零痕迹）。
  ```text
  Initialize ofidd in this repository.
  ```
  ```text
  Initialize ofidd in external mode for this repository.
  ```
- **日常开发编写**——在实现改动的同时保持代码、行内注释、文档与 Issue 一致。
  ```text
  Implement this change following ofidd rules.
  ```
- **提交前检查改动**——检查未提交改动或 PR 差异中的漂移、过期文档与裸 `TODO`。
  ```text
  Check my current diff with ofidd before I commit.
  ```
- **审计整个仓库**——先只读扫描全仓，再协助把陈旧文档迁出到 Issue。
  ```text
  Run a read-only ofidd audit on this repository.
  ```

## Skills 套件

安装本仓库（`npx skills add CNJ-Devs/ofidd`）即提供 1 个核心 Skill 与 3 个可选、宿主无关的操作型 Skills；搭配默认伴生的 `trust-gates` 与 `truth-lines` Skills 可补齐确定性验证与白盒对齐/审查闭环：

| Skill | 职责 |
| :--- | :--- |
| **[`ofidd`](../skills/ofidd/SKILL.md)** *（核心）* | 权威 IDD 原则、Playbooks（`init`、`upgrade`、`repair`、`write`、`guard`、`audit`）与模板 |
| **[`ofidd-issue`](../skills/ofidd-issue/SKILL.md)** *（可选）* | 建单前准入、正交标签、双层证据、锚点核验与预览确认后的 Issue 变更 |
| **[`ofidd-pr`](../skills/ofidd-pr/SKILL.md)** *（可选）* | 任务级 diff、最终 `HEAD` 验证门禁 + `guard`，以及预览确认后的 PR/MR 发布 |
| **[`ofidd-merge`](../skills/ofidd-merge/SKILL.md)** *（可选）* | fail-closed 就绪检查、默认 Squash（含受限回退策略）与安全的合并后清理 |
| **[`trust-gates`](https://github.com/CNJ-Devs/trust-gates)** *（默认伴生）* | 默认可替换的确定性验证门禁伴生 Skill——独立仓库（`npx skills add CNJ-Devs/trust-gates`） |
| **[`truth-lines`](https://github.com/CNJ-Devs/truth-lines)** *（默认伴生）* | 默认可替换的编码前对齐、逻辑闭环审计与绿灯后独立白盒审查伴生 Skill——独立仓库（`npx skills add CNJ-Devs/truth-lines`） |

*OFIDD 可单独搭配任意检查运行器或审查流程使用；`trust-gates` 和 `truth-lines` 会在 `init` 时默认启用（仍可随时自由替换或退出），以提供完整的端到端验证与白盒审查闭环。*

## 架构

<p align="center">
  <img src="../assets/ofidd-architecture.png" alt="OFIDD 单向依赖架构 — SKILL.md、playbooks、harness、references 与 assets/templates" width="100%" />
</p>

OFIDD 在 `skills/ofidd/` 内部以自身单所有权规则自举，并由 CI 强制校验严格的单向依赖图：下层绝不反向引用上层，同一条规则也不跨层重复。

- **完整入口与规则索引：** [`skills/ofidd/SKILL.md`](../skills/ofidd/SKILL.md)
- **规范细则、工程落地与具体模板：** [`skills/ofidd/references/`](../skills/ofidd/references/) · [`skills/ofidd/harness/`](../skills/ofidd/harness/) · [`skills/ofidd/assets/templates/`](../skills/ofidd/assets/templates/)

## 适用边界

- **负责：** 代码可解释性、防漂移、Issue 治理与证据溯源——不绑定编程语言、应用框架、测试运行器或 CI 技术栈。
- **前置条件：** Git、Node.js >= 20（用于确定性辅助脚本，零第三方包）、GitHub Pull Requests 或 GitLab Merge Requests（用于完整闭环）以及编程助手。
- **Issue 追踪**默认使用 Git 托管平台（`TODO(#142)`）。在当前生效的 `config.json` 中配置 [`tracker`](../skills/ofidd/harness/project-config.md) 后，代码和 PR/MR 可引用外部 Issue 键（如 `TODO(ENG-142)`）。
- **暂不支持：** GitHub 和 GitLab 以外的托管平台，或不使用 PR/MR 工作流的仓库。
- **不适用：** 以纯规范文本作为主要交付物的上游标准仓库（如 RFC、协议规范）。

## 许可

[MIT](../LICENSE)
