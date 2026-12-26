import { compareNumericMeasurement } from './numericUnits.ts'

export type ShortAnswerGradingMode =
  | 'none'
  | 'concepts'
  | 'exact'
  | 'numeric'

export type ShortAnswerGradingSpec = {
  grading_version: number
  grading_mode: ShortAnswerGradingMode
  answer_groups: string[][]
  required_group_count: number
  numeric_value: number
  numeric_tolerance: number
  numeric_unit: string
}

export type ShortAnswerQuestion = {
  question?: string
  correct_answer: string
  accepted_answers: string[]
  grading?: ShortAnswerGradingSpec
}

export type ShortAnswerGrade = {
  correct: boolean
  matchedGroups: number
  requiredGroups: number
  totalGroups: number
  borderline: boolean
  feedback: string
}

const NEGATION_WORDS = new Set([
  'not',
  'no',
  'never',
  'isnt',
  'arent',
  'wasnt',
  'werent',
  'doesnt',
  'dont',
  'didnt',
  'cannot',
  'cant',
])

const SPELLING_EQUIVALENTS: Record<
  string,
  string
> = {
  behavioural: 'behavioral',
  behaviour: 'behavior',
  behaviours: 'behaviors',
  colour: 'color',
  colours: 'colors',
  organisation: 'organization',
  organisations: 'organizations',
  organised: 'organized',
  organising: 'organizing',
  analyse: 'analyze',
  analysed: 'analyzed',
  analysing: 'analyzing',
}

export function normalizeShortAnswer(
  value: string,
) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[-–—/]/g, ' ')
    .replace(/[^a-z0-9.%+\-\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .map(
      (word) =>
        SPELLING_EQUIVALENTS[word] ??
        word,
    )
    .join(' ')
}

function tokenize(value: string) {
  const normalized =
    normalizeShortAnswer(value)

  return normalized
    ? normalized.split(' ')
    : []
}

function removeSimplePlural(
  value: string,
) {
  const words = value.split(' ')

  if (words.length === 0) {
    return value
  }

  const lastIndex = words.length - 1
  const lastWord = words[lastIndex]

  if (
    lastWord.length > 3 &&
    lastWord.endsWith('s') &&
    !lastWord.endsWith('ss')
  ) {
    words[lastIndex] =
      lastWord.slice(0, -1)
  }

  return words.join(' ')
}

function levenshteinDistance(
  first: string,
  second: string,
) {
  if (first === second) {
    return 0
  }

  if (!first.length) {
    return second.length
  }

  if (!second.length) {
    return first.length
  }

  const previous = Array.from(
    { length: second.length + 1 },
    (_, index) => index,
  )

  const current = new Array<number>(
    second.length + 1,
  )

  for (
    let firstIndex = 1;
    firstIndex <= first.length;
    firstIndex += 1
  ) {
    current[0] = firstIndex

    for (
      let secondIndex = 1;
      secondIndex <= second.length;
      secondIndex += 1
    ) {
      const substitutionCost =
        first[firstIndex - 1] ===
        second[secondIndex - 1]
          ? 0
          : 1

      current[secondIndex] = Math.min(
        current[secondIndex - 1] + 1,
        previous[secondIndex] + 1,
        previous[secondIndex - 1] +
          substitutionCost,
      )
    }

    for (
      let index = 0;
      index <= second.length;
      index += 1
    ) {
      previous[index] = current[index]
    }
  }

  return previous[second.length]
}

// A short prefix change can reverse meaning. Require the rest of the
// word to match exactly, and limit in-/de- swaps to increase/decrease.
function hasOpposingPrefix(word: string, other: string) {
  if (/^hypo[a-z]{5,}$/.test(word) && other === `hyper${word.slice(4)}`) return true
  if (/^increas[a-z]+$/.test(word) && other === `de${word.slice(2)}`) return true
  if (!/^[a-z]{5,}$/.test(other)) return false
  if (word === `a${other}`) return !/^[aeiou]/.test(other)
  return word.slice(2) === other && /^(?:in|un|de|im[bmp]|irr|ill|an[aeiou])/.test(word)
}

function tokenMatches(
  userToken: string,
  expectedToken: string,
) {
  if (userToken === expectedToken) {
    return true
  }

  const minimumLength = Math.min(
    userToken.length,
    expectedToken.length,
  )

  if (minimumLength < 6) {
    return false
  }

  // Ignore one terminal period only for the opposition check.
  const word = userToken.replace(/\.$/, '')
  const reference = expectedToken.replace(/\.$/, '')
  if (hasOpposingPrefix(word, reference) || hasOpposingPrefix(reference, word)) {
    return false
  }

  const allowedDistance =
    minimumLength >= 9 ? 2 : 1

  return (
    levenshteinDistance(
      userToken,
      expectedToken,
    ) <= allowedDistance
  )
}

function sequenceMatches(
  userTokens: string[],
  aliasTokens: string[],
) {
  if (
    aliasTokens.length === 0 ||
    userTokens.length < aliasTokens.length
  ) {
    return false
  }

  for (
    let start = 0;
    start <=
    userTokens.length - aliasTokens.length;
    start += 1
  ) {
    const matches =
      aliasTokens.every(
        (expectedToken, offset) =>
          tokenMatches(
            userTokens[start + offset],
            expectedToken,
          ),
      )

    if (matches) {
      return true
    }
  }

  return false
}

function aliasMatches(
  userAnswer: string,
  alias: string,
) {
  return sequenceMatches(
    tokenize(userAnswer),
    tokenize(alias),
  )
}

function hasUnexpectedNegation(
  answer: string,
  expectedAnswer: string,
) {
  const answerTokens = tokenize(answer)
  const expectedTokens = new Set(
    tokenize(expectedAnswer),
  )

  return answerTokens.some(
    (token) =>
      NEGATION_WORDS.has(token) &&
      !expectedTokens.has(token),
  )
}

function legacyAnswerMatches(
  userAnswer: string,
  acceptedAnswer: string,
) {
  if (userAnswer === acceptedAnswer) {
    return true
  }

  if (
    removeSimplePlural(userAnswer) ===
    removeSimplePlural(acceptedAnswer)
  ) {
    return true
  }

  const acceptedTokens =
    acceptedAnswer.split(' ')

  if (acceptedTokens.length !== 1) {
    return false
  }

  const token = acceptedTokens[0]
  const usefulToken =
    token.length >= 4 ||
    /^\d+$/.test(token)

  return (
    usefulToken &&
    userAnswer.split(' ').includes(token)
  )
}

function gradeLegacyAnswer(
  question: ShortAnswerQuestion,
  answer: string,
): ShortAnswerGrade {
  const acceptedAnswers = [
    question.correct_answer,
    ...question.accepted_answers,
  ]
    .map(normalizeShortAnswer)
    .filter(
      (value, index, array) =>
        value.length > 0 &&
        array.indexOf(value) === index,
    )

  const normalizedUser =
    normalizeShortAnswer(answer)

  const correct = acceptedAnswers.some(
    (acceptedAnswer) =>
      legacyAnswerMatches(
        normalizedUser,
        acceptedAnswer,
      ),
  )

  return {
    correct,
    matchedGroups: correct ? 1 : 0,
    requiredGroups: 1,
    totalGroups: 1,
    borderline: false,
    feedback: correct
      ? 'Answer matched the expected response.'
      : 'Answer did not match an accepted response.',
  }
}

// Explicit, bounded linguistic equivalences for naming broad functions. Do not
// stem arbitrary verbs or discard a specific object (e.g. "protects the heart").
const FUNCTION_LABELS = new Map<string, string>([
  ...[
    'support', 'supports', 'supporting',
    'support the body', 'supports the body', 'supporting the body',
    'support body', 'supports body', 'supporting body',
    'support of the body', 'body support',
  ].map((phrase) => [phrase, 'support'] as const),
  ...[
    'protection', 'protect', 'protects', 'protecting',
    'protect the body', 'protects the body', 'protecting the body',
    'protect body', 'protects body', 'protecting body',
    'protection of the body', 'body protection',
  ].map((phrase) => [phrase, 'protection'] as const),
  ...[
    'movement', 'move', 'moves', 'moving',
    'enable movement', 'enables movement', 'enabling movement',
    'allow movement', 'allows movement', 'allowing movement',
  ].map((phrase) => [phrase, 'movement'] as const),
])

const NON_POSITIVE_FUNCTION_TEXT = /\b(?:not|no|never|without|or|either|neither|nor|except|instead|but|cannot|cant|dont|doesnt|isnt|arent|wasnt|werent|didnt)\b|n['’]t\b/i

// A name is sufficient only for a simple, unordered identification task.
// Constrain the entire request, including modifiers after the subject.
const FUNCTION_REQUEST = /^(?:(?:what|which) (?:(?:is|are|was|were) )?|(?:name|identify|give|list|state) )(?:(?:the|a|an|any|one|two|three|four|five|another|additional|other|main|primary|key|major|basic|general|important) ){0,5}(?:functions?|roles?)\b/
const NEEDS_DETAIL = /\b(?:why|how|with|and|plus|include\w*|including|expla\w*|describ\w*|descript\w*|elaborat\w*|detail\w*|justif\w*|compar\w*|examples?|reasons?|reasoning|evidence|illustrat\w*|discuss\w*|rationale\w*)\b/
const NEEDS_ORDER = /\b(?:respectively|sequen\w*|order\w*|chronolog\w*|alphabet\w*|numerical\w*|ascend\w*|descend\w*|reverse\w*|first|second|then|followed by|rank\w*)\b/

function asksForFunctionLabel(stem: string | undefined) {
  if (!stem) return false
  const text = stem.toLowerCase().trim().replace(/\s+/g, ' ')
    .replace(/\b(?:give both )?in any order[.!?]?$/, '')
    .replace(/\bin order (to|for)\b/g, '$1')
  const clauses = text.split(/[.!?]+/).map((part) => part.trim()).filter(Boolean)
  const prompt = clauses.pop()
  if (!prompt || !FUNCTION_REQUEST.test(prompt) || NON_POSITIVE_FUNCTION_TEXT.test(prompt)) return false
  // A preceding scenario may state a claim, but not assign a second task.
  if (clauses.some((part) => /^(?:what|which|who|where|when|name|identify|give|list|state)\b/.test(part)) ||
      (text.match(/\?/g) ?? []).length > 1 || NEEDS_ORDER.test(text) || NEEDS_DETAIL.test(prompt)) return false
  if (clauses.some((part) => /\b(?:expla\w*|describ\w*|justif\w*|elaborat\w*|examples?|evidence|why|how)\b/.test(part))) return false

  const rest = prompt.replace(FUNCTION_REQUEST, '').trim()
  return !rest ||
    /^(?:of|for) (?:[a-z-]+ ){0,4}[a-z-]+$/.test(rest) ||
    /^(?:do|does|did|can) (?:[a-z-]+ ){1,5}(?:perform|serve|provide|have|play|fulfill)$/.test(rest) ||
    /^(?:from (?:[a-z-]+ ){1,5})?(?:should|can|must|could) (?:[a-z-]+ ){1,4}(?:name|identify|give|list|state)$/.test(rest) ||
    /^to (?:refute|correct|challenge) (?:this|that|the) (?:claim|statement)$/.test(rest)
}

function plainFunctionPhrase(value: string) {
  const phrase = value.trim().toLowerCase().replace(/\.$/, '').trim()
  return /^[a-z]+(?:[ \t]+[a-z]+)*$/.test(phrase)
    ? phrase.replace(/[ \t]+/g, ' ')
    : null
}

function boundedFunctionLabel(value: string) {
  const phrase = plainFunctionPhrase(value)
  return phrase === null ? undefined : FUNCTION_LABELS.get(phrase)
}

type FunctionListMatch = { matchedGroups: number; ambiguous: boolean }

function matchesFunctionItem(phrase: string, alias: string) {
  const expected = plainFunctionPhrase(alias)
  if (expected === null) return false
  const label = FUNCTION_LABELS.get(phrase)
  if (label !== undefined && FUNCTION_LABELS.has(expected)) {
    return FUNCTION_LABELS.get(expected) === label
  }
  // Preserve spelling tolerance only against the original whole phrase.
  // Never manufacture a new fuzzy alias from an inferred label.
  const tokens = phrase.split(' ')
  const reference = expected.split(' ')
  return tokens.length === reference.length && sequenceMatches(tokens, reference)
}

function matchConciseFunctionList(
  question: ShortAnswerQuestion,
  answer: string,
  groups: string[][],
): FunctionListMatch | null {
  if (!asksForFunctionLabel(question.question) ||
      !groups.some((group) => group.some((alias) => boundedFunctionLabel(alias) !== undefined)) ||
      [question.correct_answer, ...groups.flat()].some((alias) => NON_POSITIVE_FUNCTION_TEXT.test(alias))) {
    return null
  }

  // Do not promote alternative, qualified, or negated answers. The existing
  // rubric may otherwise find a positive token inside a contradictory phrase.
  if (NON_POSITIVE_FUNCTION_TEXT.test(answer) || /[/|]/.test(answer)) {
    return { matchedGroups: 0, ambiguous: true }
  }

  const text = answer.trim().toLowerCase().replace(/\.$/, '').trim()
  const parts = text.split(/\s*,\s*(?:and\s+)?|\s+and\s+/)
  const phrases = parts.map((part) => part.includes('.') ? null : plainFunctionPhrase(part))
  const labels = phrases.map((phrase) => phrase === null ? undefined : FUNCTION_LABELS.get(phrase))
  if (!labels.some((label) => label !== undefined)) {
    // Two or more bare labels without a list separator do not establish an
    // explicit unordered list, even if an older substring alias could match.
    const words = plainFunctionPhrase(text)?.split(' ') ?? []
    if (words.length > 1 && words.every((word) => FUNCTION_LABELS.has(word))) {
      return { matchedGroups: 0, ambiguous: true }
    }
    // Preserve the prior matcher for full prose and other genuine aliases;
    // only the concise function-label path gains this exact-list equivalence.
    return null
  }

  const matched = new Set<number>()
  for (let index = 0; index < phrases.length; index += 1) {
    const phrase = phrases[index]
    if (phrase === null) return { matchedGroups: 0, ambiguous: true }
    const candidates = groups.flatMap((group, groupIndex) =>
      group.some((alias) => matchesFunctionItem(phrase, alias))
        ? [groupIndex] : [],
    )
    if (candidates.length !== 1 || matched.has(candidates[0])) {
      return { matchedGroups: 0, ambiguous: true }
    }
    matched.add(candidates[0])
  }
  return { matchedGroups: matched.size, ambiguous: false }
}

function isPlainConcept(value: string) {
  return !/\b[A-Za-z]-[A-Za-z]\b/.test(value) && value.split(' ').every((word) =>
    /^(?:[A-Z]-)?[A-Z]?[a-z]+(?:-[A-Z]?[a-z]+)*$/.test(word))
}

function matchesWholeConcept(phrase: string, alias: string) {
  // Hyphens must be literal. Otherwise use the ordinary spelling and typo
  // rules, with equal token counts so a substring cannot earn new credit.
  if (phrase.includes('-') || alias.includes('-')) return phrase === alias
  const actual = tokenize(phrase)
  const expected = tokenize(alias)
  return actual.length === expected.length && sequenceMatches(actual, expected)
}

function matchPeriodTerminatedConcepts(
  answer: string,
  groups: string[][],
  correctAnswer: string,
) {
  const text = answer.trim()
  if (!/[a-zA-Z]{3}\.$/.test(text) || NON_POSITIVE_FUNCTION_TEXT.test(text) ||
      /\b(?:unless|rather|only|minus|exclude|excluding|excluded|versus|vs)\b/i.test(text)) return 0
  const candidate = text.slice(0, -1).replace(/[ \t]+/g, ' ')
  if (!candidate.split(', ').every(isPlainConcept)) return 0

  // A plain spelling in the key can confirm a capitalized alias. Retain
  // internal "and" and leave acronyms uppercase so they cannot confirm it.
  const canonical = correctAnswer.trim().replace(/\.$/, '').replace(/[ \t]+/g, ' ')
    .split(/, (?:and )?/i).map((item) => item.split(/ and /i)
      .map((part) => isPlainConcept(part) ? part.toLowerCase() : part).join(' and '))
  const aliases = new Map<number, { key: string; group: number; plain: boolean }[]>()
  for (const [group, terms] of groups.entries()) {
    for (const term of terms) {
      const value = term.replace(/[ \t]+/g, ' ')
      if (!/^[A-Za-z]+(?:[ -][A-Za-z]+)*$/.test(value)) continue
      const key = value.toLowerCase()
      const plain = isPlainConcept(value) ||
        canonical.some((item) => ` and ${item} and `.includes(` and ${key} and `))
      const width = key.split(' ').length
      const entries = aliases.get(width) ?? []
      entries.push({ key, group, plain })
      aliases.set(width, entries)
    }
  }

  // "and" may belong to a term. Try each alias width once per reachable
  // boundary, retaining one distinct-group path or null for ambiguity.
  const words = candidate.toLowerCase().replace(/, (?:and )?/g, ' , ').split(' ')
  words.push(',')
  const paths = new Map<number, Set<number> | null>([[0, new Set()]])
  for (let start = 0; start < words.length; start++) {
    const prior = paths.get(start)
    if (prior === undefined) continue
    for (const [width, terms] of aliases) {
      const end = start + width
      if (words[end] !== ',' && words[end] !== 'and') continue
      const phrase = words.slice(start, end).join(' ')
      if (phrase.includes(',')) continue
      const matches = terms.filter(({ key }) => matchesWholeConcept(phrase, key))
      if (!matches.length) continue
      const group = matches[0].group
      if (!prior || prior.has(group) || paths.has(end + 1) ||
          matches.some((term) => term.group !== group) || !matches.some((term) => term.plain)) {
        paths.set(end + 1, null)
      } else {
        paths.set(end + 1, new Set(prior).add(group))
      }
    }
  }
  return paths.get(words.length)?.size ?? 0
}

function gradeConceptAnswer(
  question: ShortAnswerQuestion,
  answer: string,
  grading: ShortAnswerGradingSpec,
): ShortAnswerGrade {
  const groups = grading.answer_groups
    .map(
      (group) =>
        group
          .map((value) => value.trim())
          .filter(Boolean),
    )
    .filter((group) => group.length > 0)

  if (groups.length === 0) {
    return gradeLegacyAnswer(
      question,
      answer,
    )
  }

  const requiredGroups = Math.min(
    Math.max(
      1,
      grading.required_group_count,
    ),
    groups.length,
  )

  const functionList = grading.grading_version === 2
    ? matchConciseFunctionList(question, answer, groups)
    : null
  let matchedGroups = functionList?.matchedGroups ?? groups.filter(
    (group) =>
      group.some((alias) =>
        aliasMatches(answer, alias),
      ),
  ).length
  if (functionList === null && matchedGroups < requiredGroups && grading.grading_version === 2) {
    const completeMatches = matchPeriodTerminatedConcepts(answer, groups, question.correct_answer)
    if (completeMatches >= requiredGroups) matchedGroups = completeMatches
  }

  const unexpectedNegation = hasUnexpectedNegation(
      answer,
      question.correct_answer,
    )
  // Ambiguous lists already have zero matches. Only relevant overlap or
  // the existing negation check should route them into semantic review.
  const borderline = unexpectedNegation

  const correct =
    matchedGroups >= requiredGroups &&
    !borderline

  const feedback = unexpectedNegation
    ? 'The answer contains negation, so its meaning is ambiguous for automatic grading.'
    : functionList?.ambiguous
      ? 'Name each requested function once and separate multiple answers with commas or “and”.'
      : `Matched ${matchedGroups} of ${requiredGroups} required concepts.`

  return {
    correct,
    matchedGroups,
    requiredGroups,
    totalGroups: groups.length,
    borderline,
    feedback,
  }
}

function gradeNumericAnswer(
  answer: string,
  grading: ShortAnswerGradingSpec,
): ShortAnswerGrade {
  const measurement =
    compareNumericMeasurement(
      answer,
      grading.numeric_unit,
    )
  const tolerance = Math.max(
    0,
    grading.numeric_tolerance,
  )

  const value =
    measurement.valueInExpectedUnit

  const correct =
    measurement.status === 'ok' &&
    value !== null &&
    Math.abs(
      value - grading.numeric_value,
    ) <= tolerance

  let feedback: string

  if (measurement.status === 'no_number') {
    feedback =
      'No numeric value was detected in the answer.'
  } else if (
    measurement.status === 'missing_unit'
  ) {
    feedback = `Include the expected unit (${measurement.expectedUnit}).`
  } else if (
    measurement.status === 'unexpected_unit'
  ) {
    feedback =
      'This answer is expected to be unitless.'
  } else if (
    measurement.status === 'incompatible_unit'
  ) {
    feedback = `The supplied unit is not compatible with the expected unit (${measurement.expectedUnit}).`
  } else if (correct) {
    feedback = measurement.converted
      ? 'Numeric answer is correct after unit conversion and within the accepted tolerance.'
      : 'Numeric answer is within the accepted tolerance.'
  } else {
    feedback =
      'Numeric answer is outside the accepted value or tolerance.'
  }

  return {
    correct,
    matchedGroups: correct ? 1 : 0,
    requiredGroups: 1,
    totalGroups: 1,
    borderline: false,
    feedback,
  }
}

function gradeExactAnswer(
  question: ShortAnswerQuestion,
  answer: string,
): ShortAnswerGrade {
  const normalizedUser =
    normalizeShortAnswer(answer)

  const acceptedAnswers = [
    question.correct_answer,
    ...question.accepted_answers,
  ]
    .map(normalizeShortAnswer)
    .filter(Boolean)

  const correct = acceptedAnswers.includes(
    normalizedUser,
  )

  return {
    correct,
    matchedGroups: correct ? 1 : 0,
    requiredGroups: 1,
    totalGroups: 1,
    borderline: false,
    feedback: correct
      ? 'Answer matched an accepted exact response.'
      : 'Answer did not match an accepted exact response.',
  }
}

export function gradeShortAnswer(
  question: ShortAnswerQuestion,
  answer: string,
): ShortAnswerGrade {
  const grading = question.grading

  if (
    !grading ||
    grading.grading_version < 2 ||
    grading.grading_mode === 'none'
  ) {
    return gradeLegacyAnswer(
      question,
      answer,
    )
  }

  if (grading.grading_mode === 'numeric') {
    return gradeNumericAnswer(
      answer,
      grading,
    )
  }

  if (grading.grading_mode === 'exact') {
    return gradeExactAnswer(
      question,
      answer,
    )
  }

  return gradeConceptAnswer(
    question,
    answer,
    grading,
  )
}
