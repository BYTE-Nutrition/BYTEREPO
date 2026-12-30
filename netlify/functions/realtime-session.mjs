/**
 * OpenAI Realtime WebRTC SDP relay (same contract as api/realtime/session.js).
 * Env: OPENAI_API_KEY (required), BYTE_APP_API_KEY (required in production),
 * OPENAI_REALTIME_MODEL, OPENAI_REALTIME_VOICE, BYTE_REALTIME_INSTRUCTIONS, ALLOWED_ORIGINS
 */
import coachPrompt from '../../realtime-proxy/coachPrompt.cjs'
import {
  checkAppApiKey,
  clientIpFromHeaders,
  consumeRateLimit,
  corsHeadersForOrigin,
  rateLimitWindowMs,
  readHeader,
  realtimeRateLimitMax,
  sanitizeGoalsHeader,
} from '../../shared/byte-backend-security.mjs'

const { byteInstructions } = coachPrompt

function buildSessionConfigJson(instructions) {
  return JSON.stringify({
    type: 'realtime',
    model: process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime-2.1',
    instructions,
    audio: {
      input: { transcription: { model: 'gpt-transcribe', language: 'en' } },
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

  const baseInstructions = byteInstructions()
  const goalsHeader = sanitizeGoalsHeader(readHeader(event.headers, 'x-byte-goals'))
  const instructions = goalsHeader ? `${baseInstructions}\n\n${goalsHeader}` : baseInstructions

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
