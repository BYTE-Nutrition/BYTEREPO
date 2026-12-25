/**
 * OpenAI Realtime WebRTC SDP relay (same contract as api/realtime/session.js).
 * Env: OPENAI_API_KEY (required), BYTE_APP_API_KEY (required in production),
 * OPENAI_REALTIME_MODEL, OPENAI_REALTIME_VOICE, BYTE_REALTIME_INSTRUCTIONS, ALLOWED_ORIGINS
 */
import {
  buildRealtimeInstructions,
  checkAppApiKey,
  clientIpFromHeaders,
  consumeRateLimit,
  corsHeadersForOrigin,
  rateLimitWindowMs,
  readHeader,
  realtimeRateLimitMax,
} from '../../shared/byte-backend-security.mjs'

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

function buildSessionConfigJson(instructions) {
  return JSON.stringify({
    type: 'realtime',
    model: process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime-mini',
    instructions,
    audio: {
      input: { transcription: { model: 'gpt-4o-mini-transcribe', language: 'en' } },
      output: { voice: process.env.OPENAI_REALTIME_VOICE || 'marin' },
    },
  })
}

const CORS_OPTS = {
  methods: 'GET, POST, OPTIONS',
  headers: 'Content-Type, X-Byte-Goals, X-Byte-App-Key',
}

function corsFor(event) {
  return corsHeadersForOrigin(readHeader(event.headers, 'origin'), CORS_OPTS)
}

function decodeBody(event) {
  let raw = event.body ?? ''
  if (event.isBase64Encoded && typeof raw === 'string') {
    raw = Buffer.from(raw, 'base64').toString('utf8')
  }
  return raw
}

function json(statusCode, cors, body, extraHeaders = {}) {
  return {
    statusCode,
    headers: { ...cors, 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  }
}

export const handler = async (event) => {
  const method = event.httpMethod || 'GET'
  const cors = corsFor(event)

  if (method === 'OPTIONS') {
    return { statusCode: 200, headers: cors, body: '' }
  }
  if (method === 'GET') {
    return {
      statusCode: 200,
      headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8' },
      body: 'byte-realtime-proxy: POST only.',
    }
  }
  if (method !== 'POST') {
    return json(405, cors, { error: 'Method not allowed' })
  }

  const auth = checkAppApiKey(readHeader(event.headers, 'x-byte-app-key'))
  if (!auth.ok) {
    return json(auth.status, cors, { error: auth.error })
  }

  const ip = clientIpFromHeaders(event.headers, event.headers?.['client-ip'] || 'unknown')
  const limit = consumeRateLimit('realtime-session', ip, {
    windowMs: rateLimitWindowMs(),
    max: realtimeRateLimitMax(),
  })
  if (!limit.ok) {
    return json(429, cors, { error: 'Too Many Requests' }, { 'Retry-After': String(limit.retryAfterSec) })
  }

  const OPENAI_API_KEY = process.env.OPENAI_API_KEY
  if (!OPENAI_API_KEY) {
    return json(500, cors, { error: 'OPENAI_API_KEY is not set' })
  }

  const sdpOffer = decodeBody(event)
  if (!sdpOffer.trim()) {
    return json(400, cors, { error: 'Expected SDP offer body' })
  }

  const baseInstructions = process.env.BYTE_REALTIME_INSTRUCTIONS || DEFAULT_BYTE_INSTRUCTIONS
  const instructions = buildRealtimeInstructions(baseInstructions, readHeader(event.headers, 'x-byte-goals'))

  const fd = new FormData()
  fd.set('sdp', sdpOffer)
  fd.set('session', buildSessionConfigJson(instructions))

  try {
    const r = await fetch('https://api.openai.com/v1/realtime/calls', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: fd,
    })
    const text = await r.text()
    if (!r.ok) {
      console.error('OpenAI error', r.status, text.slice(0, 500))
      return json(502, cors, { error: 'Upstream realtime session failed' })
    }
    return {
      statusCode: 200,
      headers: { ...cors, 'Content-Type': 'application/sdp' },
      body: text,
    }
  } catch (e) {
    console.error('realtime-session function', e)
    return json(500, cors, { error: 'Failed to create realtime session' })
  }
}
