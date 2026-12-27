'use strict'

// Entry point for the trusted workflow_run job. It reads only GitHub's event
// envelope and authenticated API observations; it never checks out or executes
// the triggering PR's code, reads artifacts/caches, or authorizes a merge.
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { inspectWorkflowDisposition, inspectLowRiskPreflight, digestReviewedFiles, TRUSTED_CODE_PATHS } = require('./github-pr-risk-review.cjs')

const REPOSITORY = 'hamed-vasheghani/QuizForge-AI'
const REPOSITORY_ID = 1307099196
const APPLICATION = 'application/production'
const CI_WORKFLOW_ID = 330113334
const SHA = /^[a-f0-9]{40}$/
const SHA256 = /^[a-f0-9]{64}$/
const MAX_EVENT_BYTES = 1024 * 1024

function unverified(reason) {
  return Object.freeze({status:'UNVERIFIED',mergeAuthorized:false,reason})
}

async function runTrustedGithubVerifier() {
  const env = process.env
  try {
    if (env.GITHUB_EVENT_NAME !== 'workflow_run' || env.GITHUB_REPOSITORY !== REPOSITORY ||
        env.GITHUB_REF !== 'refs/heads/main' || !SHA.test(env.GITHUB_SHA ?? '') ||
        typeof env.GITHUB_EVENT_PATH !== 'string' || !env.GITHUB_EVENT_PATH) {
      return unverified('trusted_default_branch_context_invalid')
    }
    const eventStat = fs.statSync(env.GITHUB_EVENT_PATH)
    if (!eventStat.isFile() || eventStat.size < 2 || eventStat.size > MAX_EVENT_BYTES) {
      return unverified('event_payload_invalid')
    }
    const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH,'utf8'))
    const run = event?.workflow_run
    if (!Number.isSafeInteger(run?.id) || run.id < 1 || run.workflow_id !== CI_WORKFLOW_ID ||
        run.event !== 'pull_request' || run.repository?.id !== REPOSITORY_ID ||
        run.head_repository?.id !== REPOSITORY_ID || !SHA.test(run.head_sha ?? '')) {
      return unverified('trigger_event_untrusted_or_incomplete')
    }
    const checkedOutSha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
    if (checkedOutSha !== env.GITHUB_SHA) return unverified('trusted_checkout_sha_mismatch')
    const evidence = await inspectWorkflowDisposition({workflowRunId:run.id})
    if (['OBSERVATION_ONLY','MANUAL_REVIEW_REQUIRED'].includes(evidence.status) &&
        (evidence.target === APPLICATION ? evidence.trustedSha : evidence.baseSha) !== env.GITHUB_SHA) {
      return unverified('trusted_default_branch_revision_changed')
    }
    if (['OBSERVATION_ONLY','MANUAL_REVIEW_REQUIRED'].includes(evidence.status) &&
        (evidence.headSha !== run.head_sha || evidence.triggerWorkflowRunId !== run.id ||
         evidence.mergeAuthorized !== false)) return unverified('trusted_trigger_revision_changed')
    // Return a fixed allowlist only. Do not expose API payloads, reviewer text,
    // credentials, raw errors, prompts, or arbitrary workflow event fields.
    const report = {
      status:evidence.status,
      mergeAuthorized:false,
      reason:evidence.reason,
      repositoryId:evidence.repositoryId ?? REPOSITORY_ID,
      triggerWorkflowRunId:run.id,
    }
    if (evidence.target === APPLICATION) {
      report.target = APPLICATION
      report.trustedSha = evidence.trustedSha
    }
    if (Number.isSafeInteger(evidence.prNumber)) report.prNumber = evidence.prNumber
    if (SHA.test(evidence.headSha ?? '')) report.headSha = evidence.headSha
    if (SHA.test(evidence.baseSha ?? '')) report.baseSha = evidence.baseSha
    if (SHA256.test(evidence.diffSha256 ?? '')) report.diffSha256 = evidence.diffSha256
    if (evidence.risk && ['low_risk','high_risk','unknown'].includes(evidence.risk.risk)) {
      report.risk = evidence.risk.risk
    }
    if (report.status === 'MANUAL_REVIEW_REQUIRED') {
      if (!Array.isArray(evidence.manualChecks) || !evidence.manualChecks.length ||
          !evidence.manualChecks.every(check => Object.hasOwn(manualInstructions,check))) {
        return unverified('invalid_manual_review_report')
      }
      report.manualChecks = Object.freeze([...evidence.manualChecks])
    }
    return Object.freeze(report)
  } catch {
    return unverified('trusted_runtime_unavailable_or_invalid')
  }
}

const manualInstructions = Object.freeze({
  application_review:'Verify application/production review and bypass settings, check all desktop and release evidence and obtain explicit approval for this exact PR revision.',
  owner_auto_merge_check:'Confirm that Allow auto-merge is disabled in the repository owner settings.',
  owner_bypass_check:'Confirm the bypass list in Protect main using the owner settings.',
  protected_change:'Review protected paths and side effects against this exact revision.',
  workflow_change:'Independently review changed workflows and recompute their blob pins.',
  verifier_change:'Review the verifier diff against the trusted base. Candidate code is not trusted.',
  discussion:'Inspect discussion and confirm resolution of every review thread on GitHub.',
})

// A successful report means only that we delivered the human checklist.
// The default verifier command and both eligibility APIs remain fail-closed.
function reportOutcome(report, reporting, emit) {
  if (report?.mergeAuthorized !== false || report.repositoryId !== REPOSITORY_ID ||
      !Number.isSafeInteger(report.triggerWorkflowRunId) || report.triggerWorkflowRunId < 1 ||
      !Number.isSafeInteger(report.prNumber) || report.prNumber < 1 ||
      !SHA.test(report.headSha ?? '') || !SHA.test(report.baseSha ?? '') ||
      !SHA256.test(report.diffSha256 ?? '')) return 1
  if (report.target === APPLICATION || report.trustedSha !== undefined ||
      (Array.isArray(report.manualChecks) && report.manualChecks.includes('application_review'))) {
    if (report.target !== APPLICATION || !SHA.test(report.trustedSha ?? '') ||
        report.status !== 'MANUAL_REVIEW_REQUIRED' || report.risk !== 'high_risk' ||
        !Array.isArray(report.manualChecks) || !report.manualChecks.includes('application_review')) return 1
  }
  if (report.status === 'OBSERVATION_ONLY') {
    return report.reason === 'read_only_evidence_only' && report.risk === 'low_risk' &&
      !Object.hasOwn(report,'manualChecks') ? 0 : 1
  }
  if (report.status !== 'MANUAL_REVIEW_REQUIRED' || reporting !== true ||
      report.reason !== 'independent_review_required' || !['high_risk','low_risk'].includes(report.risk) ||
      !Array.isArray(report.manualChecks) || !report.manualChecks.length ||
      !report.manualChecks.every(key => typeof key === 'string' && Object.hasOwn(manualInstructions,key)) ||
      (report.risk === 'high_risk') !== report.manualChecks.includes('protected_change')) return 1
  emit('::warning::Manual review required. Merge verification denied. No automatic approval.')
  for (const key of report.manualChecks) emit('::warning::' + manualInstructions[key])
  return 0
}

// Run only from an independently trusted main checkout. Detect accidental
// checkout drift, including local edits to the verifier, without passing the
// read credential to Git. GitHub independently binds main to this base SHA.
function matchesCheckout(baseSha) {
  const cwd = path.resolve(__dirname,'../..')
  const git = (...args) => execFileSync('git',['--no-replace-objects',...args],{
    cwd,stdio:['ignore','pipe','ignore'],env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot},
  })
  return git('rev-parse','HEAD').toString().trim() === baseSha && TRUSTED_CODE_PATHS.every(file =>
    git('cat-file','blob',baseSha + ':' + file).equals(fs.readFileSync(path.join(cwd,file))))
}

async function lowRiskReport(args) {
  const [pr,headSha,baseSha,diffSha256,run] = args
  if (args.length !== 5 || !/^[1-9]\d*$/.test(pr) || !/^[1-9]\d*$/.test(run) ||
      !SHA.test(headSha) || !SHA.test(baseSha) || !SHA256.test(diffSha256)) return unverified('invalid_input')
  try {
    if (!matchesCheckout(baseSha)) return unverified('trusted_checkout_sha_mismatch')
    const report = await inspectLowRiskPreflight({prNumber:Number(pr),headSha,baseSha,diffSha256,workflowRunId:Number(run)})
    return matchesCheckout(baseSha) ? report : unverified('trusted_checkout_sha_mismatch')
  } catch {
    return unverified('trusted_runtime_unavailable_or_invalid')
  }
}

async function main() {
  if (process.argv[2] === '--help') {
    console.log('Merge Manager: node scripts/autonomy/run-trusted-github-verifier.cjs --low-risk PR HEAD_SHA BASE_SHA DIFF_SHA256 CI_RUN_ID\n' +
      'Use a trusted main checkout and QUIZFORGE_GITHUB_READ_TOKEN. To compute DIFF_SHA256 offline,\n' +
      'pipe the reviewed GitHub PR files JSON array (all pages combined) into --digest-files.\n' +
      'Exit 0 records read-only observations only. Independent assessments and separate authorization remain required.')
    return
  }
  if (process.argv[2] === '--digest-files' && process.argv.length === 3) {
    try {
      const chunks = []
      let size = 0
      for await (const chunk of process.stdin) {
        size += chunk.length
        if (size > 16 * 1024 * 1024) throw new Error()
        chunks.push(chunk)
      }
      const digest = digestReviewedFiles(JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks))))
      if (digest) return console.log(digest)
    } catch { /* Discard invalid or oversized input. */ }
    process.exitCode = 1
    return
  }
  if (process.argv[2] === '--low-risk') {
    const report = await lowRiskReport(process.argv.slice(3))
    process.stdout.write(JSON.stringify(report) + '\n')
    process.exitCode = report.status === 'OBSERVATION_ONLY' && report.mergeAuthorized === false ? 0 : 1
    return
  }
  const reporting = process.argv.length === 3 && process.argv[2] === '--report'
  if (!reporting && process.argv.length !== 2) {
    process.stdout.write(JSON.stringify(unverified('unexpected_arguments')) + '\n')
    process.exitCode = 1
    return
  }
  const report = await runTrustedGithubVerifier()
  process.stdout.write(JSON.stringify(report) + '\n')
  process.exitCode = reportOutcome(report,reporting,line => console.log(line))
}

if (require.main === module) main()

module.exports = { runTrustedGithubVerifier, reportOutcome }
