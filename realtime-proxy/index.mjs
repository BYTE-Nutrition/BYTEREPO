/**
 * Byte realtime-proxy: Realtime WebRTC SDP relay + optional meal-parse (Chat Completions).
 *
 * OPENAI_API_KEY must be set as an environment variable on your hosting platform
 * (e.g. Railway, Render, Fly.io for this Node server). Never hardcode it in this file
 * or commit it to git. The Vite frontend (Netlify, static host, etc.) only receives public
 * URLs via VITE_* vars — never put the OpenAI key in the client bundle.
 *
 * Locally: copy `realtime-proxy/.env.example` to `realtime-proxy/.env` or run
 * `export OPENAI_API_KEY=...` before `npm start`. The key is read only from
 * `process.env` and is not logged or returned in any JSON/body response.
 * `dotenv` loads `realtime-proxy/.env` on startup (see below) so `npm start`
 * picks up OPENAI_API_KEY without manual export.
 *
 * Production: set BYTE_APP_API_KEY and require clients to send X-Byte-App-Key.
 * Set ALLOWED_ORIGINS to the browser origins that may call this server.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import cors from 'cors'
import express from 'express'
import { registerMealParse } from './meal-parse.mjs'
import coachPrompt from './coachPrompt.cjs'
import {
  checkAppApiKey,
  clientIpFromHeaders,
  consumeRateLimit,
  isOriginAllowed,
  parseAllowedOrigins,
  rateLimitWindowMs,
  realtimeRateLimitMax,
  sanitizeGoalsHeader,
} from '../shared/byte-backend-security.mjs'

const { byteInstructions } = coachPrompt

const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: path.join(__dirname, '.env') })

const PORT = Number(process.env.PORT) || 5050
const OPENAI_API_KEY = process.env.OPENAI_API_KEY


/**
 * How Byte talks, set per environment in Render (see render.yaml). The coach
 * prompt and voice are applied here at session creation. Speed, VAD, noise
 * reduction and the reply cap can't be set at creation, so the iOS app
 * fetches them from GET /realtime/config and applies them in its
 * session.update; its built-in copies are only a fallback for when this
 * endpoint can't be reached.
 *
 * A missing or out-of-range value falls back to the default below with a
 * warning, so a typo in the dashboard can't break sessions.
 */
const BYTE_TALK_DEFAULTS = {
  speed: 1.1,
  maxOutputTokens: 4096,
  vadThreshold: 0.75,
  vadPrefixPaddingMs: 600,
  vadSilenceMs: 1200,
  noiseReduction: 'far_field',
}

function envNumber(key, fallback, min, max, { integer = false } = {}) {
  const raw = process.env[key]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    console.warn(`[byte-talk] ${key}=${JSON.stringify(raw)} is not ${integer ? 'an integer' : 'a number'} in ${min}–${max}; using ${fallback}`)
    return fallback
  }
  return value
}

function envChoice(key, fallback, choices) {
  const raw = process.env[key]?.trim()
  if (!raw) return fallback
  if (!choices.includes(raw)) {
    console.warn(`[byte-talk] ${key}=${JSON.stringify(raw)} is not one of ${choices.join(', ')}; using ${fallback}`)
    return fallback
  }
  return raw
}

function byteTalkSettings() {
  return {
    /** Playback speed of Byte's voice, 0.25–1.5. */
    speed: envNumber('BYTE_VOICE_SPEED', BYTE_TALK_DEFAULTS.speed, 0.25, 1.5),
    /** Hard cap on tokens per reply (the API's maximum is 4096). */
    maxOutputTokens: envNumber('BYTE_MAX_OUTPUT_TOKENS', BYTE_TALK_DEFAULTS.maxOutputTokens, 1, 4096, { integer: true }),
    vad: {
      /** How loud speech must be to open a turn, 0–1. Higher ignores more kitchen noise. */
      threshold: envNumber('BYTE_VAD_THRESHOLD', BYTE_TALK_DEFAULTS.vadThreshold, 0, 1),
      /** Audio kept from just before speech starts, in ms. */
      prefixPaddingMs: envNumber('BYTE_VAD_PREFIX_PADDING_MS', BYTE_TALK_DEFAULTS.vadPrefixPaddingMs, 0, 2000, { integer: true }),
      /** Silence before Byte decides the user has finished, in ms. */
      silenceDurationMs: envNumber('BYTE_VAD_SILENCE_MS', BYTE_TALK_DEFAULTS.vadSilenceMs, 200, 5000, { integer: true }),
    },
    /** near_field for a phone held close, far_field for one across the counter. */
    noiseReduction: envChoice('BYTE_NOISE_REDUCTION', BYTE_TALK_DEFAULTS.noiseReduction, ['near_field', 'far_field']),
  }
}

/** Initial session for POST /v1/realtime/calls — keep fields aligned with OpenAI’s allowlist (no turn_detection here). */
function buildSessionConfigJson(instructions) {
  return JSON.stringify({
    type: 'realtime',
    model: process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime-2.1',
    instructions,
    audio: {
      input: {
        transcription: { model: 'gpt-transcribe', language: 'en' },
      },
      output: { voice: process.env.OPENAI_REALTIME_VOICE || 'marin' },
    },
  })
}

function corsOptions() {
  const list = parseAllowedOrigins()
  return {
    origin(origin, cb) {
      if (isOriginAllowed(origin, list)) {
        cb(null, true)
        return
      }
      cb(null, false)
    },
    allowedHeaders: ['Content-Type', 'X-Byte-Goals', 'X-Byte-App-Key'],
  }
}

function rejectUnauthorized(req, res) {
  const auth = checkAppApiKey(req.get('X-Byte-App-Key'))
  if (auth.ok) return false
  res.status(auth.status).json({ error: auth.error })
  return true
}

function rejectRateLimited(req, res, bucket, max) {
  const ip = clientIpFromHeaders(req.headers, req.ip || 'unknown')
  const limit = consumeRateLimit(bucket, ip, { windowMs: rateLimitWindowMs(), max })
  if (limit.ok) return false
  res.setHeader('Retry-After', String(limit.retryAfterSec))
  res.status(429).json({ error: 'Too Many Requests' })
  return true
}

const app = express()
app.set('trust proxy', 1)
app.use(cors(corsOptions()))
app.use(express.json({ limit: '128kb' }))
app.use(express.text({ type: ['application/sdp', 'text/plain'], limit: '256kb' }))

registerMealParse(app, () => OPENAI_API_KEY)

app.get('/health', (_req, res) => {
  res.json({ ok: true })
})

app.get('/realtime/session', (_req, res) => {
  res.type('text/plain').send(
    'byte-realtime-proxy: this URL is for POST only (SDP offer body). ' +
      'Opening it in a tab will not work. Use the Byte app with VITE_REALTIME_SESSION_URL set to this full URL.',
  )
})

/** Speed, VAD, noise reduction and reply cap, for the app's session.update. */
app.get('/realtime/config', (_req, res) => {
  res.set('Cache-Control', 'no-store').json(byteTalkSettings())
})

app.post('/realtime/session', async (req, res) => {
  if (rejectUnauthorized(req, res)) return
  if (rejectRateLimited(req, res, 'realtime-session', realtimeRateLimitMax())) return

  if (!OPENAI_API_KEY) {
    res.status(500).json({ error: 'Server misconfiguration: OPENAI_API_KEY is not set' })
    return
  }

  const sdpOffer = typeof req.body === 'string' ? req.body : ''
  if (!sdpOffer.trim()) {
    res.status(400).json({ error: 'Expected SDP offer body' })
    return
  }

  const baseInstructions = byteInstructions()
  const goalsHeader = sanitizeGoalsHeader(req.get('X-Byte-Goals'))
  const instructions = goalsHeader
    ? `${baseInstructions}\n\n${goalsHeader}`
    : baseInstructions

  const sessionJson = buildSessionConfigJson(instructions)

  const fd = new FormData()
  fd.set('sdp', sdpOffer)
  fd.set('session', sessionJson)

  try {
    const r = await fetch('https://api.openai.com/v1/realtime/calls', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
      },
      body: fd,
    })

    const text = await r.text()
    if (!r.ok) {
      console.error('OpenAI realtime/calls error', r.status, text.slice(0, 500))
      let errMsg = 'Upstream realtime session failed'
      try {
        const j = JSON.parse(text)
        const m = j?.error?.message
        if (typeof m === 'string' && m.trim()) errMsg = m.trim()
      } catch {
        /* ignore non-JSON body */
      }
      res.status(502).json({ error: errMsg })
      return
    }

    res.type('application/sdp').send(text)
  } catch (e) {
    console.error('realtime proxy', e)
    res.status(500).json({ error: 'Failed to create realtime session' })
  }
})

app.listen(PORT, () => {
  console.log(`byte-realtime-proxy listening on http://localhost:${PORT}`)
  console.log(`  POST http://localhost:${PORT}/realtime/session`)
  console.log(`  POST http://localhost:${PORT}/meal-parse`)
})
