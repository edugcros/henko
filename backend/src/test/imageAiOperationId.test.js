import { jest } from '@jest/globals'

const OPERATION_ID = 'op-de-la-reserva-123'
const TENANT_ID = '64b7f0000000000000000001'

const mockReserve = jest.fn()
const mockRefund = jest.fn()
const mockRecordImageCall = jest.fn()
const mockRecordImageFailure = jest.fn()
const mockRecordTokens = jest.fn()
const mockGenerate = jest.fn()
const mockStudio = jest.fn()
const mockGenerativeStatus = jest.fn()
const mockGeminiImageStatus = jest.fn()
const mockCloudflareContextEditStatus = jest.fn()
const mockGeminiPaused = jest.fn()
const mockCredentials = jest.fn(async () => ({ apiKey: 'AIzaTEST' }))

jest.unstable_mockModule('../services/ai/aiBudgetService.js', () => ({
  AI_METRICS: { IMAGE_EDITS: 'imageEdits' },
  AI_FEATURES: { IMAGE_AI: 'imageAi' },
  AI_PROVIDERS: { GEMINI: 'gemini' },
  buildBudgetDenialMessage: () => 'sin cupo',
  getAiDenialStatus: () => 402,
  refundAiBudget: mockRefund,
  reserveAiBudget: mockReserve,
  recordImageProviderCall: mockRecordImageCall,
  recordImageProviderFailure: mockRecordImageFailure,
  recordTokenSpend: mockRecordTokens,
}))

jest.unstable_mockModule('../services/imageAiService.js', () => ({
  generateVariation: mockGenerate,
  removeBackground: jest.fn(),
  createStudioImage: mockStudio,
  getGenerativeBackgroundStatus: mockGenerativeStatus,
  getGeminiImageEditStatus: mockGeminiImageStatus,
  getCloudflareContextEditStatus: mockCloudflareContextEditStatus,
  isGeminiImageEditPaused: mockGeminiPaused,
  describeImageGenerationFailure: () => ({
    statusCode: 503,
    message: 'La generación de fondos no está disponible en este momento.',
  }),
  STUDIO_STYLES: { blanco: { label: 'Blanco de estudio' } },
}))

jest.unstable_mockModule('../services/ai/backgroundRemoval.js', () => ({
  getBackgroundRemovalStatus: () => ({}),
}))

jest.unstable_mockModule('../services/ai/aiCredentialsService.js', () => ({
  invalidateTenantAiProfile: async () => undefined,
  KEY_SOURCE: { TENANT: 'tenant', PLATFORM: 'platform', NONE: 'none' },
  resolveTenantAiCredentials: mockCredentials,
}))

const { handleGenerateVariation, handleStudioBackground } =
  await import('../controller/imageAiCtrl.js')

const pedido = () => ({
  file: { buffer: Buffer.from('imagen'), mimetype: 'image/png' },
  body: { prompt: 'fondo blanco' },
  user: { tenantId: TENANT_ID },
})

const respuesta = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code
    return this
  },
  json(payload) {
    this.body = payload
    return this
  },
})

const correr = async () => {
  const res = respuesta()
  await handleGenerateVariation(pedido(), res, err => {
    if (err) throw err
  })
  return res
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGeminiPaused.mockReturnValue(false)
  mockCloudflareContextEditStatus.mockReturnValue({
    enabled: false,
    configured: false,
    available: false,
    reason: 'feature_disabled',
    provider: 'cloudflare',
    model: '@cf/black-forest-labs/flux-2-klein-9b',
  })
  mockGeminiImageStatus.mockReturnValue({
    enabled: false,
    configured: false,
    available: false,
    reason: 'feature_disabled',
    provider: 'gemini',
    model: 'gemini-3.1-flash-image',
  })
  mockGenerativeStatus.mockReturnValue({
    available: true,
    configured: true,
    retryAt: null,
    provider: 'cloudflare',
    model: '@cf/black-forest-labs/flux-1-schnell',
  })

  mockReserve.mockResolvedValue({
    allowed: true,
    operationId: OPERATION_ID,
    metric: 'imageEdits',
  })
})

describe('imageAiCtrl · los tokens de optimizar el prompt', () => {
  const usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }

  const conPrompt = resultado =>
    mockGenerate.mockImplementation(async (_buffer, _prompt, _mime, { onPromptUsage }) => {
      await onPromptUsage({ model: 'gemini-texto', usage })
      return resultado()
    })

  const esperado = expect.objectContaining({
    tenantId: TENANT_ID,
    metric: 'imageEdits',
    operationId: OPERATION_ID,
    callId: 'prompt:gemini-texto',
    provider: 'gemini',
    model: 'gemini-texto',
    usage,
  })

  test('se registran en su propia llamada de la operación', async () => {
    conPrompt(() => ({
      buffer: Buffer.from('ok'),
      contentType: 'image/png',
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-1-schnell',
    }))

    await correr()

    expect(mockRecordTokens).toHaveBeenCalledWith(esperado)
  })

  test('quedan registrados aunque la imagen falle y se devuelva la cuota', async () => {
    conPrompt(() => {
      throw Object.assign(new Error('sin capacidad'), { expose: true, statusCode: 503 })
    })

    await correr()

    expect(mockRecordTokens).toHaveBeenCalledWith(esperado)
    expect(mockRefund).toHaveBeenCalled()
  })
})


describe('imageAiCtrl · proveedor real de generación', () => {
  test('registra el fallo de Gemini cuando Cloudflare completa el fallback', async () => {
    mockGeminiImageStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'gemini',
      model: 'gemini-3.1-flash-image',
    })
    mockCloudflareContextEditStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
    })
    mockGenerate.mockResolvedValue({
      buffer: Buffer.from('ok'),
      contentType: 'image/png',
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
      providerAttempts: [{
        provider: 'gemini',
        model: 'gemini-3.1-flash-image',
        ok: false,
        statusCode: 429,
        errorCode: 'IMAGE_EDIT_FAILED',
      }],
    })

    const res = await correr()

    expect(res.body.success).toBe(true)
    expect(mockRecordImageFailure).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      operationId: OPERATION_ID,
      provider: 'gemini',
      requestedProvider: 'gemini',
      requestedModel: 'gemini-3.1-flash-image',
      model: 'gemini-3.1-flash-image',
      statusCode: 429,
      callId: 'image-edit-attempt:gemini',
    }))
    expect(mockRecordImageCall).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'cloudflare',
      requestedProvider: 'gemini',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
    }))
  })

  test('una falla al auditar el intento Gemini no impide cobrar y devolver el fallback exitoso', async () => {
    mockGeminiImageStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'gemini',
      model: 'gemini-3.1-flash-image',
    })
    mockCloudflareContextEditStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
    })
    mockGenerate.mockResolvedValue({
      buffer: Buffer.from('ok'),
      contentType: 'image/png',
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
      providerAttempts: [{
        provider: 'gemini',
        model: 'gemini-3.1-flash-image',
        statusCode: 429,
        errorCode: 'IMAGE_EDIT_FAILED',
      }],
    })
    mockRecordImageFailure.mockRejectedValueOnce(new Error('MongoDB audit write failed'))

    const res = await correr()

    expect(res.body.success).toBe(true)
    expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      operationId: OPERATION_ID,
      metric: 'imageEdits',
      provider: 'gemini',
    }))
    expect(mockReserve).toHaveBeenCalledTimes(2)
    expect(mockReserve).toHaveBeenNthCalledWith(2, expect.objectContaining({
      tenantId: TENANT_ID,
      metric: 'imageEdits',
      provider: 'cloudflare',
      requestedModel: '@cf/black-forest-labs/flux-2-klein-9b',
      operationId: `${OPERATION_ID}:cloudflare`,
      forcePlatformBilling: true,
    }))
    expect(mockRecordImageCall).toHaveBeenCalledWith(expect.objectContaining({
      operationId: `${OPERATION_ID}:cloudflare`,
      provider: 'cloudflare',
      requestedProvider: 'gemini',
      requestedModel: 'gemini-3.1-flash-image',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
    }))
  })

  test('registra tokens del optimizador Gemini y la imagen como unidad Cloudflare', async () => {
    const usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
    mockGenerate.mockImplementation(async (_buffer, _prompt, _mime, { onPromptUsage }) => {
      await onPromptUsage({ model: 'gemini-3.1-flash-lite', usage })
      return {
        buffer: Buffer.from('ok'),
        contentType: 'image/png',
        provider: 'cloudflare',
        model: '@cf/black-forest-labs/flux-1-schnell',
      }
    })

    const res = await correr()

    expect(mockRecordTokens).toHaveBeenCalledTimes(1)
    expect(mockRecordTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: 'prompt:gemini-3.1-flash-lite',
        provider: 'gemini',
        model: 'gemini-3.1-flash-lite',
        usage,
      }),
    )
    expect(mockRecordImageCall).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'cloudflare',
        requestedProvider: 'cloudflare',
        requestedModel: '@cf/black-forest-labs/flux-1-schnell',
        model: '@cf/black-forest-labs/flux-1-schnell',
      }),
    )
    expect(res.body.data).toMatchObject({
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-1-schnell',
    })
  })
})

describe('imageAiCtrl · reserva y atribución del motor', () => {
  test('reserva y registra el modelo Cloudflare realmente seleccionado', async () => {
    mockGenerate.mockResolvedValue({
      buffer: Buffer.from('ok'),
      contentType: 'image/png',
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-1-schnell',
    })

    const res = await correr()

    expect(mockReserve).toHaveBeenCalledTimes(1)
    expect(mockReserve).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'cloudflare',
      requestedModel: '@cf/black-forest-labs/flux-1-schnell',
    }))
    expect(mockRecordImageCall).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'cloudflare',
        requestedProvider: 'cloudflare',
        requestedModel: '@cf/black-forest-labs/flux-1-schnell',
        model: '@cf/black-forest-labs/flux-1-schnell',
        forceCharge: false,
      }),
    )
    expect(res.body.data).toMatchObject({
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-1-schnell',
    })
    expect(mockRefund).not.toHaveBeenCalled()
  })

  test('no crea una segunda reserva ni un fallback a Gemini', async () => {
    mockGenerate.mockResolvedValue({
      buffer: Buffer.from('ok'),
      contentType: 'image/png',
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-1-schnell',
    })

    await correr()

    expect(mockReserve).toHaveBeenCalledTimes(1)
    expect(mockRefund).not.toHaveBeenCalled()
  })

  test('reintenta una vez el registro contable del prompt ante un fallo transitorio', async () => {
    mockRecordTokens
      .mockRejectedValueOnce(new Error('MongoDB timeout'))
      .mockResolvedValueOnce(true)
    mockGenerate.mockImplementation(async (_buffer, _prompt, _mime, { onPromptUsage }) => {
      await onPromptUsage({
        model: 'gemini-3.1-flash-lite',
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      })
      return {
        buffer: Buffer.from('ok'),
        contentType: 'image/png',
        provider: 'cloudflare',
        model: '@cf/black-forest-labs/flux-1-schnell',
      }
    })

    const res = await correr()

    expect(res.body.success).toBe(true)
    expect(mockRecordTokens).toHaveBeenCalledTimes(2)
    expect(mockRecordImageCall).toHaveBeenCalledTimes(1)
  })

  test('un fallo contable del prompt no se registra como fallo del proveedor de imagen', async () => {
    mockGenerate.mockRejectedValue(Object.assign(
      new Error('No se pudo registrar el consumo de IA'),
      { code: 'AI_PROMPT_ACCOUNTING_FAILED', statusCode: 503, expose: true },
    ))

    const res = await correr()

    expect(res.statusCode).toBe(503)
    expect(res.body.code).toBe('AI_PROMPT_ACCOUNTING_FAILED')
    expect(mockRecordImageFailure).not.toHaveBeenCalled()
    expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      operationId: OPERATION_ID,
    }))
  })

  test('si falla, la devolución usa el proveedor de la reserva', async () => {
    mockGenerate.mockRejectedValue(new Error('caído'))

    await expect(correr()).rejects.toThrow('caído')

    expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({ provider: 'cloudflare' }))
  })
})

describe('imageAiCtrl · cobro de la edición', () => {
  test('una generación exitosa cobra en un solo movimiento', async () => {
    mockGenerate.mockResolvedValue({
      buffer: Buffer.from('resultado'),
      contentType: 'image/png',
    })

    const res = await correr()

    expect(res.body.success).toBe(true)
    // La reserva registra el costo. No debe existir un segundo cobro.
    expect(mockReserve).toHaveBeenCalledTimes(1)
    expect(mockRefund).not.toHaveBeenCalled()
  })

  test('si Gemini falla se devuelve con la clave de la reserva', async () => {
    mockGenerate.mockRejectedValue(new Error('Gemini caído'))

    await expect(correr()).rejects.toThrow('Gemini caído')

    expect(mockRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        metric: 'imageEdits',
        operationId: OPERATION_ID,
      }),
    )
  })

  test('registra ambos proveedores cuando Gemini y Cloudflare fallan', async () => {
    mockGeminiImageStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'gemini',
      model: 'gemini-3.1-flash-image',
    })
    mockCloudflareContextEditStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
    })
    const rejected = Object.assign(new Error('Cloudflare rechazó la edición'), {
      expose: true,
      statusCode: 422,
      code: 'IMAGE_INPUT_REJECTED',
      provider: 'cloudflare',
      providerStatus: 400,
      providerAttempts: [
        {
          provider: 'gemini',
          model: 'gemini-3.1-flash-image',
          statusCode: 429,
          errorCode: 'IMAGE_EDIT_FAILED',
        },
        {
          provider: 'cloudflare',
          model: '@cf/black-forest-labs/flux-2-klein-9b',
          statusCode: 400,
          errorCode: 'IMAGE_INPUT_REJECTED',
        },
      ],
    })
    mockGenerate.mockRejectedValue(rejected)

    const res = await correr()

    expect(res.statusCode).toBe(422)
    expect(res.body.code).toBe('IMAGE_INPUT_REJECTED')
    expect(mockRecordImageFailure).toHaveBeenCalledTimes(2)
    expect(mockRecordImageFailure).toHaveBeenNthCalledWith(1, expect.objectContaining({
      provider: 'gemini',
      statusCode: 429,
    }))
    expect(mockRecordImageFailure).toHaveBeenNthCalledWith(2, expect.objectContaining({
      provider: 'cloudflare',
      statusCode: 400,
      errorCode: 'IMAGE_INPUT_REJECTED',
    }))
    expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({ operationId: OPERATION_ID }))
  })

  test('una falla al auditar un proveedor rechazado no bloquea la devolución de la reserva', async () => {
    mockGeminiImageStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'gemini',
      model: 'gemini-3.1-flash-image',
    })
    mockCloudflareContextEditStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
    })
    mockGenerate.mockRejectedValue(Object.assign(new Error('Cloudflare rechazó la edición'), {
      expose: true,
      statusCode: 422,
      code: 'IMAGE_INPUT_REJECTED',
      provider: 'cloudflare',
      providerStatus: 400,
      providerAttempts: [
        { provider: 'gemini', model: 'gemini-3.1-flash-image', statusCode: 429, errorCode: 'IMAGE_EDIT_FAILED' },
        { provider: 'cloudflare', model: '@cf/black-forest-labs/flux-2-klein-9b', statusCode: 400, errorCode: 'IMAGE_INPUT_REJECTED' },
      ],
    }))
    mockRecordImageFailure.mockRejectedValueOnce(new Error('MongoDB audit write failed'))

    const res = await correr()

    expect(res.statusCode).toBe(422)
    expect(res.body.code).toBe('IMAGE_INPUT_REJECTED')
    expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      operationId: OPERATION_ID,
    }))
  })

  test('un mensaje escrito para el comercio se responde acá, con el cupo devuelto', async () => {
    // errorHandler tapa todo 5xx en producción con "Ocurrió un error
    // interno". Si este error siguiera viaje, el comercio no leería que no se
    // le cobró ni la alternativa.
    const sinCuota = new Error('La generación de fondos no está disponible en este momento.')
    sinCuota.statusCode = 503
    sinCuota.expose = true
    sinCuota.code = 'IMAGE_GENERATION_UNAVAILABLE'
    mockGenerate.mockRejectedValue(sinCuota)

    const res = await correr()

    expect(res.statusCode).toBe(503)
    expect(res.body).toEqual({
      success: false,
      code: 'IMAGE_GENERATION_UNAVAILABLE',
      message: 'La generación de fondos no está disponible en este momento.',
    })
    expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({ operationId: OPERATION_ID }))
  })

  test('el controlador usa la clave que devuelve la reserva', async () => {
    mockGenerate.mockRejectedValue(new Error('Gemini caído'))

    await expect(correr()).rejects.toThrow('Gemini caído')

    const [[reserva]] = mockReserve.mock.calls
    const [[devolucion]] = mockRefund.mock.calls

    expect(reserva.operationId).toBeUndefined()
    expect(devolucion.operationId).toBe(OPERATION_ID)
  })

  test('sin cupo no se llama al proveedor ni se devuelve nada', async () => {
    mockReserve.mockResolvedValue({
      allowed: false,
      reason: 'limit_reached',
      metric: 'imageEdits',
    })

    const res = await correr()

    expect(res.statusCode).toBe(402)
    expect(mockGenerate).not.toHaveBeenCalled()
    expect(mockRefund).not.toHaveBeenCalled()
  })
})

test('declara la función y el proveedor contra los que presupuesta', async () => {
  mockGenerate.mockResolvedValue({
    buffer: Buffer.from('resultado'),
    contentType: 'image/png',
  })

  await correr()

  expect(mockReserve).toHaveBeenCalledWith(
    expect.objectContaining({
      feature: 'imageAi',
      provider: 'cloudflare',
      requestedModel: '@cf/black-forest-labs/flux-1-schnell',
      forcePlatformBilling: true,
    }),
  )
})

describe('imageAiCtrl · la IA generativa sabida no disponible', () => {
  test('corta antes de reservar cupo y de recortar el producto', async () => {
    // Medido el 31/10/2026: cada intento recortaba 8–13 s para un 429 seguro.
    mockGenerativeStatus.mockReturnValue({
      available: false,
      retryAt: '2026-11-01T12:30:00.000Z',
    })

    const res = await correr()

    expect(res.statusCode).toBe(503)
    expect(res.body.code).toBe('IMAGE_GENERATION_UNAVAILABLE')
    expect(res.body.retryAt).toBe('2026-11-01T12:30:00.000Z')
    expect(mockReserve).not.toHaveBeenCalled()
    expect(mockGenerate).not.toHaveBeenCalled()
  })
})

describe('imageAiCtrl · fondo de estudio', () => {
  test('devuelve la imagen y no toca el cupo de IA', async () => {
    mockStudio.mockResolvedValue({ buffer: Buffer.from('jpg'), contentType: 'image/jpeg' })
    const res = respuesta()

    await handleStudioBackground(
      {
        file: { buffer: Buffer.from('foto'), mimetype: 'image/jpeg' },
        body: { style: 'blanco', purpose: 'social', color: '' },
        user: { tenantId: TENANT_ID },
      },
      res,
      err => {
        if (err) throw err
      },
    )

    expect(mockStudio).toHaveBeenCalledWith(expect.any(Buffer), {
      style: 'blanco',
      color: '',
      purpose: 'social',
    })
    expect(res.body.data.image).toMatch(/^data:image\/jpeg;base64,/)
    expect(mockReserve).not.toHaveBeenCalled()
  })

  test('sin imagen es un 400', async () => {
    const res = respuesta()

    await handleStudioBackground({ body: { style: 'blanco' } }, res, err => {
      if (err) throw err
    })

    expect(res.statusCode).toBe(400)
    expect(mockStudio).not.toHaveBeenCalled()
  })
})


// Gemini Image en pausa por un 429 reciente: la edición no tiene que volver a
// llamarlo ni reservar a su precio mientras FLUX pueda hacerla.
describe('imageAiCtrl · Gemini en pausa', () => {
  const GEMINI = {
    enabled: true,
    configured: true,
    available: true,
    provider: 'gemini',
    model: 'gemini-3.1-flash-image',
  }
  const FLUX = {
    enabled: true,
    configured: true,
    available: true,
    provider: 'cloudflare',
    model: '@cf/black-forest-labs/flux-2-klein-9b',
  }
  const imagenDe = ({ provider, model }) => ({
    buffer: Buffer.from('ok'),
    contentType: 'image/png',
    provider,
    model,
  })

  // La clave de la plataforma que el controlador le pasa a Gemini.
  const claveOriginal = process.env.GEMINI_API_KEY
  beforeEach(() => {
    process.env.GEMINI_API_KEY = 'AIzaTEST'
  })
  afterEach(() => {
    if (claveOriginal === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = claveOriginal
  })

  test('con FLUX disponible va directo a FLUX y reserva a su precio', async () => {
    mockGeminiImageStatus.mockReturnValue(GEMINI)
    mockCloudflareContextEditStatus.mockReturnValue(FLUX)
    mockGeminiPaused.mockReturnValue(true)
    mockGenerate.mockResolvedValue(imagenDe(FLUX))

    const res = await correr()

    expect(res.body.success).toBe(true)
    expect(mockReserve).toHaveBeenCalledTimes(1)
    expect(mockReserve).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'cloudflare',
        requestedModel: FLUX.model,
      }),
    )
    // Sin la clave de Gemini, generateVariation no lo llama.
    expect(mockGenerate).toHaveBeenCalledWith(
      expect.any(Buffer),
      'fondo blanco',
      'image/png',
      expect.objectContaining({ imageEdit: true, imageEditApiKey: null }),
    )
    // Reservó lo que generó: no hay devolución ni segundo cobro.
    expect(mockRefund).not.toHaveBeenCalled()
  })

  test('sin FLUX se intenta Gemini igual: es el único motor', async () => {
    mockGeminiImageStatus.mockReturnValue(GEMINI)
    mockGeminiPaused.mockReturnValue(true)
    mockGenerate.mockResolvedValue(imagenDe(GEMINI))

    await correr()

    expect(mockReserve).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'gemini',
        requestedModel: GEMINI.model,
      }),
    )
    expect(mockGenerate.mock.calls[0][3].imageEditApiKey).toBe('AIzaTEST')
  })

  test('sin pausa, Gemini sigue primero aunque FLUX esté disponible', async () => {
    mockGeminiImageStatus.mockReturnValue(GEMINI)
    mockCloudflareContextEditStatus.mockReturnValue(FLUX)
    mockGenerate.mockResolvedValue(imagenDe(GEMINI))

    await correr()

    expect(mockReserve).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'gemini',
        requestedModel: GEMINI.model,
      }),
    )
    expect(mockGenerate.mock.calls[0][3].imageEditApiKey).toBe('AIzaTEST')
  })
})

describe('imageAiCtrl · modo universal de edición', () => {
  test('reserva y registra Gemini Image cuando la edición universal está habilitada', async () => {
    const originalEnabled = process.env.IMAGE_AI_EDIT_ENABLED
    const originalKey = process.env.GEMINI_API_KEY
    process.env.IMAGE_AI_EDIT_ENABLED = 'true'
    process.env.GEMINI_API_KEY = 'AIzaTEST'
    mockGeminiImageStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'gemini',
      model: 'gemini-3.1-flash-image',
    })
    mockGenerate.mockResolvedValue({
      buffer: Buffer.from('edited'),
      contentType: 'image/png',
      provider: 'gemini',
      model: 'gemini-3.1-flash-image',
    })

    try {
      const res = await correr()
      expect(mockReserve).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'gemini',
        requestedModel: 'gemini-3.1-flash-image',
        forcePlatformBilling: true,
      }))
      expect(mockGenerate).toHaveBeenCalledWith(
        expect.any(Buffer),
        'fondo blanco',
        'image/png',
        expect.objectContaining({
          imageEdit: true,
          imageEditApiKey: 'AIzaTEST',
        }),
      )
      expect(mockRecordImageCall).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'gemini',
        requestedProvider: 'gemini',
        requestedModel: 'gemini-3.1-flash-image',
        model: 'gemini-3.1-flash-image',
      }))
      expect(res.body.data).toMatchObject({
        provider: 'gemini',
        model: 'gemini-3.1-flash-image',
      })
    } finally {
      if (originalEnabled === undefined) delete process.env.IMAGE_AI_EDIT_ENABLED
      else process.env.IMAGE_AI_EDIT_ENABLED = originalEnabled
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY
      else process.env.GEMINI_API_KEY = originalKey
    }
  })
})

// El optimizador del pedido corre con la clave de Henkart en la edición universal, y con la
// que resolvió credentials en el flujo de fondos. El registro tiene que saberlo: deducirlo
// del perfil anotaba en cero lo que pagaba Henkart cuando el comercio usaba su clave.
describe('imageAiCtrl · quién paga los tokens del optimizador', () => {
  const usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }

  beforeEach(() => {
    mockGenerate.mockImplementation(async (_buffer, _prompt, _mime, { onPromptUsage }) => {
      await onPromptUsage({ model: 'gemini-3.1-flash-lite', usage })
      return {
        buffer: Buffer.from('ok'),
        contentType: 'image/png',
        provider: 'cloudflare',
        model: '@cf/black-forest-labs/flux-1-schnell',
      }
    })
  })

  const marca = () => mockRecordTokens.mock.calls[0][0].forcePlatformBilling

  test('fondos con la clave del comercio: paga el comercio', async () => {
    mockCredentials.mockResolvedValueOnce({ apiKey: 'AIzaCOMERCIO', source: 'tenant' })

    await correr()

    expect(marca()).toBe(false)
  })

  test('fondos con la clave de Henkart: paga Henkart', async () => {
    mockCredentials.mockResolvedValueOnce({ apiKey: 'AIzaTEST', source: 'platform' })

    await correr()

    expect(marca()).toBe(true)
  })

  test('edición universal: paga Henkart aunque el comercio tenga su clave', async () => {
    mockCredentials.mockResolvedValue({ apiKey: 'AIzaCOMERCIO', source: 'tenant' })
    mockCloudflareContextEditStatus.mockReturnValue({
      enabled: true,
      configured: true,
      available: true,
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
    })

    try {
      await correr()
    } finally {
      mockCredentials.mockResolvedValue({ apiKey: 'AIzaTEST' })
    }

    expect(marca()).toBe(true)
    expect(mockCredentials).not.toHaveBeenCalled()
  })
})
