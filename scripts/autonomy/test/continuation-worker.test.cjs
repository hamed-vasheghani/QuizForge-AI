'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFileSync } = require('node:child_process')
const { openRun, status, run, patch } = require('../agent-runner.cjs')
const { drain, validateBatch } = require('../continuation-worker.cjs')
const { supportedPaths } = require('../isolated-checks.cjs')

const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const job = path => ({ goal: 'Add a comment', minutes: 5, calls: 10,
  files: [{ path, includes: ['// checked'], excludes: [] }] })
const spec = (count = 1) => ({ minutes: 30, baseSha: sha, afterId: 10, jobs: supportedPaths.slice(0, count).map(job) })
const signal = { sha, id: 11, pr: 1, base: 'main' }
const signals = async () => [signal]
function fixture(t, count = 1) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'))
  t.after(() => fs.rmSync(home, { force: true, recursive: true }))
  const open = (name, initial) => {
    const store = openRun(name, initial, home, true)
    t.after(() => store.close())
    return store
  }
  return { home, open, store: open('worker', spec(count)) }
}
function infer(role, _, data) {
  const path = data.files[0].path
  if (role === 'planner') return { tasks: [{ id: 'item', title: 'Mark', paths: [path], dependencies: [], specialist: null }] }
  if (role === 'developer') {
    const before = data.candidate ? '// checked' : data.source[path].slice(0, 120)
    const after = data.candidate ? '// checked again' : '// checked\n' + before
    return { edits: [{ path, before, after }] }
  }
  if (role === 'investigator') return { cause: 'Suite failed', strategy: 'Revise marker', safe: true }
  assert.ok(['reviewer', 'qa'].includes(role))
  return { pass: true, reason: 'Marker only' }
}
const execute = (child, check) => run(child, infer, check)
const pass = async (_, files) => ({ passed: true, suites: [Object.keys(files)[0].replace('.ts', '.test.ts')] })

test('unapproved commands, overlapping scopes, stale revisions and unlimited jobs rejected', () => {
  for (const bad of [{ command: 'bad' }, { minutes: 1441 }, { afterId: -1 }, { baseSha: '0'.repeat(40) },
    { jobs: [] }, { jobs: [job('backend/grading.py')] }, { jobs: [job(supportedPaths[0]), job(supportedPaths[0])] },
    { jobs: supportedPaths.map(path => ({ ...job(path), calls: 31 })) }]) {
    assert.throws(() => validateBatch({ ...spec(), ...bad }, sha))
  }
})

test('isolated failure goes through diagnosis, repair, retest and both critiques', async t => {
  const { store } = fixture(t)
  let checks = 0
  const result = await drain(store, execute, { signals, test: async (...args) => ++checks === 1
    ? { passed: false } : pass(...args) })
  assert.equal(result, 'needs_review')
  const item = store.read().jobs[0]
  assert.deepEqual(item.history.map(e => e.role), ['planner','developer','investigator','developer','reviewer','qa'])
  assert.equal(checks, 2)
  assert.match(patch(item), /checked again/)
  assert.equal(status(store.read()).jobs[0].patchSha256.length, 64)
  assert.equal(await drain(store, assert.fail, { signals: assert.fail }), 'needs_review')
})

test('bounded failure permits a second independent proposal and never executes a write', async t => {
  const { store } = fixture(t, 2)
  await drain(store, execute, { signals, test: async (base, files) =>
    files[supportedPaths[0]] ? { passed: false } : pass(base, files) })
  const batch = store.read()
  assert.equal(batch.status, 'blocked')
  assert.deepEqual(batch.jobs.map(j => j.status), ['blocked', 'needs_review'])
  assert.ok(batch.jobs.every(j => !j.publication))
})

test('restart resumes after a debited call, never replaying a claim or extending time', async t => {
  const { store, open } = fixture(t)
  const fail = async () => { throw new Error('offline') }
  await assert.rejects(drain(store, child => run(child, fail), { signals }), /offline/)
  const prior = store.read()
  assert.equal(prior.status, 'interrupted')
  const reopened = open('worker')
  assert.equal(await drain(reopened, execute, { signals: assert.fail, test: pass }), 'needs_review')
  const state = reopened.read()
  assert.equal(state.jobs[0].deadline, prior.jobs[0].deadline)
  assert.equal(state.jobs[0].calls, 5)
  const other = open('another', spec())
  const result = await drain(other, assert.fail, { signals, pause: () => other.stop() })
  assert.equal(result, 'stopped')
  assert.equal(other.read().cursor, signal.id)
  assert.ok(!other.read().signal)
})

test('stop discards in-flight tests and an expired window cannot call the model', async t => {
  const { store, open } = fixture(t)
  const controller = open('worker')
  assert.equal(await drain(store, execute, { signals, test: async () => {
    controller.stop()
    return { passed: true }
  } }), 'stopped')
  assert.equal(store.read().jobs[0].history.at(-1).result, 'interrupted')
  const expired = open('late', spec())
  expired.save({ ...expired.read(), deadline: 0 })
  assert.equal(await drain(expired, assert.fail, { signals: assert.fail }), 'expired')
})

test('an unavailable source cannot release a job or spin without limits', async t => {
  const { store } = fixture(t)
  let count = 0
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const outcome = await drain(store, assert.fail, { signals: async () => { count++; throw new Error() },
    pause: () => t.mock.timers.tick(15 * 60000) })
  assert.equal(outcome, 'expired')
  assert.equal(count, 2)
})

test('prepare validates a local batch without starting a service, and stop survives resume', t => {
  const { home } = fixture(t)
  const input = path.join(home, 'batch.json')
  fs.writeFileSync(input, JSON.stringify(spec()))
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['scripts/autonomy/agent-runner.cjs', ...args],
    { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } }))
  const waiting = cli('prepare', 'offline', input).jobs[0]
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.deadline, null)
  assert.equal(cli('stop', 'offline').status, 'stopped')
  assert.equal(cli('resume', 'offline').status, 'stopped')
})

test('unsupported merge exposes only a manual review cursor and never releases work', async t => {
  const { UnsupportedMerge } = require('../continuation-source.cjs')
  const { store } = fixture(t)
  assert.equal(await drain(store, assert.fail, { signals: async () => { throw new UnsupportedMerge(11) } }), 'manual_signal_review')
  assert.equal(status(store.read()).blockedComment, 11)
  assert.equal(status(store.read()).cursor, 10)
})
