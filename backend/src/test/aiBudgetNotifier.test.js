// 📁 src/test/aiBudgetNotifier.test.js
//
// El mail del corte mostraba solo tokens. Si cortaba por dólares decía "50 de 1.000
// tokens": parecía que sobraba margen, y el número que cortó no aparecía.

import { jest } from '@jest/globals'

const sendEmail = jest.fn(async () => ({ success: true }))

jest.unstable_mockModule('../services/emailService.js', () => ({ sendEmail }))

const { notifyBudgetPressure, notifyAccountingDrift, notifyMissingSubscriptionCharges } =
  await import('../services/ai/aiBudgetNotifier.js')
const { default: mongoose } = await import('mongoose')
const { crearMongoEnMemoria, esperarA } = await import('./testDB.js')
const { default: PaymentWebhookInbox } = await import('../models/paymentWebhookInboxModel.js')
const { default: Tenant } = await import('../models/tenantModel.js')
const { notifyTenantsWithoutWebhookSecret } = await import('../services/paymentOrderService.js')
const { notifyDeadPaymentEvents, olvidarAvisoDeMuertos, runPaymentWebhookInboxBatch } =
  await import('../services/paymentWebhookInboxService.js')

const avisar = async datos => {
  await notifyBudgetPressure({
    period: '2026-11',
    percent: '100',
    tokens: 50,
    budget: 1000,
    usdBudget: 25,
    estimatedCostUsd: 25.5,
    ...datos,
  })

  return sendEmail.mock.calls.at(-1)[0]
}

beforeEach(() => {
  sendEmail.mockClear()
  process.env.PLATFORM_OWNER_EMAILS = 'dueno@henko.test'
})

afterEach(() => {
  delete process.env.PLATFORM_OWNER_EMAILS
})

describe('aviso de presupuesto de IA', () => {
  test('un corte por dólares muestra el gasto contra su techo, antes que los tokens', async () => {
    const { html, text } = await avisar({ control: 'usd', tripped: true })

    expect(html).toContain('cortó por el gasto en dólares')
    expect(html).toContain('USD 25.50 de USD 25.00 &middot; 50 de 1.000 tokens en 2026-11.')
    expect(text).toContain('cortó por el gasto en dólares')
    expect(text).toContain('USD 25.50 de USD 25.00. 50 de 1.000 tokens en 2026-11.')
  })

  test('un corte por tokens lo dice, y los tokens van primero', async () => {
    const { html, text } = await avisar({ control: 'tokens', tripped: true, tokens: 1200 })

    expect(html).toContain('cortó por el volumen de tokens')
    expect(html).toContain('1.200 de 1.000 tokens &middot; USD 25.50 de USD 25.00 en 2026-11.')
    expect(text).toContain('1.200 de 1.000 tokens. USD 25.50 de USD 25.00 en 2026-11.')
  })

  test('el aviso previo aclara de qué techo es el porcentaje', async () => {
    const enDolares = await avisar({ control: 'usd', percent: '85.0', estimatedCostUsd: 21.25 })
    const enTokens = await avisar({ control: 'tokens', percent: '85.0', tokens: 850 })

    expect(enDolares.html).toContain('va por el 85.0% del techo en dólares')
    expect(enDolares.html).toContain('USD 21.25 de USD 25.00 &middot; 50 de 1.000 tokens')
    expect(enTokens.html).toContain('va por el 85.0% del techo de tokens')
    expect(enTokens.html).toContain('850 de 1.000 tokens &middot; USD 25.50 de USD 25.00')
  })

  test('un techo sin límite no se muestra como cero', async () => {
    const sinTechoEnDolares = await avisar({ control: 'tokens', usdBudget: 0 })
    const sinTechoDeTokens = await avisar({ control: 'usd', budget: 0 })

    expect(sinTechoEnDolares.html).toContain(
      '50 de 1.000 tokens &middot; USD 25.50 gastados en 2026-11.',
    )
    expect(sinTechoEnDolares.text).not.toContain('de USD 0.00')
    expect(sinTechoDeTokens.html).toContain('USD 25.50 de USD 25.00 &middot; 50 tokens en 2026-11.')
    expect(sinTechoDeTokens.text).not.toContain('de 0 tokens')
  })

  test('sin el dato del techo en dólares, no inventa uno', async () => {
    const { html } = await avisar({ control: 'tokens', usdBudget: undefined })

    expect(html).toContain('USD 25.50 gastados')
  })
})
describe('aviso de integridad contable de IA', () => {
  test('explica los asientos recuperados, las filas pendientes y la proyección global', async () => {
    const resultado = await notifyAccountingDrift({
      period: '2026-12',
      cost: {
        ledger: 4.25,
        tenantUsage: 4.25,
        platformUsage: 4.25,
      },
      findings: [],
      ledgerRepaired: 3,
      ledgerMissing: 2,
      platformProjectionRepaired: true,
      autoRepairEnabled: true,
    })

    const { html, text, subject } = sendEmail.mock.calls.at(-1)[0]

    expect(resultado.sent).toBe(true)
    expect(subject).toContain('2026-12')
    expect(html).toContain('Se recuperaron 3 asiento(s)')
    expect(html).toContain('Al libro todavía le faltan 2 fila(s)')
    expect(html).toContain('la proyección global se reconstruyó en esta pasada')
    expect(html).toContain('No modifica automáticamente los cupos individuales')
    expect(html).not.toContain('NO se corrigió nada de forma automática')
    expect(text).toContain('Asientos recuperados desde AiProviderCall: 3')
    expect(text).toContain('Proyeccion global reconstruida: si')
  })

  test('si no hubo backfill, no afirma que se reparó el libro', async () => {
    await notifyAccountingDrift({
      period: '2026-12',
      cost: { ledger: 1, tenantUsage: 1, platformUsage: 1 },
      findings: [],
      ledgerRepaired: 0,
      ledgerMissing: 1,
      platformProjectionRepaired: false,
      autoRepairEnabled: true,
    })

    const { html, text } = sendEmail.mock.calls.at(-1)[0]

    expect(html).toContain('Al libro todavía le faltan 1 fila(s)')
    expect(html).not.toContain('Se recuperaron')
    expect(text).toContain('Proyeccion global reconstruida: no')
  })

  test('con la reposición apagada, dice que no se corrigió nada y cómo reponer sin duplicar', async () => {
    await notifyAccountingDrift({
      period: '2026-12',
      cost: { ledger: 1, tenantUsage: 1, platformUsage: 1 },
      findings: [],
      ledgerMissing: 2,
    })

    const { html, text } = sendEmail.mock.calls.at(-1)[0]

    expect(html).toContain('Al libro le faltan 2 fila(s)')
    expect(html).toContain('NO se corrigió nada de forma automática')
    expect(html).toContain('reponer una que ya estaba')
    expect(html).toContain('backfillLedgerFromProviderCalls({ period, apply: true })')
    expect(html).toContain('una vez por problema')
    expect(html).not.toContain('reconstruir la')
    expect(text).toContain('No se corrigio nada automaticamente')
    expect(text).not.toContain('Proyeccion global reconstruida')
  })
})

describe('aviso de comercios sin el cobro de su suscripción', () => {
  const comercios = [
    { slug: 'kiosco', plan: 'starter', chargeFromAnotherSubscription: false },
    { slug: 'libreria', plan: 'pro', chargeFromAnotherSubscription: true },
  ]

  test('dice cuál nunca tuvo un cobro y cuál cambió de plan sin el cobro nuevo', async () => {
    const resultado = await notifyMissingSubscriptionCharges(comercios)
    const { to, subject, html, text } = sendEmail.mock.calls.at(-1)[0]

    expect(resultado).toMatchObject({ sent: true, delivered: 1 })
    expect(to).toBe('dueno@henko.test')
    expect(subject).toBe('[Henkart] 2 comercio(s) sin el cobro de su suscripción')
    expect(html).toContain('<strong>kiosco</strong> (starter)')
    expect(html).toContain('nunca se registró un cobro')
    expect(html).toContain('falta el cobro del plan nuevo')
    expect(text).toContain('libreria (pro): cambió de plan')
    expect(text).toContain('una sola vez por suscripcion')
  })

  test('sin destinatarios no lo da por avisado', async () => {
    delete process.env.PLATFORM_OWNER_EMAILS

    expect(await notifyMissingSubscriptionCharges(comercios)).toMatchObject({ sent: false })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  test('si el correo no sale no lo da por avisado', async () => {
    sendEmail.mockResolvedValueOnce({ success: false })

    expect(await notifyMissingSubscriptionCharges(comercios)).toMatchObject({ sent: false })
  })
})

// Un aviso de pago que agota sus reintentos suele ser un comprador que pagó y una orden que
// no se enteró. Antes quedaba en una línea de log; ahora tiene que llegar por correo, una
// sola vez por evento, sin inundar la casilla si mueren muchos seguidos.
describe('aviso de pagos de Mercado Pago sin aplicar', () => {
  let mongod
  const TIENDA = new mongoose.Types.ObjectId()

  const evento = (datos = {}) =>
    PaymentWebhookInbox.create({
      eventKey: `muerto-${Math.random().toString(16).slice(2)}`,
      paymentId: 'pago-1',
      requestId: 'req-1',
      payload: { data: { id: 'pago-1' } },
      status: 'dead',
      attempts: 12,
      tenantId: TIENDA,
      lastError: 'Mercado Pago no respondió',
      deadAt: new Date(),
      ...datos,
    })

  beforeAll(async () => {
    mongod = await crearMongoEnMemoria()
    await mongoose.connect(mongod.getUri())
    await Tenant.collection.insertOne({ _id: TIENDA, name: 'Kiosco', slug: 'kiosco' })
  }, 120000)

  afterAll(async () => {
    await mongoose.disconnect()
    if (mongod) await mongod.stop()
  })

  beforeEach(async () => {
    olvidarAvisoDeMuertos()
    await PaymentWebhookInbox.deleteMany({})
  })

  test('avisa los muertos con el comercio y el error, y los marca como avisados', async () => {
    const muerto = await evento({ lastError: '<b>sin orden</b>' })
    await evento({ status: 'processed', paymentId: 'pago-bien' })

    const resultado = await notifyDeadPaymentEvents()
    const { to, subject, html, text } = sendEmail.mock.calls.at(-1)[0]

    expect(resultado).toMatchObject({ sent: true, eventos: 1 })
    expect(to).toBe('dueno@henko.test')
    expect(subject).toBe('[Henkart] 1 pago(s) de Mercado Pago sin aplicar')
    expect(html).toContain('kiosco')
    expect(html).toContain('&lt;b&gt;sin orden&lt;/b&gt;')
    expect(html).not.toContain('pago-bien')
    expect(text).toContain('pago-1 | kiosco |')
    expect((await PaymentWebhookInbox.findById(muerto._id)).deadNotifiedAt).toBeInstanceOf(Date)
  })

  test('un evento ya avisado no se vuelve a avisar', async () => {
    await evento()
    await notifyDeadPaymentEvents()
    sendEmail.mockClear()

    expect(await notifyDeadPaymentEvents({ barrido: true })).toMatchObject({
      sent: false,
      reason: 'nada',
    })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  test('dentro de la hora no manda otro correo; el barrido sí', async () => {
    await evento()
    await notifyDeadPaymentEvents()
    await evento({ paymentId: 'pago-2' })
    sendEmail.mockClear()

    expect(await notifyDeadPaymentEvents()).toMatchObject({ sent: false, reason: 'pausa' })
    expect(sendEmail).not.toHaveBeenCalled()

    expect(await notifyDeadPaymentEvents({ barrido: true })).toMatchObject({
      sent: true,
      eventos: 1,
    })
  })

  test('si el correo no sale, el evento queda para el próximo intento', async () => {
    const muerto = await evento()
    sendEmail.mockResolvedValueOnce({ success: false })

    expect(await notifyDeadPaymentEvents()).toMatchObject({ sent: false })
    expect((await PaymentWebhookInbox.findById(muerto._id)).deadNotifiedAt).toBeNull()

    expect(await notifyDeadPaymentEvents()).toMatchObject({ sent: true, eventos: 1 })
  })

  test('el evento que muere al procesarse dispara el correo solo', async () => {
    const pendiente = await evento({ status: 'pending', deadAt: null, attempts: 0 })

    await runPaymentWebhookInboxBatch({
      processEvent: async () => ({ terminal: true, reason: 'La orden no existe' }),
      batchSize: 1,
    })

    await esperarA(
      () => PaymentWebhookInbox.findById(pendiente._id).lean(),
      fila => fila.deadNotifiedAt instanceof Date,
    )
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][0].html).toContain('La orden no existe')
  })

  test('si algo falla antes de mandar el correo, el evento queda sin marcar', async () => {
    const muerto = await evento()
    const leerComercios = jest.spyOn(Tenant, 'find').mockImplementationOnce(() => {
      throw new Error('se cayó la base')
    })

    try {
      expect(await notifyDeadPaymentEvents()).toMatchObject({ sent: false, reason: 'error' })
    } finally {
      leerComercios.mockRestore()
    }
    expect(sendEmail).not.toHaveBeenCalled()
    expect((await PaymentWebhookInbox.findById(muerto._id)).deadNotifiedAt).toBeNull()
  })

  test('mientras el correo no salió, el evento no figura como avisado', async () => {
    // Si el proceso se apaga en medio del envío, el evento tiene que seguir sin marcar para
    // que la próxima pasada lo retome. Se mira el estado justo mientras el correo se manda.
    const muerto = await evento()
    let marcaDuranteElEnvio
    sendEmail.mockImplementationOnce(async () => {
      marcaDuranteElEnvio = (await PaymentWebhookInbox.findById(muerto._id).lean()).deadNotifiedAt
      return { success: true }
    })

    expect(await notifyDeadPaymentEvents()).toMatchObject({ sent: true })
    expect(marcaDuranteElEnvio).toBeNull()
    expect((await PaymentWebhookInbox.findById(muerto._id)).deadNotifiedAt).toBeInstanceOf(Date)
  })

  test('el correo lista todos los eventos que marca, no solo los primeros', async () => {
    for (let i = 0; i < 60; i += 1) {
      await evento({ paymentId: `pago-lote-${i}` })
    }

    expect(await notifyDeadPaymentEvents()).toMatchObject({ sent: true, eventos: 60 })
    const { html, text } = sendEmail.mock.calls.at(-1)[0]

    for (let i = 0; i < 60; i += 1) {
      expect(html).toContain(`pago-lote-${i}<`)
      expect(text).toContain(`pago-lote-${i} |`)
    }
    expect(await PaymentWebhookInbox.countDocuments({ deadNotifiedAt: null })).toBe(0)
  })

  test('sin destinatarios no lo da por avisado', async () => {
    delete process.env.PLATFORM_OWNER_EMAILS
    const muerto = await evento()

    expect(await notifyDeadPaymentEvents()).toMatchObject({ sent: false })
    expect(sendEmail).not.toHaveBeenCalled()
    expect((await PaymentWebhookInbox.findById(muerto._id)).deadNotifiedAt).toBeNull()
  })

  // Sin la clave, cada aviso de Mercado Pago de la tienda se rechaza: los pagos en efectivo,
  // las devoluciones y los contracargos nunca llegan. Solo la tienda puede cargarla.
  describe('tiendas que cobran sin la clave de webhooks', () => {
    const tienda = datos =>
      Tenant.collection.insertOne({
        _id: new mongoose.Types.ObjectId(),
        name: 'Tienda',
        slug: `tienda-${Math.random().toString(16).slice(2, 8)}`,
        status: 'active',
        integrations: { mercadopago: { isEnabled: true, mode: 'production' } },
        ...datos,
      })

    beforeEach(async () => {
      await Tenant.collection.deleteMany({ _id: { $ne: TIENDA } })
    })

    test('avisa las activas sin clave y las marca; no las que tienen clave, apagadas o suspendidas', async () => {
      await tienda({ slug: 'sin-clave', name: 'Sin <b>clave</b>' })
      await tienda({
        slug: 'con-clave',
        integrations: { mercadopago: { isEnabled: true, webhookSecret: 'cifrada' } },
      })
      await tienda({ slug: 'apagada', integrations: { mercadopago: { isEnabled: false } } })
      await tienda({ slug: 'suspendida', status: 'suspended' })

      const resultado = await notifyTenantsWithoutWebhookSecret()
      const { subject, html, text } = sendEmail.mock.calls.at(-1)[0]

      expect(resultado).toMatchObject({ sent: true, tiendas: 1 })
      expect(subject).toBe('[Henkart] 1 tienda(s) cobran con Mercado Pago sin la clave de webhooks')
      expect(html).toContain('<strong>sin-clave</strong>')
      expect(html).toContain('Sin &lt;b&gt;clave&lt;/b&gt;')
      expect(html).not.toContain('con-clave')
      expect(html).not.toContain('apagada')
      expect(html).not.toContain('suspendida')
      expect(text).toContain('sin-clave (Sin <b>clave</b>) - producción')

      const marcada = await Tenant.collection.findOne({ slug: 'sin-clave' })
      expect(marcada.integrations.mercadopago.webhookSecretMissingNotifiedAt).toBeInstanceOf(Date)
    })

    test('no repite el aviso en la semana, y lo repite pasada la semana', async () => {
      await tienda({ slug: 'sin-clave' })
      const ahora = new Date()
      await notifyTenantsWithoutWebhookSecret({ ahora })
      sendEmail.mockClear()

      expect(await notifyTenantsWithoutWebhookSecret({ ahora })).toMatchObject({
        sent: false,
        reason: 'nada',
      })
      expect(sendEmail).not.toHaveBeenCalled()

      const enOchoDias = new Date(ahora.getTime() + 8 * 24 * 60 * 60 * 1000)
      expect(await notifyTenantsWithoutWebhookSecret({ ahora: enOchoDias })).toMatchObject({
        sent: true,
        tiendas: 1,
      })
    })

    test('si el correo no sale, no la da por avisada', async () => {
      await tienda({ slug: 'sin-clave' })
      sendEmail.mockResolvedValueOnce({ success: false })

      expect(await notifyTenantsWithoutWebhookSecret()).toMatchObject({ sent: false })
      const tiendaGuardada = await Tenant.collection.findOne({ slug: 'sin-clave' })
      expect(tiendaGuardada.integrations.mercadopago.webhookSecretMissingNotifiedAt).toBeUndefined()
    })
  })
})
