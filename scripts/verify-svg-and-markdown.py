#!/usr/bin/env python3
import pathlib
import re
import subprocess
import sys
import xml.etree.ElementTree as ET

root = pathlib.Path(__file__).resolve().parent.parent
# Standalone brand mark/avatar SVGs in assets/ are intentionally unreferenced in README (kept for site, marketplace, and external use).
svgs = sorted((root / "assets").glob("*.svg"))
for s in svgs:
    ET.parse(s)

raw_mds = subprocess.check_output(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.md"],
    cwd=root,
)
mds = sorted(
    p.resolve()
    for p in (root / rel for rel in raw_mds.decode("utf-8").split("\0") if rel)
    if not p.is_symlink() and p.is_file() and p.resolve().is_relative_to(root)
)
raw_tracked = subprocess.check_output(
    ["git", "ls-files", "-z", "--cached"],
    cwd=root,
)
tracked_files = {
    p.resolve()
    for p in (root / rel for rel in raw_tracked.decode("utf-8").split("\0") if rel)
    if not p.is_symlink() and p.is_file() and p.resolve().is_relative_to(root) and ".git" not in p.relative_to(root).parts
}
ofidd_dir_raw = root / ".ofidd"
rules_file_raw = ofidd_dir_raw / "rules.md"
if (
    ofidd_dir_raw.is_symlink()
    or not ofidd_dir_raw.is_dir()
    or rules_file_raw.is_symlink()
    or not rules_file_raw.is_file()
):
    sys.exit("Missing or unsafe repository rules entrypoint: .ofidd/rules.md")
rules_file = rules_file_raw.resolve()
if not rules_file.is_relative_to(root) or rules_file != root / ".ofidd" / "rules.md" or rules_file not in mds:
    sys.exit("Repository rules entrypoint .ofidd/rules.md was not included as a safe tracked Markdown file")
fence_open_re = re.compile(r"^((?:[ \t]*>[ \t]?)*)[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$")
md_link_re = re.compile(r"\[[^\]]+\]\(([^)]+)\)")
md_refdef_re = re.compile(
    r"^(?:[ \t]*>[ \t]?)*[ \t]{0,3}(?:(?:[-*+]|\d+[.)])[ \t]+)?\[(?!\^)[^\[\]\n]+(?:\n(?:[ \t]*>[ \t]?)*[ \t]*[^\[\]\n]+)*\]:[ \t]*(?:\n(?:[ \t]*>[ \t]?)*[ \t]*)?(?:<([^>\n]+)>|([^\s]+))",
    re.M,
)
html_ref_re = re.compile(r"""(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')""")


def strip_fenced_blocks(txt):
    prose_lines = []
    active = None
    for line in txt.splitlines():
        if active is not None:
            bq_depth, fence_char, fence_len = active
            if bq_depth > 0:
                m_bq = re.match(rf"^(?:[ \t]*>[ \t]?){{{bq_depth}}}(.*)$", line)
                if not m_bq:
                    active = None
                else:
                    if re.match(rf"^[ \t]{{0,3}}{re.escape(fence_char)}{{{fence_len},}}[ \t]*$", m_bq.group(1)):
                        active = None
                    continue
            else:
                if re.match(rf"^[ \t]{{0,3}}{re.escape(fence_char)}{{{fence_len},}}[ \t]*$", line):
                    active = None
                continue
        m_open = fence_open_re.match(line)
        if m_open:
            prefix, fence, info = m_open.groups()
            fence_char = fence[0]
            if fence_char == "`" and "`" in info:
                prose_lines.append(line)
                continue
            active = (prefix.count(">"), fence_char, len(fence))
            continue
        prose_lines.append(line)
    return "\n".join(prose_lines), active is not None


skills_dir = root / "skills"
core_tpl_dir = skills_dir / "ofidd/assets/templates"

broken = []
unbalanced = []
dag_violations = []
for md in mds:
    txt = md.read_text(encoding="utf-8")
    prose, has_unbalanced = strip_fenced_blocks(txt)
    if has_unbalanced:
        unbalanced.append(str(md.relative_to(root)))
    candidates = [m.group(1).split()[0].strip("<>") for m in md_link_re.finditer(prose) if m.group(1).strip()]
    for m in md_refdef_re.finditer(prose):
        val = (m.group(1) or m.group(2) or "").strip()
        if val:
            candidates.append(val)
    for m in html_ref_re.finditer(prose):
        val = (m.group(1) or m.group(2) or "").strip()
        if val:
            candidates.append(val)
    for raw in candidates:
        target = raw.split("#", 1)[0].split("?", 1)[0].strip()
        if not target or target.startswith(("http://", "https://", "mailto:", "data:")):
            continue
        resolved = (md.parent / target).resolve()
        if md == rules_file:
            if resolved not in tracked_files:
                broken.append((str(md.relative_to(root)), raw))
        elif not (resolved.is_relative_to(root) and resolved.exists()):
            broken.append((str(md.relative_to(root)), raw))
        elif md.is_relative_to(skills_dir):
            own_skill = skills_dir / md.relative_to(skills_dir).parts[0]
            own_tpl = own_skill / "assets/templates"
            own_scripts = own_skill / "scripts"
            own_ref = own_skill / "references"
            own_harness = own_skill / "harness"
            own_pb = own_skill / "playbooks"
            if not resolved.is_relative_to(own_skill):
                dag_violations.append((str(md.relative_to(root)), raw))
            elif md.is_relative_to(own_tpl):
                dag_violations.append((str(md.relative_to(root)), raw))
            elif md.is_relative_to(own_ref) and not (resolved.is_relative_to(own_ref) or resolved.is_relative_to(own_tpl)):
                dag_violations.append((str(md.relative_to(root)), raw))
            elif md.is_relative_to(own_harness) and not (resolved.is_relative_to(own_harness) or resolved.is_relative_to(own_ref) or resolved.is_relative_to(own_tpl)):
                dag_violations.append((str(md.relative_to(root)), raw))
            elif md.is_relative_to(own_pb) and not (resolved.is_relative_to(own_pb) or resolved.is_relative_to(own_harness) or resolved.is_relative_to(own_ref) or resolved.is_relative_to(own_tpl) or resolved.is_relative_to(own_scripts)):
                dag_violations.append((str(md.relative_to(root)), raw))

header_tpl = core_tpl_dir / "doc-header.md"
header_prefixes = [
    line.split(":", 1)[0] + ": "
    for line in header_tpl.read_text(encoding="utf-8").splitlines()
    if line.strip() and not line.lstrip().startswith("<!--") and ":" in line
]
if not header_prefixes:
    sys.exit("No header fields found in doc-header.md")

refs = sorted(skills_dir.glob("*/references/*.md"))
harnesses = sorted(skills_dir.glob("*/harness/*.md"))
bad_headers = []
for r in [*refs, *harnesses]:
    lines = r.read_text(encoding="utf-8").splitlines()
    if len(lines) < len(header_prefixes) or any(
        not lines[i].startswith(prefix) for i, prefix in enumerate(header_prefixes)
    ):
        bad_headers.append(str(r.relative_to(root)))

print(f"svgs={len(svgs)} md_files={len(mds)} broken_refs={len(broken)} unbalanced_fences={len(unbalanced)} ref_files={len(refs)} harness_files={len(harnesses)} bad_headers={len(bad_headers)} dag_violations={len(dag_violations)}")
if not svgs or not mds or not refs or not harnesses or broken or unbalanced or bad_headers or dag_violations:
    for b in broken:
        print("BROKEN:", b)
    for u in unbalanced:
        print("UNBALANCED:", u)
    for h in bad_headers:
        print("BAD_HEADER:", h)
    for d in dag_violations:
        print("DAG_VIOLATION:", d)
    sys.exit(1)
