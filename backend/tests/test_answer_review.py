import pytest

from answer_review import (
    AnswerReviewCase,
    AnswerReviewDecision,
    AnswerReviewModelResponse,
    AnswerReviewRequest,
    normalize_review_response,
)


def make_request():
    return AnswerReviewRequest(
        cases=[
            AnswerReviewCase(
                question_index=2,
                question=(
                    "What therapy focuses on changing unhelpful thoughts?"
                ),
                correct_answer=(
                    "Cognitive behavioural therapy"
                ),
                accepted_answers=[
                    "CBT",
                ],
                answer_groups=[
                    [
                        "cognitive behavioural therapy",
                        "cognitive behavioral therapy",
                        "CBT",
                    ]
                ],
                required_group_count=1,
                student_answer=(
                    "therapy that changes negative thought patterns"
                ),
                explanation=(
                    "CBT targets unhelpful patterns of thought and behaviour."
                ),
            )
        ]
    )


def test_high_confidence_correct_is_preserved():
    request = make_request()
    response = AnswerReviewModelResponse(
        decisions=[
            AnswerReviewDecision(
                question_index=2,
                verdict="correct",
                confidence=0.93,
                reason=(
                    "The answer clearly paraphrases the required concept."
                ),
            )
        ]
    )

    normalized = normalize_review_response(
        request,
        response,
    )

    assert normalized.decisions[0].verdict == "correct"
    assert normalized.decisions[0].confidence == 0.93


def test_low_confidence_correct_becomes_uncertain():
    request = make_request()
    response = AnswerReviewModelResponse(
        decisions=[
            AnswerReviewDecision(
                question_index=2,
                verdict="correct",
                confidence=0.72,
                reason="Possibly equivalent.",
            )
        ]
    )

    normalized = normalize_review_response(
        request,
        response,
    )

    assert normalized.decisions[0].verdict == "uncertain"


def test_missing_decision_is_rejected():
    request = make_request()
    response = AnswerReviewModelResponse(
        decisions=[]
    )

    with pytest.raises(ValueError):
        normalize_review_response(
            request,
            response,
        )


def test_unknown_question_index_is_rejected():
    request = make_request()
    response = AnswerReviewModelResponse(
        decisions=[
            AnswerReviewDecision(
                question_index=99,
                verdict="incorrect",
                confidence=0.99,
                reason="Wrong concept.",
            )
        ]
    )

    with pytest.raises(ValueError):
        normalize_review_response(
            request,
            response,
        )


def test_duplicate_request_indexes_are_rejected():
    item = make_request().cases[0]
    request = AnswerReviewRequest(
        cases=[item, item]
    )
    response = AnswerReviewModelResponse(
        decisions=[
            AnswerReviewDecision(
                question_index=2,
                verdict="incorrect",
                confidence=0.95,
                reason="Incomplete.",
            )
        ]
    )

    with pytest.raises(ValueError):
        normalize_review_response(
            request,
            response,
        )


def paired_identification(answer, *, index=0):
    clauses = ["Stomach breaks down food", "intestines absorb nutrients and water"]
    return AnswerReviewCase(
        question_index=index,
        question="Which matched organ breaks down food, and which matched organ absorbs nutrients and water?",
        correct_answer=" and ".join(clauses),
        answer_groups=[[clause] for clause in clauses],
        required_group_count=2,
        student_answer=answer,
    )


@pytest.mark.parametrize(("answer", "expected"), [
    ("Stomach and intestines", "correct"),
    (" STOMACH, intestines. ", "correct"),
    ("Intestines and stomach", "incorrect"),
    ("Stomach", None),
    ("Stomach and liver", None),
    ("stomach and not intestines", None),
    ("stomach or intestines", None),
    ("stomach and intestines and heart", None),
    ("stomach breaks and intestines", None),
    ("stomach and stomach", None),
])
def test_paired_identification_requires_exact_associations(answer, expected):
    from answer_review import _ordered_identification_verdict

    assert _ordered_identification_verdict(paired_identification(answer)) == expected


@pytest.mark.parametrize("changes", [
    {"question": "Explain how the stomach and intestines work."},
    {"question": "Which matched organ breaks down food, and which organ absorbs nutrients and water? Explain."},
    {"question": "Which organ does not break down food, and which organ absorbs nutrients and water?"},
    {"question": "Which organ besides stomach breaks down food, and which organ absorbs nutrients and water?"},
    {"question": "Which organ cannot break down food, and which organ absorbs nutrients and water?"},
    {"question": "Which organ doesn't break down food, and which organ absorbs nutrients and water?"},
    {"question": "Which organ, excluding stomach, breaks down food, and which organ absorbs nutrients and water?"},
    {"question": "Which organ helps digestion, and which other organ helps digestion?",
     "correct_answer": "Stomach helps digestion and intestines help digestion",
     "answer_groups": [["stomach"], ["intestines"]]},
    {"correct_answer": "Stomach breaks down protein and intestines absorb nutrients and water"},
    {"answer_groups": [["liver"], ["intestines"]]},
    {"required_group_count": 1},
])
def test_unproven_pairs_are_left_to_semantic_review(changes):
    from answer_review import _ordered_identification_verdict

    case = paired_identification("Stomach and intestines").model_copy(update=changes)
    assert _ordered_identification_verdict(case) is None


@pytest.mark.parametrize("alternative", [
    {"accepted_answers": ["Intestines and stomach"]},
    {"answer_groups": [["stomach breaks down food", "intestines break down food"],
                       ["intestines absorb nutrients and water", "stomach absorbs nutrients and water"]]},
])
def test_ambiguous_reverse_association_goes_to_semantic_review(alternative):
    from answer_review import _ordered_identification_verdict

    case = paired_identification("Intestines and stomach").model_copy(update=alternative)
    assert _ordered_identification_verdict(case) is None


def test_two_role_questions_can_be_reviewed_without_a_provider(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    import answer_review as review

    limiter = AsyncMock()
    provider = AsyncMock(side_effect=AssertionError("unexpected provider call"))
    monkeypatch.setattr(review, "enforce_answer_review_rate_limit", limiter)
    monkeypatch.setattr(review, "get_openai_client", provider)
    case = AnswerReviewCase(
        question_index=4,
        question="Which system transports blood and oxygen, and which organ pumps blood throughout the body?",
        correct_answer="Circulatory system transports blood and oxygen, and heart pumps blood throughout the body",
        answer_groups=[["heart pumps blood throughout the body"], ["circulatory system transports blood and oxygen"]],
        required_group_count=2, student_answer="Circulatory system and heart",
    )
    request = AnswerReviewRequest(cases=[case, paired_identification("Stomach and intestines")])
    result = asyncio.run(review.review_borderline_answers_with_ai(request, "student"))
    limiter.assert_awaited_once_with("student")
    provider.assert_not_called()
    assert [(d.question_index, d.verdict) for d in result.decisions] == [(0, "correct"), (4, "correct")]


def test_only_ambiguous_answers_reach_provider_and_decisions_remain_indexed(monkeypatch):
    import asyncio
    import json
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    import answer_review as review

    partial = AnswerReviewCase(
        question_index=3,
        question="Which organ processes nutrients and removes harmful substances, and which organ absorbs nutrients and water?",
        correct_answer="Liver processes nutrients and removes harmful substances, and intestines absorb nutrients and water",
        answer_groups=[["liver"], ["intestines"]], required_group_count=2, student_answer="Liver",
    )
    request = AnswerReviewRequest(cases=[partial, paired_identification("Stomach and intestines")])
    result = AnswerReviewModelResponse(decisions=[AnswerReviewDecision(
        question_index=3, verdict="incorrect", confidence=0.98, reason="Second name is missing.")])
    parse = AsyncMock(return_value=SimpleNamespace(output_parsed=result))
    client = SimpleNamespace(responses=SimpleNamespace(parse=parse))
    monkeypatch.setenv("OPENAI_API_KEY", "test")
    monkeypatch.setattr(review, "enforce_answer_review_rate_limit", AsyncMock())
    monkeypatch.setattr(review, "get_openai_client", AsyncMock(return_value=client))
    response = asyncio.run(review.review_borderline_answers_with_ai(request, "student"))
    parse.assert_awaited_once()
    instructions, data = parse.await_args.kwargs["input"]
    assert "names alone" in instructions["content"] and "reversed associations" in instructions["content"]
    assert json.loads(data["content"].split("\n\n", 1)[1]) == [partial.model_dump()]
    assert [(d.question_index, d.verdict) for d in response.decisions] == [(0, "correct"), (3, "incorrect")]
