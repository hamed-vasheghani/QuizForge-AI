import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { gradeShortAnswer } from '../../frontend/src/lib/shortAnswerGrader.ts'

// Only compare cases with the same expected outcome for generated answers
// and learner responses. Learner-specific typo tolerance is a separate rule.
const cases = JSON.parse(readFileSync(new URL('./quiz_consistency.json', import.meta.url), 'utf8'))
const question = {
  question: cases.question,
  correct_answer: cases.complete[0],
  accepted_answers: [cases.complete[0]],
  grading: {
    grading_version: 2,
    grading_mode: 'concepts',
    answer_groups: cases.answer_groups,
    required_group_count: cases.answer_groups.length,
    numeric_value: 0,
    numeric_tolerance: 0,
    numeric_unit: '',
  },
}

test('client grading agrees with the shared complete and incomplete concept cases', () => {
  for (const [answers, expected] of [[cases.complete, true], [cases.incomplete, false]]) {
    assert.ok(answers.length >= 2)
    for (const answer of answers) {
      assert.equal(gradeShortAnswer(question, answer).correct, expected, answer)
    }
  }
})
