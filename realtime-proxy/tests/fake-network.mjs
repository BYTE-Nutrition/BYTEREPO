/**
 * Answers for OpenAI and Supabase, so the real handlers can run without either.
 * proxy.test.mjs preloads this into the server; serverless.test.mjs imports it.
 */
const SUPABASE_KEYS = `${process.env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`

globalThis.fetch = async (url, options) => {
  switch (url) {
    case SUPABASE_KEYS:
      return new Response(process.env.FAKE_SIGNING_KEYS)
    case 'https://api.openai.com/v1/realtime/calls':
      // Hands back what OpenAI was asked for, so a test can check it.
      return new Response(options.body.get('session'))
    case 'https://api.openai.com/v1/chat/completions': {
      const items = [{ name: 'Egg', amount: '2', calories: 140, protein: 12, carbs: 1, fat: 10 }]
      return Response.json({ choices: [{ message: { content: JSON.stringify({ items }) } }] })
    }
    default:
      throw new Error(`unexpected request to ${url}`)
  }
}
