import type {
  AnswerReviewCase as ApiAnswerReviewCase,
  AnswerReviewDecision as ApiAnswerReviewDecision,
} from '../types/api.generated.ts'
import {
  normalizeShortAnswer,
  type ShortAnswerGrade,
  type ShortAnswerGradingSpec,
} from './shortAnswerGrader.ts'

export type AiAnswerReviewQuestion = {
  question: string
  correct_answer: string
  accepted_answers: string[]
  explanation: string
  grading?: ShortAnswerGradingSpec
}

export type AiAnswerReviewDecision =
  ApiAnswerReviewDecision

export type AiAnswerReviewCase =
  ApiAnswerReviewCase

function meaningfulTokens(
  value: string,
) {
  const tokens = new Set<string>()
  for (const raw of normalizeShortAnswer(value).split(' ')) {
    const token = raw.replace(/\.$/, '')
    if (token.length < 4) continue
    tokens.add(token)
    // These forms only nominate an answer for semantic review. They never
    // give credit or replace a required concept. Keep exact whole roots,
    // e.g. protects / protection, transports / transport, regulates / regulation.
    const form = /^([a-z]{4,}?)(s|ing|ion)$/.exec(token)
    if (form) {
      const [, root, suffix] = form
      tokens.add(root)
      if (suffix === 'ing' || suffix === 'ion') {
        tokens.add(root + 'e')
      }
    }
  }
  return tokens
}

function hasRubricTokenOverlap(
  question: AiAnswerReviewQuestion,
  answer: string,
) {
  const grading = question.grading

  if (!grading) {
    return false
  }

  const answerTokens =
    meaningfulTokens(answer)

  if (answerTokens.size === 0) {
    return false
  }

  const rubricTokens = meaningfulTokens(
    [
      question.correct_answer,
      ...question.accepted_answers,
      ...grading.answer_groups.flat(),
    ].join(' '),
  )

  return Array.from(
    answerTokens,
  ).some(
    (token) =>
      rubricTokens.has(token),
  )
}

export function buildAiAnswerReviewKey(
  question: AiAnswerReviewQuestion,
  answer: string,
) {
  const grading = question.grading

  const rubricSignature = grading
    ? JSON.stringify({
        grading_version:
          grading.grading_version,
        grading_mode:
          grading.grading_mode,
        answer_groups:
          grading.answer_groups.map(
            (group) =>
              group.map(
                normalizeShortAnswer,
              ),
          ),
        required_group_count:
          grading.required_group_count,
      })
    : ''

  return [
    normalizeShortAnswer(question.question),
    normalizeShortAnswer(
      question.correct_answer,
    ),
    rubricSignature,
    normalizeShortAnswer(answer),
  ].join('\u241f')
}

export function shouldRequestAiAnswerReview(
  question: AiAnswerReviewQuestion,
  answer: string,
  deterministicGrade: ShortAnswerGrade,
) {
  const grading = question.grading

  if (
    deterministicGrade.correct ||
    answer.length > 2000 ||
    !grading ||
    grading.grading_version < 2 ||
    grading.grading_mode !== 'concepts'
  ) {
    return false
  }

  const normalized =
    normalizeShortAnswer(answer)

  if (!normalized) {
    return false
  }

  return (
    deterministicGrade.borderline ||
    deterministicGrade.matchedGroups > 0 ||
    hasRubricTokenOverlap(
      question,
      answer,
    )
  )
}

export function buildAiAnswerReviewCase(
  questionIndex: number,
  question: AiAnswerReviewQuestion,
  answer: string,
): AiAnswerReviewCase | null {
  const grading = question.grading

  if (
    !grading ||
    grading.grading_version < 2 ||
    grading.grading_mode !== 'concepts'
  ) {
    return null
  }

  return {
    question_index: questionIndex,
    question: question.question,
    correct_answer:
      question.correct_answer,
    accepted_answers:
      question.accepted_answers,
    answer_groups:
      grading.answer_groups,
    required_group_count:
      grading.required_group_count,
    student_answer: answer,
    explanation: question.explanation,
  }
}
