import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { settleChecks } from "./settle-checks.mjs";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  deriveRepoKey,
  detectRepoIdentity,
  inspectSetup,
  loadProjectSchemas,
  normalizeRepoId,
  resolveExternalRoot,
  scanFootprintLeaks,
  validateAgainstSchema,
} from "../skills/ofidd/scripts/inspect-setup.mjs";
import { runRollbackCheck } from "../skills/ofidd/scripts/run-rollback-check.mjs";
import { runHygieneChecks } from "../skills/ofidd/scripts/check-hygiene.mjs";
import { writeTemplates } from "../skills/ofidd/scripts/render-templates.mjs";

const defaultCheck = ".ofidd/scripts/rollback-check.mjs";
const validExternalBase = { version: 1, ref: "v0.1.0", repoId: "github.com/cnj-devs/ofidd" };
const trackerBase = { name: "Work queue", keyPrefixes: ["ENG", "INFRA"] };
const patternTracker = { name: "Requests", keyPattern: "^REQ/2026/[0-9]+$" };
const invalidRegex = { name: "Invalid", keyPattern: "[unclosed" };
const trackerCases = [
  trackerBase,
  { ...trackerBase, keySeparator: "-" },
  { name: "T", keyPrefixes: ["T"], keySeparator: "" },
  { name: "项目", keyPrefixes: ["FS"], keySeparator: "#" },
  patternTracker,
  { ...patternTracker, keyPattern: "a".repeat(300) },
  { ...patternTracker, keyPattern: "a\nb|\u0000|\u001f|\u007f|\u0085|\u2028|\u2029" },
  { name: "Stories", keyPattern: "^sc-[0-9]+$", keySeparator: "-" },
  { ...patternTracker, keyPrefixes: ["REQ"] },
  { ...trackerBase, keyPattern: "(ENG|INFRA)#[0-9]+", keySeparator: "#" },
  { ...patternTracker, keyPattern: ".*", keySeparator: "" },
];
function expectedTracker(tracker) {
  return { keyPrefixes: null, keyPattern: null, keySeparator: tracker.keyPattern ? null : "-", ...tracker };
}
const legacyStages = { issue: "medium", pr: "low", merge: "none" };
const dimension = { id: "public-api", question: "Does the public API change?", criteria: "Inspect exports.", tier: "high" };
const floor = { id: "interfaces", paths: ["src/**/api?.*", "*.idl"], tier: "medium" };
const policy = { version: 1, dimensions: [dimension], protectedPaths: [floor] };

async function verifySchemas() {
const { default: Ajv2020 } = fs.existsSync(new URL("../node_modules/ajv", import.meta.url))
  ? await import("ajv/dist/2020.js")
  : await import("../skills/ofidd/scripts/utils/vendor/ajv.mjs");
const ajv = new Ajv2020({ allErrors: true, strict: true });

const { mainSchema, localSchema, externalSchema, policySchema } = loadProjectSchemas();
assert.equal(Object.hasOwn(localSchema, "$defs"), false, "local schema must not keep unused $defs");
const validateMain = ajv.compile(mainSchema);
const validateLocal = ajv.compile(localSchema);
const validateExternal = ajv.compile(externalSchema);

function assertSchemaParity(validator, schema, fixture, expected, label) {
  const ajvOk = validator(fixture);
  const builtIn = validateAgainstSchema(fixture, schema);
  assert.equal(ajvOk, expected, `${label} (ajv): ${ajv.errorsText(validator.errors)}`);
  assert.equal(builtIn.valid, expected, `${label} (inspect-setup): ${builtIn.errors.join("; ")}`);
}
assert.throws(() => validateAgainstSchema({}, { unknownKeyword: true }), /Unsupported JSON Schema keyword/);

// End-to-end: real CLI --manifest output must satisfy ofidd.schema.json.
const EXPECTED_PATHS = {
  github: [
    ".github/ISSUE_TEMPLATE/bug.yml",
    ".github/ISSUE_TEMPLATE/feature.yml",
    ".github/ISSUE_TEMPLATE/improvement.yml",
    ".github/pull_request_template.md",
  ],
  gitlab: [
    ".gitlab/issue_templates/Bug.md",
    ".gitlab/issue_templates/Feature.md",
    ".gitlab/issue_templates/Improvement.md",
    ".gitlab/merge_request_templates/Default.md",
  ],
};
function readManifest(host) {
  const manifest = JSON.parse(execFileSync(
    "node",
    ["skills/ofidd/scripts/render-templates.mjs", "--host", host, "--manifest"],
    { encoding: "utf8" }
  ));
  assert.deepEqual(Object.keys(manifest).sort(), ["host", "templates"]);
  assert.equal(manifest.host, host);
  assert.deepEqual(Object.keys(manifest.templates).sort(), EXPECTED_PATHS[host]);
  return manifest;
}

const manifest = readManifest("github");
const liveConfig = { version: 1, ref: "v0.1.0", host: manifest.host, templates: manifest.templates };
assertSchemaParity(validateMain, mainSchema, liveConfig, true, "live GitHub manifest config");
const gitlabManifest = readManifest("gitlab");
assertSchemaParity(
  validateMain,
  mainSchema,
  { version: 1, ref: "v0.1.0", host: "gitlab", templates: gitlabManifest.templates },
  true,
  "live GitLab manifest config"
);

// Main schema fixtures
assertSchemaParity(
  validateMain,
  mainSchema,
  { ...liveConfig, $schema: "./ofidd.schema.json", rulesFile: ".ofidd/rules.md", skills: {}, templates: { ".github/pull_request_template.md": null } },
  true,
  "valid main fixture (default rulesFile)"
);
assertSchemaParity(
  validateMain,
  mainSchema,
  { ...liveConfig, rulesFile: "docs/ofidd-rules.md" },
  true,
  "valid main fixture (nested rulesFile)"
);
for (const validRulesPath of ["RULES.MD", "docs/gov.markdown", ":(glob)rules.md"]) {
  assertSchemaParity(
    validateMain,
    mainSchema,
    { ...liveConfig, rulesFile: validRulesPath },
    true,
    `valid main rulesFile ${JSON.stringify(validRulesPath)}`
  );
}
assertSchemaParity(
  validateMain,
  mainSchema,
  { ...liveConfig, templates: { "a": null } },
  true,
  "single-char path fixture"
);
for (const rollbackCheckScript of [defaultCheck, "CHECK.mjs", "nested/path/check.mjs"]) {
  assertSchemaParity(validateMain, mainSchema, { ...liveConfig, rollbackCheckScript }, true, rollbackCheckScript);
}
for (const rollbackCheckScript of [
  "CHECK.MJS", "nested/path/check.mJs",
  null, "check.js", ".mjs", "dir/.mjs", "/check.mjs", "../check.mjs", ".git/check.mjs",
  "a//check.mjs", "a\\check.mjs", "C:/check.mjs", "bad\u0000name.mjs",
]) {
  assertSchemaParity(validateMain, mainSchema, { ...liveConfig, rollbackCheckScript }, false, JSON.stringify(rollbackCheckScript));
}
for (const badPath of [
  "/abs", "../outside", "a/../b", "a/..", ".", "a/.",
  ".git", ".git.", ".GIT/config", ".ofidd/", "a//b", "a\\b", " ",
  "\u0000", "a\u0000b", "a\u0007b", "a\tb", "a\u000bb", "a\fb",
  "a\u001fb", "a\u007fb", "a\u0085b", "a\u2028b", "a\u2029b",
  "C:/foo", "C:foo",
]) {
  assertSchemaParity(validateMain, mainSchema, { ...liveConfig, rulesFile: badPath }, false, `main rulesFile ${JSON.stringify(badPath)}`);
  assertSchemaParity(validateMain, mainSchema, { ...liveConfig, templates: { [badPath]: null } }, false, `main templates key ${JSON.stringify(badPath)}`);
}
for (const bad of [
  { ...liveConfig, $schema: "  " },
  { ...liveConfig, $schema: "x\u0007" },
  { ...liveConfig, ref: "main" },
  { ...liveConfig, ref: "v1\u0000" },
  { ...liveConfig, host: "unsupported" },
  { ...liveConfig, workspaceDir: ".ofidd" },
  { ...liveConfig, templates: { ".github/pull_request_template.md": "sha256:bad" } },
  { ...liveConfig, extraKey: true },
  { ...liveConfig, skills: { "BadName": "enabled" } },
  { ...liveConfig, rulesFile: null },
  { ...liveConfig, rulesFile: "labels.yml" },
  { ...liveConfig, rulesFile: ".ofidd/config.json" },
  { ...liveConfig, rulesFile: ".gitignore" },
  { ...liveConfig, rulesFile: ".md" },
  { ...liveConfig, rulesFile: "docs/.md" },
  { ...liveConfig, extraRules: { write: ["x"] } },
]) {
  assertSchemaParity(validateMain, mainSchema, bad, false, `main schema reject ${JSON.stringify(bad)}`);
}

// Local override schema fixtures
assertSchemaParity(validateLocal, localSchema, {}, true, "empty local fixture");
assertSchemaParity(
  validateLocal,
  localSchema,
  { version: 1, skills: { companion: "declined", other: null } },
  true,
  "valid local fixture"
);
assertSchemaParity(
  validateLocal,
  localSchema,
  { skills: null },
  true,
  "null local fixture"
);
for (const bad of [
  { $schema: "  " },
  { workspaceDir: ".ofidd" },
  { workspaceDir: null },
  { ref: "v0.1.0" },
  { host: "github" },
  { templates: { ".github/pull_request_template.md": null } },
  { rulesFile: ".ofidd/rules.md" },
  { rulesFile: null },
  { rollbackCheckScript: defaultCheck },
  { rollbackCheckScript: null },
  { version: 2 },
  { unknownKey: 1 },
  { skills: { companion: "invalid" } },
  { skills: { "BadName": "enabled" } },
]) {
  assertSchemaParity(validateLocal, localSchema, bad, false, `local schema reject ${JSON.stringify(bad)}`);
}

// External harness schema fixtures
for (const okExt of [
  validExternalBase,
  {
    ...validExternalBase,
    $schema: "./ofidd.external.schema.json",
    repoId: "gitlab.com/team-a/shared/sub/api",
    host: "gitlab",
    skills: { companion: "declined" },
    rulesFile: "rules.md",
    rollbackCheckScript: "scripts/rollback-check.mjs",
  },
  { ...validExternalBase, rulesFile: "docs/RULES.MARKDOWN", rollbackCheckScript: "checks/rb.mjs" },
  { version: 1, ref: "v0.2.0", repoId: "gitlab.internal:8443/org/sub/app" },
  { version: 1, ref: "v0.2.0", repoId: "github.com/org/.github", host: "github" },
  { version: 1, ref: "v0.2.0", repoId: "local:/Users/alice/My Projects/demo" },
  { version: 1, ref: "v0.2.0", repoId: "local:C:/Users/alice/demo" },
]) {
  assertSchemaParity(validateExternal, externalSchema, okExt, true, `external schema accept ${JSON.stringify(okExt.repoId)}`);
}
for (const badExt of [
  { version: 1, ref: "v0.1.0" },
  { ...validExternalBase, version: 2 },
  { ...validExternalBase, ref: "main" },
  { ...validExternalBase, ref: "HEAD" },
  { ...validExternalBase, $schema: "  " },
  { ...validExternalBase, repoId: "" },
  { ...validExternalBase, repoId: "github.com/Org/Repo" },
  { ...validExternalBase, repoId: "github.com/org/repo.git" },
  { ...validExternalBase, repoId: "github.com/org/../repo" },
  { ...validExternalBase, repoId: "github.com/org/." },
  { ...validExternalBase, repoId: "local:relative/path" },
  { ...validExternalBase, repoId: "local:/" },
  { ...validExternalBase, repoId: "local:/a/../b" },
  { ...validExternalBase, repoId: "local:/a/b/" },
  { ...validExternalBase, repoId: "local:C:\\Users\\alice\\repo" },
  { ...validExternalBase, host: "bitbucket" },
  { ...validExternalBase, role: "full" },
  { ...validExternalBase, templates: { ".github/pull_request_template.md": null } },
  { ...validExternalBase, workspaceDir: ".ofidd" },
  { ...validExternalBase, extraRules: { write: ["x"] } },
  { ...validExternalBase, rulesFile: null },
  { ...validExternalBase, rulesFile: "../outside.md" },
  { ...validExternalBase, rulesFile: "/abs/rules.md" },
  { ...validExternalBase, rulesFile: "rules.txt" },
  { ...validExternalBase, rulesFile: ".md" },
  { ...validExternalBase, rollbackCheckScript: null },
  { ...validExternalBase, rollbackCheckScript: "../rb.mjs" },
  { ...validExternalBase, rollbackCheckScript: "rb.js" },
  { ...validExternalBase, rollbackCheckScript: "rb.MJS" },
  { ...validExternalBase, activeMode: "external" },
  { ...validExternalBase, externalBindingDormant: true },
  { ...validExternalBase, dormantExternalDrafts: true },
  { ...validExternalBase, skills: { "BadName": "enabled" } },
]) {
  assertSchemaParity(validateExternal, externalSchema, badExt, false, `external schema reject ${JSON.stringify(badExt)}`);
}

// Issue routing belongs to the active shared config, independent of the Git host.
const maxPrefixes = Array.from({ length: 32 }, (_, i) => `A_${String(i).padStart(14, "0")}`);
const nestedPrefix = "[".repeat(10000) + "0" + "]".repeat(10000);
const malformedPrefixes = JSON.parse(`[${nestedPrefix},${nestedPrefix}]`);
assert.deepEqual(mainSchema.properties.tracker, externalSchema.properties.tracker);
for (const [validate, schema, base] of [
  [validateMain, mainSchema, liveConfig],
  [validateExternal, externalSchema, validExternalBase],
]) {
  const applyDefaults = new Ajv2020({ strict: true, useDefaults: true }).compile(schema);
  for (const tracker of [patternTracker, { ...patternTracker, keyPrefixes: ["REQ"] }]) {
    const config = { ...base, tracker: { ...tracker } };
    assert.equal(applyDefaults(config), true);
    assert.equal(Object.hasOwn(config.tracker, "keySeparator"), false);
  }
  for (const tracker of [...trackerCases, invalidRegex,
    { name: "🚀".repeat(64), keyPrefixes: maxPrefixes }]) {
    assertSchemaParity(validate, schema, { ...base, tracker }, true, `valid tracker ${tracker.name}`);
  }
  assertSchemaParity(validate, schema, { ...base, tracker: { ...trackerBase, keyPrefixes: malformedPrefixes } },
    false, "deeply nested non-string prefixes must fail without recursing into their contents");
  for (const tracker of [
    null, [], "ENG", {}, { name: "Team" }, { keyPrefixes: ["ENG"] },
    { ...trackerBase, pattern: ".*" }, { keyPattern: ".*" }, { name: "Team", keySeparator: "-" },
    { ...patternTracker, keyPrefixes: [] },
    ...[null, 1, ""].map(keyPattern => ({ ...trackerBase, keyPattern })),
    ...[0, "", " ", " Team", "Team ", "a\nb", "a\u0000b", "a\u007fb",
      "\u0085", "a\u0085b", "a\u2028b", "a\u2029b", "🚀".repeat(65)]
      .map(name => ({ ...trackerBase, name })),
    ...[null, "ENG", [], ["A", "A"], [...maxPrefixes, "B"], [1], [""], ["eng"], ["9A"], ["_A"],
      ["A-B"], ["A.*"], ["A|B"], ["A "], ["A".repeat(17)]].map(keyPrefixes => ({ ...trackerBase, keyPrefixes })),
    ...[null, 1, "_", " ", "--", ".*"].map(keySeparator => ({ ...trackerBase, keySeparator })),
  ]) {
    assertSchemaParity(validate, schema, { ...base, tracker }, false, `invalid tracker ${JSON.stringify(tracker)}`);
  }
}
for (const tracker of [trackerBase, patternTracker, null]) {
  assertSchemaParity(validateLocal, localSchema, { tracker }, false, "local tracker override");
}

for (const [validate, schema, base] of [
  [validateMain, mainSchema, liveConfig],
  [validateLocal, localSchema, {}],
  [validateExternal, externalSchema, validExternalBase],
]) {
  assert.equal(schema.additionalProperties, false);
  assert.equal(Object.hasOwn(schema.properties, "autonomy"), false);
  assertSchemaParity(validate, schema, base, true, schema.title);
  for (const autonomy of [legacyStages, {}, null]) {
    const fixture = { ...base, autonomy };
    assertSchemaParity(validate, schema, fixture, false, `${schema.title} rejects legacy autonomy`);
    assert.equal(validate.errors.length, 1);
    assert.equal(validate.errors[0].keyword, "additionalProperties");
    assert.equal(validate.errors[0].params.additionalProperty, "autonomy");
    assert.deepEqual(validateAgainstSchema(fixture, schema).errors, ["$.autonomy: unexpected property"]);
  }
}

const validatePolicy = ajv.compile(policySchema);
for (const fixture of [policy, { version: 1, dimensions: [] }, { ...policy, $schema: "./policy.json" }, { ...policy, $schema: "https://example.org/policy.json" }]) {
  assertSchemaParity(validatePolicy, policySchema, fixture, true, "valid policy");
}
for (const fixture of [
  { ...policy, $schema: "a b" }, { ...policy, $schema: "a\u0085b" },
  {}, { ...policy, version: 2 }, { ...policy, thresholds: {} }, { ...policy, uncoveredTier: "low" },
  { ...policy, dimensions: Array(65).fill(dimension) }, { ...policy, protectedPaths: Array(65).fill(floor) },
  ...[{ id: "Bad id" }, { question: "  " }, { criteria: 1 }, { tier: "other" }, { extra: true }]
    .map(patch => ({ ...policy, dimensions: [{ ...dimension, ...patch }] })),
  ...[[], ["/root"], ["a/../b"], [".git/*"], ["a//b"], ["x\\y"], ["C:/a"], ["."], [""]]
    .map(paths => ({ ...policy, protectedPaths: [{ ...floor, paths }] })),
  { ...policy, protectedPaths: [{ ...floor, tier: "low" }] },
]) assertSchemaParity(validatePolicy, policySchema, fixture, false, "reject bad policy");
for (const changeTieringPolicyFile of ["policy/tiering.json", "../x.json", ".git/x.json", "/x.json", "x.md", null]) {
  const ok = changeTieringPolicyFile === "policy/tiering.json";
  assertSchemaParity(validateMain, mainSchema, { ...liveConfig, changeTieringPolicyFile }, ok, "project policy path");
  assertSchemaParity(validateExternal, externalSchema, { ...validExternalBase, changeTieringPolicyFile }, ok, "external policy path");
  assertSchemaParity(validateLocal, localSchema, { changeTieringPolicyFile }, false, "local policy override");
}
return liveConfig;
}

// Deterministic setup inspection tests
function assertNoExecutionSettings(report) {
  assert.equal(Object.hasOwn(report, "autonomySource"), false);
  assert.equal(Object.hasOwn(report, "autonomyBaseVerified"), false);
  if (report.effective) assert.equal(Object.hasOwn(report.effective, "autonomy"), false);
}

function assertLegacyConfigRejected(report, layer) {
  assert.equal(report.state, "broken");
  assert.equal(report.intact, false);
  assert.ok(report.reasons.includes(`schema_invalid_${layer}_config`));
  const info = report.config[layer];
  assert.equal(info.status, "schema_invalid");
  assert.equal(info.valid, false);
  assert.equal(info.value, null);
  assert.deepEqual(info.errors, ["$.autonomy: unexpected property"]);
  assertNoExecutionSettings(report);
}

const CANONICAL_OFIDD_GITIGNORE = fs.readFileSync("skills/ofidd/assets/templates/ofidd.gitignore", "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ofidd-inspect-"));
const makeCase = name => {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const writeText = (root, rel, text) => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, "utf8");
};
const seedIntact = (
  name,
  host = "github",
  {
    ref = "v0.1.0",
    entrypoint = "AGENTS.md",
    ofiddGitignore = CANONICAL_OFIDD_GITIGNORE,
    rootGitignore = null,
    extraConfig = {},
  } = {},
) => {
  const dir = makeCase(name);
  const rendered = writeTemplates(host, dir);
  writeText(dir, entrypoint, "# Rules\nFollow OFIDD.\n");
  if (ofiddGitignore !== null) writeText(dir, ".ofidd/.gitignore", ofiddGitignore);
  if (rootGitignore !== null) writeText(dir, ".gitignore", rootGitignore);
  const cfg = { version: 1, ref, host, templates: rendered.templates, ...extraConfig };
  writeText(dir, ".ofidd/config.json", JSON.stringify(cfg, null, 2));
  return { dir, rendered, cfg };
};

const rollbackCLI = "skills/ofidd/scripts/run-rollback-check.mjs";
const assertCLI = (expected, args, { status, stdout, stderr }) => {
  assert.equal(status, expected, JSON.stringify({ args, stdout, stderr }));
  if (expected === 1) {
    assert.equal(stdout, "");
    const error = JSON.parse(stderr);
    assert.equal(error.status, "error");
    assert.ok(error.error);
    return error;
  }
  return { result: JSON.parse(stdout), stderr };
};
const checkCLI = (dir, expected, ...args) => assertCLI(expected, args,
  spawnSync(process.execPath, [rollbackCLI, "--repo", dir, ...args], { encoding: "utf8" }));
const noCheck = {
  configured: false, scriptPath: null, required: false, reasons: [], prBodyChecked: false, prBodyValid: null,
  verified: false, verification: { configured: false, status: "not_run", reasons: [] },
};
const absent = { configured: false, status: "absent", reasons: [] };
const starter = fs.readFileSync("skills/ofidd/assets/templates/rollback-check.mjs", "utf8");
const secretFile = path.join(tmpRoot, "secret.json");

async function verifyInRepo() {
  {
    const { dir, cfg } = seedIntact("policy");
    execFileSync("git", ["init", "-q", dir]);
    const inspect = (options = {}) => inspectSetup(dir, { inRepo: true, targetRef: cfg.ref, ...options });
    const name = ".ofidd/change-tiering-policy.json";
    const config = extra => writeText(dir, ".ofidd/config.json", JSON.stringify({ ...cfg, ...extra }));
    assert.equal(inspect().effective.changeTieringPolicyFile, null);
    assert.equal(inspect({ entrypoint: name }).entrypoint.targetState, "collision");
    writeText(dir, name, JSON.stringify(policy));
    assert.equal(inspect().changeTieringPolicyFile.targetState, "untracked");
    execFileSync("git", ["-C", dir, "add", name]);
    assert.deepEqual(inspect().changeTieringPolicyFile, { path: name, source: "auto", status: "ok" });
    assert.equal(inspect().effective.changeTieringPolicyFile, name);
    writeText(dir, ".gitignore", name + "\n");
    assert.equal(inspect().changeTieringPolicyFile.targetState, "ignored");
    fs.unlinkSync(path.join(dir, ".gitignore"));
    for (const invalid of ["{", JSON.stringify({ ...policy, dimensions: [dimension, dimension] }),
      JSON.stringify({ ...policy, protectedPaths: [{ ...floor, id: dimension.id }] })]) {
      writeText(dir, name, invalid);
      const report = inspect();
      assert.equal(report.state, "broken");
      assert.ok(report.changeTieringPolicyFile.errors.length);
    }
    const custom = "other.json";
    config({ changeTieringPolicyFile: custom });
    assert.equal(inspect().changeTieringPolicyFile.status, "missing");
    fs.symlinkSync(name, path.join(dir, custom));
    assert.equal(inspect().changeTieringPolicyFile.targetState, "symlink");
    fs.unlinkSync(path.join(dir, custom));
    writeText(dir, custom, JSON.stringify(policy));
    execFileSync("git", ["-C", dir, "add", custom]);
    assert.equal(inspect().effective.changeTieringPolicyFile, custom);
    assert.equal(inspect({ entrypoint: custom }).changeTieringPolicyFile.targetState, "collision");
    config({ changeTieringPolicyFile: custom, templates: { ...cfg.templates, [custom]: null } });
    assert.equal(inspect().changeTieringPolicyFile.targetState, "collision");
    for (const changeTieringPolicyFile of [".ofidd/config.json", ".ofidd/runtime/a.json", ".ofidd/prep/a.json"]) {
      config({ changeTieringPolicyFile });
      assert.equal(inspect().changeTieringPolicyFile.targetState, "collision");
    }
  }

  {
    const { dir, cfg } = seedIntact("monorepo/project");
    const root = path.dirname(dir);
    const name = ".ofidd/change-tiering-policy.json";
    execFileSync("git", ["init", "-q", root]);
    writeText(dir, name, JSON.stringify(policy));
    execFileSync("git", ["-C", dir, "add", name]);
    const inspect = () => inspectSetup(dir, { inRepo: true, targetRef: cfg.ref });
    const report = inspect();
    assert.equal(report.intact, true, JSON.stringify(report.reasons));
    assert.equal(report.effective.changeTieringPolicyFile, name);
    writeText(root, ".gitignore", "project/" + name + "\n");
    assert.equal(inspect().changeTieringPolicyFile.targetState, "ignored");
  }

  // 1. Empty repo -> uninitialized (root .gitignore absent is valid)
  const r01 = inspectSetup(makeCase("s01-empty"), { targetRef: "v0.1.0" });
  assert.equal(r01.state, "uninitialized");
  assert.equal(r01.rootGitignore.status, "absent");
  assert.equal(r01.gitignore.status, "missing_file");
  assert.deepEqual(r01.rulesFile, { path: null, source: "none", status: "none" });
  assert.deepEqual(r01.rollbackCheckScript, { path: null, source: "none", status: "none" });
  assert.deepEqual(r01.missingTemplates, []);

  // 2. Unrelated AGENTS.md + unrelated PR template (+ conflicting root .gitignore) -> uninitialized, exposing rootGitignore
  const s02 = makeCase("s02-unrelated");
  writeText(s02, "AGENTS.md", "# Project\nRun npm test.\n");
  writeText(s02, ".github/pull_request_template.md", "## Summary\nDescribe your change.\n");
  assert.equal(inspectSetup(s02, { targetRef: "v0.1.0" }).state, "uninitialized");
  const s02RootConflict = makeCase("s02-uninit-root-conflict");
  writeText(s02RootConflict, ".gitignore", ".ofidd/\n");
  const r02RootConflict = inspectSetup(s02RootConflict, { targetRef: "v0.1.0" });
  assert.equal(r02RootConflict.state, "uninitialized");
  assert.equal(r02RootConflict.rootGitignore.status, "ignores_ofidd");
  assert.equal(r02RootConflict.rootGitignore.ignoresOfiddTracked, true);

  // 3. Intact GitHub repo (absent root .gitignore & benign root .gitignore) -> up-to-date
  const s03 = seedIntact("s03-github-ok", "github");
  const r03 = inspectSetup(s03.dir, { targetRef: "v0.1.0" });
  assert.equal(r03.state, "up-to-date");
  assert.equal(r03.intact, true);
  assert.equal(r03.recordedManifestVerified, true);
  assert.equal(r03.gitignore.status, "ok");
  assert.equal(r03.rootGitignore.status, "absent");
  assert.equal(Object.hasOwn(r03.effective, "workspaceDir"), false);
  assert.deepEqual(r03.rulesFile, { path: null, source: "none", status: "none" });
  assert.equal(r03.effective.rulesFile, null);
  assert.equal(r03.effective.tracker, null);
  assertNoExecutionSettings(r01);
  assert.equal(r01.effective, null);
  assertNoExecutionSettings(r03);
  assert.deepEqual(r03.rollbackCheckScript, r01.rollbackCheckScript);
  assert.equal(r03.effective.rollbackCheckScript, null);
  const s03BenignRoot = seedIntact("s03-github-benign-root", "github", { rootGitignore: ".DS_Store\nnode_modules/\n" });
  const r03BenignRoot = inspectSetup(s03BenignRoot.dir, { targetRef: "v0.1.0" });
  assert.equal(r03BenignRoot.state, "up-to-date");
  assert.equal(r03BenignRoot.rootGitignore.status, "ok");

  // 4. Intact GitLab repo -> up-to-date
  const s04 = seedIntact("s04-gitlab-ok", "gitlab");
  assert.equal(inspectSetup(s04.dir, { targetRef: "v0.1.0" }).state, "up-to-date");

  const trackerRepo = seedIntact("tracker", "github");
  for (const tracker of trackerCases) {
    writeText(trackerRepo.dir, ".ofidd/config.json", JSON.stringify({ ...trackerRepo.cfg, tracker }));
    const report = inspectSetup(trackerRepo.dir, { targetRef: "v0.2.0" });
    assert.equal(report.state, "outdated");
    assert.equal(report.effective.host, "github");
    assert.deepEqual(report.effective.tracker, expectedTracker(tracker));
    assert.deepEqual(report.config.main.value.tracker, tracker);
  }
  writeText(trackerRepo.dir, ".ofidd/config.local.json", JSON.stringify({ tracker: null }));
  const localTracker = inspectSetup(trackerRepo.dir);
  assert.equal(localTracker.state, "broken");
  assert.ok(localTracker.reasons.includes("schema_invalid_local_config"));
  assert.deepEqual(localTracker.effective.tracker, expectedTracker(trackerCases.at(-1)));
  fs.unlinkSync(path.join(trackerRepo.dir, ".ofidd/config.local.json"));
  for (const tracker of [{ name: "Missing" }, invalidRegex]) {
    writeText(trackerRepo.dir, ".ofidd/config.json", JSON.stringify({ ...trackerRepo.cfg, tracker }));
    const report = inspectSetup(trackerRepo.dir);
    assert.equal(report.state, "broken");
    assert.equal(report.config.main.status, "schema_invalid");
    assert.equal(report.effective, null);
    if (tracker === invalidRegex) assert.match(report.config.main.errors.join(" "), /tracker\.keyPattern/);
  }
  const badTracker = { ...trackerBase, keyPrefixes: ["ENG", "ENG"] };
  const badTrackerRepo = seedIntact("bad-tracker", "gitlab", { extraConfig: { tracker: badTracker } });
  const invalidTracker = inspectSetup(badTrackerRepo.dir);
  assert.equal(invalidTracker.state, "broken");
  assert.ok(invalidTracker.reasons.includes("schema_invalid_main_config"));
  assert.equal(invalidTracker.effective, null);

  {
    const cli = "skills/ofidd/scripts/inspect-setup.mjs";
    const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
    assert.doesNotMatch(help, /--base\b/);
    assert.match(help, /--target-ref/);
    const args = [cli, "--repo", s03.dir, "--target-ref", s03.cfg.ref];
    const report = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }));
    assert.equal(report.state, "up-to-date");
    assert.deepEqual(report.effective, r03.effective);
    assertNoExecutionSettings(report);
    const rejected = spawnSync(process.execPath, [...args, "--base", "HEAD"], { encoding: "utf8" });
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, "");
    const failure = JSON.parse(rejected.stderr);
    assert.equal(failure.status, "error");
    assert.match(failure.error, /Unknown option ['"]--base['"]/);
  }

  {
    const skills = { companion: "declined" };
    const { dir, cfg } = seedIntact("legacy-config", "github", { extraConfig: { skills, tracker: trackerBase } });
    const inspect = () => inspectSetup(dir, { targetRef: cfg.ref });
    const main = ".ofidd/config.json";
    const local = ".ofidd/config.local.json";
    writeText(dir, main, JSON.stringify({ ...cfg, autonomy: legacyStages }));
    const invalidMain = inspect();
    assertLegacyConfigRejected(invalidMain, "main");
    assert.equal(invalidMain.effective, null);
    writeText(dir, main, JSON.stringify(cfg));
    const override = { skills: { companion: "enabled" } };
    writeText(dir, local, JSON.stringify({ ...override, autonomy: null }));
    const invalidLocal = inspect();
    assertLegacyConfigRejected(invalidLocal, "local");
    assert.deepEqual(invalidLocal.effective.skills, skills);
    assert.deepEqual(invalidLocal.effective.tracker, expectedTracker(trackerBase));

    writeText(dir, local, JSON.stringify(override));
    const repaired = inspect();
    assert.equal(repaired.state, "up-to-date");
    assert.deepEqual(repaired.config.main.value, cfg);
    assert.deepEqual(repaired.config.local.value, override);
    assert.deepEqual(repaired.effective.skills, override.skills);
    assert.deepEqual(repaired.effective.tracker, expectedTracker(trackerBase));
    assertNoExecutionSettings(repaired);

    writeText(dir, local, "{");
    const malformed = inspect();
    assert.equal(malformed.state, "broken");
    assert.ok(malformed.reasons.includes("invalid_local_json"));
    assert.deepEqual(malformed.effective.skills, skills);
    fs.unlinkSync(path.join(dir, local));
    fs.symlinkSync("config.json", path.join(dir, local));
    const unsafe = inspect();
    assert.ok(unsafe.reasons.includes("unsafe_local_config"));
    assert.deepEqual(unsafe.effective.skills, skills);
    fs.unlinkSync(path.join(dir, local));
    fs.unlinkSync(path.join(dir, "AGENTS.md"));
    const broken = inspect();
    assert.ok(broken.reasons.includes("missing_entrypoint"));
    assertNoExecutionSettings(broken);
    fs.unlinkSync(path.join(dir, main));
    const missing = inspect();
    assert.ok(missing.reasons.includes("missing_ofidd_config"));
    assert.equal(missing.effective, null);
    assertNoExecutionSettings(missing);
  }

  // 5. Customization + null opt-out + RFC 7396 local override/clear
  const s05 = seedIntact("s05-custom-local", "github", {
    extraConfig: { skills: { alpha: "enabled", beta: "declined" } },
  });
  writeText(s05.dir, ".github/pull_request_template.md", "## Custom PR\n");
  const s05Cfg = JSON.parse(fs.readFileSync(path.join(s05.dir, ".ofidd/config.json"), "utf8"));
  s05Cfg.templates[".github/ISSUE_TEMPLATE/bug.yml"] = null;
  writeText(s05.dir, ".ofidd/config.json", JSON.stringify(s05Cfg, null, 2));
  fs.unlinkSync(path.join(s05.dir, ".github/ISSUE_TEMPLATE/bug.yml"));
  writeText(s05.dir, ".ofidd/config.local.json", JSON.stringify({ skills: { alpha: null, gamma: "enabled" } }));
  const r05 = inspectSetup(s05.dir, { targetRef: "v0.1.0" });
  assert.equal(r05.state, "up-to-date");
  assert.equal(r05.templates[".github/pull_request_template.md"].status, "different");
  assert.equal(r05.templates[".github/ISSUE_TEMPLATE/bug.yml"].status, "opted_out");
  assert.deepEqual(r05.effective.skills, { beta: "declined", gamma: "enabled" });
  assert.equal(Object.hasOwn(r05.effective, "workspaceDir"), false);
  writeText(s05.dir, ".ofidd/config.local.json", JSON.stringify({ skills: null }));
  const r05Clear = inspectSetup(s05.dir, { targetRef: "v0.1.0" });
  assert.equal(r05Clear.state, "up-to-date");
  assert.deepEqual(r05Clear.effective.skills, {});

  // 6. Intact at v0.1.0 with targetRef v0.2.0 -> outdated
  const r06 = inspectSetup(s03.dir, { targetRef: "v0.2.0" });
  assert.equal(r06.state, "outdated");
  assert.equal(r06.recordedManifestVerified, false);
  assert.notEqual(r06.targetDiff, null);
  assert.equal(r06.targetDiff.added.length, 0);
  assert.equal(r06.targetDiff.obsolete.length, 0);

  // 7. Custom target templates dir with added (absent + conflict) and removed obsolete template -> still outdated
  const v2Tpl = makeCase("tpl-v2");
  fs.cpSync("skills/ofidd/assets/templates", v2Tpl, { recursive: true });
  fs.unlinkSync(path.join(v2Tpl, "issue-templates/improvement.json"));
  writeText(v2Tpl, "issue-templates/release.json", JSON.stringify({
    id: "release",
    name: "Release",
    description: "Release tracking",
    titlePrefix: "[Release]: ",
    labels: ["type:feature", "status:triage"],
    fields: [{ id: "summary", type: "textarea", label: "Summary", description: "Notes", required: true }],
  }));
  const r07Absent = inspectSetup(s03.dir, { targetRef: "v0.2.0", templatesDir: v2Tpl });
  assert.equal(r07Absent.state, "outdated");
  assert.equal(r07Absent.intact, true);
  assert.deepEqual(r07Absent.targetDiff.added.map(a => [a.path, a.diskStatus]), [[".github/ISSUE_TEMPLATE/release.yml", "missing"]]);
  assert.deepEqual(r07Absent.targetDiff.obsolete, [{ path: ".github/ISSUE_TEMPLATE/improvement.yml", diskStatus: "file" }]);
  writeText(s03.dir, ".github/ISSUE_TEMPLATE/release.yml", "name: User custom release\n");
  const r07Conflict = inspectSetup(s03.dir, { targetRef: "v0.2.0", templatesDir: v2Tpl });
  assert.equal(r07Conflict.state, "outdated");
  assert.deepEqual(r07Conflict.targetDiff.added.map(a => [a.path, a.diskStatus]), [[".github/ISSUE_TEMPLATE/release.yml", "conflict"]]);
  fs.unlinkSync(path.join(s03.dir, ".github/ISSUE_TEMPLATE/release.yml"));

  // 8. Intact repo without --target-ref -> intact: true, state: null, needsTargetRef: true
  const r08 = inspectSetup(s03.dir);
  assert.equal(r08.intact, true);
  assert.equal(r08.state, null);
  assert.equal(r08.needsTargetRef, true);

  // 9. broken overrides outdated
  const s09 = seedIntact("s09-broken-outdated", "github", { ofiddGitignore: "*.local.*\n" });
  const r09 = inspectSetup(s09.dir, { targetRef: "v0.2.0" });
  assert.equal(r09.state, "broken");
  assert.ok(r09.reasons.includes("missing_ofidd_gitignore_entries"));
  assert.deepEqual(r09.gitignore.missingEntries, ["prep/", "runtime/"]);

  // 10. Missing AGENTS.md pointer -> broken; custom --entrypoint -> up-to-date
  const s10 = seedIntact("s10-entrypoint", "github", { entrypoint: "CUSTOM_AGENTS.md" });
  assert.equal(inspectSetup(s10.dir, { targetRef: "v0.1.0" }).state, "broken");
  assert.equal(inspectSetup(s10.dir, { targetRef: "v0.1.0", entrypoint: "CUSTOM_AGENTS.md" }).state, "up-to-date");

  // 11. .ofidd/.gitignore and root .gitignore edge cases
  const s11Missing = seedIntact("s11-missing-ofidd-ig", "github", { ofiddGitignore: null });
  const r11Missing = inspectSetup(s11Missing.dir, { targetRef: "v0.1.0" });
  assert.equal(r11Missing.state, "broken");
  assert.equal(r11Missing.gitignore.status, "missing_file");
  assert.ok(r11Missing.reasons.includes("missing_ofidd_gitignore"));
  const s11NoWildcard = seedIntact("s11-only-config-local", "github", { ofiddGitignore: "config.local.json\nprep/\nruntime/\n" });
  const r11NoWildcard = inspectSetup(s11NoWildcard.dir, { targetRef: "v0.1.0" });
  assert.equal(r11NoWildcard.state, "broken");
  assert.deepEqual(r11NoWildcard.gitignore.missingEntries, ["*.local.*"]);
  assert.ok(r11NoWildcard.reasons.includes("missing_ofidd_gitignore_entries"));
  const s11NoPrep = seedIntact("s11-no-prep", "github", { ofiddGitignore: "*.local.*\nruntime/\n" });
  const r11NoPrep = inspectSetup(s11NoPrep.dir, { targetRef: "v0.1.0" });
  assert.equal(r11NoPrep.state, "broken");
  assert.deepEqual(r11NoPrep.gitignore.missingEntries, ["prep/"]);
  const s11NoRuntime = seedIntact("s11-no-runtime", "github", { ofiddGitignore: "*.local.*\nprep/\n" });
  const r11NoRuntime = inspectSetup(s11NoRuntime.dir, { targetRef: "v0.1.0" });
  assert.equal(r11NoRuntime.state, "broken");
  assert.deepEqual(r11NoRuntime.gitignore.missingEntries, ["runtime/"]);
  const s11Negated = seedIntact("s11-negated", "github", { ofiddGitignore: "*.local.*\nprep/\n!prep/\nruntime/\n" });
  assert.equal(inspectSetup(s11Negated.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s11DirOnly = seedIntact("s11-dironly", "github", { ofiddGitignore: "*.local.*/\nprep/\nruntime/\n" });
  assert.equal(inspectSetup(s11DirOnly.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s11Star = seedIntact("s11-star", "github", { ofiddGitignore: "*.local.*\nprep/*\nruntime/*\n" });
  assert.equal(inspectSetup(s11Star.dir, { targetRef: "v0.1.0" }).state, "up-to-date");
  const s11IgCfg = seedIntact("s11-ignores-config", "github", { ofiddGitignore: "*.local.*\nprep/\nruntime/\nconfig.json\n" });
  const r11IgCfg = inspectSetup(s11IgCfg.dir, { targetRef: "v0.1.0" });
  assert.equal(r11IgCfg.state, "broken");
  assert.equal(r11IgCfg.gitignore.status, "ignores_tracked");
  assert.equal(r11IgCfg.gitignore.ignoresTrackedFiles, true);
  assert.ok(r11IgCfg.reasons.includes("ofidd_gitignore_ignores_tracked"));
  const s11IgSelf = seedIntact("s11-ignores-self", "github", { ofiddGitignore: "*.local.*\nprep/\nruntime/\n.gitignore\n" });
  const r11IgSelf = inspectSetup(s11IgSelf.dir, { targetRef: "v0.1.0" });
  assert.equal(r11IgSelf.state, "broken");
  assert.ok(r11IgSelf.reasons.includes("ofidd_gitignore_ignores_tracked"));
  const s11CatchAll = seedIntact("s11-catchall", "github", { ofiddGitignore: "*\n" });
  const r11CatchAll = inspectSetup(s11CatchAll.dir, { targetRef: "v0.1.0" });
  assert.equal(r11CatchAll.state, "broken");
  assert.ok(r11CatchAll.reasons.includes("ofidd_gitignore_ignores_tracked"));
  // Both ignores tracked AND missing required entry -> emits both reasons
  const s11Both = seedIntact("s11-ignores-and-missing", "github", { ofiddGitignore: "*.local.*\nprep/\nconfig.json\n" });
  const r11Both = inspectSetup(s11Both.dir, { targetRef: "v0.1.0" });
  assert.equal(r11Both.state, "broken");
  assert.ok(r11Both.reasons.includes("ofidd_gitignore_ignores_tracked"));
  assert.ok(r11Both.reasons.includes("missing_ofidd_gitignore_entries"));
  assert.deepEqual(r11Both.gitignore.missingEntries, ["runtime/"]);
  // Negation bypasses fail closed; unrelated user negation stays valid
  const s11NegPrep = seedIntact("s11-neg-prep-foo", "github", { ofiddGitignore: "*.local.*\nprep/*\n!prep/foo\nruntime/\n" });
  const r11NegPrep = inspectSetup(s11NegPrep.dir, { targetRef: "v0.1.0" });
  assert.equal(r11NegPrep.state, "broken");
  assert.ok(r11NegPrep.reasons.includes("missing_ofidd_gitignore_entries"));
  assert.ok(r11NegPrep.gitignore.missingEntries.includes("prep/"));
  const s11NegLocal = seedIntact("s11-neg-local", "github", { ofiddGitignore: `${CANONICAL_OFIDD_GITIGNORE}!notes.local.md\n` });
  const r11NegLocal = inspectSetup(s11NegLocal.dir, { targetRef: "v0.1.0" });
  assert.equal(r11NegLocal.state, "broken");
  assert.ok(r11NegLocal.reasons.includes("missing_ofidd_gitignore_entries"));
  assert.ok(r11NegLocal.gitignore.missingEntries.includes("*.local.*"));
  const s11NegRuntime = seedIntact("s11-neg-runtime", "github", { ofiddGitignore: "*.local.*\nprep/\nruntime/*\n!runtime/a\n" });
  const r11NegRuntime = inspectSetup(s11NegRuntime.dir, { targetRef: "v0.1.0" });
  assert.equal(r11NegRuntime.state, "broken");
  assert.ok(r11NegRuntime.gitignore.missingEntries.includes("runtime/"));
  const s11NegWild = seedIntact("s11-neg-wild", "github", { ofiddGitignore: `${CANONICAL_OFIDD_GITIGNORE}!*.md\n` });
  assert.equal(inspectSetup(s11NegWild.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s11NegUserOk = seedIntact("s11-neg-user-ok", "github", { ofiddGitignore: `${CANONICAL_OFIDD_GITIGNORE}my-cache/\n!my-cache/keep.txt\n` });
  assert.equal(inspectSetup(s11NegUserOk.dir, { targetRef: "v0.1.0" }).state, "up-to-date");
  // UTF-8 BOM, case folding (core.ignorecase=true), and POSIX classes
  const s11BomRoot = seedIntact("s11-bom-root", "github", { rootGitignore: "\uFEFF.ofidd/\n" });
  const r11BomRoot = inspectSetup(s11BomRoot.dir, { targetRef: "v0.1.0" });
  assert.equal(r11BomRoot.state, "broken");
  assert.ok(r11BomRoot.reasons.includes("root_gitignore_ignores_ofidd"));
  const s11BomOfiddOk = seedIntact("s11-bom-ofidd-ok", "github", { ofiddGitignore: `\uFEFF${CANONICAL_OFIDD_GITIGNORE}` });
  assert.equal(inspectSetup(s11BomOfiddOk.dir, { targetRef: "v0.1.0" }).state, "up-to-date");
  const s11CaseFold = seedIntact("s11-casefold-root", "github", { rootGitignore: ".OFIDD/\n" });
  execFileSync("git", ["init", "-q"], { cwd: s11CaseFold.dir });
  execFileSync("git", ["config", "core.ignorecase", "true"], { cwd: s11CaseFold.dir });
  const r11CaseFold = inspectSetup(s11CaseFold.dir, { targetRef: "v0.1.0" });
  assert.equal(r11CaseFold.state, "broken");
  assert.ok(r11CaseFold.reasons.includes("root_gitignore_ignores_ofidd"));
  const s11PosixRoot = seedIntact("s11-posix-root", "github", { rootGitignore: ".ofidd/[[:alpha:]]onfig.json\n" });
  const r11PosixRoot = inspectSetup(s11PosixRoot.dir, { targetRef: "v0.1.0" });
  assert.equal(r11PosixRoot.state, "broken");
  assert.equal(r11PosixRoot.rootGitignore.status, "unsafe");
  assert.equal(r11PosixRoot.rootGitignore.targetState, "unsupported_syntax");
  assert.ok(r11PosixRoot.reasons.includes("unsafe_root_gitignore"));
  const s11PosixOfidd = seedIntact("s11-posix-ofidd", "github", { ofiddGitignore: `${CANONICAL_OFIDD_GITIGNORE}[[:alpha:]]onfig.json\n` });
  const r11PosixOfidd = inspectSetup(s11PosixOfidd.dir, { targetRef: "v0.1.0" });
  assert.equal(r11PosixOfidd.state, "broken");
  assert.equal(r11PosixOfidd.gitignore.status, "unsafe");
  assert.equal(r11PosixOfidd.gitignore.targetState, "unsupported_syntax");
  assert.ok(r11PosixOfidd.reasons.includes("unsafe_ofidd_gitignore"));
  const s11RootDir = seedIntact("s11-root-ignores-dir", "github", { rootGitignore: ".DS_Store\n.ofidd/\n" });
  const r11RootDir = inspectSetup(s11RootDir.dir, { targetRef: "v0.1.0" });
  assert.equal(r11RootDir.state, "broken");
  assert.equal(r11RootDir.rootGitignore.status, "ignores_ofidd");
  assert.equal(r11RootDir.rootGitignore.ignoresOfiddTracked, true);
  assert.ok(r11RootDir.reasons.includes("root_gitignore_ignores_ofidd"));
  const s11RootCfg = seedIntact("s11-root-ignores-cfg", "github", { rootGitignore: ".ofidd/config.json\n" });
  const r11RootCfg = inspectSetup(s11RootCfg.dir, { targetRef: "v0.1.0" });
  assert.equal(r11RootCfg.state, "broken");
  assert.ok(r11RootCfg.reasons.includes("root_gitignore_ignores_ofidd"));
  const s11RootSelf = seedIntact("s11-root-ignores-ig", "github", { rootGitignore: ".ofidd/.gitignore\n" });
  assert.ok(inspectSetup(s11RootSelf.dir, { targetRef: "v0.1.0" }).reasons.includes("root_gitignore_ignores_ofidd"));
  const s11RootNoDescend = seedIntact("s11-root-no-descend", "github", { rootGitignore: ".ofidd/\n!.ofidd/config.json\n!.ofidd/.gitignore\n" });
  assert.ok(inspectSetup(s11RootNoDescend.dir, { targetRef: "v0.1.0" }).reasons.includes("root_gitignore_ignores_ofidd"));

  // 12. Corrupt JSON in .ofidd/config.json & schema-invalid .ofidd/config.local.json -> broken
  const s12a = seedIntact("s12-corrupt-json", "github");
  writeText(s12a.dir, ".ofidd/config.json", "{broken");
  assert.equal(inspectSetup(s12a.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s12b = seedIntact("s12-bad-local", "github");
  writeText(s12b.dir, ".ofidd/config.local.json", JSON.stringify({ ref: "v9.9.9" }));
  assert.equal(inspectSetup(s12b.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s12c = seedIntact("s12-bad-local-ws", "github");
  writeText(s12c.dir, ".ofidd/config.local.json", JSON.stringify({ workspaceDir: ".ofidd" }));
  assert.equal(inspectSetup(s12c.dir, { targetRef: "v0.1.0" }).state, "broken");

  // 13. Missing non-null managed template -> broken
  const s13 = seedIntact("s13-missing-tpl", "github");
  fs.unlinkSync(path.join(s13.dir, ".github/pull_request_template.md"));
  assert.equal(inspectSetup(s13.dir, { targetRef: "v0.1.0" }).state, "broken");

  // 14. Symlink attacks fail closed as broken
  fs.writeFileSync(secretFile, JSON.stringify(s03.cfg), "utf8");
  const s14a = seedIntact("s14-sym-main", "github");
  fs.unlinkSync(path.join(s14a.dir, ".ofidd/config.json"));
  fs.symlinkSync(secretFile, path.join(s14a.dir, ".ofidd/config.json"));
  assert.equal(inspectSetup(s14a.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s14b = seedIntact("s14-sym-local", "github");
  fs.symlinkSync(secretFile, path.join(s14b.dir, ".ofidd/config.local.json"));
  assert.equal(inspectSetup(s14b.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s14c = seedIntact("s14-sym-tpl", "github");
  fs.unlinkSync(path.join(s14c.dir, ".github/pull_request_template.md"));
  fs.symlinkSync(secretFile, path.join(s14c.dir, ".github/pull_request_template.md"));
  assert.equal(inspectSetup(s14c.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s14d = seedIntact("s14-sym-dir", "github");
  const realGh = path.join(tmpRoot, "real-gh");
  fs.renameSync(path.join(s14d.dir, ".github"), realGh);
  fs.symlinkSync(realGh, path.join(s14d.dir, ".github"));
  assert.equal(inspectSetup(s14d.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s14e = seedIntact("s14-sym-ofidd-dir", "github");
  const realOfidd = path.join(tmpRoot, "real-ofidd");
  fs.renameSync(path.join(s14e.dir, ".ofidd"), realOfidd);
  fs.symlinkSync(realOfidd, path.join(s14e.dir, ".ofidd"));
  const r14e = inspectSetup(s14e.dir, { targetRef: "v0.1.0" });
  assert.equal(r14e.state, "broken");
  assert.ok(r14e.reasons.includes("unsafe_main_config"));
  assert.ok(r14e.reasons.includes("unsafe_ofidd_gitignore"));
  const s14f = seedIntact("s14-sym-ofidd-ig", "github");
  fs.unlinkSync(path.join(s14f.dir, ".ofidd/.gitignore"));
  fs.symlinkSync(secretFile, path.join(s14f.dir, ".ofidd/.gitignore"));
  const r14f = inspectSetup(s14f.dir, { targetRef: "v0.1.0" });
  assert.equal(r14f.state, "broken");
  assert.ok(r14f.reasons.includes("unsafe_ofidd_gitignore"));
  const s14g = seedIntact("s14-sym-root-ig", "github");
  fs.symlinkSync(secretFile, path.join(s14g.dir, ".gitignore"));
  const r14g = inspectSetup(s14g.dir, { targetRef: "v0.1.0" });
  assert.equal(r14g.state, "broken");
  assert.ok(r14g.reasons.includes("unsafe_root_gitignore"));
  const s14h = makeCase("s14-sym-root-ig-missing-main");
  fs.symlinkSync(secretFile, path.join(s14h, ".gitignore"));
  const r14h = inspectSetup(s14h, { targetRef: "v0.1.0" });
  assert.equal(r14h.state, "broken");
  assert.ok(r14h.reasons.includes("unsafe_root_gitignore"));

  // 15. Incomplete templates map when recordedRef === targetRef -> broken + missingTemplates
  const s15 = seedIntact("s15-incomplete-map", "github");
  const cfg15 = JSON.parse(fs.readFileSync(path.join(s15.dir, ".ofidd/config.json"), "utf8"));
  delete cfg15.templates[".github/ISSUE_TEMPLATE/bug.yml"];
  writeText(s15.dir, ".ofidd/config.json", JSON.stringify(cfg15, null, 2));
  const r15 = inspectSetup(s15.dir, { targetRef: "v0.1.0" });
  assert.equal(r15.state, "broken");
  assert.ok(r15.reasons.includes("incomplete_templates_map"));
  assert.equal(r15.missingTemplates.length, 1);
  assert.equal(r15.missingTemplates[0].path, ".github/ISSUE_TEMPLATE/bug.yml");
  assert.equal(r15.missingTemplates[0].diskStatus, "equal");
  writeText(s15.dir, ".github/ISSUE_TEMPLATE/bug.yml", "name: Customized\n");
  const r15Conflict = inspectSetup(s15.dir, { targetRef: "v0.1.0" });
  assert.equal(r15Conflict.missingTemplates[0].diskStatus, "conflict");
  fs.unlinkSync(path.join(s15.dir, ".github/ISSUE_TEMPLATE/bug.yml"));
  const r15Missing = inspectSetup(s15.dir, { targetRef: "v0.1.0" });
  assert.equal(r15Missing.missingTemplates[0].diskStatus, "missing");
  fs.symlinkSync(secretFile, path.join(s15.dir, ".github/ISSUE_TEMPLATE/bug.yml"));
  const r15Unsafe = inspectSetup(s15.dir, { targetRef: "v0.1.0" });
  assert.equal(r15Unsafe.state, "broken");
  assert.ok(r15Unsafe.reasons.includes("unsafe_managed_template"));
  assert.equal(r15Unsafe.missingTemplates[0].diskStatus, "unsafe");
  assert.equal(r15Unsafe.missingTemplates[0].targetState, "symlink");
  assert.equal(r15Unsafe.missingTemplates[0].symlinkPath, ".github/ISSUE_TEMPLATE/bug.yml");

  // 15b. Cross-ref incomplete templates map classifies omitted recorded keys into continuing/obsolete (never added)
  const v1Tpl15b = makeCase("tpl-v1-15b");
  fs.cpSync("skills/ofidd/assets/templates", v1Tpl15b, { recursive: true });
  writeText(v1Tpl15b, "issue-templates/release.json", JSON.stringify({
    id: "release",
    name: "Release",
    description: "Release tracking",
    titlePrefix: "[Release]: ",
    labels: ["type:feature", "status:triage"],
    fields: [{ id: "summary", type: "textarea", label: "Summary", description: "Notes", required: true }],
  }));
  const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  for (const [host15b, bugPath15b, releasePath15b] of [
    ["github", ".github/ISSUE_TEMPLATE/bug.yml", ".github/ISSUE_TEMPLATE/release.yml"],
    ["gitlab", ".gitlab/issue_templates/Bug.md", ".gitlab/issue_templates/Release.md"],
  ]) {
    const s15b = makeCase(`s15b-cross-ref-${host15b}`);
    const rendered15b = writeTemplates(host15b, s15b, { templatesDir: v1Tpl15b });
    writeText(s15b, "AGENTS.md", "# Rules\nFollow OFIDD.\n");
    writeText(s15b, ".ofidd/.gitignore", CANONICAL_OFIDD_GITIGNORE);
    const cfg15b = { version: 1, ref: "v0.1.0", host: host15b, templates: { ...rendered15b.templates } };
    delete cfg15b.templates[bugPath15b];
    delete cfg15b.templates[releasePath15b];
    writeText(s15b, ".ofidd/config.json", JSON.stringify(cfg15b, null, 2));

    const r15bEqual = inspectSetup(s15b, { targetRef: "v0.2.0", recordedTemplatesDir: v1Tpl15b });
    assert.equal(r15bEqual.state, "broken");
    assert.ok(r15bEqual.reasons.includes("incomplete_templates_map"));
    assert.deepEqual(
      r15bEqual.missingTemplates.map(m => [m.path, m.diskStatus]).sort((a, b) => cmpStr(a[0], b[0])),
      [[bugPath15b, "equal"], [releasePath15b, "equal"]].sort((a, b) => cmpStr(a[0], b[0])),
    );
    assert.deepEqual(r15bEqual.targetDiff.added, []);
    assert.ok(r15bEqual.targetDiff.continuing.some(c => c.path === bugPath15b));
    assert.deepEqual(r15bEqual.targetDiff.obsolete, [{ path: releasePath15b, diskStatus: "file" }]);

    writeText(s15b, bugPath15b, "Customized continuing\n");
    writeText(s15b, releasePath15b, "Customized obsolete\n");
    const r15bConflict = inspectSetup(s15b, { targetRef: "v0.2.0", recordedTemplatesDir: v1Tpl15b });
    assert.deepEqual(
      r15bConflict.missingTemplates.map(m => [m.path, m.diskStatus]).sort((a, b) => cmpStr(a[0], b[0])),
      [[bugPath15b, "conflict"], [releasePath15b, "conflict"]].sort((a, b) => cmpStr(a[0], b[0])),
    );
    assert.deepEqual(r15bConflict.targetDiff.added, []);
    assert.ok(r15bConflict.targetDiff.continuing.some(c => c.path === bugPath15b));
    assert.deepEqual(r15bConflict.targetDiff.obsolete, [{ path: releasePath15b, diskStatus: "file" }]);

    fs.unlinkSync(path.join(s15b, bugPath15b));
    fs.unlinkSync(path.join(s15b, releasePath15b));
    const r15bMissing = inspectSetup(s15b, { targetRef: "v0.2.0", recordedTemplatesDir: v1Tpl15b });
    assert.deepEqual(
      r15bMissing.missingTemplates.map(m => [m.path, m.diskStatus]).sort((a, b) => cmpStr(a[0], b[0])),
      [[bugPath15b, "missing"], [releasePath15b, "missing"]].sort((a, b) => cmpStr(a[0], b[0])),
    );
    assert.deepEqual(r15bMissing.targetDiff.obsolete, [{ path: releasePath15b, diskStatus: "missing" }]);

    fs.symlinkSync(secretFile, path.join(s15b, bugPath15b));
    fs.symlinkSync(secretFile, path.join(s15b, releasePath15b));
    const r15bUnsafe = inspectSetup(s15b, { targetRef: "v0.2.0", recordedTemplatesDir: v1Tpl15b });
    assert.ok(r15bUnsafe.reasons.includes("unsafe_managed_template"));
    assert.deepEqual(
      r15bUnsafe.missingTemplates.map(m => [m.path, m.diskStatus, m.targetState, m.symlinkPath]).sort((a, b) => cmpStr(a[0], b[0])),
      [
        [bugPath15b, "unsafe", "symlink", bugPath15b],
        [releasePath15b, "unsafe", "symlink", releasePath15b],
      ].sort((a, b) => cmpStr(a[0], b[0])),
    );
    assert.deepEqual(r15bUnsafe.targetDiff.added, []);
    assert.deepEqual(r15bUnsafe.targetDiff.obsolete, [{ path: releasePath15b, diskStatus: "symlink" }]);
  }

  // 16. Prior OFIDD setup missing .ofidd/config.json -> broken + missing_ofidd_config
  const s16a = makeCase("s16-prior-ptr");
  writeText(s16a, "AGENTS.md", "Follow OFIDD rules.\n");
  const r16a = inspectSetup(s16a, { targetRef: "v0.1.0" });
  assert.equal(r16a.state, "broken");
  assert.ok(r16a.reasons.includes("missing_ofidd_config"));
  assert.ok(r16a.priorEvidence.length > 0);
  assert.deepEqual(r16a.rulesFile, { path: null, source: "none", status: "none" });
  assert.deepEqual(r16a.missingTemplates, []);
  const s16b = makeCase("s16-prior-tpl");
  writeTemplates("github", s16b);
  const r16b = inspectSetup(s16b, { targetRef: "v0.1.0" });
  assert.equal(r16b.state, "broken");
  assert.ok(r16b.reasons.includes("missing_ofidd_config"));
  assert.ok(r16b.priorEvidence.length > 0);
  const s16c = makeCase("s16-prior-ofidd-ig");
  writeText(s16c, ".ofidd/.gitignore", CANONICAL_OFIDD_GITIGNORE);
  writeText(s16c, ".gitignore", ".ofidd/\n");
  const r16c = inspectSetup(s16c, { targetRef: "v0.1.0" });
  assert.equal(r16c.state, "broken");
  assert.ok(r16c.reasons.includes("missing_ofidd_config"));
  assert.ok(r16c.reasons.includes("root_gitignore_ignores_ofidd"));
  assert.ok(r16c.priorEvidence.includes(".ofidd/.gitignore"));
  const s16d = makeCase("s16-prior-local");
  writeText(s16d, ".ofidd/config.local.json", JSON.stringify({ skills: {} }));
  const r16d = inspectSetup(s16d, { targetRef: "v0.1.0" });
  assert.equal(r16d.state, "broken");
  assert.ok(r16d.reasons.includes("missing_ofidd_config"));
  assert.ok(r16d.priorEvidence.includes(".ofidd/config.local.json"));
  // Aggregated reasons when main missing + malformed local + root .gitignore ignores .ofidd/
  const s16Agg = makeCase("s16-aggregated");
  writeText(s16Agg, ".ofidd/config.local.json", "{broken");
  writeText(s16Agg, ".gitignore", ".ofidd/\n");
  const r16Agg = inspectSetup(s16Agg, { targetRef: "v0.1.0" });
  assert.equal(r16Agg.state, "broken");
  assert.ok(r16Agg.reasons.includes("invalid_local_json"));
  assert.ok(r16Agg.reasons.includes("missing_ofidd_config"));
  assert.ok(r16Agg.reasons.includes("root_gitignore_ignores_ofidd"));

  // 17. Audit regression tests: __proto__ key, non-delimited **, negated char class /, CRLF
  const s17a = seedIntact("s17-proto", "github");
  const cfg17 = JSON.parse(fs.readFileSync(path.join(s17a.dir, ".ofidd/config.json"), "utf8"));
  Object.defineProperty(cfg17.templates, "__proto__", { value: null, enumerable: true, configurable: true, writable: true });
  writeText(s17a.dir, ".ofidd/config.json", JSON.stringify(cfg17, null, 2));
  const r17a = inspectSetup(s17a.dir, { targetRef: "v0.1.0" });
  assert.equal(r17a.state, "up-to-date");
  assert.equal(Object.hasOwn(r17a.templates, "__proto__"), true);
  assert.equal(r17a.templates["__proto__"].status, "opted_out");
  const s17b = seedIntact("s17-globstar", "github", { ofiddGitignore: "*.local.*\nprep**__ofidd_probe__\nruntime/\n" });
  assert.equal(inspectSetup(s17b.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s17c = seedIntact("s17-neg-class", "github", { ofiddGitignore: "*.local.*\nprep[!x]__ofidd_probe__\nruntime/\n" });
  assert.equal(inspectSetup(s17c.dir, { targetRef: "v0.1.0" }).state, "broken");
  const s17e = seedIntact("s17-crlf", "github");
  const prPath17 = path.join(s17e.dir, ".github/pull_request_template.md");
  writeText(s17e.dir, ".github/pull_request_template.md", fs.readFileSync(prPath17, "utf8").replace(/\n/g, "\r\n"));
  assert.equal(inspectSetup(s17e.dir, { targetRef: "v0.1.0" }).templates[".github/pull_request_template.md"].status, "equal");

  // 18. CLI end-to-end execution
  const cliOk = JSON.parse(execFileSync("node", ["skills/ofidd/scripts/inspect-setup.mjs", "--repo", s03.dir, "--target-ref", "v0.1.0"], { encoding: "utf8" }));
  assert.equal(cliOk.state, "up-to-date");
  const cliBroken = JSON.parse(execFileSync("node", ["skills/ofidd/scripts/inspect-setup.mjs", "--repo", s13.dir, "--target-ref", "v0.1.0"], { encoding: "utf8" }));
  assert.equal(cliBroken.state, "broken");
  const cliUninit = JSON.parse(execFileSync("node", ["skills/ofidd/scripts/inspect-setup.mjs", "--repo", s02], { encoding: "utf8" }));
  assert.equal(cliUninit.state, "uninitialized");
  assert.throws(() => execFileSync("node", ["skills/ofidd/scripts/inspect-setup.mjs", "--repo", s03.dir, "--target-ref", "main"], { stdio: "pipe" }));

  // 19. Real git check-ignore smoke test with zero root .gitignore
  const gitDir = makeCase("s19-git-check-ignore");
  execFileSync("git", ["init", "-q"], { cwd: gitDir });
  writeText(gitDir, ".ofidd/.gitignore", CANONICAL_OFIDD_GITIGNORE);
  assert.equal(fs.existsSync(path.join(gitDir, ".gitignore")), false);
  const checkGitIgnore = relPath => {
    const res = spawnSync(
      "git",
      ["-c", "core.excludesFile=/dev/null", "check-ignore", "-q", "--no-index", relPath],
      { cwd: gitDir },
    );
    assert.ok(res.status === 0 || res.status === 1, `git check-ignore failed for ${relPath}: status=${res.status}`);
    return res.status === 0;
  };
  for (const ignoredPath of [
    ".ofidd/config.local.json",
    ".ofidd/notes.local.md",
    ".ofidd/prep/plan.md",
    ".ofidd/runtime/trust-gates/receipt.json",
  ]) {
    assert.equal(checkGitIgnore(ignoredPath), true, `expected ${ignoredPath} to be ignored by .ofidd/.gitignore alone`);
  }
  for (const trackedPath of [
    ".ofidd/config.json",
    ".ofidd/.gitignore",
    ".ofidd/rules.md",
    ".ofidd/local.md",
    defaultCheck,
  ]) {
    assert.equal(checkGitIgnore(trackedPath), false, `expected ${trackedPath} NOT to be ignored`);
  }

  // 20. rulesFile omitted + .ofidd/rules.md present -> auto-discovered, up-to-date
  const s20 = seedIntact("s20-rules-auto", "github");
  writeText(s20.dir, ".ofidd/rules.md", "# Rules\n");
  const r20 = inspectSetup(s20.dir, { targetRef: "v0.1.0" });
  assert.equal(r20.state, "up-to-date");
  assert.deepEqual(r20.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "ok" });
  assert.equal(r20.effective.rulesFile, ".ofidd/rules.md");

  // 21. Explicit configured rulesFile -> config, up-to-date
  const s21 = seedIntact("s21-rules-config", "github", { extraConfig: { rulesFile: "docs/ofidd-rules.md" } });
  writeText(s21.dir, "docs/ofidd-rules.md", "# Rules\n");
  const r21 = inspectSetup(s21.dir, { targetRef: "v0.1.0" });
  assert.equal(r21.state, "up-to-date");
  assert.deepEqual(r21.rulesFile, { path: "docs/ofidd-rules.md", source: "config", status: "ok" });
  assert.equal(r21.effective.rulesFile, "docs/ofidd-rules.md");

  // 22. Explicit configured rulesFile overrides .ofidd/rules.md (including unsafe symlink at .ofidd/rules.md)
  const s22 = seedIntact("s22-rules-override", "github", { extraConfig: { rulesFile: "docs/ofidd-rules.md" } });
  writeText(s22.dir, "docs/ofidd-rules.md", "# Custom rules\n");
  writeText(s22.dir, ".ofidd/rules.md", "# Default rules\n");
  const r22a = inspectSetup(s22.dir, { targetRef: "v0.1.0" });
  assert.equal(r22a.state, "up-to-date");
  assert.deepEqual(r22a.rulesFile, { path: "docs/ofidd-rules.md", source: "config", status: "ok" });
  assert.equal(r22a.effective.rulesFile, "docs/ofidd-rules.md");
  fs.unlinkSync(path.join(s22.dir, ".ofidd/rules.md"));
  fs.symlinkSync(secretFile, path.join(s22.dir, ".ofidd/rules.md"));
  const r22b = inspectSetup(s22.dir, { targetRef: "v0.1.0" });
  assert.equal(r22b.state, "up-to-date");
  assert.deepEqual(r22b.rulesFile, { path: "docs/ofidd-rules.md", source: "config", status: "ok" });
  assert.equal(r22b.effective.rulesFile, "docs/ofidd-rules.md");

  // 23. Missing configured rulesFile (even when a valid regular .ofidd/rules.md exists) -> broken + missing_rules_file, no fallback
  const s23 = seedIntact("s23-rules-missing", "github", { extraConfig: { rulesFile: "docs/missing-rules.md" } });
  const r23a = inspectSetup(s23.dir, { targetRef: "v0.1.0" });
  assert.equal(r23a.state, "broken");
  assert.deepEqual(r23a.rulesFile, { path: "docs/missing-rules.md", source: "config", status: "missing" });
  assert.ok(r23a.reasons.includes("missing_rules_file"));
  assert.equal(r23a.effective.rulesFile, null);
  writeText(s23.dir, ".ofidd/rules.md", "# Default rules\n");
  const r23b = inspectSetup(s23.dir, { targetRef: "v0.1.0" });
  assert.equal(r23b.state, "broken");
  assert.deepEqual(r23b.rulesFile, { path: "docs/missing-rules.md", source: "config", status: "missing" });
  assert.ok(r23b.reasons.includes("missing_rules_file"));
  assert.equal(r23b.effective.rulesFile, null);

  // 24. Symlink, directory, symlink-parent, and file-parent configured rulesFile -> broken + unsafe_rules_file
  const s24a = seedIntact("s24-rules-sym", "github", { extraConfig: { rulesFile: "docs/rules.md" } });
  fs.mkdirSync(path.join(s24a.dir, "docs"), { recursive: true });
  fs.symlinkSync(secretFile, path.join(s24a.dir, "docs/rules.md"));
  const r24a = inspectSetup(s24a.dir, { targetRef: "v0.1.0" });
  assert.equal(r24a.state, "broken");
  assert.deepEqual(r24a.rulesFile, { path: "docs/rules.md", source: "config", status: "unsafe", targetState: "symlink", symlinkPath: "docs/rules.md" });
  assert.ok(r24a.reasons.includes("unsafe_rules_file"));
  assert.equal(r24a.effective.rulesFile, null);
  const s24b = seedIntact("s24-rules-dir", "github", { extraConfig: { rulesFile: "docs/rules.md" } });
  fs.mkdirSync(path.join(s24b.dir, "docs/rules.md"), { recursive: true });
  const r24b = inspectSetup(s24b.dir, { targetRef: "v0.1.0" });
  assert.equal(r24b.state, "broken");
  assert.deepEqual(r24b.rulesFile, { path: "docs/rules.md", source: "config", status: "unsafe", targetState: "not_file", symlinkPath: null });
  assert.ok(r24b.reasons.includes("unsafe_rules_file"));
  assert.equal(r24b.effective.rulesFile, null);
  const s24c = seedIntact("s24-rules-sym-parent", "github", { extraConfig: { rulesFile: "docs/rules.md" } });
  const realDocs = makeCase("real-docs");
  writeText(realDocs, "rules.md", "# Rules\n");
  fs.symlinkSync(realDocs, path.join(s24c.dir, "docs"));
  const r24c = inspectSetup(s24c.dir, { targetRef: "v0.1.0" });
  assert.equal(r24c.state, "broken");
  assert.deepEqual(r24c.rulesFile, { path: "docs/rules.md", source: "config", status: "unsafe", targetState: "symlink", symlinkPath: "docs" });
  assert.ok(r24c.reasons.includes("unsafe_rules_file"));
  assert.equal(r24c.effective.rulesFile, null);
  const s24d = seedIntact("s24-rules-file-parent", "github", { extraConfig: { rulesFile: "docs/rules.md" } });
  writeText(s24d.dir, "docs", "not a directory\n");
  const r24d = inspectSetup(s24d.dir, { targetRef: "v0.1.0" });
  assert.equal(r24d.state, "broken");
  assert.deepEqual(r24d.rulesFile, { path: "docs/rules.md", source: "config", status: "unsafe", targetState: "not_dir", symlinkPath: null });
  assert.ok(r24d.reasons.includes("unsafe_rules_file"));
  assert.equal(r24d.effective.rulesFile, null);

  // 25. Symlink .ofidd/rules.md with .ofidd/config.json -> broken + unsafe_rules_file
  const s25 = seedIntact("s25-default-rules-sym-with-cfg", "github");
  fs.symlinkSync(secretFile, path.join(s25.dir, ".ofidd/rules.md"));
  const r25 = inspectSetup(s25.dir, { targetRef: "v0.1.0" });
  assert.equal(r25.state, "broken");
  assert.deepEqual(r25.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "symlink", symlinkPath: ".ofidd/rules.md" });
  assert.ok(r25.reasons.includes("unsafe_rules_file"));
  assert.equal(r25.effective.rulesFile, null);

  // 26. Symlink .ofidd/rules.md without .ofidd/config.json -> broken + unsafe_rules_file
  const s26 = makeCase("s26-default-rules-sym-no-cfg");
  fs.mkdirSync(path.join(s26, ".ofidd"), { recursive: true });
  fs.symlinkSync(secretFile, path.join(s26, ".ofidd/rules.md"));
  const r26 = inspectSetup(s26, { targetRef: "v0.1.0" });
  assert.equal(r26.state, "broken");
  assert.deepEqual(r26.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "symlink", symlinkPath: ".ofidd/rules.md" });
  assert.ok(r26.reasons.includes("unsafe_rules_file"));
  assert.deepEqual(r26.priorEvidence, []);

  // 27. Uninitialized repo with regular .ofidd/rules.md -> uninitialized, priorEvidence empty, rulesFile ok
  const s27 = makeCase("s27-uninit-default-rules");
  writeText(s27, ".ofidd/rules.md", "# Repo governance rules\n");
  const r27 = inspectSetup(s27, { targetRef: "v0.1.0" });
  assert.equal(r27.state, "uninitialized");
  assert.deepEqual(r27.priorEvidence, []);
  assert.deepEqual(r27.reasons, []);
  assert.equal(r27.effective, null);
  assert.deepEqual(r27.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "ok" });

  // 28. Non-Markdown rulesFile schema rejection + Markdown setup-managed, local, targetDiff.added, prep/, runtime/, auto-entrypoint, and case-insensitive collisions
  for (const [slug, nonMdPath] of [
    ["main-cfg", ".ofidd/config.json"],
    ["local-cfg", ".ofidd/config.local.json"],
    ["ofidd-ig", ".ofidd/.gitignore"],
    ["root-ig", ".gitignore"],
    ["prep-dir", ".ofidd/prep"],
    ["runtime-dir", ".ofidd/runtime"],
    ["runtime-json", ".ofidd/runtime/receipt.json"],
    ["gh-yml-tpl", ".github/ISSUE_TEMPLATE/release.yml"],
  ]) {
    const sn = seedIntact(`s28-nonmd-${slug}`, "github", { extraConfig: { rulesFile: nonMdPath } });
    const rn = inspectSetup(sn.dir, { targetRef: "v0.1.0" });
    assert.equal(rn.state, "broken", `non-md ${slug}`);
    assert.ok(rn.reasons.includes("schema_invalid_main_config"), `non-md ${slug}`);
    assert.equal(rn.effective, null, `non-md ${slug}`);
  }
  for (const [slug, collidePath] of [
    ["pr-tpl", ".github/pull_request_template.md"],
    ["entrypoint", "AGENTS.md"],
    ["prep-file", ".ofidd/prep/plan.md"],
    ["runtime-file", ".ofidd/runtime/notes.md"],
    ["ofidd-local", ".ofidd/custom.local.md"],
  ]) {
    const sc = seedIntact(`s28-col-${slug}`, "github", { extraConfig: { rulesFile: collidePath } });
    if (slug === "prep-file") writeText(sc.dir, ".ofidd/prep/plan.md", "# Prep\n");
    if (slug === "runtime-file") writeText(sc.dir, ".ofidd/runtime/notes.md", "# Runtime\n");
    if (slug === "ofidd-local") writeText(sc.dir, ".ofidd/custom.local.md", "# Local\n");
    const rc = inspectSetup(sc.dir, { targetRef: "v0.1.0" });
    assert.equal(rc.state, "broken", `collision ${slug}`);
    assert.deepEqual(rc.rulesFile, { path: collidePath, source: "config", status: "unsafe", targetState: "collision", symlinkPath: null }, `collision ${slug}`);
    assert.ok(rc.reasons.includes("unsafe_rules_file"), `collision ${slug}`);
    assert.equal(rc.effective.rulesFile, null, `collision ${slug}`);
  }
  const s28LocalNoIg = seedIntact("s28-col-local-no-ig", "github", {
    ofiddGitignore: null,
    extraConfig: { rulesFile: ".ofidd/custom.local.md" },
  });
  writeText(s28LocalNoIg.dir, ".ofidd/custom.local.md", "# Local without gitignore\n");
  const r28LocalNoIg = inspectSetup(s28LocalNoIg.dir, { targetRef: "v0.1.0" });
  assert.equal(r28LocalNoIg.state, "broken");
  assert.deepEqual(r28LocalNoIg.rulesFile, { path: ".ofidd/custom.local.md", source: "config", status: "unsafe", targetState: "collision", symlinkPath: null });
  assert.ok(r28LocalNoIg.reasons.includes("unsafe_rules_file"));
  assert.equal(r28LocalNoIg.effective.rulesFile, null);
  const s28NestedLocal = seedIntact("s28-col-nested-dotlocal", "github", {
    extraConfig: { rulesFile: ".ofidd/nested/.local.md" },
  });
  writeText(s28NestedLocal.dir, ".ofidd/nested/.gitignore", "!.local.md\n");
  writeText(s28NestedLocal.dir, ".ofidd/nested/.local.md", "# Negated nested local\n");
  const r28NestedLocal = inspectSetup(s28NestedLocal.dir, { targetRef: "v0.1.0" });
  assert.equal(r28NestedLocal.state, "broken");
  assert.deepEqual(r28NestedLocal.rulesFile, { path: ".ofidd/nested/.local.md", source: "config", status: "unsafe", targetState: "collision", symlinkPath: null });
  assert.ok(r28NestedLocal.reasons.includes("unsafe_rules_file"));
  assert.equal(r28NestedLocal.effective.rulesFile, null);
  const s28LocalDir = seedIntact("s28-col-local-dir", "github", {
    extraConfig: { rulesFile: ".ofidd/foo.local.dir/rules.md" },
  });
  writeText(s28LocalDir.dir, ".ofidd/foo.local.dir/rules.md", "# Inside local dir\n");
  const r28LocalDir = inspectSetup(s28LocalDir.dir, { targetRef: "v0.1.0" });
  assert.equal(r28LocalDir.state, "broken");
  assert.deepEqual(r28LocalDir.rulesFile, { path: ".ofidd/foo.local.dir/rules.md", source: "config", status: "unsafe", targetState: "collision", symlinkPath: null });
  assert.ok(r28LocalDir.reasons.includes("unsafe_rules_file"));
  assert.equal(r28LocalDir.effective.rulesFile, null);
  const s28MissingTpl = seedIntact("s28-col-missing-tpl", "github", { extraConfig: { rulesFile: ".github/pull_request_template.md" } });
  const cfg28 = JSON.parse(fs.readFileSync(path.join(s28MissingTpl.dir, ".ofidd/config.json"), "utf8"));
  cfg28.templates[".github/pull_request_template.md"] = null;
  writeText(s28MissingTpl.dir, ".ofidd/config.json", JSON.stringify(cfg28, null, 2));
  fs.unlinkSync(path.join(s28MissingTpl.dir, ".github/pull_request_template.md"));
  const r28MissingTpl = inspectSetup(s28MissingTpl.dir, { targetRef: "v0.1.0" });
  assert.equal(r28MissingTpl.state, "broken");
  assert.deepEqual(r28MissingTpl.rulesFile, { path: ".github/pull_request_template.md", source: "config", status: "unsafe", targetState: "collision", symlinkPath: null });
  assert.ok(r28MissingTpl.reasons.includes("unsafe_rules_file"));
  assert.equal(r28MissingTpl.effective.rulesFile, null);
  const s28AddedGl = seedIntact("s28-col-added-gl-tpl", "gitlab", { extraConfig: { rulesFile: ".gitlab/issue_templates/Release.md" } });
  writeText(s28AddedGl.dir, ".gitlab/issue_templates/Release.md", "# Rules\n");
  const r28AddedGl = inspectSetup(s28AddedGl.dir, { targetRef: "v0.2.0", templatesDir: v2Tpl });
  assert.equal(r28AddedGl.state, "broken");
  assert.deepEqual(r28AddedGl.rulesFile, { path: ".gitlab/issue_templates/Release.md", source: "config", status: "unsafe", targetState: "collision", symlinkPath: null });
  assert.ok(r28AddedGl.reasons.includes("unsafe_rules_file"));
  assert.equal(r28AddedGl.effective.rulesFile, null);
  const s28Auto = seedIntact("s28-col-auto-entrypoint", "github", { entrypoint: ".ofidd/rules.md" });
  const r28Auto = inspectSetup(s28Auto.dir, { targetRef: "v0.1.0", entrypoint: ".ofidd/rules.md" });
  assert.equal(r28Auto.state, "broken");
  assert.deepEqual(r28Auto.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "collision", symlinkPath: null });
  assert.ok(r28Auto.reasons.includes("unsafe_rules_file"));
  assert.equal(r28Auto.effective.rulesFile, null);
  const s28EmptyAuto = makeCase("s28-col-empty-entrypoint");
  const r28EmptyAuto = inspectSetup(s28EmptyAuto, { targetRef: "v0.1.0", entrypoint: ".ofidd/rules.md" });
  assert.equal(r28EmptyAuto.state, "broken");
  assert.deepEqual(r28EmptyAuto.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "collision", symlinkPath: null });
  assert.ok(r28EmptyAuto.reasons.includes("unsafe_rules_file"));
  const s28CaseCfg = seedIntact("s28-col-case-agents", "github", { extraConfig: { rulesFile: "agents.md" } });
  execFileSync("git", ["init", "-q"], { cwd: s28CaseCfg.dir, stdio: "ignore" });
  execFileSync("git", ["config", "core.ignorecase", "true"], { cwd: s28CaseCfg.dir });
  const r28CaseCfg = inspectSetup(s28CaseCfg.dir, { targetRef: "v0.1.0" });
  assert.equal(r28CaseCfg.state, "broken");
  assert.deepEqual(r28CaseCfg.rulesFile, { path: "agents.md", source: "config", status: "unsafe", targetState: "collision", symlinkPath: null });
  assert.ok(r28CaseCfg.reasons.includes("unsafe_rules_file"));
  assert.equal(r28CaseCfg.effective.rulesFile, null);
  const s28CaseEntry = makeCase("s28-col-case-entry");
  execFileSync("git", ["init", "-q"], { cwd: s28CaseEntry, stdio: "ignore" });
  execFileSync("git", ["config", "core.ignorecase", "true"], { cwd: s28CaseEntry });
  const r28CaseEntry = inspectSetup(s28CaseEntry, { targetRef: "v0.1.0", entrypoint: ".OFIDD/RULES.MD" });
  assert.equal(r28CaseEntry.state, "broken");
  assert.deepEqual(r28CaseEntry.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "collision", symlinkPath: null });
  assert.ok(r28CaseEntry.reasons.includes("unsafe_rules_file"));
  assert.ok(r28CaseEntry.reasons.includes("unsafe_entrypoint"));
  const s28EntryOverride = seedIntact("s28-col-entry-with-explicit-rules", "github", {
    entrypoint: ".ofidd/rules.md",
    extraConfig: { rulesFile: "README.md" },
  });
  writeText(s28EntryOverride.dir, "README.md", "# Rules\n");
  const r28EntryOverride = inspectSetup(s28EntryOverride.dir, { targetRef: "v0.1.0", entrypoint: ".ofidd/rules.md" });
  assert.equal(r28EntryOverride.state, "broken");
  assert.ok(r28EntryOverride.reasons.includes("unsafe_entrypoint"));
  assert.equal(r28EntryOverride.entrypoint.status, "unsafe");
  assert.equal(r28EntryOverride.entrypoint.targetState, "collision");

  // 29. Ignored rulesFile, cross-directory negation, unsafe root .gitignore, pathspec magic, git_error, and unreadable target
  const s29OfiddDefault = seedIntact("s29-ignored-ofidd-default", "github", {
    ofiddGitignore: `${CANONICAL_OFIDD_GITIGNORE}rules.md\n`,
  });
  writeText(s29OfiddDefault.dir, ".ofidd/rules.md", "# Ignored by .ofidd/.gitignore\n");
  const r29OfiddDefault = inspectSetup(s29OfiddDefault.dir, { targetRef: "v0.1.0" });
  assert.equal(r29OfiddDefault.state, "broken");
  assert.deepEqual(r29OfiddDefault.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "ignored", symlinkPath: null });
  assert.ok(r29OfiddDefault.reasons.includes("unsafe_rules_file"));
  assert.equal(r29OfiddDefault.effective.rulesFile, null);
  const s29RootCfg = seedIntact("s29-ignored-root-config", "github", {
    extraConfig: { rulesFile: "local-rules.md" },
    rootGitignore: "local-rules.md\n",
  });
  writeText(s29RootCfg.dir, "local-rules.md", "# Ignored by root .gitignore\n");
  const r29RootCfg = inspectSetup(s29RootCfg.dir, { targetRef: "v0.1.0" });
  assert.equal(r29RootCfg.state, "broken");
  assert.deepEqual(r29RootCfg.rulesFile, { path: "local-rules.md", source: "config", status: "unsafe", targetState: "ignored", symlinkPath: null });
  assert.ok(r29RootCfg.reasons.includes("unsafe_rules_file"));
  assert.equal(r29RootCfg.effective.rulesFile, null);
  const s29RootDefault = seedIntact("s29-ignored-root-default", "github", {
    rootGitignore: ".ofidd/rules.md\n",
  });
  writeText(s29RootDefault.dir, ".ofidd/rules.md", "# Ignored by root .gitignore\n");
  const r29RootDefault = inspectSetup(s29RootDefault.dir, { targetRef: "v0.1.0" });
  assert.equal(r29RootDefault.state, "broken");
  assert.deepEqual(r29RootDefault.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "ignored", symlinkPath: null });
  assert.ok(r29RootDefault.reasons.includes("unsafe_rules_file"));
  assert.equal(r29RootDefault.effective.rulesFile, null);
  const s29RootNoCfg = makeCase("s29-ignored-root-no-cfg");
  writeText(s29RootNoCfg, ".gitignore", ".ofidd/\n");
  writeText(s29RootNoCfg, ".ofidd/rules.md", "# Ignored without config\n");
  const r29RootNoCfg = inspectSetup(s29RootNoCfg, { targetRef: "v0.1.0" });
  assert.equal(r29RootNoCfg.state, "broken");
  assert.deepEqual(r29RootNoCfg.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "ignored", symlinkPath: null });
  assert.ok(r29RootNoCfg.reasons.includes("unsafe_rules_file"));
  const s29Nested = seedIntact("s29-ignored-nested", "github", { extraConfig: { rulesFile: "docs/rules.md" } });
  writeText(s29Nested.dir, "docs/.gitignore", "rules.md\n");
  writeText(s29Nested.dir, "docs/rules.md", "# Ignored nested rules\n");
  const r29Nested = inspectSetup(s29Nested.dir, { targetRef: "v0.1.0" });
  assert.equal(r29Nested.state, "broken");
  assert.deepEqual(r29Nested.rulesFile, { path: "docs/rules.md", source: "config", status: "unsafe", targetState: "ignored", symlinkPath: null });
  assert.ok(r29Nested.reasons.includes("unsafe_rules_file"));
  assert.equal(r29Nested.effective.rulesFile, null);
  const s29NestedSym = seedIntact("s29-ignored-nested-sym", "github", { extraConfig: { rulesFile: "docs/rules.md" } });
  writeText(s29NestedSym.dir, "docs/rules.md", "# Rules\n");
  fs.symlinkSync(secretFile, path.join(s29NestedSym.dir, "docs/.gitignore"));
  const r29NestedSym = inspectSetup(s29NestedSym.dir, { targetRef: "v0.1.0" });
  assert.equal(r29NestedSym.state, "broken");
  assert.deepEqual(r29NestedSym.rulesFile, { path: "docs/rules.md", source: "config", status: "unsafe", targetState: "symlink", symlinkPath: "docs/.gitignore" });
  assert.ok(r29NestedSym.reasons.includes("unsafe_rules_file"));
  assert.equal(r29NestedSym.effective.rulesFile, null);
  const s29NestedPosix = seedIntact("s29-ignored-nested-posix", "github", { extraConfig: { rulesFile: "docs/rules.md" } });
  writeText(s29NestedPosix.dir, "docs/.gitignore", "[[:alpha:]]ules.md\n");
  writeText(s29NestedPosix.dir, "docs/rules.md", "# Rules\n");
  const r29NestedPosix = inspectSetup(s29NestedPosix.dir, { targetRef: "v0.1.0" });
  assert.equal(r29NestedPosix.state, "broken");
  assert.deepEqual(r29NestedPosix.rulesFile, { path: "docs/rules.md", source: "config", status: "unsafe", targetState: "unsupported_syntax", symlinkPath: null });
  assert.ok(r29NestedPosix.reasons.includes("unsafe_rules_file"));
  assert.equal(r29NestedPosix.effective.rulesFile, null);
  // Cross-directory negation: deeper file negation wins unless a parent directory was excluded
  const s29NegOfidd = seedIntact("s29-neg-cross-ofidd", "github", {
    rootGitignore: "*.md\n",
    ofiddGitignore: `${CANONICAL_OFIDD_GITIGNORE}!rules.md\n`,
  });
  writeText(s29NegOfidd.dir, ".ofidd/rules.md", "# Un-ignored rules\n");
  const r29NegOfidd = inspectSetup(s29NegOfidd.dir, { targetRef: "v0.1.0" });
  assert.equal(r29NegOfidd.state, "up-to-date");
  assert.deepEqual(r29NegOfidd.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "ok" });
  assert.equal(r29NegOfidd.effective.rulesFile, ".ofidd/rules.md");
  const s29NegDocs = seedIntact("s29-neg-cross-docs", "github", {
    extraConfig: { rulesFile: "docs/rules.md" },
    rootGitignore: "*.md\n",
  });
  writeText(s29NegDocs.dir, "docs/.gitignore", "!rules.md\n");
  writeText(s29NegDocs.dir, "docs/rules.md", "# Un-ignored nested rules\n");
  const r29NegDocs = inspectSetup(s29NegDocs.dir, { targetRef: "v0.1.0" });
  assert.equal(r29NegDocs.state, "up-to-date");
  assert.deepEqual(r29NegDocs.rulesFile, { path: "docs/rules.md", source: "config", status: "ok" });
  assert.equal(r29NegDocs.effective.rulesFile, "docs/rules.md");
  const s29NegParentDocs = seedIntact("s29-neg-parent-docs", "github", {
    extraConfig: { rulesFile: "docs/rules.md" },
    rootGitignore: "docs/\n",
  });
  writeText(s29NegParentDocs.dir, "docs/.gitignore", "!rules.md\n");
  writeText(s29NegParentDocs.dir, "docs/rules.md", "# Still ignored by parent dir\n");
  const r29NegParentDocs = inspectSetup(s29NegParentDocs.dir, { targetRef: "v0.1.0" });
  assert.equal(r29NegParentDocs.state, "broken");
  assert.deepEqual(r29NegParentDocs.rulesFile, { path: "docs/rules.md", source: "config", status: "unsafe", targetState: "ignored", symlinkPath: null });
  assert.ok(r29NegParentDocs.reasons.includes("unsafe_rules_file"));
  assert.equal(r29NegParentDocs.effective.rulesFile, null);
  const s29NegParentOfidd = seedIntact("s29-neg-parent-ofidd", "github", {
    rootGitignore: ".ofidd/\n",
    ofiddGitignore: `${CANONICAL_OFIDD_GITIGNORE}!rules.md\n`,
  });
  writeText(s29NegParentOfidd.dir, ".ofidd/rules.md", "# Still ignored by parent .ofidd/\n");
  const r29NegParentOfidd = inspectSetup(s29NegParentOfidd.dir, { targetRef: "v0.1.0" });
  assert.equal(r29NegParentOfidd.state, "broken");
  assert.deepEqual(r29NegParentOfidd.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "ignored", symlinkPath: null });
  assert.ok(r29NegParentOfidd.reasons.includes("unsafe_rules_file"));
  assert.equal(r29NegParentOfidd.effective.rulesFile, null);
  // Unsafe root .gitignore (symlink and POSIX class) fails closed on regular .ofidd/rules.md
  const s29UnsafeRootSym = seedIntact("s29-unsafe-root-sym", "github");
  writeText(s29UnsafeRootSym.dir, ".ofidd/rules.md", "# Rules\n");
  fs.symlinkSync(secretFile, path.join(s29UnsafeRootSym.dir, ".gitignore"));
  const r29UnsafeRootSym = inspectSetup(s29UnsafeRootSym.dir, { targetRef: "v0.1.0" });
  assert.equal(r29UnsafeRootSym.state, "broken");
  assert.ok(r29UnsafeRootSym.reasons.includes("unsafe_root_gitignore"));
  assert.ok(r29UnsafeRootSym.reasons.includes("unsafe_rules_file"));
  assert.equal(r29UnsafeRootSym.rulesFile.status, "unsafe");
  assert.equal(r29UnsafeRootSym.effective.rulesFile, null);
  const s29UnsafeRootPosix = seedIntact("s29-unsafe-root-posix", "github", { rootGitignore: "[[:alpha:]]ules.md\n" });
  writeText(s29UnsafeRootPosix.dir, ".ofidd/rules.md", "# Rules\n");
  const r29UnsafeRootPosix = inspectSetup(s29UnsafeRootPosix.dir, { targetRef: "v0.1.0" });
  assert.equal(r29UnsafeRootPosix.state, "broken");
  assert.ok(r29UnsafeRootPosix.reasons.includes("unsafe_root_gitignore"));
  assert.ok(r29UnsafeRootPosix.reasons.includes("unsafe_rules_file"));
  assert.equal(r29UnsafeRootPosix.rulesFile.status, "unsafe");
  assert.equal(r29UnsafeRootPosix.effective.rulesFile, null);
  // Literal pathspec magic in a real git repo (unignored vs excluded in .git/info/exclude)
  const s29Magic = seedIntact("s29-pathspec-magic", "github", { extraConfig: { rulesFile: ":(glob)rules.md" } });
  execFileSync("git", ["init", "-q"], { cwd: s29Magic.dir, stdio: "ignore" });
  writeText(s29Magic.dir, ":(glob)rules.md", "# Literal colon path\n");
  const r29MagicOk = inspectSetup(s29Magic.dir, { targetRef: "v0.1.0" });
  assert.equal(r29MagicOk.state, "up-to-date");
  assert.deepEqual(r29MagicOk.rulesFile, { path: ":(glob)rules.md", source: "config", status: "ok" });
  assert.equal(r29MagicOk.effective.rulesFile, ":(glob)rules.md");
  writeText(s29Magic.dir, ".git/info/exclude", ":(glob)rules.md\n");
  const r29MagicIgn = inspectSetup(s29Magic.dir, { targetRef: "v0.1.0" });
  assert.equal(r29MagicIgn.state, "broken");
  assert.deepEqual(r29MagicIgn.rulesFile, { path: ":(glob)rules.md", source: "config", status: "unsafe", targetState: "ignored", symlinkPath: null });
  assert.ok(r29MagicIgn.reasons.includes("unsafe_rules_file"));
  assert.equal(r29MagicIgn.effective.rulesFile, null);
  // .git/info/exclude on default .ofidd/rules.md
  const s29GitExclude = seedIntact("s29-ignored-git-exclude", "github");
  execFileSync("git", ["init", "-q"], { cwd: s29GitExclude.dir, stdio: "ignore" });
  writeText(s29GitExclude.dir, ".git/info/exclude", ".ofidd/rules.md\n");
  writeText(s29GitExclude.dir, ".ofidd/rules.md", "# Excluded rules\n");
  const r29GitExclude = inspectSetup(s29GitExclude.dir, { targetRef: "v0.1.0" });
  assert.equal(r29GitExclude.state, "broken");
  assert.deepEqual(r29GitExclude.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "ignored", symlinkPath: null });
  assert.ok(r29GitExclude.reasons.includes("unsafe_rules_file"));
  assert.equal(r29GitExclude.effective.rulesFile, null);
  // Broken .git pointer and symlinked .git fail closed with git_error
  const s29GitErr = seedIntact("s29-git-error", "github");
  writeText(s29GitErr.dir, ".git", "gitdir: /nonexistent-ofidd-gitdir\n");
  writeText(s29GitErr.dir, ".ofidd/rules.md", "# Rules with broken .git\n");
  const r29GitErr = inspectSetup(s29GitErr.dir, { targetRef: "v0.1.0" });
  assert.equal(r29GitErr.state, "broken");
  assert.deepEqual(r29GitErr.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "git_error", symlinkPath: null });
  assert.ok(r29GitErr.reasons.includes("unsafe_rules_file"));
  assert.equal(r29GitErr.effective.rulesFile, null);
  const s29GitSym = seedIntact("s29-git-symlink", "github");
  const realGitTarget = makeCase("real-git-target");
  execFileSync("git", ["init", "-q"], { cwd: realGitTarget, stdio: "ignore" });
  fs.symlinkSync(path.join(realGitTarget, ".git"), path.join(s29GitSym.dir, ".git"));
  writeText(s29GitSym.dir, ".ofidd/rules.md", "# Rules with symlinked .git\n");
  const r29GitSym = inspectSetup(s29GitSym.dir, { targetRef: "v0.1.0" });
  assert.equal(r29GitSym.state, "broken");
  assert.deepEqual(r29GitSym.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "git_error", symlinkPath: null });
  assert.ok(r29GitSym.reasons.includes("unsafe_rules_file"));
  assert.equal(r29GitSym.effective.rulesFile, null);
  // Overlong schema-valid rulesFile returns structured unreadable without throwing
  const overlongRules = `${"a".repeat(300)}.md`;
  const s29Overlong = seedIntact("s29-overlong-rules", "github", { extraConfig: { rulesFile: overlongRules } });
  const r29Overlong = inspectSetup(s29Overlong.dir, { targetRef: "v0.1.0" });
  assert.equal(r29Overlong.state, "broken");
  assert.deepEqual(r29Overlong.rulesFile, { path: overlongRules, source: "config", status: "unsafe", targetState: "unreadable", symlinkPath: null });
  assert.ok(r29Overlong.reasons.includes("unsafe_rules_file"));
  assert.equal(r29Overlong.effective.rulesFile, null);
  // Unreadable rules file and inaccessible parent fail closed with unreadable (skipped only when running as root)
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const s29Unreadable = seedIntact("s29-unreadable", "github");
    const unreadablePath = path.join(s29Unreadable.dir, ".ofidd/rules.md");
    writeText(s29Unreadable.dir, ".ofidd/rules.md", "# Unreadable\n");
    fs.chmodSync(unreadablePath, 0o000);
    try {
      const r29Unreadable = inspectSetup(s29Unreadable.dir, { targetRef: "v0.1.0" });
      assert.equal(r29Unreadable.state, "broken");
      assert.deepEqual(r29Unreadable.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "unreadable", symlinkPath: null });
      assert.ok(r29Unreadable.reasons.includes("unsafe_rules_file"));
      assert.equal(r29Unreadable.effective.rulesFile, null);
    } finally {
      fs.chmodSync(unreadablePath, 0o644);
    }
    const s29LockedParent = seedIntact("s29-inaccessible-parent", "github", { extraConfig: { rulesFile: "locked/rules.md" } });
    const lockedDir = path.join(s29LockedParent.dir, "locked");
    writeText(s29LockedParent.dir, "locked/rules.md", "# Locked parent\n");
    fs.chmodSync(lockedDir, 0o000);
    try {
      const r29Locked = inspectSetup(s29LockedParent.dir, { targetRef: "v0.1.0" });
      assert.equal(r29Locked.state, "broken");
      assert.deepEqual(r29Locked.rulesFile, { path: "locked/rules.md", source: "config", status: "unsafe", targetState: "unreadable", symlinkPath: null });
      assert.ok(r29Locked.reasons.includes("unsafe_rules_file"));
      assert.equal(r29Locked.effective.rulesFile, null);
    } finally {
      fs.chmodSync(lockedDir, 0o755);
    }
    const s29LockedOfidd = seedIntact("s29-inaccessible-ofidd-dir", "github");
    const lockedOfiddDir = path.join(s29LockedOfidd.dir, ".ofidd");
    writeText(s29LockedOfidd.dir, ".ofidd/rules.md", "# Locked .ofidd dir\n");
    fs.chmodSync(lockedOfiddDir, 0o000);
    try {
      const r29LockedOfidd = inspectSetup(s29LockedOfidd.dir, { targetRef: "v0.1.0" });
      assert.equal(r29LockedOfidd.state, "broken");
      assert.ok(r29LockedOfidd.reasons.includes("unsafe_main_config"));
      assert.ok(r29LockedOfidd.reasons.includes("unsafe_ofidd_gitignore"));
      assert.ok(r29LockedOfidd.reasons.includes("unsafe_rules_file"));
      assert.equal(r29LockedOfidd.rulesFile.status, "unsafe");
      assert.equal(r29LockedOfidd.rulesFile.targetState, "unreadable");
      assert.equal(r29LockedOfidd.effective, null);
    } finally {
      fs.chmodSync(lockedOfiddDir, 0o755);
    }
  }

  // 30. Invalid JSON .ofidd/config.json combined with absent, regular, and symlinked .ofidd/rules.md
  const s30a = seedIntact("s30-badjson-none", "github");
  writeText(s30a.dir, ".ofidd/config.json", "{broken");
  const r30a = inspectSetup(s30a.dir, { targetRef: "v0.1.0" });
  assert.equal(r30a.state, "broken");
  assert.ok(r30a.reasons.includes("invalid_main_json"));
  assert.ok(!r30a.reasons.includes("unsafe_rules_file"));
  assert.deepEqual(r30a.rulesFile, { path: null, source: "none", status: "none" });
  assert.equal(r30a.effective, null);
  const s30b = seedIntact("s30-badjson-regular", "github");
  writeText(s30b.dir, ".ofidd/config.json", "{broken");
  writeText(s30b.dir, ".ofidd/rules.md", "# Rules\n");
  const r30b = inspectSetup(s30b.dir, { targetRef: "v0.1.0" });
  assert.equal(r30b.state, "broken");
  assert.ok(r30b.reasons.includes("invalid_main_json"));
  assert.ok(!r30b.reasons.includes("unsafe_rules_file"));
  assert.deepEqual(r30b.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "ok" });
  assert.equal(r30b.effective, null);
  const s30c = seedIntact("s30-badjson-symlink", "github");
  writeText(s30c.dir, ".ofidd/config.json", "{broken");
  fs.symlinkSync(secretFile, path.join(s30c.dir, ".ofidd/rules.md"));
  const r30c = inspectSetup(s30c.dir, { targetRef: "v0.1.0" });
  assert.equal(r30c.state, "broken");
  assert.ok(r30c.reasons.includes("invalid_main_json"));
  assert.ok(r30c.reasons.includes("unsafe_rules_file"));
  assert.deepEqual(r30c.rulesFile, { path: ".ofidd/rules.md", source: "auto", status: "unsafe", targetState: "symlink", symlinkPath: ".ofidd/rules.md" });
  assert.equal(r30c.effective, null);

  // 31. Optional check discovery, precedence, and shared path safety.
  const runCLI = promisify(execFile);
  // Batch independent CLI cases only. Each case must have its own writable inputs.
  async function checkBatch(cases, check) {
    const width = Math.min(4, os.availableParallelism());
    for (let i = 0; i < cases.length; i += width) {
      await settleChecks(cases.slice(i, i + width).map((value, offset) => check(value, i + offset)));
    }
  }
  async function checkAsync(dir, expected, ...args) {
    const { stdout, stderr, code = 0 } = await runCLI(process.execPath, [rollbackCLI, "--repo", dir, ...args]).catch(error => {
      if (error.code !== expected) throw error;
      return error;
    });
    return assertCLI(expected, args, { status: code, stdout, stderr });
  }
  assert.deepEqual(await runRollbackCheck(s03.dir, { forceVerify: true }), { ...noCheck, verification: absent });
  assert.deepEqual(await runRollbackCheck(s03.dir), noCheck);
  assert.deepEqual(checkCLI(s16a, 0).result, noCheck);
  const customScript = "checks/rollback.mjs";
  const { dir: checkDir, cfg } = seedIntact("s31-check");
  const setConfig = extra => writeText(checkDir, ".ofidd/config.json", JSON.stringify({ ...cfg, ...extra }));
  const inspectCheck = (options = {}) => inspectSetup(checkDir, { targetRef: cfg.ref, ...options });
  writeText(checkDir, defaultCheck, starter);
  const auto = inspectCheck();
  assert.equal(auto.state, "up-to-date");
  assert.deepEqual(auto.rollbackCheckScript, { path: defaultCheck, source: "auto", status: "ok" });
  assert.equal(auto.effective.rollbackCheckScript, defaultCheck);
  assert.deepEqual(await runRollbackCheck(checkDir, { files: ["migrations/001"] }),
    { ...noCheck, configured: true, scriptPath: defaultCheck });

  setConfig({ rollbackCheckScript: customScript });
  const missing = inspectCheck();
  assert.equal(missing.state, "broken");
  assert.deepEqual(missing.rollbackCheckScript, { path: customScript, source: "config", status: "missing" });
  assert.ok(missing.reasons.includes("missing_rollback_check_script"));
  assert.equal(missing.effective.rollbackCheckScript, null);
  assert.match(checkCLI(checkDir, 1).error, /missing_rollback_check_script/);
  fs.unlinkSync(path.join(checkDir, defaultCheck));
  fs.symlinkSync(secretFile, path.join(checkDir, defaultCheck));
  writeText(checkDir, customScript, starter);
  const explicit = inspectCheck();
  assert.equal(explicit.state, "up-to-date");
  assert.deepEqual(explicit.rollbackCheckScript, { path: customScript, source: "config", status: "ok" });
  assert.equal(explicit.effective.rollbackCheckScript, customScript);
  assert.deepEqual(await runRollbackCheck(checkDir, { files: [] }),
    { ...noCheck, configured: true, scriptPath: customScript });
  assert.equal(checkCLI(checkDir, 0, "--files-json", "[]").result.scriptPath, customScript);
  assert.equal(inspectCheck({ entrypoint: defaultCheck }).entrypoint.targetState, "collision");

  const unsafeCheck = (targetState, options) => {
    const report = inspectCheck(options);
    assert.equal(report.state, "broken");
    assert.ok(report.reasons.includes("unsafe_rollback_check_script"));
    assert.equal(report.rollbackCheckScript.status, "unsafe");
    assert.equal(report.rollbackCheckScript.targetState, targetState);
    assert.equal(report.effective.rollbackCheckScript, null);
    return report;
  };
  unsafeCheck("collision", { entrypoint: customScript });
  writeText(checkDir, "checks/.gitignore", "*.mjs\n");
  unsafeCheck("ignored");
  setConfig({});
  unsafeCheck("symlink");
  assert.match(checkCLI(checkDir, 1).error, /unsafe_rollback_check_script/);
  assert.ok(unsafeCheck("collision", { entrypoint: defaultCheck }).reasons.includes("unsafe_entrypoint"));
  setConfig({ templates: { ...cfg.templates, [defaultCheck]: null } });
  unsafeCheck("collision");
  for (const rollbackCheckScript of [".ofidd/prep/x.mjs", ".ofidd/runtime/x.mjs", ".ofidd/x.local.mjs"]) {
    setConfig({ rollbackCheckScript });
    unsafeCheck("collision");
  }
  for (const extra of [
    ...[".ofidd/config.json", ".ofidd/config.local.json", ".gitignore", ".ofidd/.gitignore",
      ".github/pull_request_template.md", ".ofidd/rules.md"].map(rollbackCheckScript => ({ rollbackCheckScript })),
    { rulesFile: defaultCheck }, { rulesFile: customScript, rollbackCheckScript: customScript },
  ]) {
    setConfig(extra);
    assert.ok(inspectCheck().reasons.includes("schema_invalid_main_config"), JSON.stringify(extra));
  }

  // 32. Auto-discovered checks (including this repository's check) run without a project config.
  const contractPaths = [
    "skills/ofidd/assets/templates/ofidd.schema.json", "skills/ofidd/assets/templates/ofidd.local.schema.json",
    "skills/ofidd/assets/templates/ofidd.external.schema.json",
    "skills/ofidd/assets/templates/ofidd.change-tiering-policy.schema.json",
    "skills/ofidd/assets/templates/ofidd.gitignore", "skills/ofidd/assets/templates/labels.yml",
    "skills/ofidd/scripts/render-templates.mjs",
  ];
  for (const file of contractPaths) {
    const hit = await runRollbackCheck(".", { files: [file] });
    assert.equal(hit.required, true, file);
    assert.equal(hit.reasons.length, 1);
  }
  assert.equal(checkCLI(".", 0, "--files-json", '["./skills/ofidd/assets/templates/labels.yml"]').result.required, true);
  const stateless = ["skills/ofidd/scripts/inspect-setup.mjs", "skills/ofidd/scripts/run-rollback-check.mjs",
    "skills/ofidd/references/evidence-trail.md", "README.md", "skills/ofidd/assets/templates/rollback-check.mjs"];
  assert.deepEqual(await runRollbackCheck(".", { files: stateless }),
    { ...noCheck, configured: true, scriptPath: defaultCheck });
  const noConfig = makeCase("s32-no-config");
  writeText(noConfig, "AGENTS.md", "Follow OFIDD.\n");
  writeText(noConfig, defaultCheck, [
    'console.log("imported");',
    'export default async ({ base, head, files }) => {',
    '  console.log("log"); await Promise.resolve(); console.info("info"); console.debug("debug");',
    '  if (files.includes("print")) { console.dir("dir value"); console.table(["table value"]); }',
    '  if (files.includes("fail")) { console.warn("warn value"); console.error("error value"); throw Error("noisy failure"); }',
    '  return { required: true, reasons: [JSON.stringify({base, head, files})] };',
    '}',
  ].join("\n"));
  assert.ok(inspectSetup(noConfig).reasons.includes("missing_ofidd_config"));
  const noisy = checkCLI(noConfig, 0, "--files-json", JSON.stringify(["./nested\\file"]));
  assert.equal(noisy.stderr, "imported\nlog\ninfo\ndebug\n");
  assert.equal(noisy.result.required, true);
  const printed = checkCLI(noConfig, 2, "--files-json", '["print"]', "--pr-body-file", ".github/pull_request_template.md");
  assert.match(printed.stderr, /dir value[\s\S]*table value/);
  assert.deepEqual(checkCLI(noConfig, 1, "--files-json", '["fail"]'),
    {
      status: "error",
      error: "noisy failure",
      diagnostics: noisy.stderr + "warn value\nerror value\n",
    });
  assert.deepEqual(JSON.parse(noisy.result.reasons[0]), { base: null, head: null, files: ["nested/file"] });

  writeText(noConfig, defaultCheck, [
    'export default () => ({ required: true, reasons: ["recover"] });',
    'export async function verifyRollback({ files }) {',
    '  process.stdout.write("verifying"); await Promise.resolve(); console.error(" done");',
    '  return { verified: true, reasons: files };',
    '}',
  ].join("\n"));
  const verified = checkCLI(noConfig, 0, "--files-json", '["./nested/file"]');
  assert.equal(verified.stderr, "verifying done\n");
  assert.equal(verified.result.verified, true);
  assert.deepEqual(verified.result.verification, { configured: true, status: "verified", reasons: ["nested/file"] });
  const forced = makeCase("s32-force-verify");
  writeText(forced, defaultCheck, starter + "\nexport const verifyRollback = 42;");
  const idle = await runRollbackCheck(forced, { files: [] });
  assert.equal(idle.verified, false);
  assert.deepEqual(idle.verification, { configured: true, status: "not_run", reasons: [] });
  const invalidHook = await runRollbackCheck(forced, { files: [], forceVerify: true });
  assert.equal(invalidHook.required, false);
  assert.equal(invalidHook.verified, false);
  assert.deepEqual(invalidHook.verification,
    { configured: true, status: "invalid", reasons: ["Expected verifyRollback export to be a function"] });

  // Both calls must finish before checking restoration, even if the first rejects.
  writeText(noConfig, defaultCheck, [
    'export default async ({ files }) => {',
    '  if (files.includes("fail")) throw Error("check failed");',
    '  await new Promise(resolve => setImmediate(resolve));',
    '  return { required: false, reasons: [] };',
    '}',
  ].join("\n"));
  const originalConsole = {
    log: console.log, info: console.info, debug: console.debug, warn: console.warn,
    error: console.error, dir: console.dir, table: console.table,
  };
  for (const fail of [false, true]) {
    const first = runRollbackCheck(noConfig, { files: fail ? ["fail"] : [] });
    await settleChecks([
      fail ? assert.rejects(first, /check failed/) : first,
      runRollbackCheck(noConfig, { files: [] }),
    ]);
    for (const [method, original] of Object.entries(originalConsole)) assert.equal(console[method], original);
  }

  // 33. Errors and malformed results fail closed, including invalid local overrides.
  await checkBatch([
    "export default 42", "export default () => { throw Error('failed') }",
    "export default () => null", "export default () => ({ required: 1, reasons: [] })",
    "export default () => ({ required: true, reasons: [] })", "export default () => ({ required: false })",
    "export default () => ({ required: true, reasons: 'text' })",
    "export default () => Object.assign(new Date(), { required: false, reasons: [] })",
    ...[null, "", " ", " padded "].map(reason =>
      "export default () => ({ required: true, reasons: [" + JSON.stringify(reason) + "] })"),
  ], async (source, index) => {
    const dir = makeCase("s33-invalid-" + index);
    writeText(dir, "AGENTS.md", "Follow OFIDD.\n");
    writeText(dir, defaultCheck, source);
    await checkAsync(dir, 1, "--files-json", "[]");
  });
  writeText(noConfig, defaultCheck, starter);
  await checkBatch(["[", "null", "{}", "[1]", '[""]', '["./"]', '["."]', JSON.stringify(["a\0b"])],
    raw => checkAsync(noConfig, 1, "--files-json", raw));
  writeText(noConfig, ".ofidd/config.local.json", JSON.stringify({ rollbackCheckScript: defaultCheck }));
  assert.match(checkCLI(noConfig, 1).error, /schema_invalid/);
  assert.match(checkCLI(s30b.dir, 1).error, /invalid_json/);
  assert.match(checkCLI(checkDir, 1).error, /schema_invalid/);

  // 34. Require actual section content, ignoring examples and template scaffolding.
  const prRepo = makeCase("s34-pr-body");
  writeText(prRepo, defaultCheck, 'export default ({ files }) => ({ required: files.length > 0, reasons: files.length ? ["triggered"] : [] });');
  const bodyFile = path.join(tmpRoot, "body.md");
  const requiredArgs = ["--files-json", '["triggered"]', "--pr-body-file", bodyFile];
  checkCLI(prRepo, 1, ...requiredArgs);
  const skipped = checkCLI(prRepo, 0, "--files-json", "[]", "--pr-body-file", bodyFile).result;
  assert.equal(skipped.prBodyChecked, false);
  assert.equal(skipped.prBodyValid, null);
  const heading = "## Rollback / Recovery (optional)\n";
  const emptyNotes = {
    listFenced: heading + "- ~~~sh\n  example\n  ~~~",
    orderedFenced: heading + "1. ~~~sh\n   example\n   ~~~",
    quotedComment: heading + "> <!-- nothing -->",
    orderedPlaceholder: heading + "1.\n2)",
    emptyCheckbox: heading + "- [ ]\n* [x]\n+ [X]",
    nestedBullet: heading + "- -",
    quotedEmpty: heading + ">\n> ---",
    exampleInList: "- ~~~md\n\n" + heading + "\nExample\n~~~",
    exampleBefore: "* ```md\n" + heading + "Example\n  ```\n## Next\nOther",
    beforeTilde: "1) ~~~md\n" + heading + "Example\n   ~~~\n" + heading + "<!-- empty -->",
    nestedFence: heading + "> + ```sh\n>   example\n>   ```",
    wrappedExample: "- First line\n  wrapped text\n\n    ```md\n" + heading + "Example\n    ```",
    emptySubheading: heading + "### Rollback steps\n---",
    emptySubheadings: heading + "### Recovery steps\n<!-- fill -->\n- [ ]\n### Preconditions",
  };
  const checkBodies = (valid, bodies) => checkBatch(bodies, async (body, index) => {
    const file = path.join(tmpRoot, `body-${index}.md`);
    fs.writeFileSync(file, body);
    const { result } = await checkAsync(prRepo, valid ? 0 : 2, "--files-json", '["triggered"]', "--pr-body-file", file);
    assert.equal(result.prBodyChecked, true);
    assert.equal(result.prBodyValid, valid);
  });
  await checkBodies(false, [
    ...Object.values(emptyNotes),
    "", "## Verification Evidence\nPassed", heading, heading + "<!-- only\nnotes -->\n## Next\nText",
    heading + "-\n * \n+\n---\n***\n___\n# Next\nText", "<!--\n" + heading + "fake\n-->",
    "```md\n" + heading + "fake\n```", "~~~~\n" + heading + "fake\n~~~\nmore\n~~~~",
    heading + "> ```\n> fake\n> ```", heading + "~~~\nfake\n~~~",
    fs.readFileSync(".github/pull_request_template.md", "utf8"),
  ]);
  await checkBodies(true, [
    "Earlier text mentioning `<!--` literal\n\n" + heading + "Restore the snapshot.",
    "Earlier ``code ` <!--`` literal\n" + heading + "Restore the snapshot.",
    heading + "- Restore backed-up state.", heading + "> Restore the previous snapshot.",
    heading + "- Restore the snapshot before redeploying.\n---",
    heading + "- [ ]\n  Restore the snapshot before redeploying.\n---",
    heading + "- [ ]\n\n  Restore the snapshot before redeploying.\n---",
    heading + "> Restore the snapshot before redeploying.\n---",
    heading + "### Rollback steps\nRevert the migration.\n---",
    "10. ~~~sh\n    example\n    ~~~\n" + heading + "1) Pause writes before restoring.",
    "> ~~~\n> example\n> ~~~\n## rollback/recovery\r\nForward-fix only.",
    " " + heading + "Forward-fix only.",
    "## Rollback / Recovery ##\nForward-fix only.",
    "1. Run tests\n\n   ```text\n   passed\n    ```\n\n" + heading + "Forward-fix only.",
    "- First line\n  wrapped text\n\n  ```text\n  output\n    ```\n\n" + heading + "Forward-fix only.",
  ]);

  // 35. Git supplies NUL-delimited paths and a merge-base diff for committed changes.
  const repo = makeCase("s35-git");
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgSign=false", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  const protectedFile = "skills/ofidd/assets/templates/labels.yml";
  writeText(repo, defaultCheck, `export default input => ({
    required: input.files.includes(${JSON.stringify(protectedFile)}), reasons: [JSON.stringify(input)]
  })`);
  writeText(repo, protectedFile, "tracked labels");
  writeText(repo, "README.md", "tracked path");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeText(repo, "space and\nnewline", "tracked");
  git("add", ".");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  git("mv", protectedFile, "other.yml");
  git("config", "status.showUntrackedFiles", "no");
  writeText(repo, "untracked/nested/new.txt", "new");
  const diff = checkCLI(repo, 0, "--base", base, "--head", head).result;
  assert.deepEqual(JSON.parse(diff.reasons[0]), { base, head, files: ["space and\nnewline"] });
  const assertRename = (result, ...extra) => {
    assert.equal(result.required, true);
    assert.deepEqual(JSON.parse(result.reasons[0]).files.sort(), [protectedFile, "other.yml", ...extra].sort());
  };
  assertRename(await runRollbackCheck(repo, { base }), "space and\nnewline");
  assertRename(await runRollbackCheck(repo), "untracked/nested/new.txt");
  git("commit", "-qm", "rename");
  assertRename(checkCLI(repo, 0, "--base", head, "--head", "HEAD").result);
  await checkBatch([
    ["--base", "README.md"], ["--base", "HEAD:README.md"],
    ["--base", "HEAD", "--head", "HEAD:README.md", "--files-json", "[]"],
    ["--base", "README.md", "--files-json", "[]"],
    ["--base", "unknown-ref"], ["--base=-bad"], ["--base", base, "--head=-bad"],
  ], args => checkAsync(repo, 1, ...args));
  assert.equal(checkCLI(repo, 0, "--base", base, "--head", head, "--files-json", "[]").result.required, false);
  assert.match(checkCLI(repo, 1, "--head", "HEAD").error, /--head requires --base/);
  git("checkout", "-qb", "divergent-base", base);
  writeText(repo, protectedFile, "base-only change");
  git("add", protectedFile);
  git("commit", "-qm", "base-only protected change");
  const divergentBase = git("rev-parse", "HEAD");
  assert.equal(checkCLI(repo, 0, "--base", divergentBase, "--head", head).result.required, false);
  git("config", "diff.ignoreSubmodules", "all");
  git("update-index", "--add", "--cacheinfo", `160000,${base},sub`);
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  git("commit", "-qm", "add gitlink");
  const beforeSub = git("rev-parse", "HEAD");
  git("update-index", "--cacheinfo", `160000,${head},sub`);
  assert.ok(JSON.parse((await runRollbackCheck(repo)).reasons[0]).files.includes("sub"));
  git("commit", "-qm", "bump gitlink");
  assert.ok(JSON.parse(checkCLI(repo, 0, "--base", beforeSub, "--head", "HEAD").result.reasons[0]).files.includes("sub"));

  // 36. Broken setup (beyond sole missing_ofidd_config), traversal paths (even unconfigured), and named node:console imports fail closed / isolate stdout.
  const missingIgRepo = seedIntact("s36-missing-ig", "github");
  writeText(missingIgRepo.dir, defaultCheck, "export default () => ({ required: false, reasons: [] });\n");
  fs.unlinkSync(path.join(missingIgRepo.dir, ".ofidd/.gitignore"));
  assert.match(checkCLI(missingIgRepo.dir, 1).error, /missing_ofidd_gitignore/);
  const unsafeRulesRepo = makeCase("s36-unsafe-rules");
  writeText(unsafeRulesRepo, "AGENTS.md", "Follow OFIDD.\n");
  fs.mkdirSync(path.join(unsafeRulesRepo, ".ofidd"), { recursive: true });
  fs.symlinkSync(secretFile, path.join(unsafeRulesRepo, ".ofidd/rules.md"));
  assert.match(checkCLI(unsafeRulesRepo, 1).error, /unsafe_rules_file/);
  const unsafeEntryRepo = makeCase("s36-unsafe-entry");
  fs.symlinkSync(secretFile, path.join(unsafeEntryRepo, "AGENTS.md"));
  assert.match(checkCLI(unsafeEntryRepo, 1).error, /unsafe_entrypoint/);
  await checkBatch(["../outside.mjs", "/absolute/file", "C:\\tmp\\file", "other/../migrations/x.sql", "//server/share", "db/./migrations/001.sql", "db/migrations/."],
    async badFile => assert.match((await checkAsync(prRepo, 1, "--files-json", JSON.stringify([badFile]))).error, /repository-relative/));
  assert.match(checkCLI(s03.dir, 1, "--files-json", '["../bad"]').error, /repository-relative/);
  const namedNoise = makeCase("s36-named-console");
  writeText(namedNoise, defaultCheck, 'import { log, info } from "node:console"; log("named-log"); export default () => { info("named-info"); return { required: false, reasons: [] }; };\n');
  assert.equal(checkCLI(namedNoise, 0, "--files-json", '["./docs/a..b.md"]').result.required, false);
  const namedStderrErr = makeCase("s36-named-stderr-err");
  writeText(
    namedStderrErr,
    defaultCheck,
    'import { warn, error } from "node:console"; warn("named-warn"); export default () => { error("named-err"); process.stderr.write("raw-stderr\\n"); throw new Error("boom"); };\n',
  );
  const namedErrRun = checkCLI(namedStderrErr, 1, "--files-json", '["docs/a.md"]');
  assert.equal(namedErrRun.status, "error");
  assert.equal(namedErrRun.error, "boom");
  assert.match(namedErrRun.diagnostics, /named-warn[\s\S]*named-err[\s\S]*raw-stderr/);
  const libNoise = makeCase("s36-lib-noise");
  writeText(
    libNoise,
    defaultCheck,
    'import { log, error } from "node:console"; export default () => { log("lib-log"); error("lib-err"); console.error("lib-console-err"); return { required: false, reasons: [] }; };\n',
  );
  const libRun = spawnSync(
    "node",
    [
      "--input-type=module",
      "-e",
      'import { runRollbackCheck } from "./skills/ofidd/scripts/run-rollback-check.mjs"; const res = await runRollbackCheck(process.argv[1], { files: ["docs/a.md"] }); process.stdout.write(JSON.stringify(res));',
      libNoise,
    ],
    { encoding: "utf8" },
  );
  assert.equal(libRun.status, 0, `library-mode run failed: stderr=${libRun.stderr}`);
  assert.equal(JSON.parse(libRun.stdout).required, false);
  assert.match(libRun.stderr, /lib-log[\s\S]*lib-err[\s\S]*lib-console-err/);
  const customEntry = seedIntact("s36-custom-entry", "github");
  fs.renameSync(path.join(customEntry.dir, "AGENTS.md"), path.join(customEntry.dir, "CLAUDE.md"));
  assert.match(checkCLI(customEntry.dir, 1, "--files-json", "[]").error, /missing_entrypoint/);
  assert.equal(checkCLI(customEntry.dir, 0, "--entrypoint", "CLAUDE.md", "--files-json", "[]").result.configured, false);
}

async function verifyExternal(liveConfig) {
  fs.writeFileSync(secretFile, JSON.stringify(liveConfig), "utf8");
  // 37-49. External harness mode deterministic tests (symmetrical .ofidd/ mirror layout)
  const persistentParent = fs.mkdtempSync(path.join(os.homedir(), ".ofidd-verify-ext-"));
  try {
    const gitRun = (cwd, args) => execFileSync("git", ["-c", "commit.gpgSign=false", ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    const initGitRepo = (name, remoteUrl = null) => {
      const dir = makeCase(name);
      gitRun(dir, ["init", "-q", "-b", "main"]);
      writeText(dir, "README.md", "# Demo\n");
      gitRun(dir, ["add", "README.md"]);
      gitRun(dir, ["commit", "-q", "-m", "init"]);
      if (remoteUrl) gitRun(dir, ["remote", "add", "origin", remoteUrl]);
      return dir;
    };

    for (const [repo, setup] of [["local-git", "local-git"], ["local-parent", "local-parent/app"]]) {
      const skills = { companion: "declined" };
      const { dir, cfg } = seedIntact(setup, "github", { extraConfig: { skills } });
      const local = ".ofidd/config.local.json";
      const override = { companion: "enabled" };
      const raw = JSON.stringify({ skills: override });
      const inspect = () => inspectSetup(dir, { targetRef: cfg.ref });
      const assertUnsafeLocal = targetState => {
        const report = inspect();
        assert.equal(report.state, "broken");
        assert.equal(report.intact, false);
        assert.ok(report.reasons.includes("unsafe_local_config"));
        assert.equal(report.config.local.targetState, targetState);
        assert.equal(report.config.local.valid, false);
        assert.deepEqual(report.effective.skills, skills);
      };
      gitRun(makeCase(repo), ["init", "-q", "-b", "main"]);
      writeText(dir, local, raw);
      assert.deepEqual(inspect().effective.skills, override);
      writeText(dir, ".ofidd/.gitignore", CANONICAL_OFIDD_GITIGNORE + "!config.local.json\n");
      assertUnsafeLocal("not_ignored");
      writeText(dir, ".ofidd/.gitignore", CANONICAL_OFIDD_GITIGNORE);
      gitRun(dir, ["add", "-f", local]);
      assertUnsafeLocal("tracked");
      fs.unlinkSync(path.join(dir, local));
      assertUnsafeLocal("tracked");
      writeText(dir, local, raw);
      gitRun(dir, ["commit", "-q", "-m", "Track local config"]);
      assertUnsafeLocal("tracked");
      gitRun(dir, ["rm", "--cached", "-q", local]);
      assertUnsafeLocal("tracked");
    }

    {
      const dir = makeCase("local-staged-only");
      const local = ".ofidd/config.local.json";
      gitRun(dir, ["init", "-q", "-b", "main"]);
      writeText(dir, local, JSON.stringify({ skills: { companion: "enabled" } }));
      gitRun(dir, ["add", "-f", local]);
      fs.unlinkSync(path.join(dir, local));
      const assertTracked = () => {
        const report = inspectSetup(dir);
        assert.equal(report.state, "broken");
        assert.ok(report.reasons.includes("unsafe_local_config"));
        assert.equal(report.config.local.targetState, "tracked");
      };
      assertTracked();
      const scan = checks => runHygieneChecks({ repo: dir, checks });
      await assert.rejects(scan("git-tracking-boundary"), /unsafe_local_config/);
      gitRun(dir, ["commit", "-qm", "Track local override alone"]);
      gitRun(dir, ["rm", "--cached", "-q", local]);
      assertTracked();
      assert.equal((await scan("git-tracking-boundary")).exitCode, 0);
      await assert.rejects(scan("doc-links"), /unsafe_local_config/);
    }

    // 37. normalizeRepoId & deriveRepoKey
    const ghId = normalizeRepoId("git@github.com:CNJ-Devs/OFIDD.git");
    assert.equal(ghId, "github.com/cnj-devs/ofidd");
    assert.equal(normalizeRepoId("https://GITHUB.COM/cnj-devs/ofidd"), ghId);
    assert.equal(normalizeRepoId("ssh://git@github.com/CNJ-Devs/ofidd.git"), ghId);
    const glA = normalizeRepoId("git@gitlab.com:Team-A/Shared/API.git");
    const glB = normalizeRepoId("https://gitlab.com/team-b/shared/api");
    const glSelf = normalizeRepoId("https://gitlab.corp.local:8443/team-a/shared/api.git");
    assert.equal(glA, "gitlab.com/team-a/shared/api");
    assert.equal(glB, "gitlab.com/team-b/shared/api");
    assert.equal(glSelf, "gitlab.corp.local:8443/team-a/shared/api");
    assert.equal(normalizeRepoId(glSelf), glSelf);
    assert.equal(normalizeRepoId("local:/Users/alice/My Projects/demo"), "local:/Users/alice/My Projects/demo");
    assert.equal(normalizeRepoId("file:///Users/alice/My%20Projects/demo"), "local:/Users/alice/My Projects/demo");
    assert.equal(normalizeRepoId("file:///Users/alice/repo/"), "local:/Users/alice/repo");
    assert.equal(normalizeRepoId("file:///C:/Users/alice/repo"), "local:C:/Users/alice/repo");
    assert.equal(normalizeRepoId("https://github.com/org/repo?x=/.."), "github.com/org/repo");
    for (const badId of [
      "/Users/alice/bare-origin.git",
      "C:foo/bar",
      "https://github.com/org/repo.git.git",
      "https://github.com/org/../other/repo",
      "https://github.com/org/%2e%2e/other/repo",
      "https://github.com/org/repo\\..\\other",
      "https://github.com/org/repo%5c..%5cother",
      "file:///tmp/a/../b",
      "file:///tmp/a\\..\\b",
      "file:///tmp/a%5c..%5cb",
      "file://evil.example/etc/passwd",
    ]) {
      assert.equal(normalizeRepoId(badId), null, `normalizeRepoId should reject ${JSON.stringify(badId)}`);
    }
    assert.notEqual(deriveRepoKey(glA), deriveRepoKey(glB));
    assert.notEqual(deriveRepoKey(glA), deriveRepoKey(glSelf));

    // 38. External root precedence: OFIDD_HOME > absolute XDG_CONFIG_HOME > default
    const fakeHome = path.join(persistentParent, "home");
    const ofiddHome = path.join(persistentParent, "ofidd-home");
    const xdgHome = path.join(persistentParent, "xdg-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    assert.equal(resolveExternalRoot({ env: { OFIDD_HOME: ofiddHome, XDG_CONFIG_HOME: xdgHome }, homeDir: fakeHome }).externalRoot, ofiddHome);
    assert.equal(resolveExternalRoot({ env: { XDG_CONFIG_HOME: xdgHome }, homeDir: fakeHome }).externalRoot, path.join(xdgHome, "ofidd"));
    assert.equal(resolveExternalRoot({ env: { XDG_CONFIG_HOME: "relative/xdg" }, homeDir: fakeHome }).externalRoot, path.join(fakeHome, ".config", "ofidd"));
    assert.equal(resolveExternalRoot({ env: {}, homeDir: fakeHome }).externalRoot, path.join(fakeHome, ".config", "ofidd"));

    // 39. External lifecycle (uninitialized -> up-to-date -> outdated -> broken) + auto-discovery + tilde + --in-repo mutual exclusivity
    const extRepo = initGitRepo("ext-gitlab-sub", "git@gitlab.com:Team-A/Shared/API.git");
    const extEnv = { OFIDD_HOME: ofiddHome };
    assert.throws(() => inspectSetup(extRepo, { inRepo: true, external: true }), /mutually exclusive/);
    const extUninit = inspectSetup(extRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(extUninit.activeMode, "external");
    assert.equal(extUninit.state, "uninitialized");
    assert.equal(extUninit.sandboxBlocked, false);
    assert.deepEqual(extUninit.footprintLeaks, []);
    assert.equal(extUninit.external.repoId, "gitlab.com/team-a/shared/api");
    assert.equal(path.basename(extUninit.external.configPath), "config.json");
    assert.equal(extUninit.external.isLinkedWorktree, false);
    assert.equal(extUninit.external.worktreeKey, null);
    assert.equal(extUninit.external.prepDir, path.join(extUninit.external.externalDir, "prep"));
    assert.equal(extUninit.external.alignmentDir, extUninit.external.prepDir);
    assert.equal(extUninit.external.runtimeDir, path.join(extUninit.external.externalDir, "runtime"));
    writeText(extUninit.external.externalDir, "config.json", JSON.stringify({
      version: 1,
      ref: "v0.1.0",
      repoId: "gitlab.com/team-a/shared/api",
      host: "gitlab",
      skills: { companion: "declined" },
    }, null, 2));
    const extAuto = inspectSetup(extRepo, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(extAuto.activeMode, "external");
    assert.equal(extAuto.state, "up-to-date");
    assert.equal(extAuto.intact, true);
    assert.deepEqual(extAuto.effective.skills, { companion: "declined" });
    assert.equal(extAuto.effective.rulesFile, null);
    assert.equal(extAuto.effective.tracker, null);
    assertNoExecutionSettings(extAuto);
    {
      const externalDir = path.join(persistentParent, "legacy-binding");
      const config = { ...validExternalBase, repoId: extAuto.external.repoId, skills: { companion: "enabled" } };
      const inspect = () => inspectSetup(extRepo, { externalDir, targetRef: config.ref, env: extEnv, homeDir: fakeHome });
      writeText(externalDir, "config.json", JSON.stringify({ ...config, autonomy: legacyStages }));
      const invalid = inspect();
      assert.equal(invalid.activeMode, "external");
      assertLegacyConfigRejected(invalid, "external");
      assert.equal(invalid.effective, null);
      writeText(externalDir, "config.json", JSON.stringify(config));
      const repaired = inspect();
      assert.equal(repaired.state, "up-to-date");
      assert.deepEqual(repaired.config.external.value, config);
      assert.deepEqual(repaired.effective.skills, config.skills);
      assert.deepEqual(repaired.footprintLeaks, []);
      assertNoExecutionSettings(repaired);
    }
    const trackerDir = path.join(persistentParent, "tracker-binding");
    const inspectTracker = tracker => {
      writeText(trackerDir, "config.json", JSON.stringify({ ...validExternalBase, repoId: extAuto.external.repoId, tracker }));
      return inspectSetup(extRepo, { externalDir: trackerDir, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    };
    for (const tracker of trackerCases) {
      const report = inspectTracker(tracker);
      assert.equal(report.activeMode, "external");
      assert.equal(report.state, "up-to-date");
      assert.equal(report.effective.host, "gitlab");
      assert.deepEqual(report.effective.tracker, expectedTracker(tracker));
      assert.deepEqual(report.config.external.value.tracker, tracker);
      assert.deepEqual(report.footprintLeaks, []);
    }
    for (const tracker of [{ name: "Missing" }, invalidRegex]) {
      const report = inspectTracker(tracker);
      assert.equal(report.state, "broken");
      assert.equal(report.config.external.status, "schema_invalid");
      assert.equal(report.effective, null);
      if (tracker === invalidRegex) assert.match(report.config.external.errors.join(" "), /tracker\.keyPattern/);
    }
    const invalidBinding = inspectTracker({ ...trackerBase, keySeparator: "/" });
    assert.equal(invalidBinding.state, "broken");
    assert.ok(invalidBinding.reasons.includes("schema_invalid_external_config"));
    assert.equal(invalidBinding.effective, null);
    assert.equal(extAuto.effective.rollbackCheckScript, null);
    assert.deepEqual(extAuto.footprintLeaks, []);
    assert.equal(inspectSetup(extRepo, { targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome }).state, "outdated");
    const extNeedsRef = inspectSetup(extRepo, { env: extEnv, homeDir: fakeHome });
    assert.equal(extNeedsRef.state, null);
    assert.equal(extNeedsRef.needsTargetRef, true);
    const extDirCustom = path.join(persistentParent, "custom-ext");
    writeText(extDirCustom, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "github.com/other/repo" }));
    writeText(extDirCustom, "rules.md", "# Wrong repo rules\n");
    const extMismatch = inspectSetup(extRepo, { externalDir: extDirCustom, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(extMismatch.activeMode, "external");
    assert.equal(extMismatch.state, "broken");
    assert.ok(extMismatch.reasons.includes("repo_id_mismatch"));
    assert.deepEqual(extMismatch.rulesFile, { path: null, source: "none", status: "none" });
    assert.equal(extMismatch.effective, null);
    const tildeDir = path.join(fakeHome, "tilde-ext");
    writeText(tildeDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api" }));
    assert.equal(inspectSetup(extRepo, { externalDir: "~/tilde-ext", targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome }).state, "up-to-date");
    assert.throws(() => inspectSetup(extRepo, { externalDir: "~/", targetRef: "v0.1.0", homeDir: fakeHome }));
    assert.throws(() => inspectSetup(extRepo, { externalDir: "~", targetRef: "v0.1.0", homeDir: fakeHome }));

    {
      const dir = path.join(persistentParent, "ext-policy");
      const inspect = () => inspectSetup(extRepo, { externalDir: dir, targetRef: "v0.1.0" });
      const config = extra => writeText(dir, "config.json", JSON.stringify({
        version: 1, ref: "v0.1.0", repoId: extUninit.external.repoId, ...extra,
      }));
      config({});
      writeText(dir, "change-tiering-policy.json", JSON.stringify(policy));
      assert.equal(inspect().effective.changeTieringPolicyFile, "change-tiering-policy.json");
      config({ changeTieringPolicyFile: "custom.json" });
      assert.equal(inspect().changeTieringPolicyFile.status, "missing");
      writeText(dir, "custom.json", "{}");
      assert.equal(inspect().state, "broken");
      writeText(dir, "custom.json", JSON.stringify(policy));
      assert.equal(inspect().effective.changeTieringPolicyFile, "custom.json");
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        fs.chmodSync(path.join(dir, "custom.json"), 0o000);
        try {
          const blocked = inspect();
          assert.equal(blocked.state, "blocked");
          assert.equal(blocked.changeTieringPolicyFile.status, "sandbox_blocked");
        } finally {
          fs.chmodSync(path.join(dir, "custom.json"), 0o600);
        }
      }
      fs.unlinkSync(path.join(dir, "custom.json"));
      fs.symlinkSync("change-tiering-policy.json", path.join(dir, "custom.json"));
      assert.equal(inspect().changeTieringPolicyFile.targetState, "symlink");
      for (const changeTieringPolicyFile of ["config.json", "runtime/x.json", "worktrees/x.json", "prep/x.json"]) {
        config({ changeTieringPolicyFile });
        assert.equal(inspect().changeTieringPolicyFile.targetState, "collision");
      }
    }

    // 40. External rulesFile & rollbackCheckScript discovery, collisions, symlinks, and runRollbackCheck execution
    const extRuleDir = path.join(persistentParent, "ext-rules-rb");
    writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api" }));
    writeText(extRuleDir, "rules.md", "# External rules\n");
    writeText(extRuleDir, "scripts/rollback-check.mjs", 'export default ({ files }) => ({ required: files.includes("db/schema.sql"), reasons: files.includes("db/schema.sql") ? ["Schema change"] : [] });\n');
    const rExtOpt = inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" });
    assert.equal(rExtOpt.state, "up-to-date");
    assert.deepEqual(rExtOpt.rulesFile, { path: "rules.md", source: "auto", status: "ok" });
    assert.deepEqual(rExtOpt.rollbackCheckScript, { path: "scripts/rollback-check.mjs", source: "auto", status: "ok" });
    assert.equal(rExtOpt.effective.rulesFile, "rules.md");
    assert.equal(rExtOpt.effective.rollbackCheckScript, "scripts/rollback-check.mjs");
    const extRbHit = await runRollbackCheck(extRepo, { externalDir: extRuleDir, files: ["db/schema.sql"] });
    assert.deepEqual(extRbHit, {
      ...noCheck, configured: true, scriptPath: "scripts/rollback-check.mjs", required: true, reasons: ["Schema change"], verification: absent,
    });
    const extRbMiss = await runRollbackCheck(extRepo, { externalDir: extRuleDir, files: ["README.md"] });
    assert.equal(extRbMiss.required, false);
    const extRbCli = checkCLI(extRepo, 0, "--external-dir", extRuleDir, "--files-json", '["db/schema.sql"]');
    assert.equal(extRbCli.result.required, true);
    // Explicit config override + missing/collision/symlink fail-closed
    writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api", rulesFile: "missing.md" }));
    assert.ok(inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" }).reasons.includes("missing_rules_file"));
    writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api", rulesFile: "prep/bad.md" }));
    assert.equal(inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" }).rulesFile.targetState, "collision");
    writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api", rollbackCheckScript: "runtime/bad.mjs" }));
    assert.equal(inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" }).rollbackCheckScript.targetState, "collision");
    assert.match(checkCLI(extRepo, 1, "--external-dir", extRuleDir, "--files-json", "[]").error, /unsafe_rollback_check_script/);
    writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api", rulesFile: "worktrees/wt/bad.md" }));
    assert.equal(inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" }).rulesFile.targetState, "collision");
    writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api", rollbackCheckScript: "worktrees/wt/bad.mjs" }));
    assert.equal(inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" }).rollbackCheckScript.targetState, "collision");
    assert.match(checkCLI(extRepo, 1, "--external-dir", extRuleDir, "--files-json", "[]").error, /unsafe_rollback_check_script/);
    writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api", rulesFile: "custom/r.md", rollbackCheckScript: "custom/r.mjs" }));
    writeText(extRuleDir, "custom/r.md", "# Custom\n");
    fs.symlinkSync(secretFile, path.join(extRuleDir, "custom/r.mjs"));
    assert.equal(inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" }).rollbackCheckScript.targetState, "symlink");
    // Restore valid externalDir for later checks
    writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api" }));
    fs.unlinkSync(path.join(extRuleDir, "custom/r.mjs"));
    // Unbound external workspace must never execute auto-discovered rollback script
    const extUnboundRb = path.join(persistentParent, "ext-unbound-rb");
    writeText(extUnboundRb, "scripts/rollback-check.mjs", 'export default () => ({ required: true, reasons: ["Should not run"] });\n');
    assert.deepEqual(
      await runRollbackCheck(extRepo, { externalDir: extUnboundRb, files: ["db/schema.sql"] }),
      noCheck,
    );
    // External PR body validation: OFIDD heading passes; empty OFIDD heading fails (exit 2); upstream heading defers without exit 2
    const ofiddPrFile = path.join(tmpRoot, "ofidd-pr.md");
    const emptyOfiddPrFile = path.join(tmpRoot, "empty-ofidd-pr.md");
    const upstreamPrFile = path.join(tmpRoot, "upstream-pr.md");
    fs.writeFileSync(ofiddPrFile, "## Rollback / Recovery\nRevert migration 001.\n", "utf8");
    fs.writeFileSync(emptyOfiddPrFile, "## Rollback / Recovery\n<!-- TODO -->\n", "utf8");
    fs.writeFileSync(upstreamPrFile, "## Recovery Plan\nRevert migration 001.\n", "utf8");
    const extPrOfidd = await runRollbackCheck(extRepo, { externalDir: extRuleDir, files: ["db/schema.sql"], prBodyFile: ofiddPrFile });
    assert.equal(extPrOfidd.prBodyChecked, true);
    assert.equal(extPrOfidd.prBodyValid, true);
    const extPrOfiddCli = checkCLI(extRepo, 0, "--external-dir", extRuleDir, "--files-json", '["db/schema.sql"]', "--pr-body-file", ofiddPrFile).result;
    assert.equal(extPrOfiddCli.prBodyChecked, true);
    assert.equal(extPrOfiddCli.prBodyValid, true);
    const extPrEmptyOfidd = checkCLI(extRepo, 2, "--external-dir", extRuleDir, "--files-json", '["db/schema.sql"]', "--pr-body-file", emptyOfiddPrFile).result;
    assert.equal(extPrEmptyOfidd.prBodyChecked, true);
    assert.equal(extPrEmptyOfidd.prBodyValid, false);
    const extPrUpstream = await runRollbackCheck(extRepo, { externalDir: extRuleDir, files: ["db/schema.sql"], prBodyFile: upstreamPrFile });
    assert.equal(extPrUpstream.required, true);
    assert.equal(extPrUpstream.prBodyChecked, false);
    assert.equal(extPrUpstream.prBodyValid, null);
    assert.equal(checkCLI(extRepo, 0, "--external-dir", extRuleDir, "--files-json", '["db/schema.sql"]', "--pr-body-file", upstreamPrFile).result.prBodyValid, null);

    // 41. External -> in-repo promotion detection (--in-repo) without blocking
    const promoRepo = initGitRepo("ext-promo", "https://github.com/team/promo-app.git");
    const promoExtInit = inspectSetup(promoRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    writeText(promoExtInit.external.externalDir, "config.json", JSON.stringify({
      version: 1,
      ref: "v0.1.0",
      repoId: "github.com/team/promo-app",
      skills: { "trust-gates": "enabled" },
    }));
    writeText(promoExtInit.external.externalDir, "rules.md", "# Local ext rules\n");
    writeText(promoExtInit.external.externalDir, "scripts/rollback-check.mjs", starter);
    writeText(promoExtInit.external.alignmentDir, "notes.md", "# Active draft\n");
    const rPromo = inspectSetup(promoRepo, { inRepo: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rPromo.activeMode, "in-repo");
    assert.equal(rPromo.state, "uninitialized");
    assert.equal(rPromo.external.bindingPresent, true);
    assert.equal(rPromo.external.hasPrepDrafts, true);
    assert.deepEqual(rPromo.external.rulesFile, { path: "rules.md", source: "auto", status: "ok" });
    assert.deepEqual(rPromo.external.rollbackCheckScript, { path: "scripts/rollback-check.mjs", source: "auto", status: "ok" });
    assert.deepEqual(rPromo.rulesFile, { path: null, source: "none", status: "none" });
    assert.equal(rPromo.effective, null);

    // 42. Built-in-first precedence + automatic dormancy/wake-up + dormantExternalDrafts + non-bypass of broken tracked setup
    const transRepo = initGitRepo("ext-dormancy", "https://github.com/team/core-svc.git");
    const transExtInit = inspectSetup(transRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    const extBindingRaw = JSON.stringify({
      version: 1,
      ref: "v0.1.0",
      repoId: "github.com/team/core-svc",
      skills: { companion: "declined" },
    });
    writeText(transExtInit.external.externalDir, "config.json", extBindingRaw);
    writeText(transExtInit.external.externalDir, "rules.md", "# Stale external rules\n");
    assert.equal(inspectSetup(transRepo, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome }).activeMode, "external");
    const transRendered = writeTemplates("github", transRepo);
    writeText(transRepo, "AGENTS.md", "# Rules\nFollow OFIDD.\n");
    writeText(transRepo, ".ofidd/.gitignore", CANONICAL_OFIDD_GITIGNORE);
    writeText(transRepo, ".ofidd/config.json", JSON.stringify({
      version: 1,
      ref: "v0.2.0",
      host: "github",
      templates: transRendered.templates,
      skills: { teamgate: "enabled" },
    }, null, 2));
    gitRun(transRepo, ["add", "."]);
    gitRun(transRepo, ["commit", "-q", "-m", "adopt ofidd"]);
    for (const flag of [false, true]) {
      const rDormant = inspectSetup(transRepo, { external: flag, targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome });
      assert.equal(rDormant.activeMode, "in-repo");
      assert.equal(rDormant.state, "up-to-date");
      assert.equal(rDormant.externalBindingDormant, true);
      assert.equal(rDormant.dormantExternalDrafts, false);
      assert.equal(rDormant.sandboxBlocked, false);
      assert.deepEqual(rDormant.footprintLeaks, []);
      assert.equal(rDormant.effective.ref, "v0.2.0");
      assert.deepEqual(rDormant.effective.skills, { teamgate: "enabled" });
      assert.equal(rDormant.effective.rulesFile, null);
    }
    assert.equal(fs.readFileSync(transExtInit.external.configPath, "utf8"), extBindingRaw);
    // Files under worktrees/*/runtime/ do not trigger dormantExternalDrafts; legacy prep/<old>/ and worktrees/*/prep/ do
    const wtRuntimeOnlyDir = path.join(transExtInit.external.worktreesDir, "wt-runtime-only", "runtime");
    writeText(wtRuntimeOnlyDir, "receipt.json", "{}\n");
    assert.equal(inspectSetup(transRepo, { targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome }).dormantExternalDrafts, false);
    const wtLinkedPrepDir = path.join(transExtInit.external.worktreesDir, "wt-linked-draft", "prep");
    writeText(wtLinkedPrepDir, "notes.md", "# Linked draft\n");
    assert.equal(inspectSetup(transRepo, { targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome }).dormantExternalDrafts, true);
    fs.unlinkSync(path.join(wtLinkedPrepDir, "notes.md"));
    assert.equal(inspectSetup(transRepo, { targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome }).dormantExternalDrafts, false);
    // Empty prep dir / symlink does not trigger dormantExternalDrafts; regular file does
    const draftDir = path.join(transExtInit.external.prepDir, "wt-old-branch");
    fs.mkdirSync(draftDir, { recursive: true });
    assert.equal(inspectSetup(transRepo, { targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome }).dormantExternalDrafts, false);
    fs.symlinkSync(secretFile, path.join(draftDir, "sym.md"));
    assert.equal(inspectSetup(transRepo, { targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome }).dormantExternalDrafts, false);
    fs.unlinkSync(path.join(draftDir, "sym.md"));
    writeText(draftDir, "plan.md", "# Draft\n");
    const rWithDrafts = inspectSetup(transRepo, { targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rWithDrafts.externalBindingDormant, true);
    assert.equal(rWithDrafts.dormantExternalDrafts, true);
    // Checkout pre-adoption commit -> wakes up automatically
    gitRun(transRepo, ["checkout", "-q", "HEAD~1"]);
    const rWake = inspectSetup(transRepo, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rWake.activeMode, "external");
    assert.equal(rWake.state, "up-to-date");
    assert.equal(rWake.externalBindingDormant, false);
    assert.deepEqual(rWake.effective.skills, { companion: "declined" });
    assert.equal(rWake.effective.rulesFile, "rules.md");
    gitRun(transRepo, ["checkout", "-q", "main"]);
    // Corrupt, symlinked, or deleted tracked .ofidd/config.json never bypasses to external mode
    const savedMainJson = fs.readFileSync(path.join(transRepo, ".ofidd/config.json"), "utf8");
    writeText(transRepo, ".ofidd/config.json", "{corrupt");
    const rCorruptBuiltIn = inspectSetup(transRepo, { external: true, targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rCorruptBuiltIn.activeMode, "in-repo");
    assert.equal(rCorruptBuiltIn.state, "broken");
    assert.equal(rCorruptBuiltIn.externalBindingDormant, true);
    fs.unlinkSync(path.join(transRepo, ".ofidd/config.json"));
    fs.symlinkSync(secretFile, path.join(transRepo, ".ofidd/config.json"));
    const rSymBuiltIn = inspectSetup(transRepo, { external: true, targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rSymBuiltIn.activeMode, "in-repo");
    assert.equal(rSymBuiltIn.state, "broken");
    assert.equal(rSymBuiltIn.externalBindingDormant, true);
    fs.unlinkSync(path.join(transRepo, ".ofidd/config.json"));
    const rDeletedBuiltIn = inspectSetup(transRepo, { external: true, targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rDeletedBuiltIn.activeMode, "in-repo");
    assert.equal(rDeletedBuiltIn.state, "broken");
    assert.ok(rDeletedBuiltIn.reasons.includes("missing_ofidd_config"));
    // --in-repo must NOT skip committed setup evidence when tracked .ofidd/config.json is deleted
    const rDeletedInRepoFlag = inspectSetup(transRepo, { inRepo: true, targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rDeletedInRepoFlag.activeMode, "in-repo");
    assert.equal(rDeletedInRepoFlag.state, "broken");
    assert.ok(rDeletedInRepoFlag.reasons.includes("missing_ofidd_config"));
    assert.ok(rDeletedInRepoFlag.priorEvidence.includes("HEAD:.ofidd/config.json"));
    // Isolated repo with ONLY .ofidd/config.json committed on HEAD (no entrypoint, .ofidd/.gitignore, or templates)
    const onlyCfgRepo = initGitRepo("ext-only-head-cfg", "https://github.com/team/only-cfg.git");
    writeText(onlyCfgRepo, ".ofidd/config.json", savedMainJson);
    gitRun(onlyCfgRepo, ["add", ".ofidd/config.json"]);
    gitRun(onlyCfgRepo, ["commit", "-q", "-m", "only config"]);
    fs.unlinkSync(path.join(onlyCfgRepo, ".ofidd/config.json"));
    const rOnlyCfgDeleted = inspectSetup(onlyCfgRepo, { inRepo: true, targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rOnlyCfgDeleted.activeMode, "in-repo");
    assert.equal(rOnlyCfgDeleted.state, "broken");
    assert.ok(rOnlyCfgDeleted.reasons.includes("missing_ofidd_config"));
    assert.deepEqual(rOnlyCfgDeleted.priorEvidence, ["HEAD:.ofidd/config.json"]);
    writeText(transRepo, ".ofidd/config.json", savedMainJson);

    // 43. Zone 4 footprintLeaks + zero false positives on unrelated upstream files
    const leakRepo = initGitRepo("ext-leaks", "https://github.com/oss/upstream.git");
    writeText(leakRepo, "AGENTS.md", "# Upstream Agent Guide\nRun pytest.\n");
    writeText(leakRepo, ".github/pull_request_template.md", "## Summary\nDescribe changes.\n");
    writeText(leakRepo, ".gitlab/merge_request_templates/Default.md", "## MR Summary\n");
    gitRun(leakRepo, ["add", "."]);
    gitRun(leakRepo, ["commit", "-q", "-m", "upstream templates"]);
    assert.deepEqual(inspectSetup(leakRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome }).footprintLeaks, []);
    writeText(leakRepo, ".ofidd/plan.md", "draft");
    writeText(leakRepo, "ofidd.json", "{}");
    writeText(leakRepo, "ofidd.local.json", "{}");
    writeText(leakRepo, "ofidd.external.json", "{}");
    writeText(leakRepo, "AGENTS.md", "# Upstream Agent Guide\nFollow OFIDD.\n");
    writeText(leakRepo, ".gitignore", ".ofidd/\n");
    writeText(leakRepo, ".git/info/exclude", "ofidd.local.json\n");
    writeTemplates("gitlab", leakRepo);
    const leakKinds = new Set(inspectSetup(leakRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome }).footprintLeaks.map(l => l.kind));
    for (const k of ["ofidd_dir", "project_config", "local_config", "external_config", "entrypoint_pointer", "gitignore", "git_exclude", "template"]) {
      assert.ok(leakKinds.has(k), `expected footprintLeak kind ${k}, got ${[...leakKinds]}`);
    }
    // Provenance: untouched committed upstream PR template, .gitignore, and legacy ofidd.json are not flagged; edits and unsupported syntax are caught
    const provRepo = initGitRepo("ext-prov", "https://github.com/oss/prov.git");
    writeText(provRepo, ".github/pull_request_template.md", "## Checklist\n- Commit-Locked Source Anchor\n");
    writeText(provRepo, ".gitignore", ".ofidd/\n");
    writeText(provRepo, "ofidd.json", "{}\n");
    gitRun(provRepo, ["add", ".github/pull_request_template.md", ".gitignore", "ofidd.json"]);
    gitRun(provRepo, ["commit", "-q", "-m", "upstream template, gitignore, and legacy config"]);
    const rProv = inspectSetup(provRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rProv.activeMode, "external");
    assert.deepEqual(rProv.footprintLeaks, []);
    writeText(provRepo, "ofidd.json", '{"modified":true}\n');
    assert.ok(inspectSetup(provRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome }).footprintLeaks.some(l => l.kind === "project_config"));
    gitRun(provRepo, ["checkout", "-q", "--", "ofidd.json"]);
    writeText(provRepo, ".gitignore", "[[:alpha:]]mp/\n");
    const rProvIg = inspectSetup(provRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rProvIg.activeMode, "external");
    assert.ok(rProvIg.footprintLeaks.some(l => l.kind === "gitignore_scan_incomplete"));
    writeText(provRepo, ".git/info/exclude", "[[:alpha:]]mp/\n");
    const rProvEx = inspectSetup(provRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rProvEx.activeMode, "external");
    assert.ok(rProvEx.footprintLeaks.some(l => l.kind === "git_exclude_scan_incomplete"));

    // 44. Unsafe external dir rejections: volatile dirs, ..evil, symlinks (incl. prep/, runtime/, worktrees/, and linked slots), inside repo/git/common-dir/parent-repo, contains_target_repo
    assert.equal(inspectSetup(extRepo, { externalDir: path.join(os.tmpdir(), "ofidd-bad-vol"), targetRef: "v0.1.0" }).external.safety.reason, "volatile_temp_dir");
    assert.equal(inspectSetup(extRepo, { externalDir: path.join(os.tmpdir(), "..evil-ofidd"), targetRef: "v0.1.0" }).external.safety.reason, "volatile_temp_dir");
    assert.equal(inspectSetup(extRepo, { externalDir: path.join(extRepo, "..evil-ext"), targetRef: "v0.1.0" }).external.safety.reason, "inside_target_or_git_repo");
    const customVol = path.join(persistentParent, "fake-tmpdir");
    fs.mkdirSync(customVol, { recursive: true });
    for (const envVar of ["TMPDIR", "TEMP", "TMP"]) {
      assert.equal(inspectSetup(extRepo, { externalDir: path.join(customVol, "ext"), targetRef: "v0.1.0", env: { [envVar]: customVol }, homeDir: fakeHome }).external.safety.reason, "volatile_temp_dir");
    }
    const symTarget = path.join(persistentParent, "real-ext");
    const symLink = path.join(persistentParent, "sym-ext");
    fs.mkdirSync(symTarget, { recursive: true });
    fs.symlinkSync(symTarget, symLink);
    assert.equal(inspectSetup(extRepo, { externalDir: symLink, targetRef: "v0.1.0" }).external.safety.reason, "symlink_external_dir");
    const symSubExt = path.join(persistentParent, "sym-sub-ext");
    writeText(symSubExt, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api" }));
    fs.symlinkSync(symTarget, path.join(symSubExt, "prep"));
    assert.equal(inspectSetup(extRepo, { externalDir: symSubExt, targetRef: "v0.1.0" }).external.safety.reason, "symlink_external_dir");
    fs.unlinkSync(path.join(symSubExt, "prep"));
    fs.symlinkSync(symTarget, path.join(symSubExt, "runtime"));
    assert.equal(inspectSetup(extRepo, { externalDir: symSubExt, targetRef: "v0.1.0" }).external.safety.reason, "symlink_external_dir");
    fs.unlinkSync(path.join(symSubExt, "runtime"));
    fs.symlinkSync(symTarget, path.join(symSubExt, "worktrees"));
    assert.equal(inspectSetup(extRepo, { externalDir: symSubExt, targetRef: "v0.1.0" }).external.safety.reason, "symlink_external_dir");
    fs.unlinkSync(path.join(symSubExt, "worktrees"));
    // contains_target_repo & linked worktree & enclosing repo
    const nonTmpParent = path.join(persistentParent, "enclosing-parent");
    const nonTmpRepo = path.join(nonTmpParent, "child-repo");
    fs.mkdirSync(nonTmpRepo, { recursive: true });
    gitRun(nonTmpRepo, ["init", "-q", "-b", "main"]);
    writeText(nonTmpRepo, "a.txt", "1\n");
    gitRun(nonTmpRepo, ["add", "."]);
    gitRun(nonTmpRepo, ["commit", "-q", "-m", "init"]);
    assert.equal(inspectSetup(nonTmpRepo, { externalDir: nonTmpParent, targetRef: "v0.1.0" }).external.safety.reason, "contains_target_repo");
    const wtB = path.join(tmpRoot, "ext-gitlab-wt-b");
    gitRun(extRepo, ["worktree", "add", "-q", "-b", "feat/slash-branch", wtB]);
    const rWt = inspectSetup(wtB, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rWt.state, "up-to-date");
    assert.equal(rWt.external.isLinkedWorktree, true);
    assert.ok(rWt.external.worktreeKey);
    assert.equal(rWt.external.externalDir, extAuto.external.externalDir);
    assert.equal(rWt.external.configPath, extAuto.external.configPath);
    assert.equal(rWt.external.prepDir, path.join(extAuto.external.worktreesDir, rWt.external.worktreeKey, "prep"));
    assert.equal(rWt.external.alignmentDir, rWt.external.prepDir);
    assert.equal(rWt.external.runtimeDir, path.join(extAuto.external.worktreesDir, rWt.external.worktreeKey, "runtime"));
    assert.notEqual(rWt.external.prepDir, extAuto.external.prepDir);
    assert.notEqual(rWt.external.alignmentDir, extAuto.external.alignmentDir);
    assert.notEqual(rWt.external.runtimeDir, extAuto.external.runtimeDir);
    // Active external mode: subdirectory invocation returns identical worktree paths, runtime/ ignored for prepDraftsState, shared rulesFile/rollbackCheckScript resolve identically
    const wtBSub = path.join(wtB, "sub", "dir");
    fs.mkdirSync(wtBSub, { recursive: true });
    const rWtSub = inspectSetup(wtBSub, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rWtSub.external.worktreeKey, rWt.external.worktreeKey);
    assert.equal(rWtSub.external.prepDir, rWt.external.prepDir);
    assert.equal(rWtSub.external.alignmentDir, rWt.external.alignmentDir);
    assert.equal(rWtSub.external.runtimeDir, rWt.external.runtimeDir);
    const activeRtOnly = path.join(rWt.external.runtimeDir, "receipt.json");
    writeText(rWt.external.runtimeDir, "receipt.json", "{}\n");
    try {
      const rWtRt = inspectSetup(wtB, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(rWtRt.external.prepDraftsState, "empty");
      assert.equal(rWtRt.external.hasPrepDrafts, false);
    } finally {
      fs.unlinkSync(activeRtOnly);
    }
    const rWtRule = inspectSetup(wtB, { externalDir: extRuleDir, targetRef: "v0.1.0" });
    assert.equal(rWtRule.state, "up-to-date");
    assert.equal(rWtRule.effective.rulesFile, "rules.md");
    assert.equal(rWtRule.effective.rollbackCheckScript, "scripts/rollback-check.mjs");
    // Non-directory regular file at <external-dir>/worktrees fails closed as unsafe_external_dir
    const nonDirWtExt = path.join(persistentParent, "non-dir-wt-ext");
    writeText(nonDirWtExt, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api" }));
    writeText(nonDirWtExt, "worktrees", "not a directory\n");
    const rNonDirWt = inspectSetup(extRepo, { externalDir: nonDirWtExt, targetRef: "v0.1.0" });
    assert.equal(rNonDirWt.state, "broken");
    assert.ok(rNonDirWt.reasons.includes("unsafe_external_dir"));
    // unreadable > present precedence in inspectExternalPrepDrafts (symlink at worktrees/a/prep alongside readable root draft)
    const unreadExt = path.join(persistentParent, "unread-drafts-ext");
    writeText(unreadExt, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api" }));
    writeText(path.join(unreadExt, "prep"), "draft.md", "# Root draft\n");
    fs.mkdirSync(path.join(unreadExt, "worktrees", "a"), { recursive: true });
    fs.symlinkSync(symTarget, path.join(unreadExt, "worktrees", "a", "prep"));
    const rUnreadDraft = inspectSetup(extRepo, { externalDir: unreadExt, targetRef: "v0.1.0" });
    assert.equal(rUnreadDraft.external.prepDraftsState, "unreadable");
    assert.equal(rUnreadDraft.external.hasPrepDrafts, null);
    // Symlinked linked-worktree slot, prep/, and runtime/ fail closed
    const wtBKey = rWt.external.worktreeKey;
    fs.mkdirSync(path.join(symSubExt, "worktrees"), { recursive: true });
    fs.symlinkSync(symTarget, path.join(symSubExt, "worktrees", wtBKey));
    assert.equal(inspectSetup(wtB, { externalDir: symSubExt, targetRef: "v0.1.0" }).external.safety.reason, "symlink_external_dir");
    fs.unlinkSync(path.join(symSubExt, "worktrees", wtBKey));
    fs.mkdirSync(path.join(symSubExt, "worktrees", wtBKey), { recursive: true });
    fs.symlinkSync(symTarget, path.join(symSubExt, "worktrees", wtBKey, "prep"));
    assert.equal(inspectSetup(wtB, { externalDir: symSubExt, targetRef: "v0.1.0" }).external.safety.reason, "symlink_external_dir");
    fs.unlinkSync(path.join(symSubExt, "worktrees", wtBKey, "prep"));
    fs.symlinkSync(symTarget, path.join(symSubExt, "worktrees", wtBKey, "runtime"));
    assert.equal(inspectSetup(wtB, { externalDir: symSubExt, targetRef: "v0.1.0" }).external.safety.reason, "symlink_external_dir");
    fs.unlinkSync(path.join(symSubExt, "worktrees", wtBKey, "runtime"));
    fs.symlinkSync(symTarget, path.join(symSubExt, "runtime"));
    assert.equal(inspectSetup(wtB, { externalDir: symSubExt, targetRef: "v0.1.0" }).external.safety.reason, "symlink_external_dir");
    fs.unlinkSync(path.join(symSubExt, "runtime"));
    // Same-revision detached linked worktrees isolate both prep/ and runtime/
    const wtDetA = path.join(tmpRoot, "ext-det-wt-a");
    const wtDetB = path.join(tmpRoot, "ext-det-wt-b");
    gitRun(extRepo, ["worktree", "add", "-q", "--detach", wtDetA, "HEAD"]);
    gitRun(extRepo, ["worktree", "add", "-q", "--detach", wtDetB, "HEAD"]);
    const rDetA = inspectSetup(wtDetA, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    const rDetB = inspectSetup(wtDetB, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.notEqual(rDetA.external.worktreeKey, rDetB.external.worktreeKey);
    assert.notEqual(rDetA.external.prepDir, rDetB.external.prepDir);
    assert.notEqual(rDetA.external.alignmentDir, rDetB.external.alignmentDir);
    assert.notEqual(rDetA.external.runtimeDir, rDetB.external.runtimeDir);
    // Auto-discovery on an existing external binding with symlinked runtime/ must stay external broken (never in-repo uninitialized)
    const symAutoRuntime = path.join(extAuto.external.externalDir, "runtime");
    fs.symlinkSync(symTarget, symAutoRuntime);
    try {
      const rSymAuto = inspectSetup(extRepo, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(rSymAuto.activeMode, "external");
      assert.equal(rSymAuto.state, "broken");
      assert.ok(rSymAuto.reasons.includes("unsafe_external_dir"));
    } finally {
      fs.unlinkSync(symAutoRuntime);
    }
    assert.equal(inspectSetup(wtB, { externalDir: path.join(extRepo, ".git", "ofidd-ext"), targetRef: "v0.1.0" }).external.safety.reason, "inside_target_or_git_repo");
    const parentRepo = initGitRepo("parent-repo");
    const nestedChild = path.join(parentRepo, "submod");
    fs.mkdirSync(nestedChild, { recursive: true });
    gitRun(nestedChild, ["init", "-q", "-b", "main"]);
    writeText(nestedChild, "a.txt", "hi\n");
    gitRun(nestedChild, ["add", "a.txt"]);
    gitRun(nestedChild, ["commit", "-q", "-m", "child init"]);
    assert.equal(inspectSetup(nestedChild, { externalDir: path.join(parentRepo, "ext-in-parent"), targetRef: "v0.1.0" }).external.safety.reason, "inside_target_or_git_repo");

    // 45. Multi-remote fork disambiguation
    const forkRepo = initGitRepo("fork-repo", "git@github.com:alice/tool.git");
    gitRun(forkRepo, ["remote", "add", "upstream", "https://github.com/canonical/tool.git"]);
    const rForkAmb = inspectSetup(forkRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rForkAmb.external.remoteAmbiguous, true);
    assert.equal(rForkAmb.external.repoId, "github.com/canonical/tool");
    // Unbound fork returns configured: false instead of throwing ambiguous_remote
    assert.deepEqual(
      await runRollbackCheck(forkRepo, { external: true, files: ["a.js"], env: extEnv, homeDir: fakeHome }),
      noCheck,
    );
    // Fork with symlinked origin candidate dir (and no upstream binding) auto-discovers broken external mode
    const forkSymHome = path.join(persistentParent, "fork-sym-home");
    const forkSymOriginDir = path.join(forkSymHome, "projects", deriveRepoKey("github.com/alice/tool"));
    fs.mkdirSync(path.dirname(forkSymOriginDir), { recursive: true });
    fs.symlinkSync(symTarget, forkSymOriginDir);
    const rForkSym = inspectSetup(forkRepo, { targetRef: "v0.1.0", env: { OFIDD_HOME: forkSymHome }, homeDir: fakeHome });
    assert.equal(rForkSym.activeMode, "external");
    assert.equal(rForkSym.state, "broken");
    assert.ok(rForkSym.reasons.includes("unsafe_external_dir"));
    assert.equal(inspectSetup(forkRepo, { external: true, remote: "origin", targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome }).external.repoId, "github.com/alice/tool");
    const forkCustomDir = path.join(persistentParent, "fork-origin-ext");
    writeText(forkCustomDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "github.com/alice/tool" }));
    const rForkExtDir = inspectSetup(forkRepo, { externalDir: forkCustomDir, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rForkExtDir.state, "up-to-date");
    assert.equal(rForkExtDir.external.remoteAmbiguous, false);
    // Multiple existing remote bindings under OFIDD_HOME fail closed with ambiguous_remote (never guessing upstream)
    const forkBothHome = path.join(persistentParent, "fork-both-home");
    const forkOriginDir = path.join(forkBothHome, "projects", deriveRepoKey("github.com/alice/tool"));
    const forkUpDir = path.join(forkBothHome, "projects", deriveRepoKey("github.com/canonical/tool"));
    writeText(forkOriginDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "github.com/alice/tool" }));
    writeText(forkUpDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "github.com/canonical/tool" }));
    writeText(forkUpDir, "scripts/rollback-check.mjs", 'export default () => ({ required: true, reasons: ["Should not run"] });\n');
    const rForkBoth = inspectSetup(forkRepo, { targetRef: "v0.1.0", env: { OFIDD_HOME: forkBothHome }, homeDir: fakeHome });
    assert.equal(rForkBoth.activeMode, "external");
    assert.equal(rForkBoth.state, "broken");
    assert.ok(rForkBoth.reasons.includes("ambiguous_remote"));
    assert.equal(rForkBoth.effective, null);
    assert.deepEqual(rForkBoth.rollbackCheckScript, { path: null, source: "none", status: "none" });
    await assert.rejects(() => runRollbackCheck(forkRepo, { files: ["a.js"], env: { OFIDD_HOME: forkBothHome }, homeDir: fakeHome }), /ambiguous_remote/);

    // 46. Unborn Git repo: staged non-OFIDD AGENTS.md + unstaged OFIDD pointer stays external & catches leak
    const unbornRepo = makeCase("ext-unborn");
    gitRun(unbornRepo, ["init", "-q", "-b", "main"]);
    writeText(unbornRepo, "AGENTS.md", "# Project\nRun tests.\n");
    gitRun(unbornRepo, ["add", "AGENTS.md"]);
    writeText(unbornRepo, "AGENTS.md", "# Project\nFollow OFIDD.\n");
    const rUnborn = inspectSetup(unbornRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rUnborn.activeMode, "external");
    assert.ok(rUnborn.footprintLeaks.some(l => l.kind === "entrypoint_pointer"));

    // 47. Non-git, primary detached HEAD, and linked-worktree branch/detach stability
    const nonGitDir = makeCase("ext-nongit");
    const rNonGit = inspectSetup(nonGitDir, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rNonGit.external.repoId, `local:${fs.realpathSync(nonGitDir).replace(/\\/g, "/")}`);
    assert.equal(rNonGit.external.isLinkedWorktree, false);
    assert.equal(rNonGit.external.worktreeKey, null);
    assert.equal(rNonGit.external.prepDir, path.join(rNonGit.external.externalDir, "prep"));
    assert.equal(rNonGit.external.runtimeDir, path.join(rNonGit.external.externalDir, "runtime"));
    // 47b. Local-only Git repo (no remote) shares repoId and persistent external binding across linked worktrees
    const localOnlyRepo = initGitRepo("ext-local-only");
    const rLocalPrimary = inspectSetup(localOnlyRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rLocalPrimary.external.isLinkedWorktree, false);
    assert.equal(rLocalPrimary.external.repoId, `local:${fs.realpathSync(localOnlyRepo).replace(/\\/g, "/")}`);
    writeText(rLocalPrimary.external.externalDir, "config.json", JSON.stringify({
      version: 1,
      ref: "v0.1.0",
      repoId: rLocalPrimary.external.repoId,
    }));
    writeText(rLocalPrimary.external.externalDir, "rules.md", "# Shared local rules\n");
    writeText(rLocalPrimary.external.externalDir, "scripts/rollback-check.mjs", 'export default ({ files }) => ({ required: files.includes("db/schema.sql"), reasons: files.includes("db/schema.sql") ? ["Schema change"] : [] });\n');
    const localWt = path.join(tmpRoot, "ext-local-only-wt");
    const localWt2 = path.join(tmpRoot, "ext-local-only-wt-2");
    gitRun(localOnlyRepo, ["worktree", "add", "-q", "-b", "feat/local-wt", localWt]);
    gitRun(localOnlyRepo, ["worktree", "add", "-q", "-b", "feat/local-wt-2", localWt2]);
    const rLocalWt = inspectSetup(localWt, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    const rLocalWt2 = inspectSetup(localWt2, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rLocalWt.activeMode, "external");
    assert.equal(rLocalWt.state, "up-to-date");
    assert.equal(rLocalWt.intact, true);
    assert.equal(rLocalWt.external.bindingPresent, true);
    assert.equal(rLocalWt.external.repoId, rLocalPrimary.external.repoId);
    assert.equal(rLocalWt.external.externalDir, rLocalPrimary.external.externalDir);
    assert.equal(rLocalWt.external.configPath, rLocalPrimary.external.configPath);
    assert.equal(rLocalWt.effective.rulesFile, "rules.md");
    assert.equal(rLocalWt.effective.rollbackCheckScript, "scripts/rollback-check.mjs");
    assert.equal(rLocalWt.external.isLinkedWorktree, true);
    assert.ok(rLocalWt.external.worktreeKey);
    assert.equal(rLocalWt.external.prepDir, path.join(rLocalPrimary.external.worktreesDir, rLocalWt.external.worktreeKey, "prep"));
    assert.equal(rLocalWt.external.runtimeDir, path.join(rLocalPrimary.external.worktreesDir, rLocalWt.external.worktreeKey, "runtime"));
    assert.notEqual(rLocalWt.external.prepDir, rLocalPrimary.external.prepDir);
    assert.notEqual(rLocalWt.external.runtimeDir, rLocalPrimary.external.runtimeDir);
    assert.equal(rLocalWt2.external.repoId, rLocalPrimary.external.repoId);
    assert.equal(rLocalWt2.external.externalDir, rLocalPrimary.external.externalDir);
    assert.notEqual(rLocalWt2.external.prepDir, rLocalWt.external.prepDir);
    assert.notEqual(rLocalWt2.external.runtimeDir, rLocalWt.external.runtimeDir);
    const localWtRbHit = await runRollbackCheck(localWt, { files: ["db/schema.sql"], env: extEnv, homeDir: fakeHome });
    assert.deepEqual(localWtRbHit, {
      ...noCheck, configured: true, scriptPath: "scripts/rollback-check.mjs", required: true, reasons: ["Schema change"], verification: absent,
    });
    const localWtRbMiss = await runRollbackCheck(localWt, { files: ["README.md"], env: extEnv, homeDir: fakeHome });
    assert.equal(localWtRbMiss.configured, true);
    assert.equal(localWtRbMiss.scriptPath, "scripts/rollback-check.mjs");
    assert.equal(localWtRbMiss.required, false);
    // --separate-git-dir (custom name and literally ".git"): Git reports the shared gitdir anchor for both primary and linked worktree
    for (const [label, metaRel] of [["custom", "ext-sep-gitdir"], ["dotgit", path.join("ext-sep-meta", ".git")]]) {
      const sepPrimary = path.join(tmpRoot, `ext-sep-primary-${label}`);
      const sepMetaGit = path.join(tmpRoot, metaRel);
      fs.mkdirSync(sepPrimary, { recursive: true });
      fs.mkdirSync(path.dirname(sepMetaGit), { recursive: true });
      gitRun(sepPrimary, ["init", "-q", "-b", "main", "--separate-git-dir", sepMetaGit]);
      writeText(sepPrimary, "README.md", "# sep\n");
      gitRun(sepPrimary, ["add", "."]);
      gitRun(sepPrimary, ["commit", "-q", "-m", "init"]);
      const rSepPrimary = inspectSetup(sepPrimary, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      const expectedSepAnchor = label === "dotgit" ? path.dirname(sepMetaGit) : sepMetaGit;
      const expectedSepRepoId = `local:${fs.realpathSync(expectedSepAnchor).replace(/\\/g, "/")}`;
      assert.equal(rSepPrimary.external.repoId, expectedSepRepoId);
      writeText(rSepPrimary.external.externalDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: expectedSepRepoId }));
      const sepWt = path.join(tmpRoot, `ext-sep-wt-${label}`);
      gitRun(sepPrimary, ["worktree", "add", "-q", "-b", `feat/sep-wt-${label}`, sepWt]);
      const rSepWt = inspectSetup(sepWt, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(rSepWt.state, "up-to-date");
      assert.equal(rSepWt.external.repoId, expectedSepRepoId);
      assert.equal(rSepWt.external.externalDir, rSepPrimary.external.externalDir);
      assert.notEqual(rSepWt.external.prepDir, rSepPrimary.external.prepDir);
      assert.notEqual(rSepWt.external.runtimeDir, rSepPrimary.external.runtimeDir);
    }
    // Bare local-only repo (literally named ".git") with linked worktrees anchors to bare dir itself
    const bareDir = path.join(tmpRoot, "ext-bare-parent", ".git");
    fs.mkdirSync(path.dirname(bareDir), { recursive: true });
    gitRun(path.dirname(bareDir), ["init", "-q", "--bare", "-b", "main", bareDir]);
    const bareSeed = path.join(tmpRoot, "ext-bare-seed");
    gitRun(bareDir, ["worktree", "add", "-q", bareSeed, "-b", "main"]);
    writeText(bareSeed, "README.md", "# bare\n");
    gitRun(bareSeed, ["add", "."]);
    gitRun(bareSeed, ["commit", "-q", "-m", "init"]);
    const bareWt2 = path.join(tmpRoot, "ext-bare-wt2");
    gitRun(bareDir, ["worktree", "add", "-q", "-b", "feat/bare-2", bareWt2]);
    const expectedBareRepoId = `local:${fs.realpathSync(bareDir).replace(/\\/g, "/")}`;
    const rBareDir = inspectSetup(bareDir, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    const rBareWt1 = inspectSetup(bareSeed, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    const rBareWt2 = inspectSetup(bareWt2, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rBareDir.external.repoId, expectedBareRepoId);
    assert.equal(rBareWt1.external.repoId, expectedBareRepoId);
    assert.equal(rBareWt2.external.repoId, expectedBareRepoId);
    assert.equal(rBareWt1.external.externalDir, rBareWt2.external.externalDir);
    assert.notEqual(rBareWt1.external.prepDir, rBareWt2.external.prepDir);
    assert.notEqual(rBareWt1.external.runtimeDir, rBareWt2.external.runtimeDir);
    // Negative: submodule without remote AND its linked worktree both anchor to submodule checkout (never host repo)
    const subHostRepo = initGitRepo("ext-sub-host");
    const subSrcRepo = initGitRepo("ext-sub-src");
    gitRun(subHostRepo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSrcRepo, "deps/sub"]);
    const subWorkPath = path.join(subHostRepo, "deps", "sub");
    gitRun(subWorkPath, ["remote", "remove", "origin"]);
    const rSubNoRemote = inspectSetup(subWorkPath, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    const expectedSubRepoId = `local:${fs.realpathSync(subWorkPath).replace(/\\/g, "/")}`;
    assert.equal(rSubNoRemote.external.repoId, expectedSubRepoId);
    assert.notEqual(rSubNoRemote.external.repoId, `local:${fs.realpathSync(subHostRepo).replace(/\\/g, "/")}`);
    const subWt = path.join(tmpRoot, "ext-sub-wt");
    gitRun(subWorkPath, ["worktree", "add", "-q", "-b", "feat/sub-wt", subWt]);
    const rSubWt = inspectSetup(subWt, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rSubWt.external.repoId, expectedSubRepoId);
    assert.equal(rSubWt.external.externalDir, rSubNoRemote.external.externalDir);
    assert.notEqual(rSubWt.external.prepDir, rSubNoRemote.external.prepDir);
    assert.notEqual(rSubWt.external.runtimeDir, rSubNoRemote.external.runtimeDir);
    const detRepo = initGitRepo("ext-detached", "https://github.com/oss/det.git");
    const rDetPrimaryBefore = inspectSetup(detRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    gitRun(detRepo, ["checkout", "-q", "--detach", "HEAD"]);
    const rDetPrimaryAfter = inspectSetup(detRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rDetPrimaryAfter.external.isLinkedWorktree, false);
    assert.equal(rDetPrimaryAfter.external.prepDir, rDetPrimaryBefore.external.prepDir);
    assert.equal(rDetPrimaryAfter.external.runtimeDir, rDetPrimaryBefore.external.runtimeDir);
    const wtStable = path.join(tmpRoot, "ext-det-stable");
    gitRun(detRepo, ["worktree", "add", "-q", "-b", "feat/stable-a", wtStable, "HEAD"]);
    const rStableBefore = inspectSetup(wtStable, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rStableBefore.external.isLinkedWorktree, true);
    gitRun(wtStable, ["branch", "-m", "feat/stable-b"]);
    const rStableRenamed = inspectSetup(wtStable, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rStableRenamed.external.worktreeKey, rStableBefore.external.worktreeKey);
    assert.equal(rStableRenamed.external.prepDir, rStableBefore.external.prepDir);
    assert.equal(rStableRenamed.external.runtimeDir, rStableBefore.external.runtimeDir);
    gitRun(wtStable, ["checkout", "-q", "--detach", "HEAD"]);
    const rStableDetached = inspectSetup(wtStable, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(rStableDetached.external.worktreeKey, rStableBefore.external.worktreeKey);
    assert.equal(rStableDetached.external.prepDir, rStableBefore.external.prepDir);
    assert.equal(rStableDetached.external.runtimeDir, rStableBefore.external.runtimeDir);

    // 48. Sandbox read denial (EACCES) -> blocked (NEVER uninitialized), while intact in-repo & --in-repo stay unblocked
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const blockedParent = path.join(persistentParent, "blocked-parent");
      const blockedExt = path.join(blockedParent, "proj");
      fs.mkdirSync(blockedExt, { recursive: true });
      writeText(blockedExt, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api" }));
      fs.chmodSync(blockedParent, 0o000);
      try {
        const rBlocked = inspectSetup(extRepo, { externalDir: blockedExt, targetRef: "v0.1.0" });
        assert.equal(rBlocked.activeMode, "external");
        assert.equal(rBlocked.state, "blocked");
        assert.equal(rBlocked.sandboxBlocked, true);
        assert.ok(rBlocked.reasons.includes("sandbox_read_blocked"));
        assert.match(checkCLI(extRepo, 1, "--external-dir", blockedExt, "--files-json", "[]").error, /sandbox_read_blocked/);
        const rAutoBlockedHome = inspectSetup(extRepo, { targetRef: "v0.1.0", env: { OFIDD_HOME: blockedParent }, homeDir: fakeHome });
        assert.equal(rAutoBlockedHome.state, "blocked");
        assert.equal(rAutoBlockedHome.sandboxBlocked, true);
        const rInRepoBlockedHome = inspectSetup(transRepo, { targetRef: "v0.2.0", env: { OFIDD_HOME: blockedParent }, homeDir: fakeHome });
        assert.equal(rInRepoBlockedHome.activeMode, "in-repo");
        assert.equal(rInRepoBlockedHome.state, "up-to-date");
        assert.equal(rInRepoBlockedHome.sandboxBlocked, false);
        const rExplicitInRepoBlocked = inspectSetup(extRepo, { inRepo: true, targetRef: "v0.1.0", env: { OFIDD_HOME: blockedParent }, homeDir: fakeHome });
        assert.equal(rExplicitInRepoBlocked.activeMode, "in-repo");
        assert.equal(rExplicitInRepoBlocked.state, "uninitialized");
        assert.equal(rExplicitInRepoBlocked.sandboxBlocked, false);
      } finally {
        fs.chmodSync(blockedParent, 0o700);
      }
      const extRulesPath = path.join(extRuleDir, "rules.md");
      fs.chmodSync(extRulesPath, 0o000);
      try {
        const rBlockedRules = inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" });
        assert.equal(rBlockedRules.state, "blocked");
        assert.equal(rBlockedRules.sandboxBlocked, true);
        assert.equal(rBlockedRules.rulesFile.status, "sandbox_blocked");
      } finally {
        fs.chmodSync(extRulesPath, 0o644);
      }
      // EACCES on prep/ reports unknown draft state (hasPrepDrafts: null, prepDraftsState: "blocked") while still exposing readable transferable assets
      const promoPrepDir = promoExtInit.external.prepDir;
      fs.chmodSync(promoPrepDir, 0o000);
      try {
        const rBlockedPrep = inspectSetup(promoRepo, { inRepo: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
        assert.equal(rBlockedPrep.external.prepDraftsState, "blocked");
        assert.equal(rBlockedPrep.external.hasPrepDrafts, null);
        assert.deepEqual(rBlockedPrep.external.rulesFile, { path: "rules.md", source: "auto", status: "ok" });
        assert.deepEqual(rBlockedPrep.external.rollbackCheckScript, { path: "scripts/rollback-check.mjs", source: "auto", status: "ok" });
      } finally {
        fs.chmodSync(promoPrepDir, 0o700);
      }
      // EACCES on a prep/ subdirectory alongside a readable sibling draft preserves denial precedence (blocked, not present)
      const extReadablePrep = path.join(extRuleDir, "prep", "a-readable-branch");
      const extOtherPrep = path.join(extRuleDir, "prep", "z-blocked-branch");
      writeText(extReadablePrep, "note.md", "# Readable draft\n");
      fs.mkdirSync(extOtherPrep, { recursive: true });
      fs.chmodSync(extOtherPrep, 0o000);
      try {
        const rBlockedExtPrep = inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" });
        assert.equal(rBlockedExtPrep.activeMode, "external");
        assert.equal(rBlockedExtPrep.state, "blocked");
        assert.equal(rBlockedExtPrep.sandboxBlocked, true);
        assert.equal(rBlockedExtPrep.external.prepDraftsState, "blocked");
        assert.equal(rBlockedExtPrep.external.hasPrepDrafts, null);
      } finally {
        fs.chmodSync(extOtherPrep, 0o700);
      }
      // Remote-backed linked worktree with shared core.worktree pointing into a chmod 000 dir must NOT falsely trigger sandboxBlocked;
      // inspecting the primary checkout itself (where Git rev-parse fails due to inaccessible core.worktree) fails closed as broken_git_repo without sandboxBlocked
      const remBlockedParent = path.join(persistentParent, "rem-blocked-parent");
      const remBlockedWtTarget = path.join(remBlockedParent, "orig");
      const remRepo = initGitRepo("ext-rem-core-wt", "https://github.com/oss/rem-core-wt.git");
      const remWt = path.join(tmpRoot, "ext-rem-core-wt-linked");
      gitRun(remRepo, ["worktree", "add", "-q", "-b", "feat/rem-core-wt", remWt]);
      fs.mkdirSync(remBlockedWtTarget, { recursive: true });
      gitRun(remRepo, ["config", "core.worktree", remBlockedWtTarget]);
      fs.chmodSync(remBlockedParent, 0o000);
      try {
        const rRemCoreWtLinked = inspectSetup(remWt, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
        assert.equal(rRemCoreWtLinked.sandboxBlocked, false);
        assert.equal(rRemCoreWtLinked.activeMode, "in-repo");
        assert.equal(rRemCoreWtLinked.state, "uninitialized");
        assert.equal(rRemCoreWtLinked.gitError, null);
        const rRemCoreWt = inspectSetup(remRepo, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
        assert.equal(rRemCoreWt.sandboxBlocked, false);
        assert.equal(rRemCoreWt.activeMode, "in-repo");
        assert.equal(rRemCoreWt.state, "broken");
        assert.ok(rRemCoreWt.reasons.includes("broken_git_repo"));
        assert.ok(typeof rRemCoreWt.gitError === "string" && rRemCoreWt.gitError.length > 0);
      } finally {
        fs.chmodSync(remBlockedParent, 0o700);
        gitRun(remRepo, ["config", "--unset", "core.worktree"]);
      }
      // EACCES on worktrees/z-blocked/prep alongside readable root draft preserves denial precedence (blocked, not present)
      const extWtBlockedPrep = path.join(extRuleDir, "worktrees", "z-blocked", "prep");
      fs.mkdirSync(extWtBlockedPrep, { recursive: true });
      fs.chmodSync(extWtBlockedPrep, 0o000);
      try {
        const rBlockedWtPrep = inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" });
        assert.equal(rBlockedWtPrep.activeMode, "external");
        assert.equal(rBlockedWtPrep.state, "blocked");
        assert.equal(rBlockedWtPrep.sandboxBlocked, true);
        assert.equal(rBlockedWtPrep.external.prepDraftsState, "blocked");
        assert.equal(rBlockedWtPrep.external.hasPrepDrafts, null);
      } finally {
        fs.chmodSync(extWtBlockedPrep, 0o700);
      }
      // EACCES on worktrees/<wtBKey>/prep from linked worktree wtB
      const extWtBBlockedPrep = path.join(extRuleDir, "worktrees", wtBKey, "prep");
      fs.mkdirSync(extWtBBlockedPrep, { recursive: true });
      fs.chmodSync(extWtBBlockedPrep, 0o000);
      try {
        const rBlockedWtBPrep = inspectSetup(wtB, { externalDir: extRuleDir, targetRef: "v0.1.0" });
        assert.equal(rBlockedWtBPrep.activeMode, "external");
        assert.equal(rBlockedWtBPrep.state, "blocked");
        assert.equal(rBlockedWtBPrep.sandboxBlocked, true);
        assert.equal(rBlockedWtBPrep.external.prepDraftsState, "blocked");
        assert.equal(rBlockedWtBPrep.external.hasPrepDrafts, null);
      } finally {
        fs.chmodSync(extWtBBlockedPrep, 0o700);
      }
      // EACCES on worktrees/ itself alongside readable root draft preserves denial precedence from both primary and linked worktree
      const extWtRoot = path.join(extRuleDir, "worktrees");
      fs.chmodSync(extWtRoot, 0o000);
      try {
        for (const targetRepo of [extRepo, wtB]) {
          const rBlockedWtRoot = inspectSetup(targetRepo, { externalDir: extRuleDir, targetRef: "v0.1.0" });
          assert.equal(rBlockedWtRoot.activeMode, "external");
          assert.equal(rBlockedWtRoot.state, "blocked");
          assert.equal(rBlockedWtRoot.sandboxBlocked, true);
          assert.equal(rBlockedWtRoot.external.prepDraftsState, "blocked");
          assert.equal(rBlockedWtRoot.external.hasPrepDrafts, null);
        }
      } finally {
        fs.chmodSync(extWtRoot, 0o700);
      }
      // Symlink on root prep/ must NOT mask EACCES on worktrees/ (blocked > broken from both primary and linked worktree)
      const maskExtDir = path.join(persistentParent, "mask-symlink-eacces");
      writeText(maskExtDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api" }));
      fs.symlinkSync(symTarget, path.join(maskExtDir, "prep"));
      fs.mkdirSync(path.join(maskExtDir, "worktrees"), { recursive: true });
      fs.chmodSync(path.join(maskExtDir, "worktrees"), 0o000);
      try {
        for (const targetRepo of [extRepo, wtB]) {
          const rMasked = inspectSetup(targetRepo, { externalDir: maskExtDir, targetRef: "v0.1.0" });
          assert.equal(rMasked.activeMode, "external");
          assert.equal(rMasked.state, "blocked");
          assert.equal(rMasked.sandboxBlocked, true);
        }
      } finally {
        fs.chmodSync(path.join(maskExtDir, "worktrees"), 0o700);
      }
      // EACCES on AGENTS.md, .gitignore, and GitLab template parent reports scan-incomplete footprint leaks (never empty)
      const scanErrRepo = initGitRepo("ext-scan-err", "https://github.com/oss/scan-err.git");
      writeText(scanErrRepo, "AGENTS.md", "# Agents\n");
      writeText(scanErrRepo, ".gitignore", "dist/\n");
      const glParent = path.join(scanErrRepo, ".gitlab", "merge_request_templates");
      writeText(glParent, "Default.md", "## MR\n");
      const errAgents = path.join(scanErrRepo, "AGENTS.md");
      const errIg = path.join(scanErrRepo, ".gitignore");
      fs.chmodSync(errAgents, 0o000);
      fs.chmodSync(errIg, 0o000);
      fs.chmodSync(glParent, 0o000);
      try {
        const scanErrKinds = new Set(
          inspectSetup(scanErrRepo, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome }).footprintLeaks.map(l => l.kind),
        );
        for (const k of ["entrypoint_scan_incomplete", "gitignore_scan_incomplete", "template_scan_incomplete"]) {
          assert.ok(scanErrKinds.has(k), `expected ${k}, got ${[...scanErrKinds]}`);
        }
      } finally {
        fs.chmodSync(errAgents, 0o644);
        fs.chmodSync(errIg, 0o644);
        fs.chmodSync(glParent, 0o755);
      }
      // In-repo inspection with missing config and EACCES on .github / .gitlab must not throw ReferenceError
      for (const hostDirName of [".github", ".gitlab"]) {
        const lockedHostRepo = makeCase(`inrepo-locked-${hostDirName.slice(1)}`);
        const lockedHostDir = path.join(lockedHostRepo, hostDirName);
        fs.mkdirSync(lockedHostDir, { recursive: true });
        fs.chmodSync(lockedHostDir, 0o000);
        try {
          const rLockedHost = inspectSetup(lockedHostRepo, { inRepo: true, targetRef: "v0.1.0" });
          assert.equal(rLockedHost.activeMode, "in-repo");
          assert.equal(rLockedHost.state, "uninitialized");
        } finally {
          fs.chmodSync(lockedHostDir, 0o755);
        }
      }
      // EACCES on dormant binding prep/ in in-repo mode reports dormantExternalDrafts: null without blocking
      const transPrepDir = transExtInit.external.prepDir;
      fs.chmodSync(transPrepDir, 0o000);
      try {
        const rDormantBlockedPrep = inspectSetup(transRepo, { targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome });
        assert.equal(rDormantBlockedPrep.activeMode, "in-repo");
        assert.equal(rDormantBlockedPrep.sandboxBlocked, false);
        assert.equal(rDormantBlockedPrep.dormantExternalDrafts, null);
      } finally {
        fs.chmodSync(transPrepDir, 0o700);
      }
    }

    // 49. CLI end-to-end external flags (--external on unbound repo, auto-bound repo, and --in-repo promotion)
    const unboundCliRepo = initGitRepo("ext-cli-unbound", "https://github.com/oss/unbound.git");
    const cliUnbound = JSON.parse(execFileSync(
      "node",
      ["skills/ofidd/scripts/inspect-setup.mjs", "--repo", unboundCliRepo, "--external", "--target-ref", "v0.1.0"],
      { encoding: "utf8", env: { ...process.env, OFIDD_HOME: ofiddHome } }
    ));
    assert.equal(cliUnbound.activeMode, "external");
    assert.equal(cliUnbound.state, "uninitialized");
    const cliExt = JSON.parse(execFileSync(
      "node",
      ["skills/ofidd/scripts/inspect-setup.mjs", "--repo", extRepo, "--external", "--target-ref", "v0.1.0"],
      { encoding: "utf8", env: { ...process.env, OFIDD_HOME: ofiddHome } }
    ));
    assert.equal(cliExt.activeMode, "external");
    assert.equal(cliExt.state, "up-to-date");
    const cliInRepo = JSON.parse(execFileSync(
      "node",
      ["skills/ofidd/scripts/inspect-setup.mjs", "--repo", promoRepo, "--in-repo", "--target-ref", "v0.1.0"],
      { encoding: "utf8", env: { ...process.env, OFIDD_HOME: ofiddHome } }
    ));
    assert.equal(cliInRepo.activeMode, "in-repo");
    assert.equal(cliInRepo.state, "uninitialized");
    assert.equal(cliInRepo.external.bindingPresent, true);

    // 50. Optional local rules overlays (<ofidd-home>/rules.local.md and <state-root>/rules.local.md)
    const overlayHome = path.join(persistentParent, "overlay-home");
    const overlayFakeHome = path.join(persistentParent, "overlay-fake-home");
    const overlayEnv = { OFIDD_HOME: overlayHome };
    fs.mkdirSync(overlayHome, { recursive: true });
    fs.mkdirSync(overlayFakeHome, { recursive: true });
    const globalOverlayPath = path.join(fs.realpathSync(overlayHome), "rules.local.md");

    // 50a. In-repo: absent overlays -> none, up-to-date
    const s50 = seedIntact("s50-inrepo-overlays", "github");
    gitRun(s50.dir, ["init", "-q", "-b", "main"]);
    gitRun(s50.dir, ["add", "."]);
    gitRun(s50.dir, ["commit", "-q", "-m", "init ofidd"]);
    const r50None = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50None.state, "up-to-date");
    assert.deepEqual(r50None.globalRulesFile, { path: null, source: "none", status: "none" });
    assert.deepEqual(r50None.localRulesFile, { path: null, source: "none", status: "none" });
    assert.equal(r50None.effective.globalRulesFile, null);
    assert.equal(r50None.effective.localRulesFile, null);

    // 50b. In-repo: valid global + valid untracked per-repo overlay (with default and custom rulesFile)
    writeText(overlayHome, "rules.local.md", "# Global local rules\n");
    writeText(s50.dir, ".ofidd/rules.local.md", "# Repo local rules\n");
    const r50Both = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50Both.state, "up-to-date");
    assert.deepEqual(r50Both.globalRulesFile, { path: globalOverlayPath, source: "auto", status: "ok" });
    assert.deepEqual(r50Both.localRulesFile, { path: ".ofidd/rules.local.md", source: "auto", status: "ok" });
    assert.equal(r50Both.effective.globalRulesFile, globalOverlayPath);
    assert.equal(r50Both.effective.localRulesFile, ".ofidd/rules.local.md");

    // Custom rulesFile keeps localRulesFile fixed at .ofidd/rules.local.md
    const s50Custom = seedIntact("s50-inrepo-custom-rules", "github", { extraConfig: { rulesFile: "docs/team-rules.md" } });
    writeText(s50Custom.dir, "docs/team-rules.md", "# Team rules\n");
    writeText(s50Custom.dir, ".ofidd/rules.local.md", "# Local overlay\n");
    const r50Custom = inspectSetup(s50Custom.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50Custom.state, "up-to-date");
    assert.deepEqual(r50Custom.rulesFile, { path: "docs/team-rules.md", source: "config", status: "ok" });
    assert.deepEqual(r50Custom.localRulesFile, { path: ".ofidd/rules.local.md", source: "auto", status: "ok" });
    assert.deepEqual(r50Custom.globalRulesFile, { path: globalOverlayPath, source: "auto", status: "ok" });

    // Uninitialized repo with valid overlays stays uninitialized while reporting both overlays
    const s50Uninit = makeCase("s50-uninit-overlays");
    writeText(s50Uninit, ".ofidd/rules.local.md", "# Uninit local overlay\n");
    const r50Uninit = inspectSetup(s50Uninit, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50Uninit.state, "uninitialized");
    assert.deepEqual(r50Uninit.priorEvidence, []);
    assert.deepEqual(r50Uninit.reasons, []);
    assert.deepEqual(r50Uninit.globalRulesFile, { path: globalOverlayPath, source: "auto", status: "ok" });
    assert.deepEqual(r50Uninit.localRulesFile, { path: ".ofidd/rules.local.md", source: "auto", status: "ok" });

    // 50c. In-repo: tracked/staged (and staged-then-deleted) .ofidd/rules.local.md fails closed as tracked
    gitRun(s50.dir, ["add", "-f", ".ofidd/rules.local.md"]);
    const r50Staged = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50Staged.state, "broken");
    assert.ok(r50Staged.reasons.includes("unsafe_local_rules_file"));
    assert.deepEqual(r50Staged.localRulesFile, { path: ".ofidd/rules.local.md", source: "auto", status: "unsafe", targetState: "tracked", symlinkPath: null });
    assert.equal(r50Staged.effective.localRulesFile, null);
    fs.unlinkSync(path.join(s50.dir, ".ofidd/rules.local.md"));
    const r50StagedDeleted = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50StagedDeleted.state, "broken");
    assert.ok(r50StagedDeleted.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50StagedDeleted.localRulesFile.targetState, "tracked");
    gitRun(s50.dir, ["rm", "--cached", "-q", ".ofidd/rules.local.md"]);

    // 50d. In-repo: symlink, directory, broken .git, entrypoint & rulesFile collisions on .ofidd/rules.local.md
    fs.symlinkSync(secretFile, path.join(s50.dir, ".ofidd/rules.local.md"));
    const r50Sym = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50Sym.state, "broken");
    assert.ok(r50Sym.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50Sym.localRulesFile.targetState, "symlink");
    fs.unlinkSync(path.join(s50.dir, ".ofidd/rules.local.md"));
    fs.mkdirSync(path.join(s50.dir, ".ofidd/rules.local.md"));
    const r50Dir = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50Dir.state, "broken");
    assert.ok(r50Dir.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50Dir.localRulesFile.targetState, "not_file");
    fs.rmdirSync(path.join(s50.dir, ".ofidd/rules.local.md"));
    const s50GitErr = seedIntact("s50-broken-git", "github");
    writeText(s50GitErr.dir, ".git", "gitdir: /nonexistent-ofidd-local-gitdir\n");
    writeText(s50GitErr.dir, ".ofidd/rules.local.md", "# Broken git\n");
    const r50GitErr = inspectSetup(s50GitErr.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50GitErr.state, "broken");
    assert.ok(r50GitErr.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50GitErr.localRulesFile.targetState, "git_error");
    const r50EpCol = inspectSetup(s50.dir, { targetRef: "v0.1.0", entrypoint: ".ofidd/rules.local.md", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50EpCol.state, "broken");
    assert.ok(r50EpCol.reasons.includes("unsafe_entrypoint"));
    assert.ok(r50EpCol.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50EpCol.localRulesFile.targetState, "collision");
    const s50RulesCol = seedIntact("s50-rules-col", "github", { extraConfig: { rulesFile: ".ofidd/rules.local.md" } });
    const r50RulesCol = inspectSetup(s50RulesCol.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50RulesCol.state, "broken");
    assert.ok(r50RulesCol.reasons.includes("unsafe_rules_file"));
    assert.ok(r50RulesCol.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50RulesCol.localRulesFile.targetState, "collision");

    // 50e. External mode: global + per-repo local overlay (primary + linked worktree), collision, symlink, mismatch, promotion
    writeText(extRuleDir, "rules.local.md", "# External per-repo local rules\n");
    try {
      for (const targetRepo of [extRepo, wtB]) {
        const rExtOverlay = inspectSetup(targetRepo, { externalDir: extRuleDir, targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
        assert.equal(rExtOverlay.activeMode, "external");
        assert.equal(rExtOverlay.state, "up-to-date");
        assert.deepEqual(rExtOverlay.globalRulesFile, { path: globalOverlayPath, source: "auto", status: "ok" });
        assert.deepEqual(rExtOverlay.localRulesFile, { path: "rules.local.md", source: "auto", status: "ok" });
        assert.deepEqual(rExtOverlay.external.localRulesFile, { path: "rules.local.md", source: "auto", status: "ok" });
        assert.equal(rExtOverlay.effective.globalRulesFile, globalOverlayPath);
        assert.equal(rExtOverlay.effective.localRulesFile, "rules.local.md");
        assert.deepEqual(rExtOverlay.footprintLeaks, []);
      }
      // External rulesFile collision with rules.local.md
      writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api", rulesFile: "rules.local.md" }));
      const rExtCol = inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
      assert.equal(rExtCol.state, "broken");
      assert.ok(rExtCol.reasons.includes("unsafe_rules_file"));
      assert.ok(rExtCol.reasons.includes("unsafe_local_rules_file"));
      assert.equal(rExtCol.rulesFile.targetState, "collision");
      assert.equal(rExtCol.localRulesFile.targetState, "collision");
      writeText(extRuleDir, "config.json", JSON.stringify({ version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api" }));
    } finally {
      fs.unlinkSync(path.join(extRuleDir, "rules.local.md"));
    }
    // External symlink localRulesFile -> broken
    fs.symlinkSync(secretFile, path.join(extRuleDir, "rules.local.md"));
    try {
      const rExtLocalSym = inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
      assert.equal(rExtLocalSym.state, "broken");
      assert.ok(rExtLocalSym.reasons.includes("unsafe_local_rules_file"));
      assert.equal(rExtLocalSym.localRulesFile.targetState, "symlink");
    } finally {
      fs.unlinkSync(path.join(extRuleDir, "rules.local.md"));
    }
    // External repoId mismatch never exposes mismatched localRulesFile
    writeText(extDirCustom, "rules.local.md", "# Wrong repo local overlay\n");
    const rExtMismatchOverlay = inspectSetup(extRepo, { externalDir: extDirCustom, targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(rExtMismatchOverlay.state, "broken");
    assert.deepEqual(rExtMismatchOverlay.localRulesFile, { path: null, source: "none", status: "none" });
    // External -> in-repo promotion surfaces external.localRulesFile while keeping in-repo localRulesFile none
    writeText(promoExtInit.external.externalDir, "rules.local.md", "# Promo ext local rules\n");
    writeText(ofiddHome, "rules.local.md", "# Global promo rules\n");
    try {
      const rPromoOverlay = inspectSetup(promoRepo, { inRepo: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(rPromoOverlay.activeMode, "in-repo");
      assert.equal(rPromoOverlay.state, "uninitialized");
      assert.deepEqual(rPromoOverlay.external.localRulesFile, { path: "rules.local.md", source: "auto", status: "ok" });
      assert.deepEqual(rPromoOverlay.localRulesFile, { path: null, source: "none", status: "none" });
      assert.deepEqual(rPromoOverlay.globalRulesFile, { path: path.join(fs.realpathSync(ofiddHome), "rules.local.md"), source: "auto", status: "ok" });
    } finally {
      fs.unlinkSync(path.join(ofiddHome, "rules.local.md"));
    }

    // 50f. Global overlay safety: symlinked file, symlinked dir (with vs without rules.local.md), directory, repo containment
    const symOverlayEmptyTarget = path.join(persistentParent, "sym-overlay-empty-target");
    const symOverlayEmptyLink = path.join(persistentParent, "sym-overlay-empty-link");
    fs.mkdirSync(symOverlayEmptyTarget, { recursive: true });
    fs.symlinkSync(symOverlayEmptyTarget, symOverlayEmptyLink);
    const rGlobalSymEmpty = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: { OFIDD_HOME: symOverlayEmptyLink }, homeDir: overlayFakeHome });
    assert.equal(rGlobalSymEmpty.state, "up-to-date");
    assert.deepEqual(rGlobalSymEmpty.globalRulesFile, { path: null, source: "none", status: "none" });
    writeText(symOverlayEmptyTarget, "rules.local.md", "# Behind symlink dir\n");
    const rGlobalSymDirPresent = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: { OFIDD_HOME: symOverlayEmptyLink }, homeDir: overlayFakeHome });
    assert.equal(rGlobalSymDirPresent.state, "broken");
    assert.ok(rGlobalSymDirPresent.reasons.includes("unsafe_global_rules_file"));
    assert.equal(rGlobalSymDirPresent.globalRulesFile.targetState, "symlink");

    const symGlobalFileHome = path.join(persistentParent, "sym-global-file-home");
    fs.mkdirSync(symGlobalFileHome, { recursive: true });
    fs.symlinkSync(secretFile, path.join(symGlobalFileHome, "rules.local.md"));
    const rGlobalSymFile = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: { OFIDD_HOME: symGlobalFileHome }, homeDir: overlayFakeHome });
    assert.equal(rGlobalSymFile.state, "broken");
    assert.ok(rGlobalSymFile.reasons.includes("unsafe_global_rules_file"));
    assert.equal(rGlobalSymFile.globalRulesFile.targetState, "symlink");

    const dirGlobalHome = path.join(persistentParent, "dir-global-home");
    fs.mkdirSync(path.join(dirGlobalHome, "rules.local.md"), { recursive: true });
    const rGlobalNotFile = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: { OFIDD_HOME: dirGlobalHome }, homeDir: overlayFakeHome });
    assert.equal(rGlobalNotFile.state, "broken");
    assert.ok(rGlobalNotFile.reasons.includes("unsafe_global_rules_file"));
    assert.equal(rGlobalNotFile.globalRulesFile.targetState, "not_file");

    const insideRepoHome = path.join(s50.dir, ".tmp-ofidd-home");
    writeText(insideRepoHome, "rules.local.md", "# Inside target repo\n");
    try {
      const rGlobalInside = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: { OFIDD_HOME: insideRepoHome }, homeDir: overlayFakeHome });
      assert.equal(rGlobalInside.state, "broken");
      assert.ok(rGlobalInside.reasons.includes("unsafe_global_rules_file"));
      assert.equal(rGlobalInside.globalRulesFile.targetState, "inside_target_or_git_repo");
    } finally {
      fs.rmSync(insideRepoHome, { recursive: true, force: true });
    }
    writeText(nonTmpParent, "rules.local.md", "# Enclosing target repo\n");
    try {
      const rGlobalEnclosing = inspectSetup(nonTmpRepo, { inRepo: true, targetRef: "v0.1.0", env: { OFIDD_HOME: nonTmpParent }, homeDir: overlayFakeHome });
      assert.equal(rGlobalEnclosing.state, "broken");
      assert.ok(rGlobalEnclosing.reasons.includes("unsafe_global_rules_file"));
      assert.equal(rGlobalEnclosing.globalRulesFile.targetState, "contains_target_repo");
    } finally {
      fs.unlinkSync(path.join(nonTmpParent, "rules.local.md"));
    }

    // 50g. Non-blocking global sandbox denial vs. blocking active external local overlay denial (non-root POSIX)
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const lockedGlobalHome = path.join(persistentParent, "locked-global-home");
      writeText(lockedGlobalHome, "rules.local.md", "# Locked global overlay\n");
      fs.chmodSync(lockedGlobalHome, 0o000);
      try {
        const rInRepoBlockedGlobal = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: { OFIDD_HOME: lockedGlobalHome }, homeDir: overlayFakeHome });
        assert.equal(rInRepoBlockedGlobal.state, "up-to-date");
        assert.equal(rInRepoBlockedGlobal.intact, true);
        assert.equal(rInRepoBlockedGlobal.sandboxBlocked, false);
        assert.equal(rInRepoBlockedGlobal.globalRulesFile.status, "sandbox_blocked");
        assert.equal(rInRepoBlockedGlobal.effective.globalRulesFile, null);

        const rExtBlockedGlobal = inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0", env: { OFIDD_HOME: lockedGlobalHome }, homeDir: overlayFakeHome });
        assert.equal(rExtBlockedGlobal.activeMode, "external");
        assert.equal(rExtBlockedGlobal.state, "up-to-date");
        assert.equal(rExtBlockedGlobal.intact, true);
        assert.equal(rExtBlockedGlobal.sandboxBlocked, false);
        assert.equal(rExtBlockedGlobal.globalRulesFile.status, "sandbox_blocked");
        assert.equal(rExtBlockedGlobal.effective.globalRulesFile, null);
      } finally {
        fs.chmodSync(lockedGlobalHome, 0o700);
      }

      // Active external workspace rules.local.md EACCES still fails closed as blocked
      const lockedExtLocal = path.join(extRuleDir, "rules.local.md");
      writeText(extRuleDir, "rules.local.md", "# Locked external local overlay\n");
      fs.chmodSync(lockedExtLocal, 0o000);
      try {
        const rExtLocalBlocked = inspectSetup(extRepo, { externalDir: extRuleDir, targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
        assert.equal(rExtLocalBlocked.activeMode, "external");
        assert.equal(rExtLocalBlocked.state, "blocked");
        assert.equal(rExtLocalBlocked.sandboxBlocked, true);
        assert.equal(rExtLocalBlocked.localRulesFile.status, "sandbox_blocked");
      } finally {
        fs.chmodSync(lockedExtLocal, 0o600);
        fs.unlinkSync(lockedExtLocal);
      }
    }

    // 50h. CLI end-to-end output includes globalRulesFile & localRulesFile
    writeText(s50.dir, ".ofidd/rules.local.md", "# CLI local overlay\n");
    try {
      const cliOverlays = JSON.parse(execFileSync(
        "node",
        ["skills/ofidd/scripts/inspect-setup.mjs", "--repo", s50.dir, "--target-ref", "v0.1.0"],
        { encoding: "utf8", env: { ...process.env, OFIDD_HOME: overlayHome } },
      ));
      assert.equal(cliOverlays.state, "up-to-date");
      assert.equal(cliOverlays.globalRulesFile.path, globalOverlayPath);
      assert.equal(cliOverlays.globalRulesFile.status, "ok");
      assert.deepEqual(cliOverlays.localRulesFile, { path: ".ofidd/rules.local.md", source: "auto", status: "ok" });
      assert.equal(cliOverlays.effective.globalRulesFile, globalOverlayPath);
      assert.equal(cliOverlays.effective.localRulesFile, ".ofidd/rules.local.md");
    } finally {
      fs.unlinkSync(path.join(s50.dir, ".ofidd/rules.local.md"));
    }

    // 50i. Round-1 hardening regressions: case-insensitive tracking, ignore coverage, cross-layer collision, coincident externalDir==OFIDD_HOME, malformed OFIDD_HOME with --external-dir, XDG/default discovery, non-derivation, dormancy, file-level chmod 000, and runRollbackCheck interactions
    // (1) Case-insensitive tracked .OFIDD/rules.local.md caught under core.ignorecase=true (even when worktree file deleted)
    const s50Case = seedIntact("s50-case-tracked", "github");
    gitRun(s50Case.dir, ["init", "-q", "-b", "main"]);
    gitRun(s50Case.dir, ["config", "core.ignorecase", "true"]);
    gitRun(s50Case.dir, ["add", "."]);
    gitRun(s50Case.dir, ["commit", "-q", "-m", "init"]);
    writeText(s50Case.dir, ".ofidd/rules.local.md", "# Tracked case variant\n");
    const caseBlob = gitRun(s50Case.dir, ["hash-object", "-w", ".ofidd/rules.local.md"]).trim();
    gitRun(s50Case.dir, ["update-index", "--add", "--cacheinfo", `100644,${caseBlob},.OFIDD/rules.local.md`]);
    const r50CaseTracked = inspectSetup(s50Case.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50CaseTracked.state, "broken");
    assert.ok(r50CaseTracked.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50CaseTracked.localRulesFile.targetState, "tracked");
    fs.unlinkSync(path.join(s50Case.dir, ".ofidd/rules.local.md"));
    const r50CaseDeleted = inspectSetup(s50Case.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50CaseDeleted.state, "broken");
    assert.equal(r50CaseDeleted.localRulesFile.targetState, "tracked");
    // Missing .ofidd/rules.local.md with broken .git still preserves git_error
    const s50MissingGitErr = seedIntact("s50-missing-broken-git", "github");
    writeText(s50MissingGitErr.dir, ".git", "gitdir: /nonexistent-ofidd-missing-gitdir\n");
    const r50MissingGitErr = inspectSetup(s50MissingGitErr.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50MissingGitErr.state, "broken");
    assert.ok(r50MissingGitErr.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50MissingGitErr.localRulesFile.targetState, "git_error");

    // (2) Ignore coverage: .ofidd/.gitignore covering config.local.json + probe but omitting rules.local.md fails closed
    const s50Unignored = seedIntact("s50-unignored-local", "github", {
      ofiddGitignore: "config.local.json\n__ofidd_probe__.local.md\nprep/\nruntime/\n",
    });
    gitRun(s50Unignored.dir, ["init", "-q", "-b", "main"]);
    writeText(s50Unignored.dir, ".ofidd/rules.local.md", "# Unignored local overlay\n");
    const r50Unignored = inspectSetup(s50Unignored.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50Unignored.state, "broken");
    assert.ok(r50Unignored.reasons.includes("missing_ofidd_gitignore_entries"));
    assert.ok(r50Unignored.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50Unignored.localRulesFile.targetState, "not_ignored");
    assert.equal(r50Unignored.effective.localRulesFile, null);

    // (3) Cross-layer canonical path collision in external mode (OFIDD_HOME=/ext/personal, rulesFile=personal/rules.local.md)
    const crossExtDir = path.join(persistentParent, "cross-layer-ext");
    const crossGlobalHome = path.join(crossExtDir, "personal");
    writeText(crossExtDir, "config.json", JSON.stringify({
      version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api", rulesFile: "personal/rules.local.md",
    }));
    writeText(crossGlobalHome, "rules.local.md", "# Colliding cross-layer file\n");
    const r50CrossCol = inspectSetup(extRepo, {
      externalDir: crossExtDir, targetRef: "v0.1.0", env: { OFIDD_HOME: crossGlobalHome }, homeDir: overlayFakeHome,
    });
    assert.equal(r50CrossCol.state, "broken");
    assert.ok(r50CrossCol.reasons.includes("unsafe_global_rules_file"));
    assert.ok(r50CrossCol.reasons.includes("unsafe_rules_file"));
    assert.equal(r50CrossCol.globalRulesFile.targetState, "collision");
    assert.equal(r50CrossCol.rulesFile.targetState, "collision");
    assert.equal(r50CrossCol.external.rulesFile.targetState, "collision");

    // (4) Coincident --external-dir === OFIDD_HOME reads shared rules.local.md once (active external localRulesFile owns it)
    const sharedExtRoot = path.join(persistentParent, "coincident-ext-root");
    writeText(sharedExtRoot, "config.json", JSON.stringify({
      version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api",
    }));
    writeText(sharedExtRoot, "rules.local.md", "# Shared coincident overlay\n");
    const r50Coincident = inspectSetup(extRepo, {
      externalDir: sharedExtRoot, targetRef: "v0.1.0", env: { OFIDD_HOME: sharedExtRoot }, homeDir: overlayFakeHome,
    });
    assert.equal(r50Coincident.activeMode, "external");
    assert.equal(r50Coincident.state, "up-to-date");
    assert.deepEqual(r50Coincident.globalRulesFile, { path: null, source: "none", status: "none" });
    assert.deepEqual(r50Coincident.localRulesFile, { path: "rules.local.md", source: "auto", status: "ok" });
    assert.equal(r50Coincident.effective.globalRulesFile, null);
    assert.equal(r50Coincident.effective.localRulesFile, "rules.local.md");

    // (5) Malformed OFIDD_HOME with explicit valid --external-dir fails closed structurally (unsafe_global_rules_file) without crashing
    const r50MalformedGlobal = inspectSetup(extRepo, {
      externalDir: extRuleDir, targetRef: "v0.1.0", env: { OFIDD_HOME: "~/" }, homeDir: overlayFakeHome,
    });
    assert.equal(r50MalformedGlobal.activeMode, "external");
    assert.equal(r50MalformedGlobal.state, "broken");
    assert.ok(r50MalformedGlobal.reasons.includes("unsafe_global_rules_file"));
    assert.equal(r50MalformedGlobal.globalRulesFile.targetState, "invalid_external_root");

    // (6) XDG_CONFIG_HOME & default ~/.config/ofidd global discovery + negative <stem>.local.md non-derivation + dormant unsafe external overlay
    const xdgOverlayRoot = path.join(persistentParent, "xdg-overlay-root");
    writeText(xdgOverlayRoot, "ofidd/rules.local.md", "# XDG global overlay\n");
    const r50Xdg = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: { XDG_CONFIG_HOME: xdgOverlayRoot }, homeDir: overlayFakeHome });
    assert.equal(r50Xdg.state, "up-to-date");
    assert.equal(r50Xdg.globalRulesFile.status, "ok");
    assert.equal(r50Xdg.globalRulesFile.path, path.join(fs.realpathSync(xdgOverlayRoot), "ofidd", "rules.local.md"));
    writeText(overlayFakeHome, ".config/ofidd/rules.local.md", "# Default home overlay\n");
    const r50DefHome = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: {}, homeDir: overlayFakeHome });
    assert.equal(r50DefHome.state, "up-to-date");
    assert.equal(r50DefHome.globalRulesFile.status, "ok");
    assert.equal(r50DefHome.globalRulesFile.path, path.join(fs.realpathSync(overlayFakeHome), ".config", "ofidd", "rules.local.md"));
    // Negative non-derivation: docs/team-rules.local.md is NOT discovered when .ofidd/rules.local.md is absent
    const s50NoDerive = seedIntact("s50-no-derive", "github", { extraConfig: { rulesFile: "docs/team-rules.md" } });
    writeText(s50NoDerive.dir, "docs/team-rules.md", "# Team\n");
    writeText(s50NoDerive.dir, "docs/team-rules.local.md", "# Should not be discovered\n");
    const r50NoDerive = inspectSetup(s50NoDerive.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50NoDerive.state, "up-to-date");
    assert.deepEqual(r50NoDerive.localRulesFile, { path: null, source: "none", status: "none" });
    // Dormant external binding with symlinked rules.local.md never breaks active in-repo setup
    const dormantSymLocal = path.join(transExtInit.external.externalDir, "rules.local.md");
    fs.symlinkSync(secretFile, dormantSymLocal);
    try {
      const r50DormantUnsafe = inspectSetup(transRepo, { targetRef: "v0.2.0", env: extEnv, homeDir: fakeHome });
      assert.equal(r50DormantUnsafe.activeMode, "in-repo");
      assert.equal(r50DormantUnsafe.state, "up-to-date");
      assert.equal(r50DormantUnsafe.intact, true);
    } finally {
      fs.unlinkSync(dormantSymLocal);
    }

    // (7) File-level chmod 000 on global, coincident external, and in-repo local overlays + runRollbackCheck interactions (non-root POSIX)
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const lockedGlobalFileHome = path.join(persistentParent, "locked-global-file-home");
      const lockedGlobalFile = path.join(lockedGlobalFileHome, "rules.local.md");
      writeText(lockedGlobalFileHome, "rules.local.md", "# Locked file\n");
      fs.chmodSync(lockedGlobalFile, 0o000);
      try {
        const r50LockedGFile = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: { OFIDD_HOME: lockedGlobalFileHome }, homeDir: overlayFakeHome });
        assert.equal(r50LockedGFile.state, "up-to-date");
        assert.equal(r50LockedGFile.sandboxBlocked, false);
        assert.equal(r50LockedGFile.globalRulesFile.status, "sandbox_blocked");
        // runRollbackCheck passes with valid overlays and with non-blocking global sandbox_blocked
        const rbBlockedGlobal = await runRollbackCheck(extRepo, {
          externalDir: extRuleDir, files: ["README.md"], env: { OFIDD_HOME: lockedGlobalFileHome }, homeDir: overlayFakeHome,
        });
        assert.equal(rbBlockedGlobal.configured, true);
        assert.equal(rbBlockedGlobal.required, false);
      } finally {
        fs.chmodSync(lockedGlobalFile, 0o600);
      }

      // Coincident --external-dir === OFIDD_HOME with chmod 000 rules.local.md still blocks active external workspace
      const sharedLockedFile = path.join(sharedExtRoot, "rules.local.md");
      fs.chmodSync(sharedLockedFile, 0o000);
      try {
        const r50CoincidentBlocked = inspectSetup(extRepo, {
          externalDir: sharedExtRoot, targetRef: "v0.1.0", env: { OFIDD_HOME: sharedExtRoot }, homeDir: overlayFakeHome,
        });
        assert.equal(r50CoincidentBlocked.state, "blocked");
        assert.equal(r50CoincidentBlocked.sandboxBlocked, true);
        assert.equal(r50CoincidentBlocked.localRulesFile.status, "sandbox_blocked");
        await assert.rejects(
          () => runRollbackCheck(extRepo, { externalDir: sharedExtRoot, files: ["README.md"], env: { OFIDD_HOME: sharedExtRoot }, homeDir: overlayFakeHome }),
          /sandbox_read_blocked/,
        );
      } finally {
        fs.chmodSync(sharedLockedFile, 0o600);
      }

      // In-repo unreadable .ofidd/rules.local.md -> broken (unreadable) + runRollbackCheck fails closed
      const inRepoLockedLocal = path.join(s50.dir, ".ofidd/rules.local.md");
      writeText(s50.dir, ".ofidd/rules.local.md", "# Unreadable in-repo local\n");
      fs.chmodSync(inRepoLockedLocal, 0o000);
      try {
        const r50InRepoUnread = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
        assert.equal(r50InRepoUnread.state, "broken");
        assert.ok(r50InRepoUnread.reasons.includes("unsafe_local_rules_file"));
        assert.equal(r50InRepoUnread.localRulesFile.targetState, "unreadable");
        await assert.rejects(
          () => runRollbackCheck(s50.dir, { files: ["README.md"], env: overlayEnv, homeDir: overlayFakeHome }),
          /unsafe_local_rules_file/,
        );
      } finally {
        fs.chmodSync(inRepoLockedLocal, 0o600);
        fs.unlinkSync(inRepoLockedLocal);
      }
    }

    // runRollbackCheck passes with valid global + local overlays
    writeText(extRuleDir, "rules.local.md", "# Valid external local overlay\n");
    try {
      const rbValidOverlays = await runRollbackCheck(extRepo, {
        externalDir: extRuleDir, files: ["README.md"], env: overlayEnv, homeDir: overlayFakeHome,
      });
      assert.equal(rbValidOverlays.configured, true);
      assert.equal(rbValidOverlays.required, false);
    } finally {
      fs.unlinkSync(path.join(extRuleDir, "rules.local.md"));
    }

    // runRollbackCheck fails closed on unsafe_global_rules_file
    await assert.rejects(
      () => runRollbackCheck(extRepo, { externalDir: extRuleDir, files: ["README.md"], env: { OFIDD_HOME: symGlobalFileHome }, homeDir: overlayFakeHome }),
      /unsafe_global_rules_file/,
    );

    // 50j. Round-2 hardening regressions: core.ignorecase=yes & GIT_LITERAL_PATHSPECS=1, symlinked OFIDD_HOME->externalDir, host case-sensitivity independence, deleted config+gitignore with retained pointer, promotion cross-layer collision vs dormant isolation, and single-read coincident root
    // (1) core.ignorecase=yes (Git bool alias) + ambient GIT_LITERAL_PATHSPECS=1 still catch tracked .OFIDD/rules.local.md
    gitRun(s50Case.dir, ["config", "core.ignorecase", "yes"]);
    const prevLiteralPathspecs = process.env.GIT_LITERAL_PATHSPECS;
    process.env.GIT_LITERAL_PATHSPECS = "1";
    try {
      const r50BoolAlias = inspectSetup(s50Case.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
      assert.equal(r50BoolAlias.state, "broken");
      assert.ok(r50BoolAlias.reasons.includes("unsafe_local_rules_file"));
      assert.equal(r50BoolAlias.localRulesFile.targetState, "tracked");
    } finally {
      if (prevLiteralPathspecs === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
      else process.env.GIT_LITERAL_PATHSPECS = prevLiteralPathspecs;
    }

    // (2) Symlinked OFIDD_HOME pointing to valid --external-dir does NOT bypass symlink check when rules.local.md exists
    const symHomeToExt = path.join(persistentParent, "sym-home-to-coincident");
    fs.symlinkSync(sharedExtRoot, symHomeToExt);
    try {
      const r50SymCoincident = inspectSetup(extRepo, {
        externalDir: sharedExtRoot, targetRef: "v0.1.0", env: { OFIDD_HOME: symHomeToExt }, homeDir: overlayFakeHome,
      });
      assert.equal(r50SymCoincident.activeMode, "external");
      assert.equal(r50SymCoincident.state, "broken");
      assert.ok(r50SymCoincident.reasons.includes("unsafe_global_rules_file"));
      assert.equal(r50SymCoincident.globalRulesFile.targetState, "symlink");
    } finally {
      fs.unlinkSync(symHomeToExt);
    }

    // (3) Case-sensitive host FS (e.g., Linux): distinct case-only externalDir vs OFIDD_HOME are NOT conflated by target repo core.ignorecase=true
    const caseHostLower = path.join(persistentParent, "case-host-ofidd");
    const caseHostUpper = path.join(persistentParent, "case-host-OFIDD");
    fs.mkdirSync(caseHostLower, { recursive: true });
    fs.mkdirSync(caseHostUpper, { recursive: true });
    const hostIsCaseSensitive = (() => {
      try {
        const stL = fs.lstatSync(caseHostLower, { bigint: true });
        const stU = fs.lstatSync(caseHostUpper, { bigint: true });
        return stL.dev !== stU.dev || stL.ino !== stU.ino;
      } catch {
        return false;
      }
    })();
    if (hostIsCaseSensitive) {
      const caseHostRepo = initGitRepo("s50-case-host-repo", "https://gitlab.com/team-a/shared/case-host.git");
      gitRun(caseHostRepo, ["config", "core.ignorecase", "true"]);
      writeText(caseHostLower, "config.json", JSON.stringify({
        version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/case-host",
      }));
      writeText(caseHostLower, "rules.local.md", "# Lower ext local overlay\n");
      writeText(caseHostUpper, "rules.local.md", "# Upper global overlay\n");
      const r50DistinctCase = inspectSetup(caseHostRepo, {
        externalDir: caseHostLower, targetRef: "v0.1.0", env: { OFIDD_HOME: caseHostUpper }, homeDir: overlayFakeHome,
      });
      assert.equal(r50DistinctCase.activeMode, "external");
      assert.equal(r50DistinctCase.state, "up-to-date");
      assert.equal(r50DistinctCase.globalRulesFile.status, "ok");
      assert.equal(r50DistinctCase.globalRulesFile.path, path.join(fs.realpathSync(caseHostUpper), "rules.local.md"));
      assert.equal(r50DistinctCase.localRulesFile.status, "ok");
      assert.equal(r50DistinctCase.localRulesFile.path, "rules.local.md");
    }

    // (4) Deleted .ofidd/config.json + .ofidd/.gitignore with retained AGENTS.md pointer requires .ofidd/rules.local.md to be ignored (and runRollbackCheck fails closed)
    const s50DelCfg = seedIntact("s50-deleted-cfg-unignored-local", "github");
    gitRun(s50DelCfg.dir, ["init", "-q", "-b", "main"]);
    gitRun(s50DelCfg.dir, ["add", "."]);
    gitRun(s50DelCfg.dir, ["commit", "-q", "-m", "init"]);
    fs.unlinkSync(path.join(s50DelCfg.dir, ".ofidd/config.json"));
    fs.unlinkSync(path.join(s50DelCfg.dir, ".ofidd/.gitignore"));
    writeText(s50DelCfg.dir, ".ofidd/rules.local.md", "# Unignored local with deleted config\n");
    const r50DelCfg = inspectSetup(s50DelCfg.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50DelCfg.state, "broken");
    assert.ok(r50DelCfg.reasons.includes("missing_ofidd_config"));
    assert.ok(r50DelCfg.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50DelCfg.localRulesFile.targetState, "not_ignored");
    await assert.rejects(
      () => runRollbackCheck(s50DelCfg.dir, { files: ["README.md"], env: overlayEnv, homeDir: overlayFakeHome }),
      /unsafe_local_rules_file/,
    );

    // (5) --in-repo promotion flags cross-layer collision on transferable external.rulesFile, while dormant binding stays isolated from active in-repo setup
    const r50PromoCol = inspectSetup(extRepo, {
      inRepo: true, externalDir: crossExtDir, targetRef: "v0.1.0", env: { OFIDD_HOME: crossGlobalHome }, homeDir: overlayFakeHome,
    });
    assert.equal(r50PromoCol.activeMode, "in-repo");
    assert.equal(r50PromoCol.external.bindingPresent, true);
    assert.equal(r50PromoCol.external.rulesFile.status, "unsafe");
    assert.equal(r50PromoCol.external.rulesFile.targetState, "collision");
    assert.equal(r50PromoCol.globalRulesFile.status, "ok");
    const s50DormantCol = seedIntact("s50-dormant-col", "github");
    gitRun(s50DormantCol.dir, ["init", "-q", "-b", "main"]);
    gitRun(s50DormantCol.dir, ["remote", "add", "origin", "https://github.com/oss/dormant-col.git"]);
    gitRun(s50DormantCol.dir, ["add", "."]);
    gitRun(s50DormantCol.dir, ["commit", "-q", "-m", "init"]);
    const dormantColExt = path.join(persistentParent, "dormant-col-ext");
    const dormantColGlobal = path.join(dormantColExt, "personal");
    writeText(dormantColExt, "config.json", JSON.stringify({
      version: 1, ref: "v0.1.0", repoId: "github.com/oss/dormant-col", rulesFile: "personal/rules.local.md",
    }));
    writeText(dormantColGlobal, "rules.local.md", "# Dormant colliding global\n");
    const r50DormantCol = inspectSetup(s50DormantCol.dir, {
      externalDir: dormantColExt, targetRef: "v0.1.0", env: { OFIDD_HOME: dormantColGlobal }, homeDir: overlayFakeHome,
    });
    assert.equal(r50DormantCol.activeMode, "in-repo");
    assert.equal(r50DormantCol.externalBindingDormant, true);
    assert.equal(r50DormantCol.state, "up-to-date");
    assert.equal(r50DormantCol.intact, true);
    assert.equal(r50DormantCol.globalRulesFile.status, "ok");
    assert.equal(r50DormantCol.external.rulesFile.targetState, "collision");

    // (6) Coincident --external-dir === OFIDD_HOME reads rules.local.md at most once across active external (normal + unsafe child), --in-repo promotion, and dormant binding
    const countOverlayReads = (targetFile, fn) => {
      const targetReal = fs.realpathSync(targetFile);
      let reads = 0;
      const origOpenSync = fs.openSync;
      const origReadFileSync = fs.readFileSync;
      const matches = (p) => {
        if (typeof p !== "string") return false;
        try {
          return fs.realpathSync(p) === targetReal;
        } catch {
          return path.resolve(p) === targetReal;
        }
      };
      fs.openSync = function wrappedOpenSync(p, ...rest) {
        if (matches(p)) reads += 1;
        return origOpenSync.call(this, p, ...rest);
      };
      fs.readFileSync = function wrappedReadFileSync(p, ...rest) {
        if (matches(p)) reads += 1;
        return origReadFileSync.call(this, p, ...rest);
      };
      try {
        return { result: fn(), reads };
      } finally {
        fs.openSync = origOpenSync;
        fs.readFileSync = origReadFileSync;
      }
    };
    const sharedOverlayFile = path.join(sharedExtRoot, "rules.local.md");
    // Active external normal
    const readActive = countOverlayReads(sharedOverlayFile, () =>
      inspectSetup(extRepo, { externalDir: sharedExtRoot, targetRef: "v0.1.0", env: { OFIDD_HOME: sharedExtRoot }, homeDir: overlayFakeHome }),
    );
    assert.equal(readActive.result.state, "up-to-date");
    assert.equal(readActive.reads, 1);
    // Active external with unrelated unsafe child (prep symlink)
    const prepSymPath = path.join(sharedExtRoot, "prep");
    fs.symlinkSync(persistentParent, prepSymPath);
    try {
      const readUnsafeChild = countOverlayReads(sharedOverlayFile, () =>
        inspectSetup(extRepo, { externalDir: sharedExtRoot, targetRef: "v0.1.0", env: { OFIDD_HOME: sharedExtRoot }, homeDir: overlayFakeHome }),
      );
      assert.equal(readUnsafeChild.result.state, "broken");
      assert.ok(readUnsafeChild.result.reasons.includes("unsafe_external_dir"));
      assert.equal(readUnsafeChild.result.globalRulesFile.status, "none");
      assert.equal(readUnsafeChild.reads, 1);
    } finally {
      fs.unlinkSync(prepSymPath);
    }
    // --in-repo promotion
    const readPromo = countOverlayReads(sharedOverlayFile, () =>
      inspectSetup(extRepo, { inRepo: true, externalDir: sharedExtRoot, targetRef: "v0.1.0", env: { OFIDD_HOME: sharedExtRoot }, homeDir: overlayFakeHome }),
    );
    assert.equal(readPromo.result.activeMode, "in-repo");
    assert.equal(readPromo.result.globalRulesFile.status, "ok");
    assert.equal(readPromo.result.external.localRulesFile.status, "ok");
    assert.equal(readPromo.reads, 1);
    // Dormant external binding
    const dormantSharedExt = path.join(persistentParent, "dormant-shared-ext");
    writeText(dormantSharedExt, "config.json", JSON.stringify({
      version: 1, ref: "v0.1.0", repoId: "github.com/oss/dormant-col",
    }));
    writeText(dormantSharedExt, "rules.local.md", "# Dormant coincident overlay\n");
    const readDormant = countOverlayReads(path.join(dormantSharedExt, "rules.local.md"), () =>
      inspectSetup(s50DormantCol.dir, { externalDir: dormantSharedExt, targetRef: "v0.1.0", env: { OFIDD_HOME: dormantSharedExt }, homeDir: overlayFakeHome }),
    );
    assert.equal(readDormant.result.activeMode, "in-repo");
    assert.equal(readDormant.result.externalBindingDormant, true);
    assert.equal(readDormant.result.state, "up-to-date");
    assert.equal(readDormant.result.globalRulesFile.status, "ok");
    assert.equal(readDormant.result.external.localRulesFile.status, "ok");
    assert.equal(readDormant.reads, 1);

    // 50k. Round-3 hardening regressions: malformed OFIDD_HOME without --external-dir, effective/worktree core.ignorecase, external FS-identity collisions, coincident case-aliased symlink projection, and single-read cross-layer collision
    // (1) Malformed OFIDD_HOME='~/' without --external-dir returns structured broken (invalid_external_root) in --in-repo, implicit in-repo, --external, and multi-remote repos instead of throwing
    const r50BadHomeInRepo = inspectSetup(s50.dir, { inRepo: true, targetRef: "v0.1.0", env: { OFIDD_HOME: "~/" }, homeDir: overlayFakeHome });
    assert.equal(r50BadHomeInRepo.activeMode, "in-repo");
    assert.equal(r50BadHomeInRepo.state, "broken");
    assert.ok(r50BadHomeInRepo.reasons.includes("unsafe_global_rules_file"));
    assert.equal(r50BadHomeInRepo.globalRulesFile.targetState, "invalid_external_root");
    const r50BadHomeImplicit = inspectSetup(s50.dir, { targetRef: "v0.1.0", env: { OFIDD_HOME: "~/" }, homeDir: overlayFakeHome });
    assert.equal(r50BadHomeImplicit.state, "broken");
    assert.equal(r50BadHomeImplicit.globalRulesFile.targetState, "invalid_external_root");
    const r50BadHomeExt = inspectSetup(extRepo, { external: true, targetRef: "v0.1.0", env: { OFIDD_HOME: "~/" }, homeDir: overlayFakeHome });
    assert.equal(r50BadHomeExt.activeMode, "external");
    assert.equal(r50BadHomeExt.state, "broken");
    assert.ok(r50BadHomeExt.reasons.includes("unsafe_global_rules_file"));
    assert.equal(r50BadHomeExt.globalRulesFile.targetState, "invalid_external_root");
    const r50BadHomeMultiRemote = inspectSetup(forkRepo, { inRepo: true, targetRef: "v0.1.0", env: { OFIDD_HOME: "~/" }, homeDir: overlayFakeHome });
    assert.equal(r50BadHomeMultiRemote.activeMode, "in-repo");
    assert.equal(r50BadHomeMultiRemote.state, "broken");
    assert.equal(r50BadHomeMultiRemote.globalRulesFile.targetState, "invalid_external_root");
    const cliBadHome = JSON.parse(execFileSync(
      "node",
      ["skills/ofidd/scripts/inspect-setup.mjs", "--repo", s50.dir, "--in-repo", "--target-ref", "v0.1.0"],
      { encoding: "utf8", env: { ...process.env, OFIDD_HOME: "~/" } },
    ));
    assert.equal(cliBadHome.state, "broken");
    assert.equal(cliBadHome.globalRulesFile.targetState, "invalid_external_root");

    // (2) Worktree/inherited core.ignorecase=yes (with local unset) still catches tracked .OFIDD/rules.local.md
    const s50InheritedCase = seedIntact("s50-inherited-case", "github");
    gitRun(s50InheritedCase.dir, ["init", "-q", "-b", "main"]);
    gitRun(s50InheritedCase.dir, ["config", "extensions.worktreeConfig", "true"]);
    try { gitRun(s50InheritedCase.dir, ["config", "--local", "--unset", "core.ignorecase"]); } catch {}
    gitRun(s50InheritedCase.dir, ["config", "--worktree", "core.ignorecase", "yes"]);
    gitRun(s50InheritedCase.dir, ["add", "."]);
    gitRun(s50InheritedCase.dir, ["commit", "-q", "-m", "init"]);
    writeText(s50InheritedCase.dir, ".ofidd/rules.local.md", "# Inherited case variant\n");
    const inhBlob = gitRun(s50InheritedCase.dir, ["hash-object", "-w", ".ofidd/rules.local.md"]).trim();
    gitRun(s50InheritedCase.dir, ["update-index", "--add", "--cacheinfo", `100644,${inhBlob},.OFIDD/rules.local.md`]);
    const r50Inherited = inspectSetup(s50InheritedCase.dir, { targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
    assert.equal(r50Inherited.state, "broken");
    assert.ok(r50Inherited.reasons.includes("unsafe_local_rules_file"));
    assert.equal(r50Inherited.localRulesFile.targetState, "tracked");

    // (3) External FS-identity collision independence from target repo core.ignorecase
    if (hostIsCaseSensitive) {
      const csExtDir = path.join(persistentParent, "cs-ext-distinct");
      const csExtRepo = initGitRepo("s50-cs-ext-repo", "https://gitlab.com/team-a/shared/cs-ext.git");
      gitRun(csExtRepo, ["config", "core.ignorecase", "yes"]);
      writeText(csExtDir, "config.json", JSON.stringify({
        version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/cs-ext", rulesFile: "Rules.local.md",
      }));
      writeText(csExtDir, "Rules.local.md", "# Distinct uppercase repo rules\n");
      writeText(csExtDir, "rules.local.md", "# Distinct lowercase local overlay\n");
      const r50CsExt = inspectSetup(csExtRepo, { externalDir: csExtDir, targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
      assert.equal(r50CsExt.state, "up-to-date");
      assert.deepEqual(r50CsExt.rulesFile, { path: "Rules.local.md", source: "config", status: "ok" });
      assert.deepEqual(r50CsExt.localRulesFile, { path: "rules.local.md", source: "auto", status: "ok" });
    } else {
      const ciExtDir = path.join(persistentParent, "ci-ext-collide");
      const ciExtRepo = initGitRepo("s50-ci-ext-repo", "https://gitlab.com/team-a/shared/ci-ext.git");
      gitRun(ciExtRepo, ["config", "core.ignorecase", "false"]);
      writeText(ciExtDir, "config.json", JSON.stringify({
        version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/ci-ext", rulesFile: "Rules.local.md",
      }));
      writeText(ciExtDir, "Rules.local.md", "# Same physical file on case-insensitive FS\n");
      const r50CiExt = inspectSetup(ciExtRepo, { externalDir: ciExtDir, targetRef: "v0.1.0", env: overlayEnv, homeDir: overlayFakeHome });
      assert.equal(r50CiExt.state, "broken");
      assert.equal(r50CiExt.rulesFile.targetState, "collision");
      assert.equal(r50CiExt.localRulesFile.targetState, "collision");
    }

    // (4) Coincident case-aliased root with symlinked rules.local.md projects symlinkPath cleanly as "rules.local.md" (never ../<ALIAS>/rules.local.md)
    const symCoincDir = path.join(persistentParent, "coinc-sym-leaf");
    writeText(symCoincDir, "config.json", JSON.stringify({
      version: 1, ref: "v0.1.0", repoId: "gitlab.com/team-a/shared/api",
    }));
    fs.symlinkSync(secretFile, path.join(symCoincDir, "rules.local.md"));
    const symCoincAlias = hostIsCaseSensitive ? symCoincDir : path.join(persistentParent, "COINC-SYM-LEAF");
    const r50SymLeafPromo = inspectSetup(extRepo, {
      inRepo: true, externalDir: symCoincDir, targetRef: "v0.1.0", env: { OFIDD_HOME: symCoincAlias }, homeDir: overlayFakeHome,
    });
    assert.equal(r50SymLeafPromo.external.localRulesFile.status, "unsafe");
    assert.equal(r50SymLeafPromo.external.localRulesFile.targetState, "symlink");
    assert.equal(r50SymLeafPromo.external.localRulesFile.symlinkPath, "rules.local.md");

    // (5) Cross-layer collision (OFIDD_HOME=<ext>/personal, rulesFile=personal/rules.local.md) reads colliding file at most once across active external, promotion, and dormant paths
    const crossFile = path.join(crossGlobalHome, "rules.local.md");
    const r50CrossActiveReads = countOverlayReads(crossFile, () =>
      inspectSetup(extRepo, { externalDir: crossExtDir, targetRef: "v0.1.0", env: { OFIDD_HOME: crossGlobalHome }, homeDir: overlayFakeHome }),
    );
    assert.equal(r50CrossActiveReads.result.state, "broken");
    assert.equal(r50CrossActiveReads.result.globalRulesFile.targetState, "collision");
    assert.equal(r50CrossActiveReads.result.rulesFile.targetState, "collision");
    assert.equal(r50CrossActiveReads.reads, 1);
    const r50CrossPromoReads = countOverlayReads(crossFile, () =>
      inspectSetup(extRepo, { inRepo: true, externalDir: crossExtDir, targetRef: "v0.1.0", env: { OFIDD_HOME: crossGlobalHome }, homeDir: overlayFakeHome }),
    );
    assert.equal(r50CrossPromoReads.result.external.rulesFile.targetState, "collision");
    assert.equal(r50CrossPromoReads.result.globalRulesFile.status, "ok");
    assert.equal(r50CrossPromoReads.reads, 1);
    const r50CrossDormantReads = countOverlayReads(path.join(dormantColGlobal, "rules.local.md"), () =>
      inspectSetup(s50DormantCol.dir, { externalDir: dormantColExt, targetRef: "v0.1.0", env: { OFIDD_HOME: dormantColGlobal }, homeDir: overlayFakeHome }),
    );
    assert.equal(r50CrossDormantReads.result.state, "up-to-date");
    assert.equal(r50CrossDormantReads.result.external.rulesFile.targetState, "collision");
    assert.equal(r50CrossDormantReads.reads, 1);

    // 51. Broken .git gitfiles and corrupt .git/ directories fail closed without downgrading to non-Git mode (#82)
    // 51a. Genuine non-Git directory remains clean under non-C locale and bogus ambient GIT_DIR
    const plainNonGit51 = makeCase("s51-plain-nongit");
    const localeEnv = { ...extEnv, LC_ALL: "zh_CN.UTF-8", LANG: "de_DE.UTF-8", GIT_DIR: "/nonexistent-ambient-git-dir" };
    const r51PlainInRepo = inspectSetup(plainNonGit51, { targetRef: "v0.1.0", env: localeEnv, homeDir: fakeHome });
    assert.equal(r51PlainInRepo.state, "uninitialized");
    assert.equal(r51PlainInRepo.gitError, null);
    const r51PlainExt = inspectSetup(plainNonGit51, { external: true, targetRef: "v0.1.0", env: localeEnv, homeDir: fakeHome });
    assert.equal(r51PlainExt.state, "uninitialized");
    assert.equal(r51PlainExt.gitError, null);
    assert.equal(r51PlainExt.external.repoId, `local:${fs.realpathSync(plainNonGit51).replace(/\\/g, "/")}`);

    // 51b. Stale/dangling .git gitfile (moved/deleted parent worktree) + nested subdirectory fail closed in both modes + runRollbackCheck
    const staleWt50 = makeCase("s50-stale-wt");
    const staleWtSub50 = path.join(staleWt50, "src/nested");
    fs.mkdirSync(staleWtSub50, { recursive: true });
    writeText(staleWt50, ".git", `gitdir: ${path.join(tmpRoot, "deleted-main/.git/worktrees/stale-wt")}\n`);
    for (const target of [staleWt50, staleWtSub50]) {
      const rIn = inspectSetup(target, { targetRef: "v0.1.0", env: localeEnv, homeDir: fakeHome });
      assert.equal(rIn.state, "broken");
      assert.ok(rIn.reasons.includes("broken_git_repo"));
      assert.ok(/git rev-parse|not a git repository/i.test(rIn.gitError ?? ""));
      const rExt = inspectSetup(target, { external: true, targetRef: "v0.1.0", env: localeEnv, homeDir: fakeHome });
      assert.equal(rExt.activeMode, "external");
      assert.equal(rExt.state, "broken");
      assert.ok(rExt.reasons.includes("broken_git_repo"));
      assert.ok(/git rev-parse|not a git repository/i.test(rExt.gitError ?? ""));
    }
    await assert.rejects(
      () => runRollbackCheck(staleWt50, { external: true, files: ["README.md"], env: extEnv, homeDir: fakeHome }),
      /broken_git_repo/,
    );
    await assert.rejects(
      () => runRollbackCheck(staleWt50, { files: ["README.md"], env: extEnv, homeDir: fakeHome }),
      /broken_git_repo/,
    );

    // 51c. Malformed .git gitfile fails closed
    const malformedGit50 = makeCase("s50-malformed-gitfile");
    writeText(malformedGit50, ".git", "not-a-valid-gitfile\n");
    const r50Malformed = inspectSetup(malformedGit50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50Malformed.state, "broken");
    assert.ok(r50Malformed.reasons.includes("broken_git_repo"));
    assert.ok(/git rev-parse|gitfile/i.test(r50Malformed.gitError ?? ""));

    // 51d. Corrupt/empty .git/ directory (missing HEAD) + nested subdirectory fail closed in both modes
    const emptyGit50 = makeCase("s50-empty-git-dir");
    const emptyGitSub50 = path.join(emptyGit50, "pkg/app");
    fs.mkdirSync(path.join(emptyGit50, ".git"), { recursive: true });
    fs.mkdirSync(emptyGitSub50, { recursive: true });
    for (const target of [emptyGit50, emptyGitSub50]) {
      for (const external of [false, true]) {
        const r = inspectSetup(target, { external, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
        assert.equal(r.state, "broken");
        assert.ok(r.reasons.includes("broken_git_repo"));
        assert.ok(/Corrupt or unreadable Git metadata/i.test(r.gitError ?? ""));
      }
    }

    // 51e. Corrupt .git/ with invalid HEAD fails closed, and intact in-repo setup with broken .git (even without rules.md) fails closed
    const corruptHead50 = makeCase("s50-corrupt-head");
    fs.mkdirSync(path.join(corruptHead50, ".git/objects"), { recursive: true });
    fs.mkdirSync(path.join(corruptHead50, ".git/refs"), { recursive: true });
    writeText(corruptHead50, ".git/HEAD", "garbage\n");
    const r50CorruptHead = inspectSetup(corruptHead50, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50CorruptHead.state, "broken");
    assert.ok(r50CorruptHead.reasons.includes("broken_git_repo"));
    assert.ok(/Corrupt or unreadable Git metadata/i.test(r50CorruptHead.gitError ?? ""));
    const s50IntactBrokenGit = seedIntact("s50-intact-broken-git", "github");
    fs.mkdirSync(path.join(s50IntactBrokenGit.dir, ".git"), { recursive: true });
    const r50IntactBrokenGit = inspectSetup(s50IntactBrokenGit.dir, { targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50IntactBrokenGit.state, "broken");
    assert.equal(r50IntactBrokenGit.intact, false);
    assert.ok(r50IntactBrokenGit.reasons.includes("broken_git_repo"));

    // 51f. Dangling symlink .git fails closed on POSIX
    if (process.platform !== "win32") {
      const symGit50 = makeCase("s50-dangling-sym-git");
      fs.symlinkSync(path.join(tmpRoot, "missing-git-target-50"), path.join(symGit50, ".git"));
      const r50SymGit = inspectSetup(symGit50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(r50SymGit.state, "broken");
      assert.ok(r50SymGit.reasons.includes("broken_git_repo"));
      assert.ok(/Corrupt or unreadable Git metadata/i.test(r50SymGit.gitError ?? ""));
    }

    // 51g. Broken .git/ or dangling .git symlink nested inside a VALID enclosing Git repository (incl. trailing-space repo name) fails closed instead of inheriting parent repo
    const outerValid50 = initGitRepo("s50-outer-valid", "https://github.com/oss/outer-valid.git");
    const validSub50 = path.join(outerValid50, "packages/app");
    fs.mkdirSync(validSub50, { recursive: true });
    const r50ValidSub = inspectSetup(validSub50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50ValidSub.state, "uninitialized");
    assert.equal(r50ValidSub.gitError, null);
    assert.equal(r50ValidSub.external.repoId, "github.com/oss/outer-valid");
    const nestedEmpty50 = path.join(outerValid50, "nested-empty-git");
    const nestedEmptySub50 = path.join(nestedEmpty50, "src");
    fs.mkdirSync(path.join(nestedEmpty50, ".git"), { recursive: true });
    fs.mkdirSync(nestedEmptySub50, { recursive: true });
    for (const target of [nestedEmpty50, nestedEmptySub50]) {
      const r = inspectSetup(target, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(r.state, "broken");
      assert.ok(r.reasons.includes("broken_git_repo"));
      assert.ok(/skipped during Git discovery in favor of parent repository/i.test(r.gitError ?? ""));
    }
    if (process.platform !== "win32") {
      const nestedSym50 = path.join(outerValid50, "nested-dangling-sym");
      fs.mkdirSync(nestedSym50, { recursive: true });
      fs.symlinkSync(path.join(tmpRoot, "missing-nested-target"), path.join(nestedSym50, ".git"));
      const rNestedSym = inspectSetup(nestedSym50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(rNestedSym.state, "broken");
      assert.ok(rNestedSym.reasons.includes("broken_git_repo"));
      assert.ok(/skipped during Git discovery in favor of parent repository/i.test(rNestedSym.gitError ?? ""));

      const outerSpace50 = initGitRepo("s50-outer-space ", "https://github.com/oss/outer-space.git");
      const spaceNested50 = path.join(outerSpace50, "nested-empty");
      fs.mkdirSync(path.join(spaceNested50, ".git"), { recursive: true });
      const rSpaceNested = inspectSetup(spaceNested50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(rSpaceNested.state, "broken");
      assert.ok(rSpaceNested.reasons.includes("broken_git_repo"));
      assert.ok(/skipped during Git discovery in favor of parent repository/i.test(rSpaceNested.gitError ?? ""));
    }

    // 51h. Sibling bare p/.git + empty p/sub/.git fails closed, child core.worktree with corrupt .git fails closed, intact ancestor core.worktree (incl. trailing-space separate gitdir) stays valid, and corrupt bare repo fails closed
    const bareParent50 = makeCase("s50-bare-parent");
    const bareDotGit50 = path.join(bareParent50, ".git");
    fs.mkdirSync(bareDotGit50, { recursive: true });
    gitRun(bareDotGit50, ["init", "-q", "--bare"]);
    const bareSubBroken50 = path.join(bareParent50, "sub");
    fs.mkdirSync(path.join(bareSubBroken50, ".git"), { recursive: true });
    const r50BareSubBroken = inspectSetup(bareSubBroken50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50BareSubBroken.state, "broken");
    assert.ok(r50BareSubBroken.reasons.includes("broken_git_repo"));
    const wtChildParent50 = makeCase("s50-core-wt-child");
    const wtChildDir50 = path.join(wtChildParent50, "work");
    fs.mkdirSync(wtChildDir50, { recursive: true });
    gitRun(wtChildParent50, ["init", "-q", "-b", "main"]);
    gitRun(wtChildParent50, ["config", "core.worktree", "../work"]);
    const r50CoreWtChildClean = inspectSetup(wtChildDir50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50CoreWtChildClean.state, "uninitialized");
    assert.equal(r50CoreWtChildClean.gitError, null);
    fs.mkdirSync(path.join(wtChildDir50, ".git"), { recursive: true });
    const r50CoreWtChildCorrupt = inspectSetup(wtChildDir50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50CoreWtChildCorrupt.state, "broken");
    assert.ok(r50CoreWtChildCorrupt.reasons.includes("broken_git_repo"));
    const wtAncBase50 = makeCase("s50-core-wt-anc");
    const wtAncStore50 = path.join(wtAncBase50, "nested", "store");
    fs.mkdirSync(wtAncStore50, { recursive: true });
    gitRun(wtAncStore50, ["init", "-q", "-b", "main"]);
    gitRun(wtAncStore50, ["config", "core.worktree", "../.."]);
    const r50CoreWtAnc = inspectSetup(wtAncStore50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50CoreWtAnc.state, "uninitialized");
    assert.equal(r50CoreWtAnc.gitError, null);
    if (process.platform !== "win32") {
      const sepSpaceBase50 = makeCase("s50-sep-gitdir-space");
      const sepSpaceStore50 = path.join(sepSpaceBase50, "nested", "work");
      const sepSpaceGitDir50 = path.join(sepSpaceBase50, "gitdir ");
      fs.mkdirSync(sepSpaceStore50, { recursive: true });
      gitRun(sepSpaceStore50, ["init", "-q", "-b", "main", `--separate-git-dir=${sepSpaceGitDir50}`]);
      gitRun(sepSpaceStore50, ["config", "core.worktree", "../.."]);
      const r50SepSpace = inspectSetup(sepSpaceStore50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(r50SepSpace.state, "uninitialized");
      assert.equal(r50SepSpace.gitError, null);

      // Leading-space relative gitfile target, symlink+.. relative gitfile target, and valid symlink-to-gitfile stay valid
      const leadBase50 = makeCase("s50-lead-space-gitfile");
      const leadMeta50 = path.join(leadBase50, " meta");
      gitRun(leadBase50, ["init", "-q", "-b", "main", `--separate-git-dir=${leadMeta50}`]);
      writeText(leadBase50, ".git", "gitdir:  meta\n");
      const r50LeadGitfile = inspectSetup(leadBase50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(r50LeadGitfile.state, "uninitialized");
      assert.equal(r50LeadGitfile.gitError, null);

      const slinkBase50 = makeCase("s50-symlink-parent-gitfile");
      const slinkDeepSub50 = path.join(slinkBase50, "deep", "actual", "sub");
      const slinkMeta50 = path.join(slinkBase50, "deep", "actual", "meta.git");
      const slinkWork50 = path.join(slinkBase50, "work");
      fs.mkdirSync(slinkDeepSub50, { recursive: true });
      fs.mkdirSync(slinkWork50, { recursive: true });
      gitRun(slinkWork50, ["init", "-q", "-b", "main", `--separate-git-dir=${slinkMeta50}`]);
      fs.symlinkSync(slinkDeepSub50, path.join(slinkWork50, "link"));
      writeText(slinkWork50, ".git", "gitdir: link/../meta.git\n");
      const r50SlinkGitfile = inspectSetup(slinkWork50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(r50SlinkGitfile.state, "uninitialized");
      assert.equal(r50SlinkGitfile.gitError, null);

      const symGfWork50 = makeCase("s50-sym-to-gitfile");
      const symGfMeta50 = path.join(tmpRoot, "s50-sym-to-gitfile-meta");
      gitRun(symGfWork50, ["init", "-q", "-b", "main", `--separate-git-dir=${symGfMeta50}`]);
      const externalGf50 = path.join(tmpRoot, "s50-external-gitfile");
      fs.renameSync(path.join(symGfWork50, ".git"), externalGf50);
      fs.symlinkSync(externalGf50, path.join(symGfWork50, ".git"));
      const r50SymToGf = inspectSetup(symGfWork50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
      assert.equal(r50SymToGf.state, "uninitialized");
      assert.equal(r50SymToGf.gitError, null);
    }
    const corruptBare50 = makeCase("s50-corrupt-bare");
    fs.mkdirSync(path.join(corruptBare50, "objects"), { recursive: true });
    fs.mkdirSync(path.join(corruptBare50, "refs"), { recursive: true });
    writeText(corruptBare50, "HEAD", "garbage\n");
    const r50CorruptBare = inspectSetup(corruptBare50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50CorruptBare.state, "broken");
    assert.ok(r50CorruptBare.reasons.includes("broken_git_repo"));

    // 51i. Broken Git returns unresolved identity (repoId=null, no bogus local:<path> binding probe or missing-config claim), preserves explicit --external-dir sandboxBlocked precedence, and emits git_exclude_scan_incomplete in scanFootprintLeaks
    const staleLocalKey = deriveRepoKey(`local:${fs.realpathSync(staleWt50).replace(/\\/g, "/")}`);
    const bogusLocalExtDir = path.join(ofiddHome, "projects", staleLocalKey);
    writeText(bogusLocalExtDir, "config.json", JSON.stringify({
      version: 1, ref: "v0.1.0", repoId: `local:${fs.realpathSync(staleWt50).replace(/\\/g, "/")}`,
    }));
    assert.equal(detectRepoIdentity(staleWt50).repoId, null);
    const r50NoFallback = inspectSetup(staleWt50, { external: true, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome });
    assert.equal(r50NoFallback.state, "broken");
    assert.ok(r50NoFallback.reasons.includes("broken_git_repo"));
    assert.equal(r50NoFallback.external.repoId, null);
    assert.equal(r50NoFallback.external.repoKey, null);
    assert.equal(r50NoFallback.external.externalDir, null);
    assert.equal(r50NoFallback.config.external.status, "uninspected");
    assert.ok(r50NoFallback.footprintLeaks.some(l => l.kind === "git_exclude_scan_incomplete"));
    writeText(corruptHead50, ".git/info/exclude", ".ofidd/\n");
    assert.ok(scanFootprintLeaks(corruptHead50).some(l => l.kind === "git_exclude_scan_incomplete"));
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const blockedHome50 = path.join(persistentParent, "blocked-home-50");
      fs.mkdirSync(blockedHome50, { recursive: true });
      fs.chmodSync(blockedHome50, 0o000);
      try {
        // Unresolved OFIDD_HOME must not create a sandboxBlocked contradiction
        const r50BlockedHome = inspectSetup(staleWt50, { external: true, targetRef: "v0.1.0", env: { OFIDD_HOME: blockedHome50 }, homeDir: fakeHome });
        assert.equal(r50BlockedHome.state, "broken");
        assert.equal(r50BlockedHome.sandboxBlocked, false);
        assert.equal(r50BlockedHome.external.safety.sandboxBlocked, false);
        // Explicit --external-dir beneath chmod 000 parent preserves sandboxBlocked -> blocked precedence
        const r50ExplicitBlocked = inspectSetup(emptyGit50, {
          externalDir: path.join(blockedHome50, "explicit-ext"), targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome,
        });
        assert.equal(r50ExplicitBlocked.state, "blocked");
        assert.equal(r50ExplicitBlocked.sandboxBlocked, true);
        assert.equal(r50ExplicitBlocked.external.safety.sandboxBlocked, true);
        assert.ok(r50ExplicitBlocked.reasons.includes("sandbox_read_blocked"));
        // Explicit --external-dir itself chmod 000 or 0444 (missing +x) also preserves blocked precedence
        const r50ExplicitDirSelfBlocked = inspectSetup(emptyGit50, {
          externalDir: blockedHome50, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome,
        });
        assert.equal(r50ExplicitDirSelfBlocked.state, "blocked");
        assert.equal(r50ExplicitDirSelfBlocked.sandboxBlocked, true);
        assert.equal(r50ExplicitDirSelfBlocked.external.safety.sandboxBlocked, true);
        assert.ok(r50ExplicitDirSelfBlocked.reasons.includes("sandbox_read_blocked"));
        fs.chmodSync(blockedHome50, 0o444);
        const r50ExplicitDirNoExec = inspectSetup(emptyGit50, {
          externalDir: blockedHome50, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome,
        });
        assert.equal(r50ExplicitDirNoExec.state, "blocked");
        assert.equal(r50ExplicitDirNoExec.sandboxBlocked, true);
        assert.equal(r50ExplicitDirNoExec.external.safety.sandboxBlocked, true);
        assert.ok(r50ExplicitDirNoExec.reasons.includes("sandbox_read_blocked"));
        // Readable explicit --external-dir containing chmod 000 config.json also preserves blocked precedence
        const lockedCfgDir50 = path.join(persistentParent, "locked-cfg-ext-50");
        const lockedCfgFile50 = path.join(lockedCfgDir50, "config.json");
        writeText(lockedCfgDir50, "config.json", '{"version":1,"ref":"v0.1.0","repoId":"github.com/oss/x"}\n');
        fs.chmodSync(lockedCfgFile50, 0o000);
        try {
          const r50LockedCfg = inspectSetup(staleWt50, {
            externalDir: lockedCfgDir50, targetRef: "v0.1.0", env: extEnv, homeDir: fakeHome,
          });
          assert.equal(r50LockedCfg.state, "blocked");
          assert.equal(r50LockedCfg.sandboxBlocked, true);
          assert.equal(r50LockedCfg.external.safety.sandboxBlocked, true);
          assert.ok(r50LockedCfg.reasons.includes("sandbox_read_blocked"));
        } finally {
          fs.chmodSync(lockedCfgFile50, 0o600);
        }
      } finally {
        fs.chmodSync(blockedHome50, 0o700);
      }
    }

    // 51j. Caller env.PATH threaded consistently (incl. HEAD checks & missing git ENOENT) + child Git env sanitization asserted directly
    const r50NoGitPlain = inspectSetup(plainNonGit51, { targetRef: "v0.1.0", env: { ...extEnv, PATH: "" }, homeDir: fakeHome });
    assert.equal(r50NoGitPlain.state, "uninitialized");
    assert.equal(r50NoGitPlain.gitError, null);
    const r50NoGitRepo = inspectSetup(outerValid50, { external: true, targetRef: "v0.1.0", env: { ...extEnv, PATH: "" }, homeDir: fakeHome });
    assert.equal(r50NoGitRepo.state, "broken");
    assert.ok(r50NoGitRepo.reasons.includes("broken_git_repo"));
    const savedPath50 = process.env.PATH;
    const s50HeadPath = seedIntact("s50-head-path", "github");
    gitRun(s50HeadPath.dir, ["init", "-q", "-b", "main"]);
    gitRun(s50HeadPath.dir, ["add", "."]);
    gitRun(s50HeadPath.dir, ["commit", "-q", "-m", "init"]);
    const s50HeadSub = path.join(s50HeadPath.dir, "sub");
    fs.mkdirSync(s50HeadSub, { recursive: true });
    const s50TplRepo = initGitRepo("s50-tpl-caller-path", "https://github.com/oss/s50-tpl-path.git");
    writeText(s50TplRepo, ".github/pull_request_template.md", "# Upstream PR template mentioning OFIDD\n");
    gitRun(s50TplRepo, ["add", ".github/pull_request_template.md"]);
    gitRun(s50TplRepo, ["commit", "-q", "-m", "upstream pr template"]);
    process.env.PATH = path.join(tmpRoot, "nonexistent-bin-dir");
    try {
      const r50CallerPath = inspectSetup(s50HeadSub, {
        external: true, targetRef: "v0.1.0", env: { ...extEnv, PATH: savedPath50 }, homeDir: fakeHome,
      });
      assert.equal(r50CallerPath.activeMode, "in-repo");
      assert.equal(r50CallerPath.state, "broken");
      assert.ok(r50CallerPath.priorEvidence.includes("HEAD:.ofidd/config.json"));
      const r50TplCallerPath = inspectSetup(s50TplRepo, {
        external: true, targetRef: "v0.1.0", env: { ...extEnv, PATH: savedPath50 }, homeDir: fakeHome,
      });
      assert.equal(r50TplCallerPath.activeMode, "external");
      assert.deepEqual(r50TplCallerPath.footprintLeaks, []);
    } finally {
      process.env.PATH = savedPath50;
    }
    if (process.platform !== "win32") {
      const shimDir50 = path.join(tmpRoot, "git-env-shim");
      const shimLog50 = path.join(tmpRoot, "git-env-shim.json");
      fs.mkdirSync(shimDir50, { recursive: true });
      const shimScript50 = path.join(shimDir50, "git");
      fs.writeFileSync(
        shimScript50,
        `#!/bin/sh\nprintf '{"LC_ALL":"%s","LANG":"%s","GIT_OPTIONAL_LOCKS":"%s","GIT_DIR":"%s"}\\n' "$LC_ALL" "$LANG" "$GIT_OPTIONAL_LOCKS" "$GIT_DIR" > "${shimLog50}"\nexit 128\n`,
        { mode: 0o755 },
      );
      inspectSetup(plainNonGit51, {
        targetRef: "v0.1.0",
        env: { ...extEnv, PATH: shimDir50, LC_ALL: "fr_FR.UTF-8", LANG: "de_DE.UTF-8", GIT_DIR: "/leaked-git-dir" },
        homeDir: fakeHome,
      });
      const capturedEnv = JSON.parse(fs.readFileSync(shimLog50, "utf8"));
      assert.equal(capturedEnv.LC_ALL, "C");
      assert.equal(capturedEnv.LANG, "C");
      assert.equal(capturedEnv.GIT_OPTIONAL_LOCKS, "0");
      assert.equal(capturedEnv.GIT_DIR, "");

      // Nonexistent --git-dir returned when inside-work-tree=false fails closed instead of clean non-Git
      const badDirShim50 = path.join(tmpRoot, "git-bad-dir-shim");
      fs.mkdirSync(badDirShim50, { recursive: true });
      fs.writeFileSync(
        path.join(badDirShim50, "git"),
        `#!/bin/sh\nfor arg in "$@"; do\n  case "$arg" in\n    --is-inside-work-tree) echo "false"; exit 0 ;;\n    --is-bare-repository) echo "true"; exit 0 ;;\n    --git-dir) echo "${path.join(tmpRoot, "missing-git-dir-50")}"; exit 0 ;;\n  esac\ndone\nexit 1\n`,
        { mode: 0o755 },
      );
      const r50BadGitDir = inspectSetup(plainNonGit51, {
        external: true, targetRef: "v0.1.0", env: { ...extEnv, PATH: badDirShim50 }, homeDir: fakeHome,
      });
      assert.equal(r50BadGitDir.state, "broken");
      assert.ok(r50BadGitDir.reasons.includes("broken_git_repo"));
      assert.ok(/missing or unreadable/i.test(r50BadGitDir.gitError ?? ""));
    }
  } finally {
    fs.rmSync(persistentParent, { recursive: true, force: true });
  }
}

// Each suite owns its temporary tree and process environment. Wait for both
// before reporting success, including any failure in the external worker.
try {
  if (isMainThread) {
    const liveConfig = await verifySchemas();
    const external = new Worker(new URL(import.meta.url), { workerData: { liveConfig } });
    const [[status]] = await settleChecks([once(external, "exit"), verifyInRepo()]);
    assert.equal(status, 0, "external setup verification failed");
    console.log("schemas=4 validator=ajv-2020 live_manifest_valid=true schema_self_tests=ok inspect_setup_tests=ok rollback_check_tests=ok");
  } else {
    await verifyExternal(workerData.liveConfig);
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
