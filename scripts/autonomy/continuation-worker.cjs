'use strict'

// A wake-up releases only a finite, locally provisioned batch. Neither issue
// text nor the signalled revision can supply tasks, code, credentials or flags.
const { createHash } = require('node:crypto')
const { setTimeout: sleep } = require('node:timers/promises')
const { validateRequest } = require('./agent-graph.cjs')
const { readSignals, UnsupportedMerge } = require('./continuation-source.cjs')
const { checkCandidate, supportedPaths } = require('./isolated-checks.cjs')

function validateBatch(spec, sha) {
  if (!spec || Object.keys(spec).sort().join(' ') !== 'afterId baseSha jobs minutes' ||
      !/^[0-9a-f]{40}$/.test(sha) || spec.baseSha !== sha ||
      !Number.isSafeInteger(spec.afterId) || spec.afterId < 1 ||
      !Number.isInteger(spec.minutes) || spec.minutes < 1 || spec.minutes > 1440 ||
      !Array.isArray(spec.jobs) || !spec.jobs.length || spec.jobs.length > supportedPaths.length) {
    throw new Error('Invalid batch, cursor, expiry or pinned HEAD')
  }
  const paths = new Set()
  let calls = 0
  for (const job of spec.jobs) {
    validateRequest(job)
    const file = job.files[0].path
    if (job.files.length !== 1 || !supportedPaths.includes(file) || paths.has(file)) {
      throw new Error('Expected independent jobs on distinct supported paths')
    }
    paths.add(file)
    calls += job.calls
  }
  if (calls > 60) throw new Error('Batch exceeds shared call ceiling')
}

function startBatch(spec, sha, makeRun) {
  validateBatch(spec, sha)
  return { spec, deadline: Date.now() + spec.minutes * 60000, status: 'active',
    attempts: 0, jobs: spec.jobs.map(job => ({ ...makeRun(job, sha), deadline: null, status: 'waiting' })) }
}

// One database lock covers selection, cursor, debit and all child states.
// Stop uses a separate atomic flag, so it can interrupt polling or inference.
async function drain(store, execute, { signals = readSignals, test = checkCandidate, pause = sleep } = {}) {
  return store.exclusive(async () => {
    const batch = store.read()
    validateBatch(batch.spec, batch.sha)
    const live = () => store.read().status !== 'stopped' && Date.now() < batch.deadline
    if (batch.status === 'interrupted') batch.status = 'active'
    if (batch.status !== 'active') return batch.status
    while (!batch.signal && live()) {
      if (batch.nextPoll > Date.now()) {
        await pause(Math.min(2000, batch.nextPoll - Date.now(), batch.deadline - Date.now()))
        continue
      }
      batch.nextPoll = Date.now() + 15 * 60000
      if (!store.save(batch)) break
      try {
        const [signal] = await signals(undefined, batch.cursor ?? batch.spec.afterId)
        if (!live()) break
        if (signal) {
          if (store.claim(signal, batch)) batch.signal = signal
          batch.cursor = signal.id
        }
        batch.attempts = 0
      } catch (error) {
        if (error instanceof UnsupportedMerge) {
          batch.status = 'manual_signal_review'
          batch.blockedComment = error.commentId
          store.save(batch)
          return store.read().status
        }
        if (++batch.attempts >= 3) {
          batch.status = 'source_unavailable'
          store.save(batch)
          return store.read().status
        }
      }
      if (!store.save(batch)) break
    }
    for (let i = 0; batch.signal && live() && i < batch.jobs.length; i++) {
      const job = batch.jobs[i]
      if (job.status === 'waiting') {
        job.deadline = Math.min(batch.deadline, Date.now() + job.job.minutes * 60000)
        job.status = 'active'
        if (!store.save(batch)) break
      }
      if (!['active', 'interrupted'].includes(job.status)) continue
      const child = {
        read() {
          const current = store.read()
          const item = current.jobs[i]
          if (current.status === 'stopped') item.status = 'stopped'
          return item
        },
        save(item) {
          batch.jobs[i] = item
          return store.save(batch)
        },
        exclusive: action => action(),
      }
      try {
        await execute(child, test)
      } catch (error) {
        batch.status = 'interrupted'
        store.save(batch)
        throw error
      }
    }
    if (!live()) batch.status = 'expired'
    else batch.status = batch.jobs.every(j => j.status === 'needs_review') ? 'needs_review' : 'blocked'
    store.save(batch)
    return store.read().status
  })
}

const digest = diff => createHash('sha256').update(diff).digest('hex')
module.exports = { validateBatch, startBatch, drain, digest }
