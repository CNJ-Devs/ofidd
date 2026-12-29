#!/usr/bin/env ruby
# frozen_string_literal: true

require "json"
require "yaml"

Dir.chdir(File.expand_path("..", __dir__))

def assert(condition, message)
  return if condition

  warn(message)
  exit 1
end

ymls = (
  Dir.glob(".github/ISSUE_TEMPLATE/*.yml") +
  Dir.glob("skills/ofidd/assets/templates/*.yml") +
  Dir.glob(".github/workflows/*.yml")
).uniq.sort
assert(!ymls.empty?, "No YAML files matched")
ymls.each { |f| YAML.safe_load(File.read(f)) }

skill_files = Dir.glob("skills/*/SKILL.md").sort
assert(!skill_files.empty?, "No SKILL.md files matched")
assert(skill_files.include?("skills/ofidd/SKILL.md"), "Missing core skills/ofidd/SKILL.md")
desc_lens = skill_files.map do |sf|
  dir_name = File.basename(File.dirname(sf))
  assert(
    dir_name == "ofidd" || dir_name.match?(/\Aofidd-[a-z0-9-]+\z/),
    "#{sf}: invalid skill directory name #{dir_name.inspect}"
  )
  fm = YAML.safe_load(File.read(sf).split(/^---\s*$/)[1])
  assert(fm.is_a?(Hash), "#{sf}: invalid frontmatter")
  assert(fm["name"] == dir_name, "#{sf}: name #{fm["name"].inspect} != dir #{dir_name.inspect}")
  desc = fm["description"]
  assert(desc.is_a?(String) && !desc.strip.empty?, "#{sf}: missing description")
  assert(desc.length <= 1024, "#{sf}: description exceeds 1024 chars (#{desc.length})")
  "#{dir_name}=#{desc.length}"
end

labels = YAML.safe_load(File.read("skills/ofidd/assets/templates/labels.yml"))
assert(labels.is_a?(Array) && !labels.empty?, "labels.yml must be a non-empty list")
seen = {}
labels.each do |l|
  assert(l.is_a?(Hash), "Invalid label entry: #{l.inspect}")
  name, color, ldesc = l["name"], l["color"], l["description"]
  assert(name.is_a?(String) && name.match?(/\A(type|status):[a-z]+\z/), "Invalid label name: #{name.inspect}")
  assert(!seen[name], "Duplicate label name: #{name}")
  seen[name] = true
  assert(color.is_a?(String) && color.match?(/\A[0-9A-Fa-f]{6}\z/), "Invalid label color for #{name}: #{color.inspect}")
  assert(ldesc.is_a?(String) && !ldesc.strip.empty? && ldesc.length <= 100, "Invalid label description for #{name}")
end

json_templates = Dir.glob("skills/ofidd/assets/templates/issue-templates/*.json").sort
assert(!json_templates.empty?, "No canonical JSON issue templates matched")
json_templates.each do |f|
  doc = JSON.parse(File.read(f))
  assert(doc.is_a?(Hash), "#{f}: root must be an object")
  assert(
    %w[id name description titlePrefix].all? { |k| doc[k].is_a?(String) && !doc[k].strip.empty? },
    "#{f}: missing id/name/description/titlePrefix"
  )
  assert(doc["id"] == File.basename(f, ".json"), "#{f}: id mismatch with filename")
  assert(doc["fields"].is_a?(Array) && !doc["fields"].empty?, "#{f}: missing fields array")
  tlabels = doc["labels"]
  assert(tlabels.is_a?(Array), "#{f}: labels must be an array")
  tlabels.each { |tl| assert(seen[tl], "#{f}: unknown label #{tl.inspect}") }
  assert(
    tlabels.count { |tl| tl.start_with?("type:") } == 1 && tlabels.count { |tl| tl.start_with?("status:") } == 1,
    "#{f}: must declare exactly 1 type:* and 1 status:* label"
  )
end

issue_templates = Dir.glob(".github/ISSUE_TEMPLATE/*.yml").sort
assert(!issue_templates.empty?, "No rendered GitHub issue templates matched")
issue_templates.each do |f|
  doc = YAML.safe_load(File.read(f))
  assert(doc.is_a?(Hash), "#{f}: root must be a mapping")
  assert(doc["name"].is_a?(String) && !doc["name"].strip.empty?, "#{f}: missing name")
  assert(doc["description"].is_a?(String) && !doc["description"].strip.empty?, "#{f}: missing description")
  assert(doc["body"].is_a?(Array) && !doc["body"].empty?, "#{f}: missing body list")
  tlabels = doc["labels"]
  assert(tlabels.is_a?(Array), "#{f}: labels must be a list")
  tlabels.each { |tl| assert(seen[tl], "#{f}: unknown label #{tl.inspect}") }
  assert(
    tlabels.count { |tl| tl.start_with?("type:") } == 1 && tlabels.count { |tl| tl.start_with?("status:") } == 1,
    "#{f}: must declare exactly 1 type:* and 1 status:* label"
  )
end

# Validate in-repo .trust-gates v2 config, .gitignore, and Option B1 workflow pin parity.
assert(File.directory?(".trust-gates") && !File.symlink?(".trust-gates"), ".trust-gates must be a non-symlink directory")
assert(!File.exist?("trust-gates.json") && !File.symlink?("trust-gates.json"), "Legacy root trust-gates.json must not coexist with .trust-gates/config.json")

tg_gi = ".trust-gates/.gitignore"
assert(File.file?(tg_gi) && !File.symlink?(tg_gi), "#{tg_gi} must be a regular non-symlink file")
tg_gi_raw = File.read(tg_gi)
assert(tg_gi_raw.end_with?("\n") && !tg_gi_raw.include?("\r"), "#{tg_gi} must use LF line endings with trailing LF")
tg_gi_lines = tg_gi_raw.chomp("\n").split("\n", -1)
assert(!tg_gi_lines.any? { |l| l.strip.empty? }, "#{tg_gi} must not contain blank lines")
tg_gi_rules = tg_gi_lines.reject { |l| l.start_with?("#") }
assert(tg_gi_rules == ["*.local.*", "runtime/"], "Unexpected #{tg_gi} rules: #{tg_gi_rules.inspect}")

tg_cfg_path = ".trust-gates/config.json"
assert(File.file?(tg_cfg_path) && !File.symlink?(tg_cfg_path), "#{tg_cfg_path} must be a regular non-symlink file")
tg = JSON.parse(File.read(tg_cfg_path))
assert(tg.is_a?(Hash), "#{tg_cfg_path}: root must be an object")
allowed_tg_keys = %w[$schema version ref receiptPath rulesFile gates]
assert((tg.keys - allowed_tg_keys).empty?, "#{tg_cfg_path}: unknown keys #{(tg.keys - allowed_tg_keys).inspect}")
assert(tg["version"].is_a?(Integer) && tg["version"] == 2, "#{tg_cfg_path}: version must be integer 2")
tg_ref = tg["ref"]
semver_re = /\A(?:refs\/tags\/)?v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z/
valid_tg_ref = tg_ref.is_a?(String) && (
  tg_ref.match?(/\A[0-9a-f]{40}(?:[0-9a-f]{24})?\z/) ||
  (!tg_ref.end_with?(".lock") && tg_ref.match?(semver_re))
)
assert(valid_tg_ref, "#{tg_cfg_path}: ref must be an immutable commit SHA or SemVer tag (got #{tg_ref.inspect})")

if tg.key?("$schema")
  schema_uri = tg["$schema"]
  assert(
    schema_uri.is_a?(String) && schema_uri.match?(/\A[^\s\u0000-\u001f\u007f\u0085\u2028\u2029]+\z/),
    "#{tg_cfg_path}: $schema must be a valid non-empty URI string"
  )
  if schema_uri.match?(%r{\Ahttps?://raw\.githubusercontent\.com/CNJ-Devs/trust-gates/}i)
    schema_ref = schema_uri[%r{\Ahttps://raw\.githubusercontent\.com/CNJ-Devs/trust-gates/(.+?)/skills/trust-gates/assets/templates/trust-gates\.schema\.json\z}i, 1]
    assert(
      !schema_ref.nil? && schema_ref == tg_ref,
      "#{tg_cfg_path}: $schema ref (#{schema_ref || "<invalid>"}) != ref (#{tg_ref})"
    )
  end
end

if tg.key?("receiptPath")
  rp = tg["receiptPath"]
  valid_rp = rp.nil? || (
    rp.is_a?(String) &&
    rp.match?(/\A[^\s\u0000-\u001f\u007f\u0085\u2028\u2029](?:[^\u0000-\u001f\u007f\u0085\u2028\u2029]*[^\s\u0000-\u001f\u007f\u0085\u2028\u2029])?\z/) &&
    !rp.match?(/\A~[\\\/]*\z/) &&
    !rp.match?(/[\\\/]\z/) &&
    !rp.match?(/(?:\A|[\\\/])\.{1,2}\z/)
  )
  assert(valid_rp, "#{tg_cfg_path}: invalid receiptPath (#{rp.inspect})")
end

if tg.key?("rulesFile")
  rf = tg["rulesFile"]
  valid_rf = rf.is_a?(String) &&
    rf.match?(/\A[^\/\\\s\u0000-\u001f\u007f\u0085\u2028\u2029](?:[^\\\u0000-\u001f\u007f\u0085\u2028\u2029]*[^\/\\\s\u0000-\u001f\u007f\u0085\u2028\u2029])?\z/) &&
    !rf.match?(/(?:\A|\/)\.\.?(?:\/|\z)/) &&
    !rf.match?(/(?:\A|\/)\.git\.*(?:\/|\z)/i) &&
    !rf.match?(/\A[A-Za-z]:/) &&
    !rf.include?("//") &&
    rf.match?(/[^\/]\.(?:md|markdown)\z/i)
  assert(valid_rf, "#{tg_cfg_path}: invalid rulesFile (#{rf.inspect})")
  assert(File.file?(rf) && !File.symlink?(rf), "#{tg_cfg_path}: rulesFile must exist as a regular non-symlink file (#{rf.inspect})")
  rf_parts = rf.split("/")
  rf_parts.each_index do |idx|
    partial = rf_parts[0..idx].join("/")
    assert(!File.symlink?(partial), "#{tg_cfg_path}: rulesFile path contains symlink segment (#{partial.inspect})")
  end
  assert(
    File.realpath(rf).start_with?("#{File.realpath(Dir.pwd)}/"),
    "#{tg_cfg_path}: rulesFile escapes repository root (#{rf.inspect})"
  )
end

assert(tg["gates"].is_a?(Array) && !tg["gates"].empty?, "#{tg_cfg_path}: gates must be a non-empty array")
allowed_gate_keys = %w[id command budgetMs allowSkipped]
seen_gate_ids = {}
tg["gates"].each do |g|
  assert(g.is_a?(Hash), "#{tg_cfg_path}: gate entry must be an object")
  assert((g.keys - allowed_gate_keys).empty?, "#{tg_cfg_path}: unknown gate keys #{(g.keys - allowed_gate_keys).inspect}")
  assert(g["id"].is_a?(String) && !g["id"].include?("\0") && !g["id"].strip.empty?, "#{tg_cfg_path}: gate id must be a non-empty NUL-free string")
  assert(!seen_gate_ids[g["id"]], "#{tg_cfg_path}: duplicate gate id #{g["id"].inspect}")
  seen_gate_ids[g["id"]] = true
  assert(g["command"].is_a?(String) && !g["command"].include?("\0") && !g["command"].strip.empty?, "#{tg_cfg_path}: gate command must be a non-empty NUL-free string")
  if g.key?("budgetMs")
    assert(g["budgetMs"].is_a?(Integer) && g["budgetMs"] >= 1, "#{tg_cfg_path}: budgetMs must be a positive integer")
  end
  if g.key?("allowSkipped")
    assert(g["allowSkipped"] == true || g["allowSkipped"] == false, "#{tg_cfg_path}: allowSkipped must be boolean")
  end
end

verify_wf = YAML.safe_load(File.read(".github/workflows/verify.yml"))
assert(verify_wf.is_a?(Hash) && verify_wf["jobs"].is_a?(Hash), ".github/workflows/verify.yml: missing jobs mapping")
wf_run_scripts = verify_wf["jobs"].values.flat_map do |job|
  steps = job.is_a?(Hash) && job["steps"].is_a?(Array) ? job["steps"] : []
  steps.filter_map do |s|
    next unless s.is_a?(Hash) && s["run"].is_a?(String)

    s["run"].lines.reject { |l| l.lstrip.start_with?("#") }.join
  end
end
wf_tg_tokens = wf_run_scripts.flat_map do |cmd|
  cmd.scan(/(?:github:|https?:\/\/(?:codeload\.)?github\.com\/)CNJ-Devs\/trust-gates[^\s'"`;|&()]*/i)
end
assert(!wf_tg_tokens.empty?, ".github/workflows/verify.yml must invoke pinned CNJ-Devs/trust-gates runner in a job step")
wf_tg_tokens.each do |tok|
  pin = tok[%r{\Ahttps://codeload\.github\.com/CNJ-Devs/trust-gates/tar\.gz/([^\s'"`;|&()]+)\z}i, 1]
  label = (pin.nil? || pin.empty?) ? "<unpinned-or-unsupported:#{tok}>" : pin
  assert(
    !pin.nil? && pin == tg_ref,
    ".github/workflows/verify.yml trust-gates ref (#{label}) != #{tg_cfg_path} ref (#{tg_ref}); use https://codeload.github.com/CNJ-Devs/trust-gates/tar.gz/<ref>"
  )
end
assert(
  wf_run_scripts.any? { |cmd| cmd.include?("trust-gates-run") && cmd.match?(%r{(?i:https://codeload\.github\.com/CNJ-Devs/trust-gates/tar\.gz/)#{Regexp.escape(tg_ref)}(?=$|[\s'"`;|&()])}) },
  ".github/workflows/verify.yml must run trust-gates-run from the pinned codeload tarball ref (#{tg_ref})"
)

puts "yaml_files=#{ymls.length} json_templates=#{json_templates.length} labels=#{labels.length} issue_templates=#{issue_templates.length} skills=#{skill_files.length} desc_lens=#{desc_lens.join(",")} trust_gates=#{tg["gates"].length}"
