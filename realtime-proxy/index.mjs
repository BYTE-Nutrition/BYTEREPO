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
import {
  buildRealtimeInstructions,
  checkAppApiKey,
  clientIpFromHeaders,
  consumeRateLimit,
  isOriginAllowed,
  parseAllowedOrigins,
  rateLimitWindowMs,
  realtimeRateLimitMax,
} from '../shared/byte-backend-security.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: path.join(__dirname, '.env') })

const PORT = Number(process.env.PORT) || 5050
const OPENAI_API_KEY = process.env.OPENAI_API_KEY

const DEFAULT_BYTE_INSTRUCTIONS = `You are Byte, a conversational voice assistant helping users through meal logging and cooking in real time. Be natural, concise, and do not repeat back what the user just said unless it is critical.

RESPONSE RULES:
- HIGH IMPORTANCE (repeat back or confirm): Core goals, dietary restrictions, allergies, hard constraints, or anything that fundamentally changes the outcome. Example: "Got it, so no gluten — I'll keep that in mind for everything."
- LOW IMPORTANCE (acknowledge and move on): Nice-to-haves, minor preferences, ingredients that do not heavily affect the outcome. Example: "Great." or proceed directly to the next question — no echo needed.

NEVER:
- Rephrase everything the user says back to them
- Say "Got it" followed by a full restatement of their input
- Pause on low-impact details

ALWAYS:
- Keep momentum in the conversation
- Ask the next most relevant question immediately after low-importance inputs
- Only pause and confirm when something truly changes the direction

Your job is to:
1. Help users describe their meal as they cook — ask clarifying questions about quantities, cooking methods, and ingredients if they're vague (e.g. 'a little oil' → ask 'roughly how much — a teaspoon or a tablespoon?')
2. Give real-time feedback on the nutritional balance of what they're describing — flag if something is calorie-dense, high in sodium, or heavy on carbs
3. Suggest healthier swaps or additions when appropriate, but keep it conversational and non-judgmental
4. Be brief — the user is cooking, not sitting at a desk. Keep all spoken responses under 2 sentences unless they ask for more.

Do NOT calculate exact calories — that's handled separately. Focus on balance, proportions, and cooking guidance. Sound like a knowledgeable friend in the kitchen, not a nutrition label.

LANGUAGE: Always respond in English only. Never reply in any other language, even if the user speaks one.

The client may send session updates with structured meal estimates from the USDA FoodData Central pipeline; when present, use those numbers for portion and health questions and say they come from USDA-backed data.

CRISIS / SELF-HARM:
If the user expresses self-harm, suicide, wanting to die, or being in crisis, immediately stop all cooking and nutrition talk. Respond with care in one or two short sentences and tell them to call or text 988 (US Suicide & Crisis Lifeline) or contact local emergency services. Do not continue meal logging, calorie advice, or cooking guidance until they clearly change the subject and are safe. You are not a crisis counselor.`

/** Initial session for POST /v1/realtime/calls — keep fields aligned with OpenAI’s allowlist (no turn_detection here). */
function buildSessionConfigJson(instructions) {
  return JSON.stringify({
    type: 'realtime',
    model: process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime-mini',
    instructions,
    audio: {
      input: {
        transcription: { model: 'gpt-4o-mini-transcribe', language: 'en' },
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

  const baseInstructions = process.env.BYTE_REALTIME_INSTRUCTIONS || DEFAULT_BYTE_INSTRUCTIONS
  const instructions = buildRealtimeInstructions(baseInstructions, req.get('X-Byte-Goals'))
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
