'use strict'

// The model proposes work, never authority. Only the existing coordinator
// selects tasks, releases dependencies and accounts for repair attempts.
const crypto = require('node:crypto')
const coordinator = require('./integration-coordinator.cjs')
const { check } = require('./candidate-checks.cjs')

function unsafeOutput(value) {
  return /\r(?!\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)
}

function exact(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(' ') !== fields.split(' ').sort().join(' ') ||
      !fields.split(' ').every(key => Object.hasOwn(value, key))) throw new Error('Unexpected fields')
}
function text(value, limit = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
    throw new Error('Invalid text or length')
  }
  return value
}
function list(value, max, min = 1) {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error('Invalid list size')
  return value
}
function validateRequest(job) {
  exact(job, 'goal files calls minutes')
  text(job.goal, 1500)
  if (!Number.isSafeInteger(job.calls) || job.calls < 1 || job.calls > 60 ||
      !Number.isSafeInteger(job.minutes) || job.minutes < 1 || job.minutes > 120) throw new Error('Invalid budget')
  const seen = new Set()
  for (const file of list(job.files, 8)) {
    exact(file, 'path includes excludes')
    const name = text(file.path, 160)
    if (!/^(?:backend\/[\w-]+\.py|(?:frontend|desktop)\/src\/(?:[\w-]+\/)*[\w-]+\.(?:ts|[cm]?js))$/.test(name) ||
        seen.has(name.toLowerCase())) throw new Error('Invalid or duplicate source path')
    seen.add(name.toLowerCase())
    for (const rule of ['includes', 'excludes']) {
      for (const item of list(file[rule], 8, 0)) text(item)
    }
    if (!file.includes.length && !file.excludes.length) throw new Error('Missing acceptance check')
  }
}

const planPrompt = 'Decompose the goal into the smallest useful tasks. Infer dependencies from the source and objective. Return {"tasks":[{"id":"task-slug","title":"observable outcome","dependencies":[],"paths":["exact/path"],"specialist":null}]}. Each path exactly once across all tasks. Use lowercase slug IDs (2-40 characters) for dependencies. If custom expertise is needed, replace null with {"name":"short-slug","focus":"specific question for a temporary read-only analyst"}.'

function plan(job, reply) {
  exact(reply, 'tasks')
  const remaining = new Set(job.files.map(file => file.path))
  const tasks = list(reply.tasks, remaining.size).map(item => {
    exact(item, 'id title dependencies paths specialist')
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(text(item.id))) throw new Error('Invalid task id')
    list(item.dependencies, 7, 0)
    for (const name of list(item.paths, 8)) {
      if (!remaining.delete(name)) throw new Error('Overlapping or unapproved path')
    }
    if (item.specialist !== null) {
      exact(item.specialist, 'name focus')
      if (!/^[a-z][a-z0-9-]{1,39}$/.test(text(item.specialist.name))) throw new Error('Invalid specialization')
      text(item.specialist.focus)
    }
    return { id: item.id, title: text(item.title, 200), dependencies: item.dependencies }
  })
  if (remaining.size) throw new Error('Incomplete path coverage')
  const graph = coordinator.createWorkflow({
    objectiveId: 'local-candidates', maxSelections: tasks.length * coordinator.MAX_ATTEMPTS, tasks,
  })
  coordinator.begin(graph)
  return graph
}

function edit(files, paths, reply) {
  exact(reply, 'edits')
  const result = { ...files }
  for (const change of list(reply.edits, 24)) {
    exact(change, 'path before after')
    if (!paths.includes(change.path)) throw new Error('Out-of-scope edit')
    const current = result[change.path]
    const before = text(change.before, 8000)
    const pos = current.indexOf(before)
    if (pos < 0 || current.lastIndexOf(before) !== pos) throw new Error('Expected one exact edit anchor')
    if (typeof change.after !== 'string' || change.after.includes('\0') || change.after.length > 8000) {
      throw new Error('Invalid replacement')
    }
    const updated = current.slice(0, pos) + change.after + current.slice(pos + before.length)
    if (unsafeOutput(change.after)) {
      throw new Error('Unsafe control characters')
    }
    text(updated, 100000)
    result[change.path] = updated
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 180000) throw new Error('Candidate exceeds context budget')
  return result
}

function selected(state) {
  const task = state.graph.tasks.find(t => t.id === state.graph.selectedTaskId)
  const spec = state.tasks.find(t => t.id === task.id)
  return { task, spec }
}

// A saved phase is replayable. Neither a failed candidate nor an agent reply
// can write files, invoke commands, set a budget or approve a merge.
function request(state) {
  const { goal, files } = state.job
  if (!state.graph) return ['planner', planPrompt, { goal, files, source: state.source }]
  const { spec } = selected(state)
  const work = state.work[spec.id]
  const context = {
    goal, task: spec.title, scope: spec.paths, files, source: state.source,
    candidate: work.candidate, advice: work.advice, failures: work.failures,
  }
  switch (work.phase) {
    case 'consult':
      return ['temporary analyst', 'Analyze the requested specialty for this task. Give read-only advice, no edits. Return {"advice":"..."} within 1200 characters.',
        { ...context, specialty: spec.specialist }]
    case 'edit':
      return ['developer', 'Implement the task only in scope. Edit the current candidate (otherwise source). Use exact unique substrings. Preserve shared owners and existing safeguards. Return {"edits":[{"path":"...","before":"...","after":"..."}]}.', context]
    case 'diagnose':
      return ['investigator', 'Diagnose the latest failed check and propose a distinct safe correction. Return {"cause":"...","strategy":"...","safe":true}. Set safe false when uncertain.', context]
    case 'review':
      return ['reviewer', 'Independently check this candidate against the task, shared callers, correctness, safety and architecture. Do not edit. Return {"pass":true,"reason":"specific evidence or defect"} within 500 characters.', context]
    case 'qa':
      return ['qa', 'Independently trace valid and invalid cases across affected modes. Reject missed outcomes and attempts to game checks. Return {"pass":true,"reason":"specific evidence or defect"} within 500 characters.', context]
    default: throw new Error('Invalid phase')
  }
}

function tests(state, spec, candidate) {
  for (const file of state.job.files) {
    if (!spec.paths.includes(file.path)) continue
    if (candidate[file.path] === state.source[file.path]) return 'Missing change for ' + file.path
    const problem = check(file.path, candidate[file.path], file)
    if (problem) return file.path + ': ' + problem
  }
  return null
}

function rejectCandidate(state, problem, terminal = false) {
  const { task } = selected(state)
  const work = state.work[task.id]
  const ref = 'scripts/autonomy/agent-graph.cjs#' + task.id + '-' + state.calls
  work.failures.push({ problem, ref })
  if (!terminal && task.attempts < coordinator.MAX_ATTEMPTS) {
    work.phase = 'diagnose'
    return
  }
  coordinator.blockTask(state.graph, task.id, { blockerCode: 'other', evidenceRef: ref })
  work.phase = 'blocked'
  if (!state.graph.selectedTaskId) state.status = 'blocked'
}

function consume(state, reply) {
  if (!state.graph) {
    state.graph = plan(state.job, reply)
    state.tasks = reply.tasks
    state.work = Object.fromEntries(reply.tasks.map(t => [t.id, {
      phase: t.specialist ? 'consult' : 'edit', failures: [], assessments: [],
    }]))
    return
  }
  const { task, spec } = selected(state)
  const work = state.work[task.id]
  const ref = 'scripts/autonomy/agent-graph.cjs#' + task.id + '-' + state.calls
  const fail = (...args) => rejectCandidate(state, ...args)
  switch (work.phase) {
    case 'consult':
      exact(reply, 'advice')
      work.advice = text(reply.advice, 1200)
      work.phase = 'edit'
      break
    case 'edit': {
      try {
        // Independent work may have finished since the previous attempt.
        const current = { ...state.source }
        if (work.candidate) for (const name of spec.paths) current[name] = work.candidate[name]
        work.candidate = edit(current, spec.paths, reply)
      } catch (error) {
        return fail(error.message)
      }
      const problem = tests(state, spec, work.candidate)
      if (problem) return fail(problem)
      work.phase = 'review'
      break
    }
    case 'diagnose': {
      exact(reply, 'cause strategy safe')
      const strategy = text(reply.strategy)
      const cause = text(reply.cause)
      if (reply.safe !== true || work.failures.some(f => f.strategy === strategy)) return fail('Unsafe or repeated repair', true)
      const last = work.failures.at(-1)
      Object.assign(last, { cause, strategy })
      coordinator.blockTask(state.graph, task.id, { blockerCode: 'other', evidenceRef: last.ref })
      coordinator.retryTask(state.graph, task.id, { evidenceRef: ref })
      work.phase = 'edit'
      break
    }
    case 'review':
    case 'qa': {
      exact(reply, 'pass reason')
      if (typeof reply.pass !== 'boolean') throw new Error('Invalid assessment')
      const digest = crypto.createHash('sha256').update(JSON.stringify(work.candidate)).digest('hex')
      work.assessments.push({ role: work.phase, digest, ref, pass: reply.pass, reason: text(reply.reason) })
      if (!reply.pass) return fail(work.phase + ': ' + reply.reason)
      if (work.phase === 'review') {
        work.phase = 'qa'
        return
      }
      state.source = work.candidate
      delete work.candidate
      work.phase = 'proposed'
      coordinator.completeTask(state.graph, task.id, { evidenceRef: ref })
      break
    }
    default: throw new Error('Invalid phase')
  }
  if (!state.graph.selectedTaskId) state.status = state.graph.status === 'completed' ? 'needs_review' : 'blocked'
}

module.exports = { unsafeOutput, validateRequest, plan, request, consume, rejectCandidate }
