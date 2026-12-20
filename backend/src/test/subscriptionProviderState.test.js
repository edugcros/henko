// El estado de la suscripción viene del proveedor, y se puede guardar.
//
// DOS FALLAS ENCADENADAS, contra una base real porque ninguna se ve con mocks.
//
// 1. `integrations.subscriptionMercadoPago` no estaba declarado en el schema, y
//    el schema es estricto: cada escritura se descartaba en silencio. El
//    `subscriptionId` nunca llegó a guardarse.
//
// 2. Peor: Mongoose 6 trae `strictQuery` en true, que borra del FILTRO las
//    rutas no declaradas. La búsqueda del webhook
//    —findOne({'integrations.subscriptionMercadoPago.subscriptionId': x})—
//    se convertía en findOne({}) y devolvía el PRIMER tenant de la colección.
//    Buscar por un identificador y recibir a otro: un evento de cancelación de
//    una suscripción inexistente cancelaba al comercio equivocado.
//
// Declarar el campo arregla las dos, porque una ruta declarada ya no se
// descarta ni al escribir ni al filtrar. El test lo comprueba con strictQuery
// en true, que es el peor caso.

import { jest } from '@jest/globals'
import mongoose from 'mongoose'
import { getSubscriptionState } from '../services/ai/aiPlanPolicy.js'
import { crearMongoEnMemoria } from './testDB.js'

process.env.AI_AGENT_SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64url')

const mp = { create: jest.fn(), get: jest.fn(), update: jest.fn() }

jest.unstable_mockModule('mercadopago', () => ({
  MercadoPagoConfig: class {},
  Payment: class {},
  Invoice: class {},
  PreApproval: class {
    create = mp.create
    get = mp.get
    update = mp.update
  },
}))

let mongod
let Tenant
let readProviderBillingDates
let readProviderAmountArs
let getSubscriptionSummary
let auditSubscriptions
let activateAuthorizedSubscription
let handleSubscriptionWebhook
let processSubscriptionPayment
let getSubscriptionPriceStatus
let applyPlanPriceToSubscribers
let applyAnnouncedPrices
let dropStaleAnnouncements
let firstChargeAfterNotice
let planDeLaCuota
let cancelOrphanSubscriptions

const crearTenant = (nombre, extra = {}) =>
  Tenant.create({ name: nombre, slug: `${nombre.toLowerCase()}-${Date.now()}`, ...extra })

beforeAll(async () => {
  mongod = await crearMongoEnMemoria()

  await mongoose.connect(mongod.getUri())

  const SubscriptionWebhookEvent = (
    await import('../models/subscriptionWebhookEventModel.js')
  ).default

  await SubscriptionWebhookEvent.createIndexes()

  Tenant = (await import('../models/tenantModel.js')).default

  ;({
    readProviderBillingDates,
    readProviderAmountArs,
    auditSubscriptions,
    getSubscriptionPriceStatus,
    applyPlanPriceToSubscribers,
    applyAnnouncedPrices,
    dropStaleAnnouncements,
    firstChargeAfterNotice,
    planDeLaCuota,
    cancelOrphanSubscriptions,
  } = await import('../services/subscriptionPaymentService.js'))

  ;({ getSubscriptionSummary } =
    await import('../services/subscriptionMetricsService.js'))

  ;({ activateAuthorizedSubscription, handleSubscriptionWebhook } =
    await import('../controller/subscriptionWebhookCtrl.js'))

  ;({ processSubscriptionPayment } =
    await import('../controller/subscriptionCtrl.js'))

  delete process.env.MP_WEBHOOK_SECRET
  delete process.env.MERCADOPAGO_WEBHOOK_SECRET
}, 60_000)

afterAll(async () => {
  await mongoose.disconnect()
  await mongod?.stop()
})

afterEach(async () => {
  await Tenant.collection.deleteMany({})
})

describe('suscripción · el id del proveedor se guarda de verdad', () => {
  test('los campos de Mercado Pago persisten', async () => {
    const tenant = await crearTenant('Comercio')

    await Tenant.findByIdAndUpdate(tenant._id, {
      'integrations.subscriptionMercadoPago': {
        subscriptionId: 'mp-sub-1',
        status: 'authorized',
        payerEmail: 'duenio@comercio.com',
        planSelected: 'pro',
      },
    })

    const leido = await Tenant.findById(tenant._id).lean()
    const mp = leido.integrations?.subscriptionMercadoPago

    // Antes esto era null: el schema descartaba el objeto entero.
    expect(mp).toBeTruthy()
    expect(mp.subscriptionId).toBe('mp-sub-1')
    expect(mp.status).toBe('authorized')
    expect(mp.payerEmail).toBe('duenio@comercio.com')
  })

  test('el webhook encuentra al comercio correcto entre varios', async () => {
    const a = await crearTenant('ComercioA')
    await crearTenant('ComercioB')

    await Tenant.findByIdAndUpdate(a._id, {
      'integrations.subscriptionMercadoPago.subscriptionId': 'mp-de-A',
    })

    const hallado = await Tenant.findOne({
      'integrations.subscriptionMercadoPago.subscriptionId': 'mp-de-A',
    })

    expect(String(hallado._id)).toBe(String(a._id))
  })

  test('un id inexistente devuelve null, NO un comercio cualquiera', async () => {
    // El corazón del bug. Con el campo sin declarar y strictQuery en true, esta
    // misma consulta devolvía "ComercioA" — el primero de la colección.
    const previo = mongoose.get('strictQuery')
    mongoose.set('strictQuery', true)

    await crearTenant('ComercioA')
    await crearTenant('ComercioB')

    const hallado = await Tenant.findOne({
      'integrations.subscriptionMercadoPago.subscriptionId': 'ID-QUE-NO-EXISTE',
    })

    mongoose.set('strictQuery', previo)

    expect(hallado).toBeNull()
  })

  test('una cancelación distingue pedida de efectiva', async () => {
    // Se puede pedir hoy una baja que recién corre al final del período pago.
    // Guardar las dos en el mismo campo perdía esa diferencia.
    const tenant = await crearTenant('Comercio')
    const pedida = new Date('2026-09-10T00:00:00.000Z')
    const efectiva = new Date('2026-10-01T00:00:00.000Z')

    await Tenant.findByIdAndUpdate(tenant._id, {
      'integrations.subscriptionMercadoPago.cancelAt': efectiva,
      'integrations.subscriptionMercadoPago.cancelledAt': pedida,
    })

    const mp = (await Tenant.findById(tenant._id).lean()).integrations.subscriptionMercadoPago

    expect(mp.cancelAt.toISOString()).toBe(efectiva.toISOString())
    expect(mp.cancelledAt.toISOString()).toBe(pedida.toISOString())
  })
})

describe('suscripción · las fechas salen del proveedor', () => {
  test('sin datos del proveedor no se inventa ninguna fecha', async () => {
    // Este es el punto entero. Antes acá salía hoy+30, indistinguible de una
    // fecha real para quien la lee.
    const ciclo = readProviderBillingDates({})

    expect(ciclo.nextBillingAt).toBeNull()
    expect(ciclo.currentPeriodEnd).toBeNull()
    expect(ciclo.currentPeriodStart).toBeNull()
  })

  test('se usa next_payment_date cuando Mercado Pago lo informa', async () => {
    const ciclo = readProviderBillingDates({
      next_payment_date: '2026-10-15T10:00:00.000Z',
      auto_recurring: { start_date: '2026-09-15T10:00:00.000Z' },
    })

    expect(ciclo.nextBillingAt.toISOString()).toBe('2026-10-15T10:00:00.000Z')
    expect(ciclo.currentPeriodStart.toISOString()).toBe('2026-09-15T10:00:00.000Z')
    // El período vigente termina cuando llega el próximo cobro. Es una
    // definición derivada del dato del proveedor, no un calendario nuestro.
    expect(ciclo.currentPeriodEnd.toISOString()).toBe(ciclo.nextBillingAt.toISOString())
  })

  test('el último cobro manda sobre la fecha de alta', async () => {
    // En una renovación, el período vigente arranca en el último cobro, no en
    // el día que el comercio se suscribió hace seis meses.
    const ciclo = readProviderBillingDates({
      auto_recurring: { start_date: '2026-03-01T00:00:00.000Z' },
      summarized: { last_charged_date: '2026-09-01T00:00:00.000Z' },
    })

    expect(ciclo.currentPeriodStart.toISOString()).toBe('2026-09-01T00:00:00.000Z')
  })

  test('una fecha ilegible del proveedor se descarta, no se propaga', async () => {
    const ciclo = readProviderBillingDates({ next_payment_date: 'no es una fecha' })

    expect(ciclo.nextBillingAt).toBeNull()
  })
})

describe('suscripción · el importe sale del proveedor', () => {
  test('de una suscripción, la cuota; de un cobro, lo cobrado', () => {
    expect(
      readProviderAmountArs({ auto_recurring: { transaction_amount: 50000, currency_id: 'ARS' } }),
    ).toBe(50000)
    expect(readProviderAmountArs({ transaction_amount: 48000, currency_id: 'ARS' })).toBe(48000)
  })

  test('sin moneda informada, o en otra, no hay importe en pesos', () => {
    // Sumar dólares como pesos sería peor que no tener el dato: sin él, el catálogo.
    expect(readProviderAmountArs({ transaction_amount: 40, currency_id: 'USD' })).toBeNull()
    expect(readProviderAmountArs({ transaction_amount: 40 })).toBeNull()
  })

  test('sin importe, o uno que no se puede leer, es null y no cero', () => {
    expect(readProviderAmountArs(null)).toBeNull()
    expect(readProviderAmountArs({})).toBeNull()
    expect(readProviderAmountArs({ transaction_amount: 'x', currency_id: 'ARS' })).toBeNull()
    expect(readProviderAmountArs({ transaction_amount: 0, currency_id: 'ARS' })).toBeNull()
  })
})

// ─── Lo que el panel muestra de la suscripción ───────────
//
// Las tres tarjetas de "Estado de suscripción" del dashboard salen de acá, y
// dos mentían: el ingreso recurrente venía de una tabla de precios en DÓLARES
// escrita en el servicio (26,14 y 99) que el panel formateaba con signo pesos,
// y "Próximo pago" mostraba la fecha del ÚLTIMO cobro.

describe('resumen de suscripción · lo que ve el panel', () => {
  const originales = {}

  const setEnv = (name, value) => {
    if (!(name in originales)) originales[name] = process.env[name]
    process.env[name] = value
  }

  afterEach(() => {
    for (const [name, value] of Object.entries(originales)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
      delete originales[name]
    }
  })

  test('el ingreso recurrente es el precio vigente del plan, en pesos', async () => {
    setEnv('PLAN_PRICE_ARS_STARTER', '40000')

    const tenant = await crearTenant('ComercioPago', {
      plan: 'starter',
      subscriptionStatus: 'active',
    })

    const resumen = await getSubscriptionSummary(tenant._id)

    // 26.14 era el valor viejo: el precio en dólares de una lista que ya no
    // existe. Si alguien vuelve a escribir un número en el servicio, este test
    // lo agarra.
    expect(resumen.mrr).toBe(40000)
    expect(resumen.currency).toBe('ARS')
  })

  test('sin cobro activo no hay ingreso recurrente', async () => {
    setEnv('PLAN_PRICE_ARS_STARTER', '40000')

    const tenant = await crearTenant('ComercioBaja', {
      plan: 'starter',
      subscriptionStatus: 'cancelled',
    })

    const resumen = await getSubscriptionSummary(tenant._id)

    expect(resumen.mrr).toBe(0)
    // El plan se conserva al dar de baja: lo que cambia es el estado.
    expect(resumen.currentPlan).toBe('starter')
  })

  test('un plan sin precio configurado no inventa un ingreso', async () => {
    const tenant = await crearTenant('ComercioSinPrecio', {
      plan: 'pro',
      subscriptionStatus: 'active',
    })

    const resumen = await getSubscriptionSummary(tenant._id)

    expect(resumen.mrr).toBe(0)
  })

  test('el próximo cobro es el del proveedor, no el último pago', async () => {
    const tenant = await crearTenant('ComercioFechas', {
      plan: 'starter',
      subscriptionStatus: 'active',
    })

    await Tenant.findByIdAndUpdate(tenant._id, {
      'integrations.subscriptionMercadoPago.lastPaymentAt': new Date('2026-09-01T00:00:00.000Z'),
      'integrations.subscriptionMercadoPago.nextBillingAt': new Date('2026-10-01T00:00:00.000Z'),
    })

    const resumen = await getSubscriptionSummary(tenant._id)

    expect(new Date(resumen.nextBillingAt).toISOString()).toBe('2026-10-01T00:00:00.000Z')
    expect(new Date(resumen.lastPaymentAt).toISOString()).toBe('2026-09-01T00:00:00.000Z')
  })

  test('la cuota es la que tiene en Mercado Pago, no la del catálogo', async () => {
    // Se suscribió antes de un aumento, o tiene una baja programada: el catálogo le
    // mostraba un número que no es el que le van a cobrar.
    setEnv('PLAN_PRICE_ARS_STARTER', '40000')

    const tenant = await crearTenant('ComercioCuota', {
      plan: 'starter',
      subscriptionStatus: 'active',
    })

    // Contra la base real: el schema es estricto y descartaría un campo sin declarar.
    await Tenant.findByIdAndUpdate(tenant._id, {
      'integrations.subscriptionMercadoPago.amountArs': 35000,
      'integrations.subscriptionMercadoPago.lastPaymentAmountArs': 35000,
    })

    const resumen = await getSubscriptionSummary(tenant._id)
    const guardado = await Tenant.findById(tenant._id).lean()

    expect(resumen.mrr).toBe(35000)
    expect(guardado.integrations.subscriptionMercadoPago.lastPaymentAmountArs).toBe(35000)
  })

  test('un comercio inexistente devuelve la misma forma, no otra', async () => {
    // Los caminos de error devolvían `nextBillingDate`, una clave que ninguna
    // otra salida producía: el panel leía undefined justo cuando algo falló.
    const resumen = await getSubscriptionSummary(new mongoose.Types.ObjectId())

    expect(Object.keys(resumen).sort()).toEqual([
      'currency',
      'currentPlan',
      'isActive',
      'lastPaymentAt',
      'mrr',
      'nextBillingAt',
      'pastDueAt',
      'status',
    ])
  })
})

// AUDITORÍA CONTRA EL PROVEEDOR
//
// El estado de suscripción se mantiene por eventos: el alta la escribe el
// panel, y renovaciones, rechazos y cancelaciones llegan SOLO por webhook. Un
// evento perdido deja deriva permanente, y ese estado decide si el comercio
// puede usar la plataforma.
//
// Medido en producción el 19/09/2026, sobre el único comercio con suscripción
// real: Mercado Pago decía `cancelled` y Henkart `active`. La cancelación llegó
// mientras el webhook devolvía 403 y nunca se aplicó. Arreglar el webhook
// evita la deriva futura; nada encontraba la que ya existía.

const clienteQueDevuelve = estado => ({
  get: async () => ({ status: estado, reason: 'Suscripción Henkart Plan starter' }),
})

const conSuscripcion = (tenant, subscriptionId = 'sub-1') =>
  Tenant.findByIdAndUpdate(tenant._id, {
    'integrations.subscriptionMercadoPago': { subscriptionId, status: 'authorized' },
  })

describe('auditoría de suscripciones · detectar, no corregir', () => {
  test('encuentra el caso de producción: activa acá, cancelada allá', async () => {
    // ESTA ES LA PROPIEDAD. Sin esto la deriva es invisible para siempre.
    const tenant = await crearTenant('Deriva', { subscriptionStatus: 'active', plan: 'pro' })
    await conSuscripcion(tenant)

    const auditoria = await auditSubscriptions({
      Tenant,
      client: clienteQueDevuelve('cancelled'),
    })

    expect(auditoria.balanced).toBe(false)
    expect(auditoria.findings).toHaveLength(1)
    expect(auditoria.findings[0]).toMatchObject({
      slug: tenant.slug,
      stored: { subscriptionStatus: 'active', plan: 'pro' },
      provider: { status: 'cancelled', mapped: 'cancelled' },
    })
  })

  test('cuando coinciden no hay hallazgo', async () => {
    // 'authorized' del proveedor mapea a 'active'. Reportarlo entrenaría a
    // ignorar el aviso que importa.
    const tenant = await crearTenant('Sana', { subscriptionStatus: 'active' })
    await conSuscripcion(tenant)

    const auditoria = await auditSubscriptions({
      Tenant,
      client: clienteQueDevuelve('authorized'),
    })

    expect(auditoria.balanced).toBe(true)
    expect(auditoria.checked).toBe(1)
  })

  test('si el proveedor no contesta, NO es un hallazgo', async () => {
    // La propiedad de seguridad. Un timeout de Mercado Pago no puede leerse
    // como una cancelación: con esto al revés, una caída del proveedor daría
    // de baja a todos los comercios que están pagando.
    const tenant = await crearTenant('SinRespuesta', { subscriptionStatus: 'active' })
    await conSuscripcion(tenant)

    const auditoria = await auditSubscriptions({
      Tenant,
      client: {
        get: async () => {
          throw new Error('ETIMEDOUT')
        },
      },
    })

    expect(auditoria.findings).toHaveLength(0)
    expect(auditoria.balanced).toBe(true)
    expect(auditoria.checked).toBe(0)
    expect(auditoria.unverifiable).toHaveLength(1)
    expect(auditoria.unverifiable[0].slug).toBe(tenant.slug)
  })

  test('NO corrige nada', async () => {
    // Mismo criterio que la auditoría contable: corregir sin que una persona
    // mire la evidencia convierte un fallo de lectura en pérdida de datos.
    const tenant = await crearTenant('Intacta', { subscriptionStatus: 'active', plan: 'pro' })
    await conSuscripcion(tenant)

    await auditSubscriptions({ Tenant, client: clienteQueDevuelve('cancelled') })

    const despues = await Tenant.findById(tenant._id).lean()
    expect(despues.subscriptionStatus).toBe('active')
    expect(despues.plan).toBe('pro')
  })

  test('ignora a los comercios sin suscripción en el proveedor', async () => {
    // Un comercio en prueba no tiene subscriptionId. Preguntarle al proveedor
    // por una suscripción que no existe daría un error por comercio y llenaría
    // el informe de ruido.
    await crearTenant('EnPrueba', { subscriptionStatus: 'trialing' })

    const auditoria = await auditSubscriptions({
      Tenant,
      client: {
        get: async () => {
          throw new Error('no debería llamarse')
        },
      },
    })

    expect(auditoria.checked).toBe(0)
    expect(auditoria.findings).toHaveLength(0)
    expect(auditoria.unverifiable).toHaveLength(0)
  })
})

// POR TANDAS
//
// Con miles de comercios, una pasada que consulta a todos de a uno no termina antes de que
// el programador externo corte. Cada pasada compara una tanda, empezando por los que hace
// más que no se comparan, y los marca.

describe('auditoría de suscripciones · por tandas', () => {
  const tresSuscriptos = async () => {
    const tenants = []
    for (const nombre of ['TandaA', 'TandaB', 'TandaC']) {
      const tenant = await crearTenant(nombre, { subscriptionStatus: 'active' })
      await conSuscripcion(tenant, `sub-${nombre}`)
      tenants.push(tenant)
    }
    return tenants
  }

  const auditadoEn = async tenant =>
    (await Tenant.findById(tenant._id).lean()).integrations.subscriptionMercadoPago.auditedAt

  test('cada pasada compara una tanda y la siguiente sigue con los que faltan', async () => {
    const [a, b, c] = await tresSuscriptos()
    const consultados = []
    const client = {
      get: async ({ id }) => {
        consultados.push(id)
        return { status: 'authorized' }
      },
    }

    const primera = await auditSubscriptions({
      Tenant,
      client,
      batchSize: 2,
      now: new Date('2026-12-20T00:00:00Z'),
    })
    expect(primera.checked).toBe(2)
    expect(consultados.sort()).toEqual(['sub-TandaA', 'sub-TandaB'])
    expect(primera.coverage).toMatchObject({ total: 3, batch: 2, batchSize: 2, stale: 1 })
    expect(await auditadoEn(c)).toBeFalsy()

    consultados.length = 0
    const segunda = await auditSubscriptions({
      Tenant,
      client,
      batchSize: 2,
      now: new Date('2026-12-20T06:00:00Z'),
    })
    // El que nunca se comparó va primero; después, el que se comparó hace más.
    expect(consultados[0]).toBe('sub-TandaC')
    expect(segunda.coverage.stale).toBe(0)
    expect(await auditadoEn(c)).toEqual(new Date('2026-12-20T06:00:00Z'))
    expect([await auditadoEn(a), await auditadoEn(b)].map(String).sort()).toEqual(
      [new Date('2026-12-20T00:00:00Z'), new Date('2026-12-20T06:00:00Z')].map(String).sort(),
    )
  })

  test('al que Mercado Pago no confirmó no se lo marca como comparado', async () => {
    const [a] = await tresSuscriptos()
    const client = {
      get: async ({ id }) => {
        if (id === 'sub-TandaA') throw new Error('ETIMEDOUT')
        return { status: 'authorized' }
      },
    }

    const auditoria = await auditSubscriptions({ Tenant, client })
    expect(auditoria.checked).toBe(2)
    expect(auditoria.unverifiable.map(u => u.slug)).toEqual([a.slug])
    expect(await auditadoEn(a)).toBeFalsy()
    expect(auditoria.coverage.stale).toBe(1)
  })

  test('consulta varias a la vez sin pasarse, y el informe sale en el orden de la tanda', async () => {
    const tenants = await tresSuscriptos()
    let enCurso = 0
    let maximo = 0
    const client = {
      get: async () => {
        enCurso += 1
        maximo = Math.max(maximo, enCurso)
        await new Promise(resolve => setTimeout(resolve, 20))
        enCurso -= 1
        return { status: 'cancelled' }
      },
    }

    const auditoria = await auditSubscriptions({ Tenant, client, concurrency: 2 })

    expect(maximo).toBe(2)
    expect(auditoria.findings.map(f => f.slug)).toEqual(tenants.map(t => t.slug))
  })

  test('los que nunca contestan no tapan al resto: pasan al final de la fila', async () => {
    // Medido por Codex en el PR 654: con 500 que fallan siempre al principio, cada pasada
    // elegía a los mismos y los de atrás no se comparaban nunca.
    const [a, b, c] = await tresSuscriptos()
    const consultados = []
    const client = {
      get: async ({ id }) => {
        consultados.push(id)
        if (id !== 'sub-TandaC') throw new Error('ETIMEDOUT')
        return { status: 'authorized' }
      },
    }

    // Tanda de dos: A y B fallan.
    await auditSubscriptions({
      Tenant,
      client,
      batchSize: 2,
      now: new Date('2026-12-20T00:00:00Z'),
    })
    expect(consultados.sort()).toEqual(['sub-TandaA', 'sub-TandaB'])

    consultados.length = 0
    const segunda = await auditSubscriptions({
      Tenant,
      client,
      batchSize: 2,
      now: new Date('2026-12-20T06:00:00Z'),
    })

    // C entra aunque A y B sigan fallando, y ellos siguen a la vista como atrasados.
    expect(consultados[0]).toBe('sub-TandaC')
    expect(await auditadoEn(c)).toEqual(new Date('2026-12-20T06:00:00Z'))
    expect(await auditadoEn(a)).toBeFalsy()
    expect(await auditadoEn(b)).toBeFalsy()
    expect(segunda.coverage.stale).toBe(2)
  })

  test('un comercio sin comparar hace más de dos días cuenta como atrasado', async () => {
    const [a, b] = await tresSuscriptos()
    const ahora = new Date('2026-12-20T00:00:00Z')
    await Tenant.updateOne(
      { _id: a._id },
      { 'integrations.subscriptionMercadoPago.auditedAt': new Date('2026-12-17T00:00:00Z') },
    )
    await Tenant.updateOne(
      { _id: b._id },
      { 'integrations.subscriptionMercadoPago.auditedAt': new Date('2026-12-19T00:00:00Z') },
    )

    // Tanda de uno: entra el que nunca se comparó (C); A y B quedan afuera.
    const auditoria = await auditSubscriptions({
      Tenant,
      client: clienteQueDevuelve('authorized'),
      batchSize: 1,
      now: ahora,
    })

    // A tiene tres días; B, uno.
    expect(auditoria.coverage).toMatchObject({ total: 3, batch: 1, stale: 1 })
  })

  test('los activos sin cobro verificado salen de todos, no solo de la tanda', async () => {
    await tresSuscriptos()

    const auditoria = await auditSubscriptions({
      Tenant,
      client: clienteQueDevuelve('authorized'),
      batchSize: 1,
    })

    expect(auditoria.withoutVerifiedCharge).toHaveLength(3)
  })
})

// EL CICLO QUE LA CORRE
//
// Una auditoría que nadie ejecuta no vale nada. Y hay una lección ya escrita
// en startAccountingAudit que aplica igual acá: medido en los logs de
// producción, esa auditoría arrancó 25 veces en una noche y su tick de
// sesenta minutos no se disparó NI UNA. Un timer largo en un servicio que se
// reinicia seguido es un timer que no corre. Por eso hay una pasada de
// arranque además del intervalo.

describe('auditoría de suscripciones · el ciclo', () => {
  let runSubscriptionAudit
  let startSubscriptionAudit
  let stopSubscriptionAudit

  beforeAll(async () => {
    ;({ runSubscriptionAudit, startSubscriptionAudit, stopSubscriptionAudit } =
      await import('../services/subscriptionPaymentService.js'))
  })

  afterEach(() => {
    stopSubscriptionAudit()
    delete process.env.SUBSCRIPTION_AUDIT_ENABLED
  })

  test('una pasada sobre una base sin suscripciones no rompe ni avisa', async () => {
    const r = await runSubscriptionAudit({ Tenant })

    expect(r).not.toBeNull()
    expect(r.balanced).toBe(true)
    expect(r.checked).toBe(0)
  })

  test('se puede apagar sin un revert', async () => {
    // Si la auditoría resulta ser el problema —consulta al proveedor por cada
    // comercio— se apaga con una variable en vez de esperar un deploy.
    process.env.SUBSCRIPTION_AUDIT_ENABLED = 'false'
    const log = { info: jest.fn(), error: jest.fn() }

    startSubscriptionAudit({ logger: log })

    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('deshabilitada'))
  })

  test('la pasada de arranque CORRE de verdad, no solo se anuncia', async () => {
    // Sin la de arranque, un servicio que se reinicia cada media hora nunca
    // llega al tick de una hora. Ya pasó con la auditoría contable: 25
    // arranques en una noche y cero pasadas.
    //
    // Se espía Tenant.find, que es lo PRIMERO que toca la auditoría. Dos
    // versiones anteriores de esta prueba miraban el log de "iniciada" y el
    // logger inyectado: las dos pasaban con el setTimeout quitado, porque ese
    // log se arma igual y la pasada usa el logger del módulo. Medir el
    // anuncio en vez del efecto es exactamente el error que este repo ya tiene
    // escrito en otros lados.
    process.env.SUBSCRIPTION_AUDIT_ON_START_MS = '40'

    const espia = jest.spyOn(Tenant, 'find')
    const log = { info: jest.fn(), error: jest.fn() }

    startSubscriptionAudit({ logger: log })

    expect(espia).not.toHaveBeenCalled() // todavía no: va con retraso

    await new Promise(resolve => setTimeout(resolve, 300))

    delete process.env.SUBSCRIPTION_AUDIT_ON_START_MS

    expect(espia).toHaveBeenCalled()
    espia.mockRestore()
  })

  test('arrancarla dos veces no deja dos ciclos', async () => {
    const log = { info: jest.fn(), error: jest.fn() }

    startSubscriptionAudit({ logger: log })
    startSubscriptionAudit({ logger: log })

    const iniciadas = log.info.mock.calls.filter(([msg]) => String(msg).includes('iniciada'))
    expect(iniciadas).toHaveLength(1)
  })
})

// EL PUNTO CIEGO: ACTIVO SIN SUSCRIPCION EN EL PROVEEDOR
//
// La auditoria solo alcanza a quien TIENE subscriptionId. Un comercio activo
// sin esa referencia no se compara contra nada: es invisible, y puede estar
// usando la plataforma sin que nadie verifique que pago.
//
// Aparecio al ir a limpiar la referencia obsoleta del comercio del dueño:
// borrarla lo habria sacado del control en vez de resolver nada.

describe('auditoría de suscripciones · los activos sin proveedor se ven', () => {
  test('un comercio activo sin subscriptionId se informa', async () => {
    // ESTA ES LA PROPIEDAD. Antes desaparecia del informe.
    const tenant = await crearTenant('SinProveedor', {
      subscriptionStatus: 'active',
      plan: 'pro',
    })

    const auditoria = await auditSubscriptions({
      Tenant,
      client: {
        get: async () => {
          throw new Error('no debería llamarse')
        },
      },
    })

    expect(auditoria.withoutProvider).toHaveLength(1)
    expect(auditoria.withoutProvider[0]).toMatchObject({
      slug: tenant.slug,
      plan: 'pro',
      subscriptionStatus: 'active',
    })
  })

  test('pero NO cuenta como descuadre', async () => {
    // El comercio del dueño esta legitimamente asi: no puede suscribirse,
    // pagador y receptor serian la misma cuenta. Convertirlo en hallazgo
    // haria sonar el aviso cada hora para siempre.
    await crearTenant('DelDuenio', { subscriptionStatus: 'active', plan: 'pro' })

    const auditoria = await auditSubscriptions({ Tenant, client: null })

    expect(auditoria.balanced).toBe(true)
    expect(auditoria.findings).toHaveLength(0)
  })

  test('un comercio en prueba no cuenta: todavía no tiene por qué pagar', async () => {
    await crearTenant('EnPruebaAun', { subscriptionStatus: 'trialing', plan: 'starter' })

    const auditoria = await auditSubscriptions({ Tenant, client: null })

    expect(auditoria.withoutProvider).toHaveLength(0)
  })
})

// Activo lo pone la autorización; el cobro llega en otro aviso. Sin un cobro verificado
// (importe + fecha) tiene la parte de la prueba y no el cupo entero: se informa para que
// alguien mire al que siga así, pero no es un descuadre.
describe('auditoría de suscripciones · los activos sin un cobro verificado se ven', () => {
  const autorizada = { get: async () => ({ status: 'authorized' }) }

  afterEach(() => {
    delete process.env.AI_BILLING_EXEMPT_TENANT_IDS
  })

  test('se informan sin contar como descuadre', async () => {
    const sinCobro = await crearTenant('SinCobro', {
      subscriptionStatus: 'active',
      plan: 'starter',
      integrations: {
        subscriptionMercadoPago: { subscriptionId: 'pre-sin-cobro', lastPaymentAt: new Date() },
      },
    })
    await crearTenant('ConCobro', {
      subscriptionStatus: 'active',
      plan: 'starter',
      integrations: {
        subscriptionMercadoPago: {
          subscriptionId: 'pre-con-cobro',
          lastPaymentAmountArs: 20000,
          lastPaymentAmountAt: new Date(),
        },
      },
    })

    const auditoria = await auditSubscriptions({ Tenant, client: autorizada })

    expect(auditoria.withoutVerifiedCharge).toEqual([
      {
        tenantId: String(sinCobro._id),
        slug: sinCobro.slug,
        plan: 'starter',
        subscriptionId: 'pre-sin-cobro',
        chargeFromAnotherSubscription: false,
      },
    ])
    expect(auditoria.balanced).toBe(true)
  })

  // Medido el 09/12/2026: un comercio bajó de plan y pagó, el aviso del cobro llegó sin
  // decir de qué suscripción era, y el margen siguió con el importe del plan anterior.
  test('quien cambió de plan y solo tiene el cobro del plan anterior se informa', async () => {
    const cambio = await crearTenant('CambioDePlan', {
      subscriptionStatus: 'active',
      plan: 'starter',
      integrations: {
        subscriptionMercadoPago: {
          subscriptionId: 'pre-nueva',
          subscribedAt: new Date('2026-12-09T08:42:09.000Z'),
          lastPaymentAmountArs: 40000,
          lastPaymentAmountAt: new Date('2026-12-01T10:00:00.000Z'),
          lastPaymentSubscriptionId: 'pre-vieja',
        },
      },
    })
    await crearTenant('CobroDeLaSuya', {
      subscriptionStatus: 'active',
      plan: 'starter',
      integrations: {
        subscriptionMercadoPago: {
          subscriptionId: 'pre-suya',
          subscribedAt: new Date('2026-12-01T10:00:00.000Z'),
          lastPaymentAmountArs: 20000,
          lastPaymentAmountAt: new Date('2026-12-01T09:59:59.000Z'),
          lastPaymentSubscriptionId: 'pre-suya',
        },
      },
    })

    const auditoria = await auditSubscriptions({ Tenant, client: autorizada })

    expect(auditoria.withoutVerifiedCharge).toEqual([
      {
        tenantId: String(cambio._id),
        slug: cambio.slug,
        plan: 'starter',
        subscriptionId: 'pre-nueva',
        chargeFromAnotherSubscription: true,
      },
    ])
    expect(auditoria.balanced).toBe(true)
  })

  test('un cobro guardado sin su suscripción es de otra si es de antes del alta', async () => {
    const guardado = (nombre, cobradoEl) =>
      crearTenant(nombre, {
        subscriptionStatus: 'active',
        plan: 'starter',
        integrations: {
          subscriptionMercadoPago: {
            subscriptionId: `pre-${nombre}`,
            subscribedAt: new Date('2026-12-09T08:42:09.000Z'),
            lastPaymentAmountArs: 20000,
            lastPaymentAmountAt: new Date(cobradoEl),
          },
        },
      })
    const anterior = await guardado('Anterior', '2026-12-01T10:00:00.000Z')
    await guardado('Posterior', '2026-12-09T08:42:10.000Z')

    const auditoria = await auditSubscriptions({ Tenant, client: autorizada })

    expect(auditoria.withoutVerifiedCharge.map(t => t.tenantId)).toEqual([String(anterior._id)])
  })

  test('una cuenta exenta de cobro no se informa', async () => {
    const interna = await crearTenant('Interna', {
      subscriptionStatus: 'active',
      plan: 'pro',
      integrations: { subscriptionMercadoPago: { subscriptionId: 'pre-interna' } },
    })
    process.env.AI_BILLING_EXEMPT_TENANT_IDS = String(interna._id)

    const auditoria = await auditSubscriptions({ Tenant, client: autorizada })

    expect(auditoria.withoutVerifiedCharge).toHaveLength(0)
  })
})

// EL COBRO CUYO AVISO SE PERDIÓ
//
// Medido el 09/12/2026: el primer cobro de un comercio se aprobó en Mercado Pago y
// el aviso llegó antes de que se pudiera leer. Se cerró como «sin tenant» y nadie lo
// volvió a mandar: el comercio quedó «sin cobro confirmado», con la parte de la prueba
// del cupo, aunque había pagado. La auditoría lo busca y lo registra.
describe('auditoría de suscripciones · el cobro cuyo aviso se perdió se recupera', () => {
  let recoverLastVerifiedCharge
  let recoverLostCharges

  beforeAll(async () => {
    ;({ recoverLastVerifiedCharge, recoverLostCharges } =
      await import('../services/subscriptionPaymentService.js'))
  })

  // Lo que devuelve /authorized_payments/search, con los campos que se leen.
  const cobro = ({ id, pre = 'pre-perdido', estado = 'approved', importe = 15, debito }) => ({
    id,
    preapproval_id: pre,
    status: 'processed',
    transaction_amount: importe,
    currency_id: 'ARS',
    debit_date: debito,
    payment: { id: id * 10, status: estado },
  })

  const buscador = resultados => ({ search: jest.fn(async () => ({ results: resultados })) })

  const suscripto = (nombre, guardado = {}) =>
    crearTenant(nombre, {
      subscriptionStatus: 'active',
      plan: 'starter',
      integrations: { subscriptionMercadoPago: { subscriptionId: 'pre-perdido', ...guardado } },
    })

  const guardado = async tenant =>
    (await Tenant.findById(tenant._id).lean()).integrations.subscriptionMercadoPago

  test('registra el último cobro aprobado, con su importe, su fecha y su pago', async () => {
    const tenant = await suscripto('Perdido')
    const client = buscador([
      cobro({ id: 1, importe: 15, debito: '2026-11-09T04:48:06.000Z' }),
      cobro({ id: 2, importe: 50000, debito: '2026-12-09T04:48:06.000Z' }),
      // Más nuevo, pero rechazado: no es un cobro.
      cobro({ id: 3, estado: 'rejected', importe: 50000, debito: '2026-12-10T04:48:06.000Z' }),
    ])

    const r = await recoverLastVerifiedCharge({
      Tenant,
      tenantId: tenant._id,
      subscriptionId: 'pre-perdido',
      client,
    })

    expect(client.search).toHaveBeenCalledWith({ options: { preapproval_id: 'pre-perdido' } })
    expect(r).toEqual({
      amountArs: 50000,
      chargedAt: new Date('2026-12-09T04:48:06.000Z'),
      paymentId: '20',
    })
    const s = await guardado(tenant)
    expect(s.lastPaymentAmountArs).toBe(50000)
    expect(s.lastPaymentAmountAt).toEqual(new Date('2026-12-09T04:48:06.000Z'))
    expect(s.lastPaymentId).toBe('20')
  })

  test('no pisa un cobro registrado más nuevo', async () => {
    const tenant = await suscripto('YaTiene', {
      lastPaymentAmountArs: 50000,
      lastPaymentAmountAt: new Date('2027-01-09T04:48:06.000Z'),
      lastPaymentId: '99',
    })

    const r = await recoverLastVerifiedCharge({
      Tenant,
      tenantId: tenant._id,
      subscriptionId: 'pre-perdido',
      client: buscador([cobro({ id: 2, debito: '2026-12-09T04:48:06.000Z' })]),
    })

    expect(r).toBeNull()
    expect((await guardado(tenant)).lastPaymentId).toBe('99')
  })

  test('después de un cambio de plan registra el cobro nuevo sobre el del plan anterior', async () => {
    const tenant = await suscripto('BajoDePlan', {
      lastPaymentAmountArs: 40000,
      lastPaymentAmountAt: new Date('2026-12-01T10:00:00.000Z'),
      lastPaymentSubscriptionId: 'pre-vieja',
    })

    const r = await recoverLastVerifiedCharge({
      Tenant,
      tenantId: tenant._id,
      subscriptionId: 'pre-perdido',
      client: buscador([cobro({ id: 8, importe: 400, debito: '2026-12-09T08:42:05.000Z' })]),
    })

    expect(r).toEqual({
      amountArs: 400,
      chargedAt: new Date('2026-12-09T08:42:05.000Z'),
      paymentId: '80',
    })
    const s = await guardado(tenant)
    expect(s.lastPaymentAmountArs).toBe(400)
    expect(s.lastPaymentSubscriptionId).toBe('pre-perdido')
  })

  test('un cobro ya registrado sin su suscripción queda anotado como de ella', async () => {
    // Se guardó antes de anotar la suscripción del cobro. Sin anotarla, la auditoría lo
    // buscaría en cada pasada.
    const tenant = await suscripto('YaEstaba', {
      lastPaymentAmountArs: 15,
      lastPaymentAmountAt: new Date('2026-12-09T04:48:06.000Z'),
      lastPaymentId: '90',
    })

    const r = await recoverLastVerifiedCharge({
      Tenant,
      tenantId: tenant._id,
      subscriptionId: 'pre-perdido',
      client: buscador([cobro({ id: 9, debito: '2026-12-09T04:48:06.000Z' })]),
    })

    expect(r).toBeNull()
    const s = await guardado(tenant)
    expect(s.lastPaymentId).toBe('90')
    expect(s.lastPaymentSubscriptionId).toBe('pre-perdido')
  })

  test('un cobro más nuevo de la suscripción anterior no se anota como de la actual', async () => {
    // La anterior puede cobrar una vez más mientras se da de baja. Anotar ese cobro como
    // de la actual haría que la auditoría dejara de buscar el de verdad.
    const tenant = await suscripto('CobroTardio', {
      lastPaymentAmountArs: 40000,
      lastPaymentAmountAt: new Date('2026-12-10T10:00:00.000Z'),
      lastPaymentId: '555',
      lastPaymentSubscriptionId: 'pre-vieja',
    })

    const r = await recoverLastVerifiedCharge({
      Tenant,
      tenantId: tenant._id,
      subscriptionId: 'pre-perdido',
      client: buscador([cobro({ id: 9, importe: 400, debito: '2026-12-09T08:42:05.000Z' })]),
    })

    expect(r).toBeNull()
    const s = await guardado(tenant)
    expect(s.lastPaymentSubscriptionId).toBe('pre-vieja')
    expect(s.lastPaymentAmountArs).toBe(40000)
  })

  test('no toma cobros de otra suscripción', async () => {
    // Si la búsqueda ignorara el filtro, traería cobros de otros comercios.
    const tenant = await suscripto('Ajeno')

    const r = await recoverLastVerifiedCharge({
      Tenant,
      tenantId: tenant._id,
      subscriptionId: 'pre-perdido',
      client: buscador([cobro({ id: 4, pre: 'pre-de-otro', debito: '2026-12-09T04:48:06.000Z' })]),
    })

    expect(r).toBeNull()
    expect((await guardado(tenant)).lastPaymentAmountArs ?? null).toBeNull()
  })

  test('si el comercio ya tiene otra suscripción, el cobro de la vieja no se registra', async () => {
    const tenant = await crearTenant('Cambio', {
      subscriptionStatus: 'active',
      plan: 'starter',
      integrations: { subscriptionMercadoPago: { subscriptionId: 'pre-nueva' } },
    })

    const r = await recoverLastVerifiedCharge({
      Tenant,
      tenantId: tenant._id,
      subscriptionId: 'pre-perdido',
      client: buscador([cobro({ id: 5, debito: '2026-12-09T04:48:06.000Z' })]),
    })

    expect(r).toBeNull()
    expect((await guardado(tenant)).lastPaymentAmountArs ?? null).toBeNull()
  })

  test('un comercio que falla no frena a los demás, y no se cuenta como recuperado', async () => {
    const roto = await suscripto('Roto')
    const sano = await crearTenant('Sano', {
      subscriptionStatus: 'active',
      plan: 'starter',
      integrations: { subscriptionMercadoPago: { subscriptionId: 'pre-sano' } },
    })
    const client = {
      search: jest.fn(async ({ options }) => {
        if (options.preapproval_id === 'pre-perdido') throw new Error('Mercado Pago caído')
        return {
          results: [cobro({ id: 6, pre: 'pre-sano', debito: '2026-12-09T04:48:06.000Z' })],
        }
      }),
    }

    const recuperados = await recoverLostCharges({
      Tenant,
      client,
      tenants: [
        { tenantId: String(roto._id), slug: roto.slug, subscriptionId: 'pre-perdido' },
        { tenantId: String(sano._id), slug: sano.slug, subscriptionId: 'pre-sano' },
      ],
    })

    expect([...recuperados]).toEqual([String(sano._id)])
    expect((await guardado(sano)).lastPaymentAmountArs).toBe(15)
  })

  test('no cambia el estado ni el plan del comercio', async () => {
    const tenant = await suscripto('SoloAnota')

    await recoverLastVerifiedCharge({
      Tenant,
      tenantId: tenant._id,
      subscriptionId: 'pre-perdido',
      client: buscador([cobro({ id: 7, debito: '2026-12-09T04:48:06.000Z' })]),
    })

    const despues = await Tenant.findById(tenant._id).lean()
    expect(despues.subscriptionStatus).toBe('active')
    expect(despues.plan).toBe('starter')
  })
})

describe('la suscripción sigue a Mercado Pago', () => {
  const USUARIO = new mongoose.Types.ObjectId()

  beforeAll(() => {
    process.env.PLAN_PRICE_ARS_STARTER = '20000'
    process.env.PLAN_PRICE_ARS_PRO = '40000'
  })

  afterAll(() => {
    delete process.env.PLAN_PRICE_ARS_STARTER
    delete process.env.PLAN_PRICE_ARS_PRO
  })

  const respuesta = () => {
    const res = { statusCode: null, body: null }
    res.status = code => {
      res.statusCode = code
      return res
    }
    res.json = body => {
      res.body = body
      return res
    }
    return res
  }

  const pagar = async (tenant, plan = 'pro') => {
    const res = respuesta()

    await processSubscriptionPayment(
      {
        user: { _id: USUARIO, tenantId: tenant._id },
        tenantId: tenant._id,
        tenant: { _id: tenant._id },
        headers: {},
        body: { plan, token: 'token-tarjeta', payer: { email: 'duenio@comercio.com' } },
      },
      res,
    )

    return res
  }

  const aviso = async (id, type = 'subscription_preapproval') => {
    const res = respuesta()

    await handleSubscriptionWebhook(
      { headers: {}, originalUrl: '/webhook', query: {}, body: { type, data: { id } } },
      res,
    )

    return res
  }

  const conSuscripcion = (subscriptionStatus, datos = {}) =>
    crearTenant(`Comercio${Math.random().toString(16).slice(2, 8)}`, {
      subscriptionStatus,
      integrations: {
        subscriptionMercadoPago: { subscriptionId: 'pre-1', status: 'pending', ...datos },
      },
    })

  const estado = async tenant => Tenant.findById(tenant._id).lean()

  beforeEach(() => {
    Object.values(mp).forEach(fn => fn.mockReset())
  })

  afterEach(async () => {
    await mongoose.connection.collection('subscriptionwebhookevents').deleteMany({})
  })

  test('autorizar desde Mercado Pago aplica el plan y el email elegidos', async () => {
    const tenant = await crearTenant('Rodeo', { plan: 'starter', trialEndsAt: new Date() })

    mp.create
      .mockRejectedValueOnce(Object.assign(new Error('CC_VAL_433'), { status: 400 }))
      .mockResolvedValueOnce({ id: 'pre-1', status: 'pending', init_point: 'https://mp/pre-1' })

    const pago = await pagar(tenant)

    expect(pago.body.data.initPoint).toBe('https://mp/pre-1')
    expect((await estado(tenant)).plan).toBe('starter')

    mp.get.mockResolvedValueOnce({
      id: 'pre-1',
      status: 'authorized',
      next_payment_date: '2026-12-05T00:00:00.000Z',
    })
    await aviso('pre-1')

    const final = await estado(tenant)
    const guardada = final.integrations.subscriptionMercadoPago

    expect(final.plan).toBe('pro')
    expect(final.subscriptionStatus).toBe('active')
    expect(final.trialEndsAt).toBeNull()
    expect(guardada.status).toBe('authorized')
    expect(guardada.payerEmail).toBe('duenio@comercio.com')
    expect(guardada.nextBillingAt).toEqual(new Date('2026-12-05T00:00:00.000Z'))
  })

  // Es el segundo aviso con la misma clave: antes se descartaba como repetido.
  test('la baja de una suscripción ya autorizada se aplica', async () => {
    const tenant = await conSuscripcion('trialing', { planSelected: 'pro' })

    mp.get.mockResolvedValueOnce({ id: 'pre-1', status: 'authorized' })
    await aviso('pre-1')
    expect((await estado(tenant)).subscriptionStatus).toBe('active')

    mp.get.mockResolvedValueOnce({ id: 'pre-1', status: 'cancelled' })
    await aviso('pre-1')
    expect((await estado(tenant)).subscriptionStatus).toBe('cancelled')
  })

  test('una suscripción autorizada no le borra el pago pendiente al comercio', async () => {
    const pendienteDesde = new Date('2026-11-01T00:00:00.000Z')
    const tenant = await conSuscripcion('past_due', { status: 'authorized' })

    await Tenant.findByIdAndUpdate(tenant._id, { subscriptionPastDueAt: pendienteDesde })

    mp.get.mockResolvedValueOnce({
      id: 'pre-1',
      status: 'authorized',
      next_payment_date: '2026-12-05T00:00:00.000Z',
    })
    await aviso('pre-1')

    const final = await estado(tenant)

    expect(final.subscriptionStatus).toBe('past_due')
    expect(final.subscriptionPastDueAt).toEqual(pendienteDesde)
    expect(final.integrations.subscriptionMercadoPago.nextBillingAt).toEqual(
      new Date('2026-12-05T00:00:00.000Z'),
    )
  })

  test('cancelar un enlace que nunca se autorizó no le corta la prueba', async () => {
    const tenant = await conSuscripcion('trialing')

    mp.get.mockResolvedValueOnce({ id: 'pre-1', status: 'cancelled' })
    await aviso('pre-1')

    const final = await estado(tenant)

    expect(final.subscriptionStatus).toBe('trialing')
    expect(final.integrations.subscriptionMercadoPago.status).toBe('cancelled')
  })

  test('sin poder consultar la suscripción se pide el reintento', async () => {
    const tenant = await conSuscripcion('trialing', { planSelected: 'pro' })

    mp.get.mockRejectedValueOnce(new Error('sin conexión'))
    expect((await aviso('pre-1')).statusCode).toBe(500)

    mp.get.mockResolvedValueOnce({ id: 'pre-1', status: 'authorized' })
    expect((await aviso('pre-1')).statusCode).toBe(200)
    expect((await estado(tenant)).subscriptionStatus).toBe('active')
  })

  test('el aviso de otra suscripción no activa al comercio', async () => {
    const tenant = await conSuscripcion('trialing')

    mp.get.mockResolvedValueOnce({ id: 'pre-vieja', status: 'authorized' })
    await aviso('pre-vieja')

    expect((await estado(tenant)).subscriptionStatus).toBe('trialing')
  })

  test('de dos retomas de un evento abandonado solo una lo aplica', async () => {
    const tenant = await conSuscripcion('trialing', { planSelected: 'pro' })
    const eventos = mongoose.connection.collection('subscriptionwebhookevents')

    await eventos.insertOne({
      provider: 'mercadopago',
      eventId: 'subscription_preapproval:pre-1',
      eventType: 'subscription_preapproval',
      subscriptionId: 'pre-1',
      status: 'processing',
      createdAt: new Date(),
      updatedAt: new Date(Date.now() - 11 * 60 * 1000),
    })

    mp.get.mockResolvedValue({ id: 'pre-1', status: 'authorized' })

    await Promise.all([aviso('pre-1'), aviso('pre-1')])

    expect(mp.get).toHaveBeenCalledTimes(1)
    expect((await estado(tenant)).subscriptionStatus).toBe('active')
  })

  // Entre leer al comercio y activarlo, otro proceso pudo haberlo cambiado.
  test('no se activa con una suscripción que dejó de ser la del comercio', async () => {
    const leido = await conSuscripcion('trialing', { planSelected: 'pro' })

    await Tenant.findByIdAndUpdate(leido._id, {
      'integrations.subscriptionMercadoPago.subscriptionId': 'pre-2',
    })

    await activateAuthorizedSubscription(leido, { id: 'pre-1', status: 'authorized' })

    expect((await estado(leido)).subscriptionStatus).toBe('trialing')
  })

  test('activar a un comercio que ya se activó no le cambia nada', async () => {
    const leido = await conSuscripcion('trialing', { planSelected: 'pro' })

    await Tenant.findByIdAndUpdate(leido._id, { subscriptionStatus: 'past_due' })

    await activateAuthorizedSubscription(leido, { id: 'pre-1', status: 'authorized' })

    expect((await estado(leido)).subscriptionStatus).toBe('past_due')
  })

  describe('el alta', () => {
    test.each([
      ['active', 'starter', 'starter'],
      ['past_due', 'starter', 'starter'],
      ['active', 'pro', 'pro'],
    ])(
      'con una suscripción %s en %s, pagar %s no crea otra en Mercado Pago',
      async (estadoActual, planActual, planPedido) => {
        const tenant = await conSuscripcion(estadoActual, { status: 'authorized' })
        await Tenant.findByIdAndUpdate(tenant._id, { plan: planActual })

        const res = await pagar(tenant, planPedido)

        expect(res.statusCode).toBe(409)
        expect(res.body.data.code).toBe('ALREADY_SUBSCRIBED')
        expect(mp.create).not.toHaveBeenCalled()
      },
    )

    describe('cambiar de plan se cobra en el momento', () => {
      const COBRO_ANTERIOR = new Date('2026-12-01T12:00:00.000Z')

      const enStarter = async (estadoActual = 'active') => {
        const tenant = await conSuscripcion(estadoActual, {
          status: 'authorized',
          planSelected: 'starter',
          amountArs: 20000,
          lastPaymentAmountArs: 20000,
          lastPaymentAmountAt: COBRO_ANTERIOR,
          lastPaymentId: 'pago-viejo',
        })
        await Tenant.findByIdAndUpdate(tenant._id, { plan: 'starter' })
        return tenant
      }

      const pendientes = async tenant =>
        (await estado(tenant)).integrations.subscriptionMercadoPago.toCancelSubscriptionIds

      test('con el cobro aprobado pasa al plan nuevo y da de baja la suscripción anterior', async () => {
        // ESTA ES LA PROPIEDAD. Subir cambiaba el plan sin cobrar nada hasta la
        // renovación; ahora el plan nuevo se paga entero en el acto.
        const tenant = await enStarter()

        mp.create.mockResolvedValueOnce({
          id: 'pre-2',
          status: 'authorized',
          auto_recurring: { transaction_amount: 40000, currency_id: 'ARS' },
          next_payment_date: '2027-01-09T12:00:00.000Z',
        })

        const res = await pagar(tenant, 'pro')

        expect(res.statusCode).toBe(200)
        expect(res.body.data).toMatchObject({ plan: 'pro', planChanged: true })
        // La anterior no se consulta: se sabe que está cobrando.
        expect(mp.get).not.toHaveBeenCalled()
        expect(mp.update).toHaveBeenCalledWith({ id: 'pre-1', body: { status: 'cancelled' } })

        const despues = await estado(tenant)
        expect(despues.plan).toBe('pro')
        expect(despues.subscriptionStatus).toBe('active')
        expect(despues.integrations.subscriptionMercadoPago).toMatchObject({
          subscriptionId: 'pre-2',
          planSelected: 'pro',
          amountArs: 40000,
          // El cobro del plan anterior queda hasta que llegue el aviso del nuevo: el cupo
          // y el margen no pierden lo que ya pagó.
          lastPaymentAmountArs: 20000,
          lastPaymentAmountAt: COBRO_ANTERIOR,
        })
        expect(despues.integrations.subscriptionMercadoPago.nextBillingAt).toEqual(
          new Date('2027-01-09T12:00:00.000Z'),
        )
        // Con la baja confirmada no queda nada pendiente.
        expect(await pendientes(tenant)).toEqual([])
      })

      test('un reembolso del cobro del plan anterior ya no encuentra al comercio', async () => {
        // El aviso de un reembolso sin suscripción busca al comercio por lastPaymentId.
        // Si quedaba el cobro viejo, revertirlo ponía en mora la suscripción nueva.
        const tenant = await enStarter()

        mp.create.mockResolvedValueOnce({ id: 'pre-2', status: 'authorized' })
        await pagar(tenant, 'pro')

        expect(
          await Tenant.findOne({
            'integrations.subscriptionMercadoPago.lastPaymentId': 'pago-viejo',
          }),
        ).toBeNull()
        // El importe del cobro viejo sigue: lo usan el cupo y el margen.
        expect((await estado(tenant)).integrations.subscriptionMercadoPago).toMatchObject({
          lastPaymentId: null,
          lastPaymentAmountArs: 20000,
        })
      })

      test('si la baja de la anterior falla, queda anotada y la auditoría la reintenta', async () => {
        // ESTA ES LA PROPIEDAD. Antes solo quedaba un log: la vieja seguía cobrando
        // junto a la nueva hasta que alguien la diera de baja a mano.
        const tenant = await enStarter()

        mp.create.mockResolvedValueOnce({ id: 'pre-2', status: 'authorized' })
        mp.update.mockRejectedValueOnce(new Error('sin conexión'))

        expect((await pagar(tenant, 'pro')).statusCode).toBe(200)
        expect(await pendientes(tenant)).toEqual(['pre-1'])

        const client = {
          get: jest.fn().mockResolvedValue({ id: 'pre-1', status: 'authorized' }),
          update: jest.fn().mockResolvedValue({}),
        }
        const resultado = await cancelOrphanSubscriptions({ Tenant, client })

        expect(client.update).toHaveBeenCalledWith({ id: 'pre-1', body: { status: 'cancelled' } })
        expect(resultado.cancelled).toEqual([
          { tenantId: String(tenant._id), subscriptionId: 'pre-1' },
        ])
        expect(await pendientes(tenant)).toEqual([])
        expect((await estado(tenant)).integrations.subscriptionMercadoPago.subscriptionId).toBe(
          'pre-2',
        )
      })

      test('si Mercado Pago sigue sin aceptar la baja, queda para la próxima pasada', async () => {
        const tenant = await enStarter()
        await Tenant.findByIdAndUpdate(tenant._id, {
          'integrations.subscriptionMercadoPago.toCancelSubscriptionIds': ['pre-viejo'],
        })

        const client = {
          get: jest.fn().mockResolvedValue({ id: 'pre-viejo', status: 'authorized' }),
          update: jest.fn().mockRejectedValue(new Error('sin conexión')),
        }
        const resultado = await cancelOrphanSubscriptions({ Tenant, client })

        expect(resultado.failed).toHaveLength(1)
        expect(await pendientes(tenant)).toEqual(['pre-viejo'])
      })

      test('la auditoría nunca cancela la vigente ni vuelve a cancelar una cancelada', async () => {
        const tenant = await enStarter()
        await Tenant.findByIdAndUpdate(tenant._id, {
          // pre-1 es la vigente del comercio.
          'integrations.subscriptionMercadoPago.toCancelSubscriptionIds': ['pre-1', 'pre-vieja'],
        })

        const client = {
          get: jest.fn().mockResolvedValue({ id: 'pre-vieja', status: 'cancelled' }),
          update: jest.fn(),
        }
        await cancelOrphanSubscriptions({ Tenant, client })

        expect(client.get).toHaveBeenCalledTimes(1)
        expect(client.get).toHaveBeenCalledWith({ id: 'pre-vieja' })
        expect(client.update).not.toHaveBeenCalled()
        expect(await pendientes(tenant)).toEqual([])
      })

      test('bajar de plan también se cobra en el momento y da de baja la anterior', async () => {
        // Bajar quedaba pendiente hasta la renovación; ahora el plan elegido se paga
        // entero en el acto, igual que al subir.
        const tenant = await enStarter()
        await Tenant.findByIdAndUpdate(tenant._id, {
          plan: 'pro',
          // Una baja pedida con el sistema anterior era de la suscripción reemplazada.
          'integrations.subscriptionMercadoPago.pendingPlan': 'starter',
        })

        mp.create.mockResolvedValueOnce({
          id: 'pre-2',
          status: 'authorized',
          auto_recurring: { transaction_amount: 20000, currency_id: 'ARS' },
        })

        const res = await pagar(tenant, 'starter')

        expect(res.statusCode).toBe(200)
        expect(res.body.data).toMatchObject({ plan: 'starter', planChanged: true })
        expect(mp.update).toHaveBeenCalledWith({ id: 'pre-1', body: { status: 'cancelled' } })

        const despues = await estado(tenant)
        expect(despues.plan).toBe('starter')
        expect(despues.integrations.subscriptionMercadoPago).toMatchObject({
          subscriptionId: 'pre-2',
          planSelected: 'starter',
          amountArs: 20000,
        })
        expect(despues.integrations.subscriptionMercadoPago.pendingPlan).toBeFalsy()
      })

      test('una subida con el pago pendiente también se cobra en el momento', async () => {
        const tenant = await enStarter('past_due')

        mp.create.mockResolvedValueOnce({ id: 'pre-2', status: 'authorized' })

        expect((await pagar(tenant, 'pro')).statusCode).toBe(200)

        const despues = await estado(tenant)
        expect(despues.plan).toBe('pro')
        expect(despues.subscriptionStatus).toBe('active')
      })

      test('con la tarjeta rechazada sigue en su plan y no se ofrece un enlace', async () => {
        // Un enlace pendiente que se autorice después sería una segunda suscripción
        // cobrando junto a la que ya tiene.
        const tenant = await enStarter()

        mp.create.mockRejectedValueOnce(Object.assign(new Error('CC_VAL_433'), { status: 400 }))

        const res = await pagar(tenant, 'pro')

        expect(res.body.success).toBe(false)
        expect(res.body.data.initPoint).toBeNull()
        expect(mp.create).toHaveBeenCalledTimes(1)
        expect(mp.update).not.toHaveBeenCalled()

        const despues = await estado(tenant)
        expect(despues.plan).toBe('starter')
        expect(despues.integrations.subscriptionMercadoPago.subscriptionId).toBe('pre-1')
      })

      test('si Mercado Pago no la aprueba en el acto, se da de baja y sigue en su plan', async () => {
        const tenant = await enStarter()

        mp.create.mockResolvedValueOnce({ id: 'pre-2', status: 'pending' })

        const res = await pagar(tenant, 'pro')

        expect(res.statusCode).toBe(402)
        expect(res.body.data.code).toBe('PLAN_CHANGE_NOT_CHARGED')
        expect(mp.update).toHaveBeenCalledWith({ id: 'pre-2', body: { status: 'cancelled' } })
        expect(mp.update).not.toHaveBeenCalledWith({ id: 'pre-1', body: { status: 'cancelled' } })

        const despues = await estado(tenant)
        expect(despues.plan).toBe('starter')
        expect(despues.integrations.subscriptionMercadoPago.subscriptionId).toBe('pre-1')
        expect(await pendientes(tenant)).toEqual([])
      })

      test('si la nueva sin aprobar no se puede dar de baja, queda anotada', async () => {
        // Si Mercado Pago la aprobara después, cobraría junto a la que ya tiene.
        const tenant = await enStarter()

        mp.create.mockResolvedValueOnce({ id: 'pre-2', status: 'pending' })
        mp.update.mockRejectedValueOnce(new Error('sin conexión'))

        expect((await pagar(tenant, 'pro')).statusCode).toBe(402)
        expect(await pendientes(tenant)).toEqual(['pre-2'])
        expect((await estado(tenant)).integrations.subscriptionMercadoPago.subscriptionId).toBe(
          'pre-1',
        )
      })
    })

    test('un doble clic crea una sola suscripción', async () => {
      const tenant = await crearTenant('DobleClic')

      mp.create.mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 50))
        return { id: 'pre-nueva', status: 'authorized' }
      })

      const respuestas = await Promise.all([pagar(tenant), pagar(tenant)])

      expect(respuestas.map(r => r.statusCode).sort()).toEqual([200, 409])
      expect(mp.create).toHaveBeenCalledTimes(1)
    })

    test('se puede volver a intentar después de un alta terminada', async () => {
      const tenant = await crearTenant('Reintento')

      mp.create.mockResolvedValueOnce({ id: 'pre-1', status: 'cancelled' })
      await pagar(tenant)

      mp.create.mockResolvedValueOnce({ id: 'pre-2', status: 'authorized' })
      expect((await pagar(tenant)).statusCode).toBe(200)
    })

    test('una baja permite volver a suscribirse', async () => {
      const tenant = await conSuscripcion('cancelled', { status: 'cancelled' })

      mp.create.mockResolvedValueOnce({ id: 'pre-2', status: 'authorized' })

      expect((await pagar(tenant)).statusCode).toBe(200)
      expect(mp.get).not.toHaveBeenCalled()
      expect(mp.update).not.toHaveBeenCalled()
    })

    test.each([
      ['authorized', 200],
      ['pending', 202],
    ])(
      'un alta %s conserva las bajas que la auditoría tiene que reintentar',
      async (estadoMp, codigo) => {
        // El alta reemplaza el estado entero. Sin conservarlas, la suscripción que no se
        // pudo dar de baja quedaba fuera de la lista y seguía cobrando.
        const tenant = await conSuscripcion('trialing', { toCancelSubscriptionIds: ['pre-viejo'] })

        mp.get.mockResolvedValueOnce({ id: 'pre-1', status: 'pending' })
        mp.create.mockResolvedValueOnce({ id: 'pre-2', status: estadoMp })

        expect((await pagar(tenant)).statusCode).toBe(codigo)

        const guardada = (await estado(tenant)).integrations.subscriptionMercadoPago
        expect(guardada.subscriptionId).toBe('pre-2')
        expect(guardada.toCancelSubscriptionIds).toEqual(['pre-viejo'])
      },
    )

    test('el enlace pendiente anterior se da de baja al pagar', async () => {
      const tenant = await conSuscripcion('trialing')

      mp.get.mockResolvedValueOnce({ id: 'pre-1', status: 'pending' })
      mp.create.mockResolvedValueOnce({ id: 'pre-2', status: 'authorized' })

      await pagar(tenant)

      expect(mp.update).toHaveBeenCalledWith({ id: 'pre-1', body: { status: 'cancelled' } })
      expect((await estado(tenant)).integrations.subscriptionMercadoPago.subscriptionId).toBe(
        'pre-2',
      )
    })

    test('otro rechazo reemplaza el enlace pendiente en vez de acumularlo', async () => {
      const tenant = await conSuscripcion('trialing')

      mp.get.mockResolvedValueOnce({ id: 'pre-1', status: 'pending' })
      mp.create
        .mockRejectedValueOnce(Object.assign(new Error('CC_VAL_433'), { status: 400 }))
        .mockResolvedValueOnce({ id: 'pre-2', status: 'pending', init_point: 'https://mp/pre-2' })

      await pagar(tenant)

      expect(mp.update).toHaveBeenCalledWith({ id: 'pre-1', body: { status: 'cancelled' } })
    })

    test('si no se puede dar de baja el enlace anterior, el alta igual sale bien', async () => {
      const tenant = await conSuscripcion('trialing')

      mp.get.mockResolvedValueOnce({ id: 'pre-1', status: 'pending' })
      mp.create.mockResolvedValueOnce({ id: 'pre-2', status: 'authorized' })
      mp.update.mockRejectedValueOnce(new Error('sin conexión'))

      expect((await pagar(tenant)).statusCode).toBe(200)
    })

    // Autorizó el enlace, el aviso todavía no llegó y volvió a pagar con tarjeta.
    test('un enlace ya autorizado activa al comercio y no cobra de nuevo', async () => {
      const tenant = await conSuscripcion('trialing', { planSelected: 'pro' })

      mp.get.mockResolvedValueOnce({ id: 'pre-1', status: 'authorized' })

      const res = await pagar(tenant)

      expect(res.statusCode).toBe(409)
      expect(mp.create).not.toHaveBeenCalled()
      expect((await estado(tenant)).subscriptionStatus).toBe('active')
    })

    test('sin saber cómo quedó el enlace anterior no se cobra', async () => {
      const tenant = await conSuscripcion('trialing')

      mp.get.mockRejectedValueOnce(new Error('sin conexión'))

      expect((await pagar(tenant)).statusCode).toBe(503)
      expect(mp.create).not.toHaveBeenCalled()
    })
  })
})

// Un cobro aprobado que se deshace.
//
// Contra base real porque lo que se prueba son los filtros: el mismo cobro llega por
// tres avisos, y lo que evita aplicarlo tres veces es la escritura, no un `if`.
describe('un cobro aprobado se revierte', () => {
  const HOY = '2026-11-01T12:00:00.000Z'
  const fetchOriginal = global.fetch
  let cobro

  const respuesta = () => ({
    statusCode: 0,
    status(code) {
      this.statusCode = code
      return this
    },
    json() {
      return this
    },
  })

  const aviso = async (type, data) => {
    const res = respuesta()

    await handleSubscriptionWebhook(
      { headers: {}, originalUrl: '/webhook', query: {}, body: { type, data } },
      res,
    )

    return res
  }

  const avisoDePago = id => aviso('payment', { id: String(id) })

  // Las formas reales: el id del contracargo no entra en un entero exacto y el del
  // cobro llega como número.
  const avisoDeContracargo = paymentId =>
    aviso('topic_chargebacks_wh', { id: 233000061680860000, payment_id: paymentId })

  const comercio = (subscriptionStatus = 'active', datos = {}, extra = {}) =>
    crearTenant(`Comercio${Math.random().toString(16).slice(2, 8)}`, {
      subscriptionStatus,
      plan: 'pro',
      ...extra,
      integrations: {
        subscriptionMercadoPago: {
          subscriptionId: 'pre-1',
          status: 'authorized',
          lastPaymentAt: new Date(HOY),
          ...datos,
        },
      },
    })

  const pago = (status, status_detail = status, extra = {}) => ({
    id: 555,
    status,
    status_detail,
    date_approved: HOY,
    point_of_interaction: { transaction_data: { subscription_id: 'pre-1' } },
    ...extra,
  })

  const leer = tenant => Tenant.findById(tenant._id).lean()
  const mercadoPago = async tenant => (await leer(tenant)).integrations.subscriptionMercadoPago

  beforeEach(() => {
    Object.values(mp).forEach(fn => fn.mockReset())
    cobro = null
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => cobro }))
  })

  afterEach(async () => {
    global.fetch = fetchOriginal
    await mongoose.connection.collection('subscriptionwebhookevents').deleteMany({})
  })

  test('un reembolso del período actual deja al comercio con el pago pendiente', async () => {
    // ESTA ES LA PROPIEDAD. Caía en "estado no terminal": seguía activo sin haber pagado.
    const tenant = await comercio()
    cobro = pago('refunded')

    await avisoDePago(555)

    const final = await leer(tenant)

    expect(final.subscriptionStatus).toBe('past_due')
    expect(final.subscriptionPastDueAt).toBeInstanceOf(Date)
    expect(final.plan).toBe('pro')
    expect(final.integrations.subscriptionMercadoPago).toMatchObject({
      reversedPaymentId: '555',
      reversalReason: 'refunded',
    })
  })

  test('un contracargo también, y se busca por el cobro y no por su propio id', async () => {
    const tenant = await comercio()
    cobro = pago('charged_back', 'in_process')

    const res = await avisoDeContracargo(81968653106)

    expect(res.statusCode).toBe(200)
    expect(global.fetch.mock.calls[0][0]).toMatch(/\/v1\/payments\/81968653106$/)
    expect((await leer(tenant)).subscriptionStatus).toBe('past_due')
    expect((await mercadoPago(tenant)).reversalReason).toBe('charged_back')
  })

  test('el cobro llega por tres avisos y se aplica una sola vez', async () => {
    const tenant = await comercio()
    cobro = pago('charged_back', 'in_process')

    await avisoDePago(555)
    const primero = await mercadoPago(tenant)
    const desde = (await leer(tenant)).subscriptionPastDueAt

    await avisoDeContracargo(555)

    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ preapproval_id: 'pre-1', payment: pago('charged_back', 'settled') }),
    }))
    await aviso('subscription_authorized_payment', { id: '7032067277' })

    expect((await mercadoPago(tenant)).reversedAt).toEqual(primero.reversedAt)
    expect((await leer(tenant)).subscriptionPastDueAt).toEqual(desde)
  })

  test('revertir un cobro de un ciclo ya pagado no le corta nada', async () => {
    const tenant = await comercio()
    cobro = pago('refunded', 'refunded', { date_approved: '2026-09-01T12:00:00.000Z' })

    await avisoDePago(555)

    expect((await leer(tenant)).subscriptionStatus).toBe('active')
    expect((await mercadoPago(tenant)).reversedPaymentId).toBeNull()
  })

  test('el pago anidado no trae fecha: se consulta antes de decidir', async () => {
    const tenant = await comercio()

    global.fetch = jest.fn(async url => ({
      ok: true,
      status: 200,
      json: async () =>
        String(url).includes('/authorized_payments/')
          ? { preapproval_id: 'pre-1', payment: { id: 555, status: 'refunded' } }
          : pago('refunded', 'refunded', { date_approved: '2026-09-01T12:00:00.000Z' }),
    }))

    await aviso('subscription_authorized_payment', { id: '7032067277' })

    expect(global.fetch.mock.calls[1][0]).toMatch(/\/v1\/payments\/555$/)
    expect((await leer(tenant)).subscriptionStatus).toBe('active')
  })

  test.each(['cancelled', 'trialing', 'expired'])(
    'sin un cobro en curso no se hace nada: %s',
    async subscriptionStatus => {
      const tenant = await comercio(subscriptionStatus)
      cobro = pago('refunded')

      await avisoDePago(555)

      expect((await leer(tenant)).subscriptionStatus).toBe(subscriptionStatus)
      // Pasar por suscripcionVigente activaba a quien estuviera autorizado en MP.
      expect(mp.get).not.toHaveBeenCalled()
    },
  )

  test('un reembolso parcial no deja el período sin pagar', async () => {
    const tenant = await comercio()
    cobro = pago('approved', 'partially_refunded')

    await avisoDePago(555)

    expect((await leer(tenant)).subscriptionStatus).toBe('active')
    expect((await mercadoPago(tenant)).reversedPaymentId).toBeNull()
  })

  test('un contracargo sobre un cobro aún aprobado no cuenta como cobro nuevo', async () => {
    const tenant = await comercio()
    cobro = pago('approved', 'accredited')

    await avisoDeContracargo(555)

    expect((await mercadoPago(tenant)).lastPaymentAt).toEqual(new Date(HOY))
    expect((await leer(tenant)).subscriptionStatus).toBe('active')
  })

  test('el contracargo resuelto a favor del vendedor deshace la mora', async () => {
    const tenant = await comercio()

    cobro = pago('charged_back', 'in_process')
    await avisoDeContracargo(555)
    expect((await leer(tenant)).subscriptionStatus).toBe('past_due')

    // Mismo estado y misma clave: lo único que cambia es el detalle.
    cobro = pago('charged_back', 'reimbursed')
    await avisoDeContracargo(555)

    const final = await leer(tenant)

    expect(final.subscriptionStatus).toBe('active')
    expect(final.subscriptionPastDueAt).toBeNull()
    expect(final.integrations.subscriptionMercadoPago.reversalReason).toBeNull()
  })

  test('la resolución de otro cobro no le borra la mora', async () => {
    const tenant = await comercio()

    cobro = pago('charged_back', 'in_process')
    await avisoDeContracargo(555)

    cobro = pago('charged_back', 'reimbursed', { id: 999 })
    await avisoDeContracargo(999)

    expect((await leer(tenant)).subscriptionStatus).toBe('past_due')
  })

  test('esa resolución no le borra la mora a quien además tuvo un rechazo', async () => {
    const tenant = await comercio()

    cobro = pago('charged_back', 'in_process')
    await avisoDeContracargo(555)

    cobro = pago('rejected', 'cc_rejected_high_risk', { id: 556 })
    await avisoDePago(556)

    cobro = pago('charged_back', 'reimbursed')
    await avisoDeContracargo(555)

    expect((await leer(tenant)).subscriptionStatus).toBe('past_due')
  })

  test('el próximo cobro aprobado regulariza al comercio', async () => {
    const tenant = await comercio()

    cobro = pago('refunded')
    await avisoDePago(555)

    cobro = pago('approved', 'accredited', { id: 556 })
    await avisoDePago(556)

    const final = await leer(tenant)

    expect(final.subscriptionStatus).toBe('active')
    expect(final.subscriptionPastDueAt).toBeNull()
  })

  test('si Mercado Pago no contesta se pide el reintento, no se pierde', async () => {
    const tenant = await comercio()

    global.fetch = jest.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }))
    expect((await avisoDePago(555)).statusCode).toBe(500)
    expect((await leer(tenant)).subscriptionStatus).toBe('active')

    cobro = pago('refunded')
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => cobro }))
    expect((await avisoDePago(555)).statusCode).toBe(200)
    expect((await leer(tenant)).subscriptionStatus).toBe('past_due')
  })

  test('el reintento de un rechazo no estira la gracia', async () => {
    const desde = new Date('2026-10-20T00:00:00.000Z')
    const tenant = await comercio('past_due', {}, { subscriptionPastDueAt: desde })

    cobro = pago('rejected', 'cc_rejected_high_risk')
    await avisoDePago(555)

    expect((await leer(tenant)).subscriptionPastDueAt).toEqual(desde)
  })

  test('una reversión tampoco la estira, y un rechazo posterior corrige el motivo', async () => {
    const desde = new Date('2026-10-20T00:00:00.000Z')
    const tenant = await comercio('past_due', {}, { subscriptionPastDueAt: desde })

    cobro = pago('refunded')
    await avisoDePago(555)
    expect((await leer(tenant)).subscriptionPastDueAt).toEqual(desde)

    cobro = pago('rejected', 'cc_rejected_high_risk', { id: 556 })
    await avisoDePago(556)
    expect((await mercadoPago(tenant)).reversalReason).toBeNull()
  })

  test('la auditoría no cuenta como deriva a un moroso con la suscripción vigente', async () => {
    const tenant = await comercio('past_due')

    const auditoria = await auditSubscriptions({
      Tenant,
      client: { get: async () => ({ status: 'authorized' }) },
    })

    expect(auditoria.checked).toBe(1)
    expect(auditoria.findings).toEqual([])
    expect((await leer(tenant)).subscriptionStatus).toBe('past_due')
  })
})

// Una suscripción pausada no cobra, y ningún aviso más iba a llegar.
describe('el comercio pausa la suscripción', () => {
  const DIA = 24 * 60 * 60 * 1000
  const enDias = dias => new Date(Date.now() + dias * DIA)

  const respuesta = () => ({
    statusCode: 0,
    status(code) {
      this.statusCode = code
      return this
    },
    json() {
      return this
    },
  })

  const aviso = async preapproval => {
    mp.get.mockResolvedValueOnce({ id: 'pre-1', ...preapproval })

    const res = respuesta()

    await handleSubscriptionWebhook(
      {
        headers: {},
        originalUrl: '/webhook',
        query: {},
        body: { type: 'subscription_preapproval', data: { id: 'pre-1' } },
      },
      res,
    )

    return res
  }

  const comercio = (subscriptionStatus = 'active', datos = {}, extra = {}) =>
    crearTenant(`Comercio${Math.random().toString(16).slice(2, 8)}`, {
      subscriptionStatus,
      plan: 'pro',
      ...extra,
      integrations: {
        subscriptionMercadoPago: { subscriptionId: 'pre-1', status: 'authorized', ...datos },
      },
    })

  const leer = tenant => Tenant.findById(tenant._id).lean()

  beforeEach(() => {
    Object.values(mp).forEach(fn => fn.mockReset())
  })

  afterEach(async () => {
    await mongoose.connection.collection('subscriptionwebhookevents').deleteMany({})
  })

  test('deja de estar al día, sin perder lo que pagó', async () => {
    // ESTA ES LA PROPIEDAD. Seguía activo para siempre sin que nadie le cobrara.
    const pagadoHasta = enDias(20)
    const tenant = await comercio('active', { nextBillingAt: pagadoHasta })

    await aviso({ status: 'paused' })

    const final = await leer(tenant)

    expect(final.subscriptionStatus).toBe('past_due')
    expect(final.subscriptionPastDueAt).toEqual(pagadoHasta)
    expect(final.plan).toBe('pro')
    expect(final.integrations.subscriptionMercadoPago).toMatchObject({
      status: 'paused',
      pausedFromStatus: 'active',
    })
  })

  test('conserva el acceso hasta que termina el período y la gracia', async () => {
    const tenant = await comercio('active', { nextBillingAt: enDias(20) })

    await aviso({ status: 'paused' })

    const final = await leer(tenant)
    const estadoEn = dias => {
      const ahora = Date.now

      Date.now = () => ahora() + dias * DIA

      try {
        return getSubscriptionState(final)
      } finally {
        Date.now = ahora
      }
    }

    expect(estadoEn(10).entitled).toBe(true)
    expect(estadoEn(26).entitled).toBe(true)
    expect(estadoEn(28)).toMatchObject({
      entitled: false,
      reason: 'subscription_past_due_grace_expired',
    })
  })

  test('toma la fecha del proveedor antes que la guardada', async () => {
    const delProveedor = enDias(25)
    const tenant = await comercio('active', { nextBillingAt: enDias(5) })

    await aviso({ status: 'paused', next_payment_date: delProveedor.toISOString() })

    expect((await leer(tenant)).subscriptionPastDueAt).toEqual(delProveedor)
  })

  test.each([
    ['sin fecha', null],
    ['con una fecha vencida', enDias(-40)],
  ])('%s, la mora arranca hoy', async (_nombre, nextBillingAt) => {
    const antes = Date.now()
    const tenant = await comercio('active', { nextBillingAt })

    await aviso({ status: 'paused' })

    const desde = (await leer(tenant)).subscriptionPastDueAt.getTime()

    expect(desde).toBeGreaterThanOrEqual(antes)
    expect(desde).toBeLessThanOrEqual(Date.now())
  })

  test('quien ya debía no gana tiempo por pausar', async () => {
    const debeDesde = enDias(-3)
    const tenant = await comercio(
      'past_due',
      { nextBillingAt: enDias(20) },
      { subscriptionPastDueAt: debeDesde },
    )

    await aviso({ status: 'paused' })

    expect((await leer(tenant)).subscriptionPastDueAt).toEqual(debeDesde)
  })

  test('un segundo aviso de la misma pausa no pisa nada', async () => {
    const tenant = await comercio('active', { nextBillingAt: enDias(20) })

    await aviso({ status: 'paused' })

    // Olvidar el evento es lo que hace llegar al filtro de la escritura: si no, lo frena
    // antes la deduplicación del aviso.
    const marcada = enDias(1)

    await Tenant.findByIdAndUpdate(tenant._id, { subscriptionPastDueAt: marcada })
    await mongoose.connection.collection('subscriptionwebhookevents').deleteMany({})
    await aviso({ status: 'paused' })

    const final = await leer(tenant)

    expect(final.subscriptionPastDueAt).toEqual(marcada)
    expect(final.integrations.subscriptionMercadoPago.pausedFromStatus).toBe('active')
  })

  test.each(['trialing', 'cancelled', 'expired'])(
    'sin un cobro en curso no cambia nada: %s',
    async subscriptionStatus => {
      const tenant = await comercio(subscriptionStatus, { status: 'pending' })

      await aviso({ status: 'paused' })

      expect((await leer(tenant)).subscriptionStatus).toBe(subscriptionStatus)
    },
  )

  test('reactivarla devuelve al día a quien estaba al día', async () => {
    const proximo = enDias(30)
    const tenant = await comercio('active', { nextBillingAt: enDias(20) })

    await aviso({ status: 'paused' })
    await aviso({ status: 'authorized', next_payment_date: proximo.toISOString() })

    const final = await leer(tenant)

    expect(final.subscriptionStatus).toBe('active')
    expect(final.subscriptionPastDueAt).toBeNull()
    expect(final.integrations.subscriptionMercadoPago).toMatchObject({
      status: 'authorized',
      pausedFromStatus: null,
      nextBillingAt: proximo,
    })
  })

  test('reactivarla no le borra la deuda a quien ya debía', async () => {
    const debeDesde = enDias(-3)
    const tenant = await comercio('past_due', {}, { subscriptionPastDueAt: debeDesde })

    await aviso({ status: 'paused' })
    await aviso({ status: 'authorized' })

    const final = await leer(tenant)

    expect(final.subscriptionStatus).toBe('past_due')
    expect(final.subscriptionPastDueAt).toEqual(debeDesde)
    expect(final.integrations.subscriptionMercadoPago.status).toBe('authorized')
  })

  test('una autorización común sigue sin borrar un pago pendiente', async () => {
    const debeDesde = enDias(-3)
    const tenant = await comercio('past_due', {}, { subscriptionPastDueAt: debeDesde })

    await aviso({ status: 'authorized' })

    expect((await leer(tenant)).subscriptionStatus).toBe('past_due')
  })

  test('el aviso atrasado de un cobro no lo devuelve al día estando pausada', async () => {
    const fetchOriginal = global.fetch
    const pagadoHasta = enDias(20)
    const tenant = await comercio('active', { nextBillingAt: pagadoHasta })

    await aviso({ status: 'paused' })

    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: 555,
        status: 'approved',
        point_of_interaction: { transaction_data: { subscription_id: 'pre-1' } },
      }),
    }))

    try {
      await handleSubscriptionWebhook(
        {
          headers: {},
          originalUrl: '/webhook',
          query: {},
          body: { type: 'payment', data: { id: '555' } },
        },
        respuesta(),
      )
    } finally {
      global.fetch = fetchOriginal
    }

    const final = await leer(tenant)

    expect(final.subscriptionStatus).toBe('past_due')
    expect(final.subscriptionPastDueAt).toEqual(pagadoHasta)
    expect(final.integrations.subscriptionMercadoPago.lastPaymentAt).toBeInstanceOf(Date)
  })

  test('se puede dar de baja estando pausada', async () => {
    const tenant = await comercio('active')

    await aviso({ status: 'paused' })
    await aviso({ status: 'cancelled' })

    expect((await leer(tenant)).subscriptionStatus).toBe('cancelled')
  })

  test('la auditoría no lo cuenta como deriva, pero sí a un activo pausado allá', async () => {
    const pausado = await comercio('past_due', { status: 'paused' })
    const auditar = () =>
      auditSubscriptions({ Tenant, client: { get: async () => ({ status: 'paused' }) } })

    expect((await auditar()).findings).toEqual([])

    await Tenant.findByIdAndUpdate(pausado._id, { subscriptionStatus: 'active' })

    expect((await auditar()).findings).toHaveLength(1)
  })
})

// El precio nuevo se aplica a quienes ya pagan solo cuando el dueño lo pide.
// Cambia lo que se le cobra a un comercio: cada caso que pueda cobrar de más,
// cobrar dos veces el aviso o pisar un cambio de plan tiene su test.
describe('aplicar el precio nuevo a los suscriptos', () => {
  beforeEach(() => {
    process.env.PLAN_PRICE_ARS_STARTER = '20000'
    process.env.PLAN_PRICE_ARS_PRO = '40000'
  })

  afterEach(() => {
    delete process.env.PLAN_PRICE_ARS_STARTER
    delete process.env.PLAN_PRICE_ARS_PRO
  })

  const DIA = 24 * 60 * 60 * 1000
  const enDias = dias => new Date(Date.now() + dias * DIA)

  // Un aumento no se aplica sin el aviso por correo: salvo que la prueba diga otra cosa, sale.
  const aplicarPrecio = args =>
    applyPlanPriceToSubscribers({ notify: async () => ({ success: true }), ...args })

  const suscripto = (nombre, { plan = 'starter', status = 'active', ...mp } = {}) =>
    crearTenant(nombre, {
      plan,
      subscriptionStatus: status,
      integrations: {
        subscriptionMercadoPago: {
          subscriptionId: `sub-${nombre}`,
          payerEmail: `${nombre.toLowerCase()}@comercio.test`,
          nextBillingAt: enDias(20),
          ...mp,
        },
      },
    })

  /** Mercado Pago de mentira: la cuota de cada suscripción, por id. */
  const proveedor = (cuotas, { estado = 'authorized', fallas = {}, proximo = enDias(20) } = {}) => {
    const montos = { ...cuotas }
    const fechas = { proximo }
    const client = {
      get: jest.fn(async ({ id }) => {
        if (fallas[id]) throw fallas[id]
        return {
          id,
          status: estado,
          next_payment_date: fechas.proximo?.toISOString(),
          auto_recurring: { transaction_amount: montos[id], currency_id: 'ARS' },
        }
      }),
      update: jest.fn(async ({ id, body }) => {
        montos[id] = body.auto_recurring.transaction_amount
        return { id }
      }),
    }
    return { client, montos, fechas }
  }

  const cuota = async tenant =>
    (await Tenant.findById(tenant._id).lean()).integrations.subscriptionMercadoPago

  const estadoDe = async plan =>
    (await getSubscriptionPriceStatus({ Tenant })).find(row => row.plan === plan)

  test('cuenta a quiénes afecta, por plan', async () => {
    await suscripto('Alineado', { amountArs: 20000 })
    await suscripto('Viejo', { amountArs: 15000 })
    await suscripto('SinCuota')
    await suscripto('Fallido', { amountArs: 15000, amountSyncFailedForArs: 20000 })
    await suscripto('Moroso', { status: 'past_due', amountArs: 15000 })
    // Con una baja programada paga el plan de la baja.
    await suscripto('Bajando', { plan: 'pro', pendingPlan: 'starter', amountArs: 15000 })
    await suscripto('Pro', { plan: 'pro', amountArs: 40000 })
    // No pagan: no cuentan.
    await suscripto('Cancelado', { status: 'cancelled', amountArs: 15000 })
    await crearTenant('Prueba', { plan: 'starter', subscriptionStatus: 'trialing' })

    expect(await estadoDe('starter')).toEqual({
      plan: 'starter',
      priceArs: 20000,
      subscribers: 6,
      aligned: 1,
      outdated: 3,
      unknown: 1,
      failed: 1,
      scheduled: 0,
      pending: 4,
      decreasing: 0,
    })
    expect(await estadoDe('pro')).toMatchObject({ subscribers: 1, aligned: 1, pending: 0 })
  })

  test('cambia la cuota en Mercado Pago, la guarda y avisa por mail', async () => {
    const viejo = await suscripto('Viejo', { amountArs: 15000 })
    await suscripto('Alineado', { amountArs: 20000 })
    const proximo = enDias(20)
    const { client, montos } = proveedor({ 'sub-Viejo': 15000, 'sub-Alineado': 20000 }, { proximo })
    const notify = jest.fn()

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
      notify,
    })

    expect(result).toMatchObject({ processed: 1, announced: 1, failed: 0, remaining: 0 })
    // Al que ya pagaba el precio no se le pregunta nada a Mercado Pago.
    expect(client.get).toHaveBeenCalledTimes(1)
    expect(client.update).toHaveBeenCalledWith({
      id: 'sub-Viejo',
      body: { auto_recurring: { transaction_amount: 20000, currency_id: 'ARS' } },
    })
    expect(montos['sub-Viejo']).toBe(20000)
    expect((await cuota(viejo)).amountArs).toBe(20000)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0]).toMatchObject({
      to: 'viejo@comercio.test',
      template: 'subscription-price-changed',
      data: {
        tenantName: 'Viejo',
        plan: 'starter',
        previousAmountArs: 15000,
        newAmountArs: 20000,
        effectiveDate: proximo,
      },
    })
    expect(notify.mock.calls[0][0].data.actionUrl).toMatch(/\/admin\/mi-suscripcion$/)
  })

  test('repetir la llamada no cobra ni avisa dos veces', async () => {
    await suscripto('Viejo', { amountArs: 15000 })
    const { client } = proveedor({ 'sub-Viejo': 15000 })
    const notify = jest.fn()
    const aplicar = () =>
      aplicarPrecio({
        Tenant,
        plan: 'starter',
        expectedPriceArs: 20000,
        client,
        notify,
      })

    await aplicar()
    const segunda = await aplicar()

    expect(segunda).toMatchObject({ processed: 0, announced: 0, remaining: 0 })
    expect(client.update).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
  })

  test('sin cuota guardada se le pregunta a Mercado Pago; si ya está, no se toca ni se avisa', async () => {
    const sinCuota = await suscripto('SinCuota')
    const { client } = proveedor({ 'sub-SinCuota': 20000 })
    const notify = jest.fn()

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
      notify,
    })

    expect(result).toMatchObject({ processed: 1, announced: 0, alreadyAligned: 1 })
    expect(client.update).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect((await cuota(sinCuota)).amountArs).toBe(20000)
  })

  test('si el precio cambió mientras lo miraba, no aplica nada', async () => {
    await suscripto('Viejo', { amountArs: 15000 })
    const { client } = proveedor({ 'sub-Viejo': 15000 })

    await expect(
      aplicarPrecio({ Tenant, plan: 'starter', expectedPriceArs: 18000, client }),
    ).rejects.toMatchObject({ statusCode: 409, expose: true })
    await expect(aplicarPrecio({ Tenant, plan: 'starter', client })).rejects.toMatchObject({
      statusCode: 409,
    })
    expect(client.get).not.toHaveBeenCalled()
  })

  test('un plan que no existe, o sin precio, se rechaza', async () => {
    await expect(
      aplicarPrecio({ Tenant, plan: 'enterprise', expectedPriceArs: 1 }),
    ).rejects.toMatchObject({ statusCode: 400 })

    process.env.PLAN_PRICE_ARS_PRO = '0'
    await expect(aplicarPrecio({ Tenant, plan: 'pro', expectedPriceArs: 0 })).rejects.toMatchObject(
      { statusCode: 400 },
    )
  })

  test('una falla definitiva marca a ese comercio y sigue con los demás', async () => {
    const roto = await suscripto('Roto', { amountArs: 15000 })
    const sano = await suscripto('Sano', { amountArs: 15000 })
    const { client } = proveedor(
      { 'sub-Roto': 15000, 'sub-Sano': 15000 },
      {
        fallas: { 'sub-Roto': Object.assign(new Error('preapproval not found'), { status: 404 }) },
      },
    )

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
    })

    expect(result).toMatchObject({ processed: 2, announced: 1, failed: 1, remaining: 0 })
    expect(result.failures).toEqual([
      { tenantId: String(roto._id), name: 'Roto', error: 'preapproval not found' },
    ])
    expect(await cuota(roto)).toMatchObject({
      amountArs: 15000,
      amountSyncFailedForArs: 20000,
      amountSyncError: 'preapproval not found',
    })
    expect((await cuota(sano)).amountArs).toBe(20000)
    expect(result.status).toMatchObject({ failed: 1, scheduled: 1, pending: 0 })

    // No se reintenta sola: si no, una rota volvería primera en cada tanda.
    client.get.mockClear()
    await aplicarPrecio({ Tenant, plan: 'starter', expectedPriceArs: 20000, client })
    expect(client.get).not.toHaveBeenCalled()
  })

  test('reintentar las fallidas las vuelve a procesar y les borra la marca', async () => {
    const roto = await suscripto('Roto', {
      amountArs: 15000,
      amountSyncFailedForArs: 20000,
      amountSyncError: 'preapproval not found',
    })
    const { client } = proveedor({ 'sub-Roto': 15000 })

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      retryFailed: true,
      client,
    })

    expect(result).toMatchObject({ announced: 1, failed: 0 })
    expect(await cuota(roto)).toMatchObject({
      amountArs: 20000,
      amountSyncFailedForArs: null,
      amountSyncError: null,
    })
  })

  test('una suscripción no autorizada allá no se toca', async () => {
    const pausada = await suscripto('Pausada', { amountArs: 15000 })
    const { client } = proveedor({ 'sub-Pausada': 15000 }, { estado: 'paused' })

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
    })

    expect(result).toMatchObject({ failed: 1, announced: 0 })
    expect(result.failures[0].error).toMatch(/paused/)
    expect(client.update).not.toHaveBeenCalled()
    expect((await cuota(pausada)).amountSyncFailedForArs).toBe(20000)
  })

  test('si Mercado Pago no responde, corta la tanda sin marcar a nadie', async () => {
    const primero = await suscripto('Primero', { amountArs: 15000 })
    await suscripto('Segundo', { amountArs: 15000 })

    for (const falla of [
      Object.assign(new Error('Too many requests'), { status: 429 }),
      Object.assign(new Error('Bad gateway'), { status: 502 }),
      new Error('socket hang up'),
    ]) {
      const { client } = proveedor(
        { 'sub-Primero': 15000, 'sub-Segundo': 15000 },
        { fallas: { 'sub-Primero': falla } },
      )

      const result = await aplicarPrecio({
        Tenant,
        plan: 'starter',
        expectedPriceArs: 20000,
        client,
      })

      expect(result).toMatchObject({ retryLater: true, processed: 0, failed: 0, remaining: 2 })
      expect(client.get).toHaveBeenCalledTimes(1)
      expect((await cuota(primero)).amountSyncFailedForArs).toBeNull()
    }
  })

  test('va por tandas y dice cuántos faltan', async () => {
    for (const nombre of ['Uno', 'Dos', 'Tres']) await suscripto(nombre, { amountArs: 15000 })
    const { client } = proveedor({ 'sub-Uno': 15000, 'sub-Dos': 15000, 'sub-Tres': 15000 })
    const aplicar = () =>
      aplicarPrecio({
        Tenant,
        plan: 'starter',
        expectedPriceArs: 20000,
        client,
        limit: 2,
      })

    expect(await aplicar()).toMatchObject({ processed: 2, remaining: 1 })
    expect(await aplicar()).toMatchObject({ processed: 1, remaining: 0 })
    expect(client.update).toHaveBeenCalledTimes(3)
  })

  test('dos aplicaciones a la vez no cobran ni avisan dos veces', async () => {
    const viejo = await suscripto('Viejo', { amountArs: 15000 })
    const { client, montos } = proveedor({ 'sub-Viejo': 15000 })
    // Mercado Pago tarda: sin la toma, las dos leían la cuota vieja.
    const leer = client.get.getMockImplementation()
    client.get.mockImplementation(async args => {
      await new Promise(resolve => setTimeout(resolve, 50))
      return leer(args)
    })
    const notify = jest.fn()
    const aplicar = () =>
      aplicarPrecio({
        Tenant,
        plan: 'starter',
        expectedPriceArs: 20000,
        client,
        notify,
      })

    const resultados = await Promise.all([aplicar(), aplicar()])

    expect(resultados.map(result => result.announced).sort()).toEqual([0, 1])
    expect(client.get).toHaveBeenCalledTimes(1)
    expect(client.update).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(montos['sub-Viejo']).toBe(20000)
    expect(await cuota(viejo)).toMatchObject({ amountArs: 20000, amountSyncClaimedUntil: null })
  })

  test('saltea las que tiene tomadas otra aplicación, salvo que la toma haya vencido', async () => {
    const tomada = await suscripto('Tomada', {
      amountArs: 15000,
      amountSyncClaimedUntil: new Date(Date.now() + 60 * 1000),
    })
    const vencida = await suscripto('Vencida', {
      amountArs: 15000,
      amountSyncClaimedUntil: new Date(Date.now() - 1000),
    })
    const { client, montos } = proveedor({ 'sub-Tomada': 15000, 'sub-Vencida': 15000 })

    // De a una: la tanda no se llena con las tomadas, que no la dejarían avanzar.
    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
      limit: 1,
    })

    // La tomada sigue pendiente: la termina la otra aplicación.
    expect(result).toMatchObject({ processed: 1, announced: 1, remaining: 1 })
    expect(montos['sub-Tomada']).toBe(15000)
    expect(montos['sub-Vencida']).toBe(20000)
    expect((await cuota(tomada)).amountSyncClaimedUntil).not.toBeNull()
    expect(await cuota(vencida)).toMatchObject({ amountArs: 20000, amountSyncClaimedUntil: null })
  })

  test('suelta la toma al terminar, también si falla', async () => {
    const roto = await suscripto('Roto', { amountArs: 15000 })
    const sano = await suscripto('Sano', { amountArs: 15000 })
    const { client } = proveedor(
      { 'sub-Roto': 15000, 'sub-Sano': 15000 },
      {
        fallas: { 'sub-Roto': Object.assign(new Error('preapproval not found'), { status: 404 }) },
      },
    )

    await aplicarPrecio({ Tenant, plan: 'starter', expectedPriceArs: 20000, client })

    expect((await cuota(roto)).amountSyncClaimedUntil).toBeNull()
    expect((await cuota(sano)).amountSyncClaimedUntil).toBeNull()
  })

  test('con una baja programada se le aplica el precio del plan de la baja', async () => {
    const bajando = await suscripto('Bajando', {
      plan: 'pro',
      pendingPlan: 'starter',
      amountArs: 15000,
    })
    const { client, montos } = proveedor({ 'sub-Bajando': 15000 })

    await expect(
      aplicarPrecio({ Tenant, plan: 'pro', expectedPriceArs: 40000, client }),
    ).resolves.toMatchObject({ processed: 0 })

    await aplicarPrecio({ Tenant, plan: 'starter', expectedPriceArs: 20000, client })

    expect(montos['sub-Bajando']).toBe(20000)
    expect(await cuota(bajando)).toMatchObject({ amountArs: 20000, pendingPlan: 'starter' })
  })

  test('si cambió de plan en el medio, se le devuelve la cuota de su cambio', async () => {
    const cambiante = await suscripto('Cambiante', { amountArs: 15000 })
    const { client, montos } = proveedor({ 'sub-Cambiante': 15000 })

    // Mientras se le aplicaba el precio, subió a pro: su cambio fijó 40000.
    client.update.mockImplementationOnce(async ({ id, body }) => {
      montos[id] = body.auto_recurring.transaction_amount
      await Tenant.findByIdAndUpdate(cambiante._id, {
        plan: 'pro',
        'integrations.subscriptionMercadoPago.amountArs': 40000,
      })
      return { id }
    })

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
    })

    expect(result).toMatchObject({ conflicts: 1, announced: 0 })
    expect(montos['sub-Cambiante']).toBe(40000)
    expect(await cuota(cambiante)).toMatchObject({ amountArs: 40000, amountSyncClaimedUntil: null })
  })

  test('si programó una baja en el medio, se respeta la cuota de la baja', async () => {
    const pro = await suscripto('Pro', { plan: 'pro', amountArs: 35000 })
    const { client, montos } = proveedor({ 'sub-Pro': 35000 })

    // Mientras se le aplicaba el precio de pro, programó la baja a starter: su
    // baja ya fijó 20000 en Mercado Pago.
    client.update.mockImplementationOnce(async ({ id, body }) => {
      montos[id] = body.auto_recurring.transaction_amount
      await Tenant.findByIdAndUpdate(pro._id, {
        'integrations.subscriptionMercadoPago.pendingPlan': 'starter',
        'integrations.subscriptionMercadoPago.amountArs': 20000,
      })
      return { id }
    })

    const result = await aplicarPrecio({
      Tenant,
      plan: 'pro',
      expectedPriceArs: 40000,
      client,
    })

    expect(result).toMatchObject({ conflicts: 1, announced: 0 })
    expect(montos['sub-Pro']).toBe(20000)
    expect(await cuota(pro)).toMatchObject({ amountArs: 20000, pendingPlan: 'starter' })
  })

  // Sin aviso no hay aumento. Contarlo como enviado le cobraba de más a un comercio que
  // nunca se enteró: sendTemplateEmail no tira cuando el proveedor rechaza, devuelve
  // { success: false }.
  test.each([
    [
      'el envío falla',
      jest.fn().mockRejectedValue(new Error('SMTP caído')),
      'El correo no salió (SMTP caído).',
    ],
    [
      'el proveedor lo rechaza',
      jest.fn().mockResolvedValue({ success: false, error: 'SIN_CREDITOS' }),
      'El correo no salió (SIN_CREDITOS).',
    ],
    ['no hay con qué mandarlo', null, 'No hay cómo mandarle el correo.'],
  ])('si %s, no se le aumenta y queda para reintentar', async (_, notify, error) => {
    const viejo = await suscripto('Viejo', { amountArs: 15000 })
    const { client, montos } = proveedor({ 'sub-Viejo': 15000 })
    const aplicar = (extra = {}) =>
      aplicarPrecio({ Tenant, plan: 'starter', expectedPriceArs: 20000, client, notify, ...extra })

    const result = await aplicar()

    expect(result).toMatchObject({ processed: 1, announced: 0, notified: 0, remaining: 0 })
    expect(result.mailFailures).toEqual([
      { tenantId: String(viejo._id), name: 'Viejo', error, applied: false },
    ])
    expect(montos['sub-Viejo']).toBe(15000)
    expect(await cuota(viejo)).toMatchObject({
      amountArs: 15000,
      amountSyncFailedForArs: 20000,
      announcedAmountArs: null,
    })
    expect(await estadoDe('starter')).toMatchObject({ failed: 1, pending: 0 })

    // Reintentar, con el correo andando, lo avisa.
    expect(
      await aplicar({ retryFailed: true, notify: async () => ({ success: true }) }),
    ).toMatchObject({ announced: 1, notified: 1 })
    expect(montos['sub-Viejo']).toBe(20000)
  })

  test('el que sale bien cuenta como avisado', async () => {
    await suscripto('Viejo', { amountArs: 15000 })
    const { client } = proveedor({ 'sub-Viejo': 15000 })

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
      notify: jest.fn().mockResolvedValue({ success: true }),
    })

    expect(result).toMatchObject({ announced: 1, notified: 1, mailFailures: [] })
  })

  test('sin email de quien paga, se dice que no se le avisó', async () => {
    const sinMail = await suscripto('SinMail', { amountArs: 15000, payerEmail: null })
    const { client } = proveedor({ 'sub-SinMail': 15000 })
    const notify = jest.fn()

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
      notify,
    })

    expect(notify).not.toHaveBeenCalled()
    expect(result.mailFailures).toEqual([
      {
        tenantId: String(sinMail._id),
        name: 'SinMail',
        error: 'No tiene guardado el email de quien paga.',
        applied: false,
      },
    ])
    expect((await cuota(sinMail)).amountArs).toBe(15000)
  })

  test('si no se le puede devolver la cuota de su cambio, queda pendiente en su plan', async () => {
    const cambiante = await suscripto('Cambiante', { amountArs: 15000 })
    const { client, montos } = proveedor({ 'sub-Cambiante': 15000 })

    // Sube a pro en el medio, y devolverle su cuota falla.
    client.update
      .mockImplementationOnce(async ({ id, body }) => {
        montos[id] = body.auto_recurring.transaction_amount
        await Tenant.findByIdAndUpdate(cambiante._id, {
          plan: 'pro',
          'integrations.subscriptionMercadoPago.amountArs': 40000,
        })
        return { id }
      })
      .mockRejectedValueOnce(Object.assign(new Error('Bad gateway'), { status: 502 }))

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
    })

    expect(result).toMatchObject({ conflicts: 1 })
    // Aparte de las que no se pudieron actualizar: a este Mercado Pago le
    // cobra el precio de acá, no la cuota anterior.
    expect(result.failures).toEqual([])
    expect(result.refundFailures).toEqual([
      { tenantId: String(cambiante._id), name: 'Cambiante', error: 'Bad gateway' },
    ])
    // Y la tarjeta de su plan nuevo se entera en la misma respuesta.
    expect(result.statuses.find(row => row.plan === 'pro')).toMatchObject({ pending: 1 })
    // La base dice lo que Mercado Pago cobra de verdad...
    expect(montos['sub-Cambiante']).toBe(20000)
    expect((await cuota(cambiante)).amountArs).toBe(20000)
    // ...así que en su plan aparece pendiente, y aplicar ese precio lo arregla.
    expect(await estadoDe('pro')).toMatchObject({ subscribers: 1, outdated: 1, pending: 1 })

    await aplicarPrecio({ Tenant, plan: 'pro', expectedPriceArs: 40000, client })

    expect(montos['sub-Cambiante']).toBe(40000)
    expect(await estadoDe('pro')).toMatchObject({ scheduled: 1, pending: 0 })
  })

  test('si la cuota cambió otra vez, la devolución fallida no la pisa', async () => {
    const cambiante = await suscripto('Cambiante', { amountArs: 15000 })
    const { client, montos } = proveedor({ 'sub-Cambiante': 15000 })

    client.update
      .mockImplementationOnce(async ({ id, body }) => {
        montos[id] = body.auto_recurring.transaction_amount
        await Tenant.findByIdAndUpdate(cambiante._id, {
          plan: 'pro',
          'integrations.subscriptionMercadoPago.amountArs': 40000,
        })
        return { id }
      })
      .mockImplementationOnce(async () => {
        // Antes de que la devolución termine, otro cambio fija otra cuota.
        await Tenant.findByIdAndUpdate(cambiante._id, {
          'integrations.subscriptionMercadoPago.amountArs': 45000,
        })
        throw Object.assign(new Error('Bad gateway'), { status: 502 })
      })

    await aplicarPrecio({ Tenant, plan: 'starter', expectedPriceArs: 20000, client })

    expect((await cuota(cambiante)).amountArs).toBe(45000)
  })

  // El enum de hoy es starter/pro, pero la base puede tener documentos de antes
  // con `free`, `enterprise` o sin plan. normalizePlan los cuenta como starter.
  test('un plan viejo cuenta en starter y se puede procesar', async () => {
    const legado = await crearTenant('Legado')
    await Tenant.collection.updateOne(
      { _id: legado._id },
      {
        $set: {
          plan: 'free',
          subscriptionStatus: 'active',
          'integrations.subscriptionMercadoPago': {
            subscriptionId: 'sub-Legado',
            amountArs: 15000,
            payerEmail: 'legado@comercio.test',
          },
        },
      },
    )
    const { client, montos } = proveedor({ 'sub-Legado': 15000 })

    expect(await estadoDe('starter')).toMatchObject({ subscribers: 1, pending: 1 })

    const result = await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      client,
    })

    expect(result).toMatchObject({ processed: 1, announced: 1, remaining: 0 })
    expect(montos['sub-Legado']).toBe(20000)
    expect((await cuota(legado)).amountArs).toBe(20000)
  })

  test('reintentar las fallidas no toca a las del otro plan', async () => {
    const pro = await suscripto('ProRoto', {
      plan: 'pro',
      amountArs: 35000,
      amountSyncFailedForArs: 20000,
      amountSyncError: 'otro',
    })
    const { client } = proveedor({})

    await aplicarPrecio({
      Tenant,
      plan: 'starter',
      expectedPriceArs: 20000,
      retryFailed: true,
      client,
    })

    expect(await cuota(pro)).toMatchObject({
      amountSyncFailedForArs: 20000,
      amountSyncError: 'otro',
    })
  })

  // El conteo y las tandas se resuelven en Mongo con `filtroDelPlan`. Si no
  // coincidiera con la regla de JavaScript, un comercio se contaría como
  // pendiente y ninguna tanda lo encontraría: el diálogo terminaría en "Faltan".
  test('el filtro de Mongo cuenta a cada comercio en el mismo plan que la regla', async () => {
    const casos = [
      ['starter', null],
      ['pro', null],
      ['PRO', null],
      [' pro ', null],
      ['\u00a0Pro\u3000', null],
      [' PRO\u2028', null],
      ['free', null],
      ['enterprise', null],
      ['', null],
      [null, null],
      [undefined, null],
      ['pro', 'starter'],
      ['starter', 'pro'],
      ['pro', 'Starter'],
      ['pro', 'free'],
      ['free', 'pro'],
      ['propio', null],
    ]

    for (const [indice, [plan, pendingPlan]] of casos.entries()) {
      const tenant = await crearTenant(`Caso${indice}`)
      const mp = {
        subscriptionId: `sub-${indice}`,
        payerEmail: `caso${indice}@comercio.test`,
        amountArs: 15000,
      }
      if (pendingPlan !== null) mp.pendingPlan = pendingPlan
      const set = { subscriptionStatus: 'active', 'integrations.subscriptionMercadoPago': mp }
      const update =
        plan === undefined ? { $set: set, $unset: { plan: '' } } : { $set: { ...set, plan } }

      // Por la colección, sin el schema: así quedan los documentos viejos.
      await Tenant.collection.updateOne({ _id: tenant._id }, update)
    }

    const todos = await Tenant.find({}).lean()
    const esperado = { starter: 0, pro: 0 }
    for (const tenant of todos) esperado[planDeLaCuota(tenant)] += 1

    const estado = await getSubscriptionPriceStatus({ Tenant })

    expect(esperado.starter + esperado.pro).toBe(casos.length)
    expect(Object.fromEntries(estado.map(row => [row.plan, row.subscribers]))).toEqual(esperado)
    // Y cada uno lo procesa la tanda de su plan: no queda ninguno pendiente.
    const montos = Object.fromEntries(casos.map((_, i) => [`sub-${i}`, 15000]))
    const { client } = proveedor(montos)
    for (const plan of ['starter', 'pro']) {
      const result = await aplicarPrecio({
        Tenant,
        plan,
        expectedPriceArs: plan === 'starter' ? 20000 : 40000,
        client,
        limit: 100,
      })
      expect(result).toMatchObject({ processed: esperado[plan], remaining: 0 })
    }
  })

  test('cada tanda lee de la base solo la tanda, no a todos los suscriptos', async () => {
    for (let i = 0; i < 5; i += 1) await suscripto(`Uno${i}`, { amountArs: 15000 })
    const montos = Object.fromEntries([0, 1, 2, 3, 4].map(i => [`sub-Uno${i}`, 15000]))
    const { client } = proveedor(montos)
    const find = jest.spyOn(Tenant, 'find')

    try {
      await aplicarPrecio({
        Tenant,
        plan: 'starter',
        expectedPriceArs: 20000,
        client,
        limit: 2,
      })

      // La consulta de la tanda se limita en la base.
      const consulta = find.mock.results[0].value
      expect(consulta.getOptions().limit).toBe(2)
      expect(find).toHaveBeenCalledTimes(1)

      // Sin límite, de a 10: cada tanda termina en segundos.
      find.mockClear()
      await aplicarPrecio({ Tenant, plan: 'starter', expectedPriceArs: 20000, client })
      expect(find.mock.results[0].value.getOptions().limit).toBe(10)
    } finally {
      find.mockRestore()
    }
  })

  test('el estado de cada plan cuenta igual que antes: al día, fallida, otra cuota, sin cuota', async () => {
    await suscripto('AlDia', { amountArs: 20000, amountSyncFailedForArs: 20000 })
    await suscripto('Fallida', { amountArs: 15000, amountSyncFailedForArs: 20000 })
    await suscripto('FallidaSinCuota', { amountSyncFailedForArs: 20000 })
    await suscripto('FallidaConOtroPrecio', { amountArs: 15000, amountSyncFailedForArs: 18000 })
    await suscripto('Cero', { amountArs: 0 })

    expect(await estadoDe('starter')).toEqual({
      plan: 'starter',
      priceArs: 20000,
      subscribers: 5,
      aligned: 1,
      failed: 2,
      outdated: 1,
      unknown: 1,
      scheduled: 0,
      pending: 2,
      decreasing: 0,
    })

    // Sin precio, nadie está al día ni fallido: con cuota es otra cuota.
    process.env.PLAN_PRICE_ARS_STARTER = '0'
    expect(await estadoDe('starter')).toMatchObject({
      aligned: 0,
      failed: 0,
      outdated: 3,
      unknown: 2,
    })
  })

  // EL AVISO DE 15 DÍAS
  //
  // Un aumento se avisa antes y cada comercio lo paga en su renovación. Lo que no puede
  // pasar: cobrar más a menos de 15 días del aviso, o cobrar un precio que ya no es.
  describe('aumento con 15 días de aviso', () => {
    const avisar = (client, extra = {}) =>
      aplicarPrecio({ Tenant, plan: 'starter', expectedPriceArs: 20000, client, ...extra })

    /** Como si el aviso hubiera salido hace `dias`. */
    const pasaron = async (tenant, dias) => {
      const { announcedFrom } = await cuota(tenant)
      await Tenant.findByIdAndUpdate(tenant._id, {
        'integrations.subscriptionMercadoPago.announcedAt': enDias(-dias),
        'integrations.subscriptionMercadoPago.announcedFrom': new Date(
          announcedFrom.getTime() - dias * DIA,
        ),
      })
    }

    test('el primer cobro con el aviso cumplido: el próximo si alcanza, y si no el siguiente', () => {
      const hoy = new Date('2027-01-10T12:00:00Z').getTime()
      const desde = proximo => firstChargeAfterNotice(proximo, hoy)?.toISOString().slice(0, 10)

      expect(desde('2027-01-25T12:00:00Z')).toBe('2027-01-25')
      expect(desde('2027-01-25T11:59:59Z')).toBe('2027-02-25')
      expect(desde('2027-01-11T12:00:00Z')).toBe('2027-02-11')
      // Un cobro que todavía se está procesando.
      expect(desde('2027-01-09T12:00:00Z')).toBe('2027-02-09')
      expect(
        firstChargeAfterNotice('2027-01-31T12:00:00Z', new Date('2027-01-20').getTime()),
      ).toEqual(new Date('2027-02-28T12:00:00Z'))
      expect(desde(null)).toBeUndefined()
    })

    test('si renueva antes de los 15 días, paga una vez más la cuota de hoy', async () => {
      const cerca = await suscripto('Cerca', { amountArs: 15000 })
      const { client, montos, fechas } = proveedor({ 'sub-Cerca': 15000 }, { proximo: enDias(5) })
      const notify = jest.fn(async () => ({ success: true }))

      const result = await avisar(client, { notify })

      expect(result).toMatchObject({ announced: 1, deferred: 1, notified: 1, remaining: 0 })
      expect(client.update).not.toHaveBeenCalled()
      const desde = notify.mock.calls[0][0].data.effectiveDate
      expect(desde.getTime()).toBeGreaterThan(Date.now() + 30 * DIA)
      expect(await cuota(cerca)).toMatchObject({ amountArs: 15000, announcedAmountArs: 20000 })
      expect(await estadoDe('starter')).toMatchObject({ scheduled: 1, aligned: 0, pending: 0 })

      // Apretar de nuevo no le manda otro correo.
      await avisar(client, { notify })
      expect(notify).toHaveBeenCalledTimes(1)

      // Antes de esa renovación la auditoría no toca nada.
      await pasaron(cerca, 3)
      fechas.proximo = enDias(2)
      expect(await applyAnnouncedPrices({ Tenant, client })).toMatchObject({ applied: 0 })
      expect(montos['sub-Cerca']).toBe(15000)

      // Renovó con la cuota de hoy: el próximo cobro ya es el anunciado.
      await pasaron(cerca, 4)
      fechas.proximo = enDias(29)
      expect(await applyAnnouncedPrices({ Tenant, client })).toMatchObject({ applied: 1 })
      expect(montos['sub-Cerca']).toBe(20000)
      expect((await cuota(cerca)).amountArs).toBe(20000)

      // Una sola vez.
      client.get.mockClear()
      await applyAnnouncedPrices({ Tenant, client })
      expect(client.get).not.toHaveBeenCalled()

      // Cuando llega la fecha, deja de contar como avisado.
      await pasaron(cerca, 40)
      expect(await estadoDe('starter')).toMatchObject({ scheduled: 0, aligned: 1 })
    })

    test('el reintento de un cobro rechazado no sale aumentado', async () => {
      const cerca = await suscripto('Cerca', { amountArs: 15000 })
      const { client, montos, fechas } = proveedor({ 'sub-Cerca': 15000 }, { proximo: enDias(10) })
      await avisar(client)

      // Pasaron 14 días, el cobro de hoy se rechazó y Mercado Pago lo reintenta en 2: hay
      // más de 15 días desde el aviso, pero no es el cobro que se le anunció.
      await pasaron(cerca, 14)
      fechas.proximo = enDias(2)

      expect(await applyAnnouncedPrices({ Tenant, client })).toEqual({
        applied: 0,
        waiting: 1,
        failed: 0,
      })
      expect(montos['sub-Cerca']).toBe(15000)
    })

    test('si el dueño cambió el precio después del aviso, ese aumento no se cobra', async () => {
      const cerca = await suscripto('Cerca', { amountArs: 15000 })
      const { client, montos, fechas } = proveedor({ 'sub-Cerca': 15000 }, { proximo: enDias(5) })
      await avisar(client)
      await pasaron(cerca, 10)
      fechas.proximo = enDias(26)

      process.env.PLAN_PRICE_ARS_STARTER = '18000'
      await dropStaleAnnouncements({ Tenant, plan: 'starter' })
      expect(await applyAnnouncedPrices({ Tenant, client })).toMatchObject({ applied: 0 })

      // Y volver después a aquel precio necesita otro aviso.
      process.env.PLAN_PRICE_ARS_STARTER = '20000'
      expect(await applyAnnouncedPrices({ Tenant, client })).toMatchObject({ applied: 0 })
      expect(montos['sub-Cerca']).toBe(15000)
      expect(await estadoDe('starter')).toMatchObject({ scheduled: 0, pending: 1 })
    })

    test('el aviso de una suscripción no vale para otra', async () => {
      const cerca = await suscripto('Cerca', { amountArs: 15000 })
      const { client } = proveedor({ 'sub-Cerca': 15000 }, { proximo: enDias(5) })
      await avisar(client)
      await pasaron(cerca, 10)
      await Tenant.findByIdAndUpdate(cerca._id, {
        'integrations.subscriptionMercadoPago.subscriptionId': 'sub-Nueva',
      })
      client.get.mockClear()

      await applyAnnouncedPrices({ Tenant, client })

      expect(client.get).not.toHaveBeenCalled()
      expect(await estadoDe('starter')).toMatchObject({ scheduled: 0, pending: 1 })
    })

    test('si Mercado Pago se cae después del aviso, no se avisa dos veces', async () => {
      const lejos = await suscripto('Lejos', { amountArs: 15000 })
      const { client, montos } = proveedor({ 'sub-Lejos': 15000 })
      const notify = jest.fn(async () => ({ success: true }))
      client.update.mockRejectedValueOnce(Object.assign(new Error('Bad gateway'), { status: 502 }))

      expect(await avisar(client, { notify })).toMatchObject({ retryLater: true, remaining: 0 })
      expect(montos['sub-Lejos']).toBe(15000)

      await avisar(client, { notify })
      expect(notify).toHaveBeenCalledTimes(1)

      expect(await applyAnnouncedPrices({ Tenant, client })).toMatchObject({ applied: 1 })
      expect((await cuota(lejos)).amountArs).toBe(20000)
    })

    test('sin fecha del próximo cobro no se avisa ni se aumenta', async () => {
      await suscripto('SinFecha', { amountArs: 15000, nextBillingAt: null })
      const { client } = proveedor({ 'sub-SinFecha': 15000 }, { proximo: null })
      const notify = jest.fn()

      const result = await avisar(client, { notify })

      expect(result).toMatchObject({ failed: 1, announced: 0 })
      expect(result.failures[0].error).toMatch(/fecha del próximo cobro/)
      expect(notify).not.toHaveBeenCalled()
    })

    test('una baja de precio no espera', async () => {
      const caro = await suscripto('Caro', { amountArs: 25000 })
      const { client, montos } = proveedor({ 'sub-Caro': 25000 }, { proximo: enDias(2) })
      const notify = jest.fn(async () => ({ success: true }))

      expect(await estadoDe('starter')).toMatchObject({ pending: 1, decreasing: 1 })
      const result = await avisar(client, { notify })

      expect(result).toMatchObject({ updated: 1, announced: 0, notified: 1 })
      expect(montos['sub-Caro']).toBe(20000)
      expect((await cuota(caro)).amountArs).toBe(20000)
      expect(notify.mock.calls[0][0].data.effectiveDate).toBeUndefined()
      expect(await estadoDe('starter')).toMatchObject({ aligned: 1, scheduled: 0 })
    })
  })
})

// EL CORREO DEL COBRO QUE FALTA
//
// Hasta el 09/12/2026 un comercio activo sin el cobro de su suscripción solo quedaba en
// el log, y nadie lo lee a diario. Ahora sale un correo, pero la auditoría corre cada hora
// y en cada arranque: tiene que salir una sola vez por suscripción, y no apenas autorizada.
describe('auditoría de suscripciones · el cobro que falta se avisa por correo', () => {
  let notifyChargesStillMissing

  beforeAll(async () => {
    ;({ notifyChargesStillMissing } = await import('../services/subscriptionPaymentService.js'))
  })

  const AHORA = new Date('2026-12-10T12:00:00.000Z').getTime()
  const HORA = 60 * 60 * 1000

  const sinCobro = (nombre, { pre = `pre-${nombre}`, alta, ...extra } = {}) =>
    crearTenant(nombre, {
      subscriptionStatus: 'active',
      plan: 'starter',
      integrations: {
        subscriptionMercadoPago: {
          subscriptionId: pre,
          ...(alta === undefined ? {} : { subscribedAt: alta }),
          ...extra,
        },
      },
    })

  const entrada = (tenant, extra = {}) => ({
    tenantId: String(tenant._id),
    slug: tenant.slug,
    plan: 'starter',
    subscriptionId: tenant.integrations.subscriptionMercadoPago.subscriptionId,
    chargeFromAnotherSubscription: false,
    ...extra,
  })

  const marca = async tenant =>
    (await Tenant.findById(tenant._id).lean()).integrations.subscriptionMercadoPago
      .chargeAlertSubscriptionId

  const correo = () => jest.fn(async () => ({ sent: true }))

  test('recién autorizada no se avisa: el cobro llega en otro aviso', async () => {
    const nuevo = await sinCobro('Nuevo', { alta: new Date(AHORA - 2 * HORA) })
    const notify = correo()

    const r = await notifyChargesStillMissing({
      Tenant,
      tenants: [entrada(nuevo)],
      notify,
      now: AHORA,
    })

    expect(notify).not.toHaveBeenCalled()
    expect(r.notified).toEqual([])
    expect(await marca(nuevo)).toBeNull()
  })

  test('pasado un día se avisa una vez, y la pasada siguiente no lo repite', async () => {
    const viejo = await sinCobro('Viejo', { alta: new Date(AHORA - 25 * HORA) })
    const notify = correo()
    const pasada = () =>
      notifyChargesStillMissing({ Tenant, tenants: [entrada(viejo)], notify, now: AHORA })

    expect((await pasada()).notified).toEqual([String(viejo._id)])
    expect(notify).toHaveBeenCalledWith([expect.objectContaining({ slug: viejo.slug })])
    expect(await marca(viejo)).toBe('pre-Viejo')

    expect((await pasada()).notified).toEqual([])
    expect(notify).toHaveBeenCalledTimes(1)
  })

  test('si el correo no sale, la pasada siguiente lo reintenta', async () => {
    const viejo = await sinCobro('Reintento', { alta: new Date(AHORA - 30 * HORA) })
    const notify = jest
      .fn()
      .mockResolvedValueOnce({ sent: false })
      .mockResolvedValueOnce({ sent: true })
    const pasada = () =>
      notifyChargesStillMissing({ Tenant, tenants: [entrada(viejo)], notify, now: AHORA })

    expect((await pasada()).notified).toEqual([])
    expect(await marca(viejo)).toBeNull()

    expect((await pasada()).notified).toEqual([String(viejo._id)])
    expect(notify).toHaveBeenCalledTimes(2)
  })

  test('otra suscripción del mismo comercio se vuelve a avisar', async () => {
    // Ya se avisó de la anterior; cambió de plan y a la nueva también le falta el cobro.
    const cambio = await sinCobro('Cambio', {
      pre: 'pre-nueva',
      alta: new Date(AHORA - 48 * HORA),
      chargeAlertSubscriptionId: 'pre-vieja',
    })
    const notify = correo()

    const r = await notifyChargesStillMissing({
      Tenant,
      tenants: [entrada(cambio, { chargeFromAnotherSubscription: true })],
      notify,
      now: AHORA,
    })

    expect(r.notified).toEqual([String(cambio._id)])
    expect(await marca(cambio)).toBe('pre-nueva')
  })

  test('sin fecha de alta no hay de qué esperar', async () => {
    const antiguo = await sinCobro('Antiguo')
    const notify = correo()

    const r = await notifyChargesStillMissing({
      Tenant,
      tenants: [entrada(antiguo)],
      notify,
      now: AHORA,
    })

    expect(r.notified).toEqual([String(antiguo._id)])
  })

  test('si se suscribió a otra mientras tanto, la marca no tapa la nueva', async () => {
    const movido = await sinCobro('Movido', { alta: new Date(AHORA - 30 * HORA) })
    const notify = jest.fn(async () => {
      await Tenant.updateOne(
        { _id: movido._id },
        { $set: { 'integrations.subscriptionMercadoPago.subscriptionId': 'pre-otra' } },
      )
      return { sent: true }
    })

    await notifyChargesStillMissing({ Tenant, tenants: [entrada(movido)], notify, now: AHORA })

    expect(await marca(movido)).toBeNull()
  })
})

// La cuenta con la que Henkart les cobra a los comercios. Se prueba contra una base real
// porque el cifrado y el filtro de «quién está suscripto» no se ven con mocks.
describe('cobro de suscripciones · la cuenta que el dueño carga en su panel', () => {
  // El token termina en el número de cuenta.
  const token = cuenta => `APP_USR-1234567890123456-091801-abcdef0123456789-${cuenta}`
  const RENDER = token(111)
  const NUEVA = {
    isEnabled: true,
    publicKey: 'APP_USR-publica-nueva',
    accessToken: token(222),
    webhookSecret: 'clave-secreta-del-webhook',
  }

  const fetchReal = globalThis.fetch
  let ctrl
  let cuentaQueCobra
  let env
  let tokenReal
  let dominioReal
  let cuenta
  let henkart

  const llamar = async (handler, body = {}) => {
    const res = {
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
    }

    await handler(
      { body: { mercadopago: body }, user: { email: 'dueno@henkart.test' } },
      res,
      err => {
        if (err) throw err
      },
    )

    return res
  }

  const guardar = body => llamar(ctrl.updatePlatformPaymentConfig, body)
  const ver = () => llamar(ctrl.getPlatformPaymentConfig)

  const suscribir = (nombre, mercadoPago) =>
    crearTenant(nombre, {
      subscriptionStatus: 'active',
      integrations: { subscriptionMercadoPago: mercadoPago },
    })

  beforeAll(async () => {
    ctrl = await import('../controller/paymentConfigCtrl.js')
    ;({ getPlatformMercadoPagoAccount: cuentaQueCobra } =
      await import('../services/paymentTenantConfigService.js'))
    ;({ env } = await import('../../config/env.js'))
    tokenReal = env.mercadoPago.accessToken
    dominioReal = env.publicBaseDomain
    env.publicBaseDomain = 'plataforma.test'
  })

  afterAll(() => {
    globalThis.fetch = fetchReal
    env.mercadoPago.accessToken = tokenReal
    env.publicBaseDomain = dominioReal
  })

  beforeEach(async () => {
    env.mercadoPago.accessToken = RENDER
    cuenta = { ok: true, status: 200, json: async () => ({ id: 222, nickname: 'HENKART' }) }
    globalThis.fetch = jest.fn(async () => cuenta)

    const { insertedId } = await Tenant.collection.insertOne({
      name: 'Henkart',
      slug: 'henkart',
      status: 'active',
      domains: [{ hostname: 'plataforma.test', status: 'active' }],
      // Las claves de cuando era una tienda: no pueden empezar a cobrar solas.
      integrations: { mercadopago: { isEnabled: true, publicKey: 'APP_USR-de-la-tienda' } },
    })
    henkart = insertedId
  })

  test('sin nada cargado, cobra la de Render', async () => {
    expect(await cuentaQueCobra()).toMatchObject({ source: 'env', accessToken: RENDER })

    const res = await ver()
    expect(res.statusCode).toBe(200)
    expect(res.body.data).toMatchObject({
      charging: { source: 'env' },
      mercadopago: { isEnabled: false, publicKey: '' },
      effectiveCredentials: {
        accessTokenConfigured: true,
        accessTokenSource: 'env',
        webhookSecretConfigured: false,
        webhookSecretSources: [],
      },
      subscribers: 0,
    })
  })

  test('informa si el secreto efectivo del webhook viene de Render sin devolverlo', async () => {
    const anterior = process.env.MP_WEBHOOK_SECRET
    const secreto = 'secreto-global-render-de-prueba-123456'

    process.env.MP_WEBHOOK_SECRET = secreto

    try {
      const res = await ver()

      expect(res.statusCode).toBe(200)
      expect(res.body.data.effectiveCredentials).toMatchObject({
        accessTokenConfigured: true,
        accessTokenSource: 'env',
        webhookSecretConfigured: true,
        webhookSecretSources: ['render'],
      })
      expect(JSON.stringify(res.body)).not.toContain(secreto)
    } finally {
      if (anterior === undefined) delete process.env.MP_WEBHOOK_SECRET
      else process.env.MP_WEBHOOK_SECRET = anterior
    }
  })

  test('al guardarla pasa a cobrar esa, cifrada y sin devolver ningún secreto', async () => {
    const res = await guardar(NUEVA)

    expect(res.statusCode).toBe(200)
    expect(res.body.data).toMatchObject({
      charging: { source: 'panel', accountId: '222', nickname: 'HENKART' },
      mercadopago: { isEnabled: true, hasAccessToken: true, hasWebhookSecret: true },
      effectiveCredentials: {
        accessTokenConfigured: true,
        accessTokenSource: 'panel',
        webhookSecretConfigured: true,
        webhookSecretSources: ['panel'],
      },
    })
    const respuesta = JSON.stringify(res.body)
    expect(respuesta).not.toContain(NUEVA.accessToken)
    expect(respuesta).not.toContain(NUEVA.webhookSecret)

    expect(await cuentaQueCobra()).toEqual({
      source: 'panel',
      accessToken: NUEVA.accessToken,
      publicKey: NUEVA.publicKey,
      webhookSecret: NUEVA.webhookSecret,
    })

    const crudo = await Tenant.collection.findOne({ _id: henkart })
    const guardado = crudo.integrations.platformMercadoPago
    expect(guardado.accessToken).not.toContain('APP_USR')
    expect(guardado.webhookSecret).not.toBe(NUEVA.webhookSecret)
    expect(guardado.updatedByEmail).toBe('dueno@henkart.test')
    // Lo de la tienda queda como estaba.
    expect(crudo.integrations.mercadopago.publicKey).toBe('APP_USR-de-la-tienda')
  })

  test('se puede volver a la de Render sin perder lo cargado', async () => {
    await guardar(NUEVA)
    expect((await guardar({ isEnabled: false })).statusCode).toBe(200)

    expect(await cuentaQueCobra()).toMatchObject({ source: 'env', accessToken: RENDER })

    // Y prenderla de nuevo no pide las claves otra vez.
    const { publicKey } = NUEVA
    expect((await guardar({ isEnabled: true, publicKey })).statusCode).toBe(200)
    expect(await cuentaQueCobra()).toMatchObject({
      source: 'panel',
      accessToken: NUEVA.accessToken,
    })
  })

  test('no deja desactivarla si no hay otra con qué cobrar', async () => {
    await guardar(NUEVA)
    env.mercadoPago.accessToken = ''

    const res = await guardar({ isEnabled: false })

    expect(res.statusCode).toBe(409)
    expect(await cuentaQueCobra()).toMatchObject({ source: 'panel' })
  })

  test.each([
    ['falta el token', { accessToken: '' }, 'MP_CREDENTIALS_INCOMPLETE'],
    ['falta la Public Key', { publicKey: '' }, 'MP_CREDENTIALS_INCOMPLETE'],
    ['falta la clave del webhook', { webhookSecret: '' }, 'MP_CREDENTIALS_INCOMPLETE'],
    ['el token es de prueba', { accessToken: 'TEST-1-2-3' }, 'MP_CREDENTIALS_NOT_PRODUCTION'],
    ['la Public Key es de prueba', { publicKey: 'TEST-1' }, 'MP_CREDENTIALS_NOT_PRODUCTION'],
    ['la clave del webhook está cortada', { webhookSecret: 'corta' }, 'MP_WEBHOOK_SECRET_INVALID'],
  ])('si %s, no guarda nada', async (_, cambio, code) => {
    const res = await guardar({ ...NUEVA, ...cambio })

    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe(code)
    expect(await cuentaQueCobra()).toMatchObject({ source: 'env' })
  })

  test('la Public Key no se cambia sola: va con el token de su aplicación', async () => {
    await guardar(NUEVA)

    const res = await guardar({ isEnabled: true, publicKey: 'APP_USR-de-otra' })

    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe('MP_TOKEN_REQUIRED')
  })

  test.each([
    [
      'es de prueba',
      { ok: true, json: async () => ({ id: 222, nickname: 'TESTUSER1', tags: ['test_user'] }) },
      400,
      'MP_TEST_ACCOUNT_IN_PRODUCTION',
    ],
    ['Mercado Pago no la reconoce', { ok: false, status: 401 }, 400, 'MP_ACCESS_TOKEN_REJECTED'],
    ['Mercado Pago no contesta', { ok: false, status: 500 }, 503, 'MP_ACCOUNT_LOOKUP_FAILED'],
  ])('si la cuenta %s, no guarda', async (_, contesta, status, code) => {
    cuenta = contesta

    const res = await guardar(NUEVA)

    expect(res.statusCode).toBe(status)
    expect(res.body.code).toBe(code)
    expect(await cuentaQueCobra()).toMatchObject({ source: 'env' })
  })

  test('con comercios suscriptos no se cambia de cuenta, ni para volver a la de Render', async () => {
    await suscribir('Suscripto', { subscriptionId: 'pre-1', status: 'authorized' })

    const res = await guardar(NUEVA)
    expect(res.statusCode).toBe(409)
    expect(res.body.code).toBe('MP_ACCOUNT_HAS_SUBSCRIBERS')
    expect(res.body.message).toContain('1 comercio suscripto')
    expect(await cuentaQueCobra()).toMatchObject({ source: 'env' })

    await Tenant.collection.deleteMany({ slug: /^suscripto/ })
    await guardar(NUEVA)
    await suscribir('Suscripto', { subscriptionId: 'pre-1', status: 'authorized' })

    expect((await guardar({ isEnabled: false })).statusCode).toBe(409)
    expect(await cuentaQueCobra()).toMatchObject({ source: 'panel' })
  })

  test('con comercios suscriptos sí se renuevan las claves de la misma cuenta', async () => {
    await suscribir('Suscripto', { subscriptionId: 'pre-1', status: 'authorized' })

    const res = await guardar({ ...NUEVA, accessToken: token(111) })

    expect(res.statusCode).toBe(200)
    expect(res.body.data.subscribers).toBe(1)
  })

  test('una suscripción cancelada no impide cambiar; una sin dar de baja, sí', async () => {
    await suscribir('Cancelado', { subscriptionId: 'pre-1', status: 'cancelled' })
    expect((await guardar(NUEVA)).statusCode).toBe(200)

    await suscribir('Pendiente', {
      subscriptionId: 'pre-2',
      status: 'cancelled',
      toCancelSubscriptionIds: ['pre-vieja'],
    })
    expect((await guardar({ isEnabled: false })).statusCode).toBe(409)
  })

  test('sin la cuenta de Henkart no se guarda en ninguna otra', async () => {
    await Tenant.collection.deleteMany({})
    await crearTenant('Comercio')

    expect((await ver()).statusCode).toBe(404)
    expect((await guardar(NUEVA)).statusCode).toBe(404)
    expect(await cuentaQueCobra()).toMatchObject({ source: 'env' })
  })

  test('la pantalla abre aunque Mercado Pago no conteste', async () => {
    cuenta = { ok: false, status: 500 }

    const res = await ver()

    expect(res.statusCode).toBe(200)
    expect(res.body.data.charging).toEqual({
      source: 'env',
      accountId: '111',
      nickname: null,
      verified: false,
    })
  })

  test('las dos rutas están detrás del dueño de la plataforma', async () => {
    const { default: router } = await import('../routes/platformRoutes.js')
    const rutas = router.stack.filter(layer => layer.route?.path === '/subscription-account')
    const gate = router.stack.findIndex(layer => !layer.route)

    expect(rutas.map(layer => layer.route.methods)).toEqual([{ get: true }, { put: true }])
    expect(gate).toBeGreaterThanOrEqual(0)
    expect(gate).toBeLessThan(router.stack.indexOf(rutas[0]))
  })
})
