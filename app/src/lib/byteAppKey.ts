import { supabase } from '@/lib/supabase'

/**
 * Tells BYTE's servers who is calling: the shared app key, and the signed-in
 * user's access token. Supabase refreshes an expired token first.
 */
export async function byteAppAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {}
  // Public: Vite embeds VITE_* in the bundle. It isn't the OpenAI secret.
  const key = import.meta.env.VITE_BYTE_APP_API_KEY?.trim()
  if (key) headers['X-Byte-App-Key'] = key
  const { data } = await supabase.auth.getSession()
  if (data.session) headers.Authorization = `Bearer ${data.session.access_token}`
  return headers
}
