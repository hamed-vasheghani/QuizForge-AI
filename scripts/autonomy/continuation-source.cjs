'use strict'

// A merge notification can wake the local coordinator. It cannot supply
// commands, choose work, satisfy historical dependencies or authorize writes.
const repository = 'hamed-vasheghani/QuizForge-AI'
const api = 'https://api.github.com/repos/' + repository
const queue = '/issues/549'
const routes = [
  /^\/$/, /^\/issues\/549$/, /^\/issues\/549\/comments\?per_page=100&page=[1-9]\d?$/,
  /^\/pulls\/[1-9]\d*$/, /^\/commits\/[a-f0-9]{40}$/, /^\/branches\/(main|application%2Fproduction)$/,
  /^\/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}\?per_page=1$/,
]

async function publicRead(path) {
  if (typeof path !== 'string' || !routes.some(pattern => pattern.test(path))) throw new Error('Invalid GitHub route')
  const response = await fetch(api + (path === '/' ? '' : path), {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'QuizForge-continuation-reader', 'Cache-Control': 'no-cache' },
    redirect: 'error', signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw new Error('GitHub continuation read failed')
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 8 * 1024 * 1024) throw new Error('GitHub response too large')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new Error('Invalid GitHub response') }
}

const canonical = repo => repo?.id === 1307099196 && repo.full_name === repository
const bot = user => user?.id === 41898282 && user.login === 'github-actions[bot]' && user.type === 'Bot'
const hash = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)

class UnsupportedMerge extends Error {
  constructor(id) {
    super('Review single-parent merge at comment ' + id + ' before advancing afterId')
    this.commentId = id
  }
}

async function verifyMerge(read, { sha, pr, base, id }) {
  const pull = await read('/pulls/' + pr)
  if (pull?.number !== pr || pull.state !== 'closed' || pull.merged !== true ||
      typeof pull.merged_at !== 'string' || !(Date.parse(pull.merged_at) > 0) ||
      pull.merge_commit_sha !== sha || pull.base?.ref !== base || !canonical(pull.base.repo) ||
      !hash(pull.base.sha) || !hash(pull.head?.sha)) throw new Error('Unverified merged PR')
  const commit = await read('/commits/' + sha)
  if (commit?.sha === sha && Array.isArray(commit.parents) && commit.parents.length === 1) {
    throw new UnsupportedMerge(id)
  }
  if (commit?.sha !== sha || !Array.isArray(commit.parents) || commit.parents.length !== 2 ||
      commit.parents[0]?.sha !== pull.base.sha || commit.parents[1]?.sha !== pull.head.sha) {
    throw new Error('Unverified merge parents')
  }
  const branch = await read('/branches/' + encodeURIComponent(base))
  const tip = branch?.commit?.sha
  if (branch?.name !== base || branch.protected !== true || !hash(tip)) throw new Error('Unverified protected branch')
  if (tip === sha) return
  const comparison = await read('/compare/' + sha + '...' + tip + '?per_page=1')
  if (comparison?.status !== 'ahead' || comparison.behind_by !== 0 ||
      comparison.base_commit?.sha !== sha || comparison.merge_base_commit?.sha !== sha) {
    throw new Error('Merge absent from protected branch')
  }
}

const merged = /^<!-- quizforge-merged:([a-f0-9]{40}) -->\nMERGED: PR #([1-9]\d*)\nBase: `(main|application\/production)`\nMerge SHA: `\1`\n\nReconcile the current state and continue the highest-priority unfinished task\.$/

async function readSignals(read = publicRead, afterId = 0) {
  if (!Number.isSafeInteger(afterId) || afterId < 0) throw new Error('Invalid continuation cursor')
  const repo = await read('/')
  if (!canonical(repo) || repo.owner?.id !== 148009407 || repo.default_branch !== 'main') {
    throw new Error('Unexpected continuation repository')
  }
  const issue = await read(queue)
  if (issue?.number !== 549 || issue.id !== 5797087141 || issue.repository_url !== api ||
      issue.state !== 'open' || Object.hasOwn(issue, 'pull_request') || !bot(issue.user) ||
      issue.title !== 'QuizForge autonomous continuation queue' || !Number.isSafeInteger(issue.comments) ||
      issue.comments < 0 || issue.comments > 1000) throw new Error('Invalid continuation queue')

  const seen = new Set()
  let next
  let lastId = 0
  for (let page = 1; ; page++) {
    const rows = await read(queue + '/comments?per_page=100&page=' + page)
    if (!Array.isArray(rows) || rows.length !== Math.min(100, issue.comments - 100 * (page - 1))) {
      throw new Error('Incomplete or changing continuation queue')
    }
    for (const row of rows) {
      if (!Number.isSafeInteger(row?.id) || row.id <= lastId || row.issue_url !== api + queue) {
        throw new Error('Invalid continuation page order or scope')
      }
      lastId = row.id
      if (!bot(row.user) || typeof row.body !== 'string' || typeof row.created_at !== 'string' ||
          !(Date.parse(row.created_at) > 0) || row.updated_at !== row.created_at) continue
      const match = merged.exec(row.body)
      if (!match || seen.has(match[1]) || !Number.isSafeInteger(Number(match[2]))) continue
      seen.add(match[1]) // Include earlier pages so re-posting an old marker cannot advance the cursor.
      if (row.id > afterId) next ??= { id: row.id, sha: match[1], pr: Number(match[2]), base: match[3] }
    }
    if (rows.length < 100) break
  }

  // Verify just the next wakeup. The caller advances its private cursor after claiming it.
  if (!next) return []
  await verifyMerge(read, next)
  return [next]
}

module.exports = { readSignals, publicRead, UnsupportedMerge }
