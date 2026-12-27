import {
  gradeShortAnswer,
  type ShortAnswerGradingSpec,
  type ShortAnswerQuestion,
} from './shortAnswerGrader.ts'


function assertEqual(
  actual: unknown,
  expected: unknown,
) {
  if (actual !== expected) {
    throw new Error(
      `Expected ${String(expected)}, received ${String(actual)}.`,
    )
  }
}


function conceptQuestion(
  requiredGroupCount = 3,
): ShortAnswerQuestion {
  const grading: ShortAnswerGradingSpec = {
    grading_version: 2,
    grading_mode: 'concepts',
    answer_groups: [
      [
        'cognitive behavioural therapy',
        'cognitive behavioral therapy',
        'CBT',
      ],
      [
        'interpersonal therapy',
        'IPT',
      ],
      [
        'behavioural activation',
        'behavioral activation',
        'BA',
      ],
    ],
    required_group_count:
      requiredGroupCount,
    numeric_value: 0,
    numeric_tolerance: 0,
    numeric_unit: '',
  }

  return {
    correct_answer:
      'Cognitive-behavioural therapy, interpersonal therapy, and behavioural activation',
    accepted_answers: [
      'CBT, IPT, and BA',
    ],
    grading,
  }
}


function singleConceptQuestion(
  alias: string,
): ShortAnswerQuestion {
  return {
    correct_answer: alias,
    accepted_answers: [alias],
    grading: {
      grading_version: 2,
      grading_mode: 'concepts',
      answer_groups: [[alias]],
      required_group_count: 1,
      numeric_value: 0,
      numeric_tolerance: 0,
      numeric_unit: '',
    },
  }
}


const treatmentQuestion =
  conceptQuestion()

assertEqual(
  gradeShortAnswer(
    treatmentQuestion,
    'CBT IPT behavioural activation',
  ).correct,
  true,
)

assertEqual(
  gradeShortAnswer(
    treatmentQuestion,
    'behavioural activation, CBT and IPT',
  ).correct,
  true,
)

assertEqual(
  gradeShortAnswer(
    treatmentQuestion,
    'cognitive behavioral therapy interpersonal therapy BA',
  ).correct,
  true,
)

assertEqual(
  gradeShortAnswer(
    treatmentQuestion,
    'CBT interpesonal therapy behavioural activation',
  ).correct,
  true,
)

const incompleteGrade =
  gradeShortAnswer(
    treatmentQuestion,
    'CBT IPT',
  )

assertEqual(
  incompleteGrade.correct,
  false,
)
assertEqual(
  incompleteGrade.matchedGroups,
  2,
)
assertEqual(
  incompleteGrade.requiredGroups,
  3,
)

const negatedGrade =
  gradeShortAnswer(
    treatmentQuestion,
    'CBT IPT and BA are not the treatments',
  )

assertEqual(
  negatedGrade.correct,
  false,
)
assertEqual(
  negatedGrade.borderline,
  true,
)

assertEqual(
  gradeShortAnswer(
    conceptQuestion(2),
    'IPT and BA',
  ).correct,
  true,
)

// Fuzzy concept matching has deliberate length boundaries: short
// words are not typo-corrected, six-to-eight-character tokens allow
// one edit, and tokens of nine or more characters allow two edits.
assertEqual(
  gradeShortAnswer(
    singleConceptQuestion('brain'),
    'braim',
  ).correct,
  false,
)

assertEqual(
  gradeShortAnswer(
    singleConceptQuestion('memory'),
    'memoru',
  ).correct,
  true,
)

for (const [alias, answer, expected] of [
  ['brain', 'Brain.', true],
  ['rib cage', 'Rib cage.', true],
  ['rib cage', 'Rib Cage.', true],
  ['heart and lungs', 'Heart and lungs.', true],
  ['brain', 'Braim.', false],
  ['memory', 'memoru.', true],
  ['knowledge', 'kzowledxe.', true],
  ['memory', 'memorxx.', false],
  ['memory', 'no memoru.', false],
  ['memory', 'extra memoru.', false],
  ['colour', 'color.', true],
  ['T-cell', 'T-cell.', true],
  ['short-term', 'Short-term.', true],
  ['short-term', 'Short--term.', false],
  ['brain', 'Not brain.', false],
  ['brain', 'brain..', false],
  ['brain', 'extra brain.', false],
  ['ATP', 'ATP.', false],
  ['ATP', 'atp.', false],
  ['S1.2', 'S1.2.', false],
  ['A.B.', 'A.B.', true],
] as const) {
  assertEqual(gradeShortAnswer(singleConceptQuestion(alias), answer).correct, expected)
}

const ambiguousOrgan = singleConceptQuestion('lungs')
for (const duplicate of ['lungs', 'LUNGS']) {
  assertEqual(gradeShortAnswer({
    ...ambiguousOrgan,
    grading: { ...ambiguousOrgan.grading!, answer_groups: [['lungs'], [duplicate]] },
  }, 'Lungs.').correct, false)
}

// A sentence-ending period must not expose the whole two-edit allowance
// to words whose prefixes reverse the meaning of the same root.
for (const [first, second] of [
  ['increased', 'decreased'],
  ['hypertension', 'hypotension'],
  ['effective', 'ineffective'],
  ['activation', 'inactivation'],
  ['activated', 'deactivated'],
  ['regulated', 'unregulated'],
  ['practical', 'impractical'],
  ['permeable', 'impermeable'],
  ['mobilized', 'immobilized'],
  ['legitimate', 'illegitimate'],
  ['reversible', 'irreversible'],
  ['responsible', 'irresponsible'],
  ['typical', 'atypical'],
  ['symptomatic', 'asymptomatic'],
  ['aerobic', 'anaerobic'],
]) {
  for (const [expected, opposite] of [[first, second], [second, first]]) {
    const item = singleConceptQuestion(expected)
    for (const suffix of ['', '.']) {
      assertEqual(gradeShortAnswer(item, expected + suffix).correct, true)
      assertEqual(gradeShortAnswer(item, opposite + suffix).correct, false)
      assertEqual(gradeShortAnswer(
        singleConceptQuestion(expected + ' change'), opposite + ' change' + suffix,
      ).correct, false)
      assertEqual(gradeShortAnswer({
        ...item,
        grading: { ...item.grading!, answer_groups: [[expected, opposite]] },
      }, opposite + suffix).correct, true)
    }
  }
}

const acronym = singleConceptQuestion('Adenosine triphosphate')
assertEqual(gradeShortAnswer({
  ...acronym,
  grading: { ...acronym.grading!, answer_groups: [['Adenosine triphosphate', 'ATP']] },
}, 'atp.').correct, false)

const compound = singleConceptQuestion('Research and development and cost')
assertEqual(gradeShortAnswer({
  ...compound,
  grading: {
    ...compound.grading!,
    answer_groups: [['RESEARCH AND DEVELOPMENT'], ['cost']],
    required_group_count: 2,
  },
}, 'Research and development and cost.').correct, true)

assertEqual(
  gradeShortAnswer(
    singleConceptQuestion('learning'),
    'lxarninx',
  ).correct,
  false,
)

assertEqual(
  gradeShortAnswer(
    singleConceptQuestion('knowledge'),
    'kzowledxe',
  ).correct,
  true,
)

// A function-name question can use a full verbal rubric alias. The bounded
// equivalence covers a concise label without requiring a repeated predicate.
const protectionFunction = {
  ...singleConceptQuestion('Protects the body'),
  question: 'A student claims that the skeletal system only supports the body. What additional function from the study material should the student name?',
}

for (const answer of ['Protection', 'protection.', 'PROTECTING', 'Protects the body',
  'protect the body', 'Protection of the body', 'The skeletal system protects the body']) {
  const grade = gradeShortAnswer(protectionFunction, answer)
  assertEqual(grade.correct, true)
  assertEqual(grade.matchedGroups, 1)
  assertEqual(grade.requiredGroups, 1)
  assertEqual(grade.borderline, false)
}

for (const answer of ['Support', 'Protecshun', 'Protects the heart', 'Protection of the lungs',
  'Protection or movement', 'No protection', 'Protection but not support', 'Protection and digestion',
  'Protection, protection', 'Protection/support', 'Protection and supports the body']) {
  assertEqual(gradeShortAnswer(protectionFunction, answer).correct, false)
}

const twoFunctions: ShortAnswerQuestion = {
  ...protectionFunction,
  question: 'What two functions does the skeletal system perform? Give both in any order.',
  correct_answer: 'Supports the body and protects the body',
  accepted_answers: ['Supports the body and protects the body'],
  grading: {
    ...protectionFunction.grading!,
    answer_groups: [['Supports the body'], ['Protects the body']],
    required_group_count: 2,
  },
}

for (const answer of ['Support', 'Protection', 'Support the body']) {
  const grade = gradeShortAnswer(twoFunctions, answer)
  assertEqual(grade.correct, false)
  assertEqual(grade.matchedGroups, 1)
  assertEqual(grade.requiredGroups, 2)
  assertEqual(grade.borderline, false)
}

for (const answer of ['Support and protection', 'Protection and support', 'Support, protection',
  'Protection, and support.', 'Supports the body and protects the body', 'Protecting and support the body',
  'Supports the body and protets the body']) {
  const grade = gradeShortAnswer(twoFunctions, answer)
  assertEqual(grade.correct, true)
  assertEqual(grade.matchedGroups, 2)
  assertEqual(grade.requiredGroups, 2)
}

for (const answer of ['Support or protection', 'Supports the body or protects the body',
  'Support without protection', 'Support and not protection', 'Neither support nor protection',
  'Support/protection', 'Support protection', 'Support and support', 'Support and supports the body',
  'Support and protection and digestion', 'Support, protection,', 'Support. and protection']) {
  assertEqual(gradeShortAnswer(twoFunctions, answer).correct, false)
}

// Exact non-mapped aliases are still usable alongside a supported concise label.
const functionWithExistingAlias: ShortAnswerQuestion = {
  ...twoFunctions,
  correct_answer: 'Supports the body and mineral storage',
  accepted_answers: ['Supports the body and mineral storage'],
  grading: { ...twoFunctions.grading!, answer_groups: [['Supports the body'], ['mineral storage']] },
}
assertEqual(gradeShortAnswer(functionWithExistingAlias, 'Mineral storage and support').correct, true)
assertEqual(gradeShortAnswer(functionWithExistingAlias, 'Supports the body and mineral storag').correct, true)
assertEqual(gradeShortAnswer(functionWithExistingAlias, 'Support and extra mineral storage').correct, false)
assertEqual(gradeShortAnswer(functionWithExistingAlias, 'Mineral and support').correct, false)

const movementFunction: ShortAnswerQuestion = {
  ...singleConceptQuestion('Enables movement'),
  question: 'Identify one role of the structure.',
}
assertEqual(gradeShortAnswer(movementFunction, 'Movement').correct, true)
assertEqual(gradeShortAnswer(movementFunction, 'Movement of blood').correct, false)

// Do not discard specific objects or generalize when the prompt asks for a
// different target. An ambiguous mapped label cannot count twice.
for (const stem of [undefined, 'Which organ protects the body?', 'What does the structure protect?',
  'How does the body get protection?', 'What does this structure do?',
  'What function does the structure perform, and which organ is involved?',
  'What function does the structure not perform?']) {
  assertEqual(gradeShortAnswer({ ...protectionFunction, question: stem }, 'Protection').correct, false)
}
for (const alias of ['Protects the heart and lungs', 'Protects the skin from injury',
  'Supports the arch', 'Supports the body against a specific force']) {
  const question = { ...singleConceptQuestion(alias), question: 'What is the function of the structure?' }
  assertEqual(gradeShortAnswer(question, 'Protection').correct, false)
  assertEqual(gradeShortAnswer(question, 'Support').correct, false)
  assertEqual(gradeShortAnswer(question, alias).correct, true)
}
const duplicateFunctionLabel = {
  ...twoFunctions,
  grading: { ...twoFunctions.grading!, answer_groups: [['Supports the body'], ['Supporting the body']] },
}
assertEqual(gradeShortAnswer(duplicateFunctionLabel, 'Support').correct, false)
assertEqual(gradeShortAnswer(duplicateFunctionLabel, 'Support').matchedGroups, 0)

for (const qualifier of ['in that order', 'in reverse order', 'in order', 'in sequence',
  'in chronological order', 'first support followed by protection', 'sequentially',
  'chronologically', 'from first to last', 'in reverse', 'alphabetically']) {
  const question = { ...twoFunctions, question: 'Name the two functions ' + qualifier + '.' }
  assertEqual(gradeShortAnswer(question, 'Protection and support').correct, false)
}
const unordered = { ...twoFunctions, question: 'Name two functions in order to refute that claim.' }
assertEqual(gradeShortAnswer(unordered, 'Protection and support').correct, true)
for (const task of ['? Explain how each helps the organs.', ' and why?',
  ' with an explanation of each.', ' with brief explanations.', ' and elaborate.',
  ' giving reasons for each.', ' including a justification.', ' in detail.',
  ' and give one example for each.', '? Name one associated organ.', '? Which organ is involved?']) {
  const question = { ...twoFunctions, question: 'Name two functions of the skeletal system' + task }
  assertEqual(gradeShortAnswer(question, 'Protection and support').correct, false)
}

const negativeFunction = { ...singleConceptQuestion('Does not protect the body'),
  question: 'What function does the structure not perform?' }
assertEqual(gradeShortAnswer(negativeFunction, 'Does not protect the body').correct, true)
assertEqual(gradeShortAnswer(negativeFunction, 'Protection').correct, false)

const numericQuestion: ShortAnswerQuestion = {
  correct_answer: '84.2%',
  accepted_answers: [
    '84.2',
    '84.2%',
  ],
  grading: {
    grading_version: 2,
    grading_mode: 'numeric',
    answer_groups: [],
    required_group_count: 0,
    numeric_value: 84.2,
    numeric_tolerance: 0.2,
    numeric_unit: '%',
  },
}

assertEqual(
  gradeShortAnswer(
    numericQuestion,
    '84.3%',
  ).correct,
  true,
)

assertEqual(
  gradeShortAnswer(
    numericQuestion,
    '85%',
  ).correct,
  false,
)

assertEqual(
  gradeShortAnswer(
    numericQuestion,
    'not a number',
  ).feedback,
  'No numeric value was detected in the answer.',
)

assertEqual(
  gradeShortAnswer(
    numericQuestion,
    '84.2',
  ).feedback,
  'Include the expected unit (%).',
)

assertEqual(
  gradeShortAnswer(
    numericQuestion,
    '84.2 kg',
  ).feedback,
  'The supplied unit is not compatible with the expected unit (%).',
)

assertEqual(
  gradeShortAnswer(
    numericQuestion,
    '90%',
  ).feedback,
  'Numeric answer is outside the accepted value or tolerance.',
)

const unitlessNumericQuestion: ShortAnswerQuestion = {
  ...numericQuestion,
  correct_answer: '84.2',
  accepted_answers: ['84.2'],
  grading: {
    ...numericQuestion.grading!,
    numeric_unit: '',
  },
}

assertEqual(
  gradeShortAnswer(
    unitlessNumericQuestion,
    '84.2 kg',
  ).feedback,
  'This answer is expected to be unitless.',
)

const exactQuestion: ShortAnswerQuestion = {
  correct_answer: 'HTTP 404',
  accepted_answers: [
    '404 Not Found',
  ],
  grading: {
    grading_version: 2,
    grading_mode: 'exact',
    answer_groups: [],
    required_group_count: 0,
    numeric_value: 0,
    numeric_tolerance: 0,
    numeric_unit: '',
  },
}

assertEqual(gradeShortAnswer(exactQuestion, 'HTTP 404.').correct, false)

assertEqual(
  gradeShortAnswer(
    exactQuestion,
    '404 not found',
  ).correct,
  true,
)

assertEqual(
  gradeShortAnswer(
    exactQuestion,
    'status 404 not found',
  ).correct,
  false,
)

const legacyQuestion: ShortAnswerQuestion = {
  correct_answer: 'Playwright',
  accepted_answers: [
    'playwright',
  ],
}

assertEqual(
  gradeShortAnswer(
    legacyQuestion,
    'I used Playwright',
  ).correct,
  true,
)

assertEqual(
  gradeShortAnswer(
    {
      correct_answer: 'models',
      accepted_answers: [],
    },
    'model',
  ).correct,
  true,
)

assertEqual(
  gradeShortAnswer(
    {
      correct_answer: 'code',
      accepted_answers: [],
    },
    'I used code here',
  ).correct,
  true,
)

assertEqual(
  gradeShortAnswer(
    {
      correct_answer: 'cat',
      accepted_answers: [],
    },
    'the cat appears here',
  ).correct,
  false,
)

assertEqual(
  gradeShortAnswer(
    {
      correct_answer: '42',
      accepted_answers: [],
    },
    'the answer is 42 exactly',
  ).correct,
  true,
)

// Explicit legacy modes must continue to route through the legacy
// matcher rather than concept/exact grading.
const legacyModeQuestion: ShortAnswerQuestion = {
  correct_answer: 'Playwright',
  accepted_answers: ['playwright'],
  grading: {
    grading_version: 2,
    grading_mode: 'none',
    answer_groups: [],
    required_group_count: 0,
    numeric_value: 0,
    numeric_tolerance: 0,
    numeric_unit: '',
  },
}

assertEqual(
  gradeShortAnswer(
    legacyModeQuestion,
    'I used Playwright',
  ).correct,
  true,
)

assertEqual(
  gradeShortAnswer(
    {
      ...legacyModeQuestion,
      grading: {
        ...legacyModeQuestion.grading!,
        grading_version: 1,
      },
    },
    'I used Playwright',
  ).correct,
  true,
)

console.log(
  'Short-answer grader tests passed.',
)
