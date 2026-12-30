/** The Netlify and Vercel copies of the two endpoints, with checking enforced. */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

import coachPrompt from '../coachPrompt.cjs'
import { APP_KEY, GOALS, makeKey, PROJECT_URL, signToken, userClaims } from './fakes.mjs'

const key = makeKey('key-1')
Object.assign(process.env, {
  OPENAI_API_KEY: 'test-openai-key',
  BYTE_APP_API_KEY: APP_KEY,
  SUPABASE_URL: PROJECT_URL,
  REQUIRE_APP_AUTH: 'true',
  FAKE_SIGNING_KEYS: JSON.stringify({ keys: [key.jwk] }),
})
for (const name of ['OPENAI_REALTIME_MODEL', 'OPENAI_REALTIME_VOICE', 'BYTE_REALTIME_INSTRUCTIONS']) delete process.env[name]
await import('./fake-network.mjs')

const netlify = async (name) => {
  const { handler } = await import(`../../netlify/functions/${name}.mjs`)
  return async (headers, body) => {
    const reply = await handler({ httpMethod: 'POST', headers, body })
    return { status: reply.statusCode, body: reply.body }
  }
}

const vercel = async (name) => {
  const { default: handler } = await import(`../../api/${name}.js`)
  return async (headers, body) => {
    const req = Object.assign(Readable.from([body]), { method: 'POST', headers })
    if (name === 'meal-parse') req.body = JSON.parse(body) // Vercel parses JSON itself
    const reply = {}
    const res = {
      setHeader() {},
      status: (status) => Object.assign(res, { statusCode: status }),
      send: (text) => Object.assign(reply, { status: res.statusCode ?? 200, body: text }),
      json: (value) => res.send(JSON.stringify(value)),
    }
    await handler(req, res)
    return reply
  }
}

const signedIn = { 'x-byte-app-key': APP_KEY, authorization: `Bearer ${signToken(key, userClaims())}` }

for (const [host, voice, meal] of [
  ['Netlify', await netlify('realtime-session'), await netlify('meal-parse')],
  ['Vercel', await vercel('realtime/session'), await vercel('meal-parse')],
]) {
  test(`${host}: refuses strangers`, async () => {
    assert.equal((await voice({}, 'v=0 offer')).status, 401)
    assert.equal((await meal({}, '{"transcript":"two eggs"}')).status, 401)
  })

  test(`${host}: serves the app, with the same prompt and model as Render`, async () => {
    const reply = await voice({ ...signedIn, 'x-byte-goals': GOALS }, 'v=0 offer')
    assert.equal(reply.status, 200)
    const session = JSON.parse(reply.body)
    assert.equal(session.model, 'gpt-realtime-2.1')
    assert.equal(session.instructions, `${coachPrompt.DEFAULT_BYTE_INSTRUCTIONS}\n\n${GOALS}`)
    const { items } = JSON.parse((await meal(signedIn, '{"transcript":"two eggs"}')).body)
    assert.equal(items[0].name, 'Egg')
  })
}
