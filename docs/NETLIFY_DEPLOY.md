# Netlify: voice (OpenAI Realtime) + meal parse + Render (USDA)

Voice and meal parsing use **different** backends. **Render** is only for the optional **USDA** Python API; **OpenAI live voice** uses **Netlify Functions** in this repo (no Render required for voice).

## 1. Netlify environment variables (checklist)

In **Netlify** → your site → **Site configuration** → **Environment variables**:

### Required for OpenAI **live voice** (Realtime)

| Variable | Scopes | Value |
|----------|--------|--------|
| **`OPENAI_API_KEY`** | All (or at least **Functions** + any scope Netlify uses for serverless) | Your OpenAI secret key |
| **`BYTE_APP_API_KEY`** | Functions | Shared app key. Clients send it as `X-Byte-App-Key`. |
| **`SUPABASE_URL`** | Functions | Same project as `VITE_SUPABASE_URL`. Sign-in tokens from this project are accepted, and no others. |
| **`REQUIRE_APP_AUTH`** | Functions | `false` logs a missing or wrong app key or sign-in and lets the request through. `true` rejects it with `401`. When to turn it on: [README](../README.md#turning-on-app-auth). |
| **`ALLOWED_ORIGINS`** | Functions | Comma-separated browser origins. Do not use `*`. Native iOS clients with no `Origin` header are still allowed. |
| **`VITE_BYTE_APP_API_KEY`** | Build | Same value as `BYTE_APP_API_KEY`. Vite embeds this in the client bundle so the app can send `X-Byte-App-Key`. |

Without `OPENAI_API_KEY`, `/.netlify/functions/realtime-session` cannot call OpenAI. With `REQUIRE_APP_AUTH=true` but no `BYTE_APP_API_KEY` or `SUPABASE_URL`, no request can pass, and those functions return **503**.

### Required for the **browser build** (Vite embeds these)

Set for **Production** (and **Preview** if you use branch deploys). After changing, **trigger a new deploy** so Vite bakes them in.

| Variable | Example | Description |
|----------|---------|-------------|
| **`VITE_REALTIME_SESSION_URL`** | `/realtime/session` | Same-origin path; [`app/public/_redirects`](../app/public/_redirects) sends it to `realtime-session` function. |
| **`VITE_MEAL_PARSE_URL`** | `/meal-parse` **or** full Render URL (below) | Same-origin `/meal-parse` → Netlify **OpenAI-only** function. Full `https://…onrender.com/meal-parse` → **USDA** service on Render. |
| **`VITE_SUPABASE_URL`** | `https://….supabase.co` | Auth + cloud sync |
| **`VITE_SUPABASE_ANON_KEY`** | `sb_publishable_…` | Supabase anon key |
| **`VITE_BYTE_APP_API_KEY`** | (same as `BYTE_APP_API_KEY`) | Sent as `X-Byte-App-Key` on `/realtime/session` and `/meal-parse`. |

Optional: `VITE_POSTHOG_KEY`, `VITE_MEAL_PARSE_STRICT`, `OPENAI_REALTIME_MODEL`, `OPENAI_REALTIME_VOICE`, `OPENAI_MEAL_PARSE_MODEL`, `BYTE_REALTIME_INSTRUCTIONS` (function env; same screen).

**Redeploy** after any change to `VITE_*` or `OPENAI_API_KEY`.

---

## 2. Verify Realtime relay (DevTools)

1. Open your **production** Netlify URL, sign in, go to **Voice**, start **live coach** (Realtime).
2. **DevTools** → **Network** → find **`realtime`** or the request whose URL ends with **`/realtime/session`** (method **POST**).
3. **Success:** Response **Content-Type** is **`application/sdp`** (SDP answer). Status **200**.
4. **Wrong:** Response is **HTML** (often `text/html`) — SPA fallback is winning; confirm deploy includes [`app/public/_redirects`](../app/public/_redirects) and [`netlify/functions/realtime-session.mjs`](../netlify/functions/realtime-session.mjs).
5. **Wrong:** **401/500/503** — open **Netlify** → **Functions** → **realtime-session** logs; the `[byte-auth]` lines give the reason. Confirm **`OPENAI_API_KEY`**, **`BYTE_APP_API_KEY`** and **`SUPABASE_URL`** are set, and that the browser build has matching **`VITE_BYTE_APP_API_KEY`**.

---

## 3. USDA meal parse on **Render** (optional)

If the Python service is deployed (e.g. `https://byterepo.onrender.com`):

1. **Netlify** build env:  
   **`VITE_MEAL_PARSE_URL=https://byterepo.onrender.com/meal-parse`**  
   (replace host with your real Render web service URL.)

2. **Render** → service → **Environment**:  
   **`BYTE_APP_API_KEY`**, **`SUPABASE_URL`** and **`REQUIRE_APP_AUTH`** = the same as on Netlify.  
   **`MEAL_PARSE_CORS_ORIGINS`** = every **browser origin** that will call this API, comma-separated (spaces after commas are fine). Do **not** use `*`. Examples:
   - Netlify only: `https://your-site.netlify.app`
   - Netlify **and** local Vite: `https://your-site.netlify.app,http://localhost:5173`  
   If `http://localhost:5173` is missing, **`npm run dev`** will hit a CORS error while production may still work. **Alternative (no Render CORS change for localhost):** in **`app/.env.local`** set **`VITE_MEAL_PARSE_USDA_TARGET=https://…onrender.com`** (no trailing slash) and **`VITE_MEAL_PARSE_URL=/meal-parse-usda`** so Vite proxies same-origin **`/meal-parse-usda`** → Render’s **`/meal-parse`** (see **`app/.env.example`**). Restart **`npm run dev`** after editing.

3. Redeploy **Netlify** after changing `VITE_MEAL_PARSE_URL`. **Redeploy Render** (or push the Python change) after changing **`MEAL_PARSE_CORS_ORIGINS`** so the running service picks it up.

**Render** `OPENAI_API_KEY` / `USDA_API_KEY` apply only to the **Python** meal-parse app, not to Netlify voice functions.

---

## Architecture (short)

- **Voice:** Browser → `POST /realtime/session` (same host) → Netlify function → OpenAI Realtime.
- **Meal parse (Netlify default):** `POST /meal-parse` → Netlify function → OpenAI Chat Completions.
- **Meal parse (USDA):** `VITE_MEAL_PARSE_URL` → full Render URL → FastAPI on Render.

They are separate; connecting parsed items into the live coach is optional app logic, not something Render does automatically.

---

## 4. Troubleshooting

### `POST /realtime/session` → **404** (or HTML “Page not found”)

Usually **Netlify did not bundle any functions** because `[build] base = "app"` makes `[functions] directory` **relative to `app/`** — `netlify/functions` was wrong (it looked for `app/netlify/functions`). This repo uses **`directory = "../netlify/functions"`** in [`netlify.toml`](../netlify.toml) so functions are picked up from the **repo root**. After fixing, **redeploy** and check the deploy log for lines like **“Packaging Functions from …”** listing `realtime-session` and `meal-parse`.

### Supabase **`…/rest/v1/user_states` → 404**

The **`user_states`** table is missing or not exposed. In **Supabase → SQL Editor**, run:

```sql
create table if not exists public.user_states (
  id uuid references auth.users on delete cascade primary key,
  state jsonb not null,
  updated_at timestamptz default now()
);

alter table public.user_states enable row level security;

drop policy if exists "Users can manage their own state" on public.user_states;
create policy "Users can manage their own state"
  on public.user_states for all
  using (auth.uid() = id)
  with check (auth.uid() = id);
```

Then retry the app (no redeploy needed on Netlify for this part).
