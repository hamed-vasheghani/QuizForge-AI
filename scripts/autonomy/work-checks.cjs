'use strict'

// This CLI records evidence claims only. The coordinator owns persistence,
// selection, retry limits and reference validation. No input is executed.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const {
  BLOCKER_CODES, MAX_ATTEMPTS, MAX_SELECTIONS, createWorkflow, loadCheckpoint, transitionAndSave,
} = require('./integration-coordinator.cjs')

const limit = Math.floor(MAX_SELECTIONS / MAX_ATTEMPTS)
const usage = `node scripts/autonomy/work-checks.cjs COMMAND FILE ...
  start  FILE OBJECTIVE "observable outcome" ["another outcome" ...]
  status FILE CURRENT_SHA                       (resume is a read-only alias)
  pass   FILE CURRENT_SHA check-01 TESTED_SHA EVIDENCE
  block  FILE CURRENT_SHA check-01 CODE EVIDENCE
  retry  FILE CURRENT_SHA check-01 NEW_EVIDENCE

Use a new NAME.work-checks.json in an existing private directory outside the
checkout. Use a lowercase objective slug and 1–${limit} distinct criteria. Omit
secrets and private data. For CURRENT_SHA use HEAD to read the local Git commit
or supply the full current SHA from a fresh GitHub read for a remote review.
Record passes only for the tested commit. If it changes, retain the old file
and start a new one to recheck every criterion. Evidence can be a test path
(e.g. scripts/ci/test_design_rules.py#case) or a GitHub PR, commit or run URL.
Blocker codes include ${BLOCKER_CODES.join(', ')}.
Records are local claims. Independently verify them before relying on them.`

const checkId = index => `check-${String(index + 1).padStart(2, '0')}`

async function privateFile(input, starting) {
  const dir = await fs.realpath(path.dirname(input))
  const relative = path.relative(path.resolve(__dirname, '../..'), dir)
  if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
    throw new Error('Keep work checks outside the checkout')
  }
  const file = path.join(dir, path.basename(input))
  if (!/^[a-z0-9][a-z0-9_-]*\.work-checks\.json$/i.test(path.basename(file))) {
    throw new Error('Use NAME.work-checks.json')
  }
  const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (starting && stat) throw new Error('Checkpoint already exists. Resume it or choose a new file')
  if (!starting && !stat?.isFile()) throw new Error('Expected an existing regular checkpoint file')
  return file
}

function checkContract(state) {
  const { tasks, objectiveId } = state
  if (!tasks.length || tasks.length > limit || !objectiveId.startsWith(`checks-${tasks.length}-`) ||
      state.maxSelections !== tasks.length * MAX_ATTEMPTS || state.automaticMergePolicy.status !== 'disabled' ||
      state.automaticMergeEvents.length || new Set(tasks.map(t => t.title)).size !== tasks.length ||
      tasks.some((t, i) => t.id !== checkId(i) || t.kind !== 'work' || t.pr || t.dependencies.length ||
        t.candidateHeadSha || t.rejection || /[\p{Cc}\p{Cf}]/u.test(t.title) ||
        !['ready', 'running', 'completed', 'blocked'].includes(t.status))) {
    throw new Error('Expected a dedicated work-checks file with distinct single-line criteria')
  }
}

async function run([command, input, ...args]) {
  if (command === '--help') return console.log(usage)
  const arity = { status: 1, resume: 1, pass: 4, block: 4, retry: 3 }
  if (!input || (command !== 'start' && arity[command] !== args.length)) throw new Error(usage)
  const file = await privateFile(input, command === 'start')
  let state, stale = false
  if (command === 'start') {
    const [objective, ...criteria] = args
    if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(objective ?? '') || !criteria.length || criteria.length > limit) {
      throw new Error(usage)
    }
    state = createWorkflow({
      objectiveId: `checks-${criteria.length}-${objective}`,
      maxSelections: criteria.length * MAX_ATTEMPTS,
      tasks: criteria.map((title, i) => ({ id: checkId(i), title })),
    })
    checkContract(state)
    await transitionAndSave(file, state, { type: 'begin' })
  } else {
    const [current, taskId, detail, evidenceRef] = args
    const head = current === 'HEAD'
      ? execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim()
      : current
    if (!/^[a-f0-9]{40}$/.test(head) || /^0+$/.test(head)) throw new Error('Supply the current full commit SHA')
    state = await loadCheckpoint(file)
    checkContract(state)
    stale = state.tasks.some(t => t.status === 'completed' && (t.result.commitSha !== head ||
      !state.events.some(e => e.type === 'task_completed' && e.taskId === t.id &&
        e.commitSha === head && e.evidenceRef === t.result.evidenceRef)))
    if (stale) {
      console.error('Missing or stale commit evidence. Recheck all criteria in a new file')
      process.exitCode = 1
    }
    if (command === 'pass' && detail !== head) throw new Error('Tested commit differs from the current commit')
    if (command === 'pass' && state.events.some(e =>
      e.type === 'task_blocked' && e.taskId === taskId && e.evidenceRef === evidenceRef)) {
      throw new Error('A pass requires evidence distinct from the failed check')
    }
    const update = {
      pass: { type: 'complete', payload: { commitSha: detail, evidenceRef } },
      block: { type: 'block', payload: { blockerCode: detail, evidenceRef } },
      retry: { type: 'retry', payload: { evidenceRef: detail } },
    }[command]
    if (update && !stale) await transitionAndSave(file, state, { ...update, taskId })
  }
  const { objectiveId, revision, status, selectedTaskId, tasks } = state
  const checks = tasks.map(({ id, title, status, attempts, blockerCode, retryExhausted, evidenceRefs, result }) =>
    ({ id, title, status: stale && result ? 'stale' : status, attempts, blockerCode, retryExhausted, evidenceRefs, result }))
  console.log(JSON.stringify({
    objectiveId, revision, status: stale ? 'stale' : status, selectedTaskId: stale ? null : selectedTaskId, checks,
  }, null, 2))
}

run(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
