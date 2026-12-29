/**
 * OpenAI Realtime WebRTC SDP relay (same contract as api/realtime/session.js).
 * Env: OPENAI_API_KEY (required), OPENAI_REALTIME_MODEL, OPENAI_REALTIME_VOICE, BYTE_REALTIME_INSTRUCTIONS
 */
import coachPrompt from '../../realtime-proxy/coachPrompt.cjs'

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

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Byte-Goals',
}

function decodeBody(event) {
  let raw = event.body ?? ''
  if (event.isBase64Encoded && typeof raw === 'string') {
    raw = Buffer.from(raw, 'base64').toString('utf8')
  }
  return raw
}

function header(event, name) {
  const h = event.headers || {}
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() === lower) return typeof v === 'string' ? v : Array.isArray(v) ? v[0] : ''
  }
  return ''
}

export const handler = async (event) => {
  const method = event.httpMethod || 'GET'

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
    return {
      statusCode: 405,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Method not allowed' }),
    }
  }

  const OPENAI_API_KEY = process.env.OPENAI_API_KEY
  if (!OPENAI_API_KEY) {
    return {
      statusCode: 500,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'OPENAI_API_KEY is not set' }),
    }
  }

  const sdpOffer = decodeBody(event)
  if (!sdpOffer.trim()) {
    return {
      statusCode: 400,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Expected SDP offer body' }),
    }
  }

  const baseInstructions = byteInstructions()
  const goalsHeader = header(event, 'x-byte-goals')?.trim()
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
      return {
        statusCode: 502,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: 'Upstream realtime session failed' }),
      }
    }
    return {
      statusCode: 200,
      headers: { ...cors, 'Content-Type': 'application/sdp' },
      body: text,
    }
  } catch (e) {
    console.error('realtime-session function', e)
    return {
      statusCode: 500,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Failed to create realtime session' }),
    }
  }
}
