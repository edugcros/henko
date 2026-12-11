// 📁 src/test/aiConsumoDescartado.test.js
//
// Una respuesta que no sirve se factura igual.
//
// Los textos para redes, los mensajes de reactivación y los de recuperación de carrito
// cortaban ANTES de registrar el consumo cuando la respuesta llegaba cortada, con el JSON
// roto o sin lo pedido. Después devolvían el crédito. Google ya había cobrado esos
// tokens, y no llegaban ni al libro ni al freno de la plataforma: el comercio podía
// reintentar sin que le costara nada y Henkart pagaba cada intento.

import { jest } from '@jest/globals'
import mongoose from 'mongoose'

const OPERATION_ID = 'op-texto-descartado'
const TENANT_ID = '64b7f0000000000000000001'

const mockLLM = jest.fn()
const mockReserve = jest.fn()
const mockRefund = jest.fn()
const mockRecord = jest.fn()

jest.unstable_mockModule('../services/aiAgent/aiAgentLLMService.js', () => ({
  callAgentLLM: mockLLM,
  callGemini: mockLLM,
  callAgentLLMForRepair: mockLLM,
  default: { callAgentLLM: mockLLM },
}))

jest.unstable_mockModule('../services/ai/aiBudgetService.js', () => ({
  AI_METRICS: { AGENT_MESSAGES: 'agentMessages', AGENT_TOKENS: 'agentTokens' },
  AI_FEATURES: {
    SOCIAL_PROMOTION: 'socialPromotion',
    INSIGHTS: 'insights',
    CART_RECOVERY: 'cartRecovery',
  },
  AI_PROVIDERS: { GEMINI: 'gemini' },
  buildBudgetDenialMessage: () => 'sin cupo',
  getAiDenialStatus: () => 402,
  recordAiConsumption: mockRecord,
  refundAiBudget: mockRefund,
  reserveAiBudget: mockReserve,
}))

jest.unstable_mockModule('../services/ai/aiCredentialsService.js', () => ({
  resolveTenantAiCredentials: async () => ({
    apiKey: 'AIzaTEST',
    source: 'platform',
  }),
}))

const { generateSocialCaption } = await import('../services/ai/socialCaptionService.js')
const { generateReactivationMessageText } =
  await import('../services/insights/aiInsightMessageService.js')
const { generatePersonalizedRecoveryMessage } =
  await import('../services/aiAgent/aiCartRecoveryMessageService.js')
const { generateProductSocialContent } = await import('../controller/socialPromotionCtrl.js')
const { generateReactivationMessage } =
  await import('../services/insights/aiInsightActionService.js')
const { tryPersonalizeMessage } = await import('../services/aiAgent/aiCartRecoveryWorkerService.js')
const { default: Product } = await import('../models/productModel.js')
const { default: User } = await import('../models/userModel.js')
const { default: Tenant } = await import('../models/tenantModel.js')

// Lo que devuelve Gemini cuando cobró: con usageMetadata, aunque el contenido no sirva.
const respuesta = cambios => ({
  content: '{"caption": "Hola',
  truncated: false,
  fallback: false,
  model: 'gemini-3.1-flash-lite',
  requestedModel: 'gemini-3.1-flash-lite',
  usageMetadata: {
    promptTokenCount: 800,
    candidatesTokenCount: 300,
    totalTokenCount: 1100,
  },
  ...cambios,
})

const CORTADA = respuesta({ truncated: true })
const ILEGIBLE = respuesta({ content: 'esto no es JSON' })

const consumoEsperado = expect.objectContaining({
  tenantId: TENANT_ID,
  metric: 'agentTokens',
  amount: 1100,
  operationId: OPERATION_ID,
  model: 'gemini-3.1-flash-lite',
  usage: expect.objectContaining({ inputTokens: 800, outputTokens: 300 }),
})

/** El consumo tiene que quedar asentado ANTES de devolver el crédito. */
const registroAntesDeDevolver = () => {
  expect(mockRecord).toHaveBeenCalledWith(consumoEsperado)
  expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({ operationId: OPERATION_ID }))
  expect(mockRecord.mock.invocationCallOrder[0]).toBeLessThan(
    mockRefund.mock.invocationCallOrder[0],
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.restoreAllMocks()
  mockReserve.mockResolvedValue({ allowed: true, operationId: OPERATION_ID })
  mockRefund.mockResolvedValue(true)
  mockRecord.mockResolvedValue(undefined)
})

describe('los generadores informan lo que cobró Google aunque fallen', () => {
  const generadores = [
    ['redes', () => generateSocialCaption({ title: 'Zapatilla' }, { apiKey: 'k' })],
    [
      'reactivación',
      () =>
        generateReactivationMessageText({
          values: { customerName: 'Ana' },
          apiKey: 'k',
        }),
    ],
    [
      'carrito',
      () =>
        generatePersonalizedRecoveryMessage({
          values: { customerName: 'Ana' },
          apiKey: 'k',
        }),
    ],
  ]

  test.each(generadores)('%s: respuesta cortada', async (_nombre, generar) => {
    mockLLM.mockResolvedValue(CORTADA)

    const error = await generar().catch(e => e)

    expect(error).toBeInstanceOf(Error)
    expect(error.aiUsage).toMatchObject({
      tokensUsed: 1100,
      model: 'gemini-3.1-flash-lite',
    })
    expect(error.aiUsage.usage).toMatchObject({
      inputTokens: 800,
      outputTokens: 300,
    })
  })

  test.each(generadores)('%s: JSON ilegible', async (_nombre, generar) => {
    mockLLM.mockResolvedValue(ILEGIBLE)

    const error = await generar().catch(e => e)

    expect(error.aiUsage).toMatchObject({ tokensUsed: 1100 })
  })

  test('sin respuesta del proveedor no hay nada que informar', async () => {
    mockLLM.mockResolvedValue(
      respuesta({
        content: '',
        fallback: true,
        error: 'missing_gemini_api_key',
        usageMetadata: null,
      }),
    )

    const error = await generateSocialCaption({ title: 'Zapatilla' }, { apiKey: 'k' }).catch(e => e)

    expect(error.aiUsage).toMatchObject({ tokensUsed: 0, usage: null })
  })

  test('una respuesta buena sigue devolviendo el consumo con el resultado', async () => {
    mockLLM.mockResolvedValue(respuesta({ content: '{"caption": "Hola", "hashtags": ["moda"]}' }))

    const resultado = await generateSocialCaption({ title: 'Zapatilla' }, { apiKey: 'k' })

    expect(resultado).toMatchObject({
      caption: 'Hola',
      hashtags: ['moda'],
      tokensUsed: 1100,
      model: 'gemini-3.1-flash-lite',
      requestedModel: 'gemini-3.1-flash-lite',
      usage: expect.objectContaining({ inputTokens: 800 }),
    })
  })
})

describe('quien reservó registra los tokens antes de devolver el crédito', () => {
  test('redes sociales', async () => {
    mockLLM.mockResolvedValue(CORTADA)
    jest.spyOn(Product, 'findOne').mockReturnValue({ lean: async () => ({ title: 'Zapatilla' }) })

    const next = jest.fn()
    await generateProductSocialContent(
      {
        params: { id: new mongoose.Types.ObjectId().toString() },
        user: { tenantId: TENANT_ID },
        tenant: { name: 'Tienda' },
      },
      { status: () => ({ json: () => undefined }), json: () => undefined },
      next,
    )

    expect(next).toHaveBeenCalledWith(expect.any(Error))
    registroAntesDeDevolver()
  })

  test('reactivación de clientes', async () => {
    mockLLM.mockResolvedValue(ILEGIBLE)
    jest.spyOn(User, 'findById').mockReturnValue({
      setOptions: () => ({ lean: async () => ({ firstname: 'Ana' }) }),
    })
    jest.spyOn(Tenant, 'findById').mockReturnValue({ lean: async () => ({ name: 'Tienda' }) })

    const resultado = await generateReactivationMessage({
      tenantId: TENANT_ID,
      insight: {
        type: 'customer_inactivity',
        entity: { id: new mongoose.Types.ObjectId().toString(), label: 'Ana' },
        evidence: {},
      },
    })

    expect(resultado.aiGenerated).toBe(false)
    registroAntesDeDevolver()
  })

  test('recuperación de carritos', async () => {
    mockLLM.mockResolvedValue(CORTADA)

    const mensaje = await tryPersonalizeMessage({
      tenantId: TENANT_ID,
      values: {
        customerName: 'Ana',
        checkoutUrl: 'https://tienda.test/checkout',
      },
    })

    expect(mensaje).toBeNull()
    registroAntesDeDevolver()
  })

  test('si registrar falla, el crédito se devuelve igual', async () => {
    mockLLM.mockResolvedValue(CORTADA)
    mockRecord.mockRejectedValue(new Error('Mongo caído'))

    expect(
      await tryPersonalizeMessage({
        tenantId: TENANT_ID,
        values: { customerName: 'Ana' },
      }),
    ).toBeNull()
    expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({ operationId: OPERATION_ID }))
  })

  test('sin respuesta del proveedor solo se devuelve el crédito', async () => {
    mockLLM.mockRejectedValue(new Error('Gemini caído'))

    expect(
      await tryPersonalizeMessage({
        tenantId: TENANT_ID,
        values: { customerName: 'Ana' },
      }),
    ).toBeNull()
    expect(mockRecord).not.toHaveBeenCalled()
    expect(mockRefund).toHaveBeenCalled()
  })
})

describe('cuando sale bien, se cobra y no se devuelve nada', () => {
  const BUENA = respuesta({
    content: '{"caption": "Hola", "hashtags": [], "message": "Hola Ana"}',
  })

  const cobradoSinDevolver = () => {
    expect(mockRecord).toHaveBeenCalledTimes(1)
    expect(mockRecord).toHaveBeenCalledWith(consumoEsperado)
    expect(mockRefund).not.toHaveBeenCalled()
  }

  test('redes sociales', async () => {
    mockLLM.mockResolvedValue(BUENA)
    jest.spyOn(Product, 'findOne').mockReturnValue({ lean: async () => ({ title: 'Zapatilla' }) })

    const res = {
      body: null,
      status: () => res,
      json: body => (res.body = body),
    }
    const next = jest.fn()
    await generateProductSocialContent(
      {
        params: { id: new mongoose.Types.ObjectId().toString() },
        user: { tenantId: TENANT_ID },
        tenant: { name: 'Tienda' },
      },
      res,
      next,
    )

    expect(next).not.toHaveBeenCalled()
    expect(res.body).toMatchObject({
      success: true,
      data: { caption: 'Hola' },
    })
    cobradoSinDevolver()
  })

  test('reactivación de clientes', async () => {
    mockLLM.mockResolvedValue(BUENA)
    jest.spyOn(User, 'findById').mockReturnValue({
      setOptions: () => ({ lean: async () => ({ firstname: 'Ana' }) }),
    })
    jest.spyOn(Tenant, 'findById').mockReturnValue({ lean: async () => ({ name: 'Tienda' }) })

    const resultado = await generateReactivationMessage({
      tenantId: TENANT_ID,
      insight: {
        type: 'customer_inactivity',
        entity: { id: new mongoose.Types.ObjectId().toString(), label: 'Ana' },
        evidence: {},
      },
    })

    expect(resultado).toEqual({ message: 'Hola Ana', aiGenerated: true })
    cobradoSinDevolver()
  })

  test('recuperación de carritos', async () => {
    mockLLM.mockResolvedValue(BUENA)

    expect(
      await tryPersonalizeMessage({
        tenantId: TENANT_ID,
        values: { customerName: 'Ana' },
      }),
    ).toBe('Hola Ana')
    cobradoSinDevolver()
  })
})
