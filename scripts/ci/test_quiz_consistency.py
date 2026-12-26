"""Exercise the same generated short answer alone and inside a mixed quiz."""

import unittest
from types import SimpleNamespace

from backend.quiz_validation import get_quiz_validation_errors


def question(kind, prompt, answer, choices=(), groups=()):
    return SimpleNamespace(
        question_type=kind,
        question=prompt,
        choices=list(choices),
        correct_index=choices.index(answer) if choices else -1,
        correct_answer=answer,
        accepted_answers=[answer],
        source_pages=[1],
        explanation="The notes identify " + answer,
        grading=SimpleNamespace(
            grading_version=2,
            grading_mode="concepts" if groups else "none",
            answer_groups=list(groups),
            required_group_count=len(groups),
            numeric_value=0,
            numeric_tolerance=0,
            numeric_unit="",
        ),
    )


class QuizConsistencyTests(unittest.TestCase):
    def check_modes(self, answers, expected, page=1):
        for mode in ("short_answer", "mixed"):
            with self.subTest(mode=mode):
                target = question(
                    "short_answer", "Name both organs.", answers[0],
                    groups=[["heart"], ["lungs"]],
                )
                target.accepted_answers = list(answers)
                target.source_pages = [page]
                questions = [target]
                if mode == "mixed":
                    questions.extend([
                        question("multiple_choice", "Which organ pumps blood?", "Heart",
                                 ["Brain", "Heart", "Stomach", "Liver"]),
                        question("true_false", "Lungs exchange gases.", "True",
                                 ["True", "False"]),
                    ])
                errors = get_quiz_validation_errors(
                    SimpleNamespace(title="Anatomy", questions=questions),
                    question_count=len(questions),
                    requested_question_type=mode,
                    page_count=1,
                )
                self.assertEqual(errors, [f"Question 1 {reason}" for reason in expected])

    def test_complete_concepts_in_either_order(self):
        self.check_modes(["Heart and lungs", "LUNGS, HEART"], [])

    def test_incomplete_correct_answer(self):
        self.check_modes(["Heart"], [
            "correct_answer does not satisfy its concept rubric.",
            "contains a partially correct accepted answer.",
        ])

    def test_incomplete_alternative(self):
        self.check_modes(["Heart and lungs", "Lungs"], [
            "contains a partially correct accepted answer.",
        ])

    def test_invalid_source_page(self):
        self.check_modes(["Heart and lungs"], ["has invalid source pages."], page=2)
