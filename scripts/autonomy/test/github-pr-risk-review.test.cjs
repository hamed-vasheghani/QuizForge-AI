'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const {
  inspectGithubPrRiskReview, inspectGithubWorkflowRunRiskReview, inspectWorkflowDisposition,
  classifyRisk, TRUSTED_WORKFLOW_BLOBS, APPLICATION_WORKFLOW_BLOBS, inspectLowRiskPreflight, digestReviewedFiles,
} = require('../github-pr-risk-review.cjs')
const { runTrustedGithubVerifier, reportOutcome } = require('../run-trusted-github-verifier.cjs')

const repoRoot = 'https://api.github.com/repos/hamed-vasheghani/QuizForge-AI'
const repositoryId = 1307099196
const ownerId = 148009407
const prNumber = 42
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const gateRunId = 9812
const gateCheckId = 9912
const testToken = 'github_pat_test_read_only_1234567890'

function fixture(changes = [{filename:'docs/feature.md',status:'added',sha:'c'.repeat(40),
  additions:1,deletions:0,changes:1,patch:'+note'}]) {
  let currentHead = head
  let currentBase = base
  let currentFiles = changes
  let reviews = [{id:5,state:'APPROVED',commit_id:head,submitted_at:'2026-11-16T00:00:00Z',
    body:'',author_association:'OWNER',user:{id:8,login:'reviewer',type:'User'}}]
  let comments = []
  let checkRuns = [{id:gateCheckId,name:'Required PR gate',head_sha:head,status:'completed',
    conclusion:'success',app:{id:15368},details_url:`https://github.com/hamed-vasheghani/QuizForge-AI/actions/runs/${gateRunId}/job/22`}]
  // GitHub REST can omit pull_requests on an otherwise valid workflow run.
  let run = {id:gateRunId,workflow_id:330113334,path:'.github/workflows/ci.yml',event:'pull_request',
    head_sha:head,status:'completed',conclusion:'success',repository:{id:repositoryId},
    head_repository:{id:repositoryId},pull_requests:[]}
  let ruleset = {id:21886458,source_type:'Repository',source:'hamed-vasheghani/QuizForge-AI',
    target:'branch',enforcement:'active',bypass_actors:[],
    conditions:{ref_name:{include:['~DEFAULT_BRANCH'],exclude:[]}},
    rules:[{type:'deletion'},{type:'non_fast_forward'},
      {type:'pull_request',parameters:{required_approving_review_count:1,required_reviewers:[]}},
      {type:'required_status_checks',parameters:{strict_required_status_checks_policy:true,
        required_status_checks:[{context:'Required PR gate',integration_id:15368}]}}]}
  const activeRulesetSummary = [{id:21886458,name:'Protect main',target:'branch',source_type:'Repository',
    source:'hamed-vasheghani/QuizForge-AI',enforcement:'active'}]
  const effectiveRules = [
    {type:'deletion',ruleset_id:21886458,ruleset_source_type:'Repository',ruleset_source:'hamed-vasheghani/QuizForge-AI'},
    {type:'non_fast_forward',ruleset_id:21886458,ruleset_source_type:'Repository',ruleset_source:'hamed-vasheghani/QuizForge-AI'},
    {type:'pull_request',ruleset_id:21886458,ruleset_source_type:'Repository',ruleset_source:'hamed-vasheghani/QuizForge-AI',
      parameters:{required_approving_review_count:1,required_reviewers:[]}},
    {type:'required_status_checks',ruleset_id:21886458,ruleset_source_type:'Repository',ruleset_source:'hamed-vasheghani/QuizForge-AI',
      parameters:{strict_required_status_checks_policy:true,
        required_status_checks:[{context:'Required PR gate',integration_id:15368}]}},
  ]
  const workflowInventory = Object.entries(TRUSTED_WORKFLOW_BLOBS).map(([path,sha]) => ({type:'file',path,sha}))
  const codeSha = 'd'.repeat(40)
  const calls = new Map()

  function route(url) {
    const parsed = new URL(url)
    const path = parsed.pathname.replace('/repos/hamed-vasheghani/QuizForge-AI','')
    const page = Number(parsed.searchParams.get('page') ?? '1')
    if (path === '') return {id:repositoryId,owner:{id:ownerId},full_name:'hamed-vasheghani/QuizForge-AI',
      default_branch:'main',allow_auto_merge:false}
    if (path === `/pulls/${prNumber}`) return {number:prNumber,state:'open',draft:false,merged:false,
      mergeable:true,mergeable_state:'clean',comments:0,review_comments:comments.length,
      changed_files:currentFiles.length,user:{id:7},head:{sha:currentHead,repo:{id:repositoryId}},
      base:{ref:'main',sha:currentBase,repo:{id:repositoryId}}}
    if (path === '/branches/main') return {protected:true,commit:{sha:currentBase}}
    if (path === '/branches/main/protection') return {__httpStatus:404}
    if (path === '/rulesets/21886458') return ruleset
    if (path === '/rulesets') return activeRulesetSummary
    if (path === '/rules/branches/main') return effectiveRules
    if (path === `/pulls/${prNumber}/files`) return currentFiles.slice((page - 1) * 100,page * 100)
    if (path === `/pulls/${prNumber}/reviews`) return page === 1 ? reviews : []
    if (path === `/pulls/${prNumber}/comments`) return page === 1 ? comments : []
    if (path === `/issues/${prNumber}/comments`) return []
    if (path === `/commits/${currentHead}/check-runs`) return {total_count:checkRuns.length,
      check_runs:checkRuns.slice((page - 1) * 100,page * 100)}
    if (path === `/commits/${currentHead}/pulls`) return [{number:prNumber,state:'open',
      head:{sha:currentHead,repo:{id:repositoryId}},
      base:{ref:'main',sha:currentBase,repo:{id:repositoryId}}}]
    if (path === `/actions/runs/${gateRunId}`) return run
    if (path === '/contents/.github/workflows') return workflowInventory
    if (path.startsWith('/contents/')) return {type:'file',sha:codeSha}
    throw new Error(`Unexpected read URL: ${url}`)
  }
  return {
    read: async url => {
      const key = new URL(url).pathname + new URL(url).search
      calls.set(key,(calls.get(key) ?? 0) + 1)
      return structuredClone(route(url))
    },
    setFiles(value) { currentFiles = value },
    setReviews(value) { reviews = value },
    setComments(value) { comments = value },
    setChecks(value) { checkRuns = value },
    getCheck() { return structuredClone(checkRuns[0]) },
    setRun(value) { run = value },
    getRun() { return structuredClone(run) },
    setRuleset(value) { ruleset = value },
    setHead(value) { currentHead = value },
    setBase(value) { currentBase = value },
    calls,
  }
}

async function inspectWithFetch(fetchImplementation, token = testToken) {
  const previousFetch = global.fetch
  const hadToken = Object.hasOwn(process.env,'QUIZFORGE_GITHUB_READ_TOKEN')
  const previousToken = process.env.QUIZFORGE_GITHUB_READ_TOKEN
  if (token === undefined) delete process.env.QUIZFORGE_GITHUB_READ_TOKEN
  else process.env.QUIZFORGE_GITHUB_READ_TOKEN = token
  global.fetch = fetchImplementation
  try { return await inspectGithubPrRiskReview({prNumber}) }
  finally {
    global.fetch = previousFetch
    if (hadToken) process.env.QUIZFORGE_GITHUB_READ_TOKEN = previousToken
    else delete process.env.QUIZFORGE_GITHUB_READ_TOKEN
  }
}

async function inspectWithRead(read, token = testToken, onRequest) {
  return inspectWithFetch(async (url,init) => {
    onRequest?.(String(url),init)
    const value = await read(String(url))
    if (value?.__httpStatus) {
      const payload = {message:value.message}
      return {ok:false,status:value.__httpStatus,headers:new Headers(value.headers ?? {}),
        json:async () => payload,clone() { return this }}
    }
    return {ok:true,status:200,headers:new Headers(),json:async () => value}
  },token)
}

async function inspectWorkflowWithRead(read, workflowRunId = gateRunId, token = testToken,
  inspector = inspectGithubWorkflowRunRiskReview) {
  const previousFetch = global.fetch
  const hadToken = Object.hasOwn(process.env,'QUIZFORGE_GITHUB_READ_TOKEN')
  const previousToken = process.env.QUIZFORGE_GITHUB_READ_TOKEN
  if (token === undefined) delete process.env.QUIZFORGE_GITHUB_READ_TOKEN
  else process.env.QUIZFORGE_GITHUB_READ_TOKEN = token
  global.fetch = async url => {
    const value = await read(String(url))
    if (value?.__httpStatus) return {ok:false,status:value.__httpStatus,headers:new Headers(value.headers ?? {}),
      json:async () => ({message:value.message}),clone() { return this }}
    return {ok:true,status:200,headers:new Headers(),json:async () => value}
  }
  try { return await inspector({workflowRunId}) }
  finally {
    global.fetch = previousFetch
    if (hadToken) process.env.QUIZFORGE_GITHUB_READ_TOKEN = previousToken
    else delete process.env.QUIZFORGE_GITHUB_READ_TOKEN
  }
}

async function runVerifierWithEnvironment(env,token) {
  const names = ['GITHUB_EVENT_NAME','GITHUB_REPOSITORY','GITHUB_REF','GITHUB_SHA','GITHUB_EVENT_PATH',
    'QUIZFORGE_GITHUB_READ_TOKEN']
  const previous = new Map(names.map(name => [name,{present:Object.hasOwn(process.env,name),value:process.env[name]}]))
  for (const name of names) {
    if (name === 'QUIZFORGE_GITHUB_READ_TOKEN') {
      if (token === undefined) delete process.env[name]
      else process.env[name] = token
    } else if (env[name] === undefined) delete process.env[name]
    else process.env[name] = env[name]
  }
  try { return await runTrustedGithubVerifier() }
  finally {
    for (const [name,value] of previous) {
      if (value.present) process.env[name] = value.value
      else delete process.env[name]
    }
  }
}

test('clean evidence is observation-only and cannot authorize a merge', async () => {
  const data = fixture()
  const requests = []
  const result = await inspectWithRead(data.read,testToken,(url,init) => requests.push({url,init}))
  assert.equal(result.status,'OBSERVATION_ONLY')
  assert.equal(result.mergeAuthorized,false)
  assert.equal(result.headSha,head)
  assert.equal(result.baseSha,base)
  assert.match(result.diffSha256,/^[a-f0-9]{64}$/)
  assert.match(result.reviewEvidenceSha256,/^[a-f0-9]{64}$/)
  assert.match(result.rulesetSha256,/^[a-f0-9]{64}$/)
  assert.ok(requests.length > 1)
  assert.ok(requests.every(({url,init}) => url.startsWith(repoRoot) && init.method === 'GET' &&
    init.redirect === 'error' && init.headers.Authorization === 'Bearer ' + testToken))
  assert.equal(JSON.stringify(result).includes(testToken),false)
})

test('empty Actions run pull_requests is reconciled using the authenticated commit-to-PR endpoint', async () => {
  const data = fixture()
  const result = await inspectWithRead(data.read)
  assert.equal(data.getRun().pull_requests.length,0)
  assert.equal(result.status,'OBSERVATION_ONLY')
  assert.equal(result.mergeAuthorized,false)
  assert.equal(data.calls.get(`/repos/hamed-vasheghani/QuizForge-AI/commits/${head}/pulls?per_page=100&page=1`),2)
})

test('contradictory commit-to-PR association or run association fails closed', async t => {
  await t.test('no matching PR association', async () => {
    const data = fixture()
    const result = await inspectWithRead(async url => {
      if (new URL(url).pathname === `/repos/hamed-vasheghani/QuizForge-AI/commits/${head}/pulls`) return []
      return data.read(url)
    })
    assert.equal(result.status,'UNVERIFIED')
    assert.equal(result.mergeAuthorized,false)
  })
  await t.test('populated run association disagrees', async () => {
    const data = fixture()
    data.setRun({...data.getRun(),pull_requests:[{number:prNumber,head:{repo:{id:repositoryId},sha:'f'.repeat(40)},
      base:{repo:{id:repositoryId},ref:'main',sha:base}}]})
    const result = await inspectWithRead(data.read)
    assert.equal(result.status,'UNVERIFIED')
    assert.equal(result.mergeAuthorized,false)
  })
  await t.test('malformed present run associations are rejected', async () => {
    const data = fixture()
    const original = data.getRun()
    for (const malformed of [null,'not-an-array',{},[null,{number:prNumber,
      head:{repo:{id:repositoryId},sha:head},base:{repo:{id:repositoryId},ref:'main',sha:base}}]]) {
      data.setRun({...original,pull_requests:malformed})
      const result = await inspectWithRead(data.read)
      assert.equal(result.status,'UNVERIFIED')
      assert.equal(result.mergeAuthorized,false)
    }
  })
})

test('trusted workflow_run entry point binds the event to a default-branch checkout and live run', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'qfn-trusted-runner-'))
  const eventPath = path.join(temp,'event.json')
  const checkedOutSha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
  const event = {workflow_run:{id:gateRunId,workflow_id:330113334,event:'pull_request',head_sha:head,
    repository:{id:repositoryId},head_repository:{id:repositoryId}}}
  fs.writeFileSync(eventPath,JSON.stringify(event))
  const env = {GITHUB_EVENT_NAME:'workflow_run',GITHUB_REPOSITORY:'hamed-vasheghani/QuizForge-AI',
    GITHUB_REF:'refs/heads/main',GITHUB_SHA:checkedOutSha,GITHUB_EVENT_PATH:eventPath}
  const previousFetch = global.fetch
  const data = fixture()
  data.setBase(checkedOutSha)
  let read = data.read
  global.fetch = async url => {
    const value = await read(String(url))
    if (value?.__httpStatus) return {ok:false,status:value.__httpStatus,headers:new Headers(value.headers ?? {}),
      json:async () => ({message:value.message}),clone() { return this }}
    return {ok:true,status:200,headers:new Headers(),json:async () => value}
  }
  try {
    const result = await runVerifierWithEnvironment(env,testToken)
    assert.equal(result.status,'OBSERVATION_ONLY')
    assert.equal(result.mergeAuthorized,false)
    assert.equal(result.prNumber,prNumber)
    assert.equal(result.triggerWorkflowRunId,gateRunId)
    assert.equal(JSON.stringify(result).includes(testToken),false)
    assert.equal(reportOutcome(result,false,assert.fail),0)
    assert.equal(reportOutcome({...result,manualChecks:['owner_bypass_check']},true,assert.fail),1)
    read = applicationRead(checkedOutSha)
    const application = await runVerifierWithEnvironment(env,testToken)
    assert.equal(application.target,'application/production')
    assert.equal(application.trustedSha,checkedOutSha)
    assert.equal(application.baseSha,appBase)
    assert.equal(application.mergeAuthorized,false)
    assert.equal(reportOutcome(application,true,() => {}),0)
    assert.equal(reportOutcome(application,false,assert.fail),1)
    for (const change of [{target:'main'},{trustedSha:null},{manualChecks:['protected_change']},
      {status:'OBSERVATION_ONLY'}, {risk:'low_risk'}]) {
      assert.equal(reportOutcome({...application,...change},true,assert.fail),1)
    }
    read = applicationRead(base)
    assert.equal((await runVerifierWithEnvironment(env,testToken)).reason,'trusted_default_branch_revision_changed')
    read = autoMergeRead(undefined,null,data)
    const ownerCheck = await runVerifierWithEnvironment(env,testToken)
    assert.deepEqual(ownerCheck.manualChecks,['owner_auto_merge_check'])
    assert.equal(reportOutcome(ownerCheck,false,assert.fail),1)
    const warnings = []
    assert.equal(reportOutcome(ownerCheck,true,line => warnings.push(line)),0)
    assert.match(warnings.join(' '),/auto[ -]?merge/i)
    read = autoMergeRead('private text',null,data)
    const invalidFlag = await runVerifierWithEnvironment(env,testToken)
    assert.equal(invalidFlag.reason,'auto_merge_evidence_invalid')
    assert.equal(reportOutcome(invalidFlag,true,assert.fail),1)
    assert.ok(!JSON.stringify(invalidFlag).includes('private text'))
    read = data.read
    data.setFiles([modified('AGENTS.md')])
    const manual = await runVerifierWithEnvironment(env,testToken)
    assert.equal(manual.status,'MANUAL_REVIEW_REQUIRED')
    assert.equal(manual.mergeAuthorized,false)
    assert.ok(manual.manualChecks.includes('protected_change'))
    const lines = []
    const emit = line => lines.push(line)
    assert.equal(reportOutcome(manual,false,emit),1)
    assert.equal(lines.length,0)
    assert.equal(reportOutcome(manual,true,emit),0)
    assert.match(lines[0],/^::warning::.*[Mm]anual review required.*[Mm]erge verification denied/)
    for (const key of Object.keys(manual)) {
      const partial = {...manual}
      delete partial[key]
      assert.equal(reportOutcome(partial,true,() => assert.fail('accepted report without ' + key)),1,key)
    }
    for (const invalid of [{mergeAuthorized:true},{status:'UNVERIFIED'},{status:'BLOCKED'},
      {manualChecks:['untrusted']},{manualChecks:[]},{manualChecks:['discussion']},
      {risk:'low_risk'},{risk:'unknown'},{repositoryId:1},{prNumber:0},{headSha:'invalid'}]) {
      assert.equal(reportOutcome({...manual,...invalid},true,assert.fail),1)
    }
    fs.writeFileSync(eventPath,JSON.stringify({workflow_run:{...event.workflow_run,head_sha:'f'.repeat(40)}}))
    const staleHead = await runVerifierWithEnvironment(env,testToken)
    assert.equal(staleHead.status,'UNVERIFIED')
    assert.equal(staleHead.reason,'trusted_trigger_revision_changed')
    fs.writeFileSync(eventPath,JSON.stringify(event))
    data.setBase('b'.repeat(40))
    assert.equal((await runVerifierWithEnvironment(env,testToken)).status,'UNVERIFIED')
    data.setFiles([modified('docs/feature.md')])
    const staleMain = await runVerifierWithEnvironment(env,testToken)
    assert.equal(staleMain.status,'UNVERIFIED')
    assert.equal(staleMain.reason,'trusted_default_branch_revision_changed')
    await t.test('missing app credential remains unverified', async () => {
      const missing = await runVerifierWithEnvironment(env,undefined)
      assert.equal(missing.status,'UNVERIFIED')
      assert.equal(missing.mergeAuthorized,false)
      assert.equal(missing.reason,'authentication_context_missing')
    })
    await t.test('old namespace, non-default ref and changed checkout SHA are rejected before API access', async () => {
      const oldFetch = global.fetch
      let calls = 0
      global.fetch = async () => { calls += 1; throw new Error('must not make API request') }
      try {
        assert.equal((await runVerifierWithEnvironment({...env,GITHUB_REPOSITORY:'HamedGithubforwork/QuizForge-AI'},testToken)).reason,
          'trusted_default_branch_context_invalid')
        assert.equal((await runVerifierWithEnvironment({...env,GITHUB_REF:'refs/heads/topic'},testToken)).reason,
          'trusted_default_branch_context_invalid')
        assert.equal((await runVerifierWithEnvironment({...env,GITHUB_SHA:'f'.repeat(40)},testToken)).reason,
          'trusted_checkout_sha_mismatch')
        assert.equal(calls,0)
      } finally { global.fetch = oldFetch }
    })
    await t.test('malformed trigger identity and malformed event fail closed', async () => {
      fs.writeFileSync(eventPath,JSON.stringify({...event,workflow_run:{...event.workflow_run,repository:{id:1}}}))
      assert.equal((await runVerifierWithEnvironment(env,testToken)).reason,'trigger_event_untrusted_or_incomplete')
      fs.writeFileSync(eventPath,JSON.stringify({...event,workflow_run:{...event.workflow_run,head_repository:{id:1}}}))
      assert.equal((await runVerifierWithEnvironment(env,testToken)).reason,'trigger_event_untrusted_or_incomplete')
      fs.writeFileSync(eventPath,'{')
      assert.equal((await runVerifierWithEnvironment(env,testToken)).reason,'event_payload_invalid')
    })
  } finally {
    global.fetch = previousFetch
    fs.rmSync(temp,{recursive:true,force:true})
  }
})

test('privileged workflow is main-revision-only, read-only, and never executes PR artifacts or code', () => {
  const workflowFile = path.join(__dirname,'../../../.github/workflows/trusted-github-pr-verification.yml')
  const workflow = fs.readFileSync(workflowFile,'utf8')
  assert.match(workflow,/^\s*run: node scripts\/autonomy\/run-trusted-github-verifier\.cjs --report\s*$/m)
  assert.match(workflow,/workflow_run:[\s\S]*workflows:\s*\[CI\][\s\S]*types:\s*\[completed\]/)
  assert.match(workflow,/workflow_id == 330113334/)
  assert.match(workflow,/workflow_run\.event == 'pull_request'/)
  assert.match(workflow,/workflow_run\.conclusion == 'success'/)
  assert.match(workflow,/workflow_run\.head_repository\.id == 1307099196/)
  assert.match(workflow,/repository\.id == 1307099196/)
  assert.match(workflow,/uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1/)
  assert.match(workflow,/ref: \$\{\{ github\.sha \}\}/)
  assert.match(workflow,/persist-credentials: false/)
  assert.match(workflow,/uses: actions\/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510/)
  assert.match(workflow,/^\s*owner:\s*hamed-vasheghani\s*$/m)
  assert.match(workflow,/client-id:\s*\$\{\{\s*vars\.QUIZFORGE_VERIFIER_APP_CLIENT_ID\s*\}\}/)
  assert.match(workflow,/if:\s*\$\{\{\s*vars\.QUIZFORGE_VERIFIER_APP_CLIENT_ID != ''\s*\}\}/)
  assert.match(workflow,/^\s*private-key:\s*\$\{\{\s*secrets\.QUIZFORGE_VERIFIER_APP_PRIVATE_KEY\s*\}\}\s*$/m)
  assert.equal(workflow.split('secrets.QUIZFORGE_VERIFIER_APP_PRIVATE_KEY').length - 1,1,
    'the App private key must appear only in the token action input')
  assert.equal(workflow.split('secrets.').length - 1,1,
    'the trusted workflow must not expose any other secret reference')
  assert.doesNotMatch(workflow,/APP_PRIVATE_KEY:\s*\$\{\{\s*secrets\./)
  assert.doesNotMatch(workflow,/QUIZFORGE_VERIFIER_APP_ID|app-config/)
  for (const permission of ['actions','administration','checks','contents','pull-requests']) {
    assert.match(workflow,new RegExp(`permission-${permission}: read`))
  }
  assert.doesNotMatch(workflow,/permission-[a-z-]+:\s*write/)
  assert.doesNotMatch(workflow,/pull_request_target:|workflow_dispatch:|repository_dispatch:/)
  assert.doesNotMatch(workflow,/actions\/(?:upload|download)-artifact|actions\/cache/)
  assert.doesNotMatch(workflow,/aws|terraform|deploy|docker\/build-push/i)
  assert.doesNotMatch(workflow,/QUIZFORGE_GITHUB_READ_TOKEN:\s*\$\{\{\s*github\.token/)
  assert.match(workflow,/QUIZFORGE_GITHUB_READ_TOKEN:\s*\$\{\{\s*steps\.app-token\.outputs\.token\s*\}\}/)
  assert.match(workflow,/permissions:\s*\{\}/)
  assert.match(workflow,/contents: read/)
  for (const trustedWorkflow of [
    '.github/workflows/ci.yml',
    '.github/workflows/quizforge-autonomy-bridge.yml',
    '.github/workflows/trusted-github-pr-verification.yml',
  ]) {
    const sourcePath = path.join(__dirname,'../../../',trustedWorkflow)
    const actualBlob = execFileSync('git',['hash-object',sourcePath],{encoding:'utf8'}).trim()
    assert.equal(TRUSTED_WORKFLOW_BLOBS[trustedWorkflow],actualBlob,
      `${trustedWorkflow} must match its independently reviewed source pin`)
  }
})

test('workflow_run live verifier is scoped to the successful PR Required PR gate run', async t => {
  await t.test('valid live-run correlation is observation-only',async () => {
    const data = fixture()
    const result = await inspectWorkflowWithRead(data.read)
    assert.equal(result.status,'OBSERVATION_ONLY')
    assert.equal(result.mergeAuthorized,false)
    assert.equal(result.workflowRunId,gateRunId)
    assert.equal(result.triggerWorkflowRunId,gateRunId)
  })
  await t.test('wrong workflow, event, repository, or conclusion is rejected',async () => {
    const data = fixture()
    const original = data.getRun()
    for (const change of [
      {workflow_id:7},{event:'push'},{repository:{id:1}},{conclusion:'failure'},
    ]) {
      data.setRun({...original,...change})
      const result = await inspectWorkflowWithRead(data.read)
      assert.equal(result.status,'UNVERIFIED')
      assert.equal(result.mergeAuthorized,false)
    }
  })
  await t.test('runtime run id must be the exact Required PR gate run',async () => {
    const data = fixture()
    const differentRunId = gateRunId + 1
    data.setChecks([{
      ...data.getCheck(),
      details_url:`https://github.com/hamed-vasheghani/QuizForge-AI/actions/runs/${differentRunId}/job/22`,
    }])
    // The requested workflow_run remains valid. The gate points to a different
    // otherwise valid run; only the exact trigger-to-gate binding should reject it.
    const result = await inspectWorkflowWithRead(async url => {
      const parsed = new URL(url)
      if (parsed.pathname === `/repos/hamed-vasheghani/QuizForge-AI/actions/runs/${differentRunId}`) {
        return {...data.getRun(),id:differentRunId}
      }
      return data.read(url)
    },gateRunId)
    assert.equal(result.status,'UNVERIFIED')
    assert.equal(result.mergeAuthorized,false)
  })
  assert.equal((await inspectGithubWorkflowRunRiskReview()).reason,'invalid_input')
  assert.equal((await inspectGithubWorkflowRunRiskReview({workflowRunId:gateRunId,prNumber})).reason,'invalid_input')
})

function modified(filename) {
  return {filename,status:'modified',sha:'e'.repeat(40),additions:1,deletions:1,changes:2,patch:'-old\n+new'}
}

const disposition = read => inspectWorkflowWithRead(read,gateRunId,testToken,inspectWorkflowDisposition)
const workflow = '.github/workflows/ci.yml'
const verifier = 'scripts/autonomy/github-pr-risk-review.cjs'

const appBase = '9'.repeat(40)
const appBranch = '/branches/application%2Fproduction'
const appProtection = appBranch + '/protection'

function applicationRead(mainSha = base, mutate = () => {}) {
  const data = fixture([modified('AGENTS.md'),modified('desktop/package.json')])
  data.setBase(mainSha)
  data.setReviews([])
  const checks = [{context:'Required PR gate',app_id:15368}]
  const target = {ref:'application/production',sha:appBase,repo:{id:repositoryId}}
  return async url => {
    const path = url.slice(repoRoot.length).split('?')[0]
    const ref = new URL(url).searchParams.get('ref')
    let response
    if (path === appBranch) response = {name:target.ref,protected:true,commit:{sha:appBase},
      protection:{enabled:true,required_status_checks:{enforcement_level:'everyone',checks:structuredClone(checks)}}}
    else if (path === appProtection) response = {
      required_status_checks:{strict:true,checks:structuredClone(checks),contexts:['Required PR gate']},
      required_pull_request_reviews:{required_approving_review_count:0},
      enforce_admins:{enabled:true},allow_force_pushes:{enabled:false},allow_deletions:{enabled:false}}
    else if (path === '/rules' + appBranch) response = []
    else if (path === '/contents/.github/workflows' && [head,appBase].includes(ref)) {
      response = Object.entries(APPLICATION_WORKFLOW_BLOBS).map(([path,sha]) => ({path,sha,type:'file'}))
    } else {
      if (path.startsWith('/contents/') && ref !== mainSha) throw new Error('untrusted verifier read')
      response = await data.read(url)
      if (path === '/pulls/' + prNumber) response.base = structuredClone(target)
      if (path === '/commits/' + head + '/pulls') response[0].base = structuredClone(target)
    }
    mutate(path,response,ref)
    return response
  }
}

test('application advisory binds classic protection and independent main trust with no eligibility', async () => {
  const result = await disposition(applicationRead())
  assert.equal(result.status,'MANUAL_REVIEW_REQUIRED')
  assert.equal(result.mergeAuthorized,false)
  assert.deepEqual(result.manualChecks,['application_review','protected_change'])
  assert.equal(result.baseSha,appBase)
  assert.equal(result.trustedSha,base)
  assert.equal(result.headSha,head)
  assert.equal((await inspectWorkflowWithRead(applicationRead())).status,'UNVERIFIED')
  assert.equal((await inspectWithRead(applicationRead())).status,'UNVERIFIED')
  const preflight = () => inspectLowRiskPreflight({...pins,baseSha:appBase})
  assert.equal((await inspectWorkflowWithRead(applicationRead(),gateRunId,testToken,preflight)).status,'UNVERIFIED')
})

test('application reports fail closed on weak protection, disputed association, inventory or revision drift', async () => {
  for (const [endpoint,change] of [
    [appBranch, row => { row.protected = false }],
    [appBranch, row => { row.protection.required_status_checks.enforcement_level = 'non_admins' }],
    [appProtection, row => { row.required_status_checks.strict = false }],
    [appProtection, row => { row.required_status_checks.checks[0].app_id = 1 }],
    [appProtection, row => { row.enforce_admins.enabled = false }],
    [appProtection, row => { row.allow_force_pushes.enabled = true }],
    [appProtection, row => { row.allow_deletions.enabled = true }],
    [appProtection, row => { delete row.required_pull_request_reviews }],
    [appProtection, row => { row.required_pull_request_reviews.required_approving_review_count = 1 }],
    [appProtection, row => { row.required_pull_request_reviews.bypass_pull_request_allowances = {users:[1]} }],
    ['/rules' + appBranch, rows => rows.push({type:'deletion'})],
    ['/commits/' + head + '/pulls', rows => rows.push({...rows[0],base:{...rows[0].base,ref:'main'}})],
    ['/pulls/' + prNumber, row => { row.base.sha = base }],
    ['/commits/' + head + '/check-runs', row => { row.check_runs[0].conclusion = 'failure' }],
    ['/branches/main', row => { row.protected = false }],
    ...[head,appBase,base].map(sha => ['/contents/.github/workflows',(rows,ref) => {
      if (sha === ref) rows[0].sha = 'f'.repeat(40)
    }]),
  ]) {
    const result = await disposition(applicationRead(base,(path,value,ref) => {
      if (path === endpoint) change(value,ref)
    }))
    assert.equal(result.status,'UNVERIFIED',String(change))
    assert.equal(result.mergeAuthorized,false)
  }
  let reads = 0
  const changed = await disposition(applicationRead(base,(path,value) => {
    if (path === appProtection && ++reads === 2) value.required_conversation_resolution = {enabled:true}
  }))
  assert.equal(changed.reason,'state_changed_during_inspection')
})

// Same API evidence for the reporting path and the strict review APIs.
function manualFixture(mutate = () => {}) {
  const data = fixture([modified('AGENTS.md'),modified(workflow),modified(verifier)])
  return async url => {
    const response = await data.read(url)
    const path = url.slice(repoRoot.length).split('?')[0]
    const ref = new URL(url).searchParams.get('ref')
    if (path === '/rulesets/21886458') delete response.bypass_actors
    if (ref === head && path === '/contents/.github/workflows') {
      response.find(row => row.path === workflow).sha = modified(workflow).sha
    }
    if (ref === head && path === '/contents/' + verifier) response.sha = modified(verifier).sha
    if (path === '/pulls/42') response.comments = 1
    if (path === '/issues/42/comments') response.push({
      id:90,user:{id:9,type:'Bot',login:'helper[bot]'},body:'private discussion text',
      created_at:'2026-12-01T00:00:00Z',updated_at:'2026-12-01T00:00:00Z',
    })
    mutate(path,response,ref)
    return response
  }
}

test('manual disposition identifies outstanding checks without trusting candidate changes', async () => {
  const read = manualFixture()
  const result = await disposition(read)
  assert.equal(result.status,'MANUAL_REVIEW_REQUIRED')
  assert.equal(result.mergeAuthorized,false)
  for (const check of ['protected_change','owner_bypass_check','workflow_change','verifier_change','discussion']) {
    assert.ok(result.manualChecks.includes(check),check)
  }
  assert.equal(JSON.stringify(result).includes('private discussion text'),false)
  for (const inspect of [inspectWithRead,inspectWorkflowWithRead]) {
    const strict = await inspect(read)
    assert.equal(strict.status,'UNVERIFIED')
    assert.equal(strict.mergeAuthorized,false)
  }
})

test('a hidden bypass list never counts as an empty list, even for a documentation-only PR', async () => {
  const data = fixture()
  const read = async url => {
    const value = await data.read(url)
    if (url.endsWith('/rulesets/21886458')) delete value.bypass_actors
    return value
  }
  assert.equal((await inspectWorkflowWithRead(read)).status,'UNVERIFIED')
  const report = await disposition(read)
  assert.equal(report.status,'MANUAL_REVIEW_REQUIRED')
  assert.deepEqual(report.manualChecks,['owner_bypass_check'])
  assert.equal(report.mergeAuthorized,false)
})

function autoMergeRead(repositoryFlag,prSetting,data = fixture()) {
  return async url => {
    const value = await data.read(url)
    if (url === repoRoot) {
      if (repositoryFlag === undefined) delete value.allow_auto_merge
      else value.allow_auto_merge = repositoryFlag
    }
    if (url === repoRoot + '/pulls/' + prNumber && prSetting !== undefined) value.auto_merge = prSetting
    return value
  }
}

test('only advisory routing can flag a hidden repository setting on an explicitly inactive PR', async () => {
  const read = autoMergeRead(undefined,null)
  for (const inspect of [inspectWithRead,inspectWorkflowWithRead]) {
    for (const evidence of [read,autoMergeRead(false,{merge_method:'merge'})]) {
      const result = await inspect(evidence)
      assert.equal(result.status,'UNVERIFIED')
      assert.equal(result.mergeAuthorized,false)
    }
  }
  assert.equal((await disposition(autoMergeRead(false,null))).status,'OBSERVATION_ONLY')
  const report = await disposition(read)
  assert.equal(report.status,'MANUAL_REVIEW_REQUIRED')
  assert.equal(report.mergeAuthorized,false)
  assert.deepEqual(report.manualChecks,['owner_auto_merge_check'])
  let reads = 0
  const changed = await disposition(async url => {
    const value = await read(url)
    if (url === repoRoot && ++reads === 2) value.allow_auto_merge = false
    return value
  })
  assert.equal(changed.status,'UNVERIFIED')
  assert.equal(changed.reason,'state_changed_during_inspection')
  assert.equal(changed.mergeAuthorized,false)
})

test('invalid auto-merge evidence yields a fixed diagnostic without exposing payloads', async () => {
  const active = {merge_method:'squash'}
  for (const [flag,setting] of [[true,null],[null,null],['private text',null],
    [undefined,undefined],[undefined,false],[undefined,active],[false,active]]) {
    const result = await disposition(autoMergeRead(flag,setting))
    assert.equal(result.status,'UNVERIFIED')
    assert.equal(result.mergeAuthorized,false)
    assert.equal(result.reason,'auto_merge_evidence_invalid')
    assert.ok(!JSON.stringify(result).includes('private text'))
  }
})

test('review text is flagged even without issue comments', async () => {
  const data = fixture([modified('AGENTS.md')])
  const result = await disposition(async url => {
    const value = await data.read(url)
    if (url.includes('/reviews?')) value[0].body = 'Review findings'
    return value
  })
  assert.equal(result.status,'MANUAL_REVIEW_REQUIRED')
  assert.ok(result.manualChecks.includes('discussion'))
  assert.equal(result.mergeAuthorized,false)
})

test('manual routing rejects inconsistent evidence and blocking decisions', async t => {
  let reads = 0, edits = 0
  const stale = 'f'.repeat(40)
  const cases = [
    ['missing ruleset rule','/rulesets/21886458',r => { r.rules.shift() }],
    ['duplicate ruleset rule','/rulesets/21886458',r => r.rules.push(r.rules[0])],
    ['missing effective rule','/rules/branches/main',r => r.splice(1,1)],
    ['duplicate effective rule','/rules/branches/main',r => r.push(r[0])],
    ['absent issue count','/pulls/42',r => { delete r.comments }],
    ['null issue count','/pulls/42',r => { r.comments = null }],
    ['absent inline count','/pulls/42',r => { delete r.review_comments }],
    ['null inline count','/pulls/42',r => { r.review_comments = null }],
    ['visible bypass actor','/rulesets/21886458',r => { r.bypass_actors = [{actor_id:123}] }],
    ['malformed actor list','/rulesets/21886458',r => { r.bypass_actors = null }],
    ['actor visibility changes','/rulesets/21886458',r => { if (++reads === 2) r.bypass_actors = [] }],
    ['untrusted base pin','/contents/.github/workflows',(r,ref) => { if (ref === base) r[0].sha = stale }],
    ['workflow not in diff','/contents/.github/workflows',(r,ref) => { if (ref === head) r[0].sha = stale }],
    ['verifier blob mismatch','/contents/' + verifier,(r,ref) => { if (ref === head) r.sha = stale }],
    ['stale gate','/commits/' + head + '/check-runs',r => { r.check_runs[0].head_sha = stale }],
    ['foreign run','/actions/runs/' + gateRunId,r => { r.head_repository.id = 1 }],
    ['edited discussion','/issues/42/comments',r => { if (++edits === 2) r[0].body = 'changed' }],
    ['incomplete discussion','/issues/42/comments',r => { r.length = 0 }],
    ['malformed discussion','/issues/42/comments',r => { r[0].body = null }],
    ['comment cannot dismiss a change request','/pulls/42/reviews',r => {
      const author = {id:9,login:'another-reviewer',type:'User'}
      r.push({...r[0],id:6,user:author,state:'CHANGES_REQUESTED'},
        {...r[0],id:7,user:author,state:'COMMENTED',submitted_at:'2026-11-17T00:00:00Z'})
    }],
  ]
  for (const [name,endpoint,mutate] of cases) await t.test(name,async () => {
    const result = await disposition(manualFixture((path,value,ref) => {
      if (path === endpoint) mutate(value,ref)
    }))
    assert.equal(result.status,'UNVERIFIED')
    assert.equal(result.mergeAuthorized,false)
  })
})

test('missing and malformed authentication contexts fail before network access', async t => {
  let calls = 0
  const fetch = async () => { calls += 1; throw new Error('unexpected request') }
  await t.test('missing credential',async () => {
    const result = await inspectWithFetch(fetch,'')
    assert.equal(result.reason,'authentication_context_missing')
    assert.equal(result.mergeAuthorized,false)
    assert.equal(calls,0)
  })
  await t.test('malformed credential',async () => {
    const result = await inspectWithFetch(fetch,'token\r\nAuthorization: Bearer compromised')
    assert.equal(result.reason,'authentication_context_invalid')
    assert.equal(result.mergeAuthorized,false)
    assert.equal(calls,0)
  })
  await t.test('accepts fabricated legacy and stateless installation-token formats without exposing them',async () => {
    const header = 'A'.repeat(165) + '-_'
    const payload = 'B'.repeat(165) + '-_'
    const signature = 'C'.repeat(165) + '-_'
    const statelessToken = `ghs_123456789012_${header}.${payload}.${signature}`
    assert.equal(statelessToken.length,520)

    for (const token of ['ghs_' + 'A'.repeat(36), statelessToken]) {
      let requests = 0
      const result = await inspectWithFetch(async (_url,init) => {
        requests += 1
        assert.equal(init.headers.Authorization,'Bearer ' + token)
        return {ok:false,status:401,headers:new Headers(),json:async () => ({message:'Bad credentials'}),
          clone() { return this }}
      },token)
      assert.ok(requests > 0)
      assert.equal(result.reason,'authentication_invalid_or_expired')
      assert.equal(result.mergeAuthorized,false)
      assert.equal(JSON.stringify(result).includes(token),false)
    }
  })
  await t.test('rejects out-of-range and whitespace/control-containing tokens before network access',async () => {
    calls = 0
    for (const token of [
      'A'.repeat(19),
      'A'.repeat(1025),
      'A'.repeat(20) + '\r\nAuthorization: Bearer forged',
      'A'.repeat(20) + '\t',
      'A'.repeat(20) + ' ',
    ]) {
      const result = await inspectWithFetch(fetch,token)
      assert.equal(result.reason,'authentication_context_invalid')
      assert.equal(result.mergeAuthorized,false)
      assert.equal(JSON.stringify(result).includes(token),false)
      assert.equal(calls,0)
    }
  })
  await t.test('caller cannot supply a token or alternate reader',async () => {
    assert.equal((await inspectGithubPrRiskReview({prNumber,token:testToken})).reason,'invalid_input')
    assert.equal(calls,0)
  })
})

test('expired, insufficient, and rate-limited auth responses fail closed without leaking response text',async t => {
  const cases = [
    ['expired credential',401,{}, {message:'Bad credentials'},'authentication_invalid_or_expired'],
    ['insufficient permission',403,{}, {message:'Resource not accessible by integration'},'github_permission_denied'],
    ['HTTP rate limit',429,{'retry-after':'60'}, {message:'too many requests'},'github_rate_limited'],
    ['primary rate limit',403,{'x-ratelimit-remaining':'0'}, {message:'API rate limit exceeded'},'github_rate_limited'],
    ['secondary rate limit',403,{'retry-after':'60'}, {message:'You have exceeded a secondary rate limit'},'github_rate_limited'],
  ]
  for (const [name,status,headers,payload,reason] of cases) await t.test(name,async () => {
    const result = await inspectWithFetch(async () => ({ok:false,status,headers:new Headers(headers),
      json:async () => payload,clone() { return this }}))
    assert.equal(result.reason,reason)
    assert.equal(result.mergeAuthorized,false)
    assert.equal(JSON.stringify(result).includes(payload.message),false)
    assert.equal(JSON.stringify(result).includes(testToken),false)
  })
})

test('HTTP 404 is accepted only as classic protection absence, never as general access evidence',async () => {
  const result = await inspectWithRead(async url => {
    if (new URL(url).pathname === repoRoot.replace('https://api.github.com','')) {
      return {__httpStatus:404,message:'repository not found'}
    }
    return fixture().read(url)
  })
  assert.equal(result.status,'UNVERIFIED')
  assert.equal(result.mergeAuthorized,false)
})

test('credential is pinned for the full two-snapshot operation despite environment replacement',async () => {
  const data = fixture()
  const seen = []
  const result = await inspectWithRead(data.read,testToken,(_url,init) => {
    seen.push(init.headers.Authorization)
    process.env.QUIZFORGE_GITHUB_READ_TOKEN = 'different_context_token_123456789'
  })
  assert.equal(result.status,'OBSERVATION_ONLY')
  assert.ok(seen.length > 1)
  assert.deepEqual([...new Set(seen)],['Bearer ' + testToken])
  assert.equal(result.mergeAuthorized,false)
})

test('revoked or compromised context during verification blocks the entire observation',async () => {
  const data = fixture()
  let rulesetReads = 0
  const result = await inspectWithRead(async url => {
    if (new URL(url).pathname.endsWith('/rulesets/21886458')) {
      rulesetReads += 1
      if (rulesetReads === 2) return {__httpStatus:403,message:'private token or server details must not escape'}
    }
    return data.read(url)
  })
  assert.equal(result.status,'UNVERIFIED')
  assert.equal(result.reason,'github_permission_denied')
  assert.equal(result.mergeAuthorized,false)
  assert.equal(JSON.stringify(result).includes('private token'),false)
})

test('network failures and malformed API responses never produce evidence',async t => {
  await t.test('redirect or network failure is rejected without exposing error text',async () => {
    const result = await inspectWithFetch(async (_url,init) => {
      assert.equal(init.redirect,'error')
      throw new Error('https://attacker.invalid redirected with token=secret')
    })
    assert.equal(result.status,'UNVERIFIED')
    assert.equal(result.reason,'github_unavailable_or_redirect_rejected')
    assert.equal(result.mergeAuthorized,false)
    assert.equal(JSON.stringify(result).includes('attacker.invalid'),false)
  })
  await t.test('malformed JSON response rejected',async () => {
    const result = await inspectWithFetch(async () => ({ok:true,status:200,headers:new Headers(),
      json:async () => {throw new Error('sensitive body detail')}}))
    assert.equal(result.status,'UNVERIFIED')
    assert.equal(result.mergeAuthorized,false)
    assert.equal(JSON.stringify(result).includes('sensitive body detail'),false)
  })
})

test('incomplete file pagination cannot produce a low-risk observation', async () => {
  const data = fixture()
  data.setFiles(Array.from({length:101},(_,index) => ({filename:`docs/${index}.md`,status:'added',
    sha:String(index).padStart(40,'0'),additions:1,deletions:0,changes:1,patch:'+doc'}))
  )
  const result = await inspectWithRead(async url => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('/files') && parsed.searchParams.get('page') === '2') return []
    return data.read(url)
  })
  assert.equal(result.status,'UNVERIFIED')
  assert.equal(result.mergeAuthorized,false)
})

test('spoofed, stale, or requested-changes reviews fail closed', async t => {
  const cases = [
    ['bot approval', [{id:1,state:'APPROVED',commit_id:head,submitted_at:'2026-11-16T00:00:00Z',body:'',
      author_association:'COLLABORATOR',user:{id:8,login:'bot',type:'Bot'}}]],
    ['approval on old head', [{id:1,state:'APPROVED',commit_id:'e'.repeat(40),submitted_at:'2026-11-16T00:00:00Z',body:'',
      author_association:'OWNER',user:{id:8,login:'reviewer',type:'User'}}]],
    ['changes requested', [{id:1,state:'CHANGES_REQUESTED',commit_id:head,submitted_at:'2026-11-16T00:00:00Z',body:'',
      author_association:'OWNER',user:{id:8,login:'reviewer',type:'User'}}]],
  ]
  for (const [name,reviews] of cases) await t.test(name,async () => {
    const data = fixture(); data.setReviews(reviews)
    const result = await inspectWithRead(data.read)
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
})

test('forged check issuer, failed check, and mismatched workflow run are rejected', async t => {
  const cases = [
    ['wrong app', data => { data.setChecks([{...data.getCheck(),app:{id:1}}]) }],
    ['old owner in check URL', data => {
      const check = data.getCheck()
      data.setChecks([{...check,details_url:check.details_url.replace('hamed-vasheghani','HamedGithubforwork')}])
    }],
    ['missing check identity', data => { const item = data.getCheck(); delete item.id; data.setChecks([item]) }],
    ['failed check', data => { data.setChecks([{...data.getCheck(),conclusion:'failure'}]) }],
    ['wrong event', data => { data.setRun({...data.getRun(),event:'workflow_dispatch'}) }],
    ['wrong associated base', data => {
      const mismatched = {number:prNumber,head:{repo:{id:repositoryId},sha:head},
        base:{repo:{id:repositoryId},ref:'other',sha:base}}
      data.setRun({...data.getRun(),pull_requests:[mismatched]})
    }],
  ]
  for (const [name,mutate] of cases) await t.test(name,async () => {
    const data = fixture()
    const proxy = new Proxy(data,{get(target,key) { return key === 'read' ? target.read : target[key] }})
    mutate(proxy)
    const result = await inspectWithRead(proxy.read)
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
  await t.test('truncated check-run pagination is rejected',async () => {
    const data = fixture()
    data.setChecks(Array.from({length:101},(_,index) => ({id:2000 + index,name:'optional-' + index,
      head_sha:head,status:'completed',conclusion:'success',app:{id:15368}})))
    data.setChecks([{id:gateCheckId,name:'Required PR gate',head_sha:head,status:'completed',
      conclusion:'success',app:{id:15368},details_url:`https://github.com/hamed-vasheghani/QuizForge-AI/actions/runs/${gateRunId}/job/22`},
      ...Array.from({length:100},(_,index) => ({id:2000 + index,name:'optional-' + index,
        head_sha:head,status:'completed',conclusion:'success',app:{id:15368}}))])
    const result = await inspectWithRead(async url => {
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/check-runs') && parsed.searchParams.get('page') === '2') {
        return {total_count:101,check_runs:[]}
      }
      return data.read(url)
    })
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
})

test('risky, unknown, renamed, and side-effect files cannot be low risk', () => {
  const file = (filename,status='modified',previous_filename=null,patch='+change') => ({filename,status,previous_filename,patch})
  for (const path of ['.github/workflows/new.yml','backend/app.py','infra/aws/main.tf','docs/autonomy/policy.md',
    'backend/migrations/001.sql','scripts/production/lightsail/test_style_cognito_hosted_ui.py']) {
    assert.notEqual(classifyRisk([file(path)]).risk,'low_risk',path)
  }
  assert.equal(classifyRisk([file('docs/new.md','renamed','docs/old.md')]).risk,'unknown')
  assert.equal(classifyRisk([file('docs/new.md','renamed','infra/aws/old.tf')]).risk,'high_risk')
  const sideEffect = classifyRisk([file('frontend/src/styles/theme.css','modified',null,'+body { color:red }')])
  assert.equal(sideEffect.risk,'high_risk')
  assert.ok(sideEffect.workflowEffects.some(effect => effect.workflow === 'lightsail-release-candidate-build.yml'))
  const effectCases = [
    ['backend/service.py','aws_ecr_publish'],
    ['infra/aws/main.tf','aws_terraform_apply'],
    ['.github/staging-update-requests/approved.json','aws_staging_mutation'],
    ['scripts/production/lightsail/style_cognito_hosted_ui.py','production_cognito_ui_mutation'],
    ['infra/aws/lightsail-production/main.tf','aws_read_only_terraform_plan'],
  ]
  for (const [path,effect] of effectCases) {
    const risk = classifyRisk([file(path)])
    assert.equal(risk.risk,'high_risk',path)
    assert.ok(risk.workflowEffects.some(item => item.effect === effect),path)
  }
  for (const credential of ['AWS_SECRET_ACCESS_KEY=abc123','AWS_ACCESS_KEY_ID=AKIA1234567890123456',
    'api_key=abc123','bearer_token=abc123','github_pat_abcd123456789012345678901234567890']) {
    assert.equal(classifyRisk([file('docs/setup.md','added',null,'+' + credential)]).risk,'high_risk',credential)
  }
})

test('inline comments and verification workflow/code changes fail closed', async t => {
  await t.test('unresolved-thread status is unavailable from REST',async () => {
    const data = fixture(); data.setComments([{id:9,user:{id:1},body:'comment'}])
    const result = await inspectWithRead(data.read)
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
  await t.test('review findings in body cannot be silently treated as clear',async () => {
    const data = fixture()
    data.setReviews([{id:5,state:'APPROVED',commit_id:head,submitted_at:'2026-11-16T00:00:00Z',
      body:'Please fix the authentication bypass.',author_association:'OWNER',user:{id:8,login:'reviewer',type:'User'}}])
    const result = await inspectWithRead(data.read)
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
  await t.test('candidate workflow inventory differs from pinned main',async () => {
    const data = fixture()
    const result = await inspectWithRead(async url => {
      if (new URL(url).searchParams.get('ref') === head && new URL(url).pathname.endsWith('/.github/workflows')) {
        return [...Object.entries(TRUSTED_WORKFLOW_BLOBS).map(([path,sha]) => ({type:'file',path,sha})),
          {type:'file',path:'.github/workflows/new.yml',sha:'f'.repeat(40)}]
      }
      return data.read(url)
    })
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
  await t.test('modified trusted verifier is not trusted to verify itself',async () => {
    const data = fixture()
    const result = await inspectWithRead(async url => {
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/github-native-preflight.cjs') && parsed.searchParams.get('ref') === head) {
        return {type:'file',sha:'f'.repeat(40)}
      }
      return data.read(url)
    })
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
})

test('incomplete effective protection evidence fails closed', async t => {
  await t.test('unexpected active ruleset',async () => {
    const data = fixture()
    const result = await inspectWithRead(async url => {
      if (new URL(url).pathname.endsWith('/rulesets')) return [
        {id:21886458,target:'branch',source_type:'Repository',source:'hamed-vasheghani/QuizForge-AI',enforcement:'active'},
        {id:88,target:'branch',source_type:'Organization',source:'hamed-vasheghani',enforcement:'active'},
      ]
      return data.read(url)
    })
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
  await t.test('effective rules disagree with ruleset configuration',async () => {
    const data = fixture()
    const result = await inspectWithRead(async url => {
      if (new URL(url).pathname.endsWith('/rules/branches/main')) return []
      return data.read(url)
    })
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
  await t.test('classic protection exists and requires separate interpretation',async () => {
    const data = fixture()
    const result = await inspectWithRead(async url => {
      if (new URL(url).pathname.endsWith('/branches/main/protection')) return {required_status_checks:{strict:true,contexts:[]}}
      return data.read(url)
    })
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  })
})

test('changed PR state between complete snapshots is rejected', async () => {
  const data = fixture()
  let reads = 0
  const result = await inspectWithRead(async url => {
    reads += 1
    if (reads > 12 && new URL(url).pathname.endsWith(`/pulls/${prNumber}`)) {
      data.setHead('f'.repeat(40))
    }
    return data.read(url)
  })
  assert.equal(result.status,'UNVERIFIED')
  assert.equal(result.mergeAuthorized,false)
})

test('malformed and unavailable evidence is unverified; missing options are safe', async t => {
  assert.equal((await inspectGithubPrRiskReview()).status,'UNVERIFIED')
  assert.equal((await inspectGithubPrRiskReview({prNumber,read:async () => ({})})).status,'UNVERIFIED')
  assert.equal((await inspectGithubPrRiskReview({prNumber,extraEvidence:true})).status,'UNVERIFIED')
  for (const read of [async () => null,async () => {throw new Error('offline')}]) {
    const result = await inspectWithRead(read)
    assert.equal(result.status,'UNVERIFIED'); assert.equal(result.mergeAuthorized,false)
  }
})

const reviewed = [{filename:'docs/feature.md',status:'added',sha:'c'.repeat(40),
  additions:1,deletions:0,changes:1,patch:'@@ -0,0 +1 @@\n+note'}]
const pins = {prNumber,headSha:head,baseSha:base,diffSha256:digestReviewedFiles(reviewed),workflowRunId:gateRunId}

function queuedFixture(change = () => {}, files = reviewed) {
  const data = fixture(files)
  return async url => {
    const route = url.slice(repoRoot.length).split('?')[0]
    const body = await data.read(url)
    const queue = {type:'merge_queue',parameters:{grouping_strategy:'ALLGREEN',merge_method:'MERGE',
      check_response_timeout_minutes:30,max_entries_to_build:4,max_entries_to_merge:2,
      min_entries_to_merge:1,min_entries_to_merge_wait_minutes:0}}
    if (route === '/rulesets/21886458') body.rules.push(queue)
    if (route === '/rules/branches/main') body.push({...body[0],...queue})
    if (route === '/pulls/42') Object.assign(body,{auto_merge:null,additions:1,deletions:0})
    if (route === '/actions/runs/9812') body.check_suite_id = 123
    if (route.endsWith('/check-runs')) body.check_runs[0].check_suite = {id:123}
    change(route,body)
    return body
  }
}

function lowRisk(read, expected = pins, token = testToken) {
  return inspectWorkflowWithRead(read,gateRunId,token,() => inspectLowRiskPreflight(expected))
}

test('authenticated queue preflight verifies exact pins but leaves independent reviews and authorization pending', async () => {
  const read = queuedFixture()
  const result = await lowRisk(read)
  assert.equal(result.status,'OBSERVATION_ONLY')
  assert.equal(result.mergeAuthorized,false)
  assert.equal(result.mergeQueueEnforced,true)
  assert.equal(result.requiredGateCheckId,gateCheckId)
  assert.equal(result.checkSuiteId,123)
  assert.equal(result.target,'main')
  assert.deepEqual(result.pendingAssessments,['reviewer','qa','security','applicable_specialists','merge_manager'])
  for (const [key,value] of Object.entries(pins)) assert.equal(result[key],value)
  assert.ok(!Object.hasOwn(result,'eligible'))
  assert.ok(!JSON.stringify(result).includes(testToken))
  // The original strict verifier continues rejecting unknown extra rules.
  assert.equal((await inspectWorkflowWithRead(read)).status,'UNVERIFIED')
  assert.equal((await lowRisk(fixture().read)).reason,'merge_queue_not_enforced')
  assert.equal((await lowRisk(read,pins,'')).reason,'authentication_context_missing')
  for (const invalid of [{read},{token:testToken},{eligible:true},{reviewer:{passed:true}}, {prNumber:0}]) {
    assert.equal((await inspectLowRiskPreflight({...pins,...invalid})).reason,'invalid_input')
  }
  for (const mismatch of [{prNumber:11},{headSha:base},{baseSha:head},{diffSha256:'0'.repeat(64)},{workflowRunId:44}]) {
    assert.equal((await lowRisk(read,{...pins,...mismatch})).status,'UNVERIFIED')
  }
})

test('strict queue inspection requires complete live rules, visible settings, exact CI, consistent reviews and stable target', async () => {
  for (const [endpoint,change] of [
    ['/rulesets/21886458',r => r.rules.pop()],
    ['/rulesets/21886458',r => delete r.bypass_actors],
    ['/rulesets/21886458',r => r.bypass_actors.push({actor_id:7})],
    ['/rulesets/21886458',r => r.enforcement = 'evaluate'],
    ['/rules/branches/main',r => r.pop()],
    ['/rules/branches/main',r => r.at(-1).ruleset_id = 99],
    ['/rules/branches/main',r => r.at(-1).parameters.grouping_strategy = 'HEADGREEN'],
    ['/rules/branches/main',r => r.push(r.at(-1))],
    ['',r => delete r.allow_auto_merge],
    ['/pulls/42',r => delete r.auto_merge],
    ['/pulls/42',r => r.auto_merge = {}],
    ['/pulls/42',r => r.additions++],
    ['/pulls/42/reviews',r => r[0].state = 'CHANGES_REQUESTED'],
    ['/pulls/42/files',r => r[0].patch = '@@ -0,0 +1 @@\n+changed'],
    ['/pulls/42/files',r => r[0].patch = '@@ -0,0 +1 @@'],
    ['/actions/runs/9812',r => r.check_suite_id++],
    ['/actions/runs/9812',r => r.id++],
    ['/actions/runs/9812',r => r.head_repository.id++],
    ['/actions/runs/9812',r => r.conclusion = 'failure'],
  ]) {
    const result = await lowRisk(queuedFixture((route,body) => { if (route === endpoint) change(body) }))
    assert.equal(result.status,'UNVERIFIED',String(change))
    assert.equal(result.mergeAuthorized,false)
  }
  for (const target of ['/pulls/42','/rules/branches/main']) {
    let reads = 0
    const result = await lowRisk(queuedFixture((route,body) => {
      if (route === target && ++reads === 2) {
        if (target === '/pulls/42') body.base.ref = 'release'
        else body.pop()
      }
    }))
    assert.equal(result.reason,'state_changed_during_inspection')
  }
  for (const filename of ['AGENTS.md','backend/server.py','desktop/src/unknown.js']) {
    const files = [{...reviewed[0],filename}]
    const result = await lowRisk(queuedFixture(undefined,files),{...pins,diffSha256:digestReviewedFiles(files)})
    assert.equal(result.reason,'candidate_not_low_risk')
  }
})

test('Merge Manager CLI hashes the reviewed files offline and rejects a different checkout', () => {
  const cli = path.resolve(__dirname,'../run-trusted-github-verifier.cjs')
  const { spawnSync } = require('node:child_process')
  const run = (args,input = '') => spawnSync(process.execPath,[cli,...args],{
    encoding:'utf8',input,env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot},
  })
  const hash = run(['--digest-files'],JSON.stringify(reviewed))
  assert.equal(hash.status,0)
  assert.equal(hash.stdout.trim(),pins.diffSha256)
  for (const files of [[],[...reviewed,...reviewed],[{...reviewed[0],patch:null}]]) {
    assert.equal(run(['--digest-files'],JSON.stringify(files)).status,1)
  }
  const wrong = run(['--low-risk',String(prNumber),head,base,pins.diffSha256,String(gateRunId)])
  assert.equal(wrong.status,1)
  assert.equal(JSON.parse(wrong.stdout).reason,'trusted_checkout_sha_mismatch')
})
