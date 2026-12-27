'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn, spawnSync, execFileSync } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')
const { startBatch, drain, digest } = require('./continuation-worker.cjs')
const { ask } = require('./local-agent.cjs')
const { unsafeOutput, validateRequest, request, consume, rejectCandidate } = require('./agent-graph.cjs')
const { validateWorkflow } = require('./integration-coordinator.cjs')

const isolated = path.basename(__filename) === 'private-worker.cjs'
const root = isolated ? process.cwd() : path.resolve(__dirname, '../..')
const usage = `node scripts/autonomy/agent-runner.cjs COMMAND NAME [JOB.json] [--background]
  start  NAME JOB.json   New run against committed HEAD. Pick a unique lowercase slug.
  prepare NAME BATCH.json Save a watch for later resume (quizforge-watch@.service).
  watch  NAME BATCH.json Wait for one verified #549 signal and drain approved jobs.
  resume NAME            Continue from the last saved phase with the ORIGINAL budget.
  status NAME            Show progress, specialist briefs and check evidence.
  stop   NAME            Revoke this run permanently. Discard any in-flight answer.
  patch  NAME [INDEX]    Print a proposed Git patch for independent review.

Use --background on start/watch/resume for a detached crash supervisor. To survive a
host reboot, schedule 'resume NAME' on login from a trusted, pinned installation.
Keep ~/.quizforge-runs private. Node >=22.18, Python 3 for .py, Git, trusted
offline llama.cpp on 127.0.0.1:8080. Never supply secrets. No cloud fallback.
Example job (1-8 existing source files, 1-60 local calls, 1-120 minutes):
{"goal":"Rename a local variable without changing behavior","calls":12,"minutes":20,
 "files":[{"path":"backend/quiz_validation.py","includes":["new_name"],"excludes":["old_name"]}]}
Supported: backend/*.py, frontend/src or desktop/src .ts/.js/.mjs/.cjs.
Checks parse syntax and test required/forbidden literals. Model critiques are
advisory. Plain start never runs candidate code. No auto-apply, approval or merge.
watch only: run from a trusted pinned repository root. BATCH.json is
{"baseSha":"<HEAD>","afterId":8120326185,"minutes":90,"jobs":[<job>,...]}.
Set afterId to the last processed comment ID. Review any blockedComment
(single-parent merge) before preparing a new batch past it. A newer verified merge wakes
all jobs once. One independent file per job, 60 calls total, 1-1440 minutes
including polling every 15 minutes. Use a dedicated private account. Check
status for 1-based patch INDEX and SHA256. For proposals see
node scripts/autonomy/candidate-pr.cjs --help. Requires local Docker with
a private rootless Linux socket and the preloaded pinned image given by
node scripts/autonomy/isolated-checks.cjs --help. Reports are advisory.
Use a fresh main checkout for publication. If a new main signal moves
the base, reconcile and review the patch again on the new pin.
Supported watch paths:
${require('./isolated-checks.cjs').supportedPaths.join(', ')}`

const gitEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }
function git(...args) {
  return execFileSync('git', args, { cwd: root, env: gitEnv, maxBuffer: 300000, stdio: ['ignore', 'pipe', 'pipe'] })
}
const head = () => git('rev-parse', '--verify', 'HEAD').toString().trim()
function sources(sha, job) {
  const source = {}
  for (const { path: name } of job.files) {
    if (!/^100(?:644|755) blob /.test(git('ls-tree', sha, '--', name).toString())) throw new Error('Expected a tracked source file')
    const body = git('show', sha + ':' + name)
    if (body.length > 100000 || body.includes(0)) throw new Error('Invalid source size or encoding')
    source[name] = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(body)
  }
  if (Buffer.byteLength(JSON.stringify(source)) > 180000) throw new Error('Narrow the source scope')
  return source
}

// Build a diff from immutable blobs in a private directory. No Git index or
// writable checkout is needed, including when the user has unrelated edits.
function patch(state) {
  validateRequest(state.job)
  if (state.status !== 'needs_review' || head() !== state.sha) throw new Error('Need completed candidates on the original HEAD')
  const before = sources(state.sha, state.job)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quizforge-'))
  try {
    for (const name of Object.keys(before)) {
      for (const [side, data] of [['a', before], ['b', state.source]]) {
        const file = path.join(dir, side, name)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, data[name], { flag: 'wx', mode: 0o600 })
      }
    }
    const diff = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-prefix', '--', 'a', 'b'],
      { cwd: dir, env: gitEnv, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })
    if (diff.status !== 1) throw new Error('No candidate diff available')
    if (unsafeOutput(diff.stdout)) {
      throw new Error('Unsafe patch output')
    }
    return diff.stdout
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function makeRun(job, sha) {
  validateRequest(job)
  return { version: 1, root, sha, job, source: sources(sha, job), calls: 0, history: [],
    deadline: Date.now() + job.minutes * 60000, status: 'active' }
}

function openRun(name, job, home = os.homedir(), watch = false) {
  if (!/^[a-z][a-z0-9-]{1,49}$/.test(name ?? '')) throw new Error('Expected a run slug')
  const dir = path.join(home, '.quizforge-runs')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error('Expected a private run directory')
  }
  const file = path.join(dir, name + '.sqlite')
  let initial
  if (job) {
    const sha = head()
    initial = watch ? { version: 1, root, sha, ...startBatch(job, sha, makeRun) } : makeRun(job, sha)
    fs.closeSync(fs.openSync(file, 'wx', 0o600))
  } else if (!fs.lstatSync(file).isFile()) throw new Error('Invalid run file')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL')
  if (initial) {
    db.exec('CREATE TABLE run (snapshot TEXT NOT NULL, revoked INTEGER DEFAULT 0)')
    db.prepare('INSERT INTO run(snapshot) VALUES (?)').run(JSON.stringify(initial))
  }
  function read() {
    const row = db.prepare('SELECT * FROM run').get()
    const state = JSON.parse(row.snapshot)
    if (state.version !== 1 || state.root !== root) throw new Error('Wrong runner or checkout')
    if (row.revoked) state.status = 'stopped'
    return state
  }
  return {
    read,
    // Deduplicate across concurrent workers and restarts under this account.
    // A crash between claiming and saving can only resume the original run.
    claim(signal, batch) {
      const claims = new DatabaseSync(path.join(dir, 'continuation-claims.db'))
      try {
        claims.exec('PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS claims (sha TEXT PRIMARY KEY, owner TEXT)')
        const owner = JSON.stringify([root, name, batch.sha, batch.deadline])
        claims.prepare('INSERT OR IGNORE INTO claims VALUES (?, ?)').run(signal.sha, owner)
        return claims.prepare('SELECT owner FROM claims WHERE sha=?').get(signal.sha).owner === owner
      } finally { claims.close() }
    },
    stop: () => db.exec('UPDATE run SET revoked=1'),
    save: state => db.prepare('UPDATE run SET snapshot=? WHERE revoked=0').run(JSON.stringify(state)).changes === 1,
    close: () => db.close(),
    // A separate kernel-backed lock releases on process death without a stale
    // lease takeover race. Status and cancellation never wait for inference.
    async exclusive(action) {
      const lock = new DatabaseSync(file + '.lock')
      try {
        lock.exec('BEGIN IMMEDIATE')
        return await action()
      } finally {
        lock.close()
      }
    },
  }
}

async function run(store, infer = ask, test) {
  if (store.read().spec) {
    if (process.cwd() !== root || head() !== store.read().sha) throw new Error('Expected pinned repository root')
    return drain(store, (child, check) => run(child, infer, check))
  }
  return store.exclusive(async () => {
    const state = store.read()
    validateRequest(state.job)
    if (state.graph) validateWorkflow(state.graph)
    if (state.status === 'interrupted') state.status = 'active'
    while (state.status === 'active') {
      if (head() !== state.sha) throw new Error('HEAD changed. Restore the original revision before resuming')
      if (state.calls >= state.job.calls || Date.now() >= state.deadline) {
        state.status = 'budget_reached'
        store.save(state)
        break
      }
      const [role, instruction, data] = request(state)
      const event = { call: ++state.calls, task: state.graph?.selectedTaskId ?? null, role, result: 'interrupted' }
      state.history.push(event)
      // Debit before sending. A crash can waste a call but cannot mint a new one.
      if (!store.save(state)) break
      try {
        const reply = await infer(role, instruction, data, Math.min(180000, state.deadline - Date.now()))
        if (store.read().status === 'stopped') break
        if (head() !== state.sha) throw new Error('HEAD changed during the run')
        if (Date.now() >= state.deadline) state.status = 'budget_reached'
        else {
          consume(state, reply)
          const work = state.work?.[event.task]
          if (test && role === 'developer' && work?.phase === 'review') {
            const result = await test(state.sha, work.candidate)
            if (store.read().status === 'stopped') break
            if (head() !== state.sha) throw new Error('HEAD changed during isolated checks')
            if (Date.now() >= state.deadline) state.status = 'budget_reached'
            else if (result.passed === false) rejectCandidate(state, 'Isolated application tests failed')
            else if (result.passed === true) event.suites = result.suites
            else throw new Error('Missing isolated result')
          }
        }
        event.result = 'returned'
        if (!store.save(state)) break
      } catch (error) {
        const prior = store.read()
        prior.status = 'interrupted'
        prior.history.at(-1).result = 'failed'
        prior.history.at(-1).error = error.message.slice(0, 180)
        store.save(prior)
        throw error
      }
    }
    return store.read().status
  })
}

function status(state) {
  if (state.spec) return { status: state.status, sha: state.sha, signal: state.signal,
    deadline: new Date(state.deadline).toISOString(), nextPoll: state.signal ? undefined : state.nextPoll,
    cursor: state.cursor ?? state.spec.afterId, blockedComment: state.blockedComment,
    readFailures: state.attempts, jobs: state.jobs.map((job, i) => ({
      index: i + 1, ...status(job), publication: job.publication,
      ...(state.status !== 'stopped' && job.status === 'needs_review' && head() === state.sha
        ? { patchSha256: digest(patch(job)) } : {}),
    })) }
  const { status: phase, sha, calls, deadline, history, tasks, work, graph, job } = state
  return { status: phase, sha, calls, limit: job.calls, deadline: deadline === null ? null : new Date(deadline), history, tasks,
    selected: graph?.selectedTaskId, progress: Object.entries(work ?? {}).map(([id, w]) => {
      const { candidate, ...details } = w
      return { id, ...details }
    }) }
}

// A checkout switch must never change what a detached supervisor executes.
const resumable = state => ['active', 'interrupted'].includes(state.status)
const modules = ['continuation-source', 'continuation-worker', 'isolated-checks', 'agent-runner', 'agent-graph', 'candidate-checks', 'local-agent',
  'integration-coordinator', 'automatic-merge-policy', 'trusted-integration-verifier']
const filename = module => module === 'agent-runner' ? 'private-worker.cjs' : module + '.cjs'

function background(name, state) {
  if (!resumable(state) || head() !== state.sha) throw new Error('Inactive run or changed HEAD')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quizforge-worker-'))
  try {
    for (const module of modules) {
      const data = git('show', state.sha + ':scripts/autonomy/' + module + '.cjs')
      const local = fs.readFileSync(path.join(__dirname, module + '.cjs'), 'utf8')
      if (local.replace(/\r\n/g, '\n') !== data.toString().replace(/\r\n/g, '\n')) throw new Error('Uncommitted worker change')
      fs.writeFileSync(path.join(dir, filename(module)), data, { flag: 'wx', mode: 0o600 })
    }
    const child = spawn(process.execPath, [path.join(dir, 'private-worker.cjs'), 'supervise', name],
      { cwd: root, detached: true, stdio: 'ignore', env: Object.fromEntries(
        ['HOME', 'USERPROFILE', 'SystemRoot', 'PATH', 'TMPDIR', 'TEMP', 'TMP', 'LOCALAPPDATA']
          .filter(k => process.env[k]).map(k => [k, process.env[k]])) })
    child.unref()
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

// Only re-launch this exact worker. No commands, paths or flags from the plan.
async function supervise(name, store) {
  for (let attempt = 0; attempt <= 2 && resumable(store.read()); attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 5000 * attempt))
    const state = store.read()
    if (!resumable(state) || head() !== state.sha) break
    const worker = spawnSync(process.execPath, [__filename, 'resume', name], { cwd: root, stdio: 'ignore' })
    if (worker.status === 0) return
  }
  await store.exclusive(() => {
    const last = store.read()
    if (last.status === 'active') store.save({ ...last, status: 'interrupted' })
  })
}

function printable(data) {
  return JSON.stringify(data, null, 2).replace(/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

async function main(args) {
  if (args[0] === '--help') return console.log(usage)
  const detached = args.at(-1) === '--background'
  if (detached) args.pop()
  const [action, name, spec] = args
  const creating = ['start', 'watch', 'prepare'].includes(action)
  if (!['start', 'watch', 'prepare', 'resume', 'status', 'stop', 'patch', 'supervise'].includes(action) ||
      args.length !== (creating || action === 'patch' && spec ? 3 : 2) ||
      (detached && !['start','watch','resume'].includes(action))) throw new Error(usage)
  const job = creating ? JSON.parse(fs.readFileSync(spec, 'utf8')) : undefined
  if (creating && !job) throw new Error('Missing job')
  const store = openRun(name, job, os.homedir(), ['watch', 'prepare'].includes(action))
  try {
    if (action === 'patch') {
      const state = store.read()
      if (state.status === 'stopped') throw new Error('Stopped')
      if (state.spec ? !/^[1-9]$/.test(spec) || !state.jobs[spec - 1] : spec) throw new Error(usage)
      return process.stdout.write(patch(state.spec ? state.jobs[spec - 1] : state))
    }
    if (action === 'supervise') {
      if (!isolated) throw new Error('Use --background')
      return await supervise(name, store)
    }
    if (action === 'stop') store.stop()
    if (detached) {
      background(name, store.read())
    } else if (['start', 'watch', 'resume'].includes(action)) await run(store)
    console.log(printable(status(store.read())))
  } finally {
    store.close()
    if (isolated && action === 'supervise') {
      // Only unlink the fixed bundle files. Never recursively remove a script directory.
      for (const module of modules) fs.unlinkSync(path.join(__dirname, filename(module)))
      fs.rmdirSync(__dirname)
    }
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(printable(error.message))
  process.exitCode = 1
})
module.exports = { printable, openRun, run, status, patch }
