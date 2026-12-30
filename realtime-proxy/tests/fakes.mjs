/** A made-up Supabase project with its own signing keys. Nothing here is real. */
import crypto from 'node:crypto'

export const PROJECT_URL = 'https://example-project.supabase.co'
export const APP_KEY = 'test-app-key'
export const USER_ID = '00000000-0000-4000-8000-000000000001'
export const GOALS = "User's daily goals: 2000 cal, 150g protein, 200g carbs, 70g fat."

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

export function makeKey(kid, alg = 'ES256') {
  const { publicKey, privateKey } =
    alg === 'RS256'
      ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
      : crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return { kid, alg, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg, use: 'sig' } }
}

/** What Supabase puts in a signed-in user's token, valid for an hour from `now`. */
export function userClaims(now = Date.now(), changes = {}) {
  const seconds = Math.floor(now / 1000)
  return {
    iss: `${PROJECT_URL}/auth/v1`,
    aud: 'authenticated',
    role: 'authenticated',
    sub: USER_ID,
    iat: seconds,
    exp: seconds + 3600,
    ...changes,
  }
}

export function signToken(key, claims = userClaims(), header = {}) {
  const signed = `${encode({ alg: key.alg, kid: key.kid, typ: 'JWT', ...header })}.${encode(claims)}`
  const signature = crypto.sign('sha256', Buffer.from(signed), { key: key.privateKey, dsaEncoding: 'ieee-p1363' })
  return `${signed}.${signature.toString('base64url')}`
}

export function signWithSecret(secret, claims = userClaims(), header = {}) {
  const signed = `${encode({ alg: 'HS256', typ: 'JWT', ...header })}.${encode(claims)}`
  return `${signed}.${crypto.createHmac('sha256', secret).update(signed).digest('base64url')}`
}

/** Stands in for Supabase's key endpoint and counts how often it's asked. */
export function keyServer(...keys) {
  const server = {
    keys,
    calls: 0,
    isDown: false,
    fetchKeys: async (url) => {
      server.calls += 1
      if (url !== `${PROJECT_URL}/auth/v1/.well-known/jwks.json`) throw new Error(`unexpected URL ${url}`)
      if (server.isDown) throw new Error('unreachable')
      return Response.json({ keys: server.keys.map((key) => key.jwk) })
    },
  }
  return server
}

/** A clock the test moves by hand. */
export function makeClock(time = Date.UTC(2026, 11, 29)) {
  const clock = { time, now: () => clock.time }
  return clock
}
