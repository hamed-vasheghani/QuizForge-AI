'use strict'

// Separate, foreground Merge Manager tool, never packaged with the worker.
// A checkpoint is untrusted. Rebuild the exact proposal and rerun its suite.
// This command is for publication AFTER independent inspection, not approval.
const { execFileSync } = require('node:child_process')
const { isDeepStrictEqual } = require('node:util')
const { createHash } = require('node:crypto')
const { openRun, patch } = require('./agent-runner.cjs')
const { digest, validateBatch } = require('./continuation-worker.cjs')
const { checkCandidate } = require('./isolated-checks.cjs')
const { check } = require('./candidate-checks.cjs')
const { TRUSTED_WORKFLOW_BLOBS } = require('./github-pr-risk-review.cjs')

const repository = 'hamed-vasheghani/QuizForge-AI'
const id = 1307099196
const usage = `Merge Manager only, from a pinned trusted main checkout. After independent
review of the exact patch and workflow effects, and explicit publication scope:
node scripts/autonomy/candidate-pr.cjs publish-reviewed NAME INDEX BASE_SHA PATCH_SHA256
Use a separate short-lived QUIZFORGE_PR_TOKEN scoped to this repository's
contents and PRs only. Never provide it to the worker. Creates one fresh
branch and review PR. Track CI and follow-up runs on the returned head.
Never retries writes. Reconcile uncertain outcomes manually on GitHub.
Repeat independent reviews on the published head. No merge or deployment.`

function client() {
  const token = process.env.QUIZFORGE_PR_TOKEN
  delete process.env.QUIZFORGE_PR_TOKEN
  if (!/^[A-Za-z0-9._-]{20,1024}$/.test(token ?? '')) throw new Error('Missing publisher credential')
  return async (route, body) => {
    const response = await fetch('https://api.github.com/repos/' + repository + route, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
        'User-Agent': 'QuizForge-PR-publication', 'Cache-Control': 'no-cache' },
      body: body && JSON.stringify(body),
    })
    if (response.status !== (body ? 201 : 200)) throw new Error('Unexpected GitHub status')
    return response.json()
  }
}

function git(...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  })
}

function verifyCheckout(base) {
  if (git('rev-parse', 'HEAD').trim() !== base) throw new Error('Stale checkout')
  const inventory = git('ls-tree', '-r', base, '--', '.github/workflows').trimEnd().split('\n')
  if (inventory.length !== Object.keys(TRUSTED_WORKFLOW_BLOBS).length || inventory.some(row => {
    const [mode, type, sha, path] = row.split(/\s+/)
    return mode !== '100644' || type !== 'blob' || TRUSTED_WORKFLOW_BLOBS[path] !== sha
  })) throw new Error('Unreviewed workflow inventory')
}

const impacts = {
  'currentQuizPractice.ts': 'Current quiz, Practice Weak Areas',
  'masteryAnalytics.ts': 'Only mastery analytics because this module computes the panel metrics',
  'weakAreaAnalytics.ts': 'Quiz history, Practice Weak Areas',
}

async function publish(store, index, base, hash, api = client(), test = checkCandidate) {
  if (!Number.isInteger(index) || index < 1 || !/^[a-f0-9]{40}$/.test(base) ||
      !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Expected exact revision and patch digest')
  return store.exclusive(async () => {
    const batch = store.read()
    validateBatch(batch.spec, base)
    const job = batch.jobs[index - 1]
    const expected = batch.spec.jobs[index - 1]
    if (!['needs_review','blocked'].includes(batch.status) || batch.sha !== base || !batch.signal ||
        !job || !expected || job.sha !== base || job.publication || job.status !== 'needs_review' ||
        !isDeepStrictEqual(job.job, expected)) throw new Error('No unpublished tested candidate')
    const rule = expected.files[0]
    const path = rule.path
    const content = job.source[path]
    const file = path.split('/').pop()
    const suite = path.replace(/\.ts$/, '.test.ts')
    if (!Object.hasOwn(impacts, file) || Object.keys(job.source).length !== 1 ||
        typeof content !== 'string' || Buffer.byteLength(content) > 100000 ||
        digest(patch(job)) !== hash || check(path, content, rule)) throw new Error('Candidate changed')
    verifyCheckout(base)
    if (!Number.isSafeInteger(batch.deadline) || Date.now() >= batch.deadline) throw new Error('Expired')
    const result = await test(base, job.source)
    if (result.passed !== true || !isDeepStrictEqual(result.suites, [suite])) throw new Error('Test gate failed')
    const branch = 'codex/review-' + hash
    const title = 'Review proposed change to ' + file
    const assertLive = () => {
      if (store.read().status === 'stopped' || Date.now() >= batch.deadline) throw new Error('Inactive batch')
    }
    async function guard() {
      assertLive()
      const [repo, main] = await Promise.all([api(''), api('/branches/main')])
      if (repo.id !== id || repo.owner?.id !== 148009407 || repo.full_name !== repository ||
          repo.default_branch !== 'main' || repo.allow_auto_merge !== false ||
          main.name !== 'main' || main.protected !== true || main.commit?.sha !== base) {
        throw new Error('Repository settings or base changed')
      }
      assertLive()
    }
    async function create(route, data, beforePost) {
      await guard()
      if (beforePost) await beforePost()
      assertLive()
      job.publication = { branch, stage: route, status: 'uncertain' }
      if (!store.save(batch)) throw new Error('Stopped')
      return api(route, data)
    }
    await guard()
    const parent = await api('/git/commits/' + base)
    if (parent.sha !== base || parent.tree?.sha !== git('rev-parse', base + '^{tree}').trim()) throw new Error('Base mismatch')
    const tree = await create('/git/trees', { base_tree: parent.tree.sha, tree: [
      { path, mode: '100644', type: 'blob', content },
    ] })
    if (!/^[0-9a-f]{40}$/.test(tree.sha)) throw new Error('Missing tree')
    const message = [title, '', 'Rule-owner: ' + path, 'Feature-impact: ' + impacts[file],
      'Consistency-tests: ' + suite].join('\n')
    const commit = await create('/git/commits', { message, tree: tree.sha, parents: [base] })
    if (!/^[0-9a-f]{40}$/.test(commit.sha) || commit.parents?.length !== 1 ||
        commit.parents[0].sha !== base || commit.tree?.sha !== tree.sha) throw new Error('Invalid commit')
    const diff = await api('/compare/' + base + '...' + commit.sha)
    const blob = createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0').update(content).digest('hex')
    if (diff.status !== 'ahead' || diff.total_commits !== 1 || diff.commits?.[0]?.sha !== commit.sha ||
        diff.files?.length !== 1 || diff.files[0].status !== 'modified' ||
        diff.files[0].filename !== path || diff.files[0].sha !== blob) throw new Error('Unexpected remote diff')
    const ref = 'refs/heads/' + branch
    const created = await create('/git/refs', { ref, sha: commit.sha })
    // GitHub's create-PR API takes a ref, not a conditional SHA. Check
    // immediately before opening and reconcile both SHAs in its response.
    const verifyRef = async () => {
      const current = await api('/git/ref/heads/' + branch)
      if ([created, current].some(r => r.ref !== ref || r.object?.type !== 'commit' ||
          r.object.sha !== commit.sha)) throw new Error('Branch changed')
    }
    const pr = await create('/pulls', { title, head: branch, base: 'main', maintainer_can_modify: false,
      body: ['Proposed change for independent review. No merge authority.', 'Scope: ' + impacts[file],
        'Only ' + path + ' changed. Other modes and server code excluded.',
        'Local sandbox reported success for ' + suite + '. This is advisory, not trusted CI evidence.', 'Patch SHA-256: ' + hash,
        'Pending exact-head CI, independent reviews and manual release review.'].join('\n\n') }, verifyRef)
    if (!Number.isSafeInteger(pr.number) || pr.number < 1 || pr.state !== 'open' ||
        pr.head?.repo?.id !== id || pr.head.ref !== branch || pr.head.sha !== commit.sha ||
        pr.base?.repo?.id !== id || pr.base.ref !== 'main' || pr.base.sha !== base) throw new Error('PR drift')
    job.publication = { branch, head: commit.sha, status: 'opened', number: pr.number }
    if (!store.save(batch)) throw new Error('Reconcile stopped publication')
    return job.publication
  })
}

if (require.main === module) {
  const [action, name, index, base, hash] = process.argv.slice(2)
  if (action === '--help') console.log(usage)
  else if (action !== 'publish-reviewed' || process.argv.length !== 7 || !/^[1-9]$/.test(index)) {
    console.error(usage)
    process.exitCode = 1
  } else {
    const store = openRun(name)
    publish(store, Number(index), base, hash).then(result => console.log(JSON.stringify(result)))
      .catch(() => {
        console.error('Publication stopped. Check local status and remote branch before any further action.')
        process.exitCode = 1
      }).finally(() => store.close())
  }
}
module.exports = { publish }
