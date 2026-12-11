// Webhook de suscripciones de Mercado Pago.
//
// Cuatro defectos que convivían y se tapaban entre sí:
//
// 1. La URL declarada a Mercado Pago (`/api/subscriptions/webhook/mercadopago`)
//    no correspondía a ninguna ruta. La real era
//    `/api/webhooks/mercadopago/subscription`. La ruta estaba escrita dos veces
//    y las copias divergieron, así que cada suscripción quedaba registrada
//    contra un 404 y ningún evento llegaba jamás.
// 2. No se verificaba la firma. Cualquiera con la URL podía cancelar la
//    suscripción de un comercio o marcarla como pagada.
// 3. No había idempotencia: un reintento de Mercado Pago volvía a aplicar la
//    misma transición.
// 4. El `catch` devolvía 200. Eso le dice al proveedor "lo apliqué" cuando no
//    se aplicó nada, y el evento se pierde para siempre.
//
// El (1) es el que hacía invisibles a los otros tres: sin eventos llegando,
// ninguno de los demás se podía manifestar.

import { jest } from '@jest/globals'

const TENANT = {
  _id: '64b7f0000000000000000001',
  name: 'Comercio',
  plan: 'pro',
  subscriptionStatus: 'active',
}

const mockVerify = jest.fn()
const mockTenantFindOne = jest.fn()
const mockTenantUpdate = jest.fn()
const mockEventCreate = jest.fn()
const mockEventFindOne = jest.fn()
const mockEventUpdate = jest.fn()
const mockSendEmail = jest.fn()

jest.unstable_mockModule('../services/paymentWebhookService.js', () => ({
  verifyMercadoPagoWebhookSignature: mockVerify,
}))

const mockPlatformAccount = jest.fn(async () => ({ webhookSecret: null }))
jest.unstable_mockModule('../services/paymentTenantConfigService.js', () => ({
  getPlatformMercadoPagoAccount: mockPlatformAccount,
}))

jest.unstable_mockModule('../models/tenantModel.js', () => ({
  default: {
    findOne: mockTenantFindOne,
    findByIdAndUpdate: mockTenantUpdate,
    findOneAndUpdate: mockTenantUpdate,
  },
}))

jest.unstable_mockModule('../models/subscriptionWebhookEventModel.js', () => ({
  default: {
    create: mockEventCreate,
    findOne: mockEventFindOne,
    updateOne: mockEventUpdate,
  },
  WEBHOOK_EVENT_STATUS: {
    PROCESSING: 'processing',
    PROCESSED: 'processed',
    FAILED: 'failed',
  },
}))

jest.unstable_mockModule('../services/emailService.js', () => ({
  sendTemplateEmail: mockSendEmail,
}))

jest.unstable_mockModule('../../config/logger.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

// El cupo de IA se prueba contra la base en aiDualBudget: acá, que el cobro lo marque.
const mockMarkAiRenewal = jest.fn(async () => {})
jest.unstable_mockModule('../services/ai/aiCredentialsService.js', () => ({
  markAiRenewal: mockMarkAiRenewal,
}))

const mockResolveTarget = jest.fn()
const mockFetchPreapproval = jest.fn()
const mockFetchPayment = jest.fn()

// resolveSubscriptionEventTarget sale a la API de Mercado Pago para traducir
// un id de PAGO al id de la suscripcion. Acá se controla su respuesta: lo que
// se prueba es qué hace el webhook con ella, no cómo se obtiene.
jest.unstable_mockModule('../services/subscriptionPaymentService.js', () => ({
  resolveSubscriptionEventTarget: mockResolveTarget,
  fetchPreapproval: mockFetchPreapproval,
  fetchPlatformPayment: mockFetchPayment,
  mapMercadoPagoSubscriptionStatus: estado =>
    ({ authorized: 'active', cancelled: 'cancelled', paused: 'paused' })[estado] || 'pending',
  // Lo mismo que el real: la cuota de una suscripción o lo cobrado en un pago, en pesos.
  readProviderAmountArs: recurso => {
    const origen = recurso?.auto_recurring || recurso
    const importe = Number(origen?.transaction_amount)
    return origen?.currency_id === 'ARS' && importe > 0 ? importe : null
  },
  readProviderBillingDates: () => ({
    nextBillingAt: null,
    currentPeriodEnd: null,
    currentPeriodStart: null,
  }),
}))

const { handleSubscriptionWebhook } = await import('../controller/subscriptionWebhookCtrl.js')
const { default: webhookRoutes } = await import('../routes/webhookRoutes.js')
const config = await import('../config/subscriptionConfig.js')

const respuesta = () => ({
  statusCode: 0,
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

const pedido = (extra = {}) => ({
  headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-1' },
  originalUrl: '/api/webhooks/mercadopago/subscription',
  body: { type: 'subscription_authorized', data: { id: 'mp-sub-1' } },
  ...extra,
})

const correr = async req => {
  const res = respuesta()
  await handleSubscriptionWebhook(req || pedido(), res)
  return res
}

const duplicado = error => {
  const err = new Error('E11000 duplicate key')
  err.code = 11000
  return err
}

beforeEach(() => {
  jest.clearAllMocks()
  mockVerify.mockReturnValue(true)
  mockEventCreate.mockResolvedValue({ _id: 'evt-1' })
  mockEventUpdate.mockResolvedValue({})
  mockTenantFindOne.mockResolvedValue(TENANT)
  // Por defecto: un aviso de suscripción, donde data.id YA es el preapproval.
  mockResolveTarget.mockResolvedValue({ preapprovalId: 'mp-sub-1', payment: null })
  mockTenantUpdate.mockResolvedValue({ ...TENANT, integrations: {} })
  mockSendEmail.mockResolvedValue({})
})

describe('webhook de suscripción · la URL declarada existe', () => {
  test('la ruta registrada es exactamente la que se le declara a Mercado Pago', () => {
    // Este es el test que faltaba. La ruta se escribía dos veces —en el router
    // y en el constructor de la URL— y nada comparaba las dos copias.
    const rutas = webhookRoutes.stack.filter(capa => capa.route).map(capa => capa.route.path)

    expect(rutas).toContain(config.SUBSCRIPTION_WEBHOOK_ROUTE)
    expect(config.SUBSCRIPTION_WEBHOOK_PATH).toBe(
      `${config.SUBSCRIPTION_WEBHOOK_MOUNT}${config.SUBSCRIPTION_WEBHOOK_ROUTE}`,
    )
  })

  test('la URL pública termina en el path canónico', () => {
    process.env.PUBLIC_BACKEND_URL = 'https://henko.onrender.com'
    process.env.API_PREFIX = '/api'

    expect(config.getWebhookUrl()).toBe(
      'https://henko.onrender.com/api/webhooks/mercadopago/subscription',
    )

    delete process.env.PUBLIC_BACKEND_URL
  })

  test('la ruta está exenta de CSRF, o el webhook nunca llega al controlador', async () => {
    // LA CUARTA COPIA DE LA MISMA RUTA.
    //
    // Estaba en el router y en getWebhookUrl —esas dos ya se comparan arriba—
    // pero faltaba en csrfExemptRoutes de app.js. Un webhook servidor-a-servidor
    // no trae cookies, así que el CSRF lo cortaba con 403 ANTES de llegar al
    // controlador: la firma, la idempotencia y los códigos HTTP que prueba el
    // resto de este archivo no se ejecutaban nunca en producción.
    //
    // Medido contra api.henkart.com.ar: POST a esta ruta devolvía 403 mientras
    // que /api/payments/webhook/mercadopago —que sí estaba en la lista—
    // devolvía 200. Arreglar la URL en el panel de Mercado Pago no habría
    // servido de nada.
    const { csrfExemptRoutes } = await import('../middlewares/csrfMiddleware.js')

    const exenta = csrfExemptRoutes.some(
      ruta => ruta.method === 'POST' && ruta.path.endsWith(config.SUBSCRIPTION_WEBHOOK_PATH),
    )

    expect(exenta).toBe(true)
  })

  test('sin URL pública HTTPS devuelve null en vez de romper el alta', () => {
    // Lanzar acá dejaría a un comercio sin poder suscribirse por una variable
    // de entorno faltante. Mercado Pago no exige notification_url.
    const previas = {
      PUBLIC_BACKEND_URL: process.env.PUBLIC_BACKEND_URL,
      BACKEND_URL: process.env.BACKEND_URL,
      WEBHOOK_BASE_URL: process.env.WEBHOOK_BASE_URL,
      API_BASE_URL: process.env.API_BASE_URL,
    }
    for (const clave of Object.keys(previas)) delete process.env[clave]

    expect(config.getWebhookUrl()).toBeNull()

    for (const [clave, valor] of Object.entries(previas)) {
      if (valor !== undefined) process.env[clave] = valor
    }
  })
})

describe('webhook de suscripción · firma', () => {
  test('firma inválida devuelve 401 y no toca nada', async () => {
    mockVerify.mockReturnValue(false)

    const res = await correr()

    expect(res.statusCode).toBe(401)
    expect(mockEventCreate).not.toHaveBeenCalled()
    expect(mockTenantFindOne).not.toHaveBeenCalled()
    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })

  test('acepta la firma de la cuenta que el dueño cargó en su panel', async () => {
    mockPlatformAccount.mockResolvedValueOnce({ webhookSecret: 'clave-del-panel-123456' })
    mockVerify.mockImplementation(
      (req, { tenantSecret } = {}) => tenantSecret === 'clave-del-panel-123456',
    )

    const res = await correr()

    expect(res.statusCode).not.toBe(401)
  })

  test('sin poder leer la cuenta responde 503, para que Mercado Pago reintente', async () => {
    mockVerify.mockReturnValue(false)
    mockPlatformAccount.mockRejectedValueOnce(new Error('sin base'))

    const res = await correr()

    expect(res.statusCode).toBe(503)
    expect(mockEventCreate).not.toHaveBeenCalled()
  })

  test('la firma se valida ANTES de mirar el body', async () => {
    // Si se validara después, un body malformado de un atacante ya habría
    // recorrido código con datos que nadie autenticó.
    mockVerify.mockReturnValue(false)

    const res = await correr(pedido({ body: {} }))

    expect(res.statusCode).toBe(401)
  })

  test('body sin tipo o sin id devuelve 400', async () => {
    const res = await correr(pedido({ body: { type: 'subscription_update' } }))

    expect(res.statusCode).toBe(400)
    expect(mockEventCreate).not.toHaveBeenCalled()
  })
})

// EMPEZAR A PAGAR TERMINA LA PRUEBA, Y LA FECHA NO SE BORRABA
//
// `trialEndsAt` es el fin del período de prueba. Al activarse una suscripción
// no se pisa con una fecha nueva —eso la convertiría en "próximo cobro", que
// es otro concepto y vive en nextBillingAt— pero tampoco se borraba, así que
// un comercio que paga se quedaba con la fecha encima para siempre.
// subscriptionCtrl y tenantSettingsCtrl la exponen al panel tal cual.
//
// Medido: Henkart en plan pro, subscriptionStatus 'active', con trialEndsAt el
// mismo día. El panel anunciaba el vencimiento y eso disparó seis intentos de
// pago seguidos por algo que no hacía falta. No cortaba el servicio —el gate
// de aiPlanPolicy solo mira trialEndsAt cuando el estado es 'trialing'— pero
// decía lo contrario de lo que pasaba.

describe('webhook de suscripción · activar termina la prueba', () => {
  test('al pasar a activo, trialEndsAt se borra', async () => {
    await correr()

    const [, cambios] = mockTenantUpdate.mock.calls[0]

    expect(cambios.subscriptionStatus).toBe('active')
    expect(cambios.trialEndsAt).toBeNull()
  })

  test('y NO se reemplaza por una fecha futura', async () => {
    // Escribirle hoy+30 haría que el corte por suscripción apague la IA de un
    // comercio que está pagando. La fecha del próximo cobro es otra cosa y
    // sale de lo que informe el proveedor.
    await correr()

    const [, cambios] = mockTenantUpdate.mock.calls[0]

    expect(cambios.trialEndsAt).not.toEqual(expect.any(Date))
  })
})

describe('webhook de suscripción · idempotencia', () => {
  test('un evento nuevo se procesa y queda marcado', async () => {
    const res = await correr()

    expect(res.statusCode).toBe(200)
    expect(mockTenantUpdate).toHaveBeenCalled()
    expect(mockEventUpdate).toHaveBeenCalledWith(
      { _id: 'evt-1' },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'processed' }),
      }),
    )
  })

  test('un evento ya procesado no se vuelve a aplicar', async () => {
    // Mercado Pago reintenta. La transición no puede correr dos veces.
    mockEventCreate.mockRejectedValue(duplicado())
    mockEventFindOne.mockResolvedValue({ _id: 'evt-1', status: 'processed' })

    const res = await correr()

    expect(res.statusCode).toBe(200)
    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })

  test('un evento en curso en otra instancia no se duplica', async () => {
    mockEventCreate.mockRejectedValue(duplicado())
    mockEventFindOne.mockResolvedValue({ _id: 'evt-1', status: 'processing' })

    const res = await correr()

    expect(res.statusCode).toBe(200)
    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })

  test('un evento que falló antes SÍ se reprocesa', async () => {
    // Es el reintento que se pidió devolviendo 500. Si no se reprocesara, el
    // 500 habría sido una promesa vacía.
    mockEventCreate.mockRejectedValue(duplicado())
    mockEventFindOne.mockResolvedValue({ _id: 'evt-1', status: 'failed' })

    const res = await correr()

    expect(res.statusCode).toBe(200)
    expect(mockTenantUpdate).toHaveBeenCalled()
  })

  test('la clave distingue eventos distintos de la misma suscripción', async () => {
    await correr()
    await correr(pedido({ body: { type: 'subscription_canceled', data: { id: 'mp-sub-1' } } }))

    const [primera, segunda] = mockEventCreate.mock.calls.map(([doc]) => doc.eventId)

    expect(primera).not.toBe(segunda)
    expect(primera).toContain('mp-sub-1')
  })
})

describe('webhook de suscripción · un recurso que cambia de estado', () => {
  const avisoDeCobro = {
    headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-cobro' },
    originalUrl: '/api/webhooks/mercadopago/subscription',
    body: { type: 'subscription_authorized_payment', data: { id: '7032067277' } },
  }

  const yaAplicado = appliedState => {
    mockEventCreate.mockRejectedValue(duplicado())
    mockEventFindOne.mockResolvedValue({ _id: 'evt-1', status: 'processed', appliedState })
  }

  const cobro = status =>
    mockResolveTarget.mockResolvedValue({ preapprovalId: 'mp-sub-1', payment: { status } })

  // El cobro nace 'scheduled': el aviso de su aprobación tiene la misma clave.
  test('un cobro que se aprueba después de avisar que estaba programado se aplica', async () => {
    yaAplicado('scheduled')
    cobro('approved')
    mockTenantUpdate.mockResolvedValue({
      ...TENANT,
      integrations: { subscriptionMercadoPago: { payerEmail: 'duenio@comercio.com' } },
    })

    await correr(avisoDeCobro)

    expect(mockTenantUpdate).toHaveBeenCalledTimes(1)
    expect(mockTenantUpdate.mock.calls[0][1].subscriptionStatus).toBe('active')
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  test('un cobro rechazado que Mercado Pago reintenta y aprueba se aplica', async () => {
    yaAplicado('rejected')
    cobro('approved')

    await correr(avisoDeCobro)

    expect(mockTenantUpdate.mock.calls[0][1].subscriptionStatus).toBe('active')
  })

  test('el mismo estado repetido no vuelve a aplicar ni a mandar correos', async () => {
    yaAplicado('approved')
    cobro('approved')

    const res = await correr(avisoDeCobro)

    expect(res.statusCode).toBe(200)
    expect(mockTenantUpdate).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockEventUpdate.mock.calls.at(-1)[1].$set.status).toBe('processed')
  })

  test('queda anotado qué estado se aplicó', async () => {
    cobro('approved')

    await correr(avisoDeCobro)

    expect(mockEventUpdate.mock.calls.at(-1)[1].$set.appliedState).toBe('approved')
  })

  test('de dos entregas simultáneas solo una toma el evento', async () => {
    yaAplicado('scheduled')
    cobro('approved')
    mockEventUpdate.mockResolvedValueOnce({ matchedCount: 0 })

    await correr(avisoDeCobro)

    expect(mockEventUpdate.mock.calls[0][0].status).toBe('processed')
    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })

  test('un evento abandonado en curso por un proceso caído se retoma', async () => {
    mockEventCreate.mockRejectedValue(duplicado())
    mockEventFindOne.mockResolvedValue({
      _id: 'evt-1',
      status: 'processing',
      updatedAt: new Date(Date.now() - 11 * 60 * 1000),
    })

    await correr()

    expect(mockTenantUpdate).toHaveBeenCalled()
  })

  test('un evento en curso desde hace poco no se retoma', async () => {
    mockEventCreate.mockRejectedValue(duplicado())
    mockEventFindOne.mockResolvedValue({
      _id: 'evt-1',
      status: 'processing',
      updatedAt: new Date(Date.now() - 9 * 60 * 1000),
    })

    await correr()

    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })

  test('activar desde Mercado Pago manda una sola bienvenida', async () => {
    const avisoDeSuscripcion = {
      headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-sub' },
      originalUrl: '/api/webhooks/mercadopago/subscription',
      body: { type: 'subscription_preapproval', data: { id: 'mp-sub-1' } },
    }

    mockTenantFindOne.mockResolvedValue({
      ...TENANT,
      subscriptionStatus: 'trialing',
      integrations: { subscriptionMercadoPago: { payerEmail: 'duenio@comercio.com' } },
    })
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      preapproval: { id: 'mp-sub-1', status: 'authorized' },
    })

    await correr(avisoDeSuscripcion)

    expect(mockSendEmail.mock.calls.map(([args]) => args.template)).toEqual([
      'subscription-welcome',
    ])

    // Otro aviso ganó la activación.
    mockSendEmail.mockClear()
    mockTenantUpdate.mockResolvedValueOnce(null)

    await correr(avisoDeSuscripcion)

    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  test('sin estado de la suscripción no se decide nada', async () => {
    mockResolveTarget.mockResolvedValue({ preapprovalId: 'mp-sub-1', preapproval: {} })

    const res = await correr({
      ...avisoDeCobro,
      body: { type: 'subscription_preapproval', data: { id: 'mp-sub-1' } },
    })

    expect(res.statusCode).toBe(500)
    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })
})

describe('webhook de suscripción · los avisos de cobro llegan desordenados', () => {
  const avisoDeCobro = {
    headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-cobro' },
    originalUrl: '/api/webhooks/mercadopago/subscription',
    body: { type: 'payment', data: { id: '179804496028' } },
  }

  const comercio = (subscriptionStatus, datos = {}) =>
    mockTenantFindOne.mockResolvedValue({
      ...TENANT,
      plan: 'starter',
      subscriptionStatus,
      integrations: {
        subscriptionMercadoPago: {
          payerEmail: 'duenio@comercio.com',
          planSelected: 'pro',
          ...datos,
        },
      },
    })

  const cobro = (status, extra = {}) =>
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      payment: { status, ...extra },
    })

  const conEmail = () =>
    mockTenantUpdate.mockResolvedValue({
      ...TENANT,
      integrations: { subscriptionMercadoPago: { payerEmail: 'duenio@comercio.com' } },
    })

  const plantillas = () => mockSendEmail.mock.calls.map(([args]) => args.template)

  beforeEach(() => {
    mockFetchPreapproval.mockReset()
  })

  test.each(['approved', 'rejected'])(
    'un cobro %s que llega después de la baja no revive al comercio',
    async estado => {
      comercio('cancelled')
      cobro(estado)
      mockFetchPreapproval.mockResolvedValue({ status: 'cancelled' })

      const res = await correr(avisoDeCobro)

      expect(res.statusCode).toBe(200)
      expect(mockTenantUpdate).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    },
  )

  test('un cobro aprobado antes de la autorización aplica el plan elegido', async () => {
    comercio('trialing')
    cobro('approved')
    conEmail()
    mockFetchPreapproval.mockResolvedValue({ status: 'authorized' })

    await correr(avisoDeCobro)

    const [filtro, activacion] = mockTenantUpdate.mock.calls[0]

    expect(filtro['integrations.subscriptionMercadoPago.subscriptionId']).toBe('mp-sub-1')
    expect(activacion.plan).toBe('pro')
    expect(plantillas()).toEqual(['subscription-welcome', 'subscription-payment-confirmed'])
  })

  test('un cobro rechazado antes de la autorización deja el pago pendiente', async () => {
    comercio('trialing')
    cobro('rejected')
    conEmail()
    mockFetchPreapproval.mockResolvedValue({ status: 'authorized' })

    await correr(avisoDeCobro)

    expect(mockTenantUpdate.mock.calls.at(-1)[1].subscriptionStatus).toBe('past_due')
  })

  test('los tipos viejos tampoco reviven a un comercio cancelado', async () => {
    comercio('cancelled')
    mockFetchPreapproval.mockResolvedValue({ status: 'cancelled' })

    await correr()
    await correr({
      ...avisoDeCobro,
      body: { type: 'subscription_failed', data: { id: 'mp-sub-1' } },
    })

    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })

  test('sin saber cómo está la suscripción se pide el reintento', async () => {
    comercio('cancelled')
    cobro('approved')
    mockFetchPreapproval.mockRejectedValue(new Error('sin conexión'))

    expect((await correr(avisoDeCobro)).statusCode).toBe(500)
    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })

  test('con un cobro en curso no se pregunta nada de más', async () => {
    comercio('active')
    cobro('approved')

    await correr(avisoDeCobro)

    expect(mockFetchPreapproval).not.toHaveBeenCalled()
    expect(mockTenantUpdate).toHaveBeenCalled()
  })

  test('el rechazo guarda el motivo del proveedor y se lo explica al comercio', async () => {
    comercio('active')
    cobro('rejected', { status_detail: 'cc_rejected_high_risk' })
    conEmail()

    await correr(avisoDeCobro)

    const [, cambios] = mockTenantUpdate.mock.calls[0]

    expect(cambios['integrations.subscriptionMercadoPago.failureReason']).toBe(
      'cc_rejected_high_risk',
    )
    expect(mockSendEmail.mock.calls[0][0].data.failureReason).toBe(
      'El cobro fue rechazado por prevención de fraude',
    )
  })

  test('un motivo desconocido no se le muestra crudo al comercio', async () => {
    comercio('active')
    cobro('rejected', { status_detail: 'cc_rejected_algo_nuevo' })
    conEmail()

    await correr(avisoDeCobro)

    expect(mockSendEmail.mock.calls[0][0].data.failureReason).toBe(
      'El emisor de la tarjeta rechazó el cobro',
    )
  })

  test('dos retomas de un evento abandonado compiten por el mismo updatedAt', async () => {
    const updatedAt = new Date(Date.now() - 11 * 60 * 1000)

    mockEventCreate.mockRejectedValue(duplicado())
    mockEventFindOne.mockResolvedValue({ _id: 'evt-1', status: 'processing', updatedAt })

    await correr()

    expect(mockEventUpdate.mock.calls[0][0]).toEqual({
      _id: 'evt-1',
      status: 'processing',
      updatedAt,
    })
  })
})

describe('webhook de suscripción · códigos HTTP', () => {
  test('un fallo al procesar devuelve 500, no 200', async () => {
    // El 200 le decía a Mercado Pago que el cobro se había aplicado. La
    // suscripción quedaba sin actualizar y el evento se perdía para siempre.
    mockTenantUpdate.mockRejectedValue(new Error('mongo caído'))

    const res = await correr()

    expect(res.statusCode).toBe(500)
    expect(mockEventUpdate).toHaveBeenCalledWith(
      { _id: 'evt-1' },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'failed' }),
      }),
    )
  })

  test('si no se puede ni registrar el evento devuelve 500', async () => {
    mockEventCreate.mockRejectedValue(new Error('mongo caído'))

    const res = await correr()

    expect(res.statusCode).toBe(500)
    expect(mockTenantFindOne).not.toHaveBeenCalled()
  })

  // EL COBRO QUE LLEGA ANTES QUE EL ALTA
  //
  // Medido el 09/12/2026: Mercado Pago avisó el primer cobro de una suscripción a las
  // 01:33:02.8, y el comercio guardó esa suscripción a las 01:33:03.3. El aviso se
  // cerró como «sin tenant» y el cobro no quedó registrado nunca.
  describe('un cobro de una suscripción que todavía no tiene comercio', () => {
    const avisoDeCobro = () => ({
      headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-alta' },
      originalUrl: '/api/webhooks/mercadopago/subscription',
      body: { type: 'subscription_authorized_payment', data: { id: '7034814931' } },
    })

    beforeEach(() => {
      mockResolveTarget.mockResolvedValue({
        preapprovalId: '346c5fc79d8444fc8f0f84d73f00298e',
        payment: { id: 193051230313, status: 'approved' },
      })
    })

    test('se rechaza para que Mercado Pago lo reintente, no se cierra', async () => {
      mockTenantFindOne.mockResolvedValue(null)

      const res = await correr(avisoDeCobro())

      expect(res.statusCode).toBe(503)
      expect(mockEventUpdate).toHaveBeenCalledWith(
        { _id: 'evt-1' },
        expect.objectContaining({ $set: expect.objectContaining({ status: 'failed' }) }),
      )
      const estados = mockEventUpdate.mock.calls.map(([, cambios]) => cambios?.$set?.status)
      expect(estados).not.toContain('processed')
    })

    test('el reintento, con el alta ya guardada, aplica el cobro', async () => {
      mockEventCreate.mockRejectedValue(duplicado())
      mockEventFindOne.mockResolvedValue({
        _id: 'evt-1',
        status: 'failed',
        receivedAt: new Date(Date.now() - 15 * 60 * 1000),
        updatedAt: new Date(Date.now() - 15 * 60 * 1000),
      })

      const res = await correr(avisoDeCobro())

      expect(res.statusCode).toBe(200)
      expect(mockTenantUpdate).toHaveBeenCalled()
    })

    test('pasadas seis horas se cierra: no se reintenta para siempre', async () => {
      mockTenantFindOne.mockResolvedValue(null)
      mockEventCreate.mockRejectedValue(duplicado())
      mockEventFindOne.mockResolvedValue({
        _id: 'evt-1',
        status: 'failed',
        receivedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
        updatedAt: new Date(Date.now() - 60 * 60 * 1000),
      })

      const res = await correr(avisoDeCobro())

      expect(res.statusCode).toBe(200)
      expect(mockEventUpdate).toHaveBeenLastCalledWith(
        { _id: 'evt-1' },
        expect.objectContaining({ $set: expect.objectContaining({ status: 'processed' }) }),
      )
    })
  })

  // Medido el 09/12/2026 a las 04:48:09: el aviso llegó en el mismo segundo en que se
  // aprobó el pago, /authorized_payments todavía no lo devolvía, y sin el recurso no
  // hay de qué suscripción es. Se cerraba como «sin tenant» y el cobro se perdía.
  describe('un cobro que Mercado Pago todavía no deja leer', () => {
    const aviso = (type, id) => ({
      headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': `req-${id}` },
      originalUrl: '/api/webhooks/mercadopago/subscription',
      body: { type, data: { id } },
    })

    test('el del cobro recurrente se reintenta aunque no se sepa la suscripción', async () => {
      mockResolveTarget.mockResolvedValue({ preapprovalId: null, payment: null })
      mockTenantFindOne.mockResolvedValue(null)

      const res = await correr(aviso('subscription_authorized_payment', '7034818370'))

      expect(res.statusCode).toBe(503)
      const estados = mockEventUpdate.mock.calls.map(([, cambios]) => cambios?.$set?.status)
      expect(estados).not.toContain('processed')
    })

    test('el `payment` con la referencia de una suscripción también se reintenta', async () => {
      // Para el reintento, el aviso del cobro recurrente ya guardó el pago en el
      // comercio y este lo encuentra.
      mockResolveTarget.mockResolvedValue({
        preapprovalId: null,
        payment: {
          id: 194193511804,
          status: 'approved',
          external_reference: 'sub:6b18da62945ca267af3b3637:usuario:1796791685598',
        },
      })
      mockTenantFindOne.mockResolvedValue(null)

      const res = await correr(aviso('payment', '194193511804'))

      expect(res.statusCode).toBe(503)
    })

    test('un `payment` que no es de una suscripción se cierra como antes', async () => {
      mockResolveTarget.mockResolvedValue({
        preapprovalId: null,
        payment: { id: 1, status: 'approved', external_reference: 'orden-123' },
      })
      mockTenantFindOne.mockResolvedValue(null)

      const res = await correr(aviso('payment', '1'))

      expect(res.statusCode).toBe(200)
      expect(mockEventUpdate).toHaveBeenLastCalledWith(
        { _id: 'evt-1' },
        expect.objectContaining({ $set: expect.objectContaining({ status: 'processed' }) }),
      )
    })

    test('pasadas seis horas se cierra igual', async () => {
      mockResolveTarget.mockResolvedValue({ preapprovalId: null, payment: null })
      mockTenantFindOne.mockResolvedValue(null)
      mockEventCreate.mockRejectedValue(duplicado())
      mockEventFindOne.mockResolvedValue({
        _id: 'evt-1',
        status: 'failed',
        receivedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
        updatedAt: new Date(Date.now() - 60 * 60 * 1000),
      })

      const res = await correr(aviso('subscription_authorized_payment', '7034818370'))

      expect(res.statusCode).toBe(200)
      expect(mockEventUpdate).toHaveBeenLastCalledWith(
        { _id: 'evt-1' },
        expect.objectContaining({ $set: expect.objectContaining({ status: 'processed' }) }),
      )
    })
  })

  test('una suscripción sin tenant se cierra con 200 y no se reintenta', async () => {
    // Reintentar no lo va a encontrar. Se cierra el evento para que un
    // reintento no repita la búsqueda.
    mockTenantFindOne.mockResolvedValue(null)

    const res = await correr()

    expect(res.statusCode).toBe(200)
    expect(mockEventUpdate).toHaveBeenCalledWith(
      { _id: 'evt-1' },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'processed' }),
      }),
    )
  })
})

// LOS AVISOS DE PAGO SON LAS RENOVACIONES, Y SE DESCARTABAN TODOS
//
// En `payment` y `subscription_authorized_payment`, data.id es el id de un
// PAGO. El webhook lo usaba tal cual contra
// integrations.subscriptionMercadoPago.subscriptionId, que guarda un id de
// preapproval — 32 caracteres hex contra 10 dígitos. No coinciden nunca.
//
// Medido en producción el 19/09/2026 a las 04:05:
//
//   type=payment  data.id=179804496028
//   -> "Tenant no encontrado para suscripción de MP"
//
// Y ese pago traía metadata.preapproval_id = 89dc868afe674fd39f84664aea5b5f28,
// más el motivo del rechazo: cc_rejected_high_risk sobre una prepaid_card.
// Todo el dato estaba; no se miraba.
//
// Encima esos tipos tampoco estaban en el switch: aunque el comercio se
// resolviera, caían en "Tipo de evento no procesado".

describe('webhook de suscripción · los avisos de pago se aplican', () => {
  const avisoDePago = () => ({
    headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-pago' },
    originalUrl: '/api/webhooks/mercadopago/subscription',
    body: { type: 'payment', data: { id: '179804496028' } },
  })

  test('resuelve el comercio desde el pago, no desde data.id', async () => {
    // ESTA ES LA PROPIEDAD. Antes: "Tenant no encontrado" y evento descartado.
    mockResolveTarget.mockResolvedValue({
      preapprovalId: '89dc868afe674fd39f84664aea5b5f28',
      payment: { status: 'approved' },
    })

    const res = await correr(avisoDePago())

    expect(res.statusCode).toBe(200)
    expect(mockTenantFindOne).toHaveBeenCalledWith({
      'integrations.subscriptionMercadoPago.subscriptionId': '89dc868afe674fd39f84664aea5b5f28',
    })
    // Y se aplicó: un cobro aprobado deja la suscripción activa.
    expect(mockTenantUpdate).toHaveBeenCalled()
  })

  test('un cobro rechazado NO se aplica como aprobado', async () => {
    // El caso real: cc_rejected_high_risk sobre una tarjeta prepaga. Tratarlo
    // como aprobado dejaría al comercio activo sin haber pagado.
    mockResolveTarget.mockResolvedValue({
      preapprovalId: '89dc868afe674fd39f84664aea5b5f28',
      payment: {
        status: 'rejected',
        status_detail: 'cc_rejected_high_risk',
        payment_method_id: 'master',
        payment_type_id: 'prepaid_card',
      },
    })

    const res = await correr(avisoDePago())

    expect(res.statusCode).toBe(200)

    const estados = mockTenantUpdate.mock.calls.map(([, cambios]) => cambios?.subscriptionStatus)
    expect(estados).not.toContain('active')
  })

  test('sin poder consultar el pago no se decide nada', async () => {
    // Marcar un cobro como aprobado o rechazado sin saberlo es peor que no
    // hacer nada: una caída de la API de Mercado Pago daría de baja o de alta
    // a comercios por adivinanza.
    mockResolveTarget.mockResolvedValue({
      preapprovalId: '89dc868afe674fd39f84664aea5b5f28',
      payment: null,
    })

    const res = await correr(avisoDePago())

    expect(res.statusCode).toBe(200)
    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })

  test('un cobro que no dice su suscripción se encuentra por el último cobro guardado', async () => {
    // El primer cobro con tarjeta desde el panel no trae metadata ni
    // point_of_interaction: medido sobre el pago 193051230313. Su reembolso llega
    // igual, y tiene que dejar al comercio sin el período pago.
    mockResolveTarget.mockResolvedValue({
      preapprovalId: null,
      payment: {
        id: 193051230313,
        status: 'refunded',
        status_detail: 'refunded',
        date_approved: '2026-12-09T01:33:02.000Z',
      },
    })
    mockTenantFindOne.mockResolvedValue({
      ...TENANT,
      integrations: { subscriptionMercadoPago: { subscriptionId: 'mp-sub-1' } },
    })

    const res = await correr(avisoDePago())

    expect(res.statusCode).toBe(200)
    expect(mockTenantFindOne).toHaveBeenCalledWith({
      'integrations.subscriptionMercadoPago.lastPaymentId': '193051230313',
    })
    const estados = mockTenantUpdate.mock.calls.map(([, cambios]) => cambios?.subscriptionStatus)
    expect(estados).toContain('past_due')
  })

  test('si el pago no dice de qué suscripción es, no se toca a nadie', async () => {
    mockResolveTarget.mockResolvedValue({ preapprovalId: null, payment: null })

    const res = await correr(avisoDePago())

    expect(res.statusCode).toBe(200)
    expect(mockTenantFindOne).not.toHaveBeenCalled()
    expect(mockTenantUpdate).not.toHaveBeenCalled()
  })
})

describe('webhook · el aviso al comercio cuando un cobro se revierte', () => {
  const aviso = { ...pedido(), body: { type: 'payment', data: { id: '555' } } }
  const reembolsado = {
    id: 555,
    status: 'refunded',
    status_detail: 'refunded',
    date_approved: '2026-11-01T00:00:00.000Z',
  }

  beforeEach(() => {
    mockTenantFindOne.mockResolvedValue({ ...TENANT, subscriptionStatus: 'active' })
    mockResolveTarget.mockResolvedValue({ preapprovalId: 'mp-sub-1', payment: reembolsado })
    mockTenantUpdate.mockResolvedValue({
      ...TENANT,
      integrations: { subscriptionMercadoPago: { payerEmail: 'duenio@comercio.com' } },
    })
  })

  test('el comercio se entera, con el motivo en palabras', async () => {
    await correr(aviso)

    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockSendEmail.mock.calls[0][0]).toMatchObject({
      to: 'duenio@comercio.com',
      template: 'subscription-payment-reversed',
      data: { reversalReason: 'El cobro fue reembolsado' },
    })
  })

  test('si ya se había aplicado, no se manda otro correo', async () => {
    mockTenantFindOne.mockResolvedValue({
      ...TENANT,
      subscriptionStatus: 'past_due',
      integrations: { subscriptionMercadoPago: { payerEmail: 'duenio@comercio.com' } },
    })
    mockTenantUpdate.mockResolvedValue(null)

    const res = await correr(aviso)

    expect(res.statusCode).toBe(200)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  test('un correo caído no pide el reintento: la reversión ya quedó', async () => {
    mockSendEmail.mockRejectedValue(new Error('sin proveedor'))

    expect((await correr(aviso)).statusCode).toBe(200)
  })
})

describe('webhook · el aviso al comercio cuando pausa la suscripción', () => {
  const aviso = {
    ...pedido(),
    body: { type: 'subscription_preapproval', data: { id: 'mp-sub-1' } },
  }

  beforeEach(() => {
    mockTenantFindOne.mockResolvedValue({ ...TENANT, subscriptionStatus: 'active' })
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      preapproval: { id: 'mp-sub-1', status: 'paused' },
    })
    mockTenantUpdate.mockResolvedValue({
      ...TENANT,
      integrations: { subscriptionMercadoPago: { payerEmail: 'duenio@comercio.com' } },
    })
  })

  test('el comercio se entera de cómo reactivarla', async () => {
    await correr(aviso)

    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockSendEmail.mock.calls[0][0]).toMatchObject({
      to: 'duenio@comercio.com',
      template: 'subscription-paused',
    })
  })

  test('si ya se había aplicado, no se manda otro correo', async () => {
    mockTenantUpdate.mockResolvedValue(null)

    expect((await correr(aviso)).statusCode).toBe(200)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  test('un correo caído no pide el reintento: la pausa ya quedó', async () => {
    mockSendEmail.mockRejectedValue(new Error('sin proveedor'))

    expect((await correr(aviso)).statusCode).toBe(200)
  })
})

// Una baja de plan rige desde la renovación: hasta ese cobro el comercio sigue con lo que
// pagó, y con ese cobro pasa al plan nuevo. Se decide con la fecha del COBRO, no con la
// hora del aviso, y solo con un cobro de la suscripción en la que se pidió.
describe('webhook · la baja de plan entra con el cobro de la renovación', () => {
  const DIA = 24 * 60 * 60 * 1000
  const PEDIDA = new Date('2026-12-05T12:00:00.000Z')
  const RENOVACION = new Date('2027-01-04T13:00:00.000Z')

  const avisoDePago = () => ({
    headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-renovacion' },
    originalUrl: '/api/webhooks/mercadopago/subscription',
    body: { type: 'payment', data: { id: '179804496099' } },
  })

  const conBaja = ({ cobradoEl, suscripcionDeLaBaja = 'mp-sub-1', efectiva = RENOVACION }) => {
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      payment: {
        status: 'approved',
        ...(cobradoEl ? { date_approved: cobradoEl.toISOString() } : {}),
      },
    })
    mockTenantFindOne.mockResolvedValue({
      ...TENANT,
      plan: 'pro',
      integrations: {
        subscriptionMercadoPago: {
          subscriptionId: 'mp-sub-1',
          pendingPlan: 'starter',
          pendingPlanEffectiveAt: efectiva,
          pendingPlanRequestedAt: PEDIDA,
          ...(suscripcionDeLaBaja ? { pendingPlanSubscriptionId: suscripcionDeLaBaja } : {}),
        },
      },
    })
  }

  const cambios = () => mockTenantUpdate.mock.calls.map(([, update]) => update)
  const bajo = () => cambios().some(update => update?.plan === 'starter')

  test('el cobro de la renovación la aplica', async () => {
    conBaja({ cobradoEl: RENOVACION })

    await correr(avisoDePago())

    expect(cambios()).toContainEqual(
      expect.objectContaining({
        plan: 'starter',
        'integrations.subscriptionMercadoPago.planSelected': 'starter',
        'integrations.subscriptionMercadoPago.pendingPlan': null,
        'integrations.subscriptionMercadoPago.pendingPlanSubscriptionId': null,
      }),
    )
  })

  test('el aviso atrasado de un cobro anterior no la adelanta, llegue cuando llegue', async () => {
    // ESTE ERA EL HUECO. Con la hora del aviso, uno reintentado después de la renovación
    // bajaba al comercio antes de pagar el precio nuevo.
    conBaja({ cobradoEl: new Date(RENOVACION.getTime() - 20 * DIA) })

    await correr(avisoDePago())

    expect(bajo()).toBe(false)
  })

  test('un cobro anterior al pedido tampoco, aunque no se sepa la renovación', async () => {
    conBaja({ cobradoEl: new Date(PEDIDA.getTime() - DIA), efectiva: null })

    await correr(avisoDePago())

    expect(bajo()).toBe(false)
  })

  test('sin fecha de cobro no se aplica: espera al aviso del cobro', async () => {
    conBaja({ cobradoEl: null })

    await correr(avisoDePago())

    expect(bajo()).toBe(false)
  })

  test('una baja pedida sobre otra suscripción no baja la nueva', async () => {
    // El comercio canceló y volvió a suscribirse a Pro: Mercado Pago le cobra Pro.
    conBaja({ cobradoEl: RENOVACION, suscripcionDeLaBaja: 'mp-sub-vieja' })

    await correr(avisoDePago())

    expect(bajo()).toBe(false)
  })

  test('una baja programada antes de guardar la suscripción sigue valiendo', async () => {
    conBaja({ cobradoEl: RENOVACION, suscripcionDeLaBaja: null })

    await correr(avisoDePago())

    expect(bajo()).toBe(true)
  })

  test('sin baja pendiente, un cobro no toca el plan', async () => {
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      payment: { status: 'approved', date_approved: RENOVACION.toISOString() },
    })

    await correr(avisoDePago())

    expect(cambios().some(update => 'plan' in (update || {}))).toBe(false)
  })
})

describe('webhook · una suscripción nueva no hereda una baja vieja', () => {
  test('activarla borra la baja pendiente', async () => {
    // Si el comercio canceló con una baja pendiente y volvió a suscribirse, esa baja era
    // de la suscripción anterior.
    mockTenantFindOne.mockResolvedValue({
      ...TENANT,
      subscriptionStatus: 'cancelled',
      integrations: {
        subscriptionMercadoPago: {
          subscriptionId: 'mp-sub-1',
          pendingPlan: 'starter',
          pendingPlanSubscriptionId: 'mp-sub-vieja',
        },
      },
    })
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      preapproval: { id: 'mp-sub-1', status: 'authorized' },
    })

    await correr({
      headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-alta-nueva' },
      originalUrl: '/api/webhooks/mercadopago/subscription',
      body: { type: 'subscription_preapproval', data: { id: 'mp-sub-1' } },
    })

    const activacion = mockTenantUpdate.mock.calls
      .map(([, update]) => update)
      .find(update => update?.subscriptionStatus === 'active')

    expect(activacion).toMatchObject({
      'integrations.subscriptionMercadoPago.pendingPlan': null,
      'integrations.subscriptionMercadoPago.pendingPlanSubscriptionId': null,
    })
  })
})

// LO QUE PAGA EL COMERCIO SALE DE MERCADO PAGO, NO DEL CATÁLOGO.
//
// Los reportes usaban el precio de catálogo. Quien se suscribió antes de un aumento
// paga su cuota, y con una baja programada el próximo cobro ya sale al precio nuevo.
describe('webhook · lo que paga el comercio sale de Mercado Pago', () => {
  const avisoDePago = () => ({
    headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-importe' },
    originalUrl: '/api/webhooks/mercadopago/subscription',
    body: { type: 'payment', data: { id: '179804496111' } },
  })

  const avisoDeSuscripcion = () => ({
    headers: { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-cuota' },
    originalUrl: '/api/webhooks/mercadopago/subscription',
    body: { type: 'subscription_preapproval', data: { id: 'mp-sub-1' } },
  })

  // Las escrituras con $set se aplanan: lo que importa es qué campo se escribe.
  const cambios = () =>
    mockTenantUpdate.mock.calls.map(([, update]) => ({ ...update, ...(update?.$set || {}) }))
  const LO_COBRADO = 'integrations.subscriptionMercadoPago.lastPaymentAmountArs'
  const COBRADO_EL = 'integrations.subscriptionMercadoPago.lastPaymentAmountAt'
  const LA_CUOTA = 'integrations.subscriptionMercadoPago.amountArs'
  const RENOVACION = '2027-01-04T13:00:00.000Z'

  const cobro = extra =>
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      payment: { status: 'approved', currency_id: 'ARS', ...extra },
    })

  test('un cobro aprobado guarda lo que se cobró, con la fecha del cobro', async () => {
    cobro({ transaction_amount: 48000, date_approved: RENOVACION })

    await correr(avisoDePago())

    const guardado = cambios().find(update => LO_COBRADO in update)
    expect(guardado[LO_COBRADO]).toBe(48000)
    expect(guardado[COBRADO_EL].toISOString()).toBe(RENOVACION)
  })

  test('guarda también el id del cobro, para encontrarlo cuando se revierta', async () => {
    cobro({ id: 193051230313, transaction_amount: 10000, date_approved: RENOVACION })

    await correr(avisoDePago())

    const guardado = cambios().find(update => LO_COBRADO in update)
    expect(guardado['integrations.subscriptionMercadoPago.lastPaymentId']).toBe('193051230313')
  })

  test('guarda de qué suscripción es el cobro', async () => {
    // Sin esto, un comercio que cambió de plan seguía con el cobro del plan anterior y
    // la auditoría no sabía que el del plan nuevo faltaba.
    cobro({ id: 193051230313, transaction_amount: 10000, date_approved: RENOVACION })

    await correr(avisoDePago())

    const guardado = cambios().find(update => LO_COBRADO in update)
    expect(guardado['integrations.subscriptionMercadoPago.lastPaymentSubscriptionId']).toBe(
      'mp-sub-1',
    )
  })

  test('un aviso atrasado de un cobro anterior no pisa uno más nuevo', async () => {
    // Lo decide la base: solo escribe si no hay fecha guardada o la guardada es anterior.
    cobro({ transaction_amount: 48000, date_approved: RENOVACION })

    await correr(avisoDePago())

    const [filtro] = mockTenantUpdate.mock.calls.find(([, update]) => update?.$set?.[LO_COBRADO])
    expect(filtro.$or).toEqual([
      { [COBRADO_EL]: null },
      { [COBRADO_EL]: { $lt: new Date(RENOVACION) } },
    ])
  })

  test('un cobro nuevo marca dónde arranca el cupo de IA', async () => {
    cobro({ transaction_amount: 48000, date_approved: RENOVACION })

    await correr(avisoDePago())

    expect(mockMarkAiRenewal).toHaveBeenCalledWith(TENANT._id, new Date(RENOVACION))
  })

  test('un aviso atrasado no vuelve a marcar el cupo de IA', async () => {
    cobro({ transaction_amount: 48000, date_approved: RENOVACION })
    // La base no escribe lo cobrado: ya tiene un cobro más nuevo.
    mockTenantUpdate.mockImplementation(async (filtro, update) =>
      update?.$set?.[LO_COBRADO] ? null : { ...TENANT, integrations: {} },
    )

    await correr(avisoDePago())

    expect(mockMarkAiRenewal).not.toHaveBeenCalled()
  })

  test('si la marca del cupo falla, el pago se confirma igual', async () => {
    cobro({ transaction_amount: 48000, date_approved: RENOVACION })
    mockMarkAiRenewal.mockRejectedValueOnce(new Error('sin base'))

    const res = await correr(avisoDePago())

    expect(mockMarkAiRenewal).toHaveBeenCalled()
    expect(res.statusCode).toBe(200)
    expect(cambios().some(update => LO_COBRADO in update)).toBe(true)
  })

  test('sin fecha de cobro no se guarda: no hay con qué ordenarlo', async () => {
    cobro({ transaction_amount: 48000 })

    await correr(avisoDePago())

    expect(mockTenantUpdate).toHaveBeenCalled()
    expect(cambios().some(update => LO_COBRADO in update)).toBe(false)
  })

  test('un cobro sin importe no borra el último que se supo', async () => {
    // El aviso del cobro recurrente trae el pago anidado sin importe.
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      payment: { status: 'approved' },
    })

    await correr(avisoDePago())

    expect(mockTenantUpdate).toHaveBeenCalled()
    expect(cambios().some(update => LO_COBRADO in update)).toBe(false)
  })

  test('un importe en otra moneda no se guarda como pesos', async () => {
    cobro({ transaction_amount: 40, currency_id: 'USD', date_approved: RENOVACION })

    await correr(avisoDePago())

    expect(cambios().some(update => LO_COBRADO in update)).toBe(false)
  })

  test('activar guarda la cuota y olvida lo cobrado por otra suscripción', async () => {
    mockTenantFindOne.mockResolvedValue({
      ...TENANT,
      subscriptionStatus: 'cancelled',
      integrations: { subscriptionMercadoPago: { subscriptionId: 'mp-sub-1' } },
    })
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      preapproval: {
        id: 'mp-sub-1',
        status: 'authorized',
        auto_recurring: { transaction_amount: 50000, currency_id: 'ARS' },
      },
    })

    await correr(avisoDeSuscripcion())

    const activacion = cambios().find(update => update.subscriptionStatus === 'active')
    expect(activacion).toMatchObject({ [LA_CUOTA]: 50000, [LO_COBRADO]: null, [COBRADO_EL]: null })
  })

  test('un cambio de la suscripción actualiza la cuota', async () => {
    // Un cambio de plan o un precio nuevo aplicado desde el panel.
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      preapproval: {
        id: 'mp-sub-1',
        status: 'authorized',
        auto_recurring: { transaction_amount: 45000, currency_id: 'ARS' },
      },
    })

    await correr(avisoDeSuscripcion())

    expect(cambios()).toContainEqual(expect.objectContaining({ [LA_CUOTA]: 45000 }))
  })

  test('sin importe en la suscripción, la cuota guardada no se pisa', async () => {
    mockResolveTarget.mockResolvedValue({
      preapprovalId: 'mp-sub-1',
      preapproval: { id: 'mp-sub-1', status: 'authorized' },
    })

    await correr(avisoDeSuscripcion())

    expect(mockTenantUpdate).toHaveBeenCalled()
    expect(cambios().some(update => LA_CUOTA in update)).toBe(false)
  })
})
