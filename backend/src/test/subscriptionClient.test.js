// El alta de suscripciones tiene que llegar a Mercado Pago.
//
// No llegaba. subscriptionCtrl armaba su cliente con
// `createMercadoPagoPaymentClient(tenant._id)`, y eso fallaba de tres formas a
// la vez:
//
//   1. Esa función espera un TOKEN DE ACCESO y valida que empiece con
//      `APP_USR-` o `TEST-`. Le pasaban el id del comercio, así que lanzaba
//      MP_ACCESS_TOKEN_INVALID y el controlador devolvía 503 antes de tocar
//      Mercado Pago.
//   2. Devuelve un cliente de PAGOS; las suscripciones son otro recurso
//      (PreApproval).
//   3. El código llamaba `mpClient.subscription.create(...)`, un método que el
//      cliente de pagos no tiene.
//
// El resultado en producción: cero suscripciones creadas, `trialEndsAt` en null
// y ningún id guardado. No es que se perdieran — no se creaba ninguna.
//
// Lo que estos tests fijan es que el camino de ida exista: que el cliente sea el
// de suscripciones, que use las credenciales de HENKO y no las del comercio, y
// que el controlador llame a un método que existe.

import { jest } from '@jest/globals'

const TENANT = { _id: '64b7f0000000000000000001', name: 'Comercio' }
const USER_ID = '64b7f0000000000000000009'

const mockCreate = jest.fn()
const mockTenantUpdate = jest.fn()
const mockSendEmail = jest.fn()
const mockResolveTenant = jest.fn()

const mockTenantFindById = jest.fn()
const mockAdquirirLock = jest.fn(async () => true)
const mockSoltarLock = jest.fn(async () => undefined)

jest.unstable_mockModule('../models/tenantModel.js', () => ({
  default: {
    findByIdAndUpdate: mockTenantUpdate,
    findById: mockTenantFindById,
    findOne: jest.fn(),
  },
}))

jest.unstable_mockModule('../services/paymentConcurrencyService.js', () => ({
  acquirePaymentLock: mockAdquirirLock,
  releasePaymentLock: mockSoltarLock,
}))

jest.unstable_mockModule('../services/emailService.js', () => ({
  sendTemplateEmail: mockSendEmail,
}))

jest.unstable_mockModule('../../config/logger.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

// La forma REAL de lo que devuelve: no es el documento del comercio, es el
// resultado de resolver a quién pertenece la request. Mockearlo devolviendo un
// Tenant sería reproducir el malentendido que causó el bug.
jest.unstable_mockModule('../utils/requestContext.js', () => ({
  resolveAuthorizedTenantFromRequest: mockResolveTenant,
  getUserIdFromRequest: () => USER_ID,
  getTenantIdFromRequest: () => TENANT._id,
  isValidObjectId: () => true,
  toObjectId: value => value,
}))

const { createSubscriptionClient } = await import('../services/subscriptionPaymentService.js')

const TOKEN_ORIGINAL = process.env.MP_ACCESS_TOKEN

afterEach(() => {
  if (TOKEN_ORIGINAL === undefined) delete process.env.MP_ACCESS_TOKEN
  else process.env.MP_ACCESS_TOKEN = TOKEN_ORIGINAL
  jest.clearAllMocks()
})

describe('createSubscriptionClient · el cliente correcto', () => {
  test('expone los métodos de suscripciones, no los de pagos', () => {
    // Un cliente de pagos no tiene create/get/update de preapproval, y era
    // exactamente el que se estaba construyendo.
    const cliente = createSubscriptionClient()

    expect(typeof cliente.create).toBe('function')
    expect(typeof cliente.get).toBe('function')
    expect(typeof cliente.update).toBe('function')
  })

  test('NO tiene el `.subscription` que el controlador llamaba', () => {
    // La llamada vieja era mpClient.subscription.create(...). Si alguien la
    // reintroduce, esto deja claro que ese objeto no existe.
    expect(createSubscriptionClient().subscription).toBeUndefined()
  })

  test('no recibe ningún argumento: las credenciales son de la plataforma', () => {
    // El comercio le paga a HENKO, así que la plata entra a la cuenta de HENKO.
    // Pasarle el id del comercio era la raíz del error.
    expect(createSubscriptionClient.length).toBe(0)
  })
})

describe('createSubscriptionClient · credenciales ausentes', () => {
  // El módulo lee env.mercadoPago.accessToken, que se resuelve al cargar
  // config/env.js. Estos casos comprueban la validación con el valor que ese
  // módulo ya tiene.
  test('un token con formato de Mercado Pago es aceptado', () => {
    const token = String(process.env.MP_ACCESS_TOKEN || '')

    // El entorno de test trae una credencial de prueba o productiva; en
    // cualquiera de los dos casos la fábrica no debe lanzar.
    if (token.startsWith('APP_USR-') || token.startsWith('TEST-')) {
      expect(() => createSubscriptionClient()).not.toThrow()
    } else {
      // Sin credencial, falla de forma explícita y con 500: es un problema de
      // configuración de la plataforma, no del comercio que se quiso suscribir.
      expect(() => createSubscriptionClient()).toThrow('MP_ACCESS_TOKEN_INVALID')
    }
  })

  test('un id de comercio NO es una credencial válida', () => {
    // Es literalmente lo que se le pasaba. Se comprueba contra la misma regla
    // que usaba la función vieja para rechazarlo.
    const pareceCredencial = valor =>
      String(valor).startsWith('APP_USR-') || String(valor).startsWith('TEST-')

    expect(pareceCredencial(TENANT._id)).toBe(false)
  })
})

describe('subscriptionCtrl · el alta llega a Mercado Pago', () => {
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

  // Exactamente lo que envía el Brick de Mercado Pago. SIN `payer.name`: no lo
  // manda, porque el nombre del titular viaja dentro del token de la tarjeta.
  const pedido = () => ({
    user: { _id: USER_ID, tenantId: TENANT._id },
    body: {
      plan: 'pro',
      token: 'fa2a788ac4f2ff028502dd2b9471f04a',
      paymentMethodId: 'master',
      issuerId: '12468',
      payer: {
        email: 'duenio@comercio.com',
        identification: { type: 'DNI', number: '32680474' },
      },
    },
  })

  test('se llama create() sobre el cliente, y la respuesta no es 503', async () => {
    // El 503 era el síntoma: "Mercado Pago no está disponible" sin que se
    // hubiera intentado ninguna llamada.
    jest.resetModules()

    jest.unstable_mockModule('../services/subscriptionPaymentService.js', () => ({
      createSubscriptionClient: () => ({ create: mockCreate }),
      buildMercadoPagoSubscriptionData: () => ({ subscriptionData: {} }),
      mapMercadoPagoSubscriptionError: () => ({ status: 400, message: 'x' }),
      mapMercadoPagoSubscriptionStatus: () => 'active',
      createAuthorizableSubscription: async () => ({ id: null, status: null, initPoint: null }),
      createSubscriptionInvoiceClient: jest.fn(),
      resolveSubscriptionEventTarget: jest.fn(),
      fetchPlatformPayment: jest.fn(),
      fetchPreapproval: jest.fn(),
      mapSubscriptionInvoice: jest.fn(),
      readProviderAmountArs: recurso => recurso?.auto_recurring?.transaction_amount ?? null,
      readProviderBillingDates: () => ({
        currentPeriodStart: null,
        currentPeriodEnd: null,
        nextBillingAt: null,
      }),
    }))

    mockCreate.mockResolvedValue({
      id: 'mp-sub-1',
      status: 'authorized',
      auto_recurring: { transaction_amount: 65000, currency_id: 'ARS' },
    })
    // Lo que devuelve de verdad: la resolución, no el documento.
    mockResolveTenant.mockResolvedValue({
      tenantId: TENANT._id,
      tenantObjectId: TENANT._id,
      source: 'user',
    })
    mockTenantFindById.mockResolvedValue(TENANT)
    mockTenantUpdate.mockResolvedValue({ ...TENANT, integrations: {} })
    mockSendEmail.mockResolvedValue({})

    const { processSubscriptionPayment } = await import('../controller/subscriptionCtrl.js')

    const res = respuesta()
    await processSubscriptionPayment(pedido(), res)

    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(res.statusCode).not.toBe(503)
    // Y guarda la cuota que informó Mercado Pago: es la que usan los reportes.
    const alta = mockTenantUpdate.mock.calls.map(([, update]) => update).find(u => u?.plan)
    expect(alta['integrations.subscriptionMercadoPago'].amountArs).toBe(65000)
  })

  test("el alta no muere con 'Cannot read properties of undefined'", async () => {
    // El error exacto que devolvía producción, con su 400.
    //
    // resolveAuthorizedTenantFromRequest devuelve
    // { tenantId, tenantObjectId, userTenantId, source }, y el handler lo
    // guardaba en una variable llamada `tenant` para después leer `tenant._id`.
    // Ese undefined llegaba a `tenantId.toString()` al armar el metadata de
    // Mercado Pago.
    jest.resetModules()

    jest.unstable_mockModule('../services/subscriptionPaymentService.js', () => ({
      createSubscriptionClient: () => ({ create: mockCreate }),
      // El builder REAL hace tenantId.toString(); replicarlo es lo que hace que
      // este test valga.
      buildMercadoPagoSubscriptionData: ({ tenantId, userId }) => ({
        subscriptionData: {
          metadata: { tenant_id: tenantId.toString(), user_id: userId.toString() },
        },
      }),
      mapMercadoPagoSubscriptionError: () => ({ status: 400, message: 'x' }),
      mapMercadoPagoSubscriptionStatus: () => 'active',
      createAuthorizableSubscription: async () => ({ id: null, status: null, initPoint: null }),
      createSubscriptionInvoiceClient: jest.fn(),
      resolveSubscriptionEventTarget: jest.fn(),
      fetchPlatformPayment: jest.fn(),
      fetchPreapproval: jest.fn(),
      mapSubscriptionInvoice: jest.fn(),
      readProviderAmountArs: () => null,
      readProviderBillingDates: () => ({
        currentPeriodStart: null,
        currentPeriodEnd: null,
        nextBillingAt: null,
      }),
    }))

    mockCreate.mockResolvedValue({ id: 'mp-sub-1', status: 'authorized' })
    mockResolveTenant.mockResolvedValue({
      tenantId: TENANT._id,
      tenantObjectId: TENANT._id,
      source: 'user',
    })
    mockTenantFindById.mockResolvedValue(TENANT)
    mockTenantUpdate.mockResolvedValue({ ...TENANT, integrations: {} })
    mockSendEmail.mockResolvedValue({})

    const { processSubscriptionPayment } = await import('../controller/subscriptionCtrl.js')

    const res = respuesta()
    await processSubscriptionPayment(pedido(), res)

    expect(String(res.body?.message || '')).not.toContain('Cannot read properties of undefined')
    expect(res.statusCode).not.toBe(400)

    // Y el id que viajó a Mercado Pago es el del comercio, no undefined.
    const [[{ body }]] = mockCreate.mock.calls
    expect(body.metadata.tenant_id).toBe(TENANT._id)
  })
})

describe('subscriptionCtrl · acepta lo que manda el Brick', () => {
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

  test('un pago sin payer.name NO se rechaza', async () => {
    // Rechazaba todos: la validación exigía `payer.name`, un campo del
    // formulario propio que el Brick reemplazó. El síntoma en producción era
    // 400 "Datos del pagador incompletos" con una tarjeta perfectamente
    // tokenizada.
    jest.resetModules()

    jest.unstable_mockModule('../services/subscriptionPaymentService.js', () => ({
      createSubscriptionClient: () => ({ create: mockCreate }),
      buildMercadoPagoSubscriptionData: () => ({ subscriptionData: {} }),
      mapMercadoPagoSubscriptionError: () => ({ status: 400, message: 'x' }),
      mapMercadoPagoSubscriptionStatus: () => 'active',
      createAuthorizableSubscription: async () => ({ id: null, status: null, initPoint: null }),
      createSubscriptionInvoiceClient: jest.fn(),
      resolveSubscriptionEventTarget: jest.fn(),
      fetchPlatformPayment: jest.fn(),
      fetchPreapproval: jest.fn(),
      mapSubscriptionInvoice: jest.fn(),
      readProviderAmountArs: () => null,
      readProviderBillingDates: () => ({
        currentPeriodStart: null,
        currentPeriodEnd: null,
        nextBillingAt: null,
      }),
    }))

    mockCreate.mockResolvedValue({ id: 'mp-sub-1', status: 'authorized' })
    mockResolveTenant.mockResolvedValue({
      tenantId: TENANT._id,
      tenantObjectId: TENANT._id,
      source: 'user',
    })
    mockTenantFindById.mockResolvedValue(TENANT)
    mockTenantUpdate.mockResolvedValue({ ...TENANT, integrations: {} })
    mockSendEmail.mockResolvedValue({})

    const { processSubscriptionPayment } = await import('../controller/subscriptionCtrl.js')

    const req = {
      user: { _id: USER_ID, tenantId: TENANT._id },
      body: {
        plan: 'pro',
        token: 'fa2a788ac4f2ff028502dd2b9471f04a',
        payer: { email: 'duenio@comercio.com' },
      },
    }

    const res = respuesta()
    await processSubscriptionPayment(req, res)

    expect(String(res.body?.message || '')).not.toContain('pagador incompletos')
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })

  test('sin email sí se rechaza: es lo único que Mercado Pago necesita', async () => {
    jest.resetModules()

    jest.unstable_mockModule('../services/subscriptionPaymentService.js', () => ({
      createSubscriptionClient: () => ({ create: mockCreate }),
      buildMercadoPagoSubscriptionData: () => ({ subscriptionData: {} }),
      mapMercadoPagoSubscriptionError: () => ({ status: 400, message: 'x' }),
      mapMercadoPagoSubscriptionStatus: () => 'active',
      createAuthorizableSubscription: async () => ({ id: null, status: null, initPoint: null }),
      createSubscriptionInvoiceClient: jest.fn(),
      resolveSubscriptionEventTarget: jest.fn(),
      fetchPlatformPayment: jest.fn(),
      fetchPreapproval: jest.fn(),
      mapSubscriptionInvoice: jest.fn(),
      readProviderAmountArs: () => null,
      readProviderBillingDates: () => ({
        currentPeriodStart: null,
        currentPeriodEnd: null,
        nextBillingAt: null,
      }),
    }))

    mockResolveTenant.mockResolvedValue({
      tenantId: TENANT._id,
      tenantObjectId: TENANT._id,
      source: 'user',
    })
    mockTenantFindById.mockResolvedValue(TENANT)

    const { processSubscriptionPayment } = await import('../controller/subscriptionCtrl.js')

    const res = respuesta()
    await processSubscriptionPayment(
      {
        user: { _id: USER_ID, tenantId: TENANT._id },
        body: { plan: 'pro', token: 'tok', payer: {} },
      },
      res,
    )

    expect(res.statusCode).toBe(400)
    expect(res.body.message).toContain('email')
  })
})

// SUSCRIBIRSE A HENKO NO NECESITA LAS CREDENCIALES DEL COMERCIO
//
// Hay dos Mercado Pago en juego y son independientes:
//
//   el del COMERCIO      cobrarle a SUS clientes en su tienda
//   el de la PLATAFORMA  cobrarle al comercio SU suscripción a HENKO
//
// getSubscriptionConfig es la segunda, y aun así llamaba a
// getTenantMercadoPagoContext y cortaba con 503 cuando el comercio no tenía
// las suyas cargadas. Medido en producción el 18/09/2026 a las 20:01, sobre un
// comercio recién creado:
//
//   Error en getSubscriptionConfig: "Mercado Pago no tiene credenciales
//   válidas para este comercio"  503
//
// El comercio lee "Mercado Pago no está configurado", entiende que tiene que
// cargar SUS keys para suscribirse, las carga, y las dos cosas quedan
// enredadas. Y bloquea el camino de COBRAR: un comercio que no puede
// suscribirse hasta terminar de configurar su tienda es un comercio que no
// paga.

describe('configuración de suscripción · los dos Mercado Pago son independientes', () => {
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

  const prepararConfig = async ({ comercioTieneMp }) => {
    jest.resetModules()
    process.env.MP_PUBLIC_KEY = 'APP_USR-clave-de-la-plataforma'

    jest.unstable_mockModule('../services/paymentTenantConfigService.js', () => ({
      getTenantMercadoPagoContext: async () => {
        if (!comercioTieneMp) {
          const e = new Error('Mercado Pago no tiene credenciales válidas para este comercio')
          e.statusCode = 503
          throw e
        }
        return {
          publicKey: 'APP_USR-clave-DEL-COMERCIO',
          accessToken: 'APP_USR-x',
          mode: 'production',
        }
      },
      getTenantConfig: async () => ({}),
      getTenantToken: async () => 'APP_USR-x',
      getTenantPaymentPublicConfig: async () => ({}),
      createMercadoPagoPaymentClient: () => ({}),
      describeMpAccount: async () => ({ isTestAccount: false }),
      extractMpAccountId: () => null,
    }))

    mockResolveTenant.mockResolvedValue({
      tenantId: TENANT._id,
      tenantObjectId: TENANT._id,
      source: 'user',
    })
    mockTenantFindById.mockReturnValue({
      select: () =>
        Promise.resolve({ plan: 'starter', subscriptionStatus: 'trialing', trialEndsAt: null }),
    })

    const { getSubscriptionConfig } = await import('../controller/subscriptionCtrl.js')
    const res = respuesta()
    await getSubscriptionConfig({}, res)
    return res
  }

  test('un comercio recién creado, sin sus keys, PUEDE abrir el checkout', async () => {
    // ESTA ES LA PROPIEDAD. Antes: 503 y el alta bloqueada.
    const res = await prepararConfig({ comercioTieneMp: false })

    expect(res.statusCode).toBe(200)
    expect(res.body?.data?.mpPublicKey).toBe('APP_USR-clave-de-la-plataforma')
  })

  test('la clave que se devuelve es la de HENKO, nunca la del comercio', async () => {
    // El token de tarjeta lo tiene que crear la misma cuenta que después lo
    // consume, y esta suscripción la cobra la plataforma. Devolver la del
    // comercio da un token que la cuenta de HENKO no puede usar, y el rechazo
    // de Mercado Pago no dice eso: dice que el token está mal.
    const res = await prepararConfig({ comercioTieneMp: true })

    expect(res.body?.data?.mpPublicKey).toBe('APP_USR-clave-de-la-plataforma')
    expect(res.body?.data?.mpPublicKey).not.toBe('APP_USR-clave-DEL-COMERCIO')
  })

  test('informa si el comercio ya puede cobrarle a sus clientes, sin bloquear', async () => {
    // El dato sigue siendo útil —el panel puede sugerir el siguiente paso—
    // pero deja de ser una condición para pagar.
    const sin = await prepararConfig({ comercioTieneMp: false })
    const con = await prepararConfig({ comercioTieneMp: true })

    expect(sin.body?.data?.tenantPaymentsReady).toBe(false)
    expect(con.body?.data?.tenantPaymentsReady).toBe(true)
    expect(sin.statusCode).toBe(200)
    expect(con.statusCode).toBe(200)
  })
})

// CUANDO LA TARJETA NO PASA, OFRECER AUTORIZAR DESDE MERCADO PAGO
//
// El checkout cobra en el acto: tokeniza y manda status 'authorized' con
// card_token_id. Cuando esa tarjeta no pasa, el comercio queda en un callejon
// — no hay forma de elegir otro medio de pago desde nuestra pantalla.
//
// Medido el 19/09/2026 con un comercio real: el emisor rechazo una prepaga de
// Mercado Pago once veces seguidas, y el panel del vendedor recomendaba "pague
// con otro medio de pago". La plataforma no ofrecia ninguno.

describe('cobro rechazado · se ofrece autorizar desde Mercado Pago', () => {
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

  const pedido = () => ({
    body: {
      plan: 'starter',
      token: 'tok-1',
      payer: { email: 'duenio@comercio.com', identification: { type: 'DNI', number: '32680474' } },
    },
  })

  const mockCrearAutorizable = jest.fn()

  const preparar = async ({ estadoActual = 'trialing' } = {}) => {
    jest.resetModules()

    jest.unstable_mockModule('../services/subscriptionPaymentService.js', () => ({
      createSubscriptionClient: () => ({
        create: async () => {
          throw Object.assign(new Error('CC_VAL_433 Credit card validation has failed'), {
            status: 400,
            causes: [],
          })
        },
      }),
      buildMercadoPagoSubscriptionData: () => ({ subscriptionData: {} }),
      mapMercadoPagoSubscriptionError: () => ({
        status: 400,
        code: 'SUBSCRIPTION_PAYMENT_ERROR',
        message: 'No se pudo procesar el pago de suscripción',
        details: 'CC_VAL_433',
      }),
      mapMercadoPagoSubscriptionStatus: () => 'pending',
      readProviderAmountArs: () => null,
      readProviderBillingDates: () => ({
        nextBillingAt: null,
        currentPeriodEnd: null,
        currentPeriodStart: null,
      }),
      createAuthorizableSubscription: mockCrearAutorizable,
      createSubscriptionInvoiceClient: jest.fn(),
      resolveSubscriptionEventTarget: jest.fn(),
      fetchPlatformPayment: jest.fn(),
      fetchPreapproval: jest.fn(),
      mapSubscriptionInvoice: jest.fn(),
    }))

    mockResolveTenant.mockResolvedValue({
      tenantId: TENANT._id,
      tenantObjectId: TENANT._id,
      source: 'user',
    })
    mockTenantFindById.mockResolvedValue({ ...TENANT, subscriptionStatus: estadoActual })
    mockTenantUpdate.mockResolvedValue({ ...TENANT, integrations: {} })

    const { processSubscriptionPayment } = await import('../controller/subscriptionCtrl.js')
    const res = respuesta()
    await processSubscriptionPayment(pedido(), res)
    return res
  }

  test('el rechazo trae el enlace para autorizar con otro medio', async () => {
    // ESTA ES LA PROPIEDAD. Antes el comercio recibia el error y nada mas.
    mockCrearAutorizable.mockResolvedValue({
      id: 'pre-1',
      status: 'pending',
      initPoint: 'https://mercadopago.com/autorizar/pre-1',
    })

    const res = await preparar()

    expect(res.statusCode).toBe(400)
    expect(res.body?.data?.initPoint).toBe('https://mercadopago.com/autorizar/pre-1')
  })

  test('guarda el id pendiente, o el webhook no va a saber de quien es', async () => {
    // Sin esto el rodeo muere en el ultimo paso: el comercio autoriza, llega
    // el aviso, y "Tenant no encontrado".
    mockCrearAutorizable.mockResolvedValue({
      id: 'pre-2',
      status: 'pending',
      initPoint: 'https://mercadopago.com/autorizar/pre-2',
    })

    await preparar()

    const guardados = mockTenantUpdate.mock.calls.map(([, c]) => c)
    expect(
      guardados.some(c => c['integrations.subscriptionMercadoPago.subscriptionId'] === 'pre-2'),
    ).toBe(true)
  })

  test('NO da el plan por pagado', async () => {
    // Un init_point es una invitacion a pagar, no un pago. Activar aca seria
    // regalar el servicio a quien abandone la pantalla de Mercado Pago.
    mockCrearAutorizable.mockResolvedValue({
      id: 'pre-3',
      status: 'pending',
      initPoint: 'https://mercadopago.com/autorizar/pre-3',
    })

    await preparar()

    const estados = mockTenantUpdate.mock.calls.map(([, c]) => c?.subscriptionStatus)
    expect(estados).not.toContain('active')
  })

  test('con una suscripcion ACTIVA no se pisa su id', async () => {
    // Pisarlo dejaria a la auditoria comparando contra la suscripcion
    // equivocada, y a la que esta cobrando sin nadie que la mire.
    mockCrearAutorizable.mockResolvedValue({
      id: 'pre-4',
      status: 'pending',
      initPoint: 'https://mercadopago.com/autorizar/pre-4',
    })

    await preparar({ estadoActual: 'active' })

    const guardados = mockTenantUpdate.mock.calls.map(([, c]) => c)
    expect(
      guardados.some(c => c['integrations.subscriptionMercadoPago.subscriptionId'] === 'pre-4'),
    ).toBe(false)
  })

  test('si el rodeo tampoco se puede armar, el error del cobro llega igual', async () => {
    // El comercio tiene que enterarse de por que no se pudo cobrar, aunque la
    // alternativa falle.
    mockCrearAutorizable.mockRejectedValue(new Error('MP caido'))

    const res = await preparar()

    expect(res.statusCode).toBe(400)
    expect(res.body?.data?.code).toBe('SUBSCRIPTION_PAYMENT_ERROR')
    expect(res.body?.data?.initPoint).toBeNull()
  })
})

describe('historial de pagos · los cobros salen de /authorized_payments', () => {
  // El historial leía `invoice_list` de GET /preapproval, un campo que esa API
  // no devuelve. Salía vacío para todos los comercios, también para los que
  // pagan hace meses. Estos tests simulan el SDK de Mercado Pago y no el
  // servicio, para que el contrato que se fija sea el del proveedor.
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

  const mockSearch = jest.fn()
  const mockPreApprovalGet = jest.fn()
  const mockPreApprovalUpdate = jest.fn(async () => ({}))

  const preparar = async ({
    subscriptionId = 'preap-1',
    estado = 'active',
    plan = 'starter',
    mercadoPago = {},
  } = {}) => {
    jest.resetModules()
    // Los tests de arriba simulan el servicio entero; acá tiene que ser el real.
    jest.unstable_unmockModule('../services/subscriptionPaymentService.js')

    jest.unstable_mockModule('mercadopago', () => ({
      MercadoPagoConfig: class {
        constructor(options) {
          this.options = options
        }
      },
      PreApproval: class {
        get(...args) {
          return mockPreApprovalGet(...args)
        }
        update(...args) {
          return mockPreApprovalUpdate(...args)
        }
      },
      Invoice: class {
        search(...args) {
          return mockSearch(...args)
        }
      },
    }))

    mockResolveTenant.mockResolvedValue({
      tenantId: TENANT._id,
      tenantObjectId: TENANT._id,
      source: 'user',
    })
    mockTenantFindById.mockResolvedValue({
      ...TENANT,
      plan,
      subscriptionStatus: estado,
      integrations: { subscriptionMercadoPago: { subscriptionId, ...mercadoPago } },
    })

    const ctrl = await import('../controller/subscriptionCtrl.js')
    const service = await import('../services/subscriptionPaymentService.js')
    return { ...ctrl, ...service }
  }

  const cobro = (overrides = {}) => ({
    id: 7001,
    preapproval_id: 'preap-1',
    status: 'processed',
    transaction_amount: 40000,
    currency_id: 'ARS',
    debit_date: '2026-10-04T10:00:00.000-03:00',
    date_created: '2026-10-01T10:00:00.000-03:00',
    reason: 'HENKO Plan Emprendedor',
    retry_attempt: 0,
    payment: { id: 1, status: 'approved', status_detail: 'accredited' },
    ...overrides,
  })

  afterEach(() => {
    mockSearch.mockReset()
    mockPreApprovalGet.mockReset()
  })

  test('busca los cobros de ESA suscripción y no lee la suscripción', async () => {
    const { getSubscriptionInvoices } = await preparar()
    mockSearch.mockResolvedValue({ results: [cobro()] })

    const res = respuesta()
    await getSubscriptionInvoices({ user: { _id: USER_ID } }, res)

    expect(res.statusCode).toBe(200)
    // Exactamente esto: Mercado Pago rechaza `limit` con 400 en este endpoint.
    expect(mockSearch).toHaveBeenCalledWith({ options: { preapproval_id: 'preap-1' } })
    expect(mockPreApprovalGet).not.toHaveBeenCalled()
    expect(res.body.data.invoices).toEqual([
      {
        id: '7001',
        status: 'paid',
        amount: 40000,
        currency: 'ARS',
        date: new Date('2026-10-04T13:00:00.000Z'),
        reason: 'HENKO Plan Emprendedor',
        retryAttempt: 0,
      },
    ])
  })

  test('el más reciente primero, y nunca un cobro de otra suscripción', async () => {
    const { getSubscriptionInvoices } = await preparar()
    mockSearch.mockResolvedValue({
      results: [
        cobro({ id: 1, debit_date: '2026-08-04T10:00:00Z' }),
        cobro({ id: 2, debit_date: '2026-10-04T10:00:00Z' }),
        cobro({ id: 3, preapproval_id: 'preap-de-otro-comercio' }),
        cobro({ id: 4, debit_date: '2026-09-04T10:00:00Z' }),
      ],
    })

    const res = respuesta()
    await getSubscriptionInvoices({ user: { _id: USER_ID } }, res)

    expect(res.body.data.invoices.map(invoice => invoice.id)).toEqual(['2', '4', '1'])
  })

  test('si Mercado Pago falla, 503 con un mensaje, no un historial vacío', async () => {
    const { getSubscriptionInvoices } = await preparar()
    mockSearch.mockRejectedValue(Object.assign(new Error('timeout'), { status: 504 }))

    const res = respuesta()
    await getSubscriptionInvoices({ user: { _id: USER_ID } }, res)

    expect(res.statusCode).toBe(503)
    expect(res.body.success).toBe(false)
  })

  test('sin suscripción en Mercado Pago no se consulta nada', async () => {
    const { getSubscriptionInvoices } = await preparar({ subscriptionId: null })

    const res = respuesta()
    await getSubscriptionInvoices({ user: { _id: USER_ID } }, res)

    expect(res.statusCode).toBe(200)
    expect(res.body.data.invoices).toEqual([])
    expect(mockSearch).not.toHaveBeenCalled()
  })

  test('mapSubscriptionInvoice: un rechazo no es «pendiente»', async () => {
    const { mapSubscriptionInvoice } = await preparar()
    const estado = (status, paymentStatus) =>
      mapSubscriptionInvoice(
        cobro({ status, payment: paymentStatus ? { status: paymentStatus } : undefined }),
      ).status

    expect(estado('processed', 'approved')).toBe('paid')
    expect(estado('processed', 'rejected')).toBe('failed')
    expect(estado('recycling', 'rejected')).toBe('retrying')
    expect(estado('scheduled')).toBe('scheduled')
    expect(estado('cancelled')).toBe('cancelled')
    expect(estado('processed', 'refunded')).toBe('refunded')
    expect(estado('processed', 'in_process')).toBe('pending')
  })

  test('mapSubscriptionInvoice: un monto que no vino es null, no NaN', async () => {
    const { mapSubscriptionInvoice } = await preparar()

    expect(mapSubscriptionInvoice(cobro({ transaction_amount: undefined })).amount).toBeNull()
    expect(mapSubscriptionInvoice({}).date).toBeNull()
  })

  test('cambiar de plan con el pago pendiente no lo da por pagado', async () => {
    // Respondía status 'active' fijo; el panel lo tomaba y el comercio en mora
    // pasaba a verse al día.
    const { changeSubscriptionPlan } = await preparar({ estado: 'past_due', plan: 'pro' })

    const res = respuesta()
    await changeSubscriptionPlan({ user: { _id: USER_ID }, body: { newPlan: 'starter' } }, res)

    expect(res.statusCode).toBe(200)
    expect(res.body.data).toMatchObject({ plan: 'pro', status: 'past_due' })
  })

  describe('bajar de plan rige desde la renovación', () => {
    const RENOVACION = new Date('2027-01-04T13:00:00.000Z')

    beforeEach(() => {
      process.env.PLAN_PRICE_ARS_STARTER = '50000'
      process.env.PLAN_PRICE_ARS_PRO = '65000'
      mockPreApprovalUpdate.mockClear()
      mockTenantUpdate.mockClear()
    })

    afterEach(() => {
      delete process.env.PLAN_PRICE_ARS_STARTER
      delete process.env.PLAN_PRICE_ARS_PRO
    })

    const cambiar = async (opciones, newPlan) => {
      const { changeSubscriptionPlan } = await preparar(opciones)
      const res = respuesta()
      await changeSubscriptionPlan({ user: { _id: USER_ID }, body: { newPlan } }, res)
      return res
    }

    const montoEnMercadoPago = () =>
      mockPreApprovalUpdate.mock.calls.at(-1)?.[0]?.body?.auto_recurring?.transaction_amount

    const cambiosDelComercio = () => mockTenantUpdate.mock.calls.at(-1)?.[1]

    test('una baja sigue en el plan pagado y cobra el nuevo precio desde la renovación', async () => {
      // ESTA ES LA PROPIEDAD. Bajar era inmediato: se usaba Pro casi todo el mes y se
      // bajaba antes de renovar, consumiendo créditos de Pro al precio de Starter.
      const res = await cambiar(
        { plan: 'pro', mercadoPago: { nextBillingAt: RENOVACION } },
        'starter',
      )

      expect(res.statusCode).toBe(200)
      expect(res.body.data).toMatchObject({
        plan: 'pro',
        pendingPlan: 'starter',
        effectiveAt: RENOVACION,
      })
      expect(montoEnMercadoPago()).toBe(50000)
      expect(cambiosDelComercio().$set).toMatchObject({
        'integrations.subscriptionMercadoPago.pendingPlan': 'starter',
        // La cuota guardada es la que va a cobrar Mercado Pago: el reporte la usa.
        'integrations.subscriptionMercadoPago.amountArs': 50000,
      })
      expect(cambiosDelComercio().$set).not.toHaveProperty('plan')
    })

    test('subir sin pagar se rechaza y no toca Mercado Pago ni el plan', async () => {
      // ESTA ES LA PROPIEDAD. Subir cambiaba el plan en el acto y dejaba el precio nuevo
      // para la renovación: el plan más caro se usaba un mes entero sin pagarlo. Ahora se
      // paga en el checkout.
      const res = await cambiar({ plan: 'starter' }, 'pro')

      expect(res.statusCode).toBe(409)
      expect(res.body.data).toMatchObject({ code: 'UPGRADE_REQUIRES_PAYMENT', plan: 'pro' })
      expect(mockPreApprovalUpdate).not.toHaveBeenCalled()
      expect(mockTenantUpdate).not.toHaveBeenCalled()
    })

    test('pedir el plan actual con una baja pendiente la cancela y vuelve el monto', async () => {
      const res = await cambiar(
        { plan: 'pro', mercadoPago: { pendingPlan: 'starter', nextBillingAt: RENOVACION } },
        'pro',
      )

      expect(res.statusCode).toBe(200)
      expect(res.body.data).toMatchObject({ plan: 'pro', pendingPlan: null })
      expect(montoEnMercadoPago()).toBe(65000)
      expect(cambiosDelComercio().$set['integrations.subscriptionMercadoPago.amountArs']).toBe(
        65000,
      )
      expect(Object.keys(cambiosDelComercio().$unset)).toContain(
        'integrations.subscriptionMercadoPago.pendingPlan',
      )
    })

    test('pedir el plan actual sin baja pendiente se rechaza como siempre', async () => {
      const res = await cambiar({ plan: 'pro' }, 'pro')

      expect(res.statusCode).toBe(400)
      expect(mockPreApprovalUpdate).not.toHaveBeenCalled()
    })
  })

  test('muestra como mucho los últimos 24 cobros', async () => {
    const { getSubscriptionInvoices } = await preparar()
    mockSearch.mockResolvedValue({
      results: Array.from({ length: 30 }, (_, i) =>
        cobro({ id: i, debit_date: new Date(Date.UTC(2024, i, 4)).toISOString() }),
      ),
    })

    const res = respuesta()
    await getSubscriptionInvoices({ user: { _id: USER_ID } }, res)

    expect(res.body.data.invoices).toHaveLength(24)
    expect(res.body.data.invoices[0].id).toBe('29')
  })

  test('con más de una página, lee las siguientes y se queda con los más recientes', async () => {
    // Mercado Pago pagina de a 20: los más recientes pueden estar en la segunda.
    const { getSubscriptionInvoices } = await preparar()
    const fecha = i => new Date(Date.UTC(2024, i, 4)).toISOString()
    mockSearch.mockImplementation(({ options }) => {
      const desde = options.offset || 0
      const results = Array.from({ length: Math.min(20, 30 - desde) }, (_, i) =>
        cobro({ id: desde + i, debit_date: fecha(desde + i) }),
      )
      return Promise.resolve({ paging: { total: 30, limit: 20, offset: desde }, results })
    })

    const res = respuesta()
    await getSubscriptionInvoices({ user: { _id: USER_ID } }, res)

    expect(mockSearch).toHaveBeenCalledTimes(2)
    expect(mockSearch).toHaveBeenLastCalledWith({
      options: { preapproval_id: 'preap-1', offset: 20 },
    })
    expect(res.body.data.invoices).toHaveLength(24)
    expect(res.body.data.invoices[0].id).toBe('29')
  })

  test('si una página siguiente falla, muestra la primera en vez de un error', async () => {
    const { getSubscriptionInvoices } = await preparar()
    mockSearch
      .mockResolvedValueOnce({ paging: { total: 30 }, results: [cobro({ id: 1 })] })
      .mockRejectedValueOnce(Object.assign(new Error('Invalid value for offset'), { status: 400 }))

    const res = respuesta()
    await getSubscriptionInvoices({ user: { _id: USER_ID } }, res)

    expect(res.statusCode).toBe(200)
    expect(res.body.data.invoices.map(invoice => invoice.id)).toEqual(['1'])
  })
})
