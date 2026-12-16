/**
 * Unit tests for lib/account.js: the official `/me` payload is reduced to an
 * allowlist and the account email/user id never survives normalization.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ACCOUNT_URL, OFFICIAL_URLS } from '../../lib/constants.js'
import { fetchAccount, modelAccessOf, normalizeAccount } from '../../lib/account.js'
import { OfficialRequestError } from '../../lib/fetch.js'

/**
 * @param {unknown} payload - JSON payload.
 * @param {number} [status] - HTTP status.
 * @returns {Response} fake response.
 */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const PAYLOAD = {
  workspace: { id: 'org_123', name: 'Personal' },
  credential: {
    kind: 'personal_key',
    user: { id: 'user_123', email: 'someone@example.com' },
    key_id: 'sk_secret_id',
    key_prefix: 'oc_sk_23def9a228d4',
    expires_at: '2026-12-14T06:41:50.000Z',
  },
  effective_role: 'owner',
  permissions: 'read',
  scopes: ['models:read', 'usage:read', 'models:read'],
}

test('normalizeAccount keeps only the allowlisted fields', () => {
  const account = normalizeAccount(PAYLOAD)
  assert.deepEqual(account, {
    workspaceName: 'Personal',
    expiresAt: '2026-12-14T06:41:50.000Z',
    permissions: 'read',
    scopes: ['models:read', 'usage:read'],
  })
  const text = JSON.stringify(account)
  assert.equal(text.includes('someone@example.com'), false)
  assert.equal(text.includes('user_123'), false)
  assert.equal(text.includes('sk_secret_id'), false)
  assert.equal(text.includes('oc_sk_'), false)
  assert.equal('keyPrefix' in account, false)
})

test('normalizeAccount rejects a non-object payload', () => {
  for (const value of [null, [], 'x', 42]) {
    assert.throws(() => normalizeAccount(value), (error) => (
      error instanceof OfficialRequestError && error.code === 'invalid-response'
    ))
  }
})

test('normalizeAccount degrades malformed fields to null', () => {
  const account = normalizeAccount({
    workspace: { name: '\u0000  ' + 'w'.repeat(120) },
    credential: { key_prefix: 'oc_sk_should_be_dropped', expires_at: 'not-a-date' },
    permissions: 42,
    scopes: ['bad scope', 7, 'ok:read'],
  })
  assert.equal(account.workspaceName.length, 80)
  assert.equal(account.expiresAt, null)
  assert.equal(account.permissions, null)
  assert.deepEqual(account.scopes, ['ok:read'])
  assert.equal(JSON.stringify(account).includes('oc_sk_'), false)
})

test('modelAccessOf distinguishes read-only, models-request and unknown keys', () => {
  assert.equal(modelAccessOf({ permissions: 'read', scopes: ['models:read'] }), false)
  assert.equal(modelAccessOf({ permissions: 'restricted', scopes: ['models:read', 'models:request'] }), true)
  assert.equal(modelAccessOf({ permissions: 'restricted', scopes: ['models:read'] }), false)
  assert.equal(modelAccessOf({ permissions: 'restricted', scopes: [] }), null)
  assert.equal(modelAccessOf({ permissions: 'all', scopes: [] }), true)
  assert.equal(modelAccessOf({ permissions: 'future', scopes: [] }), null)
  assert.equal(modelAccessOf({ permissions: 'future', scopes: ['models:request'] }), true)
  assert.equal(modelAccessOf(null), null)
})

test('fetchAccount calls the official allowlisted URL with the bearer token', async () => {
  const seen = []
  const account = await fetchAccount({
    token: 'oc_sk_test',
    fetchImpl: (url, init) => {
      seen.push({ url, init })
      return jsonResponse(PAYLOAD)
    },
    now: () => new Date('2026-12-13T10:00:00.000Z'),
  })
  assert.equal(seen[0].url, ACCOUNT_URL)
  assert.equal(seen[0].url, OFFICIAL_URLS.account)
  assert.equal(seen[0].init.headers.authorization, 'Bearer oc_sk_test')
  assert.equal(seen[0].init.redirect, 'error')
  assert.equal(account.fetchedAt, '2026-12-13T10:00:00.000Z')
  assert.equal('keyPrefix' in account, false)
})

test('fetchAccount surfaces an invalid key and refuses an empty token', async () => {
  await assert.rejects(
    fetchAccount({ token: 'oc_sk_bad', fetchImpl: () => jsonResponse({ error: 'nope' }, 401) }),
    (error) => error instanceof OfficialRequestError && error.code === 'key-invalid',
  )
  await assert.rejects(
    fetchAccount({ token: '  ', fetchImpl: () => jsonResponse(PAYLOAD) }),
    (error) => error instanceof OfficialRequestError && error.code === 'not-configured',
  )
})
