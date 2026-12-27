'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const child = require('node:child_process')
const fs = require('node:fs')
const { checkCandidate, supportedPaths, smoke } = require('../isolated-checks.cjs')

const git = (...args) => child.execFileSync('git', args, { encoding: 'utf8' })
const sha = git('rev-parse', 'HEAD').trim()
const committed = name => git('cat-file', 'blob', sha + ':' + name)
const files = Object.fromEntries(supportedPaths.map(name => [name, "throw Error('PRIVATE')"]))
const suites = supportedPaths.map(name => name.replace(/\.ts$/, '.test.ts'))
const spawn = child.spawnSync

function docker(t, run) {
  t.mock.method(process, 'getuid', () => 1000)
  const stat = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (name, ...args) => {
    if (name === '/run/user/1000') return { isDirectory: () => true, mode: 0o700, uid: 1000 }
    if (name === '/run/user/1000/docker.sock') return { isSocket: () => true, uid: 1000 }
    return stat(name, ...args)
  })
  t.mock.method(child, 'spawnSync', (binary, args, options) => {
    if (binary === 'git') return spawn(binary, args, options)
    assert.equal(binary, 'docker')
    return run(args, options)
  })
}

test('only committed suites and allowlisted sources reach a capped, offline, unprivileged container', async t => {
  docker(t, (args, options) => {
    assert.equal(options.shell, undefined)
    assert.deepEqual(Object.keys(options.env).sort(), ['PATH', 'SystemRoot'])
    assert.ok(options.timeout > 0 && options.timeout <= 25000)
    assert.deepEqual(args.slice(0, 3), ['--config=/dev/null', '--host=unix:///run/user/1000/docker.sock', 'run'])
    for (const flag of ['--rm', '--pull=never', '--network=none', '--read-only', '--user=65534:65534',
      '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=32', '--memory=256m',
      '--memory-swap=256m', '--cpus=1', '--log-driver=none', '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=8m,mode=1777']) {
      assert.ok(args.includes(flag), flag)
    }
    assert.match(args.at(-3), /^node@sha256:[a-f0-9]{64}$/)
    assert.doesNotMatch(args.join(' '), /PRIVATE|--mount|--volume|--env|--privileged/)
    const expected = [...suites, 'frontend/package.json'].map(name => [name, committed(name)])
    assert.deepEqual(JSON.parse(options.input), { suites, sources: { ...files, ...Object.fromEntries(expected) } })
    return { status: 0, stdout: 'passed' }
  })
  assert.deepEqual(await checkCandidate(sha, files), { passed: true, suites })
})

// Exercise the exact node -e program. Neither filesystem writes nor candidate
// execution are allowed on the host, so replace both inside the test process.
test('Docker supervisor requires completed passing suites and keeps their output private', async t => {
  let result
  docker(t, (args, options) => {
    const stub = `
      const fsStub = require('node:fs')
      fsStub.mkdirSync = fsStub.writeFileSync = () => {}
      require('node:child_process').spawnSync = (node, flags, limits) => {
        if (node !== process.execPath || !flags.includes('--test') || !flags.includes('--permission') ||
            !flags.at(-1).endsWith('.test.ts') || limits.timeout !== 5000) process.exit(3)
        return JSON.parse(process.env.RESULT)
      }
    `
    assert.equal(args.at(-2), '-e')
    return spawn(process.execPath, ['--permission', '-e', stub + args.at(-1)], {
      ...options, env: { ...options.env, RESULT: JSON.stringify(result) },
    })
  })
  const tap = 'TAP version 13\nok 1 - case\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 11.2\n'
  for (const [status, stdout, passed] of [
    [0, tap, true], [1, tap, false], [0, tap.replace('skipped 0', 'skipped 1'), false],
    [0, tap.replace('ok 1', 'not ok 1'), false], [0, '# pass 2\n# fail 0\n', false],
    [0, 'PRIVATE', false], [0, '# pass 0\n# fail 0\n', false], [1, 'PRIVATE', false],
  ]) {
    result = { status, stdout }
    assert.deepEqual(await checkCandidate(sha, files), { passed, suites })
  }
  for (const [i, line] of [[1, 'Advanced mastery analytics tests passed.'], [2, 'Weak-area analytics tests passed.']]) {
    result = { status: 0, stdout: line + '\n' + tap }
    assert.equal((await checkCandidate(sha, { [supportedPaths[i]]: files[supportedPaths[i]] })).passed, true)
    assert.equal((await checkCandidate(sha, files)).passed, false)
  }
  result = { error: { code: 'ETIMEDOUT' }, status: null }
  await assert.rejects(checkCandidate(sha, files), /Isolated tests unavailable/)
})

test('unsupported scope, invalid source and non-commit references never start Docker', async t => {
  docker(t, () => assert.fail('unexpected container'))
  for (const invalid of [{}, { ...files, [suites[0]]: 'tamper' }, { '../escape.ts': 'x' },
    { 'frontend/package.json': 'x' }, { [supportedPaths[0]]: '\0' }, { [supportedPaths[0]]: 'x'.repeat(100001) }]) {
    await assert.rejects(checkCandidate(sha, invalid), /Unsupported test scope|Invalid test input/)
  }
  for (const ref of ['HEAD', '--help', git('rev-parse', 'HEAD^{tree}').trim()]) {
    await assert.rejects(checkCandidate(ref, files), /exact commit/)
  }
})

test('a symlink in place of the committed suite is rejected before any test execution', async t => {
  t.mock.method(child, 'spawnSync', (binary, args, options) => {
    assert.equal(binary, 'git')
    const result = spawn(binary, args, options)
    if (args[0] === 'ls-tree' && args.at(-1) === suites[0]) result.stdout.write('120000')
    return result
  })
  await assert.rejects(checkCandidate(sha, files), /tracked regular file/)
})

test('missing runtime, image, timeouts and malformed reports block testing without fallback', async t => {
  let result
  docker(t, () => result)
  for (result of [{ error: { code: 'ENOENT' } }, { status: 125, stderr: 'PRIVATE' },
    { status: null, signal: 'SIGKILL' }, { status: 0, stdout: '' }, { status: 0, stdout: 'passed PRIVATE' }]) {
    await assert.rejects(checkCandidate(sha, files), /^Error: Isolated tests unavailable.*image\.$/)
  }
})

test('preloaded Docker image passes the committed suites and detects a wrong mastery label',
  { skip: process.env.QUIZFORGE_ISOLATION_SMOKE !== '1' }, async () => {
    assert.deepEqual(await smoke(), { passed: true, suites })
    assert.equal((await smoke(true)).passed, false)
  })

test('root workers and an untrusted socket cannot select a privileged daemon', async t => {
  t.mock.method(process, 'getuid', () => 0)
  await assert.rejects(checkCandidate(sha, files), /unprivileged/)
  process.getuid.mock.mockImplementation(() => 1000)
  t.mock.method(fs, 'lstatSync', () => ({ isDirectory: () => true, mode: 0o700, uid: 0 }))
  await assert.rejects(checkCandidate(sha, files), /rootless Docker/)
})
