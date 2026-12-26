"""Negative controls for the design checks used by the required PR gate."""

from pathlib import Path
import tempfile
import unittest

from scripts.ci.check_design_rules import (
    OWNER, SERVICE, check_evidence, check_ownership, check_pr, product,
)

EVIDENCE = """Rule-owner: backend/quiz_validation.py
Feature-impact: Mixed, Short Answer
Consistency-tests: scripts/ci/test_quiz_consistency.py"""
FILES = {OWNER, SERVICE, "scripts/ci/test_quiz_consistency.py"}


class DesignRulesTests(unittest.TestCase):
    def test_product_scope(self):
        for path in (OWNER, "frontend/src/components/Quiz.tsx", "desktop/src/local-quiz-service.cjs"):
            self.assertTrue(product(path), path)
        for path in ("docs/notes.md", "backend/tests/test_quiz.py", "frontend/src/lib/quiz.test.ts"):
            self.assertFalse(product(path), path)

    def test_evidence_for_shared_and_isolated_changes(self):
        self.assertEqual(check_evidence(EVIDENCE, FILES), [])
        isolated = EVIDENCE.replace("Mixed, Short Answer", "Only export because it has one caller")
        self.assertEqual(check_evidence(isolated, FILES), [])

    def test_missing_or_ambiguous_evidence(self):
        for line in EVIDENCE.splitlines():
            with self.subTest(line=line):
                self.assertTrue(check_evidence(EVIDENCE.replace(line, ""), FILES))
                self.assertTrue(check_evidence(EVIDENCE + "\n" + line, FILES))
        for impact in ("Mixed", "Mixed, mixed", "Only Mixed", "TBD", "Mixed, TBD", "Only Mixed, other"):
            self.assertTrue(check_evidence(EVIDENCE.replace("Mixed, Short Answer", impact), FILES))

    def test_untracked_and_wrong_kind_paths(self):
        for old, new in [(OWNER, "backend/missing.py"), (OWNER, "scripts/ci/test_quiz_consistency.py"),
                         ("scripts/ci/test_quiz_consistency.py", SERVICE),
                         ("scripts/ci/test_quiz_consistency.py", "backend/tests/test_missing.py")]:
            self.assertTrue(check_evidence(EVIDENCE.replace(old, new), FILES))

    def test_invalid_revisions_are_rejected_before_git(self):
        with self.assertRaises(ValueError):
            check_pr("0" * 40, "--help")

    def test_duplicate_implementations_and_disconnected_service(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "backend").mkdir()
            (root / OWNER).write_text(
                "def get_quiz_validation_errors(): return []\n"
                "def _matched_concept_groups(): return 1\n"
                "def normalize_answer_text(value): return value.strip()\n"
            )
            (root / SERVICE).write_text(
                "from quiz_validation import get_quiz_validation_errors as validate\n"
                "async def generate_quiz_from_pages(): return validate()\n"
            )
            self.assertEqual(check_ownership(root), [])
            copy = root / "backend/practice.py"
            for code in ("def normalize_answer_text(value): return value",
                         "def private_copy(value): return value.strip()"):
                copy.write_text(code)
                self.assertIn("duplicates", check_ownership(root)[0])
            copy.unlink()
            (root / SERVICE).write_text(
                "from quiz_validation import get_quiz_validation_errors\n"
                "def generate_quiz_from_pages(): return None\n"
            )
            self.assertIn("must call", check_ownership(root)[0])
