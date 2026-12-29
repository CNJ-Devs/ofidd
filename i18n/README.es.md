<p align="center">
  <img src="../assets/ofidd-banner.png" alt="OFIDD — Open Framework for Invariant-Driven Development" width="100%" />
</p>

<h1 align="center">OFIDD</h1>

<p align="center">
  <strong>Specs will drift. Trust what you ship.</strong><br />
  Marco abierto para Desarrollo Guiado por Invariantes (Invariant-Driven Development, IDD) — mantén tu base de código autoexplicativa, libre de deriva y preparada para agentes de IA, sin mantener carpetas paralelas de especificaciones.
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/ofidd/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="https://agentskills.io"><img src="https://img.shields.io/badge/Agent_Skills-compatible-9A6700?style=plastic&labelColor=444D56" alt="Agent Skills: compatible" /></a>
  <a href="../skills/ofidd/SKILL.md"><img src="https://img.shields.io/badge/Stack-agnostic-6E7781?style=plastic&labelColor=444D56" alt="Stack: agnostic" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/ofidd?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · Español · <a href="README.de.md">Deutsch</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

> Esta es una traducción general del [README en inglés](../README.md) (fuente canónica). Todas las especificaciones normativas, reglas de harness y plantillas residen directamente en `skills/ofidd/references/`, `skills/ofidd/harness/` y `skills/ofidd/assets/templates/`.

---

## Inicio rápido

Pégalo en tu agente de programación (p. ej., Codex, Claude Code, Cursor, Antigravity, Copilot, Windsurf):

```text
Install ofidd (npx skills add CNJ-Devs/ofidd) and initialize it in this repository.
```

O ejecuta `npx skills add CNJ-Devs/ofidd` directamente, o copia `skills/ofidd/` (y cualquier directorio opcional `skills/ofidd-*/`) a `~/.agents/skills/` (global) / `.agents/skills/` (proyecto) — sigue [Agent Skills](https://agentskills.io).

## ¿Por qué IDD?

Mantener especificaciones persistentes en prosa en paralelo al código (un patrón ampliamente promovido bajo **Spec-Driven Development, SDD**) crea dos fuentes de verdad desde el primer momento, que se desalinean en cuanto un cambio en el código omite actualizar la documentación. Al mismo tiempo, como los agentes de programación tratan el contexto del repositorio como autoritativo e imitan los patrones existentes, la prosa desactualizada o inexacta los induce directamente a error. Eliminar toda documentación y comentarios evita esa deriva, pero descarta el contexto que el código no puede expresar y hace que se repitan los mismos errores.

**IDD resuelve esto dando a cada hecho un único lugar canónico** — el código posee el comportamiento actual, el contexto no derivable vive junto al código o en pocos documentos de propietario único, y ninguna especificación sombra, hoja de ruta estática ni `TODO` suelto contamina el repositorio.

```diff
@@ repo @@
- specs/auth.md          # refleja el código; caduca en el siguiente cambio
- ROADMAP.md             # planes futuros mezclados con la verdad actual
+ .ofidd/prep/           # materiales de alineación en gitignore; retirados al integrarse

@@ code @@
- // do not touch        # sin premisa falsable
- // TODO: fix later     # huérfano, sin responsable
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

| Tipo | Lugar canónico |
| :--- | :--- |
| **Comportamiento inferible del código** | Código fuente, tipos y configuraciones/esquemas autoritativos *(cero prosa)* |
| **Contexto local no inferible** | Comentario en línea o `@review-note` |
| **Invariantes transversales** | Documento Tier-3 puntual (`Owns` / `Excludes` / `Recheck when`) |
| **Bugs y trabajo futuro** | Gestor de Issues (`Type × Status`, enlazado vía `TODO(<issue-ref>)`) |
| **Alineación pre-código** | Sin seguimiento en Git (externa o en gitignore, p. ej., `.ofidd/prep/`), retirada tras integrarse |
| **Prueba de verificación** | Cuerpo del PR y mensaje de commit Git |

*Enrutamiento por defecto — consulta [Embudo de Información de Tres Niveles](../skills/ofidd/references/three-tier-funnel.md) para ver todas las reglas y exenciones (p. ej., comentarios en configs sin tipado, runbooks, `.env.example`, `.json` estricto).*

## Uso

Sin comandos especiales — pídeselo a tu agente en lenguaje natural:

- **Configurar un repositorio** — prepara `AGENTS.md`, `.ofidd/`, plantillas de Issue/PR y etiquetas opcionales sin sobrescribir archivos existentes (o usa el modo externo para vincularlo fuera del repositorio sin dejar rastro en el repo objetivo).
  ```text
  Initialize ofidd in this repository.
  ```
  ```text
  Initialize ofidd in external mode for this repository.
  ```
- **Escribir cambios sin deriva** — mantiene alineados el código, los comentarios en línea, la documentación y los Issues mientras construyes.
  ```text
  Implement this change following ofidd rules.
  ```
- **Revisar un diff antes de hacer commit** — inspecciona cambios sin confirmar o el diff de un PR en busca de deriva, docs caducados y `TODO` sin dueño.
  ```text
  Check my current diff with ofidd before I commit.
  ```
- **Auditar todo un repositorio** — escanea el repositorio primero en solo lectura y luego ayuda a migrar docs obsoletos a Issues.
  ```text
  Run a read-only ofidd audit on this repository.
  ```

## Skills

Instalar este repositorio (`npx skills add CNJ-Devs/ofidd`) proporciona un skill principal y tres skills operativos opcionales e independientes de la plataforma; combinarlo con los skills complementarios por defecto `trust-gates` y `truth-lines` completa el ciclo de verificación determinista y alineación/revisión de caja blanca:

| Skill | Función |
| :--- | :--- |
| **[`ofidd`](../skills/ofidd/SKILL.md)** *(principal)* | Principios canónicos de IDD, playbooks (`init`, `upgrade`, `repair`, `write`, `guard`, `audit`) y plantillas |
| **[`ofidd-issue`](../skills/ofidd-issue/SKILL.md)** *(opcional)* | Admisión previa de Issues, etiquetas ortogonales, evidencia en dos capas, verificación de anclajes y autorización de cambios en Issues |
| **[`ofidd-pr`](../skills/ofidd-pr/SKILL.md)** *(opcional)* | Diffs acotados a la tarea, gates de verificación + `guard` en `HEAD` final y autorización para publicar PR/MR |
| **[`ofidd-merge`](../skills/ofidd-merge/SKILL.md)** *(opcional)* | Comprobación fail-closed, Squash por defecto con alternativas acotadas y limpieza segura tras el merge |
| **[`trust-gates`](https://github.com/CNJ-Devs/trust-gates)** *(complemento por defecto)* | Skill complementario por defecto e intercambiable para gates de verificación determinista — repositorio separado (`npx skills add CNJ-Devs/trust-gates`) |
| **[`truth-lines`](https://github.com/CNJ-Devs/truth-lines)** *(complemento por defecto)* | Skill complementario por defecto e intercambiable para alineación pre-código, auditorías de cierre lógico y revisión independiente de caja blanca tras el verde — repositorio separado (`npx skills add CNJ-Devs/truth-lines`) |

*OFIDD funciona de forma independiente con cualquier ejecutor de checks o flujo de revisión; `trust-gates` y `truth-lines` se habilitan por defecto durante `init` (y siguen siendo libremente reemplazables o excluibles) para ofrecer el ciclo completo de verificación y revisión de caja blanca de extremo a extremo.*

## Arquitectura

<p align="center">
  <img src="../assets/ofidd-architecture.png" alt="Arquitectura unidireccional de OFIDD — SKILL.md, playbooks, harness, references y assets/templates" width="100%" />
</p>

OFIDD aplica su propia regla de propietario único dentro de `skills/ofidd/` mediante un grafo de dependencias estrictamente unidireccional verificado por CI: las capas inferiores nunca referencian a las superiores y ninguna regla se duplica entre capas.

- **Punto de entrada completo e índice de reglas:** [`skills/ofidd/SKILL.md`](../skills/ofidd/SKILL.md)
- **Reglas canónicas, harness y plantillas concretas:** [`skills/ofidd/references/`](../skills/ofidd/references/) · [`skills/ofidd/harness/`](../skills/ofidd/harness/) · [`skills/ofidd/assets/templates/`](../skills/ofidd/assets/templates/)

## Alcance

- **Cubre (`Owns`):** claridad del código, prevención de deriva, gobernanza de Issues y procedencia de evidencia — agnóstico respecto a lenguaje, framework de aplicación, test runner o stack de CI.
- **Requisitos previos:** Git, Node.js >= 20 (para scripts auxiliares deterministas; cero paquetes de terceros), Pull Requests de GitHub o Merge Requests de GitLab (para el ciclo completo) y un agente de programación.
- **Seguimiento de Issues** en la plataforma Git de forma predeterminada (`TODO(#142)`). Configura [`tracker`](../skills/ofidd/harness/project-config.md) en el archivo `config.json` activo para usar claves externas (p. ej., `TODO(ENG-142)`) en el código y en los enlaces de los PR/MR.
- **Aún no soportado:** plataformas distintas de GitHub y GitLab o repositorios sin un flujo de trabajo de PR/MR.
- **Fuera de alcance:** repositorios de especificaciones upstream (RFCs, estándares de protocolo) donde la prosa es el entregable principal.

## Licencia

[MIT](../LICENSE)
