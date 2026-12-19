// 📁 src/test/storePause.test.js
//
// La tienda de quien no paga se pausa a los 7 días del primer aviso, y vuelve al pagar.
//
// Lo caro de equivocar acá es cortarle las ventas a quien está al día, así que la mitad de
// estas pruebas fija quién NO se pausa.

import { jest } from '@jest/globals'
import mongoose from 'mongoose'
import request from 'supertest'
import { crearMongoEnMemoria } from './testDB.js'

const { default: app } = await import('../../app.js')
const { default: Tenant } = await import('../models/tenantModel.js')
const { createTestTenant, createTestUser, getCSRFToken } = await import('./testSetup.js')
const { isStorePaused, runStorePauseCycle } =
  await import('../services/platform/storePauseService.js')

const DIA = 24 * 60 * 60 * 1000
const enDias = dias => new Date(Date.now() + dias * DIA)

let mongod

beforeAll(async () => {
  mongod = await crearMongoEnMemoria()
  await mongoose.connect(mongod.getUri())
}, 180000)

afterAll(async () => {
  await mongoose.disconnect()
  if (mongod) await mongod.stop()
})

beforeEach(async () => {
  await Tenant.deleteMany({})
})

afterEach(() => {
  delete process.env.STORE_PAUSE_ENABLED
  delete process.env.AI_BILLING_EXEMPT_TENANT_IDS
})

const crear = async cambios => {
  const creado = await createTestTenant()
  await Tenant.updateOne({ _id: creado.tenant._id }, { $set: cambios })
  const { user, token } = await createTestUser({ tenantId: creado.tenant._id, role: 'admin' })

  return { ...creado, id: creado.tenant._id, email: user.email, token }
}

const leer = id => Tenant.findById(id).lean()
const correoOk = () => jest.fn().mockResolvedValue({ success: true })

const PRUEBA_VENCIDA = () => ({ subscriptionStatus: 'trialing', trialEndsAt: enDias(-1) })
// Avisada hace 8 días y con la fecha cumplida.
const PAUSADA = () => ({
  ...PRUEBA_VENCIDA(),
  'storePause.firstNoticeAt': enDias(-8),
  'storePause.pauseAt': enDias(-1),
})
// Sin el aviso: lo que dejaba la primera versión si el correo fallaba.
const EN_PAUSA = () => ({ ...PRUEBA_VENCIDA(), 'storePause.pauseAt': enDias(-1) })

const cobrado = hace => ({
  'integrations.subscriptionMercadoPago.lastPaymentAmountArs': 12000,
  'integrations.subscriptionMercadoPago.lastPaymentAmountAt': enDias(-hace),
})

describe('quién entra en la cuenta de los 7 días', () => {
  test.each([
    ['prueba vencida', PRUEBA_VENCIDA()],
    ['cobro rechazado', { subscriptionStatus: 'past_due', subscriptionPastDueAt: enDias(-2) }],
    ['cobro rechazado sin fecha', { subscriptionStatus: 'past_due' }],
    ['cancelada sin haber pagado nunca', { subscriptionStatus: 'cancelled' }],
    [
      'cancelada, con el mes pagado ya terminado',
      { subscriptionStatus: 'cancelled', ...cobrado(40) },
    ],
  ])('%s: queda programada a 7 días y se le avisa', async (_caso, cambios) => {
    const { id, email } = await crear(cambios)
    const notify = correoOk()

    await runStorePauseCycle({ notify })

    const tenant = await leer(id)
    const dias = (tenant.storePause.pauseAt - Date.now()) / DIA
    expect(dias).toBeGreaterThan(6.99)
    expect(dias).toBeLessThanOrEqual(7)
    expect(isStorePaused(tenant)).toBe(false)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0]).toMatchObject({ to: email, template: 'store-pause-warning' })
  })

  test.each([
    ['al día', { subscriptionStatus: 'active' }],
    ['en prueba', { subscriptionStatus: 'trialing', trialEndsAt: enDias(3) }],
    ['en prueba sin fecha', { subscriptionStatus: 'trialing', trialEndsAt: null }],
    [
      'pausada en Mercado Pago, con el período pagado',
      { subscriptionStatus: 'past_due', subscriptionPastDueAt: enDias(5) },
    ],
    ['cancelada, con el mes todavía pago', { subscriptionStatus: 'cancelled', ...cobrado(10) }],
    [
      'cancelada, con el período de Mercado Pago más largo que un mes',
      {
        subscriptionStatus: 'cancelled',
        ...cobrado(30),
        'integrations.subscriptionMercadoPago.currentPeriodEnd': enDias(2),
      },
    ],
    ['suspendida por la plataforma', { ...PRUEBA_VENCIDA(), status: 'suspended' }],
  ])('%s: no se toca ni se le escribe', async (_caso, cambios) => {
    const { id } = await crear(cambios)
    const notify = correoOk()

    await runStorePauseCycle({ notify })

    expect((await leer(id)).storePause?.pauseAt ?? null).toBeNull()
    expect(notify).not.toHaveBeenCalled()
  })

  test('una cuenta exenta no se pausa aunque tenga la fecha cumplida', async () => {
    const { id } = await crear(PAUSADA())
    const notify = correoOk()
    process.env.AI_BILLING_EXEMPT_TENANT_IDS = String(id)

    await runStorePauseCycle({ notify })

    expect(notify).not.toHaveBeenCalled()
    expect(isStorePaused(await leer(id))).toBe(false)
  })
})

describe('los avisos', () => {
  test('salen tres, una sola vez cada uno: hoy, dos días antes y al pausarse', async () => {
    const { id } = await crear(PRUEBA_VENCIDA())
    const notify = correoOk()
    const pasada = dias => runStorePauseCycle({ notify, now: Date.now() + dias * DIA })

    await pasada(0)
    await pasada(1)
    expect(notify).toHaveBeenCalledTimes(1)

    await pasada(5.5)
    await pasada(6)
    expect(notify).toHaveBeenCalledTimes(2)

    await pasada(7.1)
    await pasada(8)
    expect(notify.mock.calls.map(([correo]) => correo.template)).toEqual([
      'store-pause-warning',
      'store-pause-warning',
      'store-paused',
    ])
    expect(isStorePaused(await leer(id), Date.now() + 7.1 * DIA)).toBe(true)
  })

  test('dos pasadas a la vez mandan un solo correo', async () => {
    await crear(PRUEBA_VENCIDA())
    const notify = correoOk()

    await Promise.all([runStorePauseCycle({ notify }), runStorePauseCycle({ notify })])
    await runStorePauseCycle({ notify })

    expect(notify).toHaveBeenCalledTimes(1)
  })

  test('si el primer correo no sale, los 7 días no empiezan a correr', async () => {
    const { id } = await crear(PRUEBA_VENCIDA())
    const notify = jest
      .fn()
      .mockResolvedValueOnce({ success: false, error: 'sin cupo' })
      .mockResolvedValue({ success: true })

    expect(await runStorePauseCycle({ notify })).toMatchObject({ scheduled: 0, failed: 1 })
    expect((await leer(id)).storePause?.pauseAt ?? null).toBeNull()

    // Diez días después sale por fin: recién ahí empiezan los 7.
    const luego = Date.now() + 10 * DIA
    expect(await runStorePauseCycle({ notify, now: luego })).toMatchObject({ scheduled: 1 })

    const tenant = await leer(id)
    expect(tenant.storePause.pauseAt.getTime()).toBe(luego + 7 * DIA)
    expect(isStorePaused(tenant, luego + DIA)).toBe(false)
  })

  test('un recordatorio que no sale se reintenta y la fecha no se mueve', async () => {
    const { id } = await crear(PRUEBA_VENCIDA())
    await runStorePauseCycle({ notify: correoOk() })
    const { pauseAt } = (await leer(id)).storePause
    const notify = jest
      .fn()
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValue({ success: true })

    expect(await runStorePauseCycle({ notify, now: Date.now() + 6 * DIA })).toMatchObject({
      failed: 1,
    })
    expect(await runStorePauseCycle({ notify, now: Date.now() + 6 * DIA })).toMatchObject({
      notified: 1,
    })
    expect((await leer(id)).storePause.pauseAt).toEqual(pauseAt)
  })

  test('sin a quién escribirle no se pausa', async () => {
    const creado = await createTestTenant()
    await Tenant.updateOne({ _id: creado.tenant._id }, { $set: EN_PAUSA() })
    const notify = correoOk()

    await runStorePauseCycle({ notify })

    expect(notify).not.toHaveBeenCalled()
    expect(isStorePaused(await leer(creado.tenant._id))).toBe(false)
  })

  test('la limpieza no borra un primer aviso que otra pasada mandó en el medio', async () => {
    const { id } = await crear(EN_PAUSA())
    const notify = correoOk()

    // La otra pasada lee la fecha vieja sin aviso, y antes de limpiarla esta ya avisó.
    const leido = await Tenant.findOne({ _id: id }).lean()
    const original = Tenant.find.bind(Tenant)
    const espia = jest.spyOn(Tenant, 'find').mockImplementationOnce(filtro => {
      const consulta = original(filtro)
      consulta.cursor = () =>
        (async function* () {
          await runStorePauseCycle({ notify })
          yield leido
        })()
      return consulta
    })

    const segundo = correoOk()
    try {
      await runStorePauseCycle({ notify: segundo })
    } finally {
      espia.mockRestore()
    }

    const tenant = await leer(id)
    // Sin la guarda, la limpieza borraba la cuenta y salía un segundo primer aviso.
    expect(notify).toHaveBeenCalledTimes(1)
    expect(segundo).not.toHaveBeenCalled()
    expect(tenant.storePause.firstNoticeAt).toBeTruthy()
    expect(tenant.storePause.pauseAt.getTime()).toBeGreaterThan(Date.now() + 6 * DIA)
  })

  test('una fecha de pausa sin aviso entregado no pausa, y se reprograma al avisar', async () => {
    // Lo que pudo dejar la primera versión cuando el correo fallaba.
    const { id } = await crear(EN_PAUSA())
    expect(isStorePaused(await leer(id))).toBe(false)

    await runStorePauseCycle({ notify: correoOk() })

    const tenant = await leer(id)
    expect(tenant.storePause.pauseAt.getTime()).toBeGreaterThan(Date.now() + 6 * DIA)
    expect(isStorePaused(tenant)).toBe(false)
  })

  test('cancelar a mitad del plazo no lo estira', async () => {
    const { id } = await crear({
      subscriptionStatus: 'past_due',
      subscriptionPastDueAt: enDias(-2),
    })
    const notify = correoOk()
    await runStorePauseCycle({ notify })
    const { pauseAt } = (await leer(id)).storePause

    await Tenant.updateOne({ _id: id }, { subscriptionStatus: 'cancelled' })
    await runStorePauseCycle({ notify })

    expect((await leer(id)).storePause.pauseAt).toEqual(pauseAt)
    expect(notify).toHaveBeenCalledTimes(1)
  })

  test('quien pagó y volvió a cancelar sin pasar por una pasada queda limpio', async () => {
    const { id } = await crear({ ...PAUSADA(), subscriptionStatus: 'cancelled', ...cobrado(1) })
    const notify = correoOk()

    expect(await runStorePauseCycle({ notify })).toMatchObject({ cleared: 1 })
    expect((await leer(id)).storePause?.pauseAt ?? null).toBeNull()
    expect(notify).not.toHaveBeenCalled()

    // Cuando se le termina el mes pagado, arranca una cuenta nueva y completa.
    const finDelMes = Date.now() + 31 * DIA
    await runStorePauseCycle({ notify, now: finDelMes })
    expect(isStorePaused(await leer(id), finDelMes + DIA)).toBe(false)
    expect(notify.mock.calls[0][0].template).toBe('store-pause-warning')
  })

  test('un cobro después del aviso termina la cuenta aunque vuelva a deber', async () => {
    const { id } = await crear({ ...PAUSADA(), subscriptionStatus: 'past_due', ...cobrado(1) })

    expect(isStorePaused(await leer(id))).toBe(false)
  })

  test('quien pagó queda limpio: si vuelve a deber, tiene otros 7 días', async () => {
    const { id } = await crear({ ...PAUSADA(), subscriptionStatus: 'active' })
    const notify = correoOk()

    expect(await runStorePauseCycle({ notify })).toMatchObject({ cleared: 1 })
    await Tenant.updateOne({ _id: id }, { subscriptionStatus: 'past_due' })
    await runStorePauseCycle({ notify })

    expect((await leer(id)).storePause.pauseAt.getTime()).toBeGreaterThan(Date.now() + 6 * DIA)
  })
})

describe('con la tienda en pausa', () => {
  const pedir = async ({ shopDomain, token }, metodo, ruta) => {
    const { csrfToken, csrfCookie } = await getCSRFToken(shopDomain)

    return request(app)
      [metodo](ruta)
      .set('Authorization', `Bearer ${token}`)
      .set('x-tenant-domain', shopDomain)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({})
  }

  const VENTAS = [
    '/api/user/cart',
    '/api/coupons/validate',
    '/api/coupons/apply',
    '/api/order/create',
    '/api/payments/process',
    '/api/ai-webchat/message',
  ]

  test.each(VENTAS)('no se puede vender: %s', async ruta => {
    const comercio = await crear(PAUSADA())

    const res = await pedir(comercio, 'post', ruta)

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('STORE_PAUSED')
  })

  test.each(VENTAS)('al día, la misma ruta no se frena: %s', async ruta => {
    const comercio = await crear({ subscriptionStatus: 'active' })

    const res = await pedir(comercio, 'post', ruta)

    expect(res.status).not.toBe(404)
    expect(res.body.code).not.toBe('STORE_PAUSED')
  })

  test('quien ya compró sigue viendo sus pedidos', async () => {
    const res = await pedir(await crear(PAUSADA()), 'get', '/api/order/my-orders')

    expect(res.status).toBe(200)
  })

  test('la tienda se entera, sin decir el motivo, y al pagar vende en el acto', async () => {
    const comercio = await crear(PAUSADA())
    const resolver = () =>
      request(app).get('/api/tenants/resolve').query({ domain: comercio.shopDomain })

    // Deja al comercio en la caché de dominios, todavía en pausa.
    expect((await pedir(comercio, 'post', '/api/user/cart')).body.code).toBe('STORE_PAUSED')
    const antes = await resolver()
    expect(antes.body.data.storePaused).toBe(true)
    expect(antes.body.data).not.toHaveProperty('subscriptionStatus')

    await Tenant.updateOne({ _id: comercio.id }, { subscriptionStatus: 'active' })

    expect((await resolver()).body.data.storePaused).toBe(false)
    expect((await pedir(comercio, 'post', '/api/user/cart')).body.code).not.toBe('STORE_PAUSED')
  })

  test('el panel sigue abierto y avisa', async () => {
    const { adminDomain, token } = await crear(PAUSADA())

    const res = await request(app)
      .get('/api/tenants/me/settings')
      .set('Authorization', `Bearer ${token}`)
      .set('x-tenant-domain', adminDomain)

    expect(res.status).toBe(200)
    expect(res.body.data.storePause.paused).toBe(true)
  })

  test('STORE_PAUSE_ENABLED=false reabre todo y no manda avisos', async () => {
    const { id } = await crear(PAUSADA())
    const notify = correoOk()
    process.env.STORE_PAUSE_ENABLED = 'false'

    await runStorePauseCycle({ notify })

    expect(notify).not.toHaveBeenCalled()
    expect(isStorePaused(await leer(id))).toBe(false)
  })
})
