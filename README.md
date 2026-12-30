# BYTEREPO

Monorepo for **Byte** (AI nutrition / voice meal logging) and its related frontends.

## Project structure

| Directory | Purpose |
|-----------|---------|
| **`app/`** | Main Byte web app (React + Vite + TypeScript). Deploy with **Netlify** (root `netlify.toml`, `base = app`). |
| **`netlify/functions/`** | **Netlify serverless:** `realtime-session` + `meal-parse`. Set **`OPENAI_API_KEY`** in Netlify site env. (The root **`api/`** folder mirrors the same handlers for other hosts if you need them.) |
| **`realtime-proxy/`** | Optional long-running Node server (SDP relay + meal-parse) for **local dev** or **Railway/Render** if you do not use Netlify functions. |
| **`website/`** | Separate marketing / site project (if used). |
| **`fifi-cursor-app/`** | Additional app / experiment. |

## Run locally

### 1. Backend (`realtime-proxy`)

```bash
cd realtime-proxy
cp .env.example .env   # add your real OPENAI_API_KEY in .env (never commit .env)
npm install
npm start
```

Default URL: **http://localhost:5050** (`PORT` is configurable).

Set **`OPENAI_API_KEY`** in the shell or in `realtime-proxy/.env` (`npm start` loads it via `dotenv`).

### 2. Frontend (`app`)

```bash
cd app
cp .env.example .env   # optional; see env vars below
npm install
npm run dev
```

Vite dev server proxies **`/realtime/session`** and **`/meal-parse`** to **`http://localhost:5050`** so you can use path-only URLs in `.env`.

## Environment variables

### `app/` (client — only non-secret URLs)

Set in **Netlify** site environment (or `app/.env.local` locally). **Never** put `OPENAI_API_KEY` in `VITE_*`; those values are embedded in the browser bundle.

| Variable | Example (local) | Description |
|----------|-----------------|-------------|
| `VITE_REALTIME_SESSION_URL` | `/realtime/session` or `https://your-api.example.com/realtime/session` | POST endpoint for WebRTC SDP relay. |
| `VITE_MEAL_PARSE_URL` | `/meal-parse` or `https://your-api.example.com/meal-parse` | POST JSON `{ transcript }` → `{ items }`. |
| `VITE_BYTE_APP_API_KEY` | (same as server `BYTE_APP_API_KEY`) | Sent as `X-Byte-App-Key`. Public in the Vite bundle; not the OpenAI secret. |

Production (**Netlify**): use path-only URLs **`/realtime/session`** and **`/meal-parse`** (rewrites in `app/public/_redirects` → `netlify/functions/`). Add **`OPENAI_API_KEY`**, **`BYTE_APP_API_KEY`**, **`SUPABASE_URL`**, **`REQUIRE_APP_AUTH`**, **`ALLOWED_ORIGINS`**, and **`VITE_BYTE_APP_API_KEY`** (and optional `OPENAI_MEAL_PARSE_MODEL`, `OPENAI_REALTIME_*`, `BYTE_REALTIME_INSTRUCTIONS`) under **Site configuration → Environment variables** so functions can call OpenAI and check who is calling.

Production (**external proxy**): use full **HTTPS** URLs pointing at **`realtime-proxy`** on Railway/Render/etc.

### `realtime-proxy/` (server — secrets only here)

| Variable | Description |
|----------|-------------|
| `OPENAI_API_KEY` | **Required.** OpenAI API key; set on Railway/Render or in shell. |
| `BYTE_APP_API_KEY` | Shared app key. The apps send it as `X-Byte-App-Key`. |
| `SUPABASE_URL` | Your Supabase project URL. Sign-in tokens from this project are accepted, and no others. |
| `REQUIRE_APP_AUTH` | Default `false`: a missing or wrong app key or sign-in is logged, and the request goes ahead. `true`: it's rejected with `401`. See [Turning on app auth](#turning-on-app-auth). |
| `SUPABASE_JWT_SECRET` | Optional. Only for a project that still signs tokens with the legacy JWT secret. |
| `PORT` | Optional; default `5050`. |
| `OPENAI_REALTIME_MODEL` | Optional; default `gpt-realtime-2.1` (the full model, on purpose). |
| `OPENAI_REALTIME_VOICE` | Optional; default `marin`. |
| `ALLOWED_ORIGINS` | Comma-separated CORS allowlist. Do not use `*`. Native clients with no `Origin` header are allowed. |
| `BYTE_RATE_LIMIT_WINDOW_MS` | Optional; default `60000`. |
| `BYTE_REALTIME_RATE_LIMIT_MAX` | Optional; default `20` voice sessions per user per window. |
| `BYTE_MEAL_PARSE_RATE_LIMIT_MAX` | Optional; default `60` meal parses per user per window. |

See **`realtime-proxy/.env.example`** and **`app/.env.example`**.

### Turning on app auth

Every paid request carries two headers: `X-Byte-App-Key`, and `Authorization: Bearer <the user's Supabase access token>`. The voice proxy, the Python meal-parse service and the serverless functions all check them the same way. Tokens are checked on the server itself with Supabase's public keys, so no request waits for a call to Supabase.

1. Deploy the servers with `BYTE_APP_API_KEY`, `SUPABASE_URL` and `REQUIRE_APP_AUTH=false`. Nothing is rejected yet. Each request that would have been is logged with the reason: `[byte-auth] would reject POST /realtime/session: token_missing`.
2. Ship the apps with the app key: `Secrets.byteAppKey` in the iPhone app, `VITE_BYTE_APP_API_KEY` on the web.
3. Once the log shows no more `would reject` lines from people using the app, set `REQUIRE_APP_AUTH=true`. To undo it, set it back to `false`.

To see how long the check takes, look at the `Server-Timing` header: `curl -si https://your-proxy/realtime/config | grep -i server-timing`.

Run the tests with `npm test` in `realtime-proxy/` and `python -m unittest` in `api-testing/USDA-API/`.

## Deployment

- **Netlify:** Link the GitHub repo; **`netlify.toml`** sets **`base = "app"`**, build **`npm ci && npm run build`**, publish **`dist`**. Functions live in **`netlify/functions/`**; **`app/public/_redirects`** maps **`/realtime/session`** and **`/meal-parse`** to them before the SPA fallback. **Step-by-step env + verification:** [`docs/NETLIFY_DEPLOY.md`](docs/NETLIFY_DEPLOY.md).
- **Backend only (`realtime-proxy/`)** → **Railway** or **Render** if you prefer not to use serverless: set **`OPENAI_API_KEY`**, **`BYTE_APP_API_KEY`**, **`SUPABASE_URL`**, **`REQUIRE_APP_AUTH`**, and **`ALLOWED_ORIGINS`**, expose HTTPS, then set **`VITE_REALTIME_SESSION_URL`** / **`VITE_MEAL_PARSE_URL`** / **`VITE_BYTE_APP_API_KEY`** to that host.

## Scripts (repo root)

```bash
npm run dev:app       # vite dev in app/
npm run build:app     # production build in app/
```

Do **not** commit **`.env`**, **`.env.local`**, or **`realtime-proxy/.env`**. They are listed in the root **`.gitignore`**.
