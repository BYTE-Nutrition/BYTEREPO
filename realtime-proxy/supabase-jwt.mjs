/**
 * Checks Supabase access tokens without calling Supabase.
 *
 * Supabase signs each token with a private key and publishes the public half,
 * so the check runs entirely on this server. The public keys are loaded once
 * and refreshed in the background. A request only ever waits for them if it
 * arrives before the first load finishes, or if its token was signed with a
 * key Supabase has just started using.
 *
 * Uses node:crypto and nothing else: the Netlify and Vercel functions import
 * this file too, and they install app/'s packages, not this folder's.
 */
import crypto from 'node:crypto'

/** Supabase caches its key list for 10 minutes, so asking sooner is pointless. */
const KEY_REFRESH_MS = 10 * 60_000
/** Tokens with a made-up key ID can cause one extra fetch per this long. */
const UNKNOWN_KEY_COOLDOWN_MS = 30_000
/** Until the first load works, each retry may be this soon. */
const FIRST_LOAD_COOLDOWN_MS = 1_000
const KEY_FETCH_TIMEOUT_MS = 3_000
/** Slack for two clocks that disagree a little. */
const CLOCK_TOLERANCE_S = 30
const MAX_TOKEN_LENGTH = 8_192

/**
 * What Supabase can sign with. Each algorithm accepts one kind of key, so a
 * token can't pick an algorithm that misuses a key.
 */
const PUBLIC_KEY_ALGORITHMS = new Map([
  ['ES256', { fits: (jwk) => jwk.kty === 'EC' && jwk.crv === 'P-256', options: { dsaEncoding: 'ieee-p1363' } }],
  ['RS256', { fits: (jwk) => jwk.kty === 'RSA', options: {} }],
])

/**
 * @typedef {{ ok: true, userId: string } | { ok: false, reason: string }} TokenVerdict
 *
 * @param {object} options
 * @param {string | undefined} options.supabaseUrl e.g. https://your-project.supabase.co
 * @param {string} [options.jwtSecret] Only for projects that still sign with the legacy shared secret.
 * @param {typeof fetch} [options.fetchKeys]
 * @param {() => number} [options.now]
 */
export function createTokenVerifier({ supabaseUrl, jwtSecret = '', fetchKeys = fetch, now = Date.now }) {
  const origin = projectOrigin(supabaseUrl)
  const issuer = `${origin}/auth/v1`

  /** @type {Map<string, { alg: string, key: crypto.KeyObject }>} */
  let keys = new Map()
  let hasLoaded = false
  let lastAttempt = -Infinity
  /** @type {Promise<void> | null} */
  let inFlight = null

  function refreshKeys() {
    inFlight ??= loadKeys().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  async function loadKeys() {
    lastAttempt = now()
    try {
      const response = await fetchKeys(`${issuer}/.well-known/jwks.json`, {
        signal: AbortSignal.timeout(KEY_FETCH_TIMEOUT_MS),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      keys = parseKeys(await response.json())
      hasLoaded = true
    } catch (error) {
      // The keys we already have stay in use.
      console.warn(`[byte-auth] couldn't load Supabase's signing keys: ${error.message}`)
    }
  }

  async function findKey(id) {
    const sinceLastAttempt = now() - lastAttempt
    if (keys.has(id)) {
      // Serverless functions have no refresh timer, so refresh behind the request.
      if (sinceLastAttempt >= KEY_REFRESH_MS) void refreshKeys()
    } else if (inFlight || sinceLastAttempt >= (hasLoaded ? UNKNOWN_KEY_COOLDOWN_MS : FIRST_LOAD_COOLDOWN_MS)) {
      await refreshKeys()
    }
    return keys.get(id)
  }

  function claimProblem(claims) {
    const seconds = now() / 1000
    if (claims.iss !== issuer) return 'token_wrong_project'
    if (typeof claims.exp !== 'number') return 'token_malformed'
    if (claims.exp + CLOCK_TOLERANCE_S <= seconds) return 'token_expired'
    if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_TOLERANCE_S > seconds) return 'token_not_yet_valid'
    // The project's anon key is a signed token as well, but it isn't a person.
    const isUser = [claims.aud].flat().includes('authenticated') && typeof claims.sub === 'string' && claims.sub
    return isUser ? null : 'token_not_a_user'
  }

  async function signatureProblem({ header, signed, signature }) {
    if (header.alg === 'HS256' && jwtSecret) {
      const expected = crypto.createHmac('sha256', jwtSecret).update(signed).digest()
      const matches = signature.length === expected.length && crypto.timingSafeEqual(signature, expected)
      return matches ? null : 'token_bad_signature'
    }
    const algorithm = PUBLIC_KEY_ALGORITHMS.get(header.alg)
    if (!algorithm) return 'token_unsupported_algorithm'
    const known = await findKey(header.kid)
    if (!known) return hasLoaded ? 'token_unknown_key' : 'signing_keys_unavailable'
    if (known.alg !== header.alg) return 'token_unsupported_algorithm'
    const matches = crypto.verify('sha256', signed, { key: known.key, ...algorithm.options }, signature)
    return matches ? null : 'token_bad_signature'
  }

  return {
    isConfigured: Boolean(origin),

    /** Loads the keys now and keeps them fresh. For servers that stay up. */
    start() {
      if (!origin) return
      void refreshKeys()
      setInterval(refreshKeys, KEY_REFRESH_MS).unref()
    },

    /**
     * @param {string} token The access token, without "Bearer ".
     * @returns {Promise<TokenVerdict>}
     */
    async verify(token) {
      if (!token) return { ok: false, reason: 'token_missing' }
      if (!origin) return { ok: false, reason: 'sign_in_check_not_configured' }
      const parsed = parseToken(token)
      if (!parsed) return { ok: false, reason: 'token_malformed' }
      // Claims first: a token from elsewhere should never make us fetch keys.
      const reason = claimProblem(parsed.claims) ?? (await signatureProblem(parsed))
      return reason ? { ok: false, reason } : { ok: true, userId: parsed.claims.sub }
    },
  }
}

/** The project's https origin, or '' if the setting is missing or unusable. */
function projectOrigin(raw) {
  const value = raw?.trim()
  if (!value) return ''
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`)
    const isLocal = ['localhost', '127.0.0.1'].includes(url.hostname)
    return url.protocol === 'https:' || isLocal ? url.origin : ''
  } catch {
    return ''
  }
}

function parseKeys(body) {
  if (!Array.isArray(body?.keys)) throw new Error('unexpected reply')
  const parsed = new Map()
  for (const jwk of body.keys) {
    const alg = [...PUBLIC_KEY_ALGORITHMS].find(([, { fits }]) => fits(jwk))?.[0]
    if (!alg || typeof jwk.kid !== 'string') continue
    parsed.set(jwk.kid, { alg, key: crypto.createPublicKey({ key: jwk, format: 'jwk' }) })
  }
  return parsed
}

function parseToken(token) {
  if (token.length > MAX_TOKEN_LENGTH) return null
  const parts = token.split('.')
  if (parts.length !== 3 || !parts.every((part) => /^[\w-]+$/.test(part))) return null
  try {
    const [header, claims] = parts.slice(0, 2).map((part) => JSON.parse(Buffer.from(part, 'base64url').toString()))
    // `crit` names rules a checker must understand, and we don't know any.
    if (!isObject(header) || !isObject(claims) || 'crit' in header) return null
    return {
      header,
      claims,
      signed: Buffer.from(`${parts[0]}.${parts[1]}`),
      signature: Buffer.from(parts[2], 'base64url'),
    }
  } catch {
    return null
  }
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
