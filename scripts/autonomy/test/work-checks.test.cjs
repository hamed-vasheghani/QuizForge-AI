'use strict'

const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createWorkflow, MAX_ATTEMPTS, MAX_SELECTIONS } = require('../integration-coordinator.cjs')

const script = path.resolve(__dirname, '../work-checks.cjs')
const head = 'a'.repeat(40)
const other = 'b'.repeat(40)
const ref = 'scripts/autonomy/test/work-checks.test.cjs'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-checks-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'demo.work-checks.json')
  function invoke(command, ...args) {
    return spawnSync(process.execPath, [script, command, file, ...args], { encoding: 'utf8' })
  }
  function run(...args) {
    const result = invoke(...args)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  function reject(pattern, ...args) {
    const before = fs.existsSync(file) && fs.readFileSync(file, 'utf8')
    const result = invoke(...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, pattern)
    assert.equal(fs.existsSync(file) && fs.readFileSync(file, 'utf8'), before)
    return result.stdout
  }
  return { file, run, reject }
}

test('resume preserves partial progress and only current evidence completes the contract', t => {
  const { run, reject } = fixture(t)
  const initial = run('start', 'grading', 'Mixed accepts a final period', 'Practice rejects a missing term')
  assert.equal(initial.selectedTaskId, 'check-01')
  reject(/active selected/, 'pass', head, 'check-02', head, ref)
  reject(/differs/, 'pass', head, 'check-01', other, ref)
  reject(/allowlisted/, 'pass', head, 'check-01', head, 'npm test')
  const partial = run('pass', head, 'check-01', head, ref)
  assert.equal(partial.selectedTaskId, 'check-02')
  assert.deepEqual(run('resume', head), partial)
  reject(/stale/, 'pass', other, 'check-02', other, ref)
  reject(/active selected/, 'pass', head, 'check-01', head, ref)
  const done = run('pass', head, 'check-02', head, ref)
  assert.equal(done.status, 'completed')
  assert.deepEqual(done.checks.map(c => c.result.commitSha), [head, head])
  assert.deepEqual(run('status', head), done)
  const stale = JSON.parse(reject(/stale/, 'status', other))
  assert.equal(stale.status, 'stale')
  assert.equal(stale.checks[0].status, 'stale')
  assert.deepEqual(stale.checks[0].result, done.checks[0].result)
  reject(/already exists/, 'start', 'replacement', 'new criterion')
})

test('HEAD reads the checkout and still requires a separate tested revision', t => {
  const { run, reject } = fixture(t)
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  run('start', 'local', 'Check the local commit')
  reject(/differs/, 'pass', 'HEAD', 'check-01', 'HEAD', ref)
  const done = run('pass', 'HEAD', 'check-01', commit, ref)
  assert.equal(done.checks[0].result.commitSha, commit)
  assert.deepEqual(run('resume', 'HEAD'), done)
})

test('blocked checks allow other work and require fresh retry evidence within the budget', t => {
  const { run, reject } = fixture(t)
  run('start', 'checks', 'First', 'Second')
  const block = attempt => run('block', head, 'check-01', 'environment_failure', `${ref}#failure-${attempt}`)
  assert.equal(block(1).selectedTaskId, 'check-02')
  assert.equal(run('pass', head, 'check-02', head, ref).status, 'blocked')
  reject(/distinct/, 'retry', head, 'check-01', `${ref}#failure-1`)
  for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
    const resumed = run('retry', head, 'check-01', `${ref}#retry-${attempt}`)
    assert.equal(resumed.checks[0].attempts, attempt)
    reject(/distinct/, 'pass', head, 'check-01', head, `${ref}#failure-1`)
    block(attempt)
  }
  const result = run('status', head).checks[0]
  assert.equal(result.retryExhausted, true)
  assert.equal(result.blockerCode, 'environment_failure')
  assert.equal(result.evidenceRefs.length, MAX_ATTEMPTS * 2 - 1)
  reject(/not safely retryable/, 'retry', head, 'check-01', `${ref}#again`)
})

test('rejects malformed criteria, unsafe paths, unrelated workflows and incomplete evidence', t => {
  const { file, run, reject } = fixture(t)
  const limit = Math.floor(MAX_SELECTIONS / MAX_ATTEMPTS)
  const criteria = Array.from({ length: limit }, (_, i) => `case ${i}`)
  reject(/COMMAND/, 'start', 'demo')
  reject(/COMMAND/, 'start', 'demo', ...criteria, 'one too many')
  reject(/distinct/, 'start', 'demo', 'same', 'same')
  const inside = path.join(__dirname, 'reserved.work-checks.json')
  const invalid = spawnSync(process.execPath, [script, 'status', inside, head], { encoding: 'utf8' })
  assert.match(invalid.stderr, /outside the checkout/)
  assert.equal(run('start', 'demo', ...criteria).checks.length, limit)
  reject(/full commit/, 'status', 'abcdef')
  run('pass', head, 'check-01', head, ref)
  const state = JSON.parse(fs.readFileSync(file))
  delete state.tasks[0].result.commitSha
  fs.writeFileSync(file, JSON.stringify(state))
  reject(/Missing/, 'status', head)
  fs.writeFileSync(file, JSON.stringify(createWorkflow({ objectiveId: 'other' })))
  reject(/dedicated/, 'resume', head)
})
