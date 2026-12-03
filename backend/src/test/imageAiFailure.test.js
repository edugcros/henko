// El editor debe recibir un error seguro cuando el proveedor con cuota gratuita
// no está disponible; no debe exponer secretos ni sugerir una facturación Gemini.
import { jest } from '@jest/globals'

jest.unstable_mockModule('../services/ai/backgroundRemoval.js', () => ({
  removeBackgroundLocal: jest.fn(),
  isLocalBackgroundRemovalEnabled: () => false,
  isBackgroundRemovalMemoryError: error =>
    error?.code === 'RMBG_INSUFFICIENT_MEMORY' ||
    error?.code === 'RMBG_UNKNOWN_MEMORY_LIMIT',
}))

const mockGeminiRequest = jest.fn()
const mockCloudflareRequest = jest.fn()
jest.unstable_mockModule('../services/ai/geminiHttpClient.js', () => ({
  postGeminiGenerateContent: mockGeminiRequest,
}))
jest.unstable_mockModule('../services/ai/cloudflareHttpClient.js', () => ({
  postCloudflareWorkersAi: mockCloudflareRequest,
  postCloudflareWorkersAiMultipart: jest.fn(),
}))

const { describeImageGenerationFailure, generateVariation } = await import('../services/imageAiService.js')

describe('imageAiService · contabilización de optimización Gemini', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGeminiRequest.mockResolvedValue({
      response: { ok: true },
      data: {
        candidates: [{ content: { parts: [{ text: 'studio background, soft light' }] } }],
        usageMetadata: {
          promptTokenCount: 24,
          candidatesTokenCount: 12,
          totalTokenCount: 36,
        },
      },
      rawBody: '',
    })
  })

  test('no llama a Gemini cuando falta el callback contable', async () => {
    await expect(
      generateVariation(Buffer.from('not-an-image'), 'fondo claro', 'image/png', {
        apiKey: 'AIza-test',
      }),
    ).rejects.toBeDefined()

    expect(mockGeminiRequest).not.toHaveBeenCalled()
    expect(mockCloudflareRequest).not.toHaveBeenCalled()
  })

  test('aborta la generación si falla el registro contable del prompt', async () => {
    await expect(
      generateVariation(Buffer.from('not-an-image'), 'fondo claro', 'image/png', {
        apiKey: 'AIza-test',
        onPromptUsage: async () => {
          throw new Error('MongoDB temporalmente no disponible')
        },
      }),
    ).rejects.toMatchObject({
      code: 'AI_PROMPT_ACCOUNTING_FAILED',
      statusCode: 503,
      expose: true,
    })

    expect(mockGeminiRequest).toHaveBeenCalledTimes(1)
    expect(mockCloudflareRequest).not.toHaveBeenCalled()
  })

  test('aborta si Gemini responde sin usageMetadata y no llama a Cloudflare', async () => {
    mockGeminiRequest.mockResolvedValueOnce({
      response: { ok: true },
      data: { candidates: [{ content: { parts: [{ text: 'studio background' }] } }] },
      rawBody: '',
    })

    const onPromptUsage = jest.fn()
    await expect(
      generateVariation(Buffer.from('not-an-image'), 'fondo claro', 'image/png', {
        apiKey: 'AIza-test',
        onPromptUsage,
      }),
    ).rejects.toMatchObject({
      code: 'AI_PROMPT_ACCOUNTING_FAILED',
      statusCode: 503,
      expose: true,
    })

    expect(onPromptUsage).not.toHaveBeenCalled()
    expect(mockCloudflareRequest).not.toHaveBeenCalled()
  })
})

describe('imageAiService · disponibilidad de generación gratuita', () => {
  test('informa que la generación no está disponible y no cobra cuota', () => {
    const failure = describeImageGenerationFailure()

    expect(failure.statusCode).toBe(503)
    expect(failure.message).toMatch(/no está disponible/)
    expect(failure.message).toMatch(/No se descontó de tu cupo/)
    expect(failure.message).not.toMatch(/GEMINI|facturación de Google|API key/i)
  })

  test('la acción de plataforma apunta a credenciales y asignación Cloudflare', () => {
    const failure = describeImageGenerationFailure()

    expect(failure.platformAction).toMatch(/CLOUDFLARE_ACCOUNT_ID/)
    expect(failure.platformAction).toMatch(/CLOUDFLARE_AI_API_TOKEN/)
    expect(failure.platformAction).toMatch(/Workers AI/)
  })
})
