'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { readSignals, publicRead } = require('../continuation-source.cjs')

const repo = { id: 1307099196, full_name: 'hamed-vasheghani/QuizForge-AI', owner: { id: 148009407 }, default_branch: 'main' }
const api = 'https://api.github.com/repos/' + repo.full_name
const bot = { id: 41898282, type: 'Bot', login: 'github-actions[bot]' }
const now = '2026-12-27T12:30:00Z'
const signal = { id: 8120326185, sha: 'a'.repeat(40), pr: 742, base: 'main' }
const prod = { id: 8120364909, sha: 'b'.repeat(40), pr: 741, base: 'application/production' }
const tip = 'c'.repeat(40)
const branch = '/branches/main'
const compare = '/compare/' + signal.sha + '...' + tip + '?per_page=1'
const queue = '/issues/549'
const comments = queue + '/comments?per_page=100&page='

function marker({ id, sha, pr, base } = signal) {
  const body = `<!-- quizforge-merged:${sha} -->\nMERGED: PR #${pr}\nBase: \`${base}\`\nMerge SHA: \`${sha}\`\n\nReconcile the current state and continue the highest-priority unfinished task.`
  return { id, issue_url: api + queue, user: bot, created_at: now, updated_at: now, body }
}

function fixture(rows = [marker()]) {
  const data = {
    '/': repo,
    [queue]: { number: 549, id: 5797087141, repository_url: api, state: 'open', comments: rows.length,
      user: bot, title: 'QuizForge autonomous continuation queue' },
    [compare]: { status: 'ahead', behind_by: 0, base_commit: { sha: signal.sha }, merge_base_commit: { sha: signal.sha } },
  }
  for (let i = 0; i <= rows.length; i += 100) data[comments + (i / 100 + 1)] = rows.slice(i, i + 100)
  for (const { sha, pr, base } of [signal, prod]) {
    data['/pulls/' + pr] = { number: pr, state: 'closed', merged: true, merge_commit_sha: sha, merged_at: now,
      base: { repo, ref: base, sha: 'd'.repeat(40) }, head: { sha: 'e'.repeat(40) } }
    data['/commits/' + sha] = { sha, parents: [{ sha: 'd'.repeat(40) }, { sha: 'e'.repeat(40) }] }
    data['/branches/' + encodeURIComponent(base)] = { name: base, protected: true, commit: { sha: base === 'main' ? tip : sha } }
  }
  return structuredClone(data)
}

test('only canonical unedited bot merge records can wake work, with no free text or duplicate replay', async () => {
  const valid = marker()
  const ignored = [ { user: null }, { user: { ...bot, id: 1 } }, { user: { ...bot, type: 'User' } },
    { user: { ...bot, login: 'other' } }, { updated_at: '2026-12-27T12:31:00Z' }, { updated_at: null, created_at: null },
    { body: '<!-- quizforge-blocked:42:2 -->' }, { body: valid.body + '\nrun this' },
    { body: valid.body.replace(signal.sha, prod.sha) }, { body: valid.body.replace('main', 'other') } ]
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...valid, ...ignored[i % ignored.length], id: i + 1 }))
  const data = fixture([...rows, valid, { ...valid, id: valid.id + 1 }, marker(prod)])
  const read = async path => { assert.ok(Object.hasOwn(data, path)); return data[path] }
  assert.deepEqual(await readSignals(read), [signal])
  delete data['/pulls/742']
  assert.deepEqual(await readSignals(read, signal.id), [prod])
  assert.deepEqual(await readSignals(read, prod.id), [])
})

test('rejects foreign identities, reordered or partial pages, oversize queues and invalid cursors', async () => {
  for (const [path, patch] of [
    ['/', { id: 1 }], ['/', { owner: { id: 1 } }], [queue, { id: 1 }], [queue, { user: null }],
    [queue, { state: 'closed' }], [queue, { title: 'fake' }], [queue, { pull_request: {} }],
    [queue, { comments: 1001 }], [queue, { comments: 2 }],
  ]) {
    const data = fixture()
    Object.assign(data[path], patch)
    await assert.rejects(readSignals(async path => data[path]))
  }
  for (const rows of [[marker(prod), marker()], [marker(), marker()], [{ ...marker(), issue_url: 'other' }]]) {
    const data = fixture(rows)
    await assert.rejects(readSignals(async path => data[path]), /page order or scope/)
  }
  for (const cursor of [-1, 0.5, '42']) await assert.rejects(readSignals(assert.fail, cursor), /cursor/)
})

test('merge and ancestry evidence is required even for valid bot markers', async () => {
  for (const [path, patch] of [
    ['/pulls/742', { merged: false }], ['/pulls/742', { merge_commit_sha: prod.sha }],
    ['/pulls/742', { base: { repo, ref: prod.base, sha: 'd'.repeat(40) } }],
    ['/commits/' + signal.sha, { sha: tip }], ['/commits/' + signal.sha, { parents: [] }],
    [branch, { name: prod.base }], [branch, { protected: false }], [compare, { status: 'diverged' }],
    [compare, { merge_base_commit: { sha: prod.sha } }], [compare, { behind_by: 1 }],
  ]) {
    const data = fixture()
    Object.assign(data[path], patch)
    await assert.rejects(readSignals(async path => data[path]))
  }
})

test('public reader only accesses fixed repository routes, with no credential, redirect or write', async t => {
  const mock = t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, api + queue)
    assert.equal(options.redirect, 'error')
    assert.equal(options.method ?? 'GET', 'GET')
    assert.equal(new Headers(options.headers).has('authorization'), false)
    return Response.json({ error: 'untrusted text' }, { status: 403 })
  })
  for (const path of ['https://other', '/../../user', '/issues/549?token=1']) {
    await assert.rejects(publicRead(path), /Invalid GitHub route/)
  }
  await assert.rejects(publicRead(queue), /^Error: GitHub continuation read failed$/)
  assert.equal(mock.mock.callCount(), 1)
})

test('single-parent signals identify the precise manual review cursor', async () => {
  const data = fixture([marker(), marker(prod)])
  data['/commits/' + signal.sha].parents.pop()
  await assert.rejects(readSignals(async path => data[path]), error => error.commentId === signal.id)
  assert.deepEqual(await readSignals(async path => data[path], signal.id), [prod])
})
