const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const test = require('node:test')
const { verifyRequiredPrGate } = require('./verify-required-pr-gate.cjs')
const {
  readGuide, verifyPolicy, changeRule,
  verifyGuideIndex, verifyAuthorityRules, verifyAuthorityRegressions, verifyManualRules,
} = require('../autonomy/test/agent-guide.cjs')

const repositoryRoot = path.resolve(__dirname, '../..')
const workflowPath = path.join(repositoryRoot, '.github/workflows/ci.yml')
const classifierPath = path.join(repositoryRoot, 'scripts/ci/classify-changed-files.sh')
const mergeGroupValidatorPath = path.join(repositoryRoot, 'scripts/ci/validate-merge-group-commits.sh')
const requiredGateName = 'Required PR gate'
const periodFixCandidate = 'cd1407b3809bcd2062194853e6b96f04a2525105'

test('every tracked workflow matches the independently reviewed inventory', () => {
  const { TRUSTED_WORKFLOW_BLOBS } = require('../autonomy/github-pr-risk-review.cjs')
  // Compare committed blobs directly so checkout line endings cannot change the hashes.
  const tree = execFileSync('git', ['ls-tree','-r','-z','HEAD','--','.github/workflows'], {
    cwd: repositoryRoot, encoding: 'utf8',
  })
  const tracked = {}
  for (const entry of tree.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(\.github\/workflows\/[^/]+)$/.exec(entry)
    assert.ok(match, 'The workflow inventory must contain only regular top-level files')
    tracked[match[2]] = match[1]
  }
  assert.deepEqual(tracked, TRUSTED_WORKFLOW_BLOBS,
    'Review workflow additions, removals and edits before updating the trusted inventory')
})

// The CI policy job runs on every PR, including edits to a single cloud workflow.
for (const [workflow, job, confirmation] of [
  ['production-google-incident', 'production-readonly'],
  ['production-google-oauth-readiness', 'production-readonly'],
  ['aws-backup-activation', 'backup'],
  ['aws-backup-activation-cloud', 'backup'],
  ['cognito-sms-activation', 'operate'],
  ['desktop-native-client-registration', 'register', 'register-reviewed-desktop-client'],
  ['lightsail-app-stage', 'stage'],
  ['lightsail-backup-timer-activation', 'activate'],
  ['lightsail-database-migrations', 'migrate'],
  ['lightsail-frontend-hotfix', 'deploy', 'deploy-period-grading'],
  ['lightsail-manual-control', 'control'],
  ['lightsail-mixed-quiz', 'operate'],
  ['lightsail-openai-key-rotation', 'rotate', 'rotate-production-openai-key'],
  ['lightsail-production-quiz-e2e', 'production-e2e'],
  ['lightsail-ssh-host-trust-probe', 'probe'],
  ['lightsail-study-notifier-activation', 'activate'],
  ['production-google-activation', 'activate'],
  ['lightsail-cognito-hosted-ui-style', 'apply', 'apply-cognito-style'],
  ['lightsail-release-candidate-build', 'build-release', 'publish-release-candidate'],
  ['production-google-terraform-plan', 'protected-plan', 'plan-google-terraform'],
]) {
  test(`trusted cloud dispatch before credentials in ${workflow}`, () => {
    const source = fs.readFileSync(path.join(path.dirname(workflowPath), workflow + '.yml'), 'utf8')
      .replace(/\r\n/g, '\n')
    const sections = source.split(`\n  ${job}:\n`)
    assert.equal(sections.length, 2, 'expected a single privileged job')
    const [header, section] = sections
    assert.doesNotMatch(header, /id-token:\s*write/)
    assert.match(section, /^      id-token: write$/m)
    assert.doesNotMatch(section, /^  \S/m, 'review any additional jobs after the privileged job')

    const expected = [
      "github.event_name == 'workflow_dispatch'",
      "github.ref == 'refs/heads/main'",
      "github.repository == 'hamed-vasheghani/QuizForge-AI'",
      "github.repository_id == '1307099196'",
      'github.run_attempt == 1',
    ]
    if (workflow === 'aws-backup-activation-cloud') {
      assert.match(header, /^  workflow_call:$/m)
      expected.push("github.workflow_ref == 'hamed-vasheghani/QuizForge-AI/.github/workflows/aws-backup-activation.yml@refs/heads/main'")
    } else {
      assert.match(header, /^  workflow_dispatch:$/m)
      assert.match(section, /^    needs: validate\n    if: >-$/m)
    }
    if (workflow === 'lightsail-manual-control') {
      assert.match(header, /^        default: select-operation$/m)
      expected.push("(inputs.operation == 'stop' || inputs.operation == 'start')")
    }
    if (workflow === 'lightsail-mixed-quiz') {
      expected.push("github.actor == 'hamed-vasheghani'", "github.triggering_actor == 'hamed-vasheghani'")
      assert.doesNotMatch(header, /^  push:$/m)
      assert.match(header, /^        default: inspect$/m)
      assert.match(header, /^      confirmation:\n        description: .+\n        required: true\n        type: string\n\npermissions:/m)
      assert.doesNotMatch(source, /PRODUCTION_OPENAI_API_KEY/)
      const beforeAws = section.split('uses: aws-actions/configure-aws-credentials')[0]
      assert.ok(beforeAws.length < section.length)
      assert.deepEqual(beforeAws.match(/^          ref: .+$/gm), ['          ref: ' + periodFixCandidate])
      assert.ok(beforeAws.includes('test "$(git -C reviewed-app rev-parse HEAD)" = "' + periodFixCandidate + '"'))
      assert.match(beforeAws, /from scripts\.production\.lightsail\.mixed_quiz import reviewed_request; reviewed_request\(\)/)
      const modes = ['inspect', 'apply', 'rollback'].map(mode =>
        `(inputs.mode == '${mode}' && inputs.confirmation == '${mode}-concept-periods')`)
      expected.push('(' + modes.join(' || ') + ')')
    }
    if (confirmation) {
      if (workflow === 'desktop-native-client-registration') {
        assert.doesNotMatch(header, /^  push:$/m)
        assert.match(header, /^      - scripts\/production\/lightsail\/manual_dispatch\.py$/m)
        const beforeAws = section.split('uses: aws-actions/configure-aws-credentials')[0]
        assert.ok(beforeAws.length < section.length, 'expected the registration AWS sessions')
        assert.match(beforeAws, /^          require_registration_context\(\)$/m)
        assert.equal((section.match(/^          REGISTRATION_CONFIRMATION: \$\{\{ inputs\.confirmation \}\}$/gm) || []).length, 2)
      } else if (workflow === 'lightsail-frontend-hotfix') {
        expected.push("github.actor == 'hamed-vasheghani'", "github.triggering_actor == 'hamed-vasheghani'")
        assert.doesNotMatch(header, /^  push:$|secrets\./m)
        const probe = fs.readFileSync(path.join(path.dirname(workflowPath), 'lightsail-ssh-host-trust-probe.yml'), 'utf8')
        assert.match(probe, /^      group: quizforge-lightsail-ssh-host-trust-probe$/m)
        assert.ok(header.includes("&& 'quizforge-lightsail-ssh-host-trust-probe' || format('frontend-check-{0}', github.run_id)"))
        assert.match(section, /^      group: quizforge-permanent-existing-release-promotion$/m)
        assert.doesNotMatch(source, /PRODUCTION_OPENAI_API_KEY/)
        const beforeAws = section.split('uses: aws-actions/configure-aws-credentials')[0]
        assert.ok(beforeAws.length < section.length)
        const candidate = periodFixCandidate
        for (const jobSource of [header, beforeAws]) {
          assert.deepEqual(jobSource.match(/^          ref: .+$/gm), ['          ref: ' + candidate])
          assert.match(jobSource, /^          sparse-checkout: frontend\n          path: application-candidate\n          persist-credentials: false$/m)
        }
        assert.ok(beforeAws.includes('test "$(git -C application-candidate rev-parse HEAD)" = "' + candidate + '"'))
        assert.match(beforeAws, /import require_frontend_dispatch; require_frontend_dispatch\(\)/)
        assert.match(beforeAws, /^      FRONTEND_GRADING_CONFIRMATION: \$\{\{ inputs\.confirmation \}\}$/m)
      } else if (workflow === 'lightsail-openai-key-rotation') {
        assert.doesNotMatch(header, /^  push:$/m)
        assert.match(header, /^      - "scripts\/production\/lightsail\/manual_dispatch\.py"$/m)
        const beforeAws = section.split('uses: aws-actions/configure-aws-credentials')[0]
        assert.match(beforeAws, /^          require_manual_dispatch\(\)$/m)
        const secretSteps = source.split(/^      - /m).filter(step => step.includes('secrets.PRODUCTION_OPENAI_API_KEY'))
        assert.equal(secretSteps.length, 1)
        assert.match(secretSteps[0], /^name: Rotate only the production guard credential/m)
        assert.match(secretSteps[0], /python -m scripts\.production\.lightsail\.rotate_openai_key/)
        assert.doesNotMatch(header, /PRODUCTION_OPENAI_API_KEY/)
      } else {
        assert.match(header, /^  push:$/m)
      }
      const inputs = header.split('  workflow_dispatch:\n')[1].split('\npermissions:')[0]
      assert.match(inputs, /^    inputs:\n      confirmation:$/m)
      assert.match(inputs, /^        required: true$/m)
      assert.match(inputs, /^        type: string$/m)
      assert.doesNotMatch(inputs, /default:/)
      expected.push(`inputs.confirmation == '${confirmation}'`)
    }
    const gates = [...section.matchAll(/^    if: >-\n((?:      .+\n)+)/gm)]
    assert.deepEqual(gates.map(match => match[1].trim().replace(/\s+/g, ' ')), [expected.join(' && ')])
  })
}

test('AI canary restricts provider key access and paid calls to explicit trusted dispatch', () => {
  const source = fs.readFileSync(path.join(path.dirname(workflowPath), 'ai-live-canary.yml'), 'utf8')
    .replace(/\r\n/g, '\n')
  assert.match(source, /^  push:$/m)
  assert.match(source, /^  workflow_dispatch:\n    inputs:\n      run_live:\n        description: .+\n        type: boolean\n        required: true\n        default: false$/m)
  assert.doesNotMatch(source, /head_commit|commits\[|github\.event\.commits|approved single AI canary/i)
  const steps = source.split(/^      - /m)
  const simulation = steps.filter(step => step.includes('ai_canary.py --simulate'))
  assert.equal(simulation.length, 1)
  assert.doesNotMatch(simulation[0], /OPENAI_API_KEY|^        if:/m)
  const privileged = steps.filter(step => /\bsecrets\b/i.test(step))
  assert.equal(privileged.length, 2)
  assert.equal((source.match(/\bsecrets\b/gi) || []).length, 2)
  assert.match(privileged[0], /if \[ -z "\$OPENAI_API_KEY" \]/)
  assert.match(privileged[1], /ai_canary\.py --application .*\/live\.json"/)
  const expected = [
    "github.event_name == 'workflow_dispatch'",
    "github.ref == 'refs/heads/main'",
    "github.repository == 'hamed-vasheghani/QuizForge-AI'",
    "github.repository_id == '1307099196'",
    'github.run_attempt == 1',
    'inputs.run_live == true',
  ]
  for (const step of privileged) {
    const gate = step.match(/^name: .+\n        if: >-\n((?:          .+\n)+)        env:\n          OPENAI_API_KEY: \$\{\{ secrets\.OPENAI_API_KEY \}\}\n        run:/)
    assert.ok(gate, 'the key must be step-scoped behind an explicit condition')
    assert.equal(gate[1].trim().replace(/\s+/g, ' '), expected.join(' && '))
  }
})

function bashExecutable() {
  return process.platform === 'win32' && fs.existsSync('C:/Program Files/Git/bin/bash.exe')
    ? 'C:/Program Files/Git/bin/bash.exe'
    : 'bash'
}

test('bridge checks the live PR and attempt before retry or escalation, without replaying uncertain writes', t => {
  const source = fs.readFileSync(path.join(repositoryRoot, '.github/workflows/quizforge-autonomy-bridge.yml'), 'utf8')
    .replace(/\r\n/g, '\n')
  const retry = source.split('  retry-once:\n')[1].split('  queue-merged-pr:\n')[0]
  const queue = source.split('  queue-repeat-failure:\n')[1]
  for (const job of [retry, queue]) {
    assert.match(job, /github\.run_attempt == 1 &&/)
    assert.ok(job.includes(`contains(fromJSON('["CI","Mutation testing","Desktop preview","Security checks"]'), github.event.workflow_run.name) &&`))
    assert.match(job, /if: steps\.scope\.outputs\.current == 'true'/)
    assert.doesNotMatch(job, /checkout@|gh run rerun/)
  }
  assert.match(retry, /github\.event\.workflow_run\.run_attempt == 1 &&/)
  assert.match(queue, /github\.event\.workflow_run\.run_attempt > 1 &&/)
  assert.match(retry, /- &check-current-failure/)
  assert.match(queue, /- \*check-current-failure/)
  assert.match(queue, /run: \*write-queue/)
  assert.match(queue, /EVENT_KIND: ['"]?failure/)
  const [scope, submit] = [...retry.matchAll(/^        run: \|\n((?:(?:          .*|)\n)+)/gm)]
    .map(match => match[1].replace(/^          /gm, ''))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const pr = { number: 17, state: 'open', head: { sha: 'a'.repeat(40), repo: { id: 9 } },
    base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 9 } } }
  const run = { id: 42, event: 'pull_request', head_sha: pr.head.sha, status: 'completed',
    conclusion: 'failure', run_attempt: 1, pull_requests: [pr] }
  fs.writeFileSync(path.join(dir, 'event'), JSON.stringify({ repository: { id: 9 }, workflow_run: run }))
  function execute(script, livePr = pr, liveRun = run, post = 0, comment = 0) {
    const mock = `
      gh() {
        echo "$1 $2 $3 $4" >> calls
        case "$1 $2" in
          'api repos/org/app/pulls/17') jq "$4" <<< "$PR" ;;
          'api repos/org/app/actions/runs/42') jq "$4" <<< "$RUN" ;;
          'api --method')
            if [[ "$4" == repos/org/app/issues/17/comments ]]; then
              [[ "$5" == -f && "$6" == "body=QuizForge autonomy bridge requested one retry of the failed jobs in run 42."* ]] || return 2
              return "$COMMENT"
            fi
            return "$POST" ;;
          *) return 2 ;;
        esac
      }
    `
    fs.writeFileSync(path.join(dir, 'calls'), '')
    fs.writeFileSync(path.join(dir, 'outputs'), '')
    const result = spawnSync(bashExecutable(), ['-c', mock + script], { cwd: dir, encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_EVENT_PATH: 'event', GITHUB_OUTPUT: 'outputs',
        GITHUB_REPOSITORY: 'org/app', REPOSITORY: 'org/app', PR_NUMBER: '17', RUN_ID: '42',
        PR: JSON.stringify(livePr), RUN: JSON.stringify(liveRun), POST: String(post), COMMENT: String(comment) } })
    assert.equal(result.status, post || comment, result.stderr)
    if (comment) assert.match(result.stdout, /Retry submitted for run 42, but its PR comment could not be confirmed/)
    return { calls: fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n'), output: fs.readFileSync(path.join(dir, 'outputs'), 'utf8') }
  }
  assert.match(execute(scope).output, /current=true/)
  for (const patch of [{ state: 'closed' }, { head: { ...pr.head, sha: 'c'.repeat(40) } },
    { base: { ...pr.base, sha: 'd'.repeat(40) } }, { base: { ...pr.base, ref: 'application/production' } },
    { head: { ...pr.head, repo: { id: 10 } } }]) {
    assert.match(execute(scope, { ...pr, ...patch }).output, /current=false/)
  }
  for (const patch of [{ run_attempt: 2 }, { status: 'queued' }, { conclusion: 'success' },
    { pull_requests: [] }, { pull_requests: [pr, pr] }]) {
    assert.match(execute(scope, pr, { ...run, ...patch }).output, /current=false/)
  }
  const post = 'api --method POST repos/org/app/actions/runs/42/rerun-failed-jobs'
  const notify = 'api --method POST repos/org/app/issues/17/comments'
  assert.deepEqual(execute(submit).calls, [post, notify])
  assert.deepEqual(execute(submit, pr, run, 0, 1).calls, [post, notify])
  const uncertain = execute(submit, pr, { ...run, run_attempt: 2 }, 1)
  assert.deepEqual(uncertain.calls, [post, 'api repos/org/app/actions/runs/42 --jq {run_attempt,status,conclusion}'])
})

test('bridge queues only identified merges on protected targets, once, using metadata alone', t => {
  const source = fs.readFileSync(path.join(repositoryRoot, '.github/workflows/quizforge-autonomy-bridge.yml'), 'utf8')
    .replace(/\r\n/g, '\n').split('  queue-merged-pr:\n')[1].split('  queue-repeat-failure:\n')[0]
  assert.match(source, /EVENT_KIND: ['"]?merge/)
  const script = source.match(/^        run: &write-queue \|\n((?:(?:          .*|)\n)+)/m)[1].replace(/^          /gm, '')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-bridge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const repository = { id: 1307099196, full_name: 'hamed-vasheghani/QuizForge-AI' }
  const sha = 'a'.repeat(40)
  const push = { repository, ref: 'refs/heads/main', after: sha, forced: false, created: false, deleted: false }
  const production = 'application/production'
  const signal = { name: 'QuizForge production merge signal', event: 'push', status: 'completed',
    path: '.github/workflows/quizforge-production-merge-signal.yml', head_branch: production, head_sha: sha,
    conclusion: 'success', run_attempt: 1, repository, head_repository: repository }
  const pr = { number: 17, state: 'closed', merged_at: '2026-12-27T01:00:00Z', merge_commit_sha: sha,
    base: { ref: 'main', repo: repository }, title: 'DO-NOT-COPY $(touch executed)', body: 'DO-NOT-COPY' }
  const bot = { id: 41898282, login: 'github-actions[bot]', type: 'Bot' }
  const queue = { number: 549, title: 'QuizForge autonomous continuation queue', state: 'open', user: bot }
  const marker = `<!-- quizforge-merged:${sha} -->`
  const mock = `
    sleep() { :; }
    gh() {
      case "$1 $2 $3\${4:+ $4}" in
        "api --paginate repos/$GITHUB_REPOSITORY/commits/$SHA/pulls?per_page=100") echo "$PRS" ;;
        "api --paginate repos/$GITHUB_REPOSITORY/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100") echo "$ISSUES" ;;
        "api --paginate repos/$GITHUB_REPOSITORY/issues/549/comments?per_page=100") echo "$COMMENTS" ;;
        "api --method POST repos/$GITHUB_REPOSITORY/issues"|"api --method POST repos/$GITHUB_REPOSITORY/issues/549/comments")
          echo "POST $4" >> writes
          printf '%s\\n' "$@" >> payload
          if [[ "$FAIL" == 1 ]]; then return 1; fi
          echo "$CREATED" ;;
        *) echo "$*" >> unexpected; return 2 ;;
      esac
    }
  `
  const pages = arrays => arrays.map(page => JSON.stringify(page)).join('\n')
  function execute({ event = push, prs = [[pr]], issues = [[queue]], comments = [[]], fail = 0, attempt = 1, kind = 'merge' } = {}) {
    fs.writeFileSync(path.join(dir, 'event'), typeof event === 'string' ? event : JSON.stringify(event))
    for (const file of ['writes', 'payload', 'unexpected']) fs.writeFileSync(path.join(dir, file), '')
    const result = spawnSync(bashExecutable(), ['-c', mock + script], { cwd: dir, encoding: 'utf8', timeout: 10000,
      env: { PATH: process.env.PATH, GITHUB_EVENT_PATH: 'event', GH_TOKEN: 'offline', EVENT_KIND: kind,
        GITHUB_EVENT_NAME: event.workflow_run ? 'workflow_run' : 'push', GITHUB_RUN_ATTEMPT: String(attempt),
        GITHUB_SHA: sha, GITHUB_REF: push.ref, GITHUB_REF_PROTECTED: 'true', GITHUB_REPOSITORY: repository.full_name, SHA: sha,
        PRS: pages(prs), ISSUES: pages(issues), CREATED: JSON.stringify(queue),
        COMMENTS: pages(comments), FAIL: String(fail) } })
    const read = file => fs.readFileSync(path.join(dir, file), 'utf8')
    assert.ifError(result.error)
    assert.equal(read('unexpected'), '')
    assert.equal(fs.existsSync(path.join(dir, 'executed')), false)
    assert.doesNotMatch(read('payload') + result.stdout + result.stderr, /DO-NOT-COPY/)
    return { status: result.status, writes: read('writes').trim().split('\n').filter(Boolean), body: read('payload'), error: result.stderr }
  }
  const comment = 'POST repos/' + repository.full_name + '/issues/549/comments'
  const creation = 'POST repos/' + repository.full_name + '/issues'
  const merged = execute({ prs: [[{ ...pr, number: 18, merge_commit_sha: 'b'.repeat(40) }], [pr]],
    issues: [[{ ...queue, number: 44, title: 'unrelated' }], [queue]] })
  assert.equal(merged.status, 0, merged.error)
  assert.deepEqual(merged.writes, [comment])
  assert.ok(merged.body.includes(marker) && merged.body.includes('#17') && merged.body.includes('main'))
  const completed = patch => ({ repository, action: 'completed', workflow_run: { ...signal, ...patch } })
  const prodPr = { ...pr, base: { ref: production, repo: repository } }
  const prod = execute({ event: completed({}), prs: [[prodPr]], issues: [[]] })
  assert.equal(prod.status, 0, prod.error)
  assert.deepEqual(prod.writes, [creation, comment])
  assert.ok(prod.body.includes(production) && prod.body.includes(marker))
  const failure = { id: 42, run_attempt: 2, name: 'CI', event: 'pull_request', conclusion: 'failure',
    status: 'completed', pull_requests: [pr], html_url: 'DO-NOT-COPY', repository, head_repository: repository }
  const blocked = execute({ kind: 'failure', event: completed(failure) })
  assert.equal(blocked.status, 0, blocked.error)
  assert.deepEqual(blocked.writes, [comment])
  assert.ok(blocked.body.includes('<!-- quizforge-blocked:42:2 -->') && blocked.body.includes('/actions/runs/42'))
  assert.deepEqual(execute({ kind: 'failure', event: completed(failure),
    comments: [[{ user: bot, body: '<!-- quizforge-blocked:42:2 -->\nBLOCKED TASK' }]] }).writes, [])
  const duplicate = { user: bot, body: marker }
  assert.deepEqual(execute({ comments: [[{ ...duplicate, body: 'other' }], [duplicate]] }).writes, [])
  assert.deepEqual(execute({ comments: [[{ ...duplicate, user: { ...bot, id: 3 } },
    { ...duplicate, body: marker + ' suffix' }]] }).writes, [comment])
  for (const bad of [{ attempt: 2 }, { event: { ...push, forced: true } }, { event: { ...push, ref: 'refs/heads/other' } },
    { event: { ...push, after: 'd'.repeat(40) } }, { event: { ...push, created: true } }, { event: { ...push, deleted: true } },
    { event: { ...push, repository: { ...repository, id: 1 } } }, { prs: [[]] }, { prs: [[pr], [{ ...pr, number: 18 }]] },
    { kind: 'failure', event: completed({ ...failure, run_attempt: 1 }) },
    { kind: 'failure', event: completed({ ...failure, name: signal.name }) },
    { kind: 'failure', event: completed({ ...failure, pull_requests: [pr, pr] }) },
    { issues: [[{ ...queue, user: { ...bot, id: 3 } }]] }, { issues: [[{ ...queue, pull_request: {} }]] },
    { issues: [[queue], [{ ...queue, number: 550 }]] }, { prs: [[prodPr]] }, { prs: [[{ ...pr, merged_at: null }]] },
    { prs: [[{ ...pr, merged_at: 'not a date' }]] }, { prs: [[{ ...pr, number: '17' }]] }, { prs: [[{ ...pr, merge_commit_sha: 'c'.repeat(40) }]] },
    { prs: [[{ ...pr, base: { ...pr.base, repo: { id: 1 } } }]] },
    ...[{ head_repository: { id: 1 } }, { repository: { id: 1 } }, { name: 'wrong' }, { head_sha: 'bad' }, { path: '.github/workflows/other.yml' }, { head_branch: 'main' }, { event: 'pull_request' },
      { conclusion: 'failure' }, { run_attempt: 2 }].map(patch => ({ event: completed(patch), prs: [[prodPr]] })),
  ]) assert.deepEqual(execute(bad).writes, [], JSON.stringify(bad))
  for (const invalid of [{ kind: 'other' }, { event: '{' }, { prs: [] }, { issues: [] }, { comments: [] }, { comments: [null] }]) {
    const result = execute(invalid)
    assert.notEqual(result.status, 0)
    assert.deepEqual(result.writes, [])
  }
  for (const endpoint of [comment, creation]) {
    const failed = execute({ issues: endpoint === comment ? [[queue]] : [[]], fail: 1 })
    assert.notEqual(failed.status, 0)
    assert.deepEqual(failed.writes, [endpoint])
  }
})

function runClassifier(cwd, overrides = {}, classifierContents) {
  const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'quizforge-ci-classifier-'))
  const changedFiles = path.join(outputDirectory, 'changed-files.txt')
  const githubOutput = path.join(outputDirectory, 'github-output.txt')
  fs.mkdirSync(path.join(cwd, 'scripts', 'ci'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'scripts', 'ci', 'classify-changed-files.sh'),
    classifierContents ?? fs.readFileSync(classifierPath, 'utf8'))
  fs.copyFileSync(mergeGroupValidatorPath, path.join(cwd, 'scripts', 'ci', 'validate-merge-group-commits.sh'))
  const result = spawnSync(bashExecutable(), ['scripts/ci/classify-changed-files.sh'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: githubOutput, CHANGED_FILES_PATH: changedFiles, ...overrides },
  })
  return {
    ...result,
    outputs: fs.existsSync(githubOutput) ? fs.readFileSync(githubOutput, 'utf8') : '',
    changed: fs.existsSync(changedFiles) ? fs.readFileSync(changedFiles, 'utf8').trimEnd().split(/\r?\n/).filter(Boolean) : [],
    cleanup: () => fs.rmSync(outputDirectory, { recursive: true, force: true }),
  }
}

function pullRequestTriggerBlock(workflowText) {
  const lines = workflowText.split(/\r?\n/)
  const triggerLine = lines.findIndex(line => /^  pull_request:\s*$/.test(line))
  assert.notEqual(triggerLine, -1, 'CI workflow must declare pull_request')

  const body = []
  for (const line of lines.slice(triggerLine + 1)) {
    if (line.trim() && !/^\s{4,}/.test(line)) break
    body.push(line)
  }
  return body.join('\n')
}

function configuredList(block, key) {
  const inline = block.match(new RegExp(`^    ${key}:\\s*\\[([^\\]]*)\\]`, 'm'))
  if (inline) return inline[1].split(',').map(value => value.trim()).filter(Boolean)

  const list = block.match(new RegExp(`^    ${key}:\\s*\\n((?:      - [^\\n]+\\n?)+)`, 'm'))
  return list ? [...list[1].matchAll(/^      - ([^\r\n]+)$/gm)].map(match => match[1].trim()) : null
}

function allowsPullRequestActivity(workflowText, baseBranch, activity) {
  const block = pullRequestTriggerBlock(workflowText)
  const branches = configuredList(block, 'branches')
  const explicitTypes = configuredList(block, 'types')
  const activityTypes = explicitTypes ?? ['opened', 'synchronize', 'reopened']
  const branchAllowed = branches === null || branches.includes(baseBranch)
  return branchAllowed && activityTypes.includes(activity)
}

test('CI runs a PR-associated gate for stacked PR opened, synchronize, and reopened events', () => {
  const workflow = fs.readFileSync(workflowPath, 'utf8')
  for (const action of ['opened', 'synchronize', 'reopened']) {
    assert.equal(allowsPullRequestActivity(workflow, 'codex/stacked-parent', action), true, action)
  }
  assert.equal(allowsPullRequestActivity(workflow, 'main', 'opened'), true)
  // Retargeting produces an edited event; this workflow intentionally does not
  // rely on that operation as a trigger for required checks.
  assert.equal(allowsPullRequestActivity(workflow, 'main', 'edited'), false)
  assert.match(workflow, /name:\s*Required PR gate/)
  assert.match(workflow, /required-pr-gate:/)
})

test('design checks run unconditionally inside the required changes job', () => {
  const workflow = fs.readFileSync(workflowPath, 'utf8')
  const changes = workflow.split('  changes:\n')[1].split('  backend-tests:\n')[0]
  assert.doesNotMatch(changes, /^\s+(?:if|continue-on-error):/m)
  assert.deepEqual(changes.trimEnd().split('        run: |\n').at(-1).split('\n'), [
    '          python3 -B scripts/ci/check_design_rules.py',
    '          python3 -B -m unittest -v scripts.ci.test_design_rules scripts.ci.test_quiz_consistency',
  ])
  const gate = workflow.split('  required-pr-gate:\n')[1].split(/^  [\w-]+:$/m)[0]
  assert.match(gate, /^      - changes$/m)
  assert.deepEqual(gate.split('\n').filter(line => line.includes('CHANGES_RESULT:')), [
    '          CHANGES_RESULT: ${{ needs.changes.result }}',
  ])
  const policy = workflow.split('  workflow-policy-tests:\n')[1].split(/^  [\w-]+:$/m)[0]
  assert.ok(policy.split('\n').includes('        run: node --experimental-strip-types --test scripts/ci/quiz_consistency.test.mjs'))
})

test('regression model rejects the prior main-only retarget procedure', () => {
  const priorMainOnlyWorkflow = `on:\n  pull_request:\n    branches:\n      - main\n`
  assert.equal(allowsPullRequestActivity(priorMainOnlyWorkflow, 'codex/stacked-parent', 'opened'), false)
  assert.equal(allowsPullRequestActivity(priorMainOnlyWorkflow, 'main', 'edited'), false)
})

test('backend ECR workflow changes use Required PR backend validation without duplicate builds', () => {
  const ciWorkflow = fs.readFileSync(workflowPath, 'utf8')
  const ecrWorkflow = fs.readFileSync(path.join(repositoryRoot, '.github/workflows/backend-ecr.yml'), 'utf8')

  const pushStart = ciWorkflow.indexOf('  push:')
  const pullRequestStart = ciWorkflow.indexOf('  pull_request:', pushStart)
  const ciPushBlock = ciWorkflow.slice(pushStart, pullRequestStart)
  assert.ok(ciPushBlock.split(/\r?\n/).includes('      - ".github/workflows/backend-ecr.yml"'),
    'a main-branch edit to the ECR workflow must run credential-limited CI')
  for (const ciPolicyPath of [
    'scripts/ci/test-pr-ci-trigger.cjs',
    'scripts/ci/validate-merge-group-commits.sh',
    'scripts/ci/verify-required-pr-gate.cjs',
  ]) {
    assert.ok(ciPushBlock.split(/\r?\n/).includes(`      - "${ciPolicyPath}"`),
      `${ciPolicyPath} must run workflow-policy CI when changed on main`)
  }

  assert.ok(ciWorkflow.includes('bash scripts/ci/classify-changed-files.sh'),
    'CI must execute the same checked-in classifier exercised by tests')
  assert.ok(ciPushBlock.split(/\r?\n/).includes('      - "scripts/ci/classify-changed-files.sh"'),
    'classifier changes must trigger push CI')
  const classifier = fs.readFileSync(classifierPath, 'utf8')
  assert.match(classifier, /\.github\/workflows\/backend-ecr\.yml\)[\s\S]*?backend=true/,
    'ECR workflow edits must require the backend validation job')

  assert.doesNotMatch(ecrWorkflow, /^  pull_request:/m,
    'the ECR workflow must not duplicate CI backend builds on pull requests')
  const ecrPushBlock = ecrWorkflow.slice(ecrWorkflow.indexOf('  push:'), ecrWorkflow.indexOf('  workflow_dispatch:'))
  assert.match(ecrPushBlock, /branches:\s*\n\s+- main/)
  assert.match(ecrPushBlock, /- "backend\/\*\*"/)
  assert.doesNotMatch(ecrPushBlock, /backend-ecr\.yml/,
    'a workflow-file-only merge must not trigger an ECR publication')

  const pushJobStart = ecrWorkflow.search(/^  push:\r?\n    name: Push backend image to ECR/m)
  assert.notEqual(pushJobStart, -1, 'the ECR push job must remain present')
  const pushJob = ecrWorkflow.slice(pushJobStart)
  assert.match(pushJob, /\(github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'\) &&\s+github\.ref == 'refs\/heads\/main'/,
    'ECR publishing must remain limited to main push or manual runs on main')
  assert.match(pushJob, /id-token: write/)
  assert.match(pushJob, /role-to-assume: \$\{\{ vars\.AWS_ROLE_ARN \}\}/)
})

test('workflow policy test runs unconditionally and is connected to the existing Required PR gate', () => {
  const workflow = fs.readFileSync(workflowPath, 'utf8')
  const jobStart = workflow.indexOf('  workflow-policy-tests:')
  const gateStart = workflow.indexOf('  required-pr-gate:', jobStart)
  assert.notEqual(jobStart, -1)
  assert.notEqual(gateStart, -1)
  const policyJob = workflow.slice(jobStart, gateStart)
  assert.match(policyJob, /name: CI trigger policy tests/)
  assert.doesNotMatch(policyJob, /^\s+if:/m, 'policy test must not depend on the classifier it checks')
  assert.doesNotMatch(policyJob, /^\s+needs:/m, 'policy test must run even if change detection fails')
  const gate = workflow.slice(workflow.indexOf('  required-pr-gate:'))
  assert.match(gate, /- workflow-policy-tests/)
  assert.match(gate, /WORKFLOW_POLICY_RESULT/)
  assert.match(gate, /needs\.workflow-policy-tests\.result/)
  assert.match(gate, /BACKEND_REQUIRED: \$\{\{ needs\.changes\.outputs\.backend \}\}/)
  assert.match(gate, /FRONTEND_REQUIRED: \$\{\{ needs\.changes\.outputs\.frontend \}\}/)
  assert.match(gate, /PLAYWRIGHT_REQUIRED: \$\{\{ needs\.changes\.outputs\.playwright \}\}/)
  assert.match(gate, /DESKTOP_DIAGNOSTIC_REQUIRED: \$\{\{ needs\.changes\.outputs\.desktop_diagnostic \}\}/)
  assert.match(gate, /AUTONOMY_REQUIRED: \$\{\{ needs\.changes\.outputs\.autonomy_tests \}\}/)
  assert.match(gate, /uses: actions\/checkout@v7[\s\S]*uses: actions\/setup-node@v7/)
  assert.match(gate, /run: node scripts\/ci\/verify-required-pr-gate\.cjs/)
})

test('integration coordinator source and tests trigger autonomy verification', () => {
  const workflow = fs.readFileSync(workflowPath, 'utf8')
  const pushStart = workflow.indexOf('  push:')
  const pullRequestStart = workflow.indexOf('  pull_request:', pushStart)
  assert.notEqual(pushStart, -1, 'CI workflow must declare push')
  assert.ok(pullRequestStart > pushStart, 'push filters must precede pull_request filters')
  const pushBlock = workflow.slice(pushStart, pullRequestStart)
  const coordinatorPaths = [
    'scripts/autonomy/work-checks.cjs',
    'scripts/autonomy/test/work-checks.test.cjs',
    'scripts/autonomy/integration-coordinator.cjs',
    'scripts/autonomy/test/integration-coordinator.test.cjs',
    'scripts/autonomy/trusted-integration-verifier.cjs',
    'scripts/autonomy/test/trusted-integration-verifier.test.cjs',
    'scripts/autonomy/continuation-worker.cjs',
    'scripts/autonomy/continuation-source.cjs',
    'scripts/autonomy/isolated-checks.cjs',
    'scripts/autonomy/candidate-pr.cjs',
    'scripts/autonomy/quizforge-watch@.service',
    'scripts/autonomy/test/continuation-worker.test.cjs',
    'scripts/autonomy/test/continuation-source.test.cjs',
    'scripts/autonomy/test/isolated-checks.test.cjs',
    'scripts/autonomy/test/candidate-pr.test.cjs',
    'scripts/autonomy/agent-runner.cjs',
    'scripts/autonomy/agent-graph.cjs',
    'scripts/autonomy/candidate-checks.cjs',
    'scripts/autonomy/local-agent.cjs',
    'scripts/autonomy/test/agent-runner.test.cjs',
    'scripts/autonomy/test/candidate-checks.test.cjs',
    'scripts/autonomy/test/local-agent.test.cjs',
    'scripts/autonomy/checkpoint-history-store.cjs',
    'scripts/autonomy/test/checkpoint-history.test.cjs',
    'scripts/autonomy/github-pr-risk-review.cjs',
    'scripts/autonomy/test/github-pr-risk-review.test.cjs',
    'scripts/autonomy/run-trusted-github-verifier.cjs',
    '.github/workflows/trusted-github-pr-verification.yml',
    'docs/autonomy/integration-task-graph.json',
  ]
  const policyPaths = [
    'scripts/autonomy/automatic-merge-policy.cjs',
    'scripts/autonomy/test/automatic-merge-policy.test.cjs',
    'scripts/autonomy/batch-task-queue.cjs',
    'scripts/autonomy/test/batch-task-queue.test.cjs',
  ]
  for (const changedPath of [...coordinatorPaths, ...policyPaths]) {
    assert.ok(pushBlock.split(/\r?\n/).includes(`      - "${changedPath}"`), `${changedPath} must trigger push CI`)
  }
  const classifier = fs.readFileSync(classifierPath, 'utf8')
  assert.match(classifier, /scripts\/autonomy\/optimization-orchestrator\.cjs\|scripts\/autonomy\/test\/optimization-orchestrator\.test\.cjs/,
    'the classifier must group the orchestrator source and its tests')
  for (const changedPath of [...coordinatorPaths, ...policyPaths]) {
    assert.ok(classifier.includes(changedPath), `${changedPath} must mark autonomy tests relevant`)
  }
  assert.ok(classifier.includes('scripts/autonomy/run-trusted-github-verifier.cjs'),
    'trusted runtime changes must run autonomy tests')
  assert.ok(classifier.includes('.github/workflows/trusted-github-pr-verification.yml'),
    'trusted workflow changes must run autonomy tests')
  assert.match(classifier, /autonomy_tests=true/)
  const ciWorkflowCase = classifier.match(/\.github\/workflows\/ci\.yml\)\r?\n([\s\S]*?)\r?\n\s+;;/)
  assert.ok(ciWorkflowCase, 'CI workflow changes must be classified')
  assert.match(ciWorkflowCase[1], /autonomy_tests=true/, 'CI workflow changes must run autonomy tests')
  assert.match(workflow, /name: Optimization orchestrator tests/)
  assert.match(workflow, /if: needs\.changes\.outputs\.autonomy_tests == 'true'/)
  const autonomyJobStart = workflow.indexOf('  autonomy-tests:')
  const requiredGateStart = workflow.indexOf('  required-pr-gate:', autonomyJobStart)
  const autonomyJob = workflow.slice(autonomyJobStart, requiredGateStart)
  assert.match(autonomyJob, /node --test .*scripts\/autonomy\/test\/work-checks\.test\.cjs/)
  assert.match(autonomyJob, /node --test scripts\/autonomy\/test\/optimization-orchestrator\.test\.cjs scripts\/autonomy\/test\/automatic-merge-policy\.test\.cjs scripts\/autonomy\/test\/integration-coordinator\.test\.cjs scripts\/autonomy\/test\/trusted-integration-verifier\.test\.cjs scripts\/autonomy\/test\/github-native-preflight\.test\.cjs scripts\/autonomy\/test\/github-pr-risk-review\.test\.cjs scripts\/autonomy\/test\/batch-task-queue\.test\.cjs scripts\/autonomy\/test\/checkpoint-history\.test\.cjs/,
    'autonomy CI must execute policy, coordinator, and verifier regression suites when classified relevant')
  for (const file of coordinatorPaths.filter(p => /\/test\/(?:continuation-|isolated-checks|candidate-pr)/.test(p))) {
    assert.ok(autonomyJob.includes(file), 'Missing runner suite: ' + file)
  }
  const isolation = fs.readFileSync(path.join(repositoryRoot, 'scripts/autonomy/isolated-checks.cjs'), 'utf8')
  const pinnedImage = isolation.match(/node@sha256:[a-f0-9]{64}/)?.[0]
  assert.ok(pinnedImage && autonomyJob.includes('docker pull ' + pinnedImage))
  assert.ok(autonomyJob.includes("QUIZFORGE_ISOLATION_SMOKE: '1'"))
  assert.ok(autonomyJob.includes('node --test scripts/autonomy/test/agent-runner.test.cjs scripts/autonomy/test/candidate-checks.test.cjs scripts/autonomy/test/local-agent.test.cjs'))
})

test('Local Qwen diagnostic dispatch requires and records exact tool and application revisions before downloads', () => {
  const diagnosticWorkflow = fs.readFileSync(
    path.join(repositoryRoot, '.github/workflows/local-ai-targeted-practice-diagnostic.yml'),
    'utf8',
  )
  const ciWorkflow = fs.readFileSync(workflowPath, 'utf8')
  assert.match(diagnosticWorkflow, /expected_tool_sha:[\s\S]*?type: string\s+required: true/)
  assert.match(diagnosticWorkflow, /expected_workflow_sha:[\s\S]*?type: string\s+required: false/)
  assert.match(diagnosticWorkflow, /expected_source_sha:[\s\S]*?type: string\s+required: true/)
  assert.match(diagnosticWorkflow, /ref: \$\{\{ inputs\.expected_tool_sha \}\}/)
  assert.match(diagnosticWorkflow, /EXPECTED_TOOL_SHA: \$\{\{ inputs\.expected_tool_sha \}\}/)
  assert.match(diagnosticWorkflow, /EXPECTED_WORKFLOW_SHA: \$\{\{ inputs\.expected_workflow_sha \}\}/)
  assert.match(diagnosticWorkflow, /EXPECTED_SOURCE_SHA: \$\{\{ inputs\.expected_source_sha \}\}/)
  assert.match(diagnosticWorkflow, /\$env:GITHUB_SHA -cne \$env:EXPECTED_WORKFLOW_SHA/)
  assert.match(diagnosticWorkflow, /\$env:GITHUB_SHA -cne \$env:EXPECTED_TOOL_SHA/)
  assert.match(diagnosticWorkflow, /\$toolSha -cne \$env:EXPECTED_TOOL_SHA/)
  assert.match(diagnosticWorkflow, /\$sourceSha -cne \$env:EXPECTED_SOURCE_SHA/)
  assert.match(diagnosticWorkflow, /QFN_DIAGNOSTIC_TOOL_SHA=\$toolSha/)
  assert.match(diagnosticWorkflow, /QFN_DIAGNOSTIC_SOURCE_SHA=\$sourceSha/)

  const revisionCheck = diagnosticWorkflow.indexOf('Verify exact checked-out revisions before downloads')
  const initializeStatus = diagnosticWorkflow.indexOf('Initialize sanitized model-preparation status')
  const integrationTest = diagnosticWorkflow.indexOf('Verify synthetic diagnostic callback and inspector integration')
  const cacheRestore = diagnosticWorkflow.indexOf('Restore verified pinned Qwen model cache')
  const modelDownload = diagnosticWorkflow.indexOf('Verify or download pinned model and record bounded preparation status')
  const runtimeDownload = diagnosticWorkflow.indexOf('Download, verify, and stage pinned llama.cpp runtime')
  const inferenceStart = diagnosticWorkflow.indexOf('Run one selected-pages targeted-practice diagnostic')
  assert.ok(revisionCheck >= 0 && initializeStatus > revisionCheck && integrationTest > initializeStatus,
    'A sanitized pre-inference preparation record must exist before synthetic tests and model work')
  assert.ok(cacheRestore > integrationTest && modelDownload > cacheRestore && runtimeDownload > modelDownload,
    'Exact SHA checks and synthetic integration must precede model/runtime downloads')
  const runtimeStep = diagnosticWorkflow.slice(runtimeDownload, inferenceStart)
  const inferenceStep = diagnosticWorkflow.slice(inferenceStart)
  assert.match(runtimeStep, /prepare-targeted-practice-model\.cjs mark[\s\S]*?runtime_setup/,
    'preparation evidence must mark runtime setup before it begins')
  assert.match(inferenceStep, /prepare-targeted-practice-model\.cjs mark[\s\S]*?inference/,
    'preparation evidence must mark inference before it begins')
  assert.match(inferenceStep, /name: Upload sanitized model-preparation status\s+if: always\(\)/,
    'preparation evidence must upload even if runtime setup or inference fails')
  assert.match(diagnosticWorkflow, /node diagnostic-tools\/desktop\/test\/diagnose-targeted-practice\.integration\.cjs app/)
  assert.match(diagnosticWorkflow, /node --test diagnostic-tools\/desktop\/test\/prepare-targeted-practice-model\.test\.cjs/)
  assert.match(diagnosticWorkflow, /node --test app\/desktop\/test\/local-model-store\.test\.cjs/)
  assert.match(diagnosticWorkflow, /runs-on: windows-2025/)
  assert.match(diagnosticWorkflow, /timeout-minutes: 55/)
  assert.match(diagnosticWorkflow, /permissions:\s+contents: read/)
  assert.match(diagnosticWorkflow, /key: qfn-windows-qwen3-4b-q4km-7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5/)
  assert.match(diagnosticWorkflow, /path: \$\{\{ runner\.temp \}\}\/models\/7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5\.gguf/)
  assert.match(diagnosticWorkflow, /MODEL_CACHE_HIT: \$\{\{ steps\.qwen-model-cache\.outputs\.cache-hit == 'true' && 'true' \|\| 'false' \}\}/,
    'an empty cache-action miss output must be normalized to false for the preparation artifact')
  assert.match(diagnosticWorkflow, /steps\.model-preparation\.outcome == 'success'/,
    'only a model successfully reverified by the preparation step may enter cache')
  assert.match(diagnosticWorkflow, /name: Upload sanitized model-preparation status\s+if: always\(\)/)
  assert.match(diagnosticWorkflow, /name: Save only verified Qwen model cache file[\s\S]*?actions\/cache\/save@v4/)

  const revisionStepEnd = diagnosticWorkflow.indexOf('      - name: Set up Node', revisionCheck)
  const revisionStep = diagnosticWorkflow.slice(revisionCheck, revisionStepEnd)
  assert.match(revisionStep, /SOURCE_BRANCH: \$\{\{ inputs\.source_branch \}\}/)
  assert.match(revisionStep, /\$pinnedSourceSha = 'b7c0f29803f36b0e2dd128d503dc56055d0c5fc8'/)
  assert.match(revisionStep, /\$pinnedToolSha = '1ee2215f2780970b1cf9a05aa862a2b53f8484bc'/)
  assert.match(revisionStep, /\$pinnedCandidateSource = \$env:SOURCE_BRANCH -ceq 'codex\/qwen-targeted-practice-backup-batch-20261120'/)
  assert.match(revisionStep, /if \(\$pinnedCandidateSource\)[\s\S]*?\$env:EXPECTED_WORKFLOW_SHA -cnotmatch/)
  assert.match(revisionStep, /\} elseif \(\$env:GITHUB_SHA -cne \$env:EXPECTED_TOOL_SHA\)/)
  assert.match(revisionStep, /\$env:EXPECTED_SOURCE_SHA -cne \$pinnedSourceSha/)
  assert.match(revisionStep, /\$env:EXPECTED_TOOL_SHA -cne \$pinnedToolSha/)
  assert.match(revisionStep, /\$supportedSourceBranches \+= 'codex\/qwen-targeted-practice-backup-batch-20261120'/)
  assert.match(revisionStep, /\$env:SOURCE_BRANCH -cnotin \$supportedSourceBranches/)
  assert.match(revisionStep, /QFN_DIAGNOSTIC_SOURCE_REF=\$\(\$env:SOURCE_BRANCH\)/)
  assert.doesNotMatch(revisionStep.slice(revisionStep.indexOf('        run: |')), /\$\{\{\s*inputs\.source_branch\s*\}\}/,
    'source branch input must not be interpolated directly into PowerShell')

  const collector = fs.readFileSync(path.join(repositoryRoot, 'desktop/scripts/diagnose-targeted-practice.cjs'), 'utf8')
  assert.match(collector, /sourceSha: safeSha\(process\.env\.QFN_DIAGNOSTIC_SOURCE_SHA\)/)
  assert.match(collector, /diagnosticToolSha: safeSha\(process\.env\.QFN_DIAGNOSTIC_TOOL_SHA\)/)
  const integrationTestSource = fs.readFileSync(path.join(repositoryRoot, 'desktop/test/diagnose-targeted-practice.integration.cjs'), 'utf8')
  assert.match(integrationTestSource, /const appRoot = path\.resolve\(appRootInput\)/,
    'relative app checkout paths must resolve from the workflow working directory')
  const preparationTool = fs.readFileSync(path.join(repositoryRoot, 'desktop/scripts/prepare-targeted-practice-model.cjs'), 'utf8')
  assert.match(preparationTool, /downloadTimeoutMs: DOWNLOAD_TIMEOUT_MS/)
  assert.match(preparationTool, /const DOWNLOAD_TIMEOUT_MS = 35 \* 60 \* 1000/)
  assert.match(preparationTool, /const MAX_PREPARATION_ELAPSED_MS = 55 \* 60 \* 1000/)
  assert.match(preparationTool, /MODEL_SHA256 = '7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5'/)

  const pushStart = ciWorkflow.indexOf('  push:')
  const pullRequestStart = ciWorkflow.indexOf('  pull_request:', pushStart)
  const ciPushBlock = ciWorkflow.slice(pushStart, pullRequestStart)
  for (const changedPath of [
    'desktop/scripts/prepare-targeted-practice-model.cjs',
    'desktop/test/prepare-targeted-practice-model.test.cjs',
  ]) {
    assert.ok(ciPushBlock.split(/\r?\n/).includes(`      - "${changedPath}"`),
      `${changedPath} must run desktop diagnostic CI on main`)
  }
  const classifier = fs.readFileSync(classifierPath, 'utf8')
  for (const changedPath of [
    'desktop/scripts/diagnose-targeted-practice.cjs',
    'desktop/scripts/prepare-targeted-practice-model.cjs',
    'desktop/test/diagnose-targeted-practice.test.cjs',
    'desktop/test/diagnose-targeted-practice.integration.cjs',
    'desktop/test/prepare-targeted-practice-model.test.cjs',
  ]) {
    assert.ok(classifier.includes(changedPath), `${changedPath} must mark desktop diagnostic CI relevant`)
  }
  assert.match(ciWorkflow, /bash scripts\/ci\/classify-changed-files\.sh/,
    'CI must execute the checked-in shared classifier')
  const desktopJobStart = ciWorkflow.indexOf('  desktop-diagnostic-tests:')
  const desktopJobEnd = ciWorkflow.indexOf('  autonomy-tests:', desktopJobStart)
  const desktopJob = ciWorkflow.slice(desktopJobStart, desktopJobEnd)
  assert.match(desktopJob, /node --test desktop\/test\/prepare-targeted-practice-model\.test\.cjs/)
  assert.match(desktopJob, /node --test qwen-app-source\/desktop\/test\/local-model-store\.test\.cjs/)
})

function successfulGateInputs(overrides = {}) {
  return {
    CI_EVENT_NAME: 'pull_request',
    CI_REPOSITORY: 'hamed-vasheghani/QuizForge-AI',
    CI_REPOSITORY_ID: '1307099196',
    CI_OWNER_ID: '148009407',
    CI_REF: 'refs/pull/42/merge',
    CI_SHA: 'a'.repeat(40),
    CI_AFTER_SHA: '',
    CI_PR_NUMBER: '42',
    CI_PR_BASE_REPOSITORY_ID: '1307099196',
    CI_PR_BASE_SHA: 'b'.repeat(40),
    CI_PR_HEAD_SHA: 'c'.repeat(40),
    CI_TARGET_REF: 'main',
    CI_GROUP_HEAD_REF: '',
    CI_GROUP_BASE_SHA: '',
    CI_GROUP_HEAD_SHA: '',
    CHANGES_RESULT: 'success',
    BACKEND_RESULT: 'success',
    BACKEND_REQUIRED: 'true',
    FRONTEND_RESULT: 'success',
    FRONTEND_REQUIRED: 'true',
    PLAYWRIGHT_RESULT: 'success',
    PLAYWRIGHT_REQUIRED: 'true',
    DESKTOP_DIAGNOSTIC_RESULT: 'success',
    DESKTOP_DIAGNOSTIC_REQUIRED: 'true',
    AUTONOMY_RESULT: 'success',
    AUTONOMY_REQUIRED: 'true',
    WORKFLOW_POLICY_RESULT: 'success',
    ...overrides,
  }
}

test('a skipped CI trigger policy test cannot pass the Required PR gate', () => {
  assert.throws(
    () => verifyRequiredPrGate(successfulGateInputs({ WORKFLOW_POLICY_RESULT: 'skipped' })),
    /CI trigger policy tests must run and pass/,
  )
})

test('relevant conditional jobs cannot be skipped', () => {
  for (const [resultKey, requiredKey] of [
    ['BACKEND_RESULT', 'BACKEND_REQUIRED'],
    ['FRONTEND_RESULT', 'FRONTEND_REQUIRED'],
    ['PLAYWRIGHT_RESULT', 'PLAYWRIGHT_REQUIRED'],
    ['DESKTOP_DIAGNOSTIC_RESULT', 'DESKTOP_DIAGNOSTIC_REQUIRED'],
    ['AUTONOMY_RESULT', 'AUTONOMY_REQUIRED'],
  ]) {
    assert.throws(
      () => verifyRequiredPrGate(successfulGateInputs({ [resultKey]: 'skipped' })),
      /did not succeed despite its change relevance/,
      requiredKey,
    )
  }
})

test('non-relevant conditional jobs may be skipped', () => {
  assert.doesNotThrow(() => verifyRequiredPrGate(successfulGateInputs({
    BACKEND_RESULT: 'skipped',
    BACKEND_REQUIRED: 'false',
    PLAYWRIGHT_RESULT: 'skipped',
    PLAYWRIGHT_REQUIRED: 'false',
    DESKTOP_DIAGNOSTIC_RESULT: 'skipped',
    DESKTOP_DIAGNOSTIC_REQUIRED: 'false',
    AUTONOMY_RESULT: 'skipped',
    AUTONOMY_REQUIRED: 'false',
  })))
})

test('missing, failed, and cancelled conditional jobs fail the gate', () => {
  for (const [resultKey] of [
    ['BACKEND_RESULT'], ['FRONTEND_RESULT'], ['PLAYWRIGHT_RESULT'],
    ['DESKTOP_DIAGNOSTIC_RESULT'], ['AUTONOMY_RESULT'],
  ]) {
    for (const result of [undefined, 'failure', 'cancelled']) {
      assert.throws(
        () => verifyRequiredPrGate(successfulGateInputs({ [resultKey]: result })),
        /did not succeed despite its change relevance/,
        `${resultKey}=${result}`,
      )
    }
  }
})

test('missing or invalid change-relevance outputs fail closed', () => {
  for (const requiredKey of [
    'BACKEND_REQUIRED', 'FRONTEND_REQUIRED', 'PLAYWRIGHT_REQUIRED',
    'DESKTOP_DIAGNOSTIC_REQUIRED', 'AUTONOMY_REQUIRED',
  ]) {
    assert.throws(
      () => verifyRequiredPrGate(successfulGateInputs({ [requiredKey]: undefined })),
      /relevance output must be true or false/,
      requiredKey,
    )
    assert.throws(
      () => verifyRequiredPrGate(successfulGateInputs({ [requiredKey]: 'yes' })),
      /relevance output must be true or false/,
      requiredKey,
    )
  }
})

function mergeGroupInputs(overrides = {}) {
  const queueRef = 'refs/heads/gh-readonly-queue/main/pr-42-a1b2c3'
  return successfulGateInputs({
    CI_EVENT_NAME: 'merge_group',
    CI_REF: queueRef,
    CI_TARGET_REF: 'refs/heads/main',
    CI_GROUP_HEAD_REF: queueRef,
    CI_GROUP_BASE_SHA: 'b'.repeat(40),
    CI_GROUP_HEAD_SHA: 'c'.repeat(40),
    CI_SHA: 'c'.repeat(40),
    CI_PR_NUMBER: '',
    CI_PR_BASE_REPOSITORY_ID: '',
    CI_PR_BASE_SHA: '',
    CI_PR_HEAD_SHA: '',
    ...overrides,
  })
}

test('CI supports checks_requested for main merge groups and preserves ordinary PR triggers', () => {
  const workflow = fs.readFileSync(workflowPath, 'utf8')
  assert.equal(allowsPullRequestActivity(workflow, 'codex/stacked-parent', 'opened'), true)
  assert.equal(allowsPullRequestActivity(workflow, 'codex/stacked-parent', 'synchronize'), true)
  assert.equal(allowsPullRequestActivity(workflow, 'codex/stacked-parent', 'reopened'), true)
  assert.match(workflow, /^  merge_group:\s*\n    types: \[checks_requested\]\s*\n    branches: \[main\]/m)
  assert.equal((workflow.match(/name: Required PR gate/g) || []).length, 1)
  assert.match(workflow, /- workflow-policy-tests/)
})

test('workflow delegates merge-group classification and ancestry checks to shared helpers', () => {
  const workflow = fs.readFileSync(workflowPath, 'utf8')
  const classifierStart = workflow.indexOf('      - name: Classify changed files')
  const classifierEnd = workflow.indexOf('      - name:', classifierStart + 10)
  const step = workflow.slice(classifierStart, classifierEnd)
  assert.match(step, /MERGE_GROUP_BASE_SHA: \$\{\{ github\.event\.merge_group\.base_sha \}\}/)
  assert.match(step, /MERGE_GROUP_HEAD_SHA: \$\{\{ github\.event\.merge_group\.head_sha \}\}/)
  assert.match(step, /bash scripts\/ci\/classify-changed-files\.sh/)
  const classifier = fs.readFileSync(classifierPath, 'utf8')
  assert.match(classifier, /case "\$\{EVENT_NAME\}" in[\s\S]*merge_group\)/)
  assert.match(classifier, /bash "\$\{SCRIPT_DIR\}\/validate-merge-group-commits\.sh"/)
  const helper = fs.readFileSync(mergeGroupValidatorPath, 'utf8')
  assert.match(helper, /FETCH_TIMEOUT_SECONDS="\$\{FETCH_TIMEOUT_SECONDS:-120\}"/)
  assert.match(helper, /\^\(\[1-9\]\|\[1-9\]\[0-9\]\|1\[01\]\[0-9\]\|120\)\$/)
  assert.doesNotMatch(helper, /\(\(\s*FETCH_TIMEOUT_SECONDS/,
    'timeout input must be range-checked without shell arithmetic')
  assert.match(helper, /timeout --signal=TERM --kill-after=10s/)
  assert.match(helper, /git merge-base --is-ancestor "\$\{BASE_SHA\}" "\$\{HEAD_SHA\}"/)
})

test('actual merge-group shell validator handles local Git histories and failures', async t => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quizforge-merge-group-'))
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }))

  const runGit = (cwd, args, { allowFailure = false } = {}) => {
    const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
    if (!allowFailure && result.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr}`)
    }
    return result
  }
  const gitOutput = (cwd, args) => runGit(cwd, args).stdout.trim()
  const initRepo = (repoPath, bare = false) => {
    fs.mkdirSync(repoPath, { recursive: true })
    const args = bare ? ['init', '--bare', repoPath] : ['init', '-b', 'main', repoPath]
    const result = spawnSync('git', args, { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  const commitFile = (repoPath, name, contents, message) => {
    const filePath = path.join(repoPath, name)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, contents)
    runGit(repoPath, ['add', name])
    runGit(repoPath, ['-c', 'user.name=QuizForge CI test', '-c', 'user.email=ci-test@example.invalid', 'commit', '-m', message])
    return gitOutput(repoPath, ['rev-parse', 'HEAD'])
  }
  const setupSource = (name, changedFiles = [['head.txt', 'head\n']]) => {
    const source = path.join(temporaryRoot, `${name}-source`)
    const remote = path.join(temporaryRoot, `${name}-remote.git`)
    initRepo(source)
    initRepo(remote, true)
    const baseSha = commitFile(source, 'base.txt', 'base\n', 'base')
    let headSha = baseSha
    const commitShas = []
    for (const [file, contents] of changedFiles) {
      headSha = commitFile(source, file, contents, `change ${file}`)
      commitShas.push(headSha)
    }
    runGit(source, ['remote', 'add', 'origin', remote])
    runGit(source, ['push', '-u', 'origin', 'main'])
    return { source, remote, baseSha, headSha, commitShas }
  }
  const clone = (remote, name) => {
    const destination = path.join(temporaryRoot, name)
    const result = spawnSync('git', ['clone', remote, destination], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return destination
  }
  const runValidator = (repoPath, values, remoteOverride, extraEnv = {}) => {
    if (remoteOverride) runGit(repoPath, ['remote', 'set-url', 'origin', remoteOverride])
    const helper = fs.readFileSync(path.join(repositoryRoot, 'scripts/ci/validate-merge-group-commits.sh'), 'utf8')
    return spawnSync(bashExecutable(), ['-s'], {
      cwd: repoPath,
      input: helper,
      encoding: 'utf8',
      env: { ...process.env, ...values, ...extraEnv },
    })
  }
  const baseEnvironment = (baseSha, headSha, currentSha = headSha) => ({
    MERGE_GROUP_BASE_SHA: baseSha,
    MERGE_GROUP_HEAD_SHA: headSha,
    CURRENT_SHA: currentSha,
  })

  await t.test('the workflow classifier handles relevant and unrelated changed paths from real temporary Git diffs', () => {
    const cases = [
      ['docs/only.md', 'docs\n', { backend: false, frontend: false, playwright: false, desktop_diagnostic: false, autonomy_tests: false }],
      ['.github/workflows/backend-ecr.yml', 'ecr workflow\n', { backend: true, frontend: false, playwright: false, desktop_diagnostic: false, autonomy_tests: false }],
      ['backend/api.py', 'backend\n', { backend: true, frontend: false, playwright: false, desktop_diagnostic: false, autonomy_tests: false }],
      ['frontend/src/page.tsx', 'frontend\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: false, autonomy_tests: false }],
      ['e2e/tests/quiz.spec.ts', 'e2e\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: false, autonomy_tests: false }],
      ['desktop/test/diagnose-targeted-practice.test.cjs', 'desktop\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: true, autonomy_tests: false }],
      ['desktop/scripts/diagnose-targeted-practice.cjs', 'diagnostic collector\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: true, autonomy_tests: false }],
      ['desktop/scripts/prepare-targeted-practice-model.cjs', 'model preparation\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: true, autonomy_tests: false }],
      ['desktop/test/diagnose-targeted-practice.integration.cjs', 'diagnostic integration tests\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: true, autonomy_tests: false }],
      ['desktop/test/prepare-targeted-practice-model.test.cjs', 'model preparation tests\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: true, autonomy_tests: false }],
      ['scripts/autonomy/integration-coordinator.cjs', 'autonomy\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: true, autonomy_tests: true }],
      ['scripts/autonomy/automatic-merge-policy.cjs', 'merge policy\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: true, autonomy_tests: true }],
      ['scripts/autonomy/test/automatic-merge-policy.test.cjs', 'merge policy tests\n', { backend: true, frontend: true, playwright: true, desktop_diagnostic: true, autonomy_tests: true }],
    ]
    const history = setupSource('classifier-matrix', cases.map(([file, contents]) => [file, contents]))
    for (let index = 0; index < cases.length; index += 1) {
      const [file, , expected] = cases[index]
      const result = runClassifier(history.source, {
        EVENT_NAME: 'pull_request', BASE_SHA: history.baseSha, HEAD_SHA: history.commitShas[index],
      })
      try {
        assert.equal(result.status, 0, result.stderr)
        assert.deepEqual(result.changed.slice().sort(), cases.slice(0, index + 1).map(([changed]) => changed).sort(),
          'the complete changed-file list must contain only paths changed since the base')
        const outputs = Object.fromEntries(result.outputs.trim().split(/\r?\n/).map(line => line.split('=')))
        assert.deepEqual(outputs, Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, String(value)])),
          `relevance outputs for ${file}`)
      } finally {
        result.cleanup()
      }
    }
  })

  await t.test('each automatic-merge, batch queue, and checkpoint history path independently triggers autonomy tests', async t => {
    const policyPaths = [
      'scripts/autonomy/automatic-merge-policy.cjs',
      'scripts/autonomy/test/automatic-merge-policy.test.cjs',
      'scripts/autonomy/batch-task-queue.cjs',
      'scripts/autonomy/test/batch-task-queue.test.cjs',
      'scripts/autonomy/checkpoint-history-store.cjs',
      'scripts/autonomy/test/checkpoint-history.test.cjs',
    ]
    const originalClassifier = fs.readFileSync(classifierPath, 'utf8')
    const policyRuleLine = originalClassifier.split(/\r?\n/).find(line =>
      policyPaths.every(policyPath => line.includes(policyPath)))
    assert.ok(policyRuleLine, 'classifier must contain all policy, batch queue, and checkpoint history paths in its autonomy rule')

    function removePolicyRule(classifierText, policyPath) {
      let replacements = 0
      const result = classifierText.replace(policyRuleLine, line => {
        replacements += 1
        const indent = line.match(/^\s*/)[0]
        const rule = line.trim().replace(/\)$/, '')
        const originalPaths = rule.split('|')
        const remainingPaths = originalPaths.filter(classifierPath => classifierPath !== policyPath)
        assert.equal(remainingPaths.length, originalPaths.length - 1,
          `exactly one rule for ${policyPath} must be removed`)
        return `${indent}${remainingPaths.join('|')})`
      })
      assert.equal(replacements, 1, 'only the intended classifier rule line must change')
      return result
    }

    for (const policyPath of policyPaths) {
      await t.test(`${policyPath} is classified alone and its missing rule fails`, () => {
        const history = setupSource(`classifier-${path.basename(policyPath)}`, [[policyPath, 'isolated policy change\n']])
        const env = { EVENT_NAME: 'pull_request', BASE_SHA: history.baseSha, HEAD_SHA: history.headSha }
        const expected = outputs => {
          const actual = Object.fromEntries(outputs.trim().split(/\r?\n/).map(line => line.split('=')))
          assert.equal(actual.autonomy_tests, 'true', `${policyPath} must require autonomy tests`)
        }

        const correct = runClassifier(history.source, env)
        try {
          assert.equal(correct.status, 0, correct.stderr)
          assert.deepEqual(correct.changed, [policyPath], 'the history must isolate this single changed path')
          expected(correct.outputs)
        } finally {
          correct.cleanup()
        }

        const missingRule = runClassifier(history.source, env, removePolicyRule(originalClassifier, policyPath))
        try {
          assert.equal(missingRule.status, 0, missingRule.stderr)
          assert.deepEqual(missingRule.changed, [policyPath], 'the mutation must preserve the isolated history')
          assert.throws(() => expected(missingRule.outputs), /must require autonomy tests/,
            'the corresponding positive regression assertion must fail when its classifier rule is removed')
        } finally {
          missingRule.cleanup()
        }
      })
    }
  })

  await t.test('merge-group classifier accepts valid context and rejects mismatched or unsupported events', () => {
    const history = setupSource('classifier-merge-group')
    const valid = runClassifier(history.source, {
      EVENT_NAME: 'merge_group',
      ...baseEnvironment(history.baseSha, history.headSha),
      MERGE_GROUP_BASE_SHA: history.baseSha,
      MERGE_GROUP_HEAD_SHA: history.headSha,
    })
    try {
      assert.equal(valid.status, 0, valid.stderr)
      assert.deepEqual(valid.changed, ['head.txt'])
      assert.match(valid.outputs, /^backend=false$/m)
    } finally {
      valid.cleanup()
    }

    for (const env of [
      { EVENT_NAME: 'merge_group', ...baseEnvironment(history.baseSha, history.headSha, 'd'.repeat(40)), MERGE_GROUP_BASE_SHA: history.baseSha, MERGE_GROUP_HEAD_SHA: history.headSha },
      { EVENT_NAME: 'merge_group', CURRENT_SHA: history.headSha, MERGE_GROUP_BASE_SHA: 'bad', MERGE_GROUP_HEAD_SHA: history.headSha },
      { EVENT_NAME: 'not_merge_group', CURRENT_SHA: history.headSha },
    ]) {
      const invalid = runClassifier(history.source, env)
      try {
        assert.notEqual(invalid.status, 0)
        assert.equal(invalid.outputs, '')
      } finally {
        invalid.cleanup()
      }
    }
  })

  await t.test('valid base/head verifies ancestry and emits the changed path', () => {
    const history = setupSource('valid')
    const checkout = clone(history.remote, 'valid-checkout')
    const result = runValidator(checkout, baseEnvironment(history.baseSha, history.headSha))
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.stdout.trim().split(/\r?\n/).sort(), ['head.txt'])
  })

  await t.test('missing local base is fetched and then verified', () => {
    const history = setupSource('fetchable')
    const checkout = path.join(temporaryRoot, 'fetchable-shallow')
    initRepo(checkout)
    runGit(checkout, ['remote', 'add', 'origin', pathToFileURL(history.remote).href])
    runGit(checkout, ['fetch', '--depth=1', 'origin', 'main'])
    runGit(checkout, ['checkout', '--detach', 'FETCH_HEAD'])
    assert.equal(gitOutput(checkout, ['rev-parse', '--is-shallow-repository']), 'true')
    assert.notEqual(runGit(checkout, ['cat-file', '-e', `${history.baseSha}^{commit}`], { allowFailure: true }).status, 0)

    const result = runValidator(checkout, baseEnvironment(history.baseSha, history.headSha))
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.stdout.trim().split(/\r?\n/).sort(), ['head.txt'])
    assert.equal(runGit(checkout, ['cat-file', '-e', `${history.baseSha}^{commit}`]).status, 0)
  })

  await t.test('base that cannot be fetched exits nonzero', () => {
    const history = setupSource('unavailable')
    const checkout = path.join(temporaryRoot, 'unavailable-shallow')
    const emptyRemote = path.join(temporaryRoot, 'empty-remote.git')
    initRepo(checkout)
    initRepo(emptyRemote, true)
    runGit(checkout, ['remote', 'add', 'origin', pathToFileURL(history.remote).href])
    runGit(checkout, ['fetch', '--depth=1', 'origin', 'main'])
    runGit(checkout, ['checkout', '--detach', 'FETCH_HEAD'])
    runGit(checkout, ['remote', 'set-url', 'origin', pathToFileURL(emptyRemote).href])

    const result = runValidator(checkout, baseEnvironment(history.baseSha, history.headSha))
    assert.notEqual(result.status, 0)
  })

  await t.test('stalled fetch times out and unsuccessful fetch fails without exposing remote diagnostics', async () => {
    const history = setupSource('bounded-fetch')
    const checkout = path.join(temporaryRoot, 'bounded-fetch-checkout')
    initRepo(checkout)
    runGit(checkout, ['remote', 'add', 'origin', pathToFileURL(history.remote).href])
    runGit(checkout, ['fetch', '--depth=1', 'origin', 'main'])
    runGit(checkout, ['checkout', '--detach', 'FETCH_HEAD'])
    const server = http.createServer(() => {})
    server.listen(0, '127.0.0.1')
    await new Promise((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    runGit(checkout, ['remote', 'set-url', 'origin', `http://127.0.0.1:${server.address().port}/stalled.git`])
    const timedOut = runValidator(checkout, baseEnvironment(history.baseSha, history.headSha), undefined, {
      FETCH_TIMEOUT_SECONDS: '1',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    })
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    assert.notEqual(timedOut.status, 0)
    assert.match(timedOut.stderr, /Timed out after 1s/)

    const emptyRemote = path.join(temporaryRoot, 'synthetic-only-empty.git')
    initRepo(emptyRemote, true)
    runGit(checkout, ['remote', 'set-url', 'origin', pathToFileURL(emptyRemote).href])
    const failed = runValidator(checkout, baseEnvironment(history.baseSha, history.headSha), undefined,
      { FETCH_TIMEOUT_SECONDS: '1' })
    assert.notEqual(failed.status, 0)
    assert.match(failed.stderr, /Could not fetch merge-group base history/)
    assert.doesNotMatch(failed.stderr, /synthetic-only|https?:\/\//)
  })

  await t.test('available but non-ancestor base exits nonzero', () => {
    const history = setupSource('non-ancestor')
    const unrelated = path.join(temporaryRoot, 'non-ancestor-unrelated')
    initRepo(unrelated)
    const unrelatedBaseSha = commitFile(unrelated, 'unrelated.txt', 'unrelated\n', 'unrelated root')
    const checkout = clone(history.remote, 'non-ancestor-checkout')
    // Keep the unrelated commit available locally but outside the head ancestry.
    const unrelatedRemote = path.join(temporaryRoot, 'unrelated-remote.git')
    initRepo(unrelatedRemote, true)
    runGit(unrelated, ['remote', 'add', 'origin', unrelatedRemote])
    runGit(unrelated, ['push', '-u', 'origin', 'main'])
    runGit(checkout, ['fetch', pathToFileURL(unrelatedRemote).href, 'main'])

    const result = runValidator(checkout, baseEnvironment(unrelatedBaseSha, history.headSha))
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /not an ancestor/)
  })

  await t.test('checked-out/event head mismatch exits nonzero', () => {
    const history = setupSource('head-mismatch')
    const checkout = clone(history.remote, 'head-mismatch-checkout')
    const result = runValidator(checkout, baseEnvironment(history.baseSha, history.headSha, history.baseSha))
    assert.equal(result.status, 2)
    assert.match(result.stderr, /does not match/)
  })

  await t.test('invalid, inconsistent, and unavailable SHAs fail nonzero', () => {
    const history = setupSource('invalid-shas')
    const checkout = clone(history.remote, 'invalid-shas-checkout')
    for (const values of [
      baseEnvironment('not-a-sha', history.headSha),
      baseEnvironment(history.baseSha, 'c'.repeat(39)),
      baseEnvironment(history.baseSha, history.headSha, 'd'.repeat(40)),
      baseEnvironment(history.baseSha, 'f'.repeat(40)),
    ]) {
      const result = runValidator(checkout, values)
      assert.notEqual(result.status, 0)
    }
  })

  await t.test('fetch timeout accepts only canonical decimal integers from 1 through 120 before SHA or Git validation', () => {
    const history = setupSource('fetch-timeout-bound')
    const checkout = clone(history.remote, 'fetch-timeout-bound-checkout')
    const tracePath = path.join(temporaryRoot, 'fetch-timeout-invalid-git-trace.log')
    const invalidBase = { ...baseEnvironment('not-a-sha', history.headSha) }

    for (const timeout of ['', '1', '60', '120']) {
      const accepted = runValidator(checkout, invalidBase, undefined, {
        FETCH_TIMEOUT_SECONDS: timeout,
        GIT_TRACE: tracePath,
      })
      assert.equal(accepted.status, 2, `timeout ${timeout || '<default>'} must reach SHA validation`)
      assert.match(accepted.stderr, /Merge-group base SHA must be a full lowercase 40-character commit SHA/,
        `timeout ${timeout || '<default>'} must not be rejected by the timeout guard`)
      assert.doesNotMatch(accepted.stderr, /Fetch timeout must be/)
      assert.equal(fs.existsSync(tracePath), false, `timeout ${timeout || '<default>'} must be rejected before Git commands`)
    }

    for (const timeout of ['0', '121', '-1', 'abc', '01', '0001', '+60', ' 60', '60\n', '18446744073709551616', '9'.repeat(100)]) {
      fs.rmSync(tracePath, { force: true })
      const rejected = runValidator(checkout, invalidBase, undefined, {
        FETCH_TIMEOUT_SECONDS: timeout,
        GIT_TRACE: tracePath,
      })
      assert.equal(rejected.status, 2, `timeout ${timeout} must be rejected`)
      assert.match(rejected.stderr, /Fetch timeout must be a canonical decimal integer from 1 through 120/,
        `timeout ${timeout} must fail at the timeout guard`)
      assert.doesNotMatch(rejected.stderr, /commit SHA|Could not fetch|Timed out/,
        `timeout ${timeout} must be rejected before SHA validation or fetch`)
      assert.equal(fs.existsSync(tracePath), false, `timeout ${timeout} must not start Git`)
    }
  })
})

test('gate accepts valid merge-group context and stacked pull-request targets', () => {
  for (const target of ['codex/stacked-parent', 'release/+candidate@v2', 'refs/topic', 'feature/@version', 'UPPER_case-1', '@']) {
    assert.equal(spawnSync('git', ['check-ref-format', '--branch', target]).status, 0, `${target} must be valid by Git branch rules`)
    assert.doesNotThrow(() => verifyRequiredPrGate(successfulGateInputs({ CI_TARGET_REF: target })), target)
  }
  assert.doesNotThrow(() => verifyRequiredPrGate(mergeGroupInputs()))
})

test('gate rejects invalid Git branch names while accepting refs-prefixed short names', () => {
  for (const target of ['', '-leading-dash', 'branch with spaces', 'refs//topic', 'name..part', 'trailing.', 'bad.lock', 'slash//again', 'name@{upstream}']) {
    assert.notEqual(spawnSync('git', ['check-ref-format', '--branch', target]).status, 0, `${target} must be invalid by Git branch rules`)
    assert.throws(() => verifyRequiredPrGate(successfulGateInputs({ CI_TARGET_REF: target })), undefined, JSON.stringify(target))
  }
})

test('gate rejects mismatched repository identity and malformed pull-request context', () => {
  for (const override of [
    { CI_REPOSITORY: 'QuizFromNotes/QuizForge-AI' },
    { CI_REPOSITORY: 'HamedGithubforwork/QuizForge-AI' },
    { CI_REPOSITORY: 'hamed-vasheghani/Other' },
    { CI_REPOSITORY_ID: '999999999' },
    { CI_OWNER_ID: '356387243' },
    { CI_PR_BASE_REPOSITORY_ID: '999999999' },
    { CI_PR_NUMBER: '' },
    { CI_REF: 'refs/pull/43/merge' },
    { CI_TARGET_REF: '' },
    { CI_TARGET_REF: 'branch with spaces' },
    { CI_PR_BASE_SHA: 'b'.repeat(39) },
    { CI_PR_HEAD_SHA: '' },
    { CI_SHA: 'not-a-sha' },
    { CI_EVENT_NAME: 'workflow_dispatch' },
  ]) assert.throws(() => verifyRequiredPrGate(successfulGateInputs(override)), undefined, JSON.stringify(override))
})

test('gate rejects malformed or inconsistent merge-group target, ref, and SHA data', () => {
  for (const override of [
    { CI_TARGET_REF: 'refs/heads/release' },
    { CI_TARGET_REF: 'main' },
    { CI_REF: 'refs/heads/main' },
    { CI_GROUP_HEAD_REF: 'refs/heads/gh-readonly-queue/release/pr-42-id' },
    { CI_GROUP_HEAD_REF: '' },
    { CI_GROUP_BASE_SHA: 'invalid' },
    { CI_GROUP_BASE_SHA: '' },
    { CI_GROUP_HEAD_SHA: 'c'.repeat(39) },
    { CI_GROUP_HEAD_SHA: '' },
    { CI_SHA: 'd'.repeat(40) },
  ]) assert.throws(() => verifyRequiredPrGate(mergeGroupInputs(override)), undefined, JSON.stringify(override))
})

test('gate validates main push after SHA and rejects stale or mismatched revisions', () => {
  const sha = 'e'.repeat(40)
  const common = {
    CI_EVENT_NAME: 'push', CI_REF: 'refs/heads/main', CI_SHA: sha, CI_AFTER_SHA: sha,
    CI_PR_NUMBER: '', CI_PR_BASE_REPOSITORY_ID: '', CI_PR_BASE_SHA: '', CI_PR_HEAD_SHA: '', CI_TARGET_REF: '',
  }
  assert.doesNotThrow(() => verifyRequiredPrGate(successfulGateInputs(common)))
  assert.throws(() => verifyRequiredPrGate(successfulGateInputs({ ...common, CI_AFTER_SHA: 'f'.repeat(40) })), /does not match/)
  assert.throws(() => verifyRequiredPrGate(successfulGateInputs({ ...common, CI_REF: 'refs/heads/feature' })), /restricted/)
})

test('merge-group Required PR gate rejects skipped relevant tests and policy checks', () => {
  assert.throws(() => verifyRequiredPrGate(mergeGroupInputs({
    BACKEND_RESULT: 'skipped', BACKEND_REQUIRED: 'true',
  })))
  assert.throws(() => verifyRequiredPrGate(mergeGroupInputs({
    WORKFLOW_POLICY_RESULT: 'skipped',
  })), /must run and pass/)
})

// Documentation-only PRs can skip the autonomy job. Run the same safeguards here.
test('Coordinator instructions link all workflow guides', verifyGuideIndex)
test('standing policy and history rules remain scoped', verifyAuthorityRules)
test('standing policy checks reject retroactive authority', verifyAuthorityRegressions)
test('manual approval, concurrency and mandatory PR reviews remain enforced', verifyManualRules)

test('automatic merge starts disabled and excludes the agent policy files', () => {
  const { defaultPolicy, evaluateCandidate, hasProtectedPath } = require('../autonomy/automatic-merge-policy.cjs')
  assert.deepEqual(evaluateCandidate({ policy: defaultPolicy() }), { eligible: false, reason: 'policy_disabled' })
  assert.equal(hasProtectedPath(['docs/usage.md']), false)
  for (const file of ['AGENTS.md', 'docs/autonomy/agents/merging.md']) {
    assert.equal(hasProtectedPath(['docs/usage.md', file]), true)
  }
})

test('Coordinator requires event filters and a completed run associated with the current PR', () => {
  const publication = readGuide('publication')
  const requirements = {
    triggers: 'event, activity types, branch filters, path filters, label filters',
    gate: 'completed GitHub Actions run, intended PR, current head SHA, current check context',
  }
  verifyPolicy(publication, requirements)
  assert.throws(() => verifyPolicy(changeRule(publication, 'gate', 'any run'), requirements), /Invalid policy: gate/)
  assert.throws(() => verifyPolicy(changeRule(publication, 'triggers', 'event'), requirements), /Invalid policy: triggers/)
})

test('CI assessors require actual event and check evidence', () => {
  const policies = [
    ['.codex/agents/reviewer.toml', /actual completed Actions run/i, /activity types/i, /merge context/i],
    ['.codex/agents/qa.toml', /actual completed Actions run/i, /base-branch\/path\/label filters/i, /Required PR gate association/i],
    ['.codex/agents/release-reliability-engineer.toml', /actual Actions run/i, /event and activity types/i, /downstream/i],
    ['.codex/agents/merge-manager.toml', /actual completed Required PR gate/i, /event\/activity types/i, /present base/i],
  ]

  for (const [relativePath, ...requirements] of policies) {
    const contents = fs.readFileSync(path.join(repositoryRoot, relativePath), 'utf8')
    for (const requirement of requirements) {
      assert.match(contents, requirement, `${relativePath} must include ${requirement}`)
    }
  }
})

test('Merge Manager requires fresh authenticated evidence when classic protection API is inaccessible', () => {
  const contents = fs.readFileSync(path.join(repositoryRoot, '.codex/agents/merge-manager.toml'), 'utf8')
  assert.match(contents, /user explicitly approves merging THIS specific repository and PR number/i)
  assert.match(contents, /Record the approved PR\/head SHA/i)
  assert.match(contents, /if the head, target branch, or relevant protection requirements change, require fresh explicit approval/i)
  assert.match(contents, /all effective branch protections and rulesets respected/i)
  assert.match(contents, /Never use admin\/bypass privileges/i)
  for (const requirement of [
    /classic branch protection/i,
    /returns 403/i,
    /active rulesets/i,
    /authenticated repository owner or administrator/i,
    /current conversation/i,
    /verified role/i,
    /prior 7 calendar days/i,
    /GitHub Settings → Branches/i,
    /inspection date/i,
    /exact repository and branch/i,
    /confirm the inspected settings remain unchanged/i,
    /screenshot alone/i,
    /stale evidence/i,
    /conflicts? with live rulesets/i,
    /UNVERIFIED and STOP/i,
    /never bypasses or relaxes protections/i,
    /direct read-only `gh api` procedure/,
    /not cryptographic account pinning/,
    /does not authenticate evidence to repository code/,
    /HTTP 403 is permission denied unless response headers\/message identify a primary or secondary rate limit/,
    /past observations are not permanent facts/i,
    /`trusted_live_verification_unavailable` result remains a hard stop/,
  ]) {
    assert.match(contents, requirement, `Merge Manager must include ${requirement}`)
  }
})

test('supervised manual gh api procedure is time-scoped and separate from automatic eligibility', () => {
  const runbook = fs.readFileSync(path.join(repositoryRoot, 'docs/autonomy/supervised-merge.md'), 'utf8')
  assert.match(runbook, /Authenticated manual protection preflight/)
  assert.match(runbook, /C:\\Program Files\\GitHub CLI\\gh\.exe/)
  assert.match(runbook, /Get-AuthenticodeSignature/)
  assert.match(runbook, /& \$gh auth status --hostname github\.com/)
  assert.match(runbook, /& \$gh api user --jq \.login/)
  assert.match(runbook, /permissions\.admin/)
  assert.match(runbook, /api --paginate --slurp repos\/HamedGithubforwork\/QuizForge-AI\/rules\/branches\/main/)
  assert.match(runbook, /effective = @\(\$effectivePages \| ForEach-Object/)
  assert.match(runbook, /rulesets\/\$id/)
  assert.match(runbook, /A classic-protection 200[\s\S]*alongside effective rules and ruleset details/)
  assert.match(runbook, /A 403 is permission\s+denied unless GitHub's response headers\/message reliably identify a primary or\s+secondary rate limit/)
  assert.match(runbook, /repeat `& \$gh auth status[\s\S]*repository permission read/)
  assert.match(runbook, /not cryptographic proof/)
  assert.match(runbook, /Do not reuse cached output/)
  assert.match(runbook, /Never pass CLI output, credentials, or checkpoint copies into the automatic/)
  assert.match(runbook, /`trusted_live_verification_unavailable` result remains a\s+hard stop/)
  assert.doesNotMatch(runbook, /github-manual-preflight\.cjs/)
  assert.doesNotMatch(runbook, /snapshotSha256/)
  assert.equal(fs.existsSync(path.join(repositoryRoot, 'scripts/autonomy/github-manual-preflight.cjs')), false)
  assert.equal(fs.existsSync(path.join(repositoryRoot, 'scripts/autonomy/test/github-manual-preflight.test.cjs')), false)
})
