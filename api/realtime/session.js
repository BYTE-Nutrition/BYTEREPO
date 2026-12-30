import coachPrompt from '../../realtime-proxy/coachPrompt.cjs'
import {
  corsHeadersForOrigin,
  createBackendGuard,
  readHeader,
  sanitizeGoalsHeader,
} from '../../realtime-proxy/byte-backend-security.mjs'

const { byteInstructions } = coachPrompt
const guard = createBackendGuard()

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

function getRawBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => { data += chunk.toString() })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

function setHeaders(res, headers) {
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
}

async function handler(req, res) {
  setHeaders(res, corsHeadersForOrigin(readHeader(req.headers, 'origin'), 'GET, POST, OPTIONS'))

  if (req.method === 'OPTIONS') return res.status(200).end()
  if (req.method === 'GET') return res.status(200).send('byte-realtime-proxy: POST only.')
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const { headers, rejection } = await guard.check({
    route: 'POST /api/realtime/session',
    headers: req.headers,
    ip: readHeader(req.headers, 'x-real-ip'), // set by Vercel
    limit: 'voice',
  })
  setHeaders(res, headers)
  if (rejection) return res.status(rejection.status).json(rejection.body)

  const OPENAI_API_KEY = process.env.OPENAI_API_KEY
  if (!OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY is not set' })

  const sdpOffer = await getRawBody(req)
  if (!sdpOffer.trim()) return res.status(400).json({ error: 'Expected SDP offer body' })

  const baseInstructions = byteInstructions()
  const goalsHeader = sanitizeGoalsHeader(readHeader(req.headers, 'x-byte-goals'))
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
      return res.status(502).json({ error: 'Upstream realtime session failed' })
    }
    res.setHeader('Content-Type', 'application/sdp')
    return res.status(200).send(text)
  } catch (e) {
    console.error('realtime proxy error', e)
    return res.status(500).json({ error: 'Failed to create realtime session' })
  }
}

handler.config = { api: { bodyParser: false } }
export default handler
export const config = { api: { bodyParser: false } }
