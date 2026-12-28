'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { APP_ORIGIN, AUTH_ORIGIN } = require('../src/policy.cjs')
const { hostedFormRequest } = require('./hosted-login-request.cjs')

const endpoint = AUTH_ORIGIN + '/oauth2/authorize'
const params = new URLSearchParams({
  client_id: 'fixture', response_type: 'code', redirect_uri: APP_ORIGIN + '/auth/callback',
  scope: 'openid email aws.cognito.signin.user.admin', identity_provider: 'Google',
  nonce: '12345678-1234-4321-abcd-123456789012', state: 'a'.repeat(32),
  code_challenge_method: 'S256', code_challenge: 'x'.repeat(43),
})

test('Cognito smoke retains the PKCE transaction and removes only the Google selection', () => {
  const request = new URL(hostedFormRequest(endpoint + '?' + params))
  assert.equal(request.origin + request.pathname, endpoint)
  const expected = new URLSearchParams(params)
  expected.delete('identity_provider')
  assert.deepEqual([...request.searchParams].sort(), [...expected].sort())
})

test('Cognito smoke rejects ambiguous or unreviewed sign-in requests', () => {
  for (const base of [APP_ORIGIN + '/oauth2/authorize', AUTH_ORIGIN + '/login',
    endpoint.replace('https://', 'https://user@')]) {
    assert.throws(() => hostedFormRequest(base + '?' + params))
  }
  for (const suffix of ['#fragment', '&client_secret=test', '&login_hint=test']) {
    assert.throws(() => hostedFormRequest(endpoint + '?' + params + suffix))
  }
  for (const key of params.keys()) {
    const changed = new URLSearchParams(params)
    changed.append(key, params.get(key))
    assert.throws(() => hostedFormRequest(endpoint + '?' + changed))
    changed.set(key, '!')
    assert.throws(() => hostedFormRequest(endpoint + '?' + changed))
    changed.delete(key)
    assert.throws(() => hostedFormRequest(endpoint + '?' + changed))
  }
})
