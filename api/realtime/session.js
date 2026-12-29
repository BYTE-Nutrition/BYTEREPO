const { byteInstructions } = require('../../realtime-proxy/coachPrompt.cjs')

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

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Byte-Goals')

  if (req.method === 'OPTIONS') return res.status(200).end()
  if (req.method === 'GET') return res.status(200).send('byte-realtime-proxy: POST only.')
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const OPENAI_API_KEY = process.env.OPENAI_API_KEY
  if (!OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY is not set' })

  const sdpOffer = await getRawBody(req)
  if (!sdpOffer.trim()) return res.status(400).json({ error: 'Expected SDP offer body' })

  const baseInstructions = byteInstructions()
  const goalsHeader = req.headers['x-byte-goals']?.trim()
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
module.exports = handler
module.exports.default = handler