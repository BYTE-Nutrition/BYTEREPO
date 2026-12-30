# Realtime session API (OpenAI WebRTC proxy)

The Byte app can open a **live voice session** (mic → OpenAI Realtime → spoken replies) using **WebRTC**. Your **OpenAI API key stays on the server** only. The client sets `VITE_REALTIME_SESSION_URL` to the **full URL** of your proxy endpoint (no secrets in the bundle).

This mirrors the security model of [MEAL_PARSE_API.md](./MEAL_PARSE_API.md): the browser talks only to **your** backend; your backend talks to OpenAI.

## Transport: unified SDP relay

Byte uses OpenAI’s **unified interface** ([Realtime WebRTC guide](https://platform.openai.com/docs/guides/realtime-webrtc)):

1. The app creates a WebRTC offer (SDP) and `POST`s the raw SDP body to your URL.
2. Your server forwards that SDP plus a **session** JSON (model, instructions, audio) to `https://api.openai.com/v1/realtime/calls` with `Authorization: Bearer <OPENAI_API_KEY>`.
3. Your server returns the SDP **answer** text to the app.
4. The app completes the peer connection; audio and the `oai-events` data channel flow between the browser and OpenAI.

The browser **never** receives your standard API key.

## Endpoint

- **Method:** `POST`
- **URL:** Whatever you set in `VITE_REALTIME_SESSION_URL` (e.g. `https://api.example.com/realtime/session`)
- **Content-Type:** `application/sdp` (or `text/plain` if your framework maps it)
- **Body:** Raw WebRTC **offer** SDP string (not JSON).
- **Who is calling** (`GET /realtime/config` checks these too):
  - `X-Byte-App-Key` — must match the server's `BYTE_APP_API_KEY`.
  - `Authorization: Bearer <access token>` — the signed-in user's current Supabase access token. The server checks it with Supabase's public keys, without calling Supabase.
  - While the server's `REQUIRE_APP_AUTH` isn't `true`, a problem with either is only logged. When to turn it on: [README](../../README.md#turning-on-app-auth).
- **Optional headers:** `X-Byte-Goals` — numeric daily goals only, max 120 characters, in the exact form `User's daily goals: 1800 kcal, 140g protein, 180g carbs, 60g fat.` Arbitrary free text is ignored and is **not** appended to Realtime instructions.
- **CORS:** Set `ALLOWED_ORIGINS` to explicit browser origins (comma-separated). Do not use `*`. Native iOS clients with no `Origin` header are allowed. Allow the headers `Authorization`, `X-Byte-Goals` and `X-Byte-App-Key`.
- **Rate limit:** 20 sessions a minute per signed-in user by default. Over limit → `429` with `Retry-After`. Requests without a valid sign-in are counted by IP address instead. Counts are kept in memory, so a restart clears them.

## Success response

**Status:** `200`

**Content-Type:** `application/sdp` (or `text/plain`)

**Body:** Raw WebRTC **answer** SDP string from OpenAI (pass through unchanged).

## Error responses

Return **non-200** with a short JSON or plain-text message if session creation fails (missing API key, OpenAI error, invalid SDP). The app surfaces a generic error and can fall back to Web Speech + meal parse.

Example:

```json
{ "error": "Failed to create realtime session" }
```

A refused caller also gets a `code`. `error` is written for the user; `code` is for the app.

| Status | `code` | What to do |
| ------ | ------ | ---------- |
| `401`  | `app_key_missing`, `app_key_wrong` | Update the app: this build has no key, or the wrong one. |
| `401`  | `token_missing`, `token_expired`, or another `token_…` | Refresh the access token and try once more, then ask the user to sign in. |
| `429`  | `rate_limited` | Wait `Retry-After` seconds. |
| `503`  | `server_not_ready` | Check the server: a setting is missing, or it couldn't load Supabase's public keys. |

## Server environment

| Variable            | Required | Notes |
| ------------------- | -------- | ----- |
| `OPENAI_API_KEY`    | yes      | Standard org/project key; **never** exposed to the client. |
| `BYTE_APP_API_KEY`  | yes in production | Shared app key. Clients send it as `X-Byte-App-Key`. |
| `SUPABASE_URL`      | yes in production | Sign-in tokens from this Supabase project are accepted, and no others. |
| `REQUIRE_APP_AUTH`  | no       | `true` rejects callers without a valid app key and sign-in. Default `false` only logs them. |
| `ALLOWED_ORIGINS`   | yes for browser clients in production | Comma-separated origins. Wildcard `*` is ignored. |

Optional: `SUPABASE_JWT_SECRET` (legacy signing only), `BYTE_RATE_LIMIT_WINDOW_MS`, `BYTE_REALTIME_RATE_LIMIT_MAX`.

## Session configuration (server-side only)

Your proxy should send a `session` field in the multipart body to OpenAI alongside `sdp`, for example:

- `type`: `"realtime"`
- `model`: `gpt-realtime-2.1` (use a Realtime-capable model from OpenAI’s docs)
- `instructions`: Short system prompt positioning the assistant as Byte’s cooking / meal-logging companion
- `audio.output.voice`: e.g. `marin`
- Optionally `audio.input.transcription` if you want streamed **user** transcripts for the UI (see OpenAI Realtime transcription docs)

Recommended limits: rate limiting, max SDP size, logging without raw PII where possible.

## Client behavior

- If `VITE_REALTIME_SESSION_URL` is **unset**, Byte keeps the existing **Web Speech API** + meal-parse flow (no regression).
- If set, immersive voice can use the Realtime path; on failure, the app may fall back to Web Speech.

## iOS Safari

WebRTC and autoplay policies may require a **user gesture** before audio plays; the mic tap satisfies this in typical flows.
