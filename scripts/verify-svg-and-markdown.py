#!/usr/bin/env python3
import json
import pathlib
import subprocess
import sys
import xml.etree.ElementTree as ET

root = pathlib.Path(__file__).resolve().parent.parent
# Standalone brand mark/avatar SVGs in assets/ are intentionally unreferenced in README (kept for site, marketplace, and external use).
svgs = sorted((root / "assets").glob("*.svg"))
for s in svgs:
    ET.parse(s)


def safe_files(*args):
    raw = subprocess.check_output(["git", "ls-files", "-z", "--cached", *args], cwd=root)
    for name in raw.decode("utf-8").split("\0"):
        path = root / name
        if name and not path.is_symlink() and path.is_file() and path.resolve().is_relative_to(root):
            yield path.resolve()


mds = sorted(safe_files("--others", "--exclude-standard", "--", "*.md"))
tracked_files = {p for p in safe_files() if ".git" not in p.relative_to(root).parts}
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
if rules_file != rules_file_raw or rules_file not in mds:
    sys.exit("Repository rules entrypoint was excluded from the Markdown scan")
if rules_file not in tracked_files:
    sys.exit("Repository rules entrypoint .ofidd/rules.md was not included as a safe tracked Markdown file")

skills_dir = root / "skills"
refs = sorted(skills_dir.glob("*/references/*.md"))
harnesses = sorted(skills_dir.glob("*/harness/*.md"))
batch = {
    "files": mds,
    "headers": refs + harnesses,
    "template": skills_dir / "ofidd/assets/templates/doc-header.md",
}
result = json.loads(subprocess.check_output(
    ["node", "scripts/lib/verify-markdown.mjs"], cwd=root,
    input=json.dumps(batch, default=str), text=True,
))
bad_headers = [str(pathlib.Path(p).relative_to(root)) for p in result["badHeaders"]]
broken = []
unbalanced = []
dag_violations = []
if len(result["documents"]) != len(mds):
    sys.exit("Markdown batch size mismatch")
for md, doc in zip(mds, result["documents"]):
    if doc["unbalanced"]:
        unbalanced.append(str(md.relative_to(root)))
    for link in doc["links"]:
        raw = link["raw"]
        target = link["target"]
        if not target:
            continue
        if "\0" in target:
            broken.append((str(md.relative_to(root)), raw))
            continue
        is_dir = target.endswith("/")
        rel_target = target.lstrip("/") if target.startswith("/") else target
        base = root if target.startswith("/") else md.parent
        if pathlib.PurePath(rel_target).is_absolute():
            broken.append((str(md.relative_to(root)), raw))
            continue
        resolved = (base / rel_target).resolve()
        if md == rules_file:
            if resolved not in tracked_files or (is_dir and not resolved.is_dir()):
                broken.append((str(md.relative_to(root)), raw))
        elif not (resolved.is_relative_to(root) and resolved.exists() and (not is_dir or resolved.is_dir())):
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
