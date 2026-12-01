export const DEFAULT_GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

const clean = value => String(value || '').trim()

const normalizeBaseUrl = value => {
  const raw = clean(value) || DEFAULT_GEMINI_API_BASE_URL
  let parsed

  try {
    parsed = new URL(raw)
  } catch {
    const error = new Error('GEMINI_API_BASE_URL inválida')
    error.code = 'AI_PROVIDER_INVALID_BASE_URL'
    throw error
  }

  if (!['https:', 'http:'].includes(parsed.protocol)) {
    const error = new Error('GEMINI_API_BASE_URL debe usar HTTP o HTTPS')
    error.code = 'AI_PROVIDER_INVALID_BASE_URL'
    throw error
  }

  let pathname = parsed.pathname
  while (pathname.endsWith('/')) pathname = pathname.slice(0, -1)
  if (pathname.endsWith('/models')) pathname = pathname.slice(0, -7)

  if (process.env.NODE_ENV === 'production') {
    const isGoogleApiHost = parsed.hostname === 'generativelanguage.googleapis.com'
    const isCanonicalGeminiPath = pathname === '/v1beta'
    const hasNoCustomPort = !parsed.port
    const hasNoUserInfo = !parsed.username && !parsed.password

    if (
      parsed.protocol !== 'https:' ||
      !isGoogleApiHost ||
      !isCanonicalGeminiPath ||
      !hasNoCustomPort ||
      !hasNoUserInfo
    ) {
      const error = new Error('GEMINI_API_BASE_URL no está permitido en producción')
      error.code = 'AI_PROVIDER_INVALID_BASE_URL'
      throw error
    }
  }

  parsed.search = ''
  parsed.hash = ''
  parsed.pathname = pathname || '/'
  return parsed.toString().replace(/\/$/, '')
}

// El endpoint se resuelve acá para que agente, visión e imágenes usen el mismo
// host configurado. Antes solo el agente leía GEMINI_API_BASE_URL.
export const resolveGeminiApiBaseUrl = (value = process.env.GEMINI_API_BASE_URL) =>
  normalizeBaseUrl(value)

export const buildGeminiGenerateContentUrl = (
  model,
  baseUrl = process.env.GEMINI_API_BASE_URL || DEFAULT_GEMINI_API_BASE_URL,
) => {
  const rawModel = clean(model)
  const normalizedModel = rawModel.startsWith('models/') ? rawModel.slice(7) : rawModel

  if (!/^[a-zA-Z0-9._-]+$/.test(normalizedModel)) {
    const error = new Error('Modelo Gemini inválido')
    error.code = 'AI_PROVIDER_INVALID_MODEL'
    throw error
  }

  return `${normalizeBaseUrl(baseUrl)}/models/${encodeURIComponent(normalizedModel)}:generateContent`
}

/**
 * Transporte HTTP común para Gemini generateContent.
 *
 * Mantiene la política de reintentos, fallback, cuota y contabilización en los
 * servicios que ya la poseen. Este módulo solo normaliza URL, credencial,
 * timeout/abort y lectura de respuesta para evitar transports divergentes.
 */
export const postGeminiGenerateContent = async ({
  model,
  apiKey,
  payload,
  signal,
  timeoutMs,
  baseUrl,
}) => {
  const key = clean(apiKey)
  if (!key) {
    const error = new Error('API key de Gemini no configurada')
    error.code = 'AI_PROVIDER_DISABLED'
    throw error
  }

  for (let index = 0; index < key.length; index += 1) {
    const code = key.charCodeAt(index)
    if (code < 0x20 || code > 0x7e) {
      const error = new Error(
        `API key Gemini contiene un carácter inválido para un header HTTP (posición ${index}, código ${code})`,
      )
      error.code = 'AI_PROVIDER_KEY_MALFORMED'
      throw error
    }
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    const error = new TypeError('Payload Gemini inválido')
    error.code = 'AI_PROVIDER_INVALID_PAYLOAD'
    throw error
  }

  const url = buildGeminiGenerateContentUrl(
    model,
    baseUrl ?? process.env.GEMINI_API_BASE_URL ?? DEFAULT_GEMINI_API_BASE_URL,
  )
  const timeoutSignal =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null
  const requestSignal =
    signal && timeoutSignal
      ? AbortSignal.any([signal, timeoutSignal])
      : signal || timeoutSignal || undefined

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'x-goog-api-key': key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    ...(requestSignal ? { signal: requestSignal } : {}),
  })

  let data = null
  let rawBody = ''

  if (typeof response.json === 'function') {
    data = await response.json().catch(() => null)
  }

  if (data !== null && data !== undefined) {
    rawBody = typeof data === 'string' ? data : JSON.stringify(data)
  } else if (typeof response.text === 'function') {
    rawBody = await response.text().catch(() => '')
    try {
      data = JSON.parse(rawBody)
    } catch {
      data = null
    }
  }

  return { response, data, rawBody }
}

