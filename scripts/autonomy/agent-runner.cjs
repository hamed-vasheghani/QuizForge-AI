'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn, spawnSync, execFileSync } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')
const { ask } = require('./local-agent.cjs')
const { unsafeOutput, validateRequest, request, consume } = require('./agent-graph.cjs')
const { validateWorkflow } = require('./integration-coordinator.cjs')

const isolated = path.basename(__filename) === 'private-worker.cjs'
const root = isolated ? process.cwd() : path.resolve(__dirname, '../..')
const usage = `node scripts/autonomy/agent-runner.cjs COMMAND NAME [JOB.json] [--background]
  start  NAME JOB.json   New run against committed HEAD. Pick a unique lowercase slug.
  resume NAME            Continue from the last saved phase with the ORIGINAL budget.
  status NAME            Show progress, specialist briefs and check evidence.
  stop   NAME            Revoke this run permanently. Discard any in-flight answer.
  patch  NAME            Print a proposed Git patch for independent review.

Use --background on start/resume for a detached crash supervisor. To survive a
host reboot, schedule 'resume NAME' on login from a trusted, pinned installation.
Keep ~/.quizforge-runs private. Node >=22.18, Python 3 for .py, Git, trusted
offline llama.cpp on 127.0.0.1:8080. Never supply secrets. No cloud fallback.
Example job (1-8 existing source files, 1-60 local calls, 1-120 minutes):
{"goal":"Rename a local variable without changing behavior","calls":12,"minutes":20,
 "files":[{"path":"backend/quiz_validation.py","includes":["new_name"],"excludes":["old_name"]}]}
Supported: backend/*.py, frontend/src or desktop/src .ts/.js/.mjs/.cjs.
Checks parse syntax and test required/forbidden literals. Model critiques are
advisory. No candidate code runs, no auto-apply, approval, deployment or merge.`

function git(...args) {
  return execFileSync('git', args, { cwd: root, maxBuffer: 300000, stdio: ['ignore', 'pipe', 'pipe'] })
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
      { cwd: dir, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })
    if (diff.status !== 1) throw new Error('No candidate diff available')
    if (unsafeOutput(diff.stdout)) {
      throw new Error('Unsafe patch output')
    }
    return diff.stdout
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function openRun(name, job, home = os.homedir()) {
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
    validateRequest(job)
    const sha = head()
    initial = { version: 1, root, sha, job, source: sources(sha, job), calls: 0, history: [],
      deadline: Date.now() + job.minutes * 60000, status: 'active' }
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

async function run(store, infer = ask) {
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
        else consume(state, reply)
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
  const { status, sha, calls, deadline, history, tasks, work, graph, job } = state
  return { status, sha, calls, limit: job.calls, deadline: new Date(deadline), history, tasks,
    selected: graph?.selectedTaskId, progress: Object.entries(work ?? {}).map(([id, w]) => {
      const { candidate, ...details } = w
      return { id, ...details }
    }) }
}

// A checkout switch must never change what a detached supervisor executes.
const resumable = state => ['active', 'interrupted'].includes(state.status)
const modules = ['agent-runner', 'agent-graph', 'candidate-checks', 'local-agent',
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
      { cwd: root, detached: true, stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } })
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
  if (!['start', 'resume', 'status', 'stop', 'patch', 'supervise'].includes(action) ||
      args.length !== (action === 'start' ? 3 : 2) ||
      (detached && !['start', 'resume'].includes(action))) throw new Error(usage)
  const job = action === 'start' ? JSON.parse(fs.readFileSync(spec, 'utf8')) : undefined
  if (action === 'start') validateRequest(job)
  const store = openRun(name, job)
  try {
    if (action === 'patch') return process.stdout.write(patch(store.read()))
    if (action === 'supervise') {
      if (!isolated) throw new Error('Use --background')
      return await supervise(name, store)
    }
    if (action === 'stop') store.stop()
    if (detached) {
      background(name, store.read())
    } else if (['start', 'resume'].includes(action)) await run(store)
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
