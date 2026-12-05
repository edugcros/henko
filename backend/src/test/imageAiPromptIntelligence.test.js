import { jest } from '@jest/globals'

const mockGeminiRequest = jest.fn()

jest.unstable_mockModule('../services/ai/geminiHttpClient.js', () => ({
  postGeminiGenerateContent: mockGeminiRequest,
}))

jest.unstable_mockModule('../services/ai/geminiModels.js', () => ({
  getModelChainForCredential: () => ['gemini-text-test'],
  isModelDeadForCredential: () => false,
  isModelUnavailable: () => false,
  markModelDeadForCredential: jest.fn(),
  resolveTextModel: () => 'gemini-text-test',
}))

jest.unstable_mockModule('../services/ai/aiUsageMetadata.js', () => ({
  readUsage: json => json?.usageMetadata || null,
}))

jest.unstable_mockModule('../services/ai/backgroundRemoval.js', () => ({
  removeBackgroundLocal: jest.fn(),
  isLocalBackgroundRemovalEnabled: () => false,
  isBackgroundRemovalMemoryError: () => false,
}))

jest.unstable_mockModule('../services/ai/cloudflareHttpClient.js', () => ({
  postCloudflareWorkersAi: jest.fn(),
  postCloudflareWorkersAiMultipart: jest.fn(),
}))

const { optimizeImageEditPrompt } = await import('../services/imageAiService.js')

const IMAGE = Buffer.from('normalized-png-image')
const USAGE = { inputTokens: 120, outputTokens: 45, totalTokens: 165 }

const successfulResponse = text => ({
  response: { ok: true, status: 200 },
  data: {
    candidates: [{ content: { parts: [{ text }] } }],
    usageMetadata: USAGE,
  },
  rawBody: '',
})

describe('imageAiService · interpretación visual del prompt', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGeminiRequest.mockResolvedValue(
      successfulResponse('Remove the beard and add a short early-1900s mustache. Preserve identity and all other facial details.'),
    )
  })

  test('envía imagen e instrucción a Gemini y registra el consumo antes de devolver el prompt', async () => {
    const onUsage = jest.fn().mockResolvedValue(true)

    const result = await optimizeImageEditPrompt(
      IMAGE,
      'Sacale la barba y dejale un bigote antiguo.',
      'AIza-platform-test',
      onUsage,
    )

    expect(result).toContain('Remove the beard')
    expect(mockGeminiRequest).toHaveBeenCalledTimes(1)

    const request = mockGeminiRequest.mock.calls[0][0]
    const parts = request.payload.contents[0].parts
    expect(request.model).toBe('gemini-text-test')
    expect(parts[0].inlineData).toEqual({
      mimeType: 'image/png',
      data: IMAGE.toString('base64'),
    })
    expect(parts[1].text).toContain('Sacale la barba')
    expect(parts[1].text).toContain('Do not bypass')

    expect(onUsage).toHaveBeenCalledWith({
      model: 'gemini-text-test',
      requestedModel: 'gemini-text-test',
      requestedProvider: 'gemini',
      usage: USAGE,
    })
  })

  test('si Gemini texto no está disponible, conserva el prompt original sin bloquear la edición', async () => {
    mockGeminiRequest.mockResolvedValueOnce({
      response: { ok: false, status: 429 },
      data: {},
      rawBody: 'quota exceeded',
    })
    const onUsage = jest.fn()

    const result = await optimizeImageEditPrompt(
      IMAGE,
      'Cambiar el fondo por una playa.',
      'AIza-platform-test',
      onUsage,
    )

    expect(result).toBe('Cambiar el fondo por una playa.')
    expect(onUsage).not.toHaveBeenCalled()
  })

  test('no realiza llamadas Gemini sin clave o callback de contabilización', async () => {
    const original = 'Cambiar el fondo por una playa.'

    await expect(optimizeImageEditPrompt(IMAGE, original, null, jest.fn())).resolves.toBe(original)
    await expect(optimizeImageEditPrompt(IMAGE, original, 'AIza-platform-test', null)).resolves.toBe(original)

    expect(mockGeminiRequest).not.toHaveBeenCalled()
  })

  test('falla cerrado si Gemini responde sin metadatos de consumo', async () => {
    mockGeminiRequest.mockResolvedValueOnce({
      response: { ok: true, status: 200 },
      data: { candidates: [{ content: { parts: [{ text: 'A precise edit instruction.' }] } }] },
      rawBody: '',
    })

    await expect(
      optimizeImageEditPrompt(IMAGE, 'Cambiar el fondo.', 'AIza-platform-test', jest.fn()),
    ).rejects.toMatchObject({
      code: 'AI_PROMPT_ACCOUNTING_FAILED',
      statusCode: 503,
      expose: true,
    })
  })

  test('falla cerrado si no se puede registrar el consumo de la interpretación', async () => {
    const onUsage = jest.fn().mockRejectedValue(new Error('MongoDB unavailable'))

    await expect(
      optimizeImageEditPrompt(IMAGE, 'Cambiar el fondo.', 'AIza-platform-test', onUsage),
    ).rejects.toMatchObject({
      code: 'AI_PROMPT_ACCOUNTING_FAILED',
      statusCode: 503,
      expose: true,
    })
  })
})
