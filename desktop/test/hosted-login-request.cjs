'use strict'
const assert = require('node:assert/strict')
const { APP_ORIGIN, AUTH_ORIGIN } = require('../src/policy.cjs')

// Validate the intercepted redirect before constructing the provider-free smoke request.
function hostedFormRequest(value) {
  const url = new URL(value)
  assert.ok(url.origin === AUTH_ORIGIN && url.pathname === '/oauth2/authorize')
  assert.ok(!url.username && !url.password && !url.hash)
  const params = url.searchParams
  const expected = {
    identity_provider: 'Google',
    response_type: 'code',
    redirect_uri: APP_ORIGIN + '/auth/callback',
    scope: 'openid email aws.cognito.signin.user.admin',
    code_challenge_method: 'S256',
    client_id: /^[a-z0-9]{1,128}$/,
    code_challenge: /^[A-Za-z0-9_-]{43}$/,
    state: /^[a-f0-9]{32}$/,
    nonce: /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  }
  const request = new URL('/oauth2/authorize', AUTH_ORIGIN)
  assert.ok(!params.has('client_secret') && params.size === Object.keys(expected).length)
  for (const [key, rule] of Object.entries(expected)) {
    const values = params.getAll(key)
    assert.ok(values.length === 1 && (typeof rule === 'string' ? values[0] === rule : rule.test(values[0])))
    if (key !== 'identity_provider') request.searchParams.set(key, values[0])
  }
  return request.href
}

module.exports = { hostedFormRequest }
