import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'

import { createTokenVerifier } from '../supabase-jwt.mjs'
import { keyServer, makeClock, makeKey, PROJECT_URL, signToken, signWithSecret, USER_ID, userClaims } from './fakes.mjs'

const MINUTE = 60_000
const key = makeKey('key-1')

function setUp({ keys = [key], ...options } = {}) {
  const clock = makeClock()
  const server = keyServer(...keys)
  const verifier = createTokenVerifier({ supabaseUrl: PROJECT_URL, fetchKeys: server.fetchKeys, now: clock.now, ...options })
  const claims = (changes) => userClaims(clock.time, changes)
  return { clock, server, verifier, claims, reasonFor: async (token) => (await verifier.verify(token)).reason }
}

test("accepts a signed-in user's token and says who it is", async () => {
  const { verifier, claims } = setUp()
  assert.deepEqual(await verifier.verify(signToken(key, claims())), { ok: true, userId: USER_ID })
  assert.equal((await verifier.verify(signToken(key, claims({ aud: ['authenticated'] })))).ok, true)
})

test('accepts RS256 keys too', async () => {
  const rsa = makeKey('rsa-1', 'RS256')
  const { verifier, claims } = setUp({ keys: [key, rsa] })
  assert.equal((await verifier.verify(signToken(rsa, claims()))).ok, true)
})

test('the project URL can have a trailing slash, a path or no https://', async () => {
  for (const supabaseUrl of [`${PROJECT_URL}/`, `${PROJECT_URL}/auth/v1`, ' example-project.supabase.co ']) {
    const { verifier, claims } = setUp({ supabaseUrl })
    assert.equal((await verifier.verify(signToken(key, claims()))).ok, true, supabaseUrl)
  }
})

test('a missing, broken or unencrypted project URL is reported, not thrown', async () => {
  for (const supabaseUrl of [undefined, '', 'https://', 'http://example-project.supabase.co']) {
    const { verifier, reasonFor, server } = setUp({ supabaseUrl })
    assert.equal(verifier.isConfigured, false)
    assert.equal(await reasonFor(signToken(key)), 'sign_in_check_not_configured')
    assert.equal(server.calls, 0)
  }
})

test('rejects expired, early and foreign tokens without fetching keys', async () => {
  const { claims, reasonFor, server, clock } = setUp()
  const seconds = clock.time / 1000
  assert.equal(await reasonFor(signToken(key, claims({ exp: seconds - 31 }))), 'token_expired')
  assert.equal(await reasonFor(signToken(key, claims({ nbf: seconds + 60 }))), 'token_not_yet_valid')
  assert.equal(await reasonFor(signToken(key, claims({ iss: 'https://other.supabase.co/auth/v1' }))), 'token_wrong_project')
  assert.equal(await reasonFor(signToken(key, claims({ exp: undefined }))), 'token_malformed')
  assert.equal(server.calls, 0)
})

test('allows 30 seconds of clock difference', async () => {
  const { verifier, claims, clock } = setUp()
  assert.equal((await verifier.verify(signToken(key, claims({ exp: clock.time / 1000 - 29 })))).ok, true)
})

test("rejects tokens that aren't a person, like the project's anon key", async () => {
  const { claims, reasonFor } = setUp()
  assert.equal(await reasonFor(signToken(key, claims({ sub: undefined }))), 'token_not_a_user')
  assert.equal(await reasonFor(signToken(key, claims({ sub: '' }))), 'token_not_a_user')
  assert.equal(await reasonFor(signToken(key, claims({ aud: 'anon' }))), 'token_not_a_user')
  assert.equal(await reasonFor(signToken(key, { iss: 'supabase', role: 'anon', exp: 9e9 })), 'token_wrong_project')
})

test('rejects forged and altered tokens', async () => {
  const { claims, reasonFor } = setUp()
  const [header, , signature] = signToken(key, claims()).split('.')
  const someoneElse = Buffer.from(JSON.stringify(claims({ sub: 'someone-else' }))).toString('base64url')
  assert.equal(await reasonFor(`${header}.${someoneElse}.${signature}`), 'token_bad_signature')
  // Signed by a stranger who copied our key's ID.
  assert.equal(await reasonFor(signToken(makeKey('key-1'), claims())), 'token_bad_signature')
  assert.equal(await reasonFor(`${signToken(key, claims()).slice(0, -4)}`), 'token_bad_signature')
})

test("a token can't choose a weaker algorithm", async () => {
  const { claims, reasonFor } = setUp()
  const [, payload] = signToken(key, claims()).split('.')
  const none = Buffer.from('{"alg":"none"}').toString('base64url')
  assert.equal(await reasonFor(`${none}.${payload}.AA`), 'token_unsupported_algorithm')
  assert.equal(await reasonFor(`${none}.${payload}.`), 'token_malformed')
  // The classic trick: use the public key as if it were a shared secret.
  const pem = crypto.createPublicKey({ key: key.jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' })
  for (const secret of [pem, JSON.stringify(key.jwk), '']) {
    assert.equal(await reasonFor(signWithSecret(secret, claims(), { kid: 'key-1' })), 'token_unsupported_algorithm')
  }
  assert.equal(await reasonFor(signToken(key, claims(), { alg: 'RS256' })), 'token_unsupported_algorithm')
  assert.equal(await reasonFor(signToken(key, claims(), { alg: 'constructor' })), 'token_unsupported_algorithm')
})

test('the legacy shared secret works only when set', async () => {
  const { verifier, claims, reasonFor, server } = setUp({ jwtSecret: 'legacy-secret' })
  assert.equal((await verifier.verify(signWithSecret('legacy-secret', claims()))).ok, true)
  assert.equal(await reasonFor(signWithSecret('wrong-secret', claims())), 'token_bad_signature')
  assert.equal(server.calls, 0)
  assert.equal(await setUp().reasonFor(signWithSecret('legacy-secret', claims())), 'token_unsupported_algorithm')
})

test('rejects junk without throwing', async () => {
  const { claims, reasonFor } = setUp()
  const good = signToken(key, claims())
  const junk = ['a', 'a.b', 'a.b.c', 'a.b.c.d', `${good} `, `${good}\n`, good.replace('.', '..'), 'x'.repeat(9000)]
  const encode = (text) => Buffer.from(text).toString('base64url')
  junk.push(`${encode('null')}.${encode('{}')}.AA`, `${encode('{}')}.${encode('[]')}.AA`, `${encode('{"alg":')}.${encode('{}')}.AA`)
  junk.push(signToken(key, claims(), { crit: ['exp'] }))
  for (const token of junk) assert.equal(await reasonFor(token), 'token_malformed', token.slice(0, 40))
  assert.equal(await reasonFor(''), 'token_missing')
})

test('fetches the keys once for many requests', async () => {
  const { verifier, claims, server, clock } = setUp()
  const token = signToken(key, claims())
  await Promise.all(Array.from({ length: 50 }, () => verifier.verify(token)))
  clock.time += 9 * MINUTE
  await verifier.verify(token)
  assert.equal(server.calls, 1)
})

test('refreshes old keys behind the request, never in front of it', async () => {
  const clock = makeClock()
  const neverReplies = () => new Promise(() => {})
  const replies = [keyServer(key).fetchKeys, neverReplies]
  const verifier = createTokenVerifier({ supabaseUrl: PROJECT_URL, now: clock.now, fetchKeys: (url) => replies.shift()(url) })
  const token = signToken(key, userClaims(clock.time))
  await verifier.verify(token)
  clock.time += 11 * MINUTE
  assert.equal((await verifier.verify(token)).ok, true) // would hang here if it waited
  assert.equal(replies.length, 0)
})

test('picks up a new key right away when Supabase rotates', async () => {
  const { verifier, claims, server, clock } = setUp()
  await verifier.verify(signToken(key, claims()))
  const newKey = makeKey('key-2')
  server.keys = [newKey]
  clock.time += MINUTE
  assert.equal((await verifier.verify(signToken(newKey, claims()))).ok, true)
  assert.equal(server.calls, 2)
  // The retired key is gone from the list, so its tokens stop working.
  assert.equal((await verifier.verify(signToken(key, claims()))).ok, false)
})

test("made-up key IDs can't make us hammer Supabase", async () => {
  const { claims, reasonFor, server, clock } = setUp()
  await reasonFor(signToken(key, claims()))
  clock.time += MINUTE
  for (let i = 0; i < 100; i += 1) {
    assert.equal(await reasonFor(signToken(key, claims(), { kid: `made-up-${i}` })), 'token_unknown_key')
  }
  assert.equal(server.calls, 2)
})

test('keeps working on the keys it has while Supabase is down', async () => {
  const { verifier, claims, server, clock } = setUp()
  await verifier.verify(signToken(key, claims()))
  server.isDown = true
  clock.time += 11 * MINUTE
  assert.equal((await verifier.verify(signToken(key, claims()))).ok, true)
  await new Promise(setImmediate)
  assert.equal((await verifier.verify(signToken(key, claims()))).ok, true)
})

test('says so when it never got any keys, then recovers', async () => {
  const { verifier, claims, reasonFor, server, clock } = setUp()
  server.isDown = true
  assert.equal(await reasonFor(signToken(key, claims())), 'signing_keys_unavailable')
  server.isDown = false
  clock.time += 1_000
  assert.equal((await verifier.verify(signToken(key, claims()))).ok, true)
})
