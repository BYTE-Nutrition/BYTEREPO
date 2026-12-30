/**
 * What stands between the internet and Byte's paid APIs. Shared by the Render
 * proxy (index.mjs) and the Netlify and Vercel functions, so all of them apply
 * the same rules. meal_parse_server.py has the same checks in Python.
 *
 *   App key   X-Byte-App-Key must match BYTE_APP_API_KEY.
 *   Sign-in   Authorization: Bearer must hold a valid Supabase access token.
 *             See supabase-jwt.mjs.
 *   Limits    Each signed-in user gets so many calls a minute.
 *
 * REQUIRE_APP_AUTH decides what a failed check does. Unless it's true, the
 * failure is logged and the request goes ahead, so the server can be updated
 * before the app is.
 *
 * Lives in this folder, not a shared one, because Render only redeploys the
 * proxy when something inside realtime-proxy/ changes.
 */
import crypto from 'node:crypto'
import { createTokenVerifier } from './supabase-jwt.mjs'

/** Headers a browser may send. Native apps aren't subject to CORS. */
export const ALLOWED_REQUEST_HEADERS = ['Content-Type', 'Authorization', 'X-Byte-App-Key', 'X-Byte-Goals']

const GOALS_HEADER_MAX_LEN = 120

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
]

/**
 * Exactly the line the apps build from the user's goals: "cal" on iPhone,
 * "kcal" on the web.
 */
const GOALS_RE =
  /^User's daily goals:\s*(\d{1,5})\s*k?cal,\s*(\d{1,4})\s*g protein,\s*(\d{1,4})\s*g carbs,\s*(\d{1,4})\s*g fat\.?$/i

/**
 * Without a verified user, requests are counted by IP address. Phones on one
 * mobile network can share an address, so it gets this many users' worth.
 */
const SHARED_IP_ALLOWANCE = 10

/** Problems with this server's setup, as opposed to the caller's request. */
const SERVER_PROBLEMS = new Set([
  'app_key_not_configured',
  'sign_in_check_not_configured',
  'signing_keys_unavailable',
  'sign_in_check_failed',
])

// ── The guard ────────────────────────────────────────────────────────────

/**
 * Create one per process and keep it: it holds the signing keys and counts.
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {typeof fetch} [options.fetchKeys]
 * @param {() => number} [options.now]
 */
export function createBackendGuard({ env = process.env, fetchKeys, now = Date.now } = {}) {
  const isEnforced = envFlag(env, 'REQUIRE_APP_AUTH')
  const appKey = env.BYTE_APP_API_KEY?.trim() ?? ''
  const verifier = createTokenVerifier({
    supabaseUrl: env.SUPABASE_URL,
    jwtSecret: env.SUPABASE_JWT_SECRET?.trim(),
    fetchKeys,
    now,
  })
  const countCall = createRateLimiter({ windowMs: envCount(env, 'BYTE_RATE_LIMIT_WINDOW_MS', 60_000, 1_000), now })
  /** Calls per user per window. */
  const limits = {
    // The app opens a session at launch, after each conversation, and every
    // 45 seconds while Home waits with one warm.
    voice: envCount(env, 'BYTE_REALTIME_RATE_LIMIT_MAX', 20),
    // Reviewing one meal can send a call per ingredient, all at once.
    meal: envCount(env, 'BYTE_MEAL_PARSE_RATE_LIMIT_MAX', 60),
  }
  let hasSeenValidRequest = false

  function appKeyProblem(given) {
    if (!appKey) return 'app_key_not_configured'
    if (!given) return 'app_key_missing'
    return timingSafeEqualString(given, appKey) ? null : 'app_key_wrong'
  }

  async function verifySignIn(headers) {
    const [scheme, token = ''] = readHeader(headers, 'authorization').trim().split(/\s+/)
    try {
      return await verifier.verify(scheme.toLowerCase() === 'bearer' ? token : '')
    } catch (error) {
      console.error(`[byte-auth] sign-in check failed: ${error.message}`)
      return { ok: false, reason: 'sign_in_check_failed' }
    }
  }

  return {
    /** For servers that stay up: says how it's set up and loads the signing keys early. */
    start() {
      console.log(
        isEnforced
          ? '[byte-auth] REQUIRE_APP_AUTH=true: requests without a valid app key and sign-in are rejected'
          : '[byte-auth] REQUIRE_APP_AUTH=false: problems are logged, nothing is rejected',
      )
      const missing = [!appKey && 'BYTE_APP_API_KEY', !verifier.isConfigured && 'SUPABASE_URL'].filter(Boolean)
      if (missing.length > 0) {
        const effect = isEnforced ? 'every request will be rejected' : 'no request can pass the check'
        console.warn(`[byte-auth] ${missing.join(' and ')} missing or invalid, so ${effect}`)
      }
      verifier.start()
    },

    /**
     * Decides whether a request may go ahead.
     *
     * @param {object} request
     * @param {string} request.route For the log, e.g. "POST /meal-parse".
     * @param {Record<string, string | string[] | undefined>} request.headers
     * @param {string} [request.ip] From a header the host sets itself, never one the caller could.
     * @param {'voice' | 'meal'} [request.limit] Which limit to count against, if any.
     * @returns {Promise<{ headers: Record<string, string>, rejection: null | { status: number, body: { error: string, code: string } } }>}
     *   `headers` go on the response either way.
     */
    async check({ route, headers, ip, limit }) {
      const started = performance.now()
      const signIn = await verifySignIn(headers)
      const problems = [appKeyProblem(readHeader(headers, 'x-byte-app-key').trim()), signIn.ok ? null : signIn.reason].filter(Boolean)

      /** @type {Record<string, string>} */
      const responseHeaders = {}
      let rejection = isEnforced ? rejectionFor(problems) : null
      if (!rejection && limit) {
        const [caller, max] = signIn.ok
          ? [`user:${signIn.userId}`, limits[limit]]
          : [`ip:${ip || 'unknown'}`, limits[limit] * SHARED_IP_ALLOWANCE]
        const count = countCall(`${limit}:${caller}`, max)
        if (!count.ok) {
          rejection = {
            status: 429,
            body: { error: 'Too many requests. Wait a moment and try again.', code: 'rate_limited' },
          }
          responseHeaders['Retry-After'] = String(count.retryAfterSec)
          console.warn(`[byte-auth] over the ${limit} limit: ${route}`)
        }
      }
      // How long this check took, in milliseconds.
      responseHeaders['Server-Timing'] = `auth;dur=${(performance.now() - started).toFixed(2)}`

      if (problems.length > 0) {
        // The client name tells an old app build from a stranger's script.
        const client = JSON.stringify(readHeader(headers, 'user-agent').slice(0, 80))
        console.warn(`[byte-auth] ${isEnforced ? 'rejected' : 'would reject'} ${route}: ${problems.join(', ')} (${client})`)
      } else if (!hasSeenValidRequest) {
        hasSeenValidRequest = true
        console.log(`[byte-auth] first request since startup with a valid app key and sign-in: ${route}`)
      }
      return { headers: responseHeaders, rejection }
    },
  }
}

/** The apps may show `error` to the user. `code` is for them to act on. */
function rejectionFor(problems) {
  if (problems.length === 0) return null
  const code = problems.find((problem) => !SERVER_PROBLEMS.has(problem))
  if (!code) {
    return { status: 503, body: { error: 'BYTE is having trouble. Try again soon.', code: 'server_not_ready' } }
  }
  const error = code.startsWith('app_key') ? 'Update BYTE to the latest version.' : 'Sign in to BYTE again.'
  return { status: 401, body: { error, code } }
}

/** Counts calls per key in fixed windows, in memory: a restart starts over. */
function createRateLimiter({ windowMs, now }) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const windows = new Map()
  let nextSweep = 0

  return (key, max) => {
    const time = now()
    if (time >= nextSweep) {
      nextSweep = time + windowMs
      for (const [oldKey, { resetAt }] of windows) if (time >= resetAt) windows.delete(oldKey)
    }
    let current = windows.get(key)
    if (!current || time >= current.resetAt) {
      current = { count: 0, resetAt: time + windowMs }
      windows.set(key, current)
    }
    current.count += 1
    return { ok: current.count <= max, retryAfterSec: Math.max(1, Math.ceil((current.resetAt - time) / 1000)) }
  }
}

/** Takes the same time whether the strings differ at the first character or the last. */
export function timingSafeEqualString(a, b) {
  const digest = (value) => crypto.createHash('sha256').update(value).digest()
  return crypto.timingSafeEqual(digest(a), digest(b))
}

// ── Settings ─────────────────────────────────────────────────────────────

function envFlag(env, name) {
  const raw = env[name]?.trim().toLowerCase() ?? ''
  if (raw === 'true' || raw === '1') return true
  if (raw && raw !== 'false' && raw !== '0') {
    console.warn(`[byte-auth] ${name}=${JSON.stringify(raw)} is neither true nor false; using false`)
  }
  return false
}

function envCount(env, name, fallback, min = 1) {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const value = Number(raw)
  if (Number.isInteger(value) && value >= min) return value
  console.warn(`[byte-auth] ${name}=${JSON.stringify(raw)} is not a whole number of at least ${min}; using ${fallback}`)
  return fallback
}

// ── CORS ─────────────────────────────────────────────────────────────────

function isProductionRuntime() {
  return (
    process.env.NODE_ENV?.toLowerCase() === 'production' ||
    process.env.RENDER === 'true' ||
    process.env.NETLIFY === 'true' ||
    Boolean(process.env.VERCEL)
  )
}

/** Browser origins allowed to call. Never everyone, even if set to "*". */
export function parseAllowedOrigins(raw = process.env.ALLOWED_ORIGINS) {
  const value = raw?.trim() ?? ''
  if (value && value !== '*') {
    return value
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin && origin !== '*')
  }
  return isProductionRuntime() ? [] : [...DEFAULT_DEV_ORIGINS]
}

/** Native apps send no Origin, so they're always allowed. */
export function isOriginAllowed(origin, allowlist = parseAllowedOrigins()) {
  return !origin || allowlist.includes(origin)
}

/**
 * CORS headers for the serverless handlers.
 * @param {string} origin
 * @param {string} methods
 */
export function corsHeadersForOrigin(origin, methods) {
  /** @type {Record<string, string>} */
  const headers = {
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': ALLOWED_REQUEST_HEADERS.join(', '),
    Vary: 'Origin',
  }
  if (origin && isOriginAllowed(origin)) headers['Access-Control-Allow-Origin'] = origin
  return headers
}

// ── Headers ──────────────────────────────────────────────────────────────

/** Case-insensitive lookup. Returns '' when the header isn't there. */
export function readHeader(headers, name) {
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() !== wanted) continue
    const first = Array.isArray(value) ? value[0] : value
    if (typeof first === 'string') return first
  }
  return ''
}

/**
 * The goals line goes into Byte's instructions, so only the exact line the apps
 * build gets through. Anything else is dropped, or a caller could use the
 * header to rewrite the prompt.
 * @returns {string | null} The line, word for word.
 */
export function sanitizeGoalsHeader(raw) {
  const line = typeof raw === 'string' ? raw.trim() : ''
  if (line.length > GOALS_HEADER_MAX_LEN || /[\r\n\0]/.test(line)) return null
  const match = line.match(GOALS_RE)
  if (!match) return null
  const [calories, ...macros] = match.slice(1).map(Number)
  const isPlausible = calories >= 1 && calories <= 10_000 && macros.every((grams) => grams <= 1_000)
  return isPlausible ? line : null
}
