"""Enforce shared quiz ownership and commit-bound product change evidence."""

import ast
import os
from pathlib import Path
import re
import subprocess

OWNER = "backend/quiz_validation.py"
SERVICE = "backend/quiz_service.py"
VALIDATOR = "get_quiz_validation_errors"
RULES = {VALIDATOR, "_matched_concept_groups", "normalize_answer_text"}
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
SOURCE = re.compile(r"(?:backend/.+\.py|(?:frontend|desktop)/src/.+\.[cm]?[jt]sx?)$")
TEST = re.compile(r"(?:^|/)(?:test_[^/]+\.py|[^/]+\.(?:spec|test)\.[cm]?[jt]sx?)$")


def product(path):
    return (bool(SOURCE.fullmatch(path)) and not TEST.search(path)
            and not path.startswith(("backend/tests/", "backend/scripts/")))


def body_key(node):
    # Ignore the function name and source formatting when comparing copies.
    return ast.dump(ast.Module(body=node.body, type_ignores=[]))


def validator_targets(service):
    """Resolve direct and qualified calls from module-level imports of the owner."""
    modules = {"quiz_validation", "backend.quiz_validation"}
    for node in service.body:
        if isinstance(node, ast.Import):
            for item in node.names:
                if item.name in modules:
                    yield f"{item.asname or item.name}.{VALIDATOR}"
        elif isinstance(node, ast.ImportFrom):
            module = "." * node.level + (node.module or "")
            for item in node.names:
                if (module in modules or module == ".quiz_validation") and item.name == VALIDATOR:
                    yield item.asname or item.name
                elif module in {"backend", "."} and item.name == "quiz_validation":
                    yield f"{item.asname or item.name}.{VALIDATOR}"


def check_ownership(root):
    errors = []
    owner = ast.parse((root / OWNER).read_bytes())
    definitions = {node.name: node for node in owner.body if isinstance(node, FUNCTIONS)}
    bodies = {body_key(definitions[name]) for name in RULES & definitions.keys()}
    for source in (root / "backend").rglob("*.py"):
        path = source.relative_to(root).as_posix()
        if not product(path):
            continue
        tree = owner if path == OWNER else ast.parse(source.read_bytes(), filename=path)
        for node in ast.walk(tree):
            if not isinstance(node, FUNCTIONS):
                continue
            if path == OWNER and definitions.get(node.name) is node and node.name in RULES:
                continue
            if node.name in RULES or body_key(node) in bodies:
                errors.append(f"{path}:{node.lineno} duplicates a rule owned by {OWNER}")
    for name in sorted(RULES - definitions.keys()):
        errors.append(f"{OWNER} must define {name}")

    service = ast.parse((root / SERVICE).read_bytes())
    targets = set(validator_targets(service))
    generators = [node for node in service.body if isinstance(node, FUNCTIONS)
                  and node.name == "generate_quiz_from_pages"]
    if len(generators) != 1 or not any(
        isinstance(call, ast.Call) and isinstance(call.func, (ast.Name, ast.Attribute))
        and ast.unparse(call.func) in targets
        for call in ast.walk(generators[0])
    ):
        errors.append(f"{SERVICE} must call the shared {VALIDATOR} in generate_quiz_from_pages")
    return errors


def check_evidence(message, files):
    def field(label):
        values = re.findall(rf"^{label}:[ \t]*(.*)$", message, re.MULTILINE)
        return values[0].strip() if len(values) == 1 else ""

    errors = []
    owners = [p.strip() for p in field("Rule-owner").split(",")]
    if not all(p in files and product(p) for p in owners):
        errors.append("Rule-owner must name tracked product source files.")
    impact = field("Feature-impact")
    features = {part.strip().casefold() for part in impact.split(",")}
    if impact.startswith("Only "):
        valid = re.fullmatch(r"Only \S.* because \S.*", impact)
    else:
        valid = len(features) >= 2 and not features.intersection({"", "tbd", "n/a", "none"})
    if not valid:
        errors.append("Feature-impact must list affected features or explain single-feature scope.")
    tests = [p.strip() for p in field("Consistency-tests").split(",")]
    if not all(p in files and TEST.search(p) for p in tests):
        errors.append("Consistency-tests must name tracked test files.")
    return errors


def check_pr(base, head):
    if not all(re.fullmatch("[0-9a-f]{40}", sha) for sha in (base, head)):
        raise ValueError("Expected full PR base and head commit SHAs")
    changed = subprocess.check_output([
        "git", "diff", "--name-only", "--no-renames", "-z", f"{base}...{head}", "--"
    ]).decode(errors="surrogateescape").split("\0")
    if not any(map(product, changed)):
        return []
    # Treat commit text as data. Never run, open or interpolate a supplied path.
    message = subprocess.check_output(["git", "show", "-s", "--format=%B", head]).decode(errors="replace")
    tree = subprocess.check_output(["git", "ls-tree", "-rz", head]).decode(errors="surrogateescape")
    files = {item.split("\t", 1)[1] for item in tree.split("\0") if item.startswith("100")}
    return check_evidence(message, files)


if __name__ == "__main__":
    failures = check_ownership(Path.cwd())
    if os.environ.get("GITHUB_EVENT_NAME") == "pull_request":
        failures.extend(check_pr(os.environ["BASE_SHA"], os.environ["HEAD_SHA"]))
    if failures:
        raise SystemExit("\n".join([*failures, "See docs/design-rules.md for the required evidence."]))
