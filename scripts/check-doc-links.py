#!/usr/bin/env python3
"""Checks that relative Markdown links and backticked repository paths in docs exist.

Run from the repo root: python3 scripts/check-doc-links.py. Exits 1 on any broken reference.
"""
import pathlib, re, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
md_files = [ROOT / p for p in subprocess.run(["git", "ls-files", "*.md"], cwd=ROOT, capture_output=True, text=True).stdout.split()]
md_files += [p for p in ROOT.glob("docs/**/*.md") if p not in md_files]
PATH_PREFIXES = ("apps/", "services/", "packages/", "database/", "docs/", "tests/", "scripts/", "infrastructure/", "examples/", ".github/")
problems = []
for md in md_files:
    text = md.read_text(encoding="utf-8")
    for target in re.findall(r"\]\(([^)\s]+)\)", text):
        if re.match(r"^(https?:|mailto:|#)", target):
            continue
        path = target.split("#")[0]
        if path and not (md.parent / path).exists():
            problems.append(f"{md.relative_to(ROOT)}: broken link {target}")
    for code in re.findall(r"`([^`\s]+)`", text):
        if not code.startswith(PATH_PREFIXES) or any(c in code for c in "*{}<>$|"):
            continue
        candidate = code.rstrip("/.,:;").split(":")[0]
        if not (ROOT / candidate).exists():
            problems.append(f"{md.relative_to(ROOT)}: missing path `{code}`")
print("\n".join(problems) if problems else f"doc links: {len(md_files)} files OK")
sys.exit(1 if problems else 0)
