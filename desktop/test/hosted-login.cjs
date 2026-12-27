'use strict'
// Signed-out acceptance only: no account, password, token exchange or model call.
const assert = require('node:assert/strict')
const { app, BrowserWindow, session } = require('electron')
const { APP_ORIGIN, AUTH_ORIGIN, windowOptions } = require('../src/policy.cjs')
const { guardContents } = require('../src/guards.cjs')
const { hostedFormRequest } = require('./hosted-login-request.cjs')

app.enableSandbox()
let stage = 'starting'
const timeout = setTimeout(() => {
  console.error(`Hosted sign-in acceptance timed out at ${stage}`)
  app.exit(1)
}, 60000)

async function waitFor(check, label) {
  stage = label
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`Hosted sign-in acceptance failed at ${label}`)
}

async function verifyForms(window, browserSession) {
  // Block renderer navigations, including Google's provider selection, before any visit.
  let capture = false
  const attempts = []
  let request
  window.webContents.on('will-navigate', event => {
    event.preventDefault()
    if (capture) attempts.push(event.url)
  })
  browserSession.webRequest.onBeforeRequest((details, callback) => {
    if (details.method !== 'GET' || details.resourceType === 'subFrame') return callback({ cancel: true })
    if (details.resourceType !== 'mainFrame') return callback({ cancel: false })
    const url = new URL(details.url)
    const login = url.origin === AUTH_ORIGIN && url.pathname === '/login' &&
      !url.searchParams.has('identity_provider') && !url.searchParams.has('client_secret')
    callback({ cancel: request ? details.url !== request && !login : details.url !== APP_ORIGIN + '/' })
  })
  const execute = script => window.webContents.executeJavaScript(script)
  const sandboxed = "typeof require === 'undefined' && typeof process === 'undefined'"
  async function clickOption(label) {
    const button = `document.querySelector('button[aria-label="${label}"]:not(:disabled)')`
    await waitFor(() => execute(`Boolean(${button})`), label)
    assert.equal(window.webContents.getURL(), APP_ORIGIN + '/')
    await execute(`${button}.click()`)
  }
  stage = 'loading application'
  await window.loadURL(APP_ORIGIN)
  await clickOption('Continue with email')
  await waitFor(() => execute(`
    Boolean(document.querySelector('form input[type="email"]')) &&
    Boolean(document.querySelector('form input[type="password"]')) && ${sandboxed}
  `), 'sandboxed email sign-in form')
  assert.equal(window.webContents.getURL(), APP_ORIGIN + '/')
  await execute(`Array.from(document.querySelectorAll('button[type="button"]:not(:disabled)'))
    .find(button => button.textContent.trim() === 'Back to sign in options').click()`)
  capture = true
  await clickOption('Continue with Google')
  await waitFor(() => attempts.length > 0, 'intercepted authorization request')
  capture = false
  stage = 'authorization request validation'
  assert.equal(attempts.length, 1)
  request = hostedFormRequest(attempts[0])
  stage = 'loading Cognito form without provider selection'
  await window.loadURL(request)
  await waitFor(async () => {
    const url = new URL(window.webContents.getURL())
    if (url.origin !== AUTH_ORIGIN || url.pathname !== '/login' || window.webContents.isLoading()) return false
    return execute(`
      Boolean(document.querySelector('input[type="password"]')) &&
      Boolean(document.querySelector('input[name="username"], input[type="email"]')) && ${sandboxed}
    `)
  }, 'sandboxed Cognito login form')
}

app.whenReady().then(async () => {
  const options = windowOptions()
  options.webPreferences.partition = 'qfn-hosted-login-acceptance'
  const browserSession = session.fromPartition(options.webPreferences.partition)
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  browserSession.setPermissionCheckHandler(() => false)
  browserSession.on('will-download', event => event.preventDefault())
  const window = new BrowserWindow(options)
  guardContents(window.webContents)
  try {
    await verifyForms(window, browserSession)
  } finally {
    await browserSession.clearStorageData()
    window.destroy()
  }
  clearTimeout(timeout)
  console.log('Live signed-out desktop sign-in passed: S256 PKCE and expected Cognito form; no credentials entered.')
  app.exit(0)
}).catch(() => {
  // Do not log provider URLs, query strings, stack traces or page content.
  console.error(`Hosted sign-in acceptance failed at ${stage}`)
  clearTimeout(timeout)
  app.exit(1)
})
