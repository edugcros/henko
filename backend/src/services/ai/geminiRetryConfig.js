/**
 * Normaliza el máximo de intentos de Gemini Vision.
 *
 * GEMINI_MAX_RETRIES se interpreta como cantidad total de intentos, tal como
 * lo consume withRetry. Se permite 1 para evitar reintentos adicionales cuando
 * el entorno lo solicita explícitamente.
 */
export const resolveGeminiMaxRetries = (source = process.env) => {
  const raw = source.GEMINI_MAX_RETRIES
  const parsed = raw === undefined || raw === null || String(raw).trim() === '' ? 3 : Number(raw)
  const fallback = Number.isFinite(parsed) ? parsed : 3
  return Math.min(Math.max(Math.trunc(fallback), 1), 5)
}
