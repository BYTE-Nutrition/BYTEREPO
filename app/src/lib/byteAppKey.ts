/**
 * Shared app key sent to BYTE backends as `X-Byte-App-Key`.
 * This is a public client identifier (Vite embeds `VITE_*` in the bundle), not the OpenAI secret.
 */
export function byteAppAuthHeaders(): Record<string, string> {
  const key = import.meta.env.VITE_BYTE_APP_API_KEY?.trim()
  return key ? { 'X-Byte-App-Key': key } : {}
}
