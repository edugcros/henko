import { jest } from '@jest/globals'

const OPERATION_ID = 'op-de-la-reserva-123'
const TENANT_ID = '64b7f0000000000000000001'

const mockReserve = jest.fn()
const mockRefund = jest.fn()
const mockRecordImageCall = jest.fn()
const mockRecordTokens = jest.fn()
const mockGenerate = jest.fn()
const mockStudio = jest.fn()
const mockGenerativeStatus = jest.fn()

jest.unstable_mockModule('../services/ai/aiBudgetService.js', () => ({
  AI_METRICS: { IMAGE_EDITS: 'imageEdits' },
  AI_FEATURES: { IMAGE_AI: 'imageAi' },
  AI_PROVIDERS: { GEMINI: 'gemini' },
  buildBudgetDenialMessage: () => 'sin cupo',
  getAiDenialStatus: () => 402,
  refundAiBudget: mockRefund,
  reserveAiBudget: mockReserve,
  recordImageProviderCall: mockRecordImageCall,
  recordTokenSpend: mockRecordTokens,
}))

jest.unstable_mockModule('../services/imageAiService.js', () => ({
  generateVariation: mockGenerate,
  removeBackground: jest.fn(),
  createStudioImage: mockStudio,
  getGenerativeBackgroundStatus: mockGenerativeStatus,
  describeGeminiImageFailure: () => ({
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
  resolveTenantAiCredentials: async () => ({ apiKey: 'AIzaTEST' }),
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
  mockGenerativeStatus.mockReturnValue({ available: true, retryAt: null })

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
    conPrompt(() => ({ buffer: Buffer.from('ok'), contentType: 'image/png', provider: 'gemini' }))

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


describe('imageAiCtrl · los tokens de generar la imagen', () => {
  const usage = { inputTokens: 120, outputTokens: 0, totalTokens: 120 }

  test('registra la entrada de Gemini además de la tarifa fija por imagen', async () => {
    mockGenerate.mockImplementation(async (_buffer, _prompt, _mime, { onImageUsage }) => {
      await onImageUsage({ model: 'gemini-3.1-flash-lite-image', usage })
      return { buffer: Buffer.from('ok'), contentType: 'image/png', provider: 'gemini' }
    })

    await correr()

    expect(mockRecordTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        metric: 'imageEdits',
        operationId: OPERATION_ID,
        callId: 'image:gemini-3.1-flash-lite-image',
        provider: 'gemini',
        model: 'gemini-3.1-flash-lite-image',
        usage,
      }),
    )
    expect(mockRecordImageCall).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'gemini' }),
    )
  })
})

describe('imageAiCtrl · se cobra al precio de quien genera', () => {
  // Cada proveedor tiene su tarifa (IMAGE_CATALOG). Con una sola, cada fondo de
  // Cloudflare se anotaba a precio de Gemini y el disyuntor de plataforma se
  // disparaba por gasto que no existía.
  test('reserva al precio del proveedor que se intenta primero', async () => {
    mockGenerativeStatus.mockReturnValue({ available: true, retryAt: null, provider: 'cloudflare' })
    mockGenerate.mockResolvedValue({
      buffer: Buffer.from('ok'),
      contentType: 'image/png',
      provider: 'cloudflare',
    })

    await correr()

    expect(mockReserve).toHaveBeenCalledTimes(1)
    expect(mockReserve).toHaveBeenCalledWith(expect.objectContaining({ provider: 'cloudflare' }))
    expect(mockRecordImageCall).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'cloudflare', forceCharge: false }),
    )
    expect(mockRefund).not.toHaveBeenCalled()
  })

  test('si genera otro proveedor, devuelve la reserva y cobra al precio del que generó', async () => {
    mockGenerativeStatus.mockReturnValue({ available: true, retryAt: null, provider: 'cloudflare' })
    mockGenerate.mockResolvedValue({
      buffer: Buffer.from('ok'),
      contentType: 'image/png',
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite-image',
    })

    const res = await correr()

    expect(res.body.success).toBe(true)
    expect(mockRefund).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: OPERATION_ID, provider: 'cloudflare' }),
    )
    expect(mockReserve).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: 'gemini',
        requestedModel: 'gemini-3.1-flash-lite-image',
        operationId: `${OPERATION_ID}:gemini`,
        forcePlatformBilling: true,
      }),
    )
    expect(mockRecordImageCall).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'gemini',
        model: 'gemini-3.1-flash-lite-image',
        forceCharge: false,
      }),
    )
  })

  test('si el recobro no entra, la imagen ya hecha se entrega igual', async () => {
    mockGenerativeStatus.mockReturnValue({ available: true, retryAt: null, provider: 'cloudflare' })
    mockGenerate.mockResolvedValue({
      buffer: Buffer.from('ok'),
      contentType: 'image/png',
      provider: 'gemini',
    })
    mockReserve
      .mockResolvedValueOnce({ allowed: true, operationId: OPERATION_ID })
      .mockResolvedValueOnce({ allowed: false, reason: 'quota_exceeded' })

    const res = await correr()

    expect(res.statusCode).toBe(200)
    expect(res.body.success).toBe(true)
  })

  test('si falla, la devolución usa el proveedor de la reserva', async () => {
    mockGenerativeStatus.mockReturnValue({ available: true, retryAt: null, provider: 'cloudflare' })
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
      provider: 'gemini',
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
