'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { unsafeOutput, plan, validateRequest } = require('../agent-graph.cjs')
const { printable, openRun, run, patch, status } = require('../agent-runner.cjs')

const owner = 'backend/quiz_validation.py'
const client = 'frontend/src/lib/documentIdentity.ts'
const task = (id, file, dependencies = []) => ({ id, title: 'Add a comment', paths: [file], dependencies, specialist: null })
const first = task('owner', owner)
const second = task('client', client, ['owner'])
const spec = (paths = [owner]) => ({
  goal: 'Mark the shared behavior', calls: 20, minutes: 5,
  files: paths.map(path => ({ path, includes: ['shared behavior'], excludes: ['wrong marker'] })),
})
const edit = (before, after, path = owner) => ({ edits: [{ path, before, after }] })
const correct = edit('import math', 'import math  # shared behavior')
const approve = { pass: true, reason: 'Marker is present and executable code unchanged' }
const fix = { cause: 'Incorrect literal', strategy: 'Restore marker', safe: true }
const replies = (...values) => async () => {
  assert.ok(values.length, 'unexpected call')
  return values.shift()
}

function fixture(t, job = spec()) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'))
  t.after(() => fs.rmSync(home, { force: true, recursive: true }))
  const db = openRun('case', job, home)
  t.after(() => db.close())
  return { home, db }
}

test('plan is complete, acyclic and cannot grant new permissions', () => {
  const job = spec([owner, client])
  const reject = tasks => assert.throws(() => plan(job, { tasks }))
  reject([first])
  reject([first, second, first])
  reject([{ ...first, dependencies: ['client'] }, second])
  reject([first, { ...second, dependencies: ['unknown'] }])
  reject([{ ...first, kind: 'merge' }, second])
  reject([first, { ...second, specialist: { name: 'review', focus: 'Inspect', command: 'echo' } }])
  for (const name of ['.github/x.yml', 'backend/../secret.py', 'frontend/src/../../main.ts', '/tmp/file.py']) {
    assert.throws(() => validateRequest(spec([name])))
  }
  assert.throws(() => validateRequest({ ...job, calls: 61 }))
  assert.throws(() => validateRequest({ ...job, minutes: 121 }))
  assert.throws(() => validateRequest({ ...job, cmd: 'echo' }))
})

test('temporary specialist, diagnosis, corrected retest and dependent work yield a cleanly applicable patch', async t => {
  const { db } = fixture(t, spec([owner, client]))
  const specialist = { name: 'quiz-semantics', focus: 'Check the shared parser boundary' }
  const sequence = replies({ tasks: [second, { ...first, specialist }] }, { advice: 'Keep the parser intact' },
    edit('import math', 'import math  # wrong marker'), fix, edit('wrong marker', 'shared behavior'),
    approve, approve, edit('type UploadIdentityPayload', '// shared behavior\ntype UploadIdentityPayload', client), approve, approve)
  const roles = []
  const result = await run(db, async (role, _, data) => {
    roles.push(role)
    if (role === 'temporary analyst') assert.deepEqual(data.specialty, specialist)
    if (role === 'investigator') assert.match(data.failures[0].problem, /Missing required/)
    if (role === 'developer' && data.scope[0] === client) assert.match(data.source[owner], /shared behavior/)
    return sequence()
  })
  assert.equal(result, 'needs_review')
  assert.deepEqual(roles, ['planner', 'temporary analyst', 'developer', 'investigator', 'developer', 'reviewer', 'qa', 'developer', 'reviewer', 'qa'])
  const state = db.read()
  assert.equal(state.graph.tasks[1].attempts, 2)
  assert.equal(state.work.owner.assessments[0].digest, state.work.owner.assessments[1].digest)
  const diff = patch(state)
  assert.match(diff, /\+import math  # shared behavior/)
  execFileSync('git', ['apply', '--check', '-'], { input: diff, cwd: path.resolve(__dirname, '../../..') })
  assert.doesNotMatch(JSON.stringify(status(state)), /import math/)
})

test('worker crash preserves the charged call and resumes the pending phase on reopen', async t => {
  const { db, home } = fixture(t)
  await assert.rejects(run(db, async role => {
    if (role === 'planner') return { tasks: [first] }
    throw new Error('Interrupted')
  }), /Interrupted/)
  const next = openRun('case', undefined, home)
  t.after(() => next.close())
  assert.equal(next.read().calls, 2)
  assert.equal(await run(next, replies(correct, approve, approve)), 'needs_review')
  assert.equal(next.read().calls, 5)
  assert.equal(next.read().history[1].result, 'failed')
  assert.equal(await run(next, replies()), 'needs_review')
  assert.throws(() => openRun('case', spec(), home), /EEXIST/)
})

test('exclusive execution and revocation discard an in-flight reply', async t => {
  const { db, home } = fixture(t)
  const other = openRun('case', undefined, home)
  t.after(() => other.close())
  assert.equal(await run(db, async () => {
    await assert.rejects(run(other, replies()), /locked/)
    other.stop()
    return { tasks: [first] }
  }), 'stopped')
  assert.equal(db.read().graph, undefined)
  assert.equal(await run(db, replies()), 'stopped')
})

test('two distinct repairs only, no leaked failed work and blocked prerequisites stay blocked', async t => {
  const { db } = fixture(t, spec([owner, client]))
  const outside = edit('import math', 'x', '../unsafe')
  const result = await run(db, replies({ tasks: [first, second] }, outside, fix, outside,
    { ...fix, strategy: 'Use only scoped paths' }, outside))
  assert.equal(result, 'blocked')
  const state = db.read()
  assert.equal(state.graph.tasks[0].attempts, 3)
  assert.equal(state.graph.tasks[0].retryExhausted, true)
  assert.equal(state.graph.tasks[1].attempts, 0)
  assert.throws(() => patch(state))
})

test('failed QA repeats the check and both critiques, while unsafe repair permits independent work', async t => {
  const { db } = fixture(t, spec([owner, client]))
  const clientEdit = edit('type UploadIdentityPayload', '// shared behavior\ntype UploadIdentityPayload', client)
  const fail = { pass: false, reason: 'Missing detail' }
  const result = await run(db, replies({ tasks: [first, { ...second, dependencies: [] }] },
    clientEdit, approve, fail, fix, correct, fail, { ...fix, safe: false },
    edit('shared behavior', 'shared behavior revised', client), approve, approve))
  assert.equal(result, 'blocked')
  const state = db.read()
  assert.equal(state.work.client.phase, 'proposed')
  assert.equal(state.work.owner.phase, 'blocked')
  assert.doesNotMatch(state.source[owner], /shared behavior/)
  assert.match(state.source[client], /shared behavior revised/)
})

test('expired, exhausted and stale runs do not call a model or reset budgets', async t => {
  const { db } = fixture(t, { ...spec(), calls: 1 })
  assert.equal(await run(db, replies({ tasks: [first] })), 'budget_reached')
  assert.equal(await run(db, replies()), 'budget_reached')
  const state = db.read()
  db.save({ ...state, status: 'active', sha: '0'.repeat(40) })
  await assert.rejects(run(db, replies()), /HEAD changed/)
  db.save({ ...state, calls: 0, status: 'active', deadline: 0 })
  assert.equal(await run(db, replies()), 'budget_reached')
  assert.equal(db.read().calls, 0)
})

test('unsafe control characters cannot reach the exported patch', async t => {
  const { db } = fixture(t)
  const result = await run(db, replies({ tasks: [first] },
    edit('import math', 'import math # shared behavior\x1b[31m'), { ...fix, safe: false }))
  assert.equal(result, 'blocked')
  assert.match(db.read().work.owner.failures[0].problem, /control characters/)
})

// Exercise the CLI, private bundle, kernel lock and detached restart together.
// A fixture adapter in a disposable Git repo avoids binding any ports or using AI.
test('background supervisor resumes after a real worker exit without resetting the budget', { timeout: 30000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-test-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const repo = path.join(home, 'repo')
  const dir = path.join(repo, 'scripts/autonomy')
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(path.join(repo, 'backend'))
  fs.writeFileSync(path.join(repo, owner), 'import math\n')
  for (const mod of ['continuation-source','continuation-worker','isolated-checks','agent-runner','agent-graph','candidate-checks','integration-coordinator',
    'automatic-merge-policy','trusted-integration-verifier']) {
    fs.copyFileSync(path.join(__dirname, '..', mod + '.cjs'), path.join(dir, mod + '.cjs'))
  }
  fs.writeFileSync(path.join(dir, 'local-agent.cjs'), `
    exports.ask = async role => {
      if (role === 'planner') return { tasks: [${JSON.stringify(first)}] }
      if (role === 'developer') {
        if (!require('node:fs').existsSync('interrupted')) {
          require('node:fs').writeFileSync('interrupted', '')
          process.exit(7)
        }
        return ${JSON.stringify(correct)}
      }
      return ${JSON.stringify(approve)}
    }`)
  const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: '1' }
  const opts = { cwd: repo, env, encoding: 'utf8' }
  const git = (...args) => execFileSync('git', args, opts)
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'test')
  const modulePath = path.join(dir, 'agent-graph.cjs')
  fs.writeFileSync(modulePath, fs.readFileSync(modulePath, 'utf8').replace(/\r?\n/g, '\r\n'))
  fs.writeFileSync(path.join(home, 'job.json'), JSON.stringify(spec()))
  const cli = (...args) => execFileSync(process.execPath, ['scripts/autonomy/agent-runner.cjs', ...args],
    { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
  cli('start', 'offline', '../job.json', '--background')
  let progress
  for (let i = 0; i < 70; i++) {
    await new Promise(resolve => setTimeout(resolve, 250))
    progress = JSON.parse(cli('status', 'offline'))
    if (progress.status === 'needs_review' && !fs.readdirSync(home).some(p => p.startsWith('quizforge-worker-'))) break
  }
  assert.equal(progress.status, 'needs_review')
  assert.equal(progress.calls, 5)
  assert.equal(progress.history[1].result, 'interrupted')
  assert.match(cli('patch', 'offline'), /shared behavior/)
  assert.equal(git('diff', '--', owner), '')
})

test('terminal output cannot hide edits or misrepresent status', () => {
  assert.equal(unsafeOutput('original\rhidden'), true)
  assert.equal(unsafeOutput('original\r\nnext'), false)
  const value = { note: 'untrusted\u202E\x9Bdata' }
  assert.doesNotMatch(printable(value), /[\u202E\x9B]/u)
  assert.deepEqual(JSON.parse(printable(value)), value)
})
