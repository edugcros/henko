import { jest } from '@jest/globals'
import {
  buildGeminiGenerateContentUrl,
  postGeminiGenerateContent,
} from '../services/ai/geminiHttpClient.js'

describe('geminiHttpClient', () => {
  const fetchOriginal = global.fetch
  const baseUrlOriginal = process.env.GEMINI_API_BASE_URL

  afterEach(() => {
    global.fetch = fetchOriginal
    process.env.NODE_ENV = 'test'
    if (baseUrlOriginal === undefined) delete process.env.GEMINI_API_BASE_URL
    else process.env.GEMINI_API_BASE_URL = baseUrlOriginal
  })

  test('construye URL de generateContent y normaliza models/', () => {
    expect(
      buildGeminiGenerateContentUrl(
        'models/gemini-3.1-flash-lite',
        'https://generativelanguage.googleapis.com/v1beta/models/',
      ),
    ).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
    )
  })

  test('todos los callers usan GEMINI_API_BASE_URL desde el transporte común', () => {
    process.env.GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/'

    expect(buildGeminiGenerateContentUrl('gemini-3.1-flash-lite')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
    )
  })

  test('envía la API key solo en header y devuelve response/data', async () => {
    const data = { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }
    const response = { ok: true, status: 200, json: jest.fn().mockResolvedValue(data) }
    global.fetch = jest.fn().mockResolvedValue(response)

    const result = await postGeminiGenerateContent({
      model: 'gemini-3.1-flash-lite',
      apiKey: 'secret-api-key',
      payload: { contents: [{ role: 'user', parts: [{ text: 'test' }] }] },
    })

    expect(global.fetch).toHaveBeenCalledTimes(1)
    const [url, options] = global.fetch.mock.calls[0]
    expect(url).not.toContain('secret-api-key')
    expect(options.headers['x-goog-api-key']).toBe('secret-api-key')
    expect(options.method).toBe('POST')
    expect(JSON.parse(options.body).contents[0].parts[0].text).toBe('test')
    expect(result).toEqual({ response, data, rawBody: JSON.stringify(data) })
  })

  test('combina AbortSignal externo con timeout', async () => {
    const response = { ok: true, status: 200, json: jest.fn().mockResolvedValue({}) }
    global.fetch = jest.fn().mockResolvedValue(response)
    const controller = new AbortController()

    await postGeminiGenerateContent({
      model: 'gemini-3.1-flash-lite',
      apiKey: 'secret-api-key',
      payload: { contents: [] },
      signal: controller.signal,
      timeoutMs: 5000,
    })

    expect(global.fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
  })

  test('rechaza API key ausente antes de realizar la petición', async () => {
    global.fetch = jest.fn()

    await expect(
      postGeminiGenerateContent({
        model: 'gemini-3.1-flash-lite',
        apiKey: '',
        payload: { contents: [] },
      }),
    ).rejects.toMatchObject({ code: 'AI_PROVIDER_DISABLED' })

    expect(global.fetch).not.toHaveBeenCalled()
  })

  test('conserva errores de respuestas de texto no JSON', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => 'quota exceeded',
    })

    const result = await postGeminiGenerateContent({
      model: 'gemini-3.1-flash-lite',
      apiKey: 'secret-api-key',
      payload: { contents: [] },
    })

    expect(result.rawBody).toBe('quota exceeded')
    expect(result.data).toBeNull()
  })

  test('rechaza caracteres inválidos en la credencial sin exponerla', async () => {
    global.fetch = jest.fn()

    await expect(
      postGeminiGenerateContent({
        model: 'gemini-3.1-flash-lite',
        apiKey: 'key-secret-ñ',
        payload: { contents: [] },
      }),
    ).rejects.toMatchObject({ code: 'AI_PROVIDER_KEY_MALFORMED' })

    expect(global.fetch).not.toHaveBeenCalled()
  })

  test('rechaza nombres de modelo que podrían alterar la URL', () => {
    expect(() => buildGeminiGenerateContentUrl('../other')).toThrow(
      'Modelo Gemini inválido',
    )
  })

  test('en producción solo admite el host oficial de Gemini, no cualquier googleapis.com', () => {
    process.env.NODE_ENV = 'production'

    expect(() =>
      buildGeminiGenerateContentUrl('gemini-3.1-flash-lite', 'https://evil.googleapis.com/v1beta'),
    ).toThrow('GEMINI_API_BASE_URL no está permitido en producción')
  })

  test('en producción acepta únicamente la ruta API v1beta canónica', () => {
    process.env.NODE_ENV = 'production'

    expect(
      buildGeminiGenerateContentUrl(
        'gemini-3.1-flash-lite',
        'https://generativelanguage.googleapis.com/v1beta/models/',
      ),
    ).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
    )

    expect(() =>
      buildGeminiGenerateContentUrl(
        'gemini-3.1-flash-lite',
        'https://generativelanguage.googleapis.com/incorrecto/v1beta',
      ),
    ).toThrow('GEMINI_API_BASE_URL no está permitido en producción')
  })

  test('en producción rechaza puertos y userinfo personalizados', () => {
    process.env.NODE_ENV = 'production'

    expect(() =>
      buildGeminiGenerateContentUrl(
        'gemini-3.1-flash-lite',
        'https://generativelanguage.googleapis.com:8443/v1beta',
      ),
    ).toThrow('GEMINI_API_BASE_URL no está permitido en producción')
    expect(() =>
      buildGeminiGenerateContentUrl(
        'gemini-3.1-flash-lite',
        'https://user:password@generativelanguage.googleapis.com/v1beta',
      ),
    ).toThrow('GEMINI_API_BASE_URL no está permitido en producción')
  })

  test('en producción no permite enviar credenciales a un host no Google', () => {
    process.env.NODE_ENV = 'production'

    expect(() =>
      buildGeminiGenerateContentUrl('gemini-3.1-flash-lite', 'https://example.com/v1beta'),
    ).toThrow('GEMINI_API_BASE_URL no está permitido en producción')
  })
})
