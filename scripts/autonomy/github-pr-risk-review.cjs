'use strict'

// Read-only GitHub evidence inspection. This module is deliberately not wired
// to the automatic-merge evaluator and never grants merge authority.
const crypto = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { exactRequiredGate, gateRunIdFromUrl } = require('./github-native-preflight.cjs')

const REPOSITORY = 'hamed-vasheghani/QuizForge-AI'
const REPOSITORY_ID = 1307099196
const OWNER_ID = 148009407
const TARGET = 'main'
const APPLICATION = 'application/production'
const RULESET_ID = 21886458
const REQUIRED_GATE = 'Required PR gate'
const ACTIONS_APP_ID = 15368
const CI_WORKFLOW_ID = 330113334
const API = 'https://api.github.com/repos/' + REPOSITORY
const SHA = /^[a-f0-9]{40}$/
const SHA256 = /^[a-f0-9]{64}$/
const PAGE_SIZE = 100
const MAX_PAGES = 10
const MAX_FILES = PAGE_SIZE * MAX_PAGES
const MAX_DIFF_BYTES = 2_000_000
const AUTH_TOKEN_ENV = 'QUIZFORGE_GITHUB_READ_TOKEN'
const TRUSTED_RUNTIME_WORKFLOW_ID = 330113334

// Snapshot of the protected-main workflow inventory at the runtime PR baseline.
// Any workflow addition, removal, or edit requires a separately reviewed
// inventory update, so stale or candidate-authored workflow state fails closed.
const TRUSTED_WORKFLOW_BLOBS = Object.freeze({
  '.github/workflows/ai-live-canary.yml':'0dd247fd5d0a8c21d43924aab594c140115f5403',
  '.github/workflows/aws-backup-activation-cloud.yml':'9820adfaae60f99e223ce2bae61e877e35ce0246',
  '.github/workflows/aws-backup-activation.yml':'19d11276cd8a0536bcea4ec2757078f05b067502',
  '.github/workflows/aws-budget-alerts.yml':'6d247bee921551781c2bf97cee0116016285d379',
  '.github/workflows/aws-integrated-staging-frontend-update.yml':'2912a8b8d57693b5bcd6bc5cab00ec57d5d0628d',
  '.github/workflows/aws-integrated-staging.yml':'a1fd3bc47692a55e76be73abad2bdd49ee10624e',
  '.github/workflows/aws-production-inventory.yml':'e5572c4b94566e4c783c46cadf6e17f12180c488',
  '.github/workflows/aws-staging-ai-budget.yml':'9c78fff515dac04a49a020121465952ff70aefa6',
  '.github/workflows/backend-ecr.yml':'9773184f818d0fd313b9955723b02e1de8c2fb28',
  '.github/workflows/ci.yml':'5252c924df525a0ff33b95ca552f06dc9dc98c50',
  '.github/workflows/cognito-sms-activation.yml':'6fb9744da4096ffa60052c356198d433c25eaaec',
  '.github/workflows/desktop-auth-readiness.yml':'36f487901e7c0fe2d6d7da6839c157eae0839746',
  '.github/workflows/desktop-native-client-registration.yml':'6f6527d6763b311474af718d1a178d52a4537050',
  '.github/workflows/lightsail-app-stage.yml':'70052542a454e88aaed5fc963a4157b9f7816cdd',
  '.github/workflows/lightsail-backup-timer-activation.yml':'c747786f5aee37cdc3b7fc4504b034809c0daf95',
  '.github/workflows/lightsail-backup.yml':'c77ad9492d4c7dbb692b6eb526ce3804347cfe84',
  '.github/workflows/lightsail-cognito-hosted-ui-style.yml':'983ed37ac490b68a3023dfdb75aa84bb5a5588e8',
  '.github/workflows/lightsail-database-migrations.yml':'9c45798a4d8ba5864f014a4cb17f58915a578a80',
  '.github/workflows/lightsail-frontend-hotfix.yml':'9690be61d7b1c9ed6dfee9878f3a10e738ecc302',
  '.github/workflows/lightsail-manual-control.yml':'cb062728affd8d799103955a9dcddea16e80a790',
  '.github/workflows/lightsail-mixed-quiz.yml':'b13496a3a97df9502c05ced0ab36ad2166330322',
  '.github/workflows/lightsail-openai-key-rotation.yml':'d5e290121ff3f6a666766085bbde3beeb26bb23e',
  '.github/workflows/lightsail-production-quiz-e2e.yml':'d99f2ec9c60df72b92d4fe5b614be34f094bcf3f',
  '.github/workflows/lightsail-production-recovery-drill.yml':'99be32cea9d600734748bc003b1575098270303d',
  '.github/workflows/lightsail-production.yml':'54939344065a69501e2e803ba07b6a108f88676b',
  '.github/workflows/lightsail-release-candidate-build.yml':'82ca6cdfa6f952686325a3d11956f7eb88e36ed1',
  '.github/workflows/lightsail-release-promote.yml':'38d17deec50d8cccce1f68123224d0696994d76c',
  '.github/workflows/lightsail-ssh-host-trust-probe.yml':'ca935f01dc787ff99d6709f3291abb7ec841d649',
  '.github/workflows/lightsail-study-notifier-activation.yml':'8642709b388ed843041290a9508ca5b7afece1ce',
  '.github/workflows/local-ai-prompt-v3.yml':'777112cece7c1cb1a17a44d5e048949438cf632f',
  '.github/workflows/local-ai-prompt-v4.yml':'b8ecaadd4ade39a70434684e01ccdc1f1a0fbc0f',
  '.github/workflows/local-ai-targeted-practice-diagnostic.yml':'83b4fd2ca02a094350f5cb6dc73fdd712b58dd5d',
  '.github/workflows/mutation-testing.yml':'2e8b35b9ccfff60a2081cd53c46c3c05dea223c5',
  '.github/workflows/production-google-activation.yml':'852414bf27082e2a6c62708842e6437aaa089793',
  '.github/workflows/production-google-incident.yml':'d634ecd25b070241b61305aca300557aae9375a6',
  '.github/workflows/production-google-oauth-readiness.yml':'37cf7738a0264d748ce6c29800993822fb5c63a9',
  '.github/workflows/production-google-terraform-plan.yml':'e7b1f982e9dd6d59be2d700f2907bb45bbeebfe3',
  '.github/workflows/production-schema.yml':'012d05ed199d9af3f5572c14a674bd4ef513d719',
  '.github/workflows/quizforge-autonomy-bridge.yml':'5069f8b792368f5d761d86337d257fb9b2a51cd7',
  '.github/workflows/security.yml':'826c236ab211865c0b20fb4f1f64a0df3b2592ec',
  '.github/workflows/terraform-aws.yml':'c55cc313a606310ec29c7d7911950c3b0cbf39ba',
  '.github/workflows/trusted-github-pr-verification.yml':'d0aab65860a72bb7ab61ac7f3dbaa903d48e81d0',
})

// Reviewed application/production inventory at 2200ed18739cd9135b546f999a0cfea86aaa00da.
// This target supplies evidence only. The verifier always runs from protected main.
const APPLICATION_WORKFLOW_BLOBS = Object.freeze({
  '.github/workflows/authenticated-canary.yml':'1f9698af56663ee91b42609a470c0ea3aab3b94c',
  '.github/workflows/aws-cognito-browser.yml':'41dac595c92cf816884a432aeed02d75d49c5e8f',
  '.github/workflows/aws-domain.yml':'ec5f77f96bffd735909bbc3d86652e845d0bd909',
  '.github/workflows/aws-frontend-staging.yml':'4ec09a13046614d4371651274af669042e1ea2e8',
  '.github/workflows/aws-integrated-staging.yml':'eaaa7358c78b1b013e067064efc8e87210bc3f1c',
  '.github/workflows/aws-lightsail-cleanup.yml':'5cbc8a60ae87ee2549f169cf26347ca7d2be91e7',
  '.github/workflows/aws-lightsail-test.yml':'8b3c6a67ea05b231cd115a06fe07c474bd7b009d',
  '.github/workflows/aws-production-inventory.yml':'00c65b9b9b1120065fc4df64459966fd542dee52',
  '.github/workflows/aws-production.yml':'2cf38689c59101afbc2418a549cbdb5b360d05ab',
  '.github/workflows/aws-rds-rehearsal.yml':'3847e669038e983a3d43f712ea4d41a0482b12ac',
  '.github/workflows/aws-small-readiness.yml':'c8a6fa6268f21f9dbe600804f7a530b41fc4d0a6',
  '.github/workflows/aws-staging.yml':'3d90134664f88f2824cea1f46e535cf9c1a2bef3',
  '.github/workflows/backend-ecr.yml':'aceb6a3be7c60dd0690694bc3263bdac5c47d42d',
  '.github/workflows/ci.yml':'b76df8adde153a2511a18b813b79aead02efef59',
  '.github/workflows/cognito-application-backend-candidate-ci.yml':'8f05d284cc4628bdc4b457b085aa7bc3c961b1ac',
  '.github/workflows/cognito-application-candidate-ci.yml':'42243e8b42edafbcacd395c0c54982ae4edc344b',
  '.github/workflows/database-migrations.yml':'cda801884e569d475ccd2208636958f735869108',
  '.github/workflows/deployment-smoke.yml':'2cb0edc9c20c4dd45324c3099205a64296487633',
  '.github/workflows/desktop-preview.yml':'1ef26f2a1ee21e2406f2f8cc9bbc877db35e4ff4',
  '.github/workflows/ecs-smoke.yml':'7508905daa27c393336d352dfb86464d6f19ffa4',
  '.github/workflows/local-ai-enhanced-ab.yml':'bf909de9d1440d05fa6a241b83acba6a8974057c',
  '.github/workflows/local-ai-model-ab.yml':'d06fa65ced928c38619467df1e3cc763424f0bba',
  '.github/workflows/local-ai-preview-package.yml':'aa7036b8322b7ab7e0a2fd587be5b6ab466b92d3',
  '.github/workflows/local-ai-product-acceptance.yml':'c8eaca1c8b25af299141b50076a1fc1c982d574d',
  '.github/workflows/local-ai-tournament.yml':'dd0f269d5c978ac32125ad12aedbf5ff79454f41',
  '.github/workflows/local-inference-validation.yml':'b840c94a1d6e09a8b2aaff3305bdb135db0d3a0f',
  '.github/workflows/local-runtime-validation.yml':'82001baa892061194c25e69e53602033890c7497',
  '.github/workflows/local-stack-integration.yml':'a902b50e91da43da22f3181e71707b8aa70d7a74',
  '.github/workflows/mutation-testing.yml':'87fcae9e00b3f15c9b4d32055f33bc6df043b7d1',
  '.github/workflows/quizforge-production-merge-signal.yml':'29558b2eafbbaf91a24675f0f88f569c80cd8f16',
  '.github/workflows/security.yml':'826c236ab211865c0b20fb4f1f64a0df3b2592ec',
  '.github/workflows/terraform-aws.yml':'c55cc313a606310ec29c7d7911950c3b0cbf39ba',
})

const TRUSTED_CODE_PATHS = Object.freeze([
  'scripts/autonomy/github-pr-risk-review.cjs',
  'scripts/autonomy/github-native-preflight.cjs',
  'scripts/autonomy/automatic-merge-policy.cjs',
  'scripts/autonomy/run-trusted-github-verifier.cjs',
])

const PROTECTED_PATHS = Object.freeze([
  'AGENTS.md', 'CODEOWNERS', '.github/CODEOWNERS', 'SECURITY.md',
  '.github/', '.codex/agents/', 'scripts/autonomy/', 'scripts/ci/',
  'terraform/', 'infra/', 'infrastructure/', 'database/migrations/',
  'db/migrations/', 'backend/migrations/', 'backend/migration/',
  'backend/alembic/', 'migrations/', 'release/', 'releases/',
  'production/', 'scripts/production/', '.github/staging-update-requests/',
])

// Exact main-push side-effect inventory reviewed from the workflow blobs above.
// These are deliberately broad path rules; unknown matches are never low risk.
const WORKFLOW_EFFECT_RULES = Object.freeze([
  { workflow:'backend-ecr.yml', effect:'aws_ecr_publish', matches:path => path.startsWith('backend/') },
  { workflow:'terraform-aws.yml', effect:'aws_terraform_apply', matches:path =>
    path.startsWith('infra/aws/') || path === '.terraform.lock.hcl' },
  { workflow:'aws-integrated-staging-frontend-update.yml', effect:'aws_staging_mutation', matches:path =>
    /^\.github\/staging-update-requests\/[^/]+\.json$/.test(path) },
  { workflow:'lightsail-cognito-hosted-ui-style.yml', effect:'production_cognito_ui_mutation', matches:path =>
    path.startsWith('scripts/production/lightsail/cognito-hosted-ui-') ||
    path.startsWith('scripts/production/lightsail/style_cognito_hosted_ui') ||
    path.startsWith('scripts/production/lightsail/test_style_cognito_hosted_ui') },
  { workflow:'lightsail-release-candidate-build.yml', effect:'aws_ecr_release_candidate_publish', matches:path =>
    path.startsWith('frontend/') || path === 'scripts/production/build.py' ||
    path.startsWith('scripts/production/lightsail/') },
  { workflow:'production-google-terraform-plan.yml', effect:'aws_read_only_terraform_plan', matches:path =>
    path.startsWith('infra/aws/lightsail-production/') ||
    path.startsWith('scripts/production/lightsail/google_plan_guard') ||
    path.startsWith('scripts/production/lightsail/package_recovery') },
])

class GitHubReadError extends Error {
  constructor(reason) { super(reason); this.reason = reason }
}

function isRateLimitResponse(response, payload) {
  const remaining = response.headers?.get?.('x-ratelimit-remaining')
  const retryAfter = response.headers?.get?.('retry-after')
  const message = typeof payload?.message === 'string' ? payload.message.toLowerCase() : ''
  return remaining === '0' || Boolean(retryAfter) || /rate limit|secondary rate limit/.test(message)
}

function createAuthenticatedReadClient(token = process.env[AUTH_TOKEN_ENV]) {
  // GitHub App installation tokens now include ~520-character JWT forms. Keep
  // validation bounded while allowing their base64url characters and dots.
  if (typeof token !== 'string' || token.length < 20 || token.length > 1024 ||
      !/^[A-Za-z0-9._-]+$/.test(token)) {
    throw new GitHubReadError(token ? 'authentication_context_invalid' : 'authentication_context_missing')
  }
  // Capture the credential once. An environment/account switch between API
  // requests cannot mix observations from two authentication contexts.
  const pinnedToken = token
  return async function readAuthenticatedGithub(url) {
    let parsed
    try { parsed = new URL(url) } catch { throw new GitHubReadError('github_request_invalid') }
    if (parsed.origin !== 'https://api.github.com' ||
        !parsed.pathname.startsWith('/repos/' + REPOSITORY + '/') &&
        parsed.pathname !== '/repos/' + REPOSITORY) {
      throw new GitHubReadError('github_request_out_of_scope')
    }
    let response
    try {
      response = await fetch(parsed.toString(), {
        method:'GET',
        headers: {
          Accept:'application/vnd.github+json',
          Authorization:'Bearer ' + pinnedToken,
          'X-GitHub-Api-Version':'2022-11-28',
          'User-Agent':'QuizForge-read-only-pr-risk-review',
          'Cache-Control':'no-cache',
        },
        redirect:'error',
        signal:AbortSignal.timeout(8000),
      })
    } catch { throw new GitHubReadError('github_unavailable_or_redirect_rejected') }
    if (response.status === 404) return {__httpStatus:404}
    if (response.status === 401) throw new GitHubReadError('authentication_invalid_or_expired')
    if (response.status === 429) throw new GitHubReadError('github_rate_limited')
    if (response.status === 403) {
      let payload = null
      try { payload = await response.clone().json() } catch {}
      throw new GitHubReadError(isRateLimitResponse(response, payload)
        ? 'github_rate_limited' : 'github_permission_denied')
    }
    if (!response.ok) throw new GitHubReadError('github_read_failed')
    try { return await response.json() }
    catch { throw new GitHubReadError('github_response_invalid') }
  }
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function blocked(reason, details = {}) {
  return Object.freeze({status:'UNVERIFIED',mergeAuthorized:false,reason,...details})
}

function validRepoPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 500 &&
    !path.startsWith('/') && !path.includes('\\') && !path.includes('\0') &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function paginateUrl(path, page) {
  return API + path + (path.includes('?') ? '&' : '?') + 'per_page=' + PAGE_SIZE + '&page=' + page
}

async function readAllArray(path, read, {countFromResponse = false, expectedCount, itemKey} = {}) {
  const values = []
  const identities = new Set()
  let totalCount
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const response = await read(paginateUrl(path, page))
    const array = countFromResponse ? response?.[itemKey] : response
    if (!Array.isArray(array) || array.length > PAGE_SIZE) return null
    if (countFromResponse) {
      if (!Number.isSafeInteger(response.total_count) || response.total_count < 0 ||
          response.total_count > MAX_FILES ||
          (totalCount !== undefined && response.total_count !== totalCount)) return null
      totalCount = response.total_count
    }
    for (const item of array) {
      const identity = item?.id ?? item?.filename ?? item?.number
      if (identity === undefined || identities.has(String(identity))) return null
      identities.add(String(identity))
      values.push(item)
    }
    const expected = countFromResponse ? totalCount : expectedCount
    if (expected !== undefined && values.length === expected) return values
    if (expected !== undefined && values.length > expected) return null
    if (array.length < PAGE_SIZE) {
      if (expected !== undefined && values.length !== expected) return null
      return values
    }
    if (page === MAX_PAGES) return null
  }
  return null
}

async function readWorkflowInventory(ref, read, pinned = true, inventory = TRUSTED_WORKFLOW_BLOBS) {
  const result = await read(API + '/contents/.github/workflows?ref=' + ref)
  if (!Array.isArray(result) || result.length !== Object.keys(inventory).length) return null
  const observed = new Map()
  for (const file of result) {
    if (file?.type !== 'file' || !validRepoPath(file.path) ||
        !file.path.startsWith('.github/workflows/') || !SHA.test(file.sha ?? '') || observed.has(file.path)) return null
    observed.set(file.path,file.sha)
  }
  const expectedPaths = Object.keys(inventory).sort()
  if (JSON.stringify([...observed.keys()].sort()) !== JSON.stringify(expectedPaths)) return null
  for (const [path,expectedSha] of Object.entries(inventory)) {
    if (pinned && observed.get(path) !== expectedSha) return null
  }
  return observed
}

async function readTrustedCode(baseSha, headSha, read) {
  const rows = await Promise.all(TRUSTED_CODE_PATHS.map(async path => {
    const trusted = read(API + '/contents/' + path + '?ref=' + baseSha)
    const [baseFile,headFile] = await Promise.all([
      trusted, baseSha === headSha ? trusted : read(API + '/contents/' + path + '?ref=' + headSha),
    ])
    if (baseFile?.type !== 'file' || headFile?.type !== 'file' ||
        !SHA.test(baseFile.sha ?? '') || !SHA.test(headFile.sha ?? '')) return null
    return {path,base:baseFile.sha,head:headFile.sha}
  }))
  return rows.every(Boolean) ? rows : null
}

// A changed blob is evidence of work requiring manual inspection, never a new
// trust anchor. Reject unreported changes, additions, deletions and renames.
function reconcileProtected(files, workflows, code, manual, inventory) {
  const tracked = new Map(code.map(row => [row.path,row]))
  for (const [path,head] of workflows) tracked.set(path,{path,base:inventory[path],head})
  const byName = new Map(files.map(file => [file.filename,file]))
  for (const file of files) {
    if ((file.filename.startsWith('.github/workflows/') && !tracked.has(file.filename)) ||
        (file.previous_filename && (tracked.has(file.previous_filename) ||
          file.previous_filename.startsWith('.github/workflows/')))) return false
  }
  for (const {path,base,head} of tracked.values()) {
    const file = byName.get(path)
    if (base === head && !file) continue
    if (!manual || base === head || file?.status !== 'modified' || file.sha !== head) return false
    manual.add(TRUSTED_CODE_PATHS.includes(path) ? 'verifier_change' : 'workflow_change')
  }
  return true
}

function validatedFileList(files, expectedCount, strictPatch = false) {
  if (!Array.isArray(files) || files.length !== expectedCount || files.length > MAX_FILES) return null
  const seen = new Set()
  const normalized = []
  let diffBytes = 0
  for (const file of files) {
    if (!validRepoPath(file?.filename) || seen.has(file.filename) ||
        !['added','removed','modified','renamed','copied','changed'].includes(file.status) ||
        !SHA.test(file.sha ?? '') || typeof file.patch !== 'string' ||
        !Number.isSafeInteger(file.additions) || file.additions < 0 ||
        !Number.isSafeInteger(file.deletions) || file.deletions < 0 ||
        !Number.isSafeInteger(file.changes) || file.changes !== file.additions + file.deletions) return null
    seen.add(file.filename)
    if (file.status === 'renamed' && !validRepoPath(file.previous_filename)) return null
    if (file.status !== 'renamed' && file.previous_filename !== undefined && file.previous_filename !== null) return null
    diffBytes += Buffer.byteLength(file.patch,'utf8')
    if (diffBytes > MAX_DIFF_BYTES) return null
    if (strictPatch && (!file.patch.startsWith('@@ ') || !file.changes ||
        (file.patch.match(/^\+/gm) ?? []).length !== file.additions ||
        (file.patch.match(/^-/gm) ?? []).length !== file.deletions)) return null
    normalized.push({
      filename:file.filename,status:file.status,previous_filename:file.previous_filename ?? null,
      sha:file.sha,additions:file.additions,deletions:file.deletions,changes:file.changes,patch:file.patch,
    })
  }
  normalized.sort((a,b) => a.filename.localeCompare(b.filename))
  const serialized = JSON.stringify(normalized)
  return {files:normalized,diffSha256:sha256(serialized),diffBytes}
}

// A local pin for the file list the Merge Manager actually reviewed.
// This is never substituted for authenticated observations.
function digestReviewedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) return null
  return validatedFileList(files,files.length,true)?.diffSha256 ?? null
}

const HIGH_RISK_PATH_RE = /(?:^|\/)(?:auth|authentication|authorization|permissions?|secrets?|credentials?|identity|oauth|cognito|billing|payments?|database|migrations?|schema|terraform|infrastructure|infra|deployment|deploy|production|release|security|grading|grounding|validator|merge-queue|merge-policy)(?:\/|\.|-|$)/i
const SENSITIVE_DIFF_RE = /(?:\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b|\b(?:aws_secret_access_key|aws_access_key_id|aws_session_token|api[_-]?key|bearer[_ -]?token|client[_ -]?secret|private[_ -]?key|secret[_ -]?access[_ -]?key|password|secret|access_token|refresh_token|authorization)\b\s*[:=])/i

function safeCategory(file) {
  const path = file.filename
  if (file.status === 'removed' || file.status === 'renamed' || file.status === 'copied' || file.status === 'changed') return 'unknown'
  if (/^docs\/(?!autonomy\/|security\/|deployment\/|releases?\/)/i.test(path) &&
      /\.(?:md|mdx|txt)$/i.test(path)) return 'documentation'
  if (/^frontend\/src\/(?:styles\/|.*\.module\.css$)/.test(path) &&
      /\.css$/i.test(path) && !/\b(?:url\s*\(|@import|expression\s*\()/i.test(file.patch)) return 'low_risk_ui'
  return 'unknown'
}

function classifyRisk(fileSet) {
  const effects = new Map()
  let unknownRisk = false
  const categories = new Set()
  const highRiskPaths = []
  for (const file of fileSet) {
    const paths = [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]
    for (const path of paths) {
      const protectedPath = PROTECTED_PATHS.some(prefix => path === prefix || path.startsWith(prefix)) || HIGH_RISK_PATH_RE.test(path)
      if (protectedPath || SENSITIVE_DIFF_RE.test(file.patch)) highRiskPaths.push(path)
      for (const rule of WORKFLOW_EFFECT_RULES) {
        if (rule.matches(path)) effects.set(rule.workflow,rule.effect)
      }
    }
    const category = safeCategory(file)
    if (category === 'unknown') unknownRisk = true
    else categories.add(category)
  }
  const workflowEffects = [...effects].map(([workflow,effect]) => ({workflow,effect})).sort((a,b) => a.workflow.localeCompare(b.workflow))
  if (highRiskPaths.length || workflowEffects.length) return {
    risk:'high_risk',categories:[...categories],
    highRiskPaths:[...new Set(highRiskPaths)].sort(),workflowEffects,
  }
  if (unknownRisk || categories.size === 0) return {risk:'unknown',categories:[...categories],highRiskPaths:[],workflowEffects}
  return {risk:'low_risk',categories:[...categories].sort(),highRiskPaths:[],workflowEffects}
}

function expectedRuleTypes(rules, requireQueue) {
  const required = ['deletion','non_fast_forward','pull_request','required_status_checks']
  if (requireQueue) required.push('merge_queue')
  return Array.isArray(rules) && rules.length === required.length &&
    required.every(type => rules.some(rule => rule?.type === type))
}

function checkProtectedRules(ruleset, manual, requireQueue) {
  // Read-only installations cannot see bypass actors. Absence is never proof
  // of an empty list. Only the separate non-authorizing report can flag it.
  const hidden = ruleset && !Object.hasOwn(ruleset,'bypass_actors')
  if (hidden && manual) manual.add('owner_bypass_check')
  else if (!Array.isArray(ruleset?.bypass_actors) || ruleset.bypass_actors.length !== 0) return null
  if (ruleset?.id !== RULESET_ID || ruleset.enforcement !== 'active' ||
      ruleset.source_type !== 'Repository' || ruleset.source !== REPOSITORY ||
      ruleset.target !== 'branch' || !expectedRuleTypes(ruleset.rules,requireQueue) ||
      !Array.isArray(ruleset.conditions?.ref_name?.include) ||
      !ruleset.conditions.ref_name.include.includes('~DEFAULT_BRANCH') ||
      !Array.isArray(ruleset.conditions.ref_name.exclude) ||
      ruleset.conditions.ref_name.exclude.length !== 0) return null
  const statusRule = ruleset.rules.find(rule => rule.type === 'required_status_checks')?.parameters
  const prRule = ruleset.rules.find(rule => rule.type === 'pull_request')?.parameters
  if (statusRule?.strict_required_status_checks_policy !== true ||
      !Array.isArray(statusRule.required_status_checks) || statusRule.required_status_checks.length === 0 ||
      !prRule || !Number.isSafeInteger(prRule.required_approving_review_count) ||
      prRule.required_approving_review_count < 0 || !Array.isArray(prRule.required_reviewers)) return null
  if (prRule.required_reviewers.length !== 0) return null
  return {
    requiredChecks:statusRule.required_status_checks,
    requiredApprovals:prRule.required_approving_review_count,
    rulesetSha256:sha256(JSON.stringify(ruleset)),
  }
}

function checkRulesetInventory(rulesets) {
  if (!Array.isArray(rulesets) || rulesets.some(item => !Number.isSafeInteger(item?.id) ||
      typeof item.enforcement !== 'string')) return null
  const active = rulesets.filter(item => item.enforcement === 'active')
  if (active.length !== 1 || active[0].id !== RULESET_ID || active[0].target !== 'branch' ||
      active[0].source_type !== 'Repository' || active[0].source !== REPOSITORY) return null
  return true
}

// The stricter preflight requires the same queue in the protected ruleset
// and the rules actually applied to main. A queue elsewhere isn't a guard.
function enforcedQueue(ruleset, effective) {
  const queue = rules => Array.isArray(rules) && rules.find(r => r?.type === 'merge_queue')?.parameters
  const config = queue(ruleset?.rules)
  return config && isDeepStrictEqual(config,queue(effective)) &&
    ['ALLGREEN','HEADGREEN'].includes(config.grouping_strategy) &&
    ['MERGE','SQUASH','REBASE'].includes(config.merge_method) &&
    ['check_response_timeout_minutes','max_entries_to_build','max_entries_to_merge','min_entries_to_merge']
      .every(key => Number.isSafeInteger(config[key]) && config[key] > 0) &&
    config.min_entries_to_merge <= config.max_entries_to_merge &&
    Number.isSafeInteger(config.min_entries_to_merge_wait_minutes) && config.min_entries_to_merge_wait_minutes >= 0
}

function checkEffectiveRules(effective, ruleset, requireQueue) {
  if (!expectedRuleTypes(effective,requireQueue)) return null
  if (effective.some(rule => rule.ruleset_id !== RULESET_ID ||
      rule.ruleset_source_type !== 'Repository' || rule.ruleset_source !== REPOSITORY)) return null
  const pull = effective.find(rule => rule.type === 'pull_request')?.parameters
  const status = effective.find(rule => rule.type === 'required_status_checks')?.parameters
  const configuredPull = ruleset.rules.find(rule => rule.type === 'pull_request')?.parameters
  const configuredStatus = ruleset.rules.find(rule => rule.type === 'required_status_checks')?.parameters
  if (!pull || !status || !configuredPull || !configuredStatus ||
      pull.required_approving_review_count !== configuredPull.required_approving_review_count ||
      JSON.stringify(pull.required_reviewers) !== JSON.stringify(configuredPull.required_reviewers) ||
      status.strict_required_status_checks_policy !== configuredStatus.strict_required_status_checks_policy ||
      JSON.stringify(status.required_status_checks) !== JSON.stringify(configuredStatus.required_status_checks)) return null
  return sha256(JSON.stringify(effective))
}

function verifyReviews(reviews, pr, headSha, requiredApprovals, manual) {
  if (!Array.isArray(reviews)) return null
  const latest = new Map()
  for (const review of reviews) {
    if (!Number.isSafeInteger(review?.id) || !Number.isSafeInteger(review?.user?.id) ||
        typeof review.user.login !== 'string' || typeof review.user.type !== 'string' ||
        typeof review.state !== 'string' || typeof review.submitted_at !== 'string' ||
        typeof review.body !== 'string' || !['APPROVED','CHANGES_REQUESTED','COMMENTED','DISMISSED'].includes(review.state) ||
        !SHA.test(review.commit_id ?? '')) return null
    if (review.body.trim()) {
      if (!manual) return null
      manual.add('discussion')
    }
    // GitHub changes a dismissed review's state to DISMISSED. A subsequent
    // comment cannot clear a change request that is still outstanding.
    if (review.state === 'CHANGES_REQUESTED') return null
    const previous = latest.get(review.user.id)
    const time = Date.parse(review.submitted_at)
    if (!Number.isFinite(time)) return null
    if (!previous || time > previous.time || (time === previous.time && review.id > previous.review.id)) {
      latest.set(review.user.id,{review,time})
    }
  }
  let approvals = 0
  for (const {review} of latest.values()) {
    if (review.state !== 'APPROVED' || review.commit_id !== headSha ||
        review.user.id === pr.user?.id || review.user.type !== 'User' ||
        !['OWNER','MEMBER','COLLABORATOR'].includes(review.author_association)) continue
    approvals += 1
  }
  if (approvals < requiredApprovals) return null
  return {decision:approvals ? 'APPROVED' : 'NO_CHANGES_REQUESTED',
    approvals,requiredApprovals,latestReviewCount:latest.size}
}

function validComment(comment) {
  return Number.isSafeInteger(comment?.id) && comment.id > 0 && Number.isSafeInteger(comment.user?.id) &&
    typeof comment.user.login === 'string' && typeof comment.user.type === 'string' &&
    typeof comment.body === 'string' && Number.isFinite(Date.parse(comment.created_at)) &&
    Number.isFinite(Date.parse(comment.updated_at))
}

// application/production uses classic protection. Never infer its gate from
// main's ruleset, and stop if any additional effective rules need assessment.
async function applicationProtection(read) {
  const ref = encodeURIComponent(APPLICATION)
  const [branch,protection,effective] = await Promise.all([
    read(API + '/branches/' + ref),
    read(API + '/branches/' + ref + '/protection'),
    read(API + '/rules/branches/' + ref),
  ])
  const summary = branch?.protection?.required_status_checks
  const status = protection?.required_status_checks
  const reviews = protection?.required_pull_request_reviews
  const bypass = reviews?.bypass_pull_request_allowances
  const gate = [{context:REQUIRED_GATE,app_id:ACTIONS_APP_ID}]
  if (branch?.name !== APPLICATION || branch.protected !== true || !SHA.test(branch.commit?.sha ?? '') ||
      branch.protection?.enabled !== true || summary?.enforcement_level !== 'everyone' ||
      !isDeepStrictEqual(summary.checks,gate) || !isDeepStrictEqual(status?.checks,gate) ||
      !isDeepStrictEqual(status.contexts,[REQUIRED_GATE]) || status.strict !== true ||
      protection.enforce_admins?.enabled !== true || protection.allow_force_pushes?.enabled !== false ||
      protection.allow_deletions?.enabled !== false || !isDeepStrictEqual(effective,[]) ||
      !Number.isSafeInteger(reviews?.required_approving_review_count) || reviews.required_approving_review_count < 0 ||
      (bypass !== undefined && !isDeepStrictEqual(bypass,{users:[],teams:[],apps:[]}))) return null
  return {
    baseSha:branch.commit.sha, requiredApprovals:reviews.required_approving_review_count,
    requiredChecks:[{context:REQUIRED_GATE,integration_id:ACTIONS_APP_ID}],
    protectionSha256:sha256(JSON.stringify([branch.protection,protection,effective])),
  }
}

function associatedCandidates(prs,sha,disposition) {
  return prs.filter(pr => pr?.state === 'open' &&
    (pr.base?.ref === TARGET || (disposition && pr.base?.ref === APPLICATION)) &&
    pr.head?.sha === sha && pr.head?.repo?.id === REPOSITORY_ID &&
    pr.base?.repo?.id === REPOSITORY_ID && Number.isSafeInteger(pr.number) && pr.number > 0)
}

async function snapshot(prNumber, read, expectedRequiredRunId, {
  disposition = false, recheck = false, requireQueue = false, target = TARGET,
} = {}) {
  // Only the first reporting pass exposes a fixed diagnostic. A failed recheck
  // still indicates drift, and strict callers keep their original denial.
  function invalid(reason) {
    if ((disposition || requireQueue) && !recheck) throw new GitHubReadError(reason)
    return null
  }
  const manual = disposition ? new Set() : null
  const [repo,pr,main,ruleset,rulesets,effectiveRules,classicProtection] = await Promise.all([
    read(API),read(API + '/pulls/' + prNumber),read(API + '/branches/' + TARGET),
    read(API + '/rulesets/' + RULESET_ID),
    readAllArray('/rulesets?includes_parents=true',read),
    read(API + '/rules/branches/' + TARGET),
    read(API + '/branches/' + TARGET + '/protection'),
  ])
  if (repo?.id !== REPOSITORY_ID || repo.owner?.id !== OWNER_ID || repo.full_name !== REPOSITORY ||
      repo.default_branch !== TARGET) return invalid('repository_evidence_invalid')
  if (requireQueue && !enforcedQueue(ruleset,effectiveRules)) return invalid('merge_queue_not_enforced')
  // A hidden setting is never proof that auto-merge is disabled. Only report
  // it for owner inspection if GitHub explicitly reports no pending merge.
  const prSettingVisible = pr && Object.hasOwn(pr,'auto_merge')
  if ((prSettingVisible || requireQueue) && pr?.auto_merge !== null) return invalid('auto_merge_evidence_invalid')
  if (!Object.hasOwn(repo,'allow_auto_merge')) {
    if (!manual || !prSettingVisible) return invalid('auto_merge_evidence_invalid')
    manual.add('owner_auto_merge_check')
  } else if (repo.allow_auto_merge !== false) return invalid('auto_merge_evidence_invalid')
  const application = target === APPLICATION
  if (application && (!disposition || requireQueue)) return invalid('application_report_only')
  const app = application ? await applicationProtection(read) : null
  if (application && !app) return invalid('application_protection_invalid')
  if (application) manual.add('application_review')
  const trustedSha = main?.commit?.sha
  const baseSha = application ? app.baseSha : trustedSha
  const headSha = pr?.head?.sha
  if (main?.protected !== true || !SHA.test(trustedSha ?? '') || !SHA.test(headSha ?? '') ||
      pr?.number !== prNumber || pr.state !== 'open' || pr.draft !== false || pr.merged !== false ||
      pr.mergeable !== true || pr.mergeable_state !== 'clean' ||
      pr.base?.ref !== target || pr.base?.repo?.id !== REPOSITORY_ID || pr.base?.sha !== baseSha ||
      pr.head?.repo?.id !== REPOSITORY_ID || !Number.isSafeInteger(pr.changed_files) ||
      pr.changed_files < 1 || pr.changed_files > MAX_FILES || !Number.isSafeInteger(pr.user?.id)) {
    return invalid('pull_request_evidence_invalid')
  }
  const rules = checkProtectedRules(ruleset,manual,requireQueue)
  if (!rules || !checkRulesetInventory(rulesets)) return invalid('ruleset_evidence_invalid')
  const effectiveRulesSha256 = checkEffectiveRules(effectiveRules,ruleset,requireQueue)
  if (!effectiveRulesSha256) return invalid('effective_rules_evidence_invalid')
  if (classicProtection?.__httpStatus !== 404) return invalid('classic_protection_evidence_invalid')
  const inventory = application ? APPLICATION_WORKFLOW_BLOBS : TRUSTED_WORKFLOW_BLOBS
  if (application && !await readWorkflowInventory(trustedSha,read)) return invalid('workflow_inventory_invalid')
  const [filesRaw,reviews,comments,discussion,checkRuns,workflowBase,workflowHead,codeRows] = await Promise.all([
    readAllArray('/pulls/' + prNumber + '/files',read,{expectedCount:pr.changed_files}),
    readAllArray('/pulls/' + prNumber + '/reviews',read),
    readAllArray('/pulls/' + prNumber + '/comments',read),
    readAllArray('/issues/' + prNumber + '/comments',read),
    readAllArray('/commits/' + headSha + '/check-runs',read,{countFromResponse:true,itemKey:'check_runs'}),
    readWorkflowInventory(baseSha,read,true,inventory),readWorkflowInventory(headSha,read,!disposition,inventory),
    readTrustedCode(trustedSha,application ? trustedSha : headSha,read),
  ])
  if (!workflowBase || !workflowHead) return invalid('workflow_inventory_invalid')
  if (!codeRows) return invalid('verifier_inventory_invalid')
  const fileSet = validatedFileList(filesRaw,pr.changed_files,requireQueue)
  if (!fileSet) return invalid('diff_evidence_invalid')
  if (requireQueue && ['additions','deletions'].some(field =>
    pr[field] !== filesRaw.reduce((sum,file) => sum + file[field],0))) return invalid('diff_evidence_invalid')
  if (!reconcileProtected(fileSet.files,workflowHead,codeRows,manual,inventory)) return invalid('protected_diff_inconsistent')
  const reviewEvidence = verifyReviews(reviews,pr,headSha,(app ?? rules).requiredApprovals,manual)
  if (!reviewEvidence) return invalid('review_evidence_invalid')
  // REST does not prove resolution. Preserve every discussion for independent
  // thread review, even if its author is a bot. Never mark it resolved here.
  if (!comments || !discussion || pr.comments !== discussion.length || pr.review_comments !== comments.length) {
    return invalid('discussion_evidence_invalid')
  }
  if (comments.length || discussion.length) {
    if (!manual || !comments.every(validComment) || !discussion.every(validComment)) {
      return invalid('discussion_evidence_invalid')
    }
    manual.add('discussion')
  }

  if (!checkRuns) return invalid('required_check_evidence_invalid')
  const checks = []
  for (const required of (app ?? rules).requiredChecks) {
    if (typeof required?.context !== 'string' || !Number.isSafeInteger(required.integration_id)) {
      return invalid('required_check_evidence_invalid')
    }
    const named = checkRuns.filter(check => check.name === required.context)
    const matching = named.filter(check => check.app?.id === required.integration_id)
    if (named.length !== 1 || matching.length !== 1 || matching[0].head_sha !== headSha ||
        !Number.isSafeInteger(matching[0].id) || matching[0].id < 1 ||
        !Number.isSafeInteger(matching[0].app?.id) || !SHA.test(matching[0].head_sha ?? '') ||
        matching[0].status !== 'completed' || matching[0].conclusion !== 'success') {
      return invalid('required_check_evidence_invalid')
    }
    checks.push({name:required.context,appId:required.integration_id,checkRunId:matching[0].id})
  }
  const gate = checks.find(check => check.name === REQUIRED_GATE)
  if (!gate || gate.appId !== ACTIONS_APP_ID) return invalid('required_check_evidence_invalid')
  const gateRunId = gateRunIdFromUrl(checkRuns.find(check => check.id === gate.checkRunId)?.details_url)
  if (!Number.isSafeInteger(gateRunId)) return invalid('required_check_evidence_invalid')
  const [run,associatedPrs] = await Promise.all([
    read(API + '/actions/runs/' + gateRunId),
    // GitHub's Actions run representation can omit pull_requests even for a
    // real PR workflow run. The commit-to-PR endpoint is the independent
    // association source; the run's pull_requests field, when present, must
    // agree with it but is not required to be populated.
    readAllArray('/commits/' + headSha + '/pulls',read),
  ])
  if (disposition && (associatedCandidates(associatedPrs ?? [],headSha,true).length !== 1 ||
      run?.pull_requests?.length > 1)) return invalid('trigger_pr_association_ambiguous')
  const associatedByCommit = associatedPrs?.some(item =>
    item?.number === prNumber && item.state === 'open' &&
    item.head?.repo?.id === REPOSITORY_ID && item.head?.sha === headSha &&
    item.base?.repo?.id === REPOSITORY_ID && item.base?.ref === target && item.base?.sha === baseSha)
  const runAssociations = run?.pull_requests
  if (requireQueue && (!Number.isSafeInteger(run?.check_suite_id) || run.check_suite_id < 1 ||
      !exactRequiredGate({total_count:checkRuns.length,check_runs:checkRuns},
        {headSha,checkId:gate.checkRunId,checkSuiteId:run.check_suite_id,runId:expectedRequiredRunId}) ||
      runAssociations?.length > 1 ||
      associatedPrs?.filter(item => item.state === 'open' && item.head?.sha === headSha &&
        item.base?.ref === TARGET).length !== 1)) return invalid('required_run_evidence_invalid')
  const runAssociationAgrees = runAssociations === undefined ||
    (Array.isArray(runAssociations) && (runAssociations.length === 0 ||
      (runAssociations.every(item => Number.isSafeInteger(item?.number) && item.number > 0 &&
        Number.isSafeInteger(item.head?.repo?.id) && SHA.test(item.head?.sha ?? '') &&
        Number.isSafeInteger(item.base?.repo?.id) && typeof item.base?.ref === 'string' &&
        SHA.test(item.base?.sha ?? '')) && runAssociations.some(item =>
          item.number === prNumber && item.head.repo.id === REPOSITORY_ID && item.head.sha === headSha &&
          item.base.repo.id === REPOSITORY_ID && item.base.ref === target && item.base.sha === baseSha))))
  if (run?.id !== gateRunId || run.workflow_id !== CI_WORKFLOW_ID ||
      run.path !== '.github/workflows/ci.yml' || run.event !== 'pull_request' ||
      run.head_sha !== headSha || run.status !== 'completed' || run.conclusion !== 'success' ||
      run.repository?.id !== REPOSITORY_ID || run.head_repository?.id !== REPOSITORY_ID || !associatedByCommit || !runAssociationAgrees ||
      (expectedRequiredRunId !== undefined && gateRunId !== expectedRequiredRunId)) {
    return invalid('required_run_evidence_invalid')
  }
  // Production changes always require manual review of every changed path.
  const risk = application
    ? {risk:'high_risk',highRiskPaths:fileSet.files.map(file => file.filename)}
    : classifyRisk(fileSet.files)
  if (manual && risk.risk === 'high_risk') manual.add('protected_change')
  return {
    repositoryId:REPOSITORY_ID,ownerId:OWNER_ID,prNumber,headSha,baseSha,
    diffSha256:fileSet.diffSha256,changedFiles:fileSet.files.length,diffBytes:fileSet.diffBytes,
    risk,reviewEvidence,reviewEvidenceSha256:sha256(JSON.stringify(reviews)),
    rulesetSha256:rules.rulesetSha256,effectiveRulesSha256,checks,workflowRunId:gateRunId,
    ...(application ? {target,trustedSha,protectionSha256:app.protectionSha256} : {}),
    ...(requireQueue ? {checkSuiteId:run.check_suite_id} : {}),
    reviewThreads:comments.length ? 'resolution_unknown' : 'none_reported_by_rest',
    ...(manual ? {
      manualChecks:[...manual].sort(),
      discussionSha256:sha256(JSON.stringify([comments,discussion])),
      trustedCodeSha256:sha256(JSON.stringify(codeRows)),
    } : {}),
  }
}

async function inspectGithubPrRiskReview(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options) ||
      !Number.isSafeInteger(options.prNumber) || options.prNumber < 1 ||
      Object.keys(options).some(key => key !== 'prNumber')) {
    return blocked('invalid_input')
  }
  try {
    const read = createAuthenticatedReadClient()
    const first = await snapshot(options.prNumber,read)
    if (!first) return blocked('evidence_missing_stale_or_untrusted')
    const second = await snapshot(options.prNumber,read)
    if (!second || JSON.stringify(first) !== JSON.stringify(second)) {
      return blocked('state_changed_during_inspection')
    }
    if (first.risk.risk === 'high_risk') {
      return Object.freeze({status:'BLOCKED',mergeAuthorized:false,reason:'high_risk_change',...first})
    }
    if (first.risk.risk !== 'low_risk') {
      return blocked('risk_unknown', {repositoryId:REPOSITORY_ID,prNumber:options.prNumber,
        headSha:first.headSha,baseSha:first.baseSha,diffSha256:first.diffSha256,risk:first.risk})
    }
    return Object.freeze({status:'OBSERVATION_ONLY',mergeAuthorized:false,reason:'read_only_evidence_only',...first})
  } catch (error) {
    if (error instanceof GitHubReadError) return blocked(error.reason)
    return blocked('github_unavailable_or_invalid')
  }
}

// Neither public inspector accepts a caller-supplied policy or evidence.
// The workflow's disposition reports required human checks separately from
// the strict risk inspector, which never accepts unverified observations.
function inspectWorkflowDisposition(options) { return inspectRun(options,true) }
function inspectGithubWorkflowRunRiskReview(options) { return inspectRun(options,false) }

// The five inputs are comparison pins only. All observations, including the
// workflow association and normalized diff digest, come from fresh API reads.
async function inspectLowRiskPreflight(options) {
  const keys = ['prNumber','headSha','baseSha','diffSha256','workflowRunId']
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Reflect.ownKeys(options).length !== keys.length || !keys.every(key => Object.hasOwn(options,key))) {
    return blocked('invalid_input')
  }
  const {prNumber,headSha,baseSha,diffSha256,workflowRunId} = options
  if (!Number.isSafeInteger(prNumber) || prNumber < 1 ||
      typeof headSha !== 'string' || !SHA.test(headSha) || typeof baseSha !== 'string' || !SHA.test(baseSha) ||
      typeof diffSha256 !== 'string' || !SHA256.test(diffSha256)) return blocked('invalid_input')
  return inspectRun({workflowRunId},false,{prNumber,headSha,baseSha,diffSha256})
}

async function inspectRun(options,disposition,expected) {
  if (options === null || typeof options !== 'object' || Array.isArray(options) ||
      !Number.isSafeInteger(options.workflowRunId) || options.workflowRunId < 1 ||
      Object.keys(options).some(key => key !== 'workflowRunId')) return blocked('invalid_input')
  try {
    const read = createAuthenticatedReadClient()
    const triggerRun = await read(API + '/actions/runs/' + options.workflowRunId)
    if (triggerRun?.id !== options.workflowRunId ||
        triggerRun.workflow_id !== TRUSTED_RUNTIME_WORKFLOW_ID ||
        triggerRun.path !== '.github/workflows/ci.yml' || triggerRun.event !== 'pull_request' ||
        triggerRun.status !== 'completed' || triggerRun.conclusion !== 'success' ||
        triggerRun.repository?.id !== REPOSITORY_ID || triggerRun.head_repository?.id !== REPOSITORY_ID || !SHA.test(triggerRun.head_sha ?? '')) {
      return blocked('trigger_run_untrusted_or_incomplete')
    }
    const associatedPrs = await readAllArray('/commits/' + triggerRun.head_sha + '/pulls',read)
    if (!associatedPrs) return blocked('trigger_pr_association_unavailable')
    const candidates = associatedCandidates(associatedPrs,triggerRun.head_sha,disposition)
    if (candidates.length !== 1) return blocked('trigger_pr_association_ambiguous')
    const prNumber = candidates[0].number
    const mode = {disposition,requireQueue:!!expected,target:candidates[0].base.ref}
    const first = await snapshot(prNumber,read,options.workflowRunId,mode)
    if (!first) return blocked('evidence_missing_stale_or_untrusted')
    if (disposition && (first.headSha !== triggerRun.head_sha || first.baseSha !== candidates[0].base.sha)) {
      return blocked('trigger_pr_revision_changed')
    }
    if (expected && (prNumber !== expected.prNumber || first.headSha !== expected.headSha ||
        first.headSha !== triggerRun.head_sha || first.baseSha !== expected.baseSha ||
        first.diffSha256 !== expected.diffSha256 || first.checkSuiteId !== triggerRun.check_suite_id)) {
      return blocked('candidate_scope_mismatch')
    }
    const second = await snapshot(prNumber,read,options.workflowRunId,{...mode,recheck:true})
    const finalTriggerRun = await read(API + '/actions/runs/' + options.workflowRunId)
    if (!second || JSON.stringify(first) !== JSON.stringify(second) ||
        JSON.stringify(triggerRun) !== JSON.stringify(finalTriggerRun)) {
      return blocked('state_changed_during_inspection')
    }
    if (expected) {
      if (first.risk.risk !== 'low_risk') return blocked('candidate_not_low_risk')
      return Object.freeze({status:'OBSERVATION_ONLY',mergeAuthorized:false,reason:'independent_review_required',
        repositoryId:REPOSITORY_ID,prNumber,target:TARGET,headSha:first.headSha,baseSha:first.baseSha,
        diffSha256:first.diffSha256,workflowRunId:first.workflowRunId,checkSuiteId:first.checkSuiteId,
        requiredGateCheckId:first.checks.find(check => check.name === REQUIRED_GATE).checkRunId,
        risk:'low_risk',mergeQueueEnforced:true,rulesetId:RULESET_ID,
        pendingAssessments:Object.freeze(['reviewer','qa','security','applicable_specialists','merge_manager'])})
    }
    if (disposition && first.manualChecks.length && first.risk.risk !== 'unknown') {
      return Object.freeze({status:'MANUAL_REVIEW_REQUIRED',mergeAuthorized:false,
        reason:'independent_review_required',manualChecks:first.manualChecks,
        ...(first.target === APPLICATION ? {target:APPLICATION,trustedSha:first.trustedSha} : {}),
        repositoryId:REPOSITORY_ID,prNumber,headSha:first.headSha,baseSha:first.baseSha,
        diffSha256:first.diffSha256,risk:first.risk,triggerWorkflowRunId:options.workflowRunId})
    }
    if (first.risk.risk === 'high_risk') {
      return Object.freeze({status:'BLOCKED',mergeAuthorized:false,reason:'high_risk_change',
        ...first,triggerWorkflowRunId:options.workflowRunId})
    }
    if (first.risk.risk !== 'low_risk') {
      return blocked('risk_unknown',{repositoryId:REPOSITORY_ID,prNumber,headSha:first.headSha,
        baseSha:first.baseSha,diffSha256:first.diffSha256,risk:first.risk,
        triggerWorkflowRunId:options.workflowRunId})
    }
    return Object.freeze({status:'OBSERVATION_ONLY',mergeAuthorized:false,reason:'read_only_evidence_only',
      ...first,triggerWorkflowRunId:options.workflowRunId})
  } catch (error) {
    if (error instanceof GitHubReadError) return blocked(error.reason)
    return blocked('github_unavailable_or_invalid')
  }
}

module.exports = {
  inspectGithubPrRiskReview, inspectGithubWorkflowRunRiskReview, inspectWorkflowDisposition, inspectLowRiskPreflight,
  digestReviewedFiles, classifyRisk, WORKFLOW_EFFECT_RULES,
  TRUSTED_WORKFLOW_BLOBS, APPLICATION_WORKFLOW_BLOBS, TRUSTED_CODE_PATHS,
}
