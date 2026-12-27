'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { publish } = require('../candidate-pr.cjs')
const { openRun, status } = require('../agent-runner.cjs')

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const base = git('rev-parse', 'HEAD')
const tree = git('rev-parse', 'HEAD^{tree}')
const prHead = 'c'.repeat(40)
const nextTree = 'b'.repeat(40)
const file = 'frontend/src/lib/currentQuizPractice.ts'
const suite = file.replace('.ts', '.test.ts')
const repo = { id: 1307099196, owner: { id: 148009407 }, full_name: 'hamed-vasheghani/QuizForge-AI',
  default_branch: 'main', allow_auto_merge: false }
const success = async () => ({ passed: true, suites: [suite] })
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'publication-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const job = { goal: 'private goal', minutes: 5, calls: 5,
    files: [{ path: file, includes: ['// checked'], excludes: [] }] }
  const store = openRun('case', { baseSha: base, jobs: [job], afterId: 10, minutes: 30 }, home, true)
  t.after(() => store.close())
  const batch = store.read()
  batch.status = batch.jobs[0].status = 'needs_review'
  batch.signal = { id: 11, sha: base, pr: 23, base: 'main' }
  const content = batch.jobs[0].source[file] += '\n// checked\n'
  store.save(batch)
  const hash = status(batch).jobs[0].patchSha256
  const branch = 'codex/review-' + hash
  const writes = []
  const api = async (route, body) => {
    if (body) writes.push(route)
    switch (route) {
      case '': return repo
      case '/branches/main': return { name: 'main', protected: true, commit: { sha: base } }
      case '/git/commits/' + base: return { sha: base, tree: { sha: tree } }
      case '/git/trees':
        assert.deepEqual(body, { base_tree: tree, tree: [{ path: file, mode: '100644', type: 'blob', content }] })
        return { sha: nextTree }
      case '/git/commits':
        assert.deepEqual(body.parents, [base])
        assert.match(body.message, /Rule-owner: frontend.*\nFeature-impact: .*\nConsistency-tests: frontend/)
        return { sha: prHead, parents: [{ sha: base }], tree: { sha: nextTree } }
      case '/compare/' + base + '...' + prHead:
        return { status: 'ahead', total_commits: 1, commits: [{ sha: prHead }],
          files: [{ status: 'modified', filename: file,
            sha: createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0').update(content).digest('hex') }] }
      case '/git/refs':
        assert.deepEqual(body, { ref: 'refs/heads/' + branch, sha: prHead })
        return { ref: body.ref, object: { type: 'commit', sha: prHead } }
      case '/git/ref/heads/' + branch: return { ref: 'refs/heads/' + branch, object: { type: 'commit', sha: prHead } }
      case '/pulls':
        assert.equal(body.base, 'main')
        assert.equal(body.head, branch)
        assert.doesNotMatch(JSON.stringify(body), /private goal/)
        return { number: 44, state: 'open', head: { ref: branch, sha: prHead, repo }, base: { ref: 'main', sha: base, repo } }
      default: throw new Error('Unexpected GitHub route')
    }
  }
  return { store, hash, api, writes }
}

test('only the reviewed file is published once to a new branch for review', async t => {
  const { store, hash, api, writes } = fixture(t)
  const result = await publish(store, 1, base, hash, api, success)
  assert.equal(result.number, 44)
  await assert.rejects(publish(store, 1, base, hash, api, success), /unpublished/)
  assert.deepEqual(writes, ['/git/trees','/git/commits','/git/refs','/pulls'])
})

test('never publishes stale, failing, unapproved, revoked or out-of-scope work', async t => {
  const { store, hash, api, writes } = fixture(t)
  await assert.rejects(publish(store, 1, base, '0'.repeat(64), api, success), /changed/)
  await assert.rejects(publish(store, 1, base, hash, api, async () => ({ passed: false })), /Test gate/)
  await assert.rejects(publish(store, 1, base, hash, async route => route === '' ? repo : {}, success), /base changed/)
  const batch = store.read()
  batch.jobs[0].source['extra.ts'] = 'unreviewed'
  store.save(batch)
  await assert.rejects(publish(store, 1, base, hash, api, success), /changed/)
  store.stop()
  await assert.rejects(publish(store, 1, base, hash, api, success), /unpublished/)
  assert.deepEqual(writes, [])
})

test('a lost GitHub response reserves publication and blocks write replay', async t => {
  const { store, hash, api, writes } = fixture(t)
  const lost = async (route, body) => {
    const result = await api(route, body)
    if (route === '/pulls') throw new Error('timeout')
    return result
  }
  await assert.rejects(publish(store, 1, base, hash, lost, success), /timeout/)
  assert.equal(store.read().jobs[0].publication.status, 'uncertain')
  await assert.rejects(publish(store, 1, base, hash, api, success), /unpublished/)
  assert.equal(writes.filter(s => s === '/pulls').length, 1)
})

test('branch drift and remote file substitution block PR creation', async t => {
  for (const replace of ['/compare/', '/git/ref/heads/']) {
    const { store, hash, api, writes } = fixture(t)
    const drift = async (route, body) => route.startsWith(replace) ? {} : api(route, body)
    await assert.rejects(publish(store, 1, base, hash, drift, success), /diff|Branch changed/)
    assert.ok(!writes.includes('/pulls'))
  }
})

test('refreshes the head after the final main check and stops if it moved', async t => {
  const { store, hash, api, writes } = fixture(t)
  let changed = false
  const beforePost = async (route, body) => {
    if (route === '/branches/main' && writes.includes('/git/refs')) changed = true
    if (changed && route.startsWith('/git/ref/heads/')) return {}
    return api(route, body)
  }
  await assert.rejects(publish(store, 1, base, hash, beforePost, success), /Branch changed/)
  assert.equal(writes.includes('/pulls'), false)
})

test('missing or expired deadline blocks even local retesting', async t => {
  const { store, hash, api, writes } = fixture(t)
  for (const deadline of [undefined, 'later', 0]) {
    store.save({ ...store.read(), deadline })
    await assert.rejects(publish(store, 1, base, hash, api, assert.fail), /Expired/)
  }
  assert.deepEqual(writes, [])
})
