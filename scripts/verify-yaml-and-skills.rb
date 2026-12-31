#!/usr/bin/env ruby
# frozen_string_literal: true

require "json"
require "strscan"
require "uri"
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
yaml = ymls.to_h { |f| [f, YAML.safe_load(File.read(f))] }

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
  assert(desc.is_a?(String), "#{sf}: description must be a string")
  assert(!desc.strip.empty?, "#{sf}: missing description")
  assert(desc.length <= 1024, "#{sf}: description exceeds 1024 chars (#{desc.length})")
  "#{dir_name}=#{desc.length}"
end

labels = yaml.fetch("skills/ofidd/assets/templates/labels.yml")
assert(labels.is_a?(Array), "labels.yml must be a list")
assert(!labels.empty?, "labels.yml must be a non-empty list")
seen = {}
labels.each do |l|
  assert(l.is_a?(Hash), "Invalid label entry: #{l.inspect}")
  name, color, ldesc = l["name"], l["color"], l["description"]
  assert(name.is_a?(String), "Label name must be a string: #{name.inspect}")
  assert(name.match?(/\A(type|status):[a-z]+\z/), "Invalid label name: #{name.inspect}")
  assert(!seen[name], "Duplicate label name: #{name}")
  seen[name] = true
  assert(color.is_a?(String), "Label color for #{name} must be a string")
  assert(color.match?(/\A[0-9A-Fa-f]{6}\z/), "Invalid label color for #{name}: #{color.inspect}")
  assert(ldesc.is_a?(String), "Label description for #{name} must be a string")
  assert(!ldesc.strip.empty?, "Missing label description for #{name}")
  assert(ldesc.length <= 100, "Invalid label description for #{name}: exceeds 100 chars")
end

def check_template(file, doc, known, canonical: false)
  assert(doc.is_a?(Hash), "#{file}: root must be an object")
  keys = canonical ? %w[id name description titlePrefix] : %w[name description]
  keys.each do |k|
    assert(doc[k].is_a?(String), "#{file}: #{k} must be a string")
    assert(!doc[k].strip.empty?, "#{file}: missing #{k}")
  end
  assert(doc["id"] == File.basename(file, ".json"), "#{file}: id mismatch with filename") if canonical
  list = canonical ? "fields" : "body"
  assert(doc[list].is_a?(Array), "#{file}: #{list} must be an array")
  assert(!doc[list].empty?, "#{file}: missing #{list} array")
  labels = doc["labels"]
  assert(labels.is_a?(Array), "#{file}: labels must be an array")
  labels.each { |name| assert(known[name], "#{file}: unknown label #{name.inspect}") }
  assert(labels.map { |name| name.split(":").first }.sort == %w[status type],
         "#{file}: must declare exactly 1 type:* and 1 status:* label")
end

json_templates = Dir.glob("skills/ofidd/assets/templates/issue-templates/*.json").sort
assert(!json_templates.empty?, "No canonical JSON issue templates matched")
json_templates.each { |f| check_template(f, JSON.parse(File.read(f)), seen, canonical: true) }
issue_templates = yaml.keys.grep(%r{\A\.github/ISSUE_TEMPLATE/})
assert(!issue_templates.empty?, "No rendered GitHub issue templates matched")
issue_templates.each { |f| check_template(f, yaml.fetch(f), seen) }

# Validate in-repo .trust-gates v2 config, .gitignore, and Option B1 workflow pin parity.
assert(!File.symlink?(".trust-gates"), ".trust-gates must not be a symlink")
assert(File.directory?(".trust-gates"), "Missing .trust-gates directory")
assert(!File.exist?("trust-gates.json") && !File.symlink?("trust-gates.json"), "Legacy root trust-gates.json must not coexist with .trust-gates/config.json")

tg_gi = ".trust-gates/.gitignore"
assert(!File.symlink?(tg_gi), "#{tg_gi} must be a non-symlink file")
assert(File.file?(tg_gi), "#{tg_gi} must be a regular file")
tg_gi_raw = File.read(tg_gi)
assert(tg_gi_raw.end_with?("\n"), "#{tg_gi} must end with LF")
assert(!tg_gi_raw.include?("\r"), "#{tg_gi} must use LF line endings with trailing LF")
tg_gi_lines = tg_gi_raw.chomp("\n").split("\n", -1)
assert(!tg_gi_lines.any? { |l| l.strip.empty? }, "#{tg_gi} must not contain blank lines")
tg_gi_rules = tg_gi_lines.reject { |l| l.start_with?("#") }
assert(tg_gi_rules == ["*.local.*", "runtime/"], "Unexpected #{tg_gi} rules: #{tg_gi_rules.inspect}")

tg_cfg_path = ".trust-gates/config.json"
assert(!File.symlink?(tg_cfg_path), "#{tg_cfg_path} must be a non-symlink file")
assert(File.file?(tg_cfg_path), "#{tg_cfg_path} must be a regular file")
tg = JSON.parse(File.read(tg_cfg_path))
IO.popen(["node", "scripts/lib/verify-trust-gates-config.mjs"], "w") { |io| io.write(JSON.generate(tg)) }
exit 1 unless $?.success?

# JSON Schema treats integral floats as integers. Keep the stricter on-disk encoding.
assert(tg["version"].is_a?(Integer), "#{tg_cfg_path}: version must be an integer")
tg["gates"].each do |gate|
  assert(gate.fetch("budgetMs", 1).is_a?(Integer), "#{tg_cfg_path}: budgetMs must be an integer")
end
ids = tg["gates"].map { |gate| gate["id"] }
assert(ids.uniq == ids, "#{tg_cfg_path}: duplicate gate id")
tg_ref = tg["ref"]

if tg.key?("$schema")
  schema_uri = tg["$schema"]
  parsed_schema_uri = begin
    URI.parse(schema_uri)
  rescue URI::InvalidURIError
    nil
  end
  assert(!parsed_schema_uri.nil?, "#{tg_cfg_path}: $schema must be a syntactically valid URI (#{schema_uri.inspect})")
  if parsed_schema_uri.host && parsed_schema_uri.host.downcase == "raw.githubusercontent.com" &&
     parsed_schema_uri.path.to_s.match?(%r{\A/CNJ-Devs/trust-gates/}i)
    source = "#{tg_cfg_path}: $schema must use canonical https raw.githubusercontent.com URL"
    assert(parsed_schema_uri.scheme == "https", "#{source} (scheme)")
    assert(parsed_schema_uri.port == 443, "#{source} (port)")
    assert(parsed_schema_uri.userinfo.nil?, "#{source} (userinfo)")
    assert(parsed_schema_uri.query.nil?, "#{source} (query)")
    assert(parsed_schema_uri.fragment.nil?, "#{source} (fragment)")
    schema_ref = parsed_schema_uri.path[%r{\A(?i:/CNJ-Devs/trust-gates/)(.+?)/skills/trust-gates/assets/templates/trust-gates\.schema\.json\z}, 1]
    assert(schema_ref, "#{tg_cfg_path}: invalid $schema path")
    assert(schema_ref == tg_ref, "#{tg_cfg_path}: $schema ref (#{schema_ref}) != ref (#{tg_ref})")
  end
end

if (rf = tg["rulesFile"])
  assert(!File.symlink?(rf), "#{tg_cfg_path}: rulesFile must be a non-symlink file (#{rf.inspect})")
  assert(File.file?(rf), "#{tg_cfg_path}: rulesFile must exist as a regular non-symlink file (#{rf.inspect})")
  rf_parts = rf.split("/")
  rf_parts[0...-1].each_index do |idx|
    partial = rf_parts[0..idx].join("/")
    assert(!File.symlink?(partial), "#{tg_cfg_path}: rulesFile path contains symlink segment (#{partial.inspect})")
  end
  assert(
    File.realpath(rf).start_with?("#{File.realpath(Dir.pwd)}/"),
    "#{tg_cfg_path}: rulesFile escapes repository root (#{rf.inspect})"
  )
end

def scan_double_parens(input, prefix)
  out = +prefix
  depth = 0
  loop do
    assert(!input.eos?, "Unterminated arithmetic expression in workflow")
    if input.scan(/\\\n/)
      next
    elsif depth == 0 && input.scan(/\)\)/)
      return out << "))"
    elsif input.scan(/'[^']*'/) || input.scan(/"(?:[^"\\]|\\.)*"/m) || input.scan(/\\./m)
      out << input.matched
    elsif input.scan(/\(/)
      depth += 1
      out << "("
    elsif input.scan(/\)/)
      assert(depth > 0, "Unterminated arithmetic expression in workflow")
      depth -= 1
      out << ")"
    else
      assert(input.scan(/[^()'"\\]+/), "Unterminated arithmetic expression in workflow")
      out << input.matched
    end
  end
end

def scan_param_expansion(input)
  out = +"${"
  depth = 1
  while depth > 0
    assert(!input.eos?, "Unterminated parameter expansion in workflow")
    if input.scan(/\\\n/)
      next
    elsif input.scan(/'[^']*'/) || input.scan(/"(?:[^"\\]|\\.)*"/m) || input.scan(/\\./m)
      out << input.matched
    elsif input.scan(/\{/)
      depth += 1
      out << "{"
    elsif input.scan(/\}/)
      depth -= 1
      out << "}"
    else
      assert(input.scan(/[^{}'\"\\]+/), "Unterminated parameter expansion in workflow")
      out << input.matched
    end
  end
  out
end

def scan_heredoc_delimiter(input)
  input.scan(/(?:[ \t]|\\\n)*/)
  assert(!input.match?(/#/), "Invalid heredoc delimiter in workflow")
  delim = +""
  matched = false
  quoted = false
  loop do
    if input.scan(/\\\n/)
      next
    elsif input.scan(/\$(?:\\\n)*(?=['"])/)
      assert(false, "Unsupported ANSI-C or locale heredoc delimiter in workflow")
    elsif input.scan(/'([^']*)'/)
      delim << input[1]
      matched = true
      quoted = true
    elsif input.scan(/"((?:[^"\\]|\\.)*)"/m)
      delim << input[1].gsub(/\\(?:\n|(["\\$`]))/) { Regexp.last_match(1).to_s }
      matched = true
      quoted = true
    elsif input.scan(/\\(.)/m)
      delim << input[1]
      matched = true
      quoted = true
    elsif input.scan(/(?:[^ \t\r\n;|&<>()'"\\$]|\$(?!(?:\\\n)*['"]))+/)
      delim << input.matched
      matched = true
    else
      break
    end
  end
  assert(matched && !input.match?(/['"\\\r]/) && !delim.match?(/[\r\n]/), "Invalid heredoc delimiter in workflow")
  [delim, quoted]
end

def consume_heredoc(input, delim, strip_tabs, quoted)
  assert(!(strip_tabs && delim.start_with?("\t")), "Unsupported tab-prefixed <<- heredoc delimiter in workflow")
  if quoted
    indent = strip_tabs ? "\t*+" : ""
    assert(input.scan_until(/^#{indent}#{Regexp.escape(delim)}(?:\n|\z)/), "Unterminated heredoc in workflow")
    return
  end
  joined = nil
  until input.eos?
    line = input.scan(/[^\n]*(?:\n|\z)/)
    break if line.nil? || line.empty?
    has_nl = line.end_with?("\n")
    raw = has_nl ? line.delete_suffix("\n") : line
    if has_nl && raw[/\\*\z/].length.odd?
      joined = (joined || +"") << raw.delete_suffix("\\")
      next
    end
    was_continued = !joined.nil?
    logical = joined ? (joined << raw) : raw
    joined = nil
    candidate = strip_tabs ? logical.sub(/\A\t+/, "") : logical
    if candidate == delim
      assert(!was_continued, "Unsupported backslash-continued heredoc terminator in workflow")
      return
    end
    i = 0
    while i < logical.length
      if logical[i] == "\\" && i + 1 < logical.length && %w[$ ` \\].include?(logical[i + 1])
        i += 2
      elsif logical[i] == "`" || logical[i, 2] == "$(" || logical[i, 2] == "${" || logical[i, 2] == "$["
        assert(false, "Unsupported expansion in unquoted heredoc in workflow")
      else
        i += 1
      end
    end
  end
  assert(false, "Unterminated heredoc in workflow")
end

# StringScanner keeps operators and comments outside quoted or escaped words.
def split_shell_commands(script)
  input = StringScanner.new(script)
  commands = [[]]
  heredocs = []
  word = nil
  until input.eos?
    next if input.scan(/\\\n/) || (word.nil? && input.scan(/#[^\n]*/))

    if input.scan(/\$\(\(/)
      (word ||= +"") << scan_double_parens(input, "$((")
    elsif word.nil? && input.scan(/\(\(/)
      (word ||= +"") << scan_double_parens(input, "((")
    elsif input.scan(/\$\{/)
      (word ||= +"") << scan_param_expansion(input)
    elsif input.scan(/<<(-?)(?!<)/)
      commands.last << word if word
      word = nil
      strip_tabs = input[1] == "-"
      delim, quoted = scan_heredoc_delimiter(input)
      heredocs << [delim, strip_tabs, quoted]
    elsif input.scan(/[ \t]+|\n|[;|&]+/)
      commands.last << word if word
      word = nil
      commands << [] unless input.matched.match?(/\A[ \t]/) || commands.last.empty?
      # Bodies follow the entire command line, in redirection order.
      if input.matched.end_with?("\n")
        heredocs.each { |delim, strip_tabs, quoted| consume_heredoc(input, delim, strip_tabs, quoted) }
        heredocs.clear
      end
    elsif input.scan(/'([^']*)'/)
      (word ||= +"") << input[1]
    elsif input.scan(/"((?:[^"\\]|\\.)*)"/m)
      (word ||= +"") << input[1].gsub(/\\(?:\n|(["\\$`]))/) { Regexp.last_match(1).to_s }
    elsif input.scan(/\\(.)/m)
      (word ||= +"") << input[1]
    else
      assert(input.scan(/[^ \t\n;|&'"\\<$()]+|\$(?!\(\(|\{)|<<<|<|[()]/), "Unterminated quote or escape in workflow")
      (word ||= +"") << input.matched
    end
  end
  assert(heredocs.empty?, "Unterminated heredoc in workflow")
  commands.last << word if word
  commands.reject(&:empty?)
end

verify_wf = yaml.fetch(".github/workflows/verify.yml")
assert(verify_wf.is_a?(Hash), ".github/workflows/verify.yml: expected a mapping")
assert(verify_wf["jobs"].is_a?(Hash), ".github/workflows/verify.yml: missing jobs mapping")
wf_commands = verify_wf["jobs"].values.flat_map do |job|
  steps = job.is_a?(Hash) && job["steps"].is_a?(Array) ? job["steps"] : []
  steps.map { |s| s.is_a?(Hash) && s["run"].is_a?(String) ? s["run"] : nil }.compact.flat_map { |cmd| split_shell_commands(cmd) }
end

expected_archive_url = "https://github.com/CNJ-Devs/trust-gates/archive/#{tg_ref}.tar.gz"
archive_url_re = %r{\A(?i:https://github\.com/CNJ-Devs/trust-gates/)archive/([^\s'"`;|&()]+)\.tar\.gz\z}
wf_tg_tokens = wf_commands.flatten.select { |tok| tok.match?(/CNJ-Devs\/trust-gates/i) }
assert(!wf_tg_tokens.empty?, ".github/workflows/verify.yml must invoke pinned CNJ-Devs/trust-gates runner in a job step")
wf_tg_tokens.each do |tok|
  url = tok.sub(/\A(?:-p|--package)=/, "")
  pin = url[archive_url_re, 1]
  label = (pin.nil? || pin.empty?) ? "<unpinned-or-unsupported:#{tok}>" : pin
  assert(
    !pin.nil? && pin == tg_ref,
    ".github/workflows/verify.yml trust-gates ref (#{label}) != #{tg_cfg_path} ref (#{tg_ref}); use #{expected_archive_url}"
  )
end

def pinned_runner?(tokens, archive_url_re, tg_ref)
  argv = tokens.drop_while { |t| t.match?(/\A[A-Za-z_][A-Za-z0-9_]*=/) }
  return false unless argv.shift == "npx"

  packages = []
  while (arg = argv.shift)
    case arg
    when "--" then break
    when /\A(?:-c|--call)(?:=|\z)/ then return false
    when "--package", "-p" then packages << argv.shift
    when /\A(?:-p|--package)=(.*)\z/m then packages << Regexp.last_match(1)
    when /\A-/ then next
    else
      argv.unshift(arg)
      break
    end
  end
  argv.first == "trust-gates-run" && packages.compact.any? { |val| val[archive_url_re, 1] == tg_ref }
end
assert(
  wf_commands.any? { |tokens| pinned_runner?(tokens, archive_url_re, tg_ref) },
  ".github/workflows/verify.yml must run `npx ... --package=#{expected_archive_url} -- trust-gates-run ...` in a single executable command"
)

puts "yaml_files=#{ymls.length} json_templates=#{json_templates.length} labels=#{labels.length} issue_templates=#{issue_templates.length} skills=#{skill_files.length} desc_lens=#{desc_lens.join(",")} trust_gates=#{tg["gates"].length}"
