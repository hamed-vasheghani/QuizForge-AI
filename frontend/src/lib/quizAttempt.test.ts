// @ts-nocheck
import assert from 'node:assert/strict'

import {
  buildAttemptReviewCases,
  buildQuizForHistory,
  calculateAttemptScore,
  getAttemptTypeScore,
  getIncorrectQuestionIndexes,
  isAttemptQuestionCorrect,
  mergeAttemptReviewDecisions,
} from './quizAttempt.ts'
import {
  buildAiAnswerReviewKey,
} from './answerFallback.ts'
import { isHistoryQuestionCorrect } from './historyQuestionGrader.ts'
import { buildCurrentDocumentSummary } from './quizHistoryAnalytics.ts'

const gradingNone = {
  grading_version: 2,
  grading_mode: 'none',
  answer_groups: [],
  required_group_count: 0,
  numeric_value: 0,
  numeric_tolerance: 0,
  numeric_unit: '',
}

const conceptGrading = {
  grading_version: 2,
  grading_mode: 'concepts',
  answer_groups: [
    [
      'cognitive behavioural therapy',
      'cognitive behavioral therapy',
      'CBT',
    ],
  ],
  required_group_count: 1,
  numeric_value: 0,
  numeric_tolerance: 0,
  numeric_unit: '',
}

const multipleChoice = {
  question_type: 'multiple_choice',
  question: 'Which number is even?',
  choices: ['1', '2', '3', '5'],
  correct_index: 1,
  correct_answer: '2',
  accepted_answers: [],
  grading: gradingNone,
  explanation: 'Two is even.',
  source_pages: [1],
}

const shortAnswer = {
  question_type: 'short_answer',
  question:
    'What therapy focuses on changing unhelpful thoughts?',
  choices: [],
  correct_index: -1,
  correct_answer:
    'Cognitive behavioural therapy',
  accepted_answers: ['CBT'],
  grading: conceptGrading,
  explanation:
    'CBT targets unhelpful thought patterns.',
  source_pages: [2],
}

const quiz = {
  title: 'Attempt helper quiz',
  questions: [
    multipleChoice,
    shortAnswer,
  ],
}

// Replay a cached practice attempt with full verb phrases in the original
// rubric. Only the two-function question was intentionally incomplete.
function practiceItem(question, terms) {
  return {
    ...shortAnswer,
    question,
    correct_answer: terms.join(' and '),
    accepted_answers: [terms.join(' and ')],
    grading: {
      ...conceptGrading,
      answer_groups: terms.map(term => [term]),
      required_group_count: terms.length,
    },
  }
}
const practice = {
  title: 'Skeletal system',
  questions: [
    practiceItem('Which two organs does the rib cage protect?', ['Heart', 'Lungs']),
    practiceItem('What two functions does the skeletal system perform? Give both in any order.',
      ['Supports the body', 'Protects the body']),
    practiceItem('Which organ pumps blood?', ['Heart']),
    practiceItem('A student claims that the skeletal system only supports the body. What additional function from the study material should the student name?',
      ['Protects the body']),
    practiceItem('Which system gives the body support and protection?', ['Skeletal system']),
  ],
}
const practiceAnswers = ['Lungs and heart', 'Support', 'Heart', 'Protection', 'Skeletal system']

// The same generated concept question can be answered in a Mixed quiz,
// practised on its own and rescored from saved history.
const organs = practice.questions[0]
const mixed = { ...quiz, questions: [multipleChoice, organs] }
for (const answer of ['Heart and lungs', 'Heart and lungs.', '  Lungs, heart.  ']) {
  assert.equal(calculateAttemptScore(mixed, [1, answer], {}), 2)
  assert.equal(calculateAttemptScore(practice, [answer, ...practiceAnswers.slice(1)], {}), 4)
  assert.deepEqual(getIncorrectQuestionIndexes(mixed, [1, answer], {}), [])
  assert.deepEqual(buildAttemptReviewCases(mixed, [1, answer], [1]), [])
  assert.equal(isHistoryQuestionCorrect(organs, answer), true)
  const uppercaseAlias = {
    ...organs,
    grading: { ...organs.grading, answer_groups: [['heart'], ['LUNGS']] },
  }
  assert.equal(isAttemptQuestionCorrect(uppercaseAlias, answer, {}), true)
  assert.equal(isHistoryQuestionCorrect(uppercaseAlias, answer), true)
}
for (const answer of [
  'Heart.', 'Heart or lungs.', 'Heart but not lungs.', 'Heart without lungs.',
  'Heart and heart and lungs.', 'Heart and lungs..',
]) {
  assert.equal(calculateAttemptScore(mixed, [1, answer], {}), 1)
  assert.equal(calculateAttemptScore(practice, [answer, ...practiceAnswers.slice(1)], {}), 3)
  assert.equal(isHistoryQuestionCorrect(organs, answer), false)
}
const [partialReview] = buildAttemptReviewCases(mixed, [1, 'Heart.'], [1])
assert.equal(partialReview.student_answer, 'Heart.')

// Saved totals are snapshots. Weak-area selection uses the individual answers.
const saved = { quiz_data: mixed, selected_answers: { 0: 1, 1: 'Heart and lungs.' }, score: 1, percentage: 50 }
assert.equal(buildCurrentDocumentSummary('notes.pdf', [saved]).weakness, null)
assert.equal(saved.percentage, 50)
const missed = { ...saved, selected_answers: { 0: 1, 1: 'Heart.' } }
assert.deepEqual(buildCurrentDocumentSummary('notes.pdf', [missed]).weakness.avoidQuestions, [organs.question])

const direction = practiceItem('What happened to the total?', ['increased'])
for (const answer of ['decreased', 'decreased.']) {
  assert.equal(calculateAttemptScore({ ...mixed, questions: [multipleChoice, direction] }, [1, answer], {}), 1)
  assert.equal(calculateAttemptScore({ ...practice, questions: [direction] }, [answer], {}), 0)
  assert.equal(isHistoryQuestionCorrect(direction, answer), false)
}

for (const [terms, response] of [
  [['research and development', 'cost'], 'Research and development and cost.'],
  [['T-cell'], 'T-cell.'],
  [['memory'], 'memoru.'],
]) {
  const question = practiceItem('Name the concepts in the notes.', terms)
  for (const answer of [response.slice(0, -1), response]) {
    const attempt = { ...mixed, questions: [multipleChoice, question] }
    assert.equal(calculateAttemptScore(attempt, [1, answer], {}), 2)
    assert.equal(calculateAttemptScore({ ...practice, questions: [question] }, [answer], {}), 1)
    assert.deepEqual(buildAttemptReviewCases(attempt, [1, answer], [1]), [])
    assert.equal(isHistoryQuestionCorrect(question, answer), true)
  }
}

assert.equal(calculateAttemptScore(practice, practiceAnswers, {}), 4)
assert.deepEqual(getIncorrectQuestionIndexes(practice, practiceAnswers, {}), [1])
assert.deepEqual(
  buildAttemptReviewCases(practice, practiceAnswers, [0, 1, 2, 3, 4]).map(item => item.question_index),
  [1],
)
assert.equal(
  calculateAttemptScore(practice, { ...practiceAnswers, 1: 'Protection and support' }, {}),
  5,
)
// A related word is a reason to review, never sufficient by itself when
// the requested object is missing.
const objectQuiz = {
  title: 'Protection',
  questions: [practiceItem('What does the rib cage protect?', ['Protects the heart and lungs'])],
}
const objectAnswer = ['Protection']
assert.equal(calculateAttemptScore(objectQuiz, objectAnswer, {}), 0)
const objectCases = buildAttemptReviewCases(objectQuiz, objectAnswer, [0])
assert.equal(objectCases.length, 1)
assert.equal(objectCases[0].student_answer, 'Protection')
const rejected = mergeAttemptReviewDecisions({}, objectQuiz, objectCases, [
  { question_index: 0, verdict: 'incorrect', confidence: 1, reason: 'The organs are missing.' },
])
assert.equal(calculateAttemptScore(objectQuiz, objectAnswer, rejected), 0)

assert.equal(
  isAttemptQuestionCorrect(
    multipleChoice,
    1,
    {},
  ),
  true,
)
assert.equal(
  isAttemptQuestionCorrect(
    multipleChoice,
    0,
    {},
  ),
  false,
)
assert.equal(
  isAttemptQuestionCorrect(
    shortAnswer,
    'CBT',
    {},
  ),
  true,
)
assert.equal(
  isAttemptQuestionCorrect(
    shortAnswer,
    undefined,
    {},
  ),
  false,
)

const semanticAnswer =
  'therapy that changes cognitive thought patterns'
const reviewKey =
  buildAiAnswerReviewKey(
    shortAnswer,
    semanticAnswer,
  )
const acceptedReview = {
  question_index: 1,
  verdict: 'correct',
  confidence: 0.91,
  reason: 'Semantically equivalent.',
}

assert.equal(
  isAttemptQuestionCorrect(
    shortAnswer,
    semanticAnswer,
    {
      [reviewKey]: acceptedReview,
    },
  ),
  true,
)

const selectedAnswers = {
  0: 1,
  1: semanticAnswer,
}
const acceptedReviews = {
  [reviewKey]: acceptedReview,
}

assert.equal(
  calculateAttemptScore(
    quiz,
    selectedAnswers,
    acceptedReviews,
  ),
  2,
)
assert.equal(
  calculateAttemptScore(
    null,
    selectedAnswers,
    acceptedReviews,
  ),
  0,
)
assert.deepEqual(
  getAttemptTypeScore(
    quiz,
    'short_answer',
    selectedAnswers,
    acceptedReviews,
  ),
  {
    correct: 1,
    total: 1,
  },
)
assert.deepEqual(
  getAttemptTypeScore(
    null,
    'short_answer',
    selectedAnswers,
    acceptedReviews,
  ),
  {
    correct: 0,
    total: 0,
  },
)
assert.deepEqual(
  getIncorrectQuestionIndexes(
    quiz,
    {
      0: 0,
      1: 'CBT',
    },
    {},
  ),
  [0],
)

const reviewCases =
  buildAttemptReviewCases(
    quiz,
    {
      0: 1,
      1: semanticAnswer,
    },
    [0, 1],
  )
assert.equal(reviewCases.length, 1)
assert.equal(
  reviewCases[0].question_index,
  1,
)

const merged =
  mergeAttemptReviewDecisions(
    {},
    quiz,
    reviewCases,
    [acceptedReview],
  )
assert.equal(
  merged[reviewKey]?.verdict,
  'correct',
)

const ignoredDecision =
  mergeAttemptReviewDecisions(
    merged,
    quiz,
    [],
    [
      {
        ...acceptedReview,
        question_index: 99,
      },
    ],
  )
assert.deepEqual(
  ignoredDecision,
  merged,
)

const historyQuiz =
  buildQuizForHistory(
    quiz,
    selectedAnswers,
    acceptedReviews,
  )
assert.deepEqual(
  historyQuiz.questions[1]
    .ai_accepted_answers,
  [semanticAnswer],
)
assert.equal(
  historyQuiz.questions[0],
  multipleChoice,
)

const existingAcceptedQuiz = {
  ...quiz,
  questions: [
    multipleChoice,
    {
      ...shortAnswer,
      ai_accepted_answers: [
        semanticAnswer,
      ],
    },
  ],
}
assert.deepEqual(
  buildQuizForHistory(
    existingAcceptedQuiz,
    selectedAnswers,
    acceptedReviews,
  ).questions[1].ai_accepted_answers,
  [semanticAnswer],
  'history persistence should de-duplicate accepted semantic answers',
)

console.log(
  'quiz attempt helper tests passed',
)
