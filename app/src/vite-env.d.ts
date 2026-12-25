/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_MEAL_PARSE_URL?: string
  /** When "1"/"true"/"yes", never use client-side FOODS fallback—meal-parse only. */
  readonly VITE_MEAL_PARSE_STRICT?: string
  /** Full URL of your OpenAI Realtime SDP relay (see app/docs/REALTIME_SESSION_API.md) */
  readonly VITE_REALTIME_SESSION_URL?: string
  /** Public shared app key sent as X-Byte-App-Key. Must match server BYTE_APP_API_KEY. */
  readonly VITE_BYTE_APP_API_KEY?: string
  /** Supabase project URL — from Supabase dashboard → Settings → API */
  readonly VITE_SUPABASE_URL: string
  /** Supabase anon/public key — from Supabase dashboard → Settings → API */
  readonly VITE_SUPABASE_ANON_KEY: string
  /** PostHog project API key — from PostHog → Project Settings → Project API key */
  readonly VITE_POSTHOG_KEY?: string
  /** PostHog ingestion host — defaults to https://us.i.posthog.com */
  readonly VITE_POSTHOG_HOST?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
