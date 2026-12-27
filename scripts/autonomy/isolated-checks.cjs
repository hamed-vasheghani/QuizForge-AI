'use strict'

const child = require('node:child_process')
const fs = require('node:fs')

// Docker Official Image node:22.23.3-alpine3.23, multi-platform index.
const image = 'node@sha256:6868d4695b947ee120bffaa463fecd68cde370d7bfec92955e7c8ac576b4f475'
const supportedPaths = Object.freeze(['currentQuizPractice', 'masteryAnalytics', 'weakAreaAnalytics']
  .map(name => 'frontend/src/lib/' + name + '.ts'))

function git(...args) {
  const result = child.spawnSync('git', args, {
    timeout: 5000, maxBuffer: 100000, killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  })
  if (result.error || result.status !== 0) throw new Error('Isolated check needs local Git objects')
  return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(result.stdout)
}

function inputs(sha, files) {
  const paths = Object.keys(files)
  if (!paths.length || paths.some(name => !supportedPaths.includes(name))) throw new Error('Unsupported test scope')
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha) || git('cat-file', '-t', sha).trim() !== 'commit') {
    throw new Error('Expected an exact commit')
  }
  const suites = paths.map(name => name.replace(/\.ts$/, '.test.ts'))
  const sources = {}
  for (const name of [...paths, ...suites, 'frontend/package.json']) {
    const entry = git('ls-tree', '--full-tree', sha, '--', name)
    if (!/^100(?:644|755) blob [a-f0-9]{40}\t/.test(entry) || !entry.endsWith('\t' + name + '\n')) {
      throw new Error('Expected a tracked regular file')
    }
    const source = paths.includes(name) ? files[name] : git('cat-file', 'blob', sha + ':' + name)
    if (typeof source !== 'string' || !source.isWellFormed() || source.includes('\0') ||
        !source.trim() || Buffer.byteLength(source) > 100000) throw new Error('Invalid test input')
    sources[name] = source
  }
  return { sources, suites }
}

// PID 1 runs only this fixed supervisor. Keep each suite in a separate process
// with no write or subprocess permission. Raw output stays in Docker.
// Even a complete TAP stream is advisory. A candidate shares its test
// process and cannot attest to its own correctness or authorize publication.
const supervisor = String.raw`
const fs = require('node:fs')
const deadline = setTimeout(() => process.exit(2), 5000)
let input = ''
process.stdin.setEncoding('utf8').on('data', part => { input += part }).on('end', () => {
  clearTimeout(deadline)
  const { sources, suites } = JSON.parse(input)
  fs.mkdirSync('frontend/src/lib', { recursive: true })
  for (const [name, text] of Object.entries(sources)) fs.writeFileSync(name, text, { flag: 'wx' })
  let outcome = 'passed'
  for (const suite of suites) {
    const run = require('node:child_process').spawnSync(process.execPath, [
      '--permission', '--allow-fs-read=.', '--experimental-strip-types',
      '--test', '--experimental-test-isolation=none', '--test-reporter=tap', suite,
    ], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 128000 })
    if (run.error || ![0, 1].includes(run.status)) process.exit(2)
    const preamble = {
      'frontend/src/lib/masteryAnalytics.test.ts': 'Advanced mastery analytics tests passed.\n',
      'frontend/src/lib/weakAreaAnalytics.test.ts': 'Weak-area analytics tests passed.\n',
    }[suite]
    const tap = preamble && run.stdout.startsWith(preamble) ? run.stdout.slice(preamble.length) : run.stdout
    const summary = /\n1\.\.([1-9]\d*)\n# tests \1\n# suites 0\n# pass \1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms [\d.]+\n?$/.exec(tap)
    if (run.status !== 0 || !tap.startsWith('TAP version 13\n') || !summary ||
        /^not ok |^Bail out!/m.test(tap) || (tap.match(/^ok \d+ - /gm) || []).length !== Number(summary[1])) {
      outcome = 'failed'
      break
    }
  }
  process.stdout.write(outcome)
})
`

function socket() {
  const uid = process.getuid?.()
  if (!uid) throw new Error('Use an unprivileged Linux worker')
  const dir = '/run/user/' + uid
  const socket = dir + '/docker.sock'
  const parent = fs.lstatSync(dir)
  const entry = fs.lstatSync(socket)
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) ||
      !entry.isSocket() || entry.uid !== uid) throw new Error('Invalid rootless Docker socket')
  return socket
}

async function checkCandidate(sha, files) {
  return runSuites(sha, files, socket)
}

// Only the fixed CI smoke fixture may use the hosted runner's Docker socket.
// Never pass candidate data from a worker or the publication CLI here.
async function smoke(broken = false) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.QUIZFORGE_ISOLATION_SMOKE !== '1') {
    throw new Error('Only available in hosted smoke tests')
  }
  const sha = git('rev-parse', 'HEAD').trim()
  const files = Object.fromEntries(supportedPaths.map(path => [path, git('cat-file', 'blob', sha + ':' + path)]))
  if (broken) {
    const path = 'frontend/src/lib/masteryAnalytics.ts'
    const source = files[path].replace("return 'Mastered'", "return 'Needs Work'")
    if (source === files[path]) throw new Error('Stale smoke fixture')
    return runSuites(sha, { [path]: source }, () => '/var/run/docker.sock')
  }
  return runSuites(sha, files, () => '/var/run/docker.sock')
}

async function runSuites(sha, files, endpoint) {
  const payload = inputs(sha, files)
  const run = child.spawnSync('docker', [
    '--config=/dev/null', '--host=unix://' + endpoint(), 'run', '--rm', '--pull=never', '--interactive', '--network=none',
    '--read-only', '--ipc=none', '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--memory=256m', '--memory-swap=256m', '--cpus=1', '--pids-limit=32', '--log-driver=none',
    '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=8m,mode=1777', '--workdir=/tmp',
    '--entrypoint=/usr/local/bin/node', image, '-e', supervisor,
  ], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 25000, killSignal: 'SIGKILL', maxBuffer: 8192,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  })
  if (run.error || run.status !== 0 || !['passed', 'failed'].includes(run.stdout)) {
    throw new Error('Isolated tests unavailable or exceeded limits. Check Docker and the preloaded Node image.')
  }
  return { passed: run.stdout === 'passed', suites: payload.suites }
}

if (require.main === module && process.argv[2] === '--help') {
  console.log('Preload in a dedicated rootless Docker account: docker pull ' + image)
}
module.exports = { checkCandidate, supportedPaths, smoke }
