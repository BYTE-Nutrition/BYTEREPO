/**
 * Shared BYTE backend guards: app-key auth, per-IP rate limits, CORS allowlists,
 * and X-Byte-Goals sanitization. Used by realtime-proxy, Netlify, and Vercel handlers.
 */
import crypto from 'node:crypto'

export const BYTE_APP_KEY_HEADER = 'x-byte-app-key'
export const GOALS_HEADER_MAX_LEN = 120

export const CRISIS_GUARDRAIL = `CRISIS / SELF-HARM:
If the user expresses self-harm, suicide, wanting to die, or being in crisis, immediately stop all cooking and nutrition talk. Respond with care in one or two short sentences and tell them to call or text 988 (US Suicide & Crisis Lifeline) or contact local emergency services. Do not continue meal logging, calorie advice, or cooking guidance until they clearly change the subject and are safe. You are not a crisis counselor.`

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
]

const GOALS_RE =
  /^User's daily goals:\s*(\d{1,5})\s*kcal,\s*(\d{1,4})\s*g protein,\s*(\d{1,4})\s*g carbs,\s*(\d{1,4})\s*g fat\.?$/i

/** @type {Map<string, { count: number, resetAt: number }>} */
const rateBuckets = new Map()

export function isProductionRuntime() {
  const nodeEnv = (process.env.NODE_ENV || '').toLowerCase()
  return (
    nodeEnv === 'production' ||
    process.env.RENDER === 'true' ||
    process.env.NETLIFY === 'true' ||
    Boolean(process.env.VERCEL) ||
    process.env.BYTE_REQUIRE_APP_KEY === '1'
  )
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest()
}

/** Constant-time equality that does not leak key length via early return. */
export function timingSafeEqualString(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b))
}

export function configuredAppApiKey() {
  const raw = process.env.BYTE_APP_API_KEY
  return typeof raw === 'string' && raw.trim() ? raw.trim() : ''
}

/**
 * @param {string | undefined | null} provided
 * @returns {{ ok: true } | { ok: false, status: number, error: string }}
 */
export function checkAppApiKey(provided) {
  const expected = configuredAppApiKey()
  if (!expected) {
    if (isProductionRuntime()) {
      return {
        ok: false,
        status: 503,
        error: 'Server misconfiguration: BYTE_APP_API_KEY is not set',
      }
    }
    return { ok: true }
  }
  const got = typeof provided === 'string' ? provided.trim() : ''
  if (!got || !timingSafeEqualString(got, expected)) {
    return { ok: false, status: 401, error: 'Unauthorized' }
  }
  return { ok: true }
}

export function clientIpFromHeaders(headers, fallback = 'unknown') {
  const h = headers || {}
  const read = (name) => {
    const lower = name.toLowerCase()
    for (const [k, v] of Object.entries(h)) {
      if (k.toLowerCase() === lower) {
        if (typeof v === 'string' && v.trim()) return v.trim()
        if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim()
      }
    }
    return ''
  }
  const nf = read('x-nf-client-connection-ip')
  if (nf) return nf
  const realIp = read('x-real-ip')
  if (realIp) return realIp
  const forwarded = read('x-forwarded-for')
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim()
    if (first) return first
  }
  return fallback
}

function pruneRateBuckets(now) {
  if (rateBuckets.size < 5000) return
  for (const [key, entry] of rateBuckets) {
    if (now >= entry.resetAt) rateBuckets.delete(key)
  }
}

/**
 * @param {string} bucket
 * @param {string} ip
 * @param {{ windowMs?: number, max?: number }} [opts]
 */
export function consumeRateLimit(bucket, ip, opts = {}) {
  const windowMs = Number(opts.windowMs) > 0 ? Number(opts.windowMs) : rateLimitWindowMs()
  const max = Number(opts.max) > 0 ? Number(opts.max) : 20
  const now = Date.now()
  pruneRateBuckets(now)
  const key = `${bucket}:${ip || 'unknown'}`
  let entry = rateBuckets.get(key)
  if (!entry || now >= entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs }
    rateBuckets.set(key, entry)
  }
  entry.count += 1
  const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
  if (entry.count > max) {
    return { ok: false, retryAfterSec, remaining: 0 }
  }
  return { ok: true, retryAfterSec, remaining: Math.max(0, max - entry.count) }
}

export function rateLimitWindowMs() {
  const n = Number(process.env.BYTE_RATE_LIMIT_WINDOW_MS)
  return Number.isFinite(n) && n >= 1000 ? n : 60_000
}

export function realtimeRateLimitMax() {
  const n = Number(process.env.BYTE_REALTIME_RATE_LIMIT_MAX)
  return Number.isFinite(n) && n >= 1 ? n : 10
}

export function mealParseRateLimitMax() {
  const n = Number(process.env.BYTE_MEAL_PARSE_RATE_LIMIT_MAX)
  return Number.isFinite(n) && n >= 1 ? n : 30
}

export function parseAllowedOrigins(raw = process.env.ALLOWED_ORIGINS) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value && value !== '*') {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && s !== '*')
  }
  if (isProductionRuntime()) return []
  return [...DEFAULT_DEV_ORIGINS]
}

export function isOriginAllowed(origin, allowlist = parseAllowedOrigins()) {
  if (!origin) return true
  return allowlist.includes(origin)
}

/**
 * CORS headers for serverless handlers. Native clients with no Origin are allowed.
 * Never defaults to wildcard `*`.
 * @param {string} origin
 * @param {{ methods: string, headers: string }} opts
 */
export function corsHeadersForOrigin(origin, opts) {
  /** @type {Record<string, string>} */
  const headers = {
    'Access-Control-Allow-Methods': opts.methods,
    'Access-Control-Allow-Headers': opts.headers,
    Vary: 'Origin',
  }
  if (origin && isOriginAllowed(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
  }
  return headers
}

export function readHeader(headers, name) {
  const h = headers || {}
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() === lower) {
      if (typeof v === 'string') return v
      if (Array.isArray(v) && typeof v[0] === 'string') return v[0]
    }
  }
  return ''
}

/**
 * Accept only the Byte app's numeric goals line. Arbitrary free text is dropped
 * so it cannot be injected into Realtime instructions.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function sanitizeGoalsHeader(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s || s.length > GOALS_HEADER_MAX_LEN) return null
  if (/[\r\n\0]/.test(s)) return null
  const m = s.match(GOALS_RE)
  if (!m) return null
  const calorie = Number(m[1])
  const protein = Number(m[2])
  const carbs = Number(m[3])
  const fat = Number(m[4])
  if (![calorie, protein, carbs, fat].every((n) => Number.isInteger(n))) return null
  if (calorie < 1 || calorie > 10000) return null
  if (protein < 0 || protein > 1000) return null
  if (carbs < 0 || carbs > 1000) return null
  if (fat < 0 || fat > 1000) return null
  return `User daily nutrition goals (numeric only): ${calorie} kcal, ${protein}g protein, ${carbs}g carbs, ${fat}g fat.`
}

export function withCrisisGuardrail(instructions) {
  const base = typeof instructions === 'string' ? instructions.trim() : ''
  if (!base) return CRISIS_GUARDRAIL
  if (base.includes('988 (US Suicide & Crisis Lifeline)')) return base
  return `${base}\n\n${CRISIS_GUARDRAIL}`
}

export function buildRealtimeInstructions(baseInstructions, goalsHeader) {
  const withCrisis = withCrisisGuardrail(baseInstructions)
  const goals = sanitizeGoalsHeader(goalsHeader)
  return goals ? `${withCrisis}\n\n${goals}` : withCrisis
}

/** Test helper: clear in-memory rate-limit state. */
export function resetRateLimitState() {
  rateBuckets.clear()
}
