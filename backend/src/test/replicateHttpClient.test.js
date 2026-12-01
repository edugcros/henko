import { jest } from '@jest/globals'
import { fetchReplicateOutput, requestReplicate } from '../services/ai/replicateHttpClient.js'

describe('replicateHttpClient', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    jest.clearAllMocks()
  })

  test('sube multipart con Token en header, timeout y sin token en URL', async () => {
    const response = { ok: true, status: 201, json: async () => ({ urls: { get: 'https://api.replicate.com/files/file-id' } }) }
    global.fetch = jest.fn().mockResolvedValue(response)
    const form = new FormData()
    form.append('content', new Blob(['png-bytes'], { type: 'image/png' }), 'input.png')

    const result = await requestReplicate({
      token: 'replicate-test-token',
      url: 'https://api.replicate.com/v1/files',
      method: 'POST',
      body: form,
      timeoutMs: 30000,
    })

    const [url, options] = global.fetch.mock.calls[0]
    expect(url).toBe('https://api.replicate.com/v1/files')
    expect(String(url)).not.toContain('replicate-test-token')
    expect(options.headers.Authorization).toBe('Token replicate-test-token')
    expect(options.body).toBe(form)
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(result.data.urls.get).toBe('https://api.replicate.com/files/file-id')
  })

  test('envía predicción JSON y conserva método y payload', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ id: 'prediction-1', urls: { get: 'https://api.replicate.com/v1/predictions/1' } }),
    })
    const payload = { version: 'model-version', input: { image: 'https://replicate.com/file' } }

    const result = await requestReplicate({
      token: 'test-token',
      url: 'https://api.replicate.com/v1/predictions',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 30000,
    })

    const [, options] = global.fetch.mock.calls[0]
    expect(options.method).toBe('POST')
    expect(options.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Token test-token',
    })
    expect(JSON.parse(options.body)).toEqual(payload)
    expect(result.data.id).toBe('prediction-1')
  })

  test('polling usa GET autenticado y normaliza JSON', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'succeeded', output: ['https://cdn.example/image.png'] }),
    })

    const result = await requestReplicate({
      token: 'test-token',
      url: 'https://api.replicate.com/v1/predictions/1',
      timeoutMs: 10000,
    })

    expect(global.fetch.mock.calls[0][1].method).toBe('GET')
    expect(global.fetch.mock.calls[0][1].headers.Authorization).toBe('Token test-token')
    expect(result.data.status).toBe('succeeded')
  })

  test('devuelve body crudo para errores HTTP sin intentar parsear JSON', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 402,
      text: async () => 'insufficient credits',
      json: jest.fn(),
    })

    const result = await requestReplicate({
      token: 'test-token',
      url: 'https://api.replicate.com/v1/predictions',
      method: 'POST',
      body: '{}',
    })

    expect(result.response.status).toBe(402)
    expect(result.rawBody).toBe('insufficient credits')
    expect(result.data).toBeNull()
  })

  test('JSON inválido en respuesta exitosa se normaliza a null', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('invalid JSON')
      },
    })

    const result = await requestReplicate({
      token: 'test-token',
      url: 'https://api.replicate.com/v1/predictions/1',
    })

    expect(result.data).toBeNull()
    expect(result.rawBody).toBe('')
  })

  test('descarga output sin adjuntar el token de Replicate', async () => {
    const response = { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
    global.fetch = jest.fn().mockResolvedValue(response)

    const result = await fetchReplicateOutput('https://cdn.example/image.png', 20000)

    const [url, options] = global.fetch.mock.calls[0]
    expect(url).toBe('https://cdn.example/image.png')
    expect(options.headers).toBeUndefined()
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(result).toBe(response)
  })
})
