'use strict'

const { spawnSync } = require('node:child_process')
const { extname } = require('node:path')

// Parsers receive candidate text on stdin only. They never import or execute it.
const python = `import sys
try:
    compile(sys.stdin.buffer.read().decode('utf-8'), '<candidate>', 'exec')
except (SyntaxError, ValueError) as error:
    print(getattr(error, 'lineno', None) or 0)
    sys.exit(2)`

const typescript = `
const source = require('node:fs').readFileSync(0, 'utf8')
try {
  process.stdout.write(require('node:module').stripTypeScriptTypes(source, { mode: 'transform' }))
} catch (error) {
  if (error.code !== 'ERR_INVALID_TYPESCRIPT_SYNTAX') throw error
  process.exitCode = 2
}`

function parse(binary, args, input) {
  const result = spawnSync(binary, args, {
    input, encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  })
  if (result.error || result.signal) throw new Error('Candidate parser unavailable or exceeded limits')
  return result
}

function check(path, source, { includes, excludes }) {
  const ext = extname(path)
  if (!source.isWellFormed()) return 'Invalid UTF-8 text'
  if (ext === '.py') {
    const result = parse('python3', ['-I', '-S', '-c', python], source)
    if (result.status === 2 && /^\d+$/.test(result.stdout.trim())) {
      return 'Python syntax error at line ' + result.stdout.trim()
    }
    if (result.status !== 0) throw new Error('Python parser failed')
  } else {
    if (!['.ts', '.js', '.mjs', '.cjs'].includes(ext)) throw new Error('Unsupported candidate extension')
    let javascript = source
    if (ext === '.ts') {
      const result = parse(process.execPath, ['-e', typescript], source)
      if (result.status === 2) return 'TypeScript syntax error'
      if (result.status !== 0) throw new Error('TypeScript parser failed')
      javascript = result.stdout
    }
    const mode = ext === '.cjs' ? 'commonjs' : 'module'
    const result = parse(process.execPath, ['--input-type=' + mode, '--check'], javascript)
    if (result.status !== 0) {
      const location = /^\[stdin\]:(\d+)/m.exec(result.stderr)
      if (!location || !result.stderr.includes('SyntaxError:')) throw new Error('JavaScript parser failed')
      return 'JavaScript syntax error at line ' + location[1]
    }
  }

  const missing = includes.findIndex(text => !source.includes(text))
  if (missing !== -1) return `Missing required literal includes[${missing}]`
  const prohibited = excludes.findIndex(text => source.includes(text))
  if (prohibited !== -1) return `Found prohibited literal excludes[${prohibited}]`
  return null
}

module.exports = { check }
