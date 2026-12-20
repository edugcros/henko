// El controlador de pagos de punta a punta: processPayment y el webhook contra un
// MongoDB real con transacciones, con Mercado Pago simulado.
//
// POR QUÉ EXISTE
//
// Nada ejecutaba este controlador: las demás suites prueban sus servicios por
// separado. Los dos errores que fijan estas pruebas estaban justo en cómo se
// combinan: un reintento tras un rechazo no podía terminar en un pago aprobado, y
// un fallo después de reclamar los efectos dejaba un pago cobrado como pendiente.

import { jest } from '@jest/globals'
import crypto from 'node:crypto'
import mongoose from 'mongoose'

import { crearReplicaEnMemoria } from './testDB.js'

delete process.env.MP_WEBHOOK_SECRET
delete process.env.MERCADOPAGO_WEBHOOK_SECRET

const TENANT_WEBHOOK_SECRET = 'tenant-webhook-secret-for-tests'

const mp = {
  create: jest.fn(),
  get: jest.fn(),
  search: jest.fn(),
}

const queuePaymentEmails = jest.fn(async () => ({}))
const consumeOrderCouponIfNeeded = jest.fn(async () => null)
const releaseOrderCouponIfNeeded = jest.fn(async () => null)

jest.unstable_mockModule('../services/paymentTenantConfigService.js', () => ({
  createMercadoPagoPaymentClient: () => mp,
  getTenantConfig: async () => ({}),
  getTenantMercadoPagoContext: async () => ({ accessToken: 'TEST-token', mode: 'test' }),
  getTenantPaymentPublicConfig: async () => ({}),
  getTenantToken: async () => 'TEST-token',
  getTenantWebhookSecret: async () => TENANT_WEBHOOK_SECRET,
}))

jest.unstable_mockModule('../services/paymentEmailService.js', () => ({
  processPendingEmails: jest.fn(),
  queuePaymentEmails,
}))

jest.unstable_mockModule('../services/orderCouponService.js', () => ({
  consumeOrderCouponIfNeeded,
  releaseOrderCouponIfNeeded,
}))

jest.unstable_mockModule('../services/meta/metaCapiService.js', () => ({
  sendMetaPurchaseEvent: async () => undefined,
}))

jest.unstable_mockModule('../services/commerceEvents/commerceEventService.js', () => ({
  markOrderAiInfluenced: async () => undefined,
  recordServerPurchaseEvent: async () => undefined,
}))

jest.unstable_mockModule('../services/aiAgent/aiCartRecoveryService.js', () => ({
  markCartRecoveryConverted: async () => undefined,
}))

const {
  default: Order,
  FULFILLMENT_STATUS,
  ORDER_STATUS,
  PAYMENT_STATUS,
  REFUND_STATUS,
} = await import('../models/orderModel.js')
const { default: Product } = await import('../models/productModel.js')
const { default: User } = await import('../models/userModel.js')
const {
  getPaymentStatus,
  mpWebhook,
  processPayment,
  processPaymentWebhookInboxEvent,
  recoverInterruptedPayments,
} = await import('../controller/paymentController.js')
const { default: PaymentWebhookInbox } = await import('../models/paymentWebhookInboxModel.js')
const {
  assertPaymentWebhookInboxIndex,
  runPaymentWebhookInboxBatch,
} = await import('../services/paymentWebhookInboxService.js')
const {
  runOrderReconciliation,
  syncPartialRefundFromProvider,
} = await import('../services/paymentOrderService.js')
const { runWithTenantContext } = await import('../utils/tenantRequestContext.js')

const TENANT = new mongoose.Types.ObjectId()
const COMPRADOR = new mongoose.Types.ObjectId()

const unico = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`

let mongod
let producto

beforeAll(async () => {
  mongod = await crearReplicaEnMemoria()
  await mongoose.connect(mongod.getUri())
  await Order.init()
  await PaymentWebhookInbox.init()
  await assertPaymentWebhookInboxIndex()

  await User.collection.insertOne({
    _id: COMPRADOR,
    tenantId: TENANT,
    email: 'comprador@test.com',
  })
}, 120000)

afterAll(async () => {
  await mongoose.disconnect()
  if (mongod) await mongod.stop()
})

beforeEach(async () => {
  jest.clearAllMocks()
  // mockReset y no solo clear: una respuesta encolada que un test no consumió se
  // filtraría al siguiente.
  Object.values(mp).forEach(fn => fn.mockReset())
  consumeOrderCouponIfNeeded.mockReset()
  consumeOrderCouponIfNeeded.mockImplementation(async () => null)
  mp.search.mockResolvedValue({ results: [] })

  await PaymentWebhookInbox.deleteMany({})
  await Order.deleteMany({}).setOptions({ ignoreTenant: true, platformScope: 'test:fixture-cleanup' })
  await Product.deleteMany({}).setOptions({ ignoreTenant: true, platformScope: 'test:fixture-cleanup' })

  producto = await Product.create({
    tenantId: TENANT,
    title: 'Zapatilla',
    slug: `zapatilla-${unico()}`,
    description: 'Producto de prueba',
    marca: 'Marca',
    categoria: 'Test',
    subcategoria: 'General',
    price: 1000,
    stock: 10,
    currency: 'ARS',
    sku: `SKU-${unico().slice(-10).toUpperCase()}`,
    status: 'active',
    visibility: 'visible',
  })
})

const crearOrden = (extra = {}, paymentIntent = {}) =>
  new Order({
    tenantId: TENANT,
    idempotencyKey: `orden-${unico()}`,
    orderby: COMPRADOR,
    products: [
      {
        product: producto._id,
        count: 1,
        priceCents: 100000,
        originalPriceCents: 100000,
        subtotalCents: 100000,
        originalSubtotalCents: 100000,
        titleSnapshot: producto.title,
        currency: 'ARS',
      },
    ],
    paymentIntent: {
      id: `pi-${unico()}`,
      provider: 'mercadopago',
      status: PAYMENT_STATUS.PENDING,
      currency: 'ARS',
      amountCents: 100000,
      originalAmountCents: 100000,
      discountAmountCents: 0,
      ...paymentIntent,
    },
    paymentStatus: PAYMENT_STATUS.PENDING,
    customerSnapshot: { userId: COMPRADOR, email: 'comprador@test.com' },
    shippingAddress: {
      firstName: 'Ana',
      lastName: 'Compradora',
      email: 'comprador@test.com',
      phone: '+541123456789',
      address: 'Calle Test 123',
      city: 'Buenos Aires',
      zipCode: '1000',
      country: 'AR',
    },
    ...extra,
  }).save({ tenantId: TENANT })

const respuesta = () => {
  const res = { statusCode: null, body: null, respondido: 0 }
  res.status = code => {
    res.statusCode = code
    return res
  }
  res.json = body => {
    res.body = body
    return res
  }
  res.end = () => {
    res.respondido += 1
    return res
  }
  return res
}

const pagar = async (orden, token = 'token-de-tarjeta-1') => {
  const res = respuesta()

  await runWithTenantContext({ tenantId: TENANT }, async () =>
    processPayment(
      {
        body: {
          orderId: String(orden._id),
          token,
          payment_method_id: 'visa',
          installments: 1,
          payer: { email: 'comprador@test.com', identification: { type: 'DNI', number: '123' } },
        },
        headers: {},
        ip: '127.0.0.1',
        tenantId: TENANT,
        tenant: { _id: TENANT },
        user: { _id: COMPRADOR, tenantId: TENANT, email: 'comprador@test.com' },
      },
      res,
    ),
  )

  return res
}

const consultarEstado = async orden => {
  const res = respuesta()

  await runWithTenantContext({ tenantId: TENANT }, async () =>
    getPaymentStatus(
      {
        params: { orderId: String(orden._id) },
        headers: {},
        ip: '127.0.0.1',
        tenantId: TENANT,
        tenant: { _id: TENANT },
        user: { _id: COMPRADOR, tenantId: TENANT, email: 'comprador@test.com' },
      },
      res,
    ),
  )

  return res
}

// Reproduce una notificación real de Mercado Pago: la firma HMAC-SHA256 se
// calcula sobre el data.id, request-id y timestamp que llegan en la petición.
const crearRequestWebhook = (paymentId, { orden = null, requestId = unico() } = {}) => {
  const ts = '1730000000'
  const manifest = `id:${String(paymentId).toLowerCase()};request-id:${requestId};ts:${ts};`
  const signature = crypto
    .createHmac('sha256', TENANT_WEBHOOK_SECRET)
    .update(manifest)
    .digest('hex')

  return {
    body: { data: { id: paymentId } },
    headers: {
      'x-request-id': requestId,
      'x-signature': `ts=${ts},v1=${signature}`,
    },
    query: {
      tenant_id: String(TENANT),
      ...(orden ? { order_id: String(orden._id) } : {}),
    },
    ip: '127.0.0.1',
  }
}

// El helper incluye tenant_id como en notification_url; la identidad vinculada
// al paymentId sigue prevaleciendo dentro del controlador.
const avisoDeWebhook = async (paymentId, orden = null) => {
  const res = respuesta()

  await mpWebhook(crearRequestWebhook(paymentId, { orden }), res)

  if (res.statusCode === 200) {
    await runPaymentWebhookInboxBatch({
      processEvent: processPaymentWebhookInboxEvent,
      batchSize: 20,
    })
  }

  return res
}

const pagoEnMp = (id, status, orden, extra = {}) => ({
  id,
  status,
  status_detail: status,
  external_reference: String(orden._id),
  transaction_amount: 1000,
  ...extra,
})

const releer = orden =>
  Order.findOne({ _id: orden._id, tenantId: TENANT }).setOptions({ tenantId: TENANT }).lean()

const stock = async () =>
  (await Product.findOne({ _id: producto._id, tenantId: TENANT }).setOptions({ tenantId: TENANT }))
    .stock

describe('reintento después de un rechazo', () => {
  test('con otra tarjeta, la orden termina aprobada con el pago nuevo', async () => {
    const orden = await crearOrden()

    mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'rejected', orden))
    await pagar(orden, 'token-rechazado-1')

    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.REJECTED)
    expect(await stock()).toBe(10)

    mp.create.mockResolvedValueOnce(pagoEnMp('pago-2', 'approved', orden))
    const res = await pagar(orden, 'token-aprobado-2')

    const final = await releer(orden)

    expect(res.body.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
    expect(final.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
    expect(final.paymentIntent.providerPaymentId).toBe('pago-2')
    expect(final.paymentIntent.rejectedPaymentIds).toEqual(['pago-1'])
    expect(final.paidAt).toBeTruthy()
    expect(await stock()).toBe(9)
  })

  test('cada intento lleva su propia clave de idempotencia', async () => {
    const orden = await crearOrden()

    mp.create.mockResolvedValue(pagoEnMp('pago-1', 'rejected', orden))
    await pagar(orden, 'token-rechazado-1')
    await pagar(orden, 'token-rechazado-2')

    const claves = mp.create.mock.calls.map(([args]) => args.requestOptions.idempotencyKey)

    expect(claves[0]).not.toBe(claves[1])
  })

  test('el mismo token repite la misma clave: un doble clic no cobra dos veces', async () => {
    const orden = await crearOrden()

    mp.create.mockResolvedValue(pagoEnMp('pago-1', 'rejected', orden))
    await pagar(orden, 'token-repetido-1')
    await pagar(orden, 'token-repetido-1')

    const claves = mp.create.mock.calls.map(([args]) => args.requestOptions.idempotencyKey)

    expect(claves[0]).toBe(claves[1])
  })

  test('un aviso atrasado del rechazo no vuelve a rechazar la orden reabierta', async () => {
    const orden = await crearOrden()

    mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'rejected', orden))
    await pagar(orden, 'token-rechazado-1')

    // El reintento se corta sin llegar a un pago: la orden queda reabierta.
    mp.create.mockRejectedValueOnce(new Error('sin conexión'))
    await pagar(orden, 'token-cortado-2')

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'rejected', orden))
    await avisoDeWebhook('pago-1', orden)

    expect(mp.get).not.toHaveBeenCalled()
    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.PENDING)
  })
})

describe('no se cobra de más', () => {
  test('con un pago en curso no se crea otro', async () => {
    const orden = await crearOrden({}, { providerPaymentId: 'pago-en-curso' })

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-en-curso', 'in_process', orden))
    const res = await pagar(orden)

    expect(res.statusCode).toBe(409)
    expect(res.body.code).toBe('PAYMENT_PENDING')
    expect(mp.create).not.toHaveBeenCalled()
  })

  test('si Mercado Pago no contesta por el pago guardado, no se crea otro', async () => {
    const orden = await crearOrden({}, { providerPaymentId: 'pago-en-curso' })

    mp.get.mockRejectedValueOnce(new Error('sin conexión'))
    const res = await pagar(orden)

    expect(res.body.code).toBe('PAYMENT_PENDING')
    expect(mp.create).not.toHaveBeenCalled()
  })

  // El proceso cayó después de guardar el id y se perdió el aviso del rechazo.
  test('un pago guardado que en realidad se rechazó no traba la orden', async () => {
    const orden = await crearOrden({}, { providerPaymentId: 'pago-rechazado' })

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-rechazado', 'rejected', orden))
    mp.create.mockResolvedValueOnce(pagoEnMp('pago-nuevo', 'approved', orden))

    const res = await pagar(orden)
    const final = await releer(orden)

    expect(res.body.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
    expect(final.paymentIntent.providerPaymentId).toBe('pago-nuevo')
    expect(final.paymentIntent.rejectedPaymentIds).toEqual(['pago-rechazado'])
  })

  test.each([
    ['cancelada', { paymentStatus: PAYMENT_STATUS.CANCELLED }],
    ['devuelta', { paymentStatus: PAYMENT_STATUS.REFUNDED }],
  ])('una orden %s no se paga', async (_nombre, extra) => {
    const orden = await crearOrden(extra)

    const res = await pagar(orden)

    expect(res.statusCode).toBe(409)
    expect(res.body.code).toBe('ORDER_NOT_PAYABLE')
    expect(mp.create).not.toHaveBeenCalled()
    expect(await stock()).toBe(10)
  })

  test('el primer intento no le pregunta nada a Mercado Pago', async () => {
    const orden = await crearOrden()

    mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await pagar(orden)

    expect(mp.search).not.toHaveBeenCalled()
  })

  test('si un intento anterior cobró sin guardar el id, se vincula y no se cobra de nuevo', async () => {
    const orden = await crearOrden({ lastPaymentAttemptAt: new Date() })

    mp.search.mockResolvedValueOnce({
      results: [
        pagoEnMp('pago-rechazado', 'rejected', orden),
        pagoEnMp('pago-huerfano', 'approved', orden),
      ],
    })

    const res = await pagar(orden)

    expect(res.statusCode).toBe(409)
    expect(res.body.code).toBe('PAYMENT_PENDING')
    expect(mp.create).not.toHaveBeenCalled()
    expect((await releer(orden)).paymentIntent.providerPaymentId).toBe('pago-huerfano')
  })

  test('si un intento anterior no cobró nada, se puede pagar', async () => {
    const orden = await crearOrden({ lastPaymentAttemptAt: new Date() })

    mp.search.mockResolvedValueOnce({ results: [pagoEnMp('pago-viejo', 'rejected', orden)] })
    mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))

    const res = await pagar(orden)

    expect(res.body.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
  })

  // Un rechazo que no llegó a guardarse, con su aviso cayendo durante el cobro
  // del reintento: dejaba la orden rechazada con el pago nuevo aprobado.
  test('un rechazo sin vincular se anota antes de cobrar y su aviso no pisa la orden', async () => {
    const orden = await crearOrden({ lastPaymentAttemptAt: new Date() })

    mp.search.mockResolvedValueOnce({ results: [pagoEnMp('pago-viejo', 'rejected', orden)] })
    mp.get.mockResolvedValueOnce(pagoEnMp('pago-viejo', 'rejected', orden))
    mp.create.mockImplementationOnce(async () => {
      await avisoDeWebhook('pago-viejo', orden)
      return pagoEnMp('pago-nuevo', 'approved', orden)
    })

    await pagar(orden)

    const final = await releer(orden)

    expect(final.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
    expect(final.paymentIntent.providerPaymentId).toBe('pago-nuevo')
  })

  test('si no se puede preguntar por el intento anterior, no se cobra', async () => {
    const orden = await crearOrden({ lastPaymentAttemptAt: new Date() })

    mp.search.mockRejectedValueOnce(new Error('sin conexión'))

    const res = await pagar(orden)

    expect(res.statusCode).toBe(503)
    expect(res.body.code).toBe('PAYMENT_ATTEMPT_UNVERIFIED')
    expect(mp.create).not.toHaveBeenCalled()
  })

  // Si el proceso muere durante la llamada no corre ningún catch: lo único que
  // sobrevive es lo que ya estaba escrito antes de cobrar.
  test('el intento queda escrito antes de llamar a Mercado Pago', async () => {
    const orden = await crearOrden()
    let marcaAlCobrar = null

    mp.create.mockImplementationOnce(async () => {
      marcaAlCobrar = (await releer(orden)).lastPaymentAttemptAt
      return pagoEnMp('pago-1', 'approved', orden)
    })

    await pagar(orden)

    expect(marcaAlCobrar).toBeTruthy()
  })

  test('un corte en la llamada a Mercado Pago devuelve el stock', async () => {
    const orden = await crearOrden()

    mp.create.mockRejectedValueOnce(new Error('se cortó'))
    await pagar(orden)

    expect(await stock()).toBe(10)
  })
})

describe('devoluciones parciales informadas por Mercado Pago', () => {
  const ordenAprobada = () =>
    crearOrden(
      {
        paymentStatus: PAYMENT_STATUS.APPROVED,
        paidAt: new Date(),
        stockCommittedAt: new Date(),
      },
      { providerPaymentId: 'pago-parcial', status: PAYMENT_STATUS.APPROVED },
    )

  test('guarda el acumulado en centavos y deja un evento de auditoría', async () => {
    const orden = await ordenAprobada()
    const pago = pagoEnMp('pago-parcial', 'approved', orden, {
      transaction_amount_refunded: 300,
    })

    expect(await syncPartialRefundFromProvider(orden, pago)).toBe(true)

    const guardada = await releer(orden)
    expect(guardada.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
    expect(guardada.refundStatus).toBe(REFUND_STATUS.PARTIAL)
    expect(guardada.paymentIntent.refundedAmountCents).toBe(30000)
    expect(guardada.auditLog.filter(entry => entry.action === 'refund_partial')).toHaveLength(1)
  })

  test('acepta el primer snapshot parcial aunque la orden siga persistida como pending', async () => {
    const orden = await crearOrden()
    const pago = pagoEnMp('pago-parcial', 'approved', orden, {
      transaction_amount_refunded: 300,
    })

    expect(await syncPartialRefundFromProvider(orden, pago)).toBe(true)

    const guardada = await releer(orden)
    expect(guardada.paymentStatus).toBe(PAYMENT_STATUS.PENDING)
    expect(guardada.refundStatus).toBe(REFUND_STATUS.PARTIAL)
    expect(guardada.paymentIntent.refundedAmountCents).toBe(30000)
    expect(guardada.auditLog.at(-1).metadata.source).toBe('system')
  })

  test('un save tardío de un documento no revierte el acumulado monotónico', async () => {
    const orden = await ordenAprobada()
    const staleLow = await Order.findOne({ _id: orden._id, tenantId: TENANT }).setOptions({
      tenantId: TENANT,
    })
    const staleHigh = await Order.findOne({ _id: orden._id, tenantId: TENANT }).setOptions({
      tenantId: TENANT,
    })

    expect(
      await syncPartialRefundFromProvider(
        staleLow,
        pagoEnMp('pago-parcial', 'approved', orden, { transaction_amount_refunded: 300 }),
      ),
    ).toBe(true)
    expect(staleLow.isModified('paymentIntent.refundedAmountCents')).toBe(false)
    expect(staleLow.isModified('refundStatus')).toBe(false)

    expect(
      await syncPartialRefundFromProvider(
        staleHigh,
        pagoEnMp('pago-parcial', 'approved', orden, { transaction_amount_refunded: 500 }),
      ),
    ).toBe(true)

    staleLow.paymentIntent.statusDetail = 'consulta tardía'
    await staleLow.save({ tenantId: TENANT })

    const guardada = await releer(orden)
    expect(guardada.paymentIntent.refundedAmountCents).toBe(50000)
    expect(guardada.refundStatus).toBe(REFUND_STATUS.PARTIAL)
  })

  test('repetir el mismo snapshot no duplica la devolución ni el auditLog', async () => {
    const orden = await ordenAprobada()
    const pago = pagoEnMp('pago-parcial', 'approved', orden, {
      transaction_amount_refunded: 300,
    })

    expect(await syncPartialRefundFromProvider(orden, pago)).toBe(true)
    expect(await syncPartialRefundFromProvider(orden, pago)).toBe(false)

    const guardada = await releer(orden)
    expect(guardada.paymentIntent.refundedAmountCents).toBe(30000)
    expect(guardada.auditLog.filter(entry => entry.action === 'refund_partial')).toHaveLength(1)
  })

  test('acepta un acumulado mayor y nunca retrocede ante un snapshot atrasado', async () => {
    const orden = await ordenAprobada()
    const primerSnapshot = pagoEnMp('pago-parcial', 'approved', orden, {
      transaction_amount_refunded: 300,
    })
    const segundoSnapshot = pagoEnMp('pago-parcial', 'approved', orden, {
      transaction_amount_refunded: 500,
    })
    const snapshotAtrasado = pagoEnMp('pago-parcial', 'approved', orden, {
      transaction_amount_refunded: 200,
    })

    expect(await syncPartialRefundFromProvider(orden, primerSnapshot)).toBe(true)
    expect(await syncPartialRefundFromProvider(orden, segundoSnapshot)).toBe(true)
    expect(await syncPartialRefundFromProvider(orden, snapshotAtrasado)).toBe(false)

    const guardada = await releer(orden)
    expect(guardada.paymentIntent.refundedAmountCents).toBe(50000)
    expect(guardada.auditLog.filter(entry => entry.action === 'refund_partial')).toHaveLength(2)
  })

  test('ignora una devolución total si el proveedor todavía la informa como aprobada', async () => {
    const orden = await ordenAprobada()
    const total = pagoEnMp('pago-parcial', 'approved', orden, {
      transaction_amount_refunded: 1000,
    })

    expect(await syncPartialRefundFromProvider(orden, total)).toBe(false)
    const guardada = await releer(orden)
    expect(guardada.paymentIntent.refundedAmountCents).toBe(0)
    expect(guardada.refundStatus).toBe(REFUND_STATUS.NONE)
  })
})

describe('tipos de notificación de Mercado Pago', () => {
  test('test.created responde 200 sin intentar autenticar ni persistir un pago', async () => {
    const res = respuesta()

    await mpWebhook(
      {
        body: { type: 'test', action: 'test.created', data: { id: '123456' } },
        query: { type: 'test', 'data.id': '123456' },
        headers: {},
        ip: '127.0.0.1',
      },
      res,
    )

    expect(res.statusCode).toBe(200)
    expect(res.respondido).toBe(1)
    expect(await PaymentWebhookInbox.countDocuments({ paymentId: '123456' })).toBe(0)
  })

  test('topic_chargebacks_wh resuelve el pago subyacente y conserva el ID del contracargo', async () => {
    const paymentId = 'PAYMENT-CHARGEBACK-01'
    const chargebackId = 'CHARGEBACK-01'
    const req = crearRequestWebhook(chargebackId, { requestId: 'req-chargeback-01' })
    req.body = {
      type: 'topic_chargebacks_wh',
      action: 'created',
      data: { id: chargebackId, payment_id: paymentId },
    }
    req.query.type = 'topic_chargebacks_wh'
    req.query['data.id'] = chargebackId
    const res = respuesta()

    await mpWebhook(req, res)

    expect(res.statusCode).toBe(200)
    const event = await PaymentWebhookInbox.findOne({ paymentId })
    expect(event).toBeTruthy()
    expect(event.requestId).toContain(`chargeback:${chargebackId}:`)
    expect(event.payload.data).toMatchObject({ id: chargebackId, payment_id: paymentId })
  })
  test('subscription_authorized_payment dirigido al endpoint de tienda se ignora sin inbox', async () => {
    const res = respuesta()

    await mpWebhook(
      {
        body: {
          type: 'subscription_authorized_payment',
          action: 'created',
          data: { id: 'SUBSCRIPTION-PAYMENT-01' },
        },
        query: { type: 'subscription_authorized_payment', 'data.id': 'SUBSCRIPTION-PAYMENT-01' },
        headers: {},
        ip: '127.0.0.1',
      },
      res,
    )

    expect(res.statusCode).toBe(200)
    expect(res.respondido).toBe(1)
    expect(await PaymentWebhookInbox.countDocuments({ paymentId: 'SUBSCRIPTION-PAYMENT-01' })).toBe(0)
  })

  test('order.processed no confunde el ID de la orden con un paymentId', async () => {
    const res = respuesta()

    await mpWebhook(
      {
        body: {
          type: 'order',
          action: 'order.processed',
          data: {
            id: '123456',
            transactions: { payments: [{ id: 'PAY01K7EXAMPLE' }] },
          },
        },
        query: { type: 'order', 'data.id': '123456' },
        headers: {},
        ip: '127.0.0.1',
      },
      res,
    )

    expect(res.statusCode).toBe(200)
    expect(res.respondido).toBe(1)
    expect(await PaymentWebhookInbox.countDocuments({ paymentId: '123456' })).toBe(0)
    expect(await PaymentWebhookInbox.countDocuments({ paymentId: 'PAY01K7EXAMPLE' })).toBe(0)
  })
})

describe('el aviso de Mercado Pago no se pierde', () => {
  test('el backend exige el índice único de la inbox antes de abrir HTTP', async () => {
    await expect(assertPaymentWebhookInboxIndex()).resolves.toBe(true)
  })

  test('los avisos procesados vencen a los 90 días y los muertos se quedan', async () => {
    // Sin vencimiento, una fila por aviso de cada tienda se acumulaba para siempre.
    await PaymentWebhookInbox.createIndexes()
    const indices = await PaymentWebhookInbox.collection.listIndexes().toArray()
    const vencimiento = indices.find(index => index.name === 'paymentWebhookInbox_processed_ttl')

    expect(vencimiento?.key).toEqual({ processedAt: 1 })
    expect(vencimiento?.expireAfterSeconds).toBe(60 * 60 * 24 * 90)
    expect(vencimiento?.partialFilterExpression).toEqual({ status: 'processed' })
  })

  test('si procesar falla, el evento queda durable y el worker lo reintenta', async () => {
    const orden = await crearOrden({}, { providerPaymentId: 'pago-1' })

    mp.get.mockRejectedValueOnce(new Error('sin conexión'))
    const recibido = await avisoDeWebhook('pago-1')

    expect(recibido.statusCode).toBe(200)
    expect(recibido.respondido).toBe(1)
    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.PENDING)

    const pendiente = await PaymentWebhookInbox.findOne({ paymentId: 'pago-1' })
    expect(pendiente.status).toBe('retry')
    expect(pendiente.attempts).toBe(1)

    await PaymentWebhookInbox.updateOne(
      { _id: pendiente._id },
      { $set: { nextAttemptAt: new Date(0) } },
    )
    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await runPaymentWebhookInboxBatch({
      processEvent: processPaymentWebhookInboxEvent,
      batchSize: 1,
    })

    expect((await PaymentWebhookInbox.findById(pendiente._id)).status).toBe('processed')
    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
  })

  test('si falla un efecto del pago aprobado también se pide el reintento', async () => {
    const orden = await crearOrden({}, { providerPaymentId: 'pago-1' })

    consumeOrderCouponIfNeeded.mockRejectedValueOnce(new Error('falló el cupón'))
    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))

    expect((await avisoDeWebhook('pago-1')).statusCode).toBe(200)
  })

  test('un pago todavía no vinculado queda pendiente de reconciliación', async () => {
    expect((await avisoDeWebhook('pago-desconocido')).statusCode).toBe(200)
    expect((await PaymentWebhookInbox.findOne({ paymentId: 'pago-desconocido' })).status).toBe('retry')
  })

  test('un pago que no es el de la orden muere con el comercio y la orden a la vista', async () => {
    // El correo de eventos muertos muestra el comercio de cada uno. Acá ya se sabe cuál es:
    // perderlo dejaba un "—" justo en el caso que más hay que mirar.
    const orden = await crearOrden({}, { providerPaymentId: 'pago-de-la-orden' })

    expect((await avisoDeWebhook('pago-ajeno', orden)).statusCode).toBe(200)

    const muerto = await PaymentWebhookInbox.findOne({ paymentId: 'pago-ajeno' }).lean()
    expect(muerto.status).toBe('dead')
    expect(String(muerto.tenantId)).toBe(String(TENANT))
    expect(String(muerto.orderId)).toBe(String(orden._id))
  })

  test('con el pago tomado por otro proceso se pide el reintento', async () => {
    const orden = await crearOrden({}, { providerPaymentId: 'pago-1' })
    const { acquirePaymentLock, releasePaymentLock } =
      await import('../services/paymentConcurrencyService.js')
    const recurso = `webhook:${TENANT}:${orden._id}:pago-1`

    await acquirePaymentLock(recurso, TENANT, 30)

    try {
      expect((await avisoDeWebhook('pago-1')).statusCode).toBe(200)
    } finally {
      await releasePaymentLock(recurso)
    }
  })

  test('rechaza una firma inválida sin persistir el evento', async () => {
    const res = respuesta()

    await mpWebhook(
      {
        body: { data: { id: 'pago-firma-invalida' } },
        headers: {
          'x-request-id': 'request-firma-invalida',
          'x-signature': 'ts=1,v1=firma-invalida',
        },
        query: { tenant_id: String(TENANT) },
        ip: '127.0.0.1',
      },
      res,
    )

    expect(res.statusCode).toBe(401)
    expect(await PaymentWebhookInbox.countDocuments({ paymentId: 'pago-firma-invalida' })).toBe(0)
  })

  test('si MongoDB no confirma la persistencia, responde 503 para provocar reintento', async () => {
    const create = jest.spyOn(PaymentWebhookInbox, 'create').mockRejectedValueOnce(
      new Error('MongoDB no disponible'),
    )
    const res = respuesta()

    try {
      await mpWebhook(
        crearRequestWebhook('pago-sin-persistencia', {
          requestId: 'request-sin-persistencia',
        }),
        res,
      )
    } finally {
      create.mockRestore()
    }

    expect(res.statusCode).toBe(503)
    expect(await PaymentWebhookInbox.countDocuments({ paymentId: 'pago-sin-persistencia' })).toBe(0)
  })

  test('deduplica entregas concurrentes con el mismo request-id', async () => {
    const request = crearRequestWebhook('pago-duplicado', {
      requestId: 'request-duplicado-1',
    })

    const first = respuesta()
    const second = respuesta()
    await Promise.all([mpWebhook(request, first), mpWebhook(request, second)])

    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(await PaymentWebhookInbox.countDocuments({ paymentId: 'pago-duplicado' })).toBe(1)
  })

  test('recupera un evento cuyo worker murió con el lease vencido', async () => {
    const orden = await crearOrden({}, { providerPaymentId: 'pago-lease-vencido' })
    const evento = await PaymentWebhookInbox.create({
      eventKey: `test-lease-${unico()}`,
      paymentId: 'pago-lease-vencido',
      requestId: 'request-lease-vencido',
      payload: { data: { id: 'pago-lease-vencido' } },
      query: {},
      status: 'processing',
      attempts: 1,
      leaseUntil: new Date(0),
    })

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-lease-vencido', 'approved', orden))
    await runPaymentWebhookInboxBatch({
      processEvent: processPaymentWebhookInboxEvent,
      batchSize: 1,
    })

    expect((await PaymentWebhookInbox.findById(evento._id)).status).toBe('processed')
    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
  })

  test('confirma HTTP 200 después de persistir, sin esperar a Mercado Pago', async () => {
    const orden = await crearOrden({}, { providerPaymentId: 'pago-1' })
    const res = respuesta()

    await mpWebhook(
      crearRequestWebhook('pago-1', {
        orden,
        requestId: 'request-durable-1',
      }),
      res,
    )

    expect(res.statusCode).toBe(200)
    expect(res.respondido).toBe(1)
    expect((await PaymentWebhookInbox.findOne({ paymentId: 'pago-1' }).lean()).status).toBe('pending')
    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.PENDING)

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await runPaymentWebhookInboxBatch({
      processEvent: processPaymentWebhookInboxEvent,
      batchSize: 1,
    })

    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
  })
})

describe('un pago aprobado siempre queda guardado', () => {
  test('si falla un efecto, la orden queda aprobada y el webhook termina lo que falta', async () => {
    const orden = await crearOrden()

    consumeOrderCouponIfNeeded.mockRejectedValueOnce(new Error('falló el cupón'))
    mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))

    const res = await pagar(orden)

    // Al comprador se le dice la verdad: pagó.
    expect(res.body.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)

    const aMedias = await releer(orden)

    expect(aMedias.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
    expect(aMedias.paidAt).toBeTruthy()
    expect(aMedias.paymentEffectsCommittedAt.getTime()).toBe(0)
    expect(queuePaymentEmails).not.toHaveBeenCalled()

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await avisoDeWebhook('pago-1')

    const final = await releer(orden)

    expect(final.paymentEffectsCommittedAt).toBeTruthy()
    expect(final.stockCommittedAt).toBeTruthy()
    expect(queuePaymentEmails).toHaveBeenCalledTimes(1)
    expect(await stock()).toBe(9)
  })

  test('un aviso repetido de un pago ya terminado no repite los efectos', async () => {
    const orden = await crearOrden()

    mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await pagar(orden)

    expect(queuePaymentEmails).toHaveBeenCalledTimes(1)

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await avisoDeWebhook('pago-1')

    expect(queuePaymentEmails).toHaveBeenCalledTimes(1)
    expect(await stock()).toBe(9)
  })

  test('una orden vieja aprobada, sin marca de efectos, no los repite', async () => {
    const orden = await crearOrden(
      {
        paymentStatus: PAYMENT_STATUS.APPROVED,
        paidAt: new Date(),
        stockCommittedAt: new Date(),
      },
      { providerPaymentId: 'pago-viejo', status: PAYMENT_STATUS.APPROVED },
    )

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-viejo', 'approved', orden))
    await avisoDeWebhook('pago-viejo')

    expect(queuePaymentEmails).not.toHaveBeenCalled()
  })

  // Órdenes tal como las deja un proceso que murió después de reclamar.
  const hace = minutos => new Date(Date.now() - minutos * 60 * 1000)

  const aprobadaAMedias = (reclamo, extra = {}, providerPaymentId = `pago-${unico()}`) =>
    crearOrden(
      {
        paymentStatus: PAYMENT_STATUS.APPROVED,
        paidAt: hace(30),
        paymentEffectsCommittedAt: reclamo,
        ...extra,
      },
      { providerPaymentId, status: PAYMENT_STATUS.APPROVED },
    )

  test('el reclamo de un proceso que murió vence y el webhook termina el pago', async () => {
    const orden = await aprobadaAMedias(hace(11), {}, 'pago-1')

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await avisoDeWebhook('pago-1')

    expect((await releer(orden)).stockCommittedAt).toBeTruthy()
    expect(queuePaymentEmails).toHaveBeenCalledTimes(1)
  })

  test('un reclamo reciente no se le pisa al proceso que lo tiene', async () => {
    const orden = await aprobadaAMedias(hace(9), {}, 'pago-1')

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await avisoDeWebhook('pago-1')

    expect((await releer(orden)).stockCommittedAt).toBeNull()
    expect(queuePaymentEmails).not.toHaveBeenCalled()
  })

  test('consultar el estado termina un pago a medias', async () => {
    const orden = await aprobadaAMedias(hace(11), {}, 'pago-1')

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await consultarEstado(orden)

    expect((await releer(orden)).stockCommittedAt).toBeTruthy()
    expect(queuePaymentEmails).toHaveBeenCalledTimes(1)
  })

  // El proceso murió después de guardar: el reclamo viejo no es trabajo pendiente.
  test('un reclamo vencido con el stock ya confirmado no se retoma', async () => {
    const orden = await aprobadaAMedias(hace(60), { stockCommittedAt: hace(59) }, 'pago-1')

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await consultarEstado(orden)

    expect(queuePaymentEmails).not.toHaveBeenCalled()
  })

  // El proceso muere entre guardar la aprobación y reclamar los efectos.
  const sinLlegarAReclamar = async accion => {
    const original = Order.findOneAndUpdate
    const reclamo = jest.spyOn(Order, 'findOneAndUpdate').mockImplementation(function (
      filtro,
      ...resto
    ) {
      if (filtro?.$or) throw new Error('se cayó el proceso')
      return original.call(this, filtro, ...resto)
    })

    try {
      await accion()
    } finally {
      reclamo.mockRestore()
    }
  }

  test('una caída antes de reclamar deja la orden a la vista de la recuperación', async () => {
    const orden = await crearOrden()

    mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await sinLlegarAReclamar(() => pagar(orden))

    const aMedias = await releer(orden)

    expect(aMedias.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
    expect(aMedias.paymentEffectsCommittedAt.getTime()).toBe(0)

    await recoverInterruptedPayments()

    expect((await releer(orden)).stockCommittedAt).toBeTruthy()
    expect(queuePaymentEmails).toHaveBeenCalledTimes(1)
  })

  test('aprobar no le pone marca a una orden con el stock ya confirmado', async () => {
    const orden = await aprobadaAMedias(null, { stockCommittedAt: hace(60) }, 'pago-1')

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await sinLlegarAReclamar(() => consultarEstado(orden))

    expect((await releer(orden)).paymentEffectsCommittedAt).toBeNull()
  })

  test('aprobar no pisa el reclamo que ya tiene otro proceso', async () => {
    const reclamo = hace(1)
    const orden = await aprobadaAMedias(reclamo, {}, 'pago-1')

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await consultarEstado(orden)

    expect((await releer(orden)).paymentEffectsCommittedAt).toEqual(reclamo)
  })

  test('un proceso lento no suelta el reclamo que ya retomó otro', async () => {
    const orden = await crearOrden()
    const ajeno = new Date(Date.now() + 1000)

    consumeOrderCouponIfNeeded.mockImplementationOnce(async () => {
      await Order.updateOne(
        { _id: orden._id, tenantId: TENANT },
        { $set: { paymentEffectsCommittedAt: ajeno } },
      ).setOptions({ tenantId: TENANT })

      throw new Error('falló el cupón')
    })
    mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))

    await pagar(orden)

    expect((await releer(orden)).paymentEffectsCommittedAt).toEqual(ajeno)
  })

  describe('la pasada de recuperación', () => {
    test('termina una orden con el reclamo vencido', async () => {
      const orden = await aprobadaAMedias(hace(11))

      await expect(recoverInterruptedPayments()).resolves.toEqual({
        revisadas: 1,
        recuperadas: 1,
        fallidas: 0,
      })

      expect((await releer(orden)).stockCommittedAt).toBeTruthy()
      expect(queuePaymentEmails).toHaveBeenCalledTimes(1)

      await recoverInterruptedPayments()

      expect(queuePaymentEmails).toHaveBeenCalledTimes(1)
    })

    test('termina una orden cuyo reclamo se soltó tras un error', async () => {
      const orden = await crearOrden()

      consumeOrderCouponIfNeeded.mockRejectedValueOnce(new Error('falló el cupón'))
      mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
      await pagar(orden)

      await recoverInterruptedPayments()

      expect((await releer(orden)).stockCommittedAt).toBeTruthy()
      expect(queuePaymentEmails).toHaveBeenCalledTimes(1)
    })

    test('no toca lo que no quedó a medias', async () => {
      // Vieja o aprobada a mano: nunca tuvo reclamo.
      await aprobadaAMedias(null)
      // Con un proceso trabajando.
      await aprobadaAMedias(hace(1))
      // Ya terminada.
      await aprobadaAMedias(hace(60), { stockCommittedAt: hace(59) })
      // Cancelada después de aprobarse el reclamo.
      await crearOrden({
        paymentStatus: PAYMENT_STATUS.CANCELLED,
        paymentEffectsCommittedAt: hace(60),
      })

      await expect(recoverInterruptedPayments()).resolves.toMatchObject({ revisadas: 0 })
      expect(queuePaymentEmails).not.toHaveBeenCalled()
    })

    test('no retoma pagos más viejos que la ventana', async () => {
      await aprobadaAMedias(hace(11), { paidAt: hace(31 * 24 * 60) })

      await expect(recoverInterruptedPayments()).resolves.toMatchObject({ revisadas: 0 })
    })

    test('una orden vieja pagada hace poco se retoma', async () => {
      const orden = await aprobadaAMedias(hace(11))

      await Order.collection.updateOne(
        { _id: orden._id },
        { $set: { createdAt: hace(90 * 24 * 60) } },
      )

      await expect(recoverInterruptedPayments()).resolves.toMatchObject({ recuperadas: 1 })
    })

    test('una orden que falla no frena a las demás y se reintenta', async () => {
      const fallida = await aprobadaAMedias(hace(12))
      await aprobadaAMedias(hace(11))

      consumeOrderCouponIfNeeded.mockRejectedValueOnce(new Error('falló el cupón'))

      await expect(recoverInterruptedPayments()).resolves.toEqual({
        revisadas: 2,
        recuperadas: 1,
        fallidas: 1,
      })

      // Pasa al final de la fila: si no, 50 que fallan siempre taparían al resto.
      const marca = (await releer(fallida)).paymentEffectsCommittedAt

      expect(marca.getTime()).toBeGreaterThan(hace(1).getTime())

      await Order.updateOne(
        { _id: fallida._id, tenantId: TENANT },
        { $set: { paymentEffectsCommittedAt: hace(11) } },
      ).setOptions({ tenantId: TENANT })

      await expect(recoverInterruptedPayments()).resolves.toMatchObject({ recuperadas: 1 })
      expect(queuePaymentEmails).toHaveBeenCalledTimes(2)
    })

    test('corre con el trabajo periódico de órdenes', async () => {
      const orden = await aprobadaAMedias(hace(11), {}, 'pago-1')

      mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
      await runOrderReconciliation()

      expect((await releer(orden)).stockCommittedAt).toBeTruthy()
    })
  })

  test('consultar el estado de una orden vieja no repite los correos', async () => {
    const orden = await crearOrden(
      {
        paymentStatus: PAYMENT_STATUS.APPROVED,
        paidAt: new Date(),
        stockCommittedAt: new Date(),
      },
      { providerPaymentId: 'pago-viejo', status: PAYMENT_STATUS.APPROVED },
    )

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-viejo', 'approved', orden))
    await consultarEstado(orden)

    expect(queuePaymentEmails).not.toHaveBeenCalled()
  })

  test('un pago que entra por webhook aprueba la orden', async () => {
    const orden = await crearOrden({ stockReservedAt: new Date() }, { providerPaymentId: 'pago-1' })

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))
    await avisoDeWebhook('pago-1')

    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
    expect(queuePaymentEmails).toHaveBeenCalledTimes(1)
  })

  test('aprobar no pisa una orden que el comercio despachó mientras se cobraba', async () => {
    const orden = await crearOrden()

    // Como lo hace el panel: guarda el documento, y eso sube su versión.
    mp.create.mockImplementationOnce(async () => {
      const enElPanel = await Order.findOne({ _id: orden._id, tenantId: TENANT }).setOptions({
        tenantId: TENANT,
      })
      enElPanel.fulfillmentStatus = FULFILLMENT_STATUS.SHIPPED
      await enElPanel.save({ tenantId: TENANT })

      return pagoEnMp('pago-1', 'approved', orden)
    })

    await pagar(orden)

    const final = await releer(orden)

    expect(final.paymentStatus).toBe(PAYMENT_STATUS.APPROVED)
    expect(final.orderStatus).toBe(ORDER_STATUS.SHIPPED)
  })

  test('una orden abierta pasa a procesando al aprobarse, aunque fallen los efectos', async () => {
    const orden = await crearOrden()

    consumeOrderCouponIfNeeded.mockRejectedValueOnce(new Error('falló el cupón'))
    mp.create.mockResolvedValueOnce(pagoEnMp('pago-1', 'approved', orden))

    await pagar(orden)

    expect((await releer(orden)).orderStatus).toBe(ORDER_STATUS.PROCESSING)
  })

  test('no se aprueba encima de una orden cancelada mientras se cobraba', async () => {
    const orden = await crearOrden()

    mp.create.mockImplementationOnce(async () => {
      await Order.updateOne(
        { _id: orden._id, tenantId: TENANT },
        { $set: { paymentStatus: PAYMENT_STATUS.CANCELLED } },
      ).setOptions({ tenantId: TENANT })

      return pagoEnMp('pago-1', 'approved', orden)
    })

    await pagar(orden)

    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.CANCELLED)
    expect(queuePaymentEmails).not.toHaveBeenCalled()
  })
})

// Lo que hace la devolución se prueba contra la base en orderAdminMutation.test.js.
// Acá, que los dos caminos del proveedor la pidan.
describe('una venta que el proveedor revierte devuelve el cupón', () => {
  const aprobada = () =>
    crearOrden(
      { paymentStatus: PAYMENT_STATUS.APPROVED, paidAt: new Date() },
      { providerPaymentId: 'pago-1', status: PAYMENT_STATUS.APPROVED },
    )

  test.each(['refunded', 'charged_back'])('por webhook: %s', async estado => {
    const orden = await aprobada()

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', estado, orden))

    expect((await avisoDeWebhook('pago-1')).statusCode).toBe(200)
    expect(releaseOrderCouponIfNeeded).toHaveBeenCalledTimes(1)
    expect(String(releaseOrderCouponIfNeeded.mock.calls[0][0].order._id)).toBe(String(orden._id))
  })

  test('por la consulta de estado', async () => {
    const orden = await aprobada()

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'refunded', orden))

    await consultarEstado(orden)

    expect(releaseOrderCouponIfNeeded).toHaveBeenCalledTimes(1)
  })

  test('un rechazo no devuelve nada: ese pago nunca consumió el cupón', async () => {
    const orden = await crearOrden({}, { providerPaymentId: 'pago-1' })

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', 'rejected', orden))

    await avisoDeWebhook('pago-1')

    expect((await releer(orden)).paymentStatus).toBe(PAYMENT_STATUS.REJECTED)
    expect(releaseOrderCouponIfNeeded).not.toHaveBeenCalled()
  })

  // Una disputa abierta todavía no es un resultado.
  test.each(['approved', 'in_mediation'])('%s no devuelve nada', async estado => {
    const orden = await aprobada()

    mp.get.mockResolvedValueOnce(pagoEnMp('pago-1', estado, orden))

    await avisoDeWebhook('pago-1')

    expect(releaseOrderCouponIfNeeded).not.toHaveBeenCalled()
  })
})
