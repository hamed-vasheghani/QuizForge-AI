'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { check } = require('../candidate-checks.cjs')

const empty = { includes: [], excludes: [] }

test('parses Python, CommonJS, ESM and TypeScript without executing candidate code', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const marker = path.join(dir, 'executed')
  const file = JSON.stringify(marker)
  for (const [ext, source] of [
    ['py', `open(${file}, 'w').close()`],
    ['cjs', `require('node:fs').writeFileSync(${file}, '')`],
    ['js', `import fs from 'node:fs'; fs.writeFileSync(${file}, '')`],
    ['mjs', `import fs from 'node:fs'; fs.writeFileSync(${file}, '')`],
    ['ts', `import fs from 'node:fs'; const file: string = ${file}; fs.writeFileSync(file, '')`],
  ]) {
    assert.equal(check('test.' + ext, source, empty), null)
    assert.equal(fs.existsSync(marker), false)
  }
})

test('syntax failures are recoverable and never disclose source text', () => {
  for (const [ext, source] of [
    ['py', 'def SECRET(:'], ['js', 'const SECRET = ;'], ['mjs', 'const SECRET = ;'],
    ['cjs', 'export const SECRET = true'], ['ts', 'interface SECRET { key: }'],
  ]) {
    const message = check('test.' + ext, source, empty)
    assert.match(message, /syntax error/i)
    assert.doesNotMatch(message, /SECRET/)
  }
  assert.throws(() => check('test.sh', 'echo x', empty), /Unsupported/)
})

test('checks literal acceptance rules against original UTF-8 text, including type annotations', () => {
  const source = 'const name: string = "Café.*"'
  const valid = { includes: [': string', 'Café.*'], excludes: ['Cafe'] }
  assert.equal(check('file.ts', source, valid), null)
  assert.match(check('file.ts', source, { ...valid, includes: ['Café.+'] }), /includes\[0\]/)
  assert.match(check('file.ts', source, { ...valid, excludes: ['Café'] }), /excludes\[0\]/)
  assert.match(check('file.ts', '\ud800', empty), /UTF-8/)
})
