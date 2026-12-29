<p align="center">
  <img src="../assets/ofidd-banner.png" alt="OFIDD — Open Framework for Invariant-Driven Development" width="100%" />
</p>

<h1 align="center">OFIDD</h1>

<p align="center">
  <strong>Specs will drift. Trust what you ship.</strong><br />
  Invariant-Driven Development(IDD, 불변식 주도 개발)을 위한 오픈 프레임워크 — 별도의 그림자 스펙 폴더(Shadow Spec)를 유지하지 않고도 코드베이스를 자기설명적이고 드리프트 없는 AI 에이전트 친화 상태로 유지합니다.
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/ofidd/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="https://agentskills.io"><img src="https://img.shields.io/badge/Agent_Skills-compatible-9A6700?style=plastic&labelColor=444D56" alt="Agent Skills: compatible" /></a>
  <a href="../skills/ofidd/SKILL.md"><img src="https://img.shields.io/badge/Stack-agnostic-6E7781?style=plastic&labelColor=444D56" alt="Stack: agnostic" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/ofidd?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.ja.md">日本語</a> · 한국어 · <a href="README.es.md">Español</a> · <a href="README.de.md">Deutsch</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

> 이 문서는 영문 [README](../README.md)의 개요 번역본입니다. 모든 규범 명세, 하네스 규칙 및 템플릿은 단일 원본인 `skills/ofidd/references/`, `skills/ofidd/harness/`, `skills/ofidd/assets/templates/`를 직접 참조합니다.

---

## 빠른 시작

사용 중인 코딩 에이전트(예: Codex, Claude Code, Cursor, Antigravity, Copilot, Windsurf)에 그대로 붙여 넣으세요:

```text
Install ofidd (npx skills add CNJ-Devs/ofidd) and initialize it in this repository.
```

또는 `npx skills add CNJ-Devs/ofidd`를 직접 실행하거나 `skills/ofidd/`(및 선택적 `skills/ofidd-*/` 디렉터리)를 `~/.agents/skills/`(전역) / `.agents/skills/`(프로젝트)에 복사할 수 있습니다([Agent Skills](https://agentskills.io) 표준 준수).

## 왜 IDD인가?

코드와 나란히 영구적인 산문 명세를 유지하는 방식(**Spec-Driven Development, SDD**에서 널리 권장되는 패턴)은 처음부터 두 개의 진실 공급원(source of truth)을 만들며, 코드 변경 시 문서 업데이트를 한 번만 놓쳐도 둘은 곧바로 어긋납니다. 한편 코딩 에이전트는 저장소 컨텍스트를 권위 있는 정보로 간주하고 기존 패턴을 모방하기 때문에, 낡았거나 부정확한 문서는 에이전트를 직접 오도합니다. 반대로 모든 문서와 주석을 없애면 드리프트는 피할 수 있지만 코드만으로 드러나지 않는 맥락을 잃어 같은 실수가 반복됩니다.

**IDD는 모든 사실에 단 하나의 정식 위치를 부여해 이를 해결합니다** — 현재 동작은 코드가 소유하고, 코드에서 유추할 수 없는 맥락은 코드 옆이나 소수의 단일 소유자 문서에 둡니다. 그림자 스펙, 정적 로드맵, 번호 없는 `TODO`는 저장소에 남기지 않습니다.

```diff
@@ repo @@
- specs/auth.md          # 코드 미러; 다음 변경에서 바로 괴리 발생
- ROADMAP.md             # 향후 계획과 현재 진실이 뒤섞임
+ .ofidd/prep/           # gitignore 처리된 정렬 자료; 반영 후 정리

@@ code @@
- // do not touch        # 반증 가능한 전제가 없음
- // TODO: fix later     # 주인 없는 고아 주석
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

| 정보 유형 | IDD에서의 정식 위치 |
| :--- | :--- |
| **코드에서 추론 가능한 동작** | 소스 코드, 타입, 공식 설정/스키마 *(산문 없음)* |
| **코드에서 추론할 수 없는 국소 맥락** | 인접 인라인 주석 또는 `@review-note` |
| **모듈 횡단 불변식** | 소수의 Tier-3 문서(`Owns` / `Excludes` / `Recheck when`) |
| **버그 및 향후 작업** | Issue 트래커(`Type × Status`, `TODO(<issue-ref>)`로 연결) |
| **구현 전 정렬** | Git 추적 제외(외부 또는 gitignore, 예: `.ofidd/prep/`), 반영 후 정리 |
| **검증 증적** | PR 본문 및 Git 커밋 메시지 |

*위 표는 기본 라우팅이며, 타입 없는 설정 주석·런북·`.env.example`·엄격한 `.json` 등의 예외를 포함한 전체 규칙은 [3단계 정보 퍼널](../skills/ofidd/references/three-tier-funnel.md)을 참고하세요.*

## 사용 방법

별도의 명령어 없이 일상 언어로 에이전트에게 요청하세요:

- **저장소 초기 설정** — 기존 파일을 덮어쓰지 않고 `AGENTS.md`, `.ofidd/`, Issue/PR 템플릿, 선택적 라벨을 구성합니다(또는 외부 모드로 저장소 밖에 바인딩해 대상 저장소에 흔적을 남기지 않습니다).
  ```text
  Initialize ofidd in this repository.
  ```
  ```text
  Initialize ofidd in external mode for this repository.
  ```
- **드리프트 없이 변경 구현** — 구현하면서 코드, 인라인 주석, 문서, Issue가 서로 어긋나지 않게 맞춥니다.
  ```text
  Implement this change following ofidd rules.
  ```
- **커밋 전 diff 점검** — 커밋되지 않은 변경이나 PR diff에서 드리프트, 낡은 문서, 번호 없는 `TODO`를 검사합니다.
  ```text
  Check my current diff with ofidd before I commit.
  ```
- **저장소 전체 감사** — 먼저 읽기 전용으로 전체를 스캔한 뒤, 오래된 문서를 Issue로 이관하도록 돕습니다.
  ```text
  Run a read-only ofidd audit on this repository.
  ```

## Skills

이 저장소를 설치(`npx skills add CNJ-Devs/ofidd`)하면 핵심 Skill 1개와 선택적·호스트 비의존 운영 Skills 3개가 제공되며, 기본 동반 `trust-gates` 및 `truth-lines` Skills와 함께 사용하면 결정론적 검증과 화이트박스 정렬·리뷰 루프가 완성됩니다:

| Skill | 역할 |
| :--- | :--- |
| **[`ofidd`](../skills/ofidd/SKILL.md)** *(핵심)* | 정식 IDD 원칙, Playbooks(`init`, `upgrade`, `repair`, `write`, `guard`, `audit`), 템플릿 |
| **[`ofidd-issue`](../skills/ofidd-issue/SKILL.md)** *(선택)* | Issue 생성 전 점검, 직교 라벨, 이중 증적, 앵커 확인, 미리보기 확인 기반 변경 |
| **[`ofidd-pr`](../skills/ofidd-pr/SKILL.md)** *(선택)* | 작업 단위 diff, 최종 `HEAD` 검증 게이트 + `guard`, 미리보기 확인 기반 PR/MR 발행 |
| **[`ofidd-merge`](../skills/ofidd-merge/SKILL.md)** *(선택)* | fail-closed 준비 점검, Squash 우선(제한된 대체 전략 포함), 안전한 병합 후 정리 |
| **[`trust-gates`](https://github.com/CNJ-Devs/trust-gates)** *(기본 동반)* | 결정론적 검증 게이트를 위한 기본·교체 가능 동반 Skill — 별도 저장소(`npx skills add CNJ-Devs/trust-gates`) |
| **[`truth-lines`](https://github.com/CNJ-Devs/truth-lines)** *(기본 동반)* | 구현 전 정렬, 논리 완결성 감사, 그린 이후 독립 화이트박스 리뷰를 위한 기본·교체 가능 동반 Skill — 별도 저장소(`npx skills add CNJ-Devs/truth-lines`) |

*OFIDD는 어떤 검사 러너나 리뷰 워크플로와도 단독으로 동작하며, `trust-gates`와 `truth-lines`는 `init` 시 기본 활성화됩니다(언제든 자유롭게 교체하거나 제외 가능) — 이를 통해 완전한 엔드투엔드 검증 및 화이트박스 리뷰 루프를 제공합니다.*

## 아키텍처

<p align="center">
  <img src="../assets/ofidd-architecture.png" alt="OFIDD 단방향 의존성 아키텍처 — SKILL.md, playbooks, harness, references, assets/templates" width="100%" />
</p>

OFIDD는 `skills/ofidd/` 내부에서도 자체 단일 소유자 규칙을 CI로 검증되는 엄격한 단방향 의존성 그래프로 강제합니다. 하위 계층은 상위 계층을 참조하지 않으며, 어떤 규칙도 계층 간에 중복되지 않습니다.

- **전체 진입점 및 규칙 인덱스:** [`skills/ofidd/SKILL.md`](../skills/ofidd/SKILL.md)
- **정식 규칙, 하네스 및 템플릿:** [`skills/ofidd/references/`](../skills/ofidd/references/) · [`skills/ofidd/harness/`](../skills/ofidd/harness/) · [`skills/ofidd/assets/templates/`](../skills/ofidd/assets/templates/)

## 적용 범위

- **담당(Owns):** 코드베이스 명확성, 드리프트 방지, Issue 거버넌스, 증적 계보 — 언어, 애플리케이션 프레임워크, 테스트 러너, CI 스택과 무관합니다.
- **사전 요구 사항:** Git, Node.js >= 20(결정론적 보조 스크립트용, 서드파티 패키지 없음), GitHub Pull Requests 또는 GitLab Merge Requests(전체 루프 기준), 그리고 코딩 에이전트.
- **Issue 추적**에는 기본적으로 Git 호스트를 사용합니다(`TODO(#142)`). 현재 사용하는 `config.json`에 [`tracker`](../skills/ofidd/harness/project-config.md)를 설정하면 코드와 PR/MR 링크에서 외부 Issue 키(예: `TODO(ENG-142)`)를 사용할 수 있습니다.
- **현재 미지원:** GitHub와 GitLab 이외의 호스팅 플랫폼 또는 PR/MR 워크플로가 없는 저장소.
- **적용 제외:** 산문 문서 자체가 주 산출물인 상위 명세 저장소(RFC, 프로토콜 표준 등).

## 라이선스

[MIT](../LICENSE)
