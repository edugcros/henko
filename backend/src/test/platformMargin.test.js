// 📁 src/test/platformMargin.test.js
//
// El margen por comercio: lo que paga menos lo que cuesta.
//
// POR QUÉ APARECE AHORA
//
// Este reporte existía sin ninguna prueba, y se le cambió la FUENTE del costo
// de IA: leía AiUsage.estimatedCostUsd —una proyección que otro proceso
// reconstruye cada hora desde el libro— y ahora lee el libro directamente.
//
// Un margen calculado contra un número que un proceso de fondo corrige cambia
// solo, sin que pase nada en el negocio, y hace que dos pantallas del mismo
// panel den cifras distintas para el mismo comercio. Esa es la propiedad que
// estas pruebas fijan, junto con las dos que hacían falta para poder actuar:
// el margen en PORCENTAJE y la marca de quién no es rentable.
//
// Contra base real porque todo el reporte son agregaciones cruzando comercios
// con el plugin de aislamiento salteado a propósito.

import { jest } from '@jest/globals'
import mongoose from 'mongoose'
import { crearMongoEnMemoria, runAsPlatformOwner } from './testDB.js'

process.env.AI_AGENT_SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64url')
// Precios y cambio fijos: sin esto las cuentas esperadas dependerían del
// entorno y el test diría cosas distintas en cada máquina.
process.env.PLAN_PRICE_ARS_STARTER = '10000'
process.env.PLAN_PRICE_ARS_PRO = '40000'
process.env.USD_ARS_RATE = '1000'
// Los costos fijos de plataforma se restan una sola vez del total. En cero para
// que el total del test sea la suma de los márgenes y nada más.
process.env.PLATFORM_INFRA_MONTHLY_COST_USD = '0'
process.env.PLATFORM_STORAGE_MONTHLY_COST_USD = '0'
// IVA, comisión e impuestos de Google en cero: así las cuentas de cada prueba son
// precio menos costo. Las de lo cobrado (abajo) los ponen en sus valores reales.
process.env.PLAN_PRICE_TAX_RATE = '0'
process.env.SUBSCRIPTION_PAYMENT_FEE_RATE = '0'
process.env.AI_PROVIDER_TAX_RATE = '0'

const { default: Tenant } = await import('../models/tenantModel.js')
const { default: AiConsumptionLedger, LEDGER_EVENT } =
  await import('../models/aiConsumptionLedgerModel.js')
const { default: AiUsage } = await import('../models/aiUsageModel.js')
const { default: Order } = await import('../models/orderModel.js')
const { default: User } = await import('../models/userModel.js')
const { default: AiCartRecovery } = await import('../models/aiCartRecoveryModel.js')
const { default: WishlistPromotionNotification } =
  await import('../models/wishlistPromotionNotificationModel.js')
const { getPlatformMarginReport: getPlatformMarginReportRaw } = await import('../services/platform/platformMarginService.js')
const { getPlanCommitment } = await import('../services/ai/aiPlanPolicy.js')
const getPlatformMarginReport = (...args) =>
  runAsPlatformOwner(() => getPlatformMarginReportRaw(...args))
const { updateTenantStatus, getUsdRate, deleteTenant, updateAiBudget, updateAiSwitch } =
  await import('../controller/platformCtrl.js')
const { getPlanPrices, applyPlanPrice, updatePlanPrice, updateUsdRate, updateTenantAiPolicy } =
  await import('../controller/platformCtrl.js')
const { updateFixedCost, updateRevenueAssumption } = await import('../controller/platformCtrl.js')
const {
  getPlanBaseCredits,
  getPlanPriceFloorArs,
  getRevenueAssumptions,
  getRevenueFxRate,
  setRevenueFxRate,
} = await import('../services/ai/aiPlanPolicy.js')
const { setPlatformAiOverride } = await import('../services/ai/platformAiSettingService.js')
const { default: PlatformAiSetting, PLATFORM_AI_SETTINGS } = await import(
  '../models/platformAiSettingModel.js',
)
const { getCurrentPeriod } = await import('../services/ai/aiPeriod.js')
const { refreshPlatformAiSettings } = await import('../services/ai/platformAiSettingService.js')
const { env } = await import('../../config/env.js')
const { default: Product } = await import('../models/productModel.js')
const { runTenantPurge, purgeOrphanTenantData, DIAS_HASTA_LA_PURGA } = await import(
  '../services/platform/tenantPurgeService.js'
)

const PERIODO = getCurrentPeriod()

const RENTABLE = new mongoose.Types.ObjectId('64b7f00000000000000000c1')
const CARO = new mongoose.Types.ObjectId('64b7f00000000000000000c2')

let mongod

// Activo con un cobro verificado de este mes, del precio de catálogo: el ingreso se
// reconoce solo con un cobro (importe + fecha). Un test que pasa `mercadoPago` decide él.
const cobradoAlCatalogo = plan => ({
  lastPaymentAmountArs: Number(process.env[`PLAN_PRICE_ARS_${String(plan).toUpperCase()}`]) || null,
  lastPaymentAmountAt: new Date(),
})

const crearComercio = (
  id,
  { name, plan, mercadoPago = cobradoAlCatalogo(plan), subscriptionStatus = 'active' },
) =>
  Tenant.collection.insertOne({
    _id: id,
    name,
    // El slug es único en la colección: sin él, dos comercios del mismo test
    // chocan por `slug: null` y el fallo no dice nada del margen.
    slug: name.toLowerCase().replace(/\s+/g, '-'),
    plan,
    status: 'active',
    subscriptionStatus,
    ...(mercadoPago ? { integrations: { subscriptionMercadoPago: mercadoPago } } : {}),
    createdAt: new Date(),
    updatedAt: new Date(),
  })

const asentar = ({ tenantId, costUsd, tenantProviderCostUsd = null, keySource = 'platform' }) =>
  AiConsumptionLedger.collection.insertOne({
    tenantId,
    period: PERIODO,
    event: LEDGER_EVENT.CONSUMED,
    metric: 'agentTokens',
    unit: 'tokens',
    amount: 1000,
    costUsd,
    ...(tenantProviderCostUsd === null ? {} : { tenantProviderCostUsd }),
    keySource,
    createdAt: new Date(),
    updatedAt: new Date(),
  })

beforeAll(async () => {
  mongod = await crearMongoEnMemoria()
  await mongoose.connect(mongod.getUri())
}, 180000)

afterAll(async () => {
  await mongoose.disconnect()
  await mongod.stop()
})

beforeEach(async () => {
  await Tenant.collection.deleteMany({})
  await AiConsumptionLedger.collection.deleteMany({})
  await AiUsage.collection.deleteMany({})
  // Cada escenario económico utiliza la tasa de entorno de este test; no debe
  // heredar un override manual creado por la suite de procedencia del FX.
  await PlatformAiSetting.collection.deleteMany({
    setting: PLATFORM_AI_SETTINGS.USD_ARS_RATE,
  })
})

describe('de dónde sale el costo de IA', () => {
  test('sale del LIBRO y no del contador agregado', async () => {
    // ESTA ES LA PROPIEDAD. El contador dice una cosa y el libro otra —que es
    // exactamente el estado que la auditoría contable existe para corregir— y
    // el margen tiene que seguir al libro, que es la fuente declarada.
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })

    // El libro: USD 2.
    await asentar({ tenantId: RENTABLE, costUsd: 2 })

    // El contador, desviado: USD 9. Si el margen lo leyera, daría $1.000.
    await AiUsage.collection.insertOne({
      tenantId: RENTABLE,
      period: PERIODO,
      estimatedCostUsd: 9,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = reporte.tenants.find(t => String(t.tenantId) === String(RENTABLE))

    // USD 2 × 1.000 = $2.000 de costo, sobre un plan de $10.000.
    expect(fila.aiCostArs).toBe(2000)
    expect(fila.estimatedMarginArs).toBe(8000)
    expect(reporte.totals.usdToArsRate).toBe(1000)
    expect(reporte.totals.usdToArsBaseCurrency).toBe('USD')
    expect(reporte.totals.usdToArsQuoteCurrency).toBe('ARS')
    expect(reporte.totals.usdToArsRateSource).toBe('environment')
    expect(reporte.totals.usdToArsRateVerified).toBe(false)
  })

  test('el consumo con key propia del comercio NO entra al margen', async () => {
    // Lo paga el comercio contra Google. Cargárselo a Henkart mostraría como
    // ruinoso justamente al comercio que no le cuesta nada.
    await crearComercio(RENTABLE, { name: 'Con key propia', plan: 'starter' })

    await asentar({
      tenantId: RENTABLE,
      costUsd: 0,
      tenantProviderCostUsd: 7,
      keySource: 'tenant',
    })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = reporte.tenants.find(t => String(t.tenantId) === String(RENTABLE))

    expect(fila.aiCostArs).toBe(0)
    expect(fila.estimatedMarginArs).toBe(10000)
  })

  test('un comercio sin consumo tiene costo cero, no queda afuera', async () => {
    // El libro solo tiene filas de quien consumió. Un comercio que pagó y no
    // usó nada es el más rentable de todos y tiene que verse.
    await crearComercio(RENTABLE, { name: 'Sin uso', plan: 'pro' })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = reporte.tenants.find(t => String(t.tenantId) === String(RENTABLE))

    expect(fila.aiCostArs).toBe(0)
    expect(fila.estimatedMarginArs).toBe(40000)
  })

  test('lo que gastó un comercio dado de baja lo paga Henkart: entra al total', async () => {
    // Producción, 2026-12: un comercio dado de baja tenía gasto de IA en el
    // reporte de gasto y el margen no lo contaba.
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await crearComercio(CARO, { name: 'Caro', plan: 'starter' })
    await Tenant.collection.updateOne({ _id: CARO }, { $set: { status: 'deleted' } })

    await asentar({ tenantId: RENTABLE, costUsd: 2 })
    await asentar({ tenantId: CARO, costUsd: 3 })

    const reporte = await getPlatformMarginReport(PERIODO)
    const { totals } = reporte

    // Sin fila: no paga ni se le puede hacer nada.
    expect(reporte.tenants.map(t => String(t.tenantId))).toEqual([String(RENTABLE)])
    // USD 3 × 1.000, con el impuesto de Google apagado en este archivo.
    expect(totals.deletedTenantsAiCostArs).toBe(3000)
    expect(totals.totalAiCostArs).toBe(2000 + 3000)
    expect(totals.totalEstimatedMarginArs).toBe(
      8000 - 3000 - totals.infraCostArs - totals.storageCostArs,
    )
  })

  test('también cuenta lo de un comercio que ya no existe', async () => {
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await asentar({ tenantId: new mongoose.Types.ObjectId(), costUsd: 1 })

    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.deletedTenantsAiCostArs).toBe(1000)
    expect(totals.totalAiCostArs).toBe(1000)
  })

  test('sin bajas, el total es la suma de las filas', async () => {
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await asentar({ tenantId: RENTABLE, costUsd: 2 })

    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.deletedTenantsAiCostArs).toBe(0)
    expect(totals.deletedTenantsCommunicationsCostArs).toBe(0)
    expect(totals.totalAiCostArs).toBe(2000)
  })
})

// Los correos los paga Henkart; WhatsApp sale con la cuenta de Meta de cada comercio.
describe('lo que cuestan las comunicaciones', () => {
  const ahora = () => new Date()

  beforeEach(async () => {
    // USD 0,01 por correo = ARS 10 al cambio del archivo: cuentas legibles.
    process.env.EMAIL_COST_USD_PER_SEND = '0.01'
    await Order.collection.deleteMany({})
    await AiCartRecovery.collection.deleteMany({})
    await WishlistPromotionNotification.collection.deleteMany({})
  })

  afterEach(() => {
    delete process.env.EMAIL_COST_USD_PER_SEND
  })

  const recuperacion = (tenantId, channel) =>
    AiCartRecovery.collection.insertOne({ tenantId, channel, status: 'sent', sentAt: ahora() })

  test('WhatsApp se informa como volumen pero no es costo de Henkart', async () => {
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    for (let i = 0; i < 3; i += 1) await recuperacion(RENTABLE, 'whatsapp')

    const { tenants } = await getPlatformMarginReport(PERIODO)

    expect(tenants[0].whatsappSends).toBe(3)
    expect(tenants[0].communicationsCostArs).toBe(0)
  })

  test('cuenta el aviso al dueño y las promociones de la lista de deseos', async () => {
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await Order.collection.insertOne({
      tenantId: RENTABLE,
      emailSent: true,
      adminEmailSent: true,
      createdAt: ahora(),
    })
    await WishlistPromotionNotification.collection.insertOne({
      tenantId: RENTABLE,
      status: 'sent',
      sentAt: ahora(),
    })
    await WishlistPromotionNotification.collection.insertOne({
      tenantId: RENTABLE,
      // Otra promoción: el índice único es por comercio, cliente, producto y promoción.
      promotionId: 'otra',
      status: 'failed',
      sentAt: null,
    })
    await recuperacion(RENTABLE, 'email')

    const { tenants } = await getPlatformMarginReport(PERIODO)

    // Comprador + dueño + lista de deseos + recuperación. El que falló no salió.
    expect(tenants[0].emailSends).toBe(4)
    expect(tenants[0].communicationsCostArs).toBe(40)
  })

  test('toma el mayor entre lo que contó el envío y lo que dejaron las fuentes', async () => {
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await crearComercio(CARO, { name: 'Caro', plan: 'starter' })
    // Rentable: el contador vio también verificaciones y contraseñas.
    await AiUsage.collection.insertOne({ tenantId: RENTABLE, period: PERIODO, emailSends: 10 })
    await recuperacion(RENTABLE, 'email')
    // Caro: el contador empezó a mitad de mes y vio menos que las órdenes.
    await AiUsage.collection.insertOne({ tenantId: CARO, period: PERIODO, emailSends: 1 })
    await Order.collection.insertMany([
      { tenantId: CARO, emailSent: true, createdAt: ahora() },
      { tenantId: CARO, emailSent: true, createdAt: ahora() },
      { tenantId: CARO, emailSent: true, createdAt: ahora() },
    ])

    const { tenants } = await getPlatformMarginReport(PERIODO)
    const de = id => tenants.find(t => String(t.tenantId) === String(id))

    expect(de(RENTABLE).emailSends).toBe(10)
    expect(de(CARO).emailSends).toBe(3)
  })

  test('los correos de un comercio dado de baja entran al total', async () => {
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await AiUsage.collection.insertOne({
      tenantId: new mongoose.Types.ObjectId(),
      period: PERIODO,
      emailSends: 5,
    })

    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.deletedTenantsCommunicationsCostArs).toBe(50)
    expect(totals.totalCommunicationsCostArs).toBe(50)
  })
})

describe('rentabilidad agrupada por plan', () => {
  test('asigna infraestructura por ingreso neto y calcula resultado operativo por plan', async () => {
    const previous = {
      infra: process.env.PLATFORM_INFRA_MONTHLY_COST_USD,
      storage: process.env.PLATFORM_STORAGE_MONTHLY_COST_USD,
    }
    process.env.PLATFORM_INFRA_MONTHLY_COST_USD = '1'
    process.env.PLATFORM_STORAGE_MONTHLY_COST_USD = '1'

    try {
      await crearComercio(RENTABLE, { name: 'Starter rentable', plan: 'starter' })
      await crearComercio(CARO, { name: 'Pro rentable', plan: 'pro' })
      await asentar({ tenantId: RENTABLE, costUsd: 2 })
      await asentar({ tenantId: CARO, costUsd: 1 })

      const { totals } = await getPlatformMarginReport(PERIODO)

      expect(totals.byPlan.starter).toMatchObject({
        tenantCount: 1,
        revenueRecognizedSubscriptionCount: 1,
        grossPlanRevenueArs: 10000,
        netPlanRevenueArs: 10000,
        aiCostArs: 2000,
        contributionMarginArs: 8000,
        sharedFixedCostAllocationArs: 400,
        operatingResultArs: 7600,
        averageContributionMarginPerRevenueRecognizedSubscriptionArs: 8000,
      })
      expect(totals.byPlan.pro).toMatchObject({
        tenantCount: 1,
        revenueRecognizedSubscriptionCount: 1,
        grossPlanRevenueArs: 40000,
        netPlanRevenueArs: 40000,
        aiCostArs: 1000,
        contributionMarginArs: 39000,
        sharedFixedCostAllocationArs: 1600,
        operatingResultArs: 37400,
      })
      expect(totals.totalContributionMarginArs).toBe(47000)
      expect(totals.totalSharedFixedCostsArs).toBe(2000)
      expect(totals.totalEstimatedMarginArs).toBe(45000)
      expect(totals.unallocatedSharedFixedCostsArs).toBe(0)
    } finally {
      if (previous.infra === undefined) delete process.env.PLATFORM_INFRA_MONTHLY_COST_USD
      else process.env.PLATFORM_INFRA_MONTHLY_COST_USD = previous.infra
      if (previous.storage === undefined) delete process.env.PLATFORM_STORAGE_MONTHLY_COST_USD
      else process.env.PLATFORM_STORAGE_MONTHLY_COST_USD = previous.storage
    }
  })

  test('el gasto de un comercio sin precio se descuenta del resultado global y se informa', async () => {
    const previous = process.env.PLAN_PRICE_ARS_STARTER
    delete process.env.PLAN_PRICE_ARS_STARTER

    try {
      await crearComercio(RENTABLE, { name: 'Starter sin precio', plan: 'starter' })
      await asentar({ tenantId: RENTABLE, costUsd: 2 })

      const { tenants, totals } = await getPlatformMarginReport(PERIODO)
      const fila = tenants.find(t => String(t.tenantId) === String(RENTABLE))

      expect(fila.chargedPriceArs).toBeNull()
      expect(fila.estimatedMarginArs).toBeNull()
      expect(fila.contributionMarginArs).toBe(-2000)
      expect(totals.unpricedTenantCount).toBe(1)
      expect(totals.unpricedTenantCostArs).toBe(2000)
      expect(totals.totalContributionMarginArs).toBe(-2000)
      expect(totals.totalEstimatedMarginArs).toBe(-2000)
    } finally {
      if (previous === undefined) delete process.env.PLAN_PRICE_ARS_STARTER
      else process.env.PLAN_PRICE_ARS_STARTER = previous
    }
  })
})

describe('qué se puede hacer con el reporte', () => {
  test('el margen viene también en porcentaje', async () => {
    // Un mismo margen en pesos sobre planes distintos son negocios distintos, y
    // en la columna de pesos se ven iguales.
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await asentar({ tenantId: RENTABLE, costUsd: 2 })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = reporte.tenants.find(t => String(t.tenantId) === String(RENTABLE))

    // $8.000 sobre $10.000.
    expect(fila.marginPercent).toBe(80)
  })

  test('marca al comercio que cuesta más de lo que paga', async () => {
    // Es la única fila del reporte sobre la que hay que hacer algo. Sin la
    // marca se pierde entre las demás: en una lista larga, un negativo es una
    // celda más.
    await crearComercio(CARO, { name: 'Ruinoso', plan: 'starter' })
    await asentar({ tenantId: CARO, costUsd: 25 })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = reporte.tenants.find(t => String(t.tenantId) === String(CARO))

    // USD 25 × 1.000 = $25.000 de costo sobre un plan de $10.000.
    expect(fila.estimatedMarginArs).toBe(-15000)
    expect(fila.unprofitable).toBe(true)
    expect(fila.marginPercent).toBe(-150)
  })

  test('un comercio rentable no queda marcado', async () => {
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'pro' })
    await asentar({ tenantId: RENTABLE, costUsd: 1 })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = reporte.tenants.find(t => String(t.tenantId) === String(RENTABLE))

    expect(fila.unprofitable).toBe(false)
  })

  test('los totales dicen cuántos pierden plata y cuánta', async () => {
    // Es la primera pregunta al abrir la pantalla, y contarlos a ojo sobre la
    // tabla no escala más allá de una docena de comercios.
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'pro' })
    await crearComercio(CARO, { name: 'Ruinoso', plan: 'starter' })
    await asentar({ tenantId: RENTABLE, costUsd: 1 })
    await asentar({ tenantId: CARO, costUsd: 25 })

    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.unprofitableCount).toBe(1)
    expect(totals.unprofitableLossArs).toBe(-15000)
    // Y el total sigue siendo la suma de los dos: 39.000 − 15.000.
    expect(totals.totalEstimatedMarginArs).toBe(24000)
  })
})

// LO COBRADO, NO EL CATÁLOGO, Y LO QUE QUEDA DESPUÉS DE IVA Y COMISIÓN.
//
// El margen salía del precio de catálogo con IVA. Quien se suscribió antes de un
// aumento paga menos que el catálogo, y del cobro el IVA y la comisión se llevan un
// cuarto: un comercio podía figurar rentable dejando menos de lo que costaba.
describe('lo cobrado y lo que queda', () => {
  const SUPUESTOS = ['PLAN_PRICE_TAX_RATE', 'SUBSCRIPTION_PAYMENT_FEE_RATE', 'AI_PROVIDER_TAX_RATE']
  let previos

  beforeEach(() => {
    previos = Object.fromEntries(SUPUESTOS.map(k => [k, process.env[k]]))
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(previos)) process.env[k] = v
  })

  const filaDe = (reporte, id) => reporte.tenants.find(t => String(t.tenantId) === String(id))

  test('usa el último cobro de Mercado Pago antes que la cuota y el catálogo', async () => {
    // Se suscribió a $8.000 y el catálogo subió a $10.000: paga $8.000.
    await crearComercio(RENTABLE, {
      name: 'Suscripto antes del aumento',
      plan: 'starter',
      mercadoPago: { lastPaymentAmountArs: 8000, lastPaymentAmountAt: new Date(), amountArs: 9000 },
    })
    await asentar({ tenantId: RENTABLE, costUsd: 2 })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = filaDe(reporte, RENTABLE)

    expect(fila.planPriceArs).toBe(10000)
    expect(fila.chargedPriceArs).toBe(8000)
    expect(fila.revenueSource).toBe('last_charge')
    expect(fila.recognizedPlanRevenueArs).toBe(8000)
    expect(fila.estimatedMarginArs).toBe(6000)
    expect(reporte.totals.totalPlanRevenueArs).toBe(8000)
    expect(reporte.totals.offCatalogCount).toBe(1)
    // El nominal sigue siendo el catálogo: es lo que se compara contra lo cobrado.
    expect(reporte.totals.totalNominalPlanRevenueArs).toBe(10000)
    // El tope de la IA viaja con el reporte para que el panel lo dibuje.
    expect(reporte.totals.aiRevenueShare).toBe(0.65)
  })

  test('sin cobro informado el precio es la cuota, pero no hay ingreso todavía', async () => {
    // Activo lo pone la autorización: hasta que llegue el cobro, no entró plata.
    await crearComercio(RENTABLE, {
      name: 'Recién suscripto',
      plan: 'starter',
      mercadoPago: { amountArs: 9000 },
    })

    const fila = filaDe(await getPlatformMarginReport(PERIODO), RENTABLE)

    expect(fila.chargedPriceArs).toBe(9000)
    expect(fila.revenueSource).toBe('subscription_amount')
    expect(fila.recognizedPlanRevenueArs).toBe(0)
    expect(fila.revenueBasis).toBe('no_verified_payment')
    expect(fila.billingExempt).toBe(false)
  })

  test('un cobro de hace más de un mes no es ingreso de este mes', async () => {
    await crearComercio(RENTABLE, {
      name: 'Dejó de pagar',
      plan: 'starter',
      mercadoPago: {
        lastPaymentAmountArs: 8000,
        lastPaymentAmountAt: new Date(Date.now() - 70 * 24 * 60 * 60 * 1000),
      },
    })

    const fila = filaDe(await getPlatformMarginReport(PERIODO), RENTABLE)

    expect(fila.recognizedPlanRevenueArs).toBe(0)
  })

  test('una cuenta exenta de cobro no suma ingreso', async () => {
    process.env.AI_BILLING_EXEMPT_TENANT_IDS = String(RENTABLE)
    try {
      await crearComercio(RENTABLE, { name: 'Cuenta interna', plan: 'starter' })

      const fila = filaDe(await getPlatformMarginReport(PERIODO), RENTABLE)

      expect(fila.recognizedPlanRevenueArs).toBe(0)
      expect(fila.billingExempt).toBe(true)
    } finally {
      delete process.env.AI_BILLING_EXEMPT_TENANT_IDS
    }
  })

  test('sin ninguno de los dos, el catálogo', async () => {
    await crearComercio(RENTABLE, {
      name: 'Sin datos del proveedor',
      plan: 'starter',
      mercadoPago: { lastPaymentAmountArs: null, amountArs: null },
    })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = filaDe(reporte, RENTABLE)

    expect(fila.chargedPriceArs).toBe(10000)
    expect(fila.revenueSource).toBe('catalog')
    expect(reporte.totals.offCatalogCount).toBe(0)
  })

  test('un mes pasado no usa un cobro posterior a ese mes', async () => {
    // El reporte de enero no puede llevar el importe de una renovación de hoy.
    await crearComercio(RENTABLE, {
      name: 'Renovó después',
      plan: 'starter',
      mercadoPago: { lastPaymentAmountArs: 8000, lastPaymentAmountAt: new Date(), amountArs: 9000 },
    })

    const fila = filaDe(await getPlatformMarginReport('2025-01'), RENTABLE)

    expect(fila.chargedPriceArs).toBe(9000)
    expect(fila.revenueSource).toBe('subscription_amount')
  })

  test('el cobro de antes del fin del mes sí vale para ese mes', async () => {
    await crearComercio(RENTABLE, {
      name: 'Cobró en enero',
      plan: 'starter',
      mercadoPago: {
        lastPaymentAmountArs: 8000,
        lastPaymentAmountAt: new Date('2025-01-31T23:00:00.000Z'),
      },
    })

    const fila = filaDe(await getPlatformMarginReport('2025-01'), RENTABLE)

    expect(fila.chargedPriceArs).toBe(8000)
    expect(fila.revenueSource).toBe('last_charge')
  })

  test('un cobro sin fecha no se usa: no se sabe de cuándo es', async () => {
    await crearComercio(RENTABLE, {
      name: 'Cobro sin fecha',
      plan: 'starter',
      mercadoPago: { lastPaymentAmountArs: 8000 },
    })

    const fila = filaDe(await getPlatformMarginReport(PERIODO), RENTABLE)

    expect(fila.revenueSource).toBe('catalog')
  })

  test('una cuota igual al catálogo no cuenta como distinta', async () => {
    await crearComercio(RENTABLE, {
      name: 'Al día con el catálogo',
      plan: 'starter',
      mercadoPago: { lastPaymentAmountArs: 10000, lastPaymentAmountAt: new Date() },
    })

    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.offCatalogCount).toBe(0)
  })

  test('lo cobrado no es ingreso si la suscripción no está activa', async () => {
    await crearComercio(CARO, {
      name: 'Con el pago pendiente',
      plan: 'starter',
      subscriptionStatus: 'past_due',
      mercadoPago: { lastPaymentAmountArs: 8000, lastPaymentAmountAt: new Date() },
    })
    await asentar({ tenantId: CARO, costUsd: 1 })

    const fila = filaDe(await getPlatformMarginReport(PERIODO), CARO)

    expect(fila.recognizedPlanRevenueArs).toBe(0)
    expect(fila.netPlanRevenueArs).toBe(0)
    expect(fila.estimatedMarginArs).toBe(-1000)
    expect(fila.unprofitable).toBe(true)
  })

  test('descuenta IVA y comisión del cobro, y suma los impuestos de Google', async () => {
    process.env.PLAN_PRICE_TAX_RATE = '0.21'
    process.env.SUBSCRIPTION_PAYMENT_FEE_RATE = '0.08'
    process.env.AI_PROVIDER_TAX_RATE = '0.21'

    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await asentar({ tenantId: RENTABLE, costUsd: 2 })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = filaDe(reporte, RENTABLE)

    // $10.000 / 1,21 = $8.264,46 sin IVA, menos la comisión sobre el cobro entero
    // (8% de $10.000 = $800): quedan $7.464.
    expect(fila.netPlanRevenueArs).toBe(7464)
    expect(fila.taxesAndFeesArs).toBe(2536)
    // USD 2 a precio de lista, más 21%: USD 2,42 = $2.420.
    expect(fila.aiCostArs).toBe(2420)
    expect(fila.estimatedMarginArs).toBe(5044)
    // Sobre lo que paga el comercio, IVA incluido.
    expect(fila.marginPercent).toBe(50.4)

    expect(reporte.totals).toMatchObject({
      totalPlanRevenueArs: 10000,
      totalNetPlanRevenueArs: 7464,
      totalTaxesAndFeesArs: 2536,
      totalAiCostArs: 2420,
      totalEstimatedMarginArs: 5044,
      salesTaxRate: 0.21,
      paymentFeeRate: 0.08,
      providerTaxRate: 0.21,
    })
    expect(reporte.totals.byPlan.starter.netPlanRevenueArs).toBe(7464)
  })

  test('dice en qué se va cada peso de una suscripción de cada plan, al precio de hoy', async () => {
    process.env.PLAN_PRICE_TAX_RATE = '0.21'
    process.env.SUBSCRIPTION_PAYMENT_FEE_RATE = '0.08'
    process.env.AI_PROVIDER_TAX_RATE = '0.21'

    const reporte = await getPlatformMarginReport(PERIODO)
    const starter = reporte.totals.planEconomics.find(p => p.plan === 'starter')
    // El tope del freno, con los impuestos del proveedor y en pesos: el mismo número
    // con el que se compara el costo de IA de cada comercio.
    const topeArs = Math.round(getPlanCommitment('starter', { priceArs: 10000 }).usd * 1.21 * 1000)

    expect(reporte.totals.planEconomics.map(p => p.plan)).toEqual(['starter', 'pro'])
    expect(starter).toMatchObject({
      priceArs: 10000,
      // $10.000 - $10.000 / 1,21.
      salesTaxArs: 1736,
      paymentFeeArs: 800,
      netArs: 7464,
      aiCapArs: topeArs,
      aiCapCredits: getPlanCommitment('starter', { priceArs: 10000 }).credits,
      henkartMinArs: 7464 - topeArs,
    })
    // Los renglones suman el precio exacto: nada se pierde en el redondeo.
    expect(starter.salesTaxArs + starter.paymentFeeArs + starter.netArs).toBe(starter.priceArs)
    // La IA nunca se lleva más que su parte del ingreso neto.
    expect(starter.aiCapArs).toBeLessThanOrEqual(Math.round(7464 * 0.65) + 1)
  })

  test('en un mes cerrado, la tarjeta de cada plan usa el dólar de hoy, no el de ese mes', async () => {
    // El dólar cambió en el panel después de ese mes: el reporte del mes usa el de su cierre,
    // pero la tarjeta es al precio y con el tope de hoy, así que va con el de hoy.
    const [anio, mes] = PERIODO.split('-').map(Number)
    const mesPasado =
      mes === 1 ? `${anio - 1}-12` : `${anio}-${String(mes - 1).padStart(2, '0')}`
    await PlatformAiSetting.collection.insertOne({
      setting: PLATFORM_AI_SETTINGS.USD_ARS_RATE,
      value: 2000,
      previousValue: null,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
      createdAt: new Date(),
    })

    try {
      const reporte = await getPlatformMarginReport(mesPasado)
      const starter = reporte.totals.planEconomics.find(p => p.plan === 'starter')

      expect(reporte.totals.usdToArsRate).toBe(1000)
      expect(starter.aiCapArs).toBe(
        Math.round(getPlanCommitment('starter', { priceArs: 10000 }).usd * 2000),
      )
    } finally {
      await PlatformAiSetting.collection.deleteMany({ setting: PLATFORM_AI_SETTINGS.USD_ARS_RATE })
    }
  })

  test('el tope de IA de cada comercio sale del precio que contrató, como en el freno', async () => {
    // Contrató a $15 con un precio de prueba: su tope es el de $15, no el del catálogo.
    await crearComercio(RENTABLE, {
      name: 'Precio de prueba',
      plan: 'starter',
      mercadoPago: { lastPaymentAmountArs: 15, lastPaymentAmountAt: new Date(), amountArs: 15 },
    })

    const reporte = await getPlatformMarginReport(PERIODO)
    const fila = filaDe(reporte, RENTABLE)
    const delCatalogo = reporte.totals.planEconomics.find(p => p.plan === 'starter')

    expect(fila.contractedPriceArs).toBe(15)
    expect(fila.aiCapArs).toBe(
      Math.round(getPlanCommitment('starter', { priceArs: 15 }).usd * 1000),
    )
    expect(fila.aiCapArs).toBeLessThan(delCatalogo.aiCapArs)
  })
})

// Suspender un comercio: lo unico que esta pantalla puede hacerle a un negocio
// que paga, y por eso lo unico que tiene que estar bien atado.
//
// NO BORRA NADA, a proposito. El caso que motiva la funcion es un comercio que
// cuesta mas de lo que paga, y para eso frenarlo alcanza. Borrarlo seria
// irreversible justo con los datos que harian falta si despues discute un cobro.
//
// El corte ya lo aplica tenantMiddleware, que resuelve unicamente comercios con
// status 'active'. Esto solo mueve la perilla.
describe('suspension de comercio', () => {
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

  const pedir = async (tenantId, cuerpo, email = 'dueno@henko.test') => {
    const req = { params: { tenantId: String(tenantId) }, body: cuerpo, user: { email } }
    const res = respuesta()

    await runAsPlatformOwner(() =>
      updateTenantStatus(req, res, err => {
        if (err) throw err
      }),
    )

    return res
  }

  beforeEach(async () => {
    await crearComercio(CARO, { name: 'Caro', plan: 'starter' })
  })

  test('suspender deja el motivo y el autor en la fila', async () => {
    const res = await pedir(CARO, { suspended: true, reason: 'Cuesta mas de lo que paga' })

    expect(res.statusCode).toBe(200)

    const tenant = await Tenant.collection.findOne({ _id: CARO })

    expect(tenant.status).toBe('suspended')
    // Sin motivo ni autor no hay con que responder cuando el comercio reclame.
    expect(tenant.suspendedReason).toBe('Cuesta mas de lo que paga')
    expect(tenant.suspendedByEmail).toBe('dueno@henko.test')
    expect(tenant.suspendedAt).toBeInstanceOf(Date)
  })

  test('no se puede suspender sin decir por que', async () => {
    const res = await pedir(CARO, { suspended: true })

    expect(res.statusCode).toBe(400)

    const tenant = await Tenant.collection.findOne({ _id: CARO })

    expect(tenant.status).toBe('active')
  })

  test('reactivar limpia el motivo, que si no se lee como si siguiera suspendido', async () => {
    await pedir(CARO, { suspended: true, reason: 'prueba del test' })
    const res = await pedir(CARO, { suspended: false })

    expect(res.statusCode).toBe(200)

    const tenant = await Tenant.collection.findOne({ _id: CARO })

    expect(tenant.status).toBe('active')
    expect(tenant.suspendedReason).toBeNull()
    expect(tenant.suspendedAt).toBeNull()
    expect(tenant.suspendedByEmail).toBeNull()
  })

  test('reactivar no necesita motivo: volver a habilitar no hay que defenderlo', async () => {
    await pedir(CARO, { suspended: true, reason: 'prueba del test' })

    expect((await pedir(CARO, { suspended: false })).statusCode).toBe(200)
  })

  test('suspender NO borra nada del comercio', async () => {
    await pedir(CARO, { suspended: true, reason: 'prueba del test' })

    const tenant = await Tenant.collection.findOne({ _id: CARO })

    // Lo que haria falta si el comercio reclama o discute un cobro.
    expect(tenant.name).toBe('Caro')
    expect(tenant.plan).toBe('starter')
    expect(tenant.createdAt).toBeInstanceOf(Date)
  })

  test('un comercio dado de baja no se reactiva desde aca', async () => {
    await Tenant.collection.updateOne({ _id: CARO }, { $set: { status: 'deleted' } })

    const res = await pedir(CARO, { suspended: false })

    // Es otra decision y esta pantalla no es el lugar para tomarla sin querer.
    expect(res.statusCode).toBe(409)
  })

  test('un id que no es un comercio no pasa', async () => {
    expect(
      (await pedir('no-es-un-id', { suspended: true, reason: 'motivo de prueba' })).statusCode,
    ).toBe(400)
  })

  // Pasó el 09/12/2026 con la baja: el dueño apagó el comercio donde vive su
  // cuenta y quedó afuera del panel desde el que se podía deshacer.
  describe('el comercio donde vive la cuenta del dueño', () => {
    const emailsAntes = process.env.PLATFORM_OWNER_EMAILS

    beforeEach(async () => {
      process.env.PLATFORM_OWNER_EMAILS = 'dueno@henko.test'
      await User.collection.deleteMany({})
    })

    afterAll(() => {
      if (emailsAntes === undefined) delete process.env.PLATFORM_OWNER_EMAILS
      else process.env.PLATFORM_OWNER_EMAILS = emailsAntes
    })

    test('no se suspende si es el de quien opera', async () => {
      const req = {
        params: { tenantId: String(CARO) },
        body: { suspended: true, reason: 'motivo de prueba' },
        user: { email: 'dueno@henko.test', tenantId: CARO },
      }
      const res = respuesta()

      await runAsPlatformOwner(() =>
        updateTenantStatus(req, res, err => {
          if (err) throw err
        }),
      )

      expect(res.statusCode).toBe(409)
      expect(res.body.message).toMatch(/dueño de la plataforma/)
      expect((await Tenant.collection.findOne({ _id: CARO })).status).toBe('active')
    })

    test('no se suspende si ahí vive la cuenta de otro dueño', async () => {
      await User.collection.insertOne({ email: 'dueno@henko.test', tenantId: CARO, role: 'admin' })

      const res = await pedir(CARO, { suspended: true, reason: 'motivo de prueba' }, 'otro@x.test')

      expect(res.statusCode).toBe(409)
      expect((await Tenant.collection.findOne({ _id: CARO })).status).toBe('active')
    })

    test('un comprador con el email del dueño no bloquea: no da acceso al panel', async () => {
      await User.collection.insertOne({ email: 'dueno@henko.test', tenantId: CARO, role: 'user' })

      expect((await pedir(CARO, { suspended: true, reason: 'motivo de prueba' })).statusCode).toBe(
        200,
      )
    })

    test('un comercio sin cuentas de dueño se suspende como siempre', async () => {
      await User.collection.insertOne({ email: 'cliente@x.test', tenantId: CARO, role: 'admin' })

      expect((await pedir(CARO, { suspended: true, reason: 'motivo de prueba' })).statusCode).toBe(
        200,
      )
    })
  })

  test('hace falta decir si queda suspendido o activo', async () => {
    expect((await pedir(CARO, { reason: 'motivo de prueba' })).statusCode).toBe(400)
  })
})

// De donde sale el tipo de cambio que se informa.
//
// El numero solo no alcanza: toda la utilidad de esta tarjeta esta en poder
// distinguir el valor que una persona decidio del que quedo por defecto. Si la
// procedencia miente, el aviso de "esto esta viejo" deja de significar algo.
describe('procedencia del tipo de cambio', () => {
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

  const consultar = async () => {
    const res = respuesta()
    await getUsdRate({}, res, err => {
      if (err) throw err
    })
    return res.body.data
  }

  const asentarAjuste = (setting, value, dias = 0) =>
    PlatformAiSetting.collection.insertOne({
      setting,
      value,
      previousValue: null,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
      createdAt: new Date(Date.now() - dias * 24 * 60 * 60 * 1000),
    })

  beforeEach(async () => {
    await PlatformAiSetting.collection.deleteMany({})
  })

  test('sin ninguna fila dice que viene del entorno', async () => {
    const data = await consultar()

    expect(data.source).toBe('env')
    expect(data.ageDays).toBeNull()
  })

  test('con un valor cargado dice panel, con su autor y su antiguedad', async () => {
    await asentarAjuste(PLATFORM_AI_SETTINGS.USD_ARS_RATE, 1650, 47)

    const data = await consultar()

    expect(data.source).toBe('panel')
    expect(data.updatedByEmail).toBe('dueno@henko.test')
    // De esto depende el aviso de desactualizado.
    expect(data.ageDays).toBe(47)
  })

  test('si se quito el override NO dice panel', async () => {
    // Quitar el override escribe una fila con value null y devuelve el mando a
    // la variable de entorno. Informar 'panel' ahi diria que el numero lo
    // decidio una persona cuando en realidad es el default, y la tarjeta no
    // mostraria el aviso de "nadie lo cargo".
    await asentarAjuste(PLATFORM_AI_SETTINGS.USD_ARS_RATE, null, 0)

    const data = await consultar()

    expect(data.source).toBe('env')
    expect(data.ageDays).toBeNull()
  })

  test('la fila del dolar se encuentra aunque otros ajustes la hayan corrido', async () => {
    // El historial general trae las ultimas 100 filas de TODOS los ajustes. El
    // techo se mueve en caliente cuando el disyuntor corta, asi que la fila del
    // dolar se cae de esa ventana y la pantalla afirmaba que nadie lo habia
    // cargado. Un aviso que grita en falso deja de ser leido.
    await asentarAjuste(PLATFORM_AI_SETTINGS.USD_ARS_RATE, 1650, 30)

    for (let i = 0; i < 120; i += 1) {
      await asentarAjuste(PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET, 200_000_000 + i, 1)
    }

    const data = await consultar()

    expect(data.source).toBe('panel')
    expect(data.ageDays).toBe(30)
    // Y el historial de la pantalla también: se filtraba sobre las últimas 30
    // filas de todos los ajustes, y quedaba vacío.
    expect(data.history.map(fila => fila.value)).toEqual([1650])
  })
})

// Dar de baja un comercio: la unica operacion de esta pantalla que no se
// deshace con un clic.
//
// QUE BORRA Y QUE NO
//
// Pone status en 'deleted', lo que lo saca de toda operacion y del reporte de
// margen. NO borra el libro de consumo de IA, y eso es a proposito: esas filas
// registran lo que Henkart PAGO. Si desaparecieran, el gasto mensual de la
// plataforma dejaria de cuadrar con lo que facturo Google y el historial del
// disyuntor quedaria mal.
describe('baja de comercio', () => {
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

  const borrar = async (tenantId, cuerpo, email = 'dueno@henko.test') => {
    const req = { params: { tenantId: String(tenantId) }, body: cuerpo, user: { email } }
    const res = respuesta()

    await runAsPlatformOwner(() =>
      deleteTenant(req, res, err => {
        if (err) throw err
      }),
    )

    return res
  }

  beforeEach(async () => {
    await crearComercio(CARO, { name: 'Caro', plan: 'starter' })
  })

  test('da de baja y deja el motivo y el autor', async () => {
    const res = await borrar(CARO, { confirmName: 'Caro', reason: 'Pidio la baja' })

    expect(res.statusCode).toBe(200)

    const tenant = await Tenant.collection.findOne({ _id: CARO })

    expect(tenant.status).toBe('deleted')
    expect(tenant.suspendedReason).toBe('Pidio la baja')
    expect(tenant.suspendedByEmail).toBe('dueno@henko.test')
  })

  test('sin el nombre exacto no borra', async () => {
    const res = await borrar(CARO, { confirmName: 'caro', reason: 'motivo de prueba' })

    // Minusculas no alcanza: el punto es que quien confirma haya MIRADO el
    // nombre, no que adivine una forma aproximada.
    expect(res.statusCode).toBe(400)
    expect((await Tenant.collection.findOne({ _id: CARO })).status).toBe('active')
  })

  test('sin nombre tampoco', async () => {
    expect((await borrar(CARO, { reason: 'motivo de prueba' })).statusCode).toBe(400)
    expect((await Tenant.collection.findOne({ _id: CARO })).status).toBe('active')
  })

  test('sin motivo tampoco', async () => {
    expect((await borrar(CARO, { confirmName: 'Caro' })).statusCode).toBe(400)
    expect((await Tenant.collection.findOne({ _id: CARO })).status).toBe('active')
  })

  test('no se da de baja el comercio donde vive la cuenta del dueño', async () => {
    const emailsAntes = process.env.PLATFORM_OWNER_EMAILS
    process.env.PLATFORM_OWNER_EMAILS = 'dueno@henko.test'
    await User.collection.deleteMany({})
    await User.collection.insertOne({ email: 'dueno@henko.test', tenantId: CARO, role: 'admin' })

    try {
      const res = await borrar(CARO, { confirmName: 'Caro', reason: 'motivo de prueba' })

      // Pasó el 09/12/2026: el dueño dio de baja Henkart y quedó afuera del panel.
      expect(res.statusCode).toBe(409)
      expect(res.body.message).toMatch(/dueño de la plataforma/)
      expect((await Tenant.collection.findOne({ _id: CARO })).status).toBe('active')
    } finally {
      await User.collection.deleteMany({})
      if (emailsAntes === undefined) delete process.env.PLATFORM_OWNER_EMAILS
      else process.env.PLATFORM_OWNER_EMAILS = emailsAntes
    }
  })

  test('tampoco el de quien opera, aunque su email no esté en la lista', async () => {
    const req = {
      params: { tenantId: String(CARO) },
      body: { confirmName: 'Caro', reason: 'motivo de prueba' },
      user: { email: 'dueno@henko.test', tenantId: String(CARO) },
    }
    const res = respuesta()

    await runAsPlatformOwner(() =>
      deleteTenant(req, res, err => {
        if (err) throw err
      }),
    )

    expect(res.statusCode).toBe(409)
    expect((await Tenant.collection.findOne({ _id: CARO })).status).toBe('active')
  })

  test('no se puede dar de baja dos veces', async () => {
    await borrar(CARO, { confirmName: 'Caro', reason: 'motivo de prueba' })

    expect(
      (await borrar(CARO, { confirmName: 'Caro', reason: 'motivo de prueba' })).statusCode,
    ).toBe(409)
  })

  test('el libro de consumo NO se borra: registra lo que Henkart pago', async () => {
    await asentar({ tenantId: CARO, costUsd: 3.5 })
    await borrar(CARO, { confirmName: 'Caro', reason: 'motivo de prueba' })

    // Si estas filas desaparecieran, el gasto mensual de la plataforma dejaria
    // de cuadrar con lo que facturo Google.
    const filas = await AiConsumptionLedger.collection.countDocuments({ tenantId: CARO })

    expect(filas).toBe(1)
  })

  test('un comercio dado de baja sale del reporte de margen', async () => {
    await asentar({ tenantId: CARO, costUsd: 3.5 })
    await borrar(CARO, { confirmName: 'Caro', reason: 'motivo de prueba' })

    const { tenants } = await getPlatformMarginReport(PERIODO)

    expect(tenants.find(t => String(t.tenantId) === String(CARO))).toBeUndefined()
  })

  test('pero sigue en el reporte de gasto, marcado', async () => {
    await asentar({ tenantId: CARO, costUsd: 3.5 })
    await borrar(CARO, { confirmName: 'Caro', reason: 'motivo de prueba' })

    const { getPeriodSpendByTenant: getPeriodSpendByTenantRaw } = await import('../services/ai/aiSpendReportService.js')
    const filas = await runAsPlatformOwner(() => getPeriodSpendByTenantRaw(PERIODO))
    const fila = filas.find(f => String(f.tenantId) === String(CARO))

    // El gasto ocurrio: la fila tiene que seguir. Lo que hace falta es que la
    // pantalla pueda distinguirla de una sobre la que se puede actuar.
    expect(fila).toBeDefined()
    expect(fila.tenantStatus).toBe('deleted')
    expect(fila.tenantGone).toBe(false)
  })

  test('un comercio borrado a mano de la base se marca como ausente', async () => {
    // Es el estado en el que queda si alguien lo borra directo de Mongo en
    // lugar de usar esta pantalla: el libro queda sin documento al que unir.
    await asentar({ tenantId: CARO, costUsd: 3.5 })
    await Tenant.collection.deleteOne({ _id: CARO })

    const { getPeriodSpendByTenant: getPeriodSpendByTenantRaw } = await import('../services/ai/aiSpendReportService.js')
    const filas = await runAsPlatformOwner(() => getPeriodSpendByTenantRaw(PERIODO))
    const fila = filas.find(f => String(f.tenantId) === String(CARO))

    expect(fila).toBeDefined()
    expect(fila.tenantGone).toBe(true)
    expect(fila.name).toBe('(comercio eliminado)')
  })

  test('bloquea a sus usuarios y les cierra las sesiones, sin tocar a los de otro comercio', async () => {
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await User.collection.deleteMany({})
    await User.collection.insertMany([
      {
        email: 'comprador@caro.test',
        // El móvil es único por comercio, también vacío: cada uno lleva el suyo.
        mobile: '1100000001',
        tenantId: CARO,
        role: 'user',
        isBlocked: false,
        refreshSessions: [{ tokenHash: 'a', createdAt: new Date() }],
      },
      {
        email: 'duena@caro.test',
        mobile: '1100000002',
        tenantId: CARO,
        role: 'admin',
        isBlocked: false,
      },
      { email: 'comprador@rentable.test', tenantId: RENTABLE, role: 'user', isBlocked: false },
    ])

    try {
      const res = await borrar(CARO, { confirmName: 'Caro', reason: 'motivo de prueba' })

      expect(res.statusCode).toBe(200)
      expect(res.body.data.usersBlocked).toBe(2)

      const deCaro = await User.collection.find({ tenantId: CARO }).toArray()

      expect(deCaro.every(usuario => usuario.isBlocked === true)).toBe(true)
      expect(deCaro.every(usuario => usuario.refreshSessions.length === 0)).toBe(true)
      expect(
        (await User.collection.findOne({ email: 'comprador@rentable.test' })).isBlocked,
      ).toBe(false)
    } finally {
      await User.collection.deleteMany({})
    }
  })
})

// La purga: a los 10 días de la baja se borran los datos del comercio.
//
// Lo que estas pruebas fijan es el borde: se borra todo lo del comercio dado de baja y
// nada de otro, se conserva lo que Henkart pagó, y lo que queda del documento alcanza
// para que el reporte de gasto siga diciendo de quién era cada fila.
describe('purga de los comercios dados de baja', () => {
  const DIA = 24 * 60 * 60 * 1000
  const AHORA = new Date('2026-12-20T12:00:00Z')
  let storageAnterior

  const darDeBajaHace = (id, dias) =>
    Tenant.collection.updateOne(
      { _id: id },
      {
        $set: {
          status: 'deleted',
          suspendedAt: new Date(AHORA.getTime() - dias * DIA),
          suspendedReason: 'motivo de prueba',
          suspendedByEmail: 'dueno@henko.test',
          domains: [{ hostname: 'caro.test', status: 'active' }],
        },
      },
    )

  const sembrar = async id => {
    await Product.collection.insertOne({ tenantId: id, title: `producto de ${id}` })
    await Order.collection.insertOne({ tenantId: id, totalPrice: 100 })
    await User.collection.insertOne({ tenantId: id, email: `${id}@prueba.test`, role: 'user' })
  }

  const contar = async id => ({
    productos: await Product.collection.countDocuments({ tenantId: id }),
    ordenes: await Order.collection.countDocuments({ tenantId: id }),
    usuarios: await User.collection.countDocuments({ tenantId: id }),
  })

  beforeEach(async () => {
    // Sin Cloudinary: las carpetas no se tocan en las pruebas.
    storageAnterior = process.env.STORAGE_DRIVER
    process.env.STORAGE_DRIVER = 'local'
    await Product.collection.deleteMany({})
    await Order.collection.deleteMany({})
    await User.collection.deleteMany({})
    await crearComercio(CARO, { name: 'Caro', plan: 'starter' })
    await crearComercio(RENTABLE, { name: 'Rentable', plan: 'starter' })
    await sembrar(CARO)
    await sembrar(RENTABLE)
  })

  afterEach(async () => {
    if (storageAnterior === undefined) delete process.env.STORAGE_DRIVER
    else process.env.STORAGE_DRIVER = storageAnterior
    await Product.collection.deleteMany({})
    await Order.collection.deleteMany({})
    await User.collection.deleteMany({})
  })

  test('el plazo es de 10 días', () => {
    expect(DIAS_HASTA_LA_PURGA).toBe(10)
  })

  test('vencido el plazo, borra todo lo del comercio y nada del otro', async () => {
    await darDeBajaHace(CARO, 11)

    const resultado = await runTenantPurge({ ahora: AHORA })

    expect(resultado.revisados).toBe(1)
    expect(resultado.fallidos).toEqual([])
    expect(resultado.purgados[0].borrados).toMatchObject({ productos: 1, ordenes: 1, usuarios: 1 })
    expect(await contar(CARO)).toEqual({ productos: 0, ordenes: 0, usuarios: 0 })
    expect(await contar(RENTABLE)).toEqual({ productos: 1, ordenes: 1, usuarios: 1 })
  })

  test('antes del plazo no borra nada', async () => {
    await darDeBajaHace(CARO, DIAS_HASTA_LA_PURGA - 1)

    const resultado = await runTenantPurge({ ahora: AHORA })

    expect(resultado.revisados).toBe(0)
    expect(await contar(CARO)).toEqual({ productos: 1, ordenes: 1, usuarios: 1 })
  })

  test('un comercio activo no se purga nunca', async () => {
    const resultado = await runTenantPurge({ ahora: new Date(AHORA.getTime() + 365 * DIA) })

    expect(resultado.revisados).toBe(0)
    expect(await contar(RENTABLE)).toEqual({ productos: 1, ordenes: 1, usuarios: 1 })
  })

  test('conserva el libro de IA y deja del comercio lo justo para los reportes', async () => {
    await asentar({ tenantId: CARO, costUsd: 3.5 })
    await darDeBajaHace(CARO, 11)

    await runTenantPurge({ ahora: AHORA })

    // Lo que Henkart le pagó a Google: sin esto el mes deja de cuadrar con la factura.
    expect(await AiConsumptionLedger.collection.countDocuments({ tenantId: CARO })).toBe(1)

    const tenant = await Tenant.collection.findOne({ _id: CARO })

    expect(tenant.name).toBe('Caro')
    expect(tenant.status).toBe('deleted')
    expect(tenant.purgedAt).toEqual(AHORA)
    expect(tenant.suspendedReason).toBe('motivo de prueba')
    // Sus dominios y su nombre interno quedan libres.
    expect(tenant.domains).toEqual([])
    expect(tenant.slug).toBe(`baja-${CARO}`)
    // La suscripción queda: es lo que se le cobró.
    expect(tenant.integrations.subscriptionMercadoPago.lastPaymentAmountArs).toBe(10000)

    // Y el reporte de gasto sigue diciendo de quién era la fila.
    const { getPeriodSpendByTenant: getPeriodSpendByTenantRaw } = await import(
      '../services/ai/aiSpendReportService.js'
    )
    const filas = await runAsPlatformOwner(() => getPeriodSpendByTenantRaw(PERIODO))
    const fila = filas.find(f => String(f.tenantId) === String(CARO))

    expect(fila.name).toBe('Caro')
    expect(fila.tenantStatus).toBe('deleted')
    expect(fila.tenantGone).toBe(false)
  })

  test('uno ya purgado no se vuelve a tocar', async () => {
    await darDeBajaHace(CARO, 11)
    await runTenantPurge({ ahora: AHORA })

    const otraVez = await runTenantPurge({ ahora: new Date(AHORA.getTime() + DIA) })

    expect(otraVez.revisados).toBe(0)
    expect((await Tenant.collection.findOne({ _id: CARO })).purgedAt).toEqual(AHORA)
  })

  test('la cuenta de Henkart no se purga aunque figure dada de baja', async () => {
    const anterior = env.publicBaseDomain
    env.publicBaseDomain = 'henkart-purga.test'

    try {
      await darDeBajaHace(CARO, 11)
      await Tenant.collection.updateOne(
        { _id: CARO },
        { $set: { domains: [{ hostname: 'henkart-purga.test', status: 'active' }] } },
      )

      const resultado = await runTenantPurge({ ahora: AHORA })

      expect(resultado.purgados).toEqual([])
      expect(await contar(CARO)).toEqual({ productos: 1, ordenes: 1, usuarios: 1 })
    } finally {
      env.publicBaseDomain = anterior
    }
  })

  test('los datos de un comercio borrado a mano: primero se cuentan, después se borran', async () => {
    await asentar({ tenantId: CARO, costUsd: 3.5 })
    await Tenant.collection.deleteOne({ _id: CARO })

    const prueba = await purgeOrphanTenantData()

    expect(prueba.aplicado).toBe(false)
    expect(prueba.comercios).toEqual([
      {
        tenantId: String(CARO),
        colecciones: expect.objectContaining({ productos: 1, ordenes: 1, usuarios: 1 }),
      },
    ])
    expect(await contar(CARO)).toEqual({ productos: 1, ordenes: 1, usuarios: 1 })

    await purgeOrphanTenantData({ apply: true })

    expect(await contar(CARO)).toEqual({ productos: 0, ordenes: 0, usuarios: 0 })
    expect(await contar(RENTABLE)).toEqual({ productos: 1, ordenes: 1, usuarios: 1 })
    expect(await AiConsumptionLedger.collection.countDocuments({ tenantId: CARO })).toBe(1)
  })

  test('las imágenes, el tema incluido, se borran antes que las filas', async () => {
    await Tenant.collection.deleteOne({ _id: CARO })
    const carpetas = []

    await purgeOrphanTenantData({
      apply: true,
      conCloudinary: true,
      borrarCarpeta: async carpeta => {
        // Cuando se borra la carpeta, las filas todavía tienen que estar: son lo único
        // que dice de qué comercio era.
        expect((await contar(CARO)).productos).toBe(1)
        carpetas.push(carpeta)
        return { prefijo: `${carpeta}/`, borrados: 0 }
      },
    })

    expect(carpetas).toEqual([`product/${CARO}`, `product-analysis/${CARO}`, `themes/${CARO}`])
    expect(await contar(CARO)).toEqual({ productos: 0, ordenes: 0, usuarios: 0 })
  })

  test('si Cloudinary falla, las filas quedan para la próxima corrida', async () => {
    await Tenant.collection.deleteOne({ _id: CARO })

    const resultado = await purgeOrphanTenantData({
      apply: true,
      conCloudinary: true,
      borrarCarpeta: async () => {
        throw new Error('Cloudinary no responde')
      },
    })

    expect(resultado.fallidos).toEqual([{ tenantId: String(CARO), error: 'Cloudinary no responde' }])
    expect(await contar(CARO)).toEqual({ productos: 1, ordenes: 1, usuarios: 1 })
  })
})

// Las filas del SEGUNDO camino del reporte tambien dicen si el comercio existe.
//
// getPeriodSpendByTenant devuelve filas por dos caminos: las que tienen
// movimientos en el libro, y las de comercios con la IA pausada y sin consumo en
// el periodo —que se agregan a proposito para que no se caigan de la tabla—.
//
// Las banderas se habian agregado solo al primero, asi que un comercio dado de
// baja con politica pausada y sin consumo aparecia con el boton "Gobernar" y
// todas las acciones habilitadas: el mismo defecto que esto vino a arreglar,
// por el otro camino del codigo.
describe('comercio pausado y sin consumo', () => {
  test('la fila dice que el comercio esta dado de baja', async () => {
    const { setTenantAiPolicy } = await import('../services/ai/platformAiSettingService.js')

    await crearComercio(CARO, { name: 'Caro', plan: 'starter' })
    await Tenant.collection.updateOne({ _id: CARO }, { $set: { status: 'deleted' } })

    // Pausado y sin una sola fila en el libro este periodo.
    await setTenantAiPolicy({
      tenantId: String(CARO),
      suspended: true,
      suspendedReason: 'prueba',
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })

    const { getPeriodSpendByTenant: getPeriodSpendByTenantRaw } = await import('../services/ai/aiSpendReportService.js')
    const filas = await runAsPlatformOwner(() => getPeriodSpendByTenantRaw(PERIODO))
    const fila = filas.find(f => String(f.tenantId) === String(CARO))

    expect(fila).toBeDefined()
    expect(fila.operations).toBe(0)
    // Sin esto la pantalla le ofrecia acciones a un comercio dado de baja.
    expect(fila.tenantStatus).toBe('deleted')
    expect(fila.tenantGone).toBe(false)
  })
})

describe('freno e interruptor de la IA', () => {
  const llamar = async (ctrl, body) => {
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

    await runAsPlatformOwner(() =>
      ctrl({ body, user: { email: 'dueno@henko.test', role: 'admin' } }, res, err => {
        if (err) throw err
      }),
    )

    return res
  }

  const filas = setting => PlatformAiSetting.find({ setting }).sort({ createdAt: 1 }).lean()

  beforeEach(async () => {
    await PlatformAiSetting.deleteMany({})
    await refreshPlatformAiSettings()
  })

  afterEach(async () => {
    await PlatformAiSetting.deleteMany({})
    await refreshPlatformAiSettings()
  })

  test.each([
    ['tokens', 0],
    ['tokens', '00000'],
    ['tokens', 0.4],
    ['tokens', ''],
    ['usd', 0],
    ['usd', 0.001],
  ])('el freno rechaza %s en %s', async (campo, valor) => {
    const res = await llamar(updateAiBudget, { [campo]: valor, reason: 'prueba del test' })

    expect(res.statusCode).toBe(400)
    expect(res.body.message).toMatch(/mayor a cero/)
    expect(await PlatformAiSetting.countDocuments({})).toBe(0)
  })

  test('el freno sigue aceptando un maximo y null', async () => {
    expect((await llamar(updateAiBudget, { usd: 50, reason: 'prueba del test' })).statusCode).toBe(
      200,
    )
    expect(
      (await llamar(updateAiBudget, { usd: null, reason: 'prueba del test' })).statusCode,
    ).toBe(200)

    expect((await filas(PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET)).map(f => f.value)).toEqual([
      50,
      null,
    ])
  })

  test('volver al freno automático no registra los frenos que ya estaban vacíos', async () => {
    // El botón manda los tres frenos en null. Antes cada uno dejaba su fila,
    // aunque no cambiara: «variable de entorno → variable de entorno».
    await llamar(updateAiBudget, { usd: 50, reason: 'prueba del test' })

    const res = await llamar(updateAiBudget, {
      tokens: null,
      usd: null,
      perTenantShare: null,
      reason: 'vuelve el freno automático',
    })

    expect(res.statusCode).toBe(200)
    expect((await filas(PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET)).map(f => f.value)).toEqual([
      50,
      null,
    ])
    expect(await filas(PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET)).toHaveLength(0)
    expect(await filas(PLATFORM_AI_SETTINGS.PER_TENANT_SHARE)).toHaveLength(0)
  })

  test('guardar el mismo freno no deja una fila ni dice que cambió', async () => {
    await llamar(updateAiBudget, { usd: 50, reason: 'prueba del test' })

    const res = await llamar(updateAiBudget, { usd: 50, reason: 'prueba del test' })

    expect(res.statusCode).toBe(400)
    expect(res.body.message).toMatch(/no hay nada que cambiar/)
    expect(await filas(PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET)).toHaveLength(1)
  })

  test('apagar la IA queda registrado y lo informa el reporte', async () => {
    const res = await llamar(updateAiSwitch, { disabled: true, reason: 'fuga de la clave' })

    expect(res.statusCode).toBe(200)
    expect(res.body.data.aiSwitch).toMatchObject({
      disabled: true,
      changedByEmail: 'dueno@henko.test',
      reason: 'fuga de la clave',
    })
    expect(res.body.data.aiSwitch.changedAt).toBeTruthy()
    expect((await filas(PLATFORM_AI_SETTINGS.AI_DISABLED)).map(f => f.value)).toEqual([1])
  })

  test('prenderla deja el ajuste sin valor', async () => {
    await llamar(updateAiSwitch, { disabled: true, reason: 'prueba del test' })

    const res = await llamar(updateAiSwitch, { disabled: false, reason: 'quedó resuelto' })

    expect(res.body.data.aiSwitch.disabled).toBe(false)
    expect((await filas(PLATFORM_AI_SETTINGS.AI_DISABLED)).map(f => f.value)).toEqual([1, null])
  })

  test('un doble clic no deja dos filas', async () => {
    await llamar(updateAiSwitch, { disabled: true, reason: 'prueba del test' })
    await llamar(updateAiSwitch, { disabled: true, reason: 'prueba del test' })

    expect(await filas(PLATFORM_AI_SETTINGS.AI_DISABLED)).toHaveLength(1)
  })

  test('sin motivo no cambia nada', async () => {
    const res = await llamar(updateAiSwitch, { disabled: true, reason: '  ' })

    expect(res.statusCode).toBe(400)
    expect(await PlatformAiSetting.countDocuments({})).toBe(0)
  })

  test.each([['true'], [1], [null], [undefined]])('rechaza %s como estado', async disabled => {
    const res = await llamar(updateAiSwitch, { disabled, reason: 'prueba del test' })

    expect(res.statusCode).toBe(400)
    expect(await PlatformAiSetting.countDocuments({})).toBe(0)
  })
})

describe('aplicar el precio a los suscriptos · el pedido', () => {
  // La lógica se prueba contra Mercado Pago de mentira en
  // subscriptionProviderState.test.js. Acá, lo que agrega el controlador: que la
  // pantalla reciba a cuántos afecta y que un rechazo llegue con su código y su
  // motivo, no como un 500.
  const llamar = async (ctrl, body = {}) => {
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

    await runAsPlatformOwner(() =>
      ctrl({ body, user: { email: 'dueno@henko.test', role: 'admin' } }, res, err => {
        if (err) throw err
      }),
    )

    return res
  }

  test('los precios traen cuántos suscriptos pagan otra cuota', async () => {
    await crearComercio(RENTABLE, {
      name: 'Rentable',
      plan: 'starter',
      mercadoPago: { subscriptionId: 'sub-1', amountArs: 10000 },
    })
    await crearComercio(CARO, {
      name: 'Caro',
      plan: 'starter',
      mercadoPago: { subscriptionId: 'sub-2', amountArs: 8000 },
    })

    const res = await llamar(getPlanPrices)
    const starter = res.body.data.subscriptions.find(row => row.plan === 'starter')

    expect(res.statusCode).toBe(200)
    expect(starter).toMatchObject({ priceArs: 10000, subscribers: 2, aligned: 1, pending: 1 })
  })

  test('un precio que no es el de hoy se rechaza con 409 y el motivo', async () => {
    const res = await llamar(applyPlanPrice, { plan: 'starter', priceArs: 9000 })

    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual({
      success: false,
      message: 'El precio del plan cambió mientras lo mirabas. Revisalo y volvé a aplicarlo.',
    })
  })

  test('un plan que no existe se rechaza con 400', async () => {
    const res = await llamar(applyPlanPrice, { plan: 'enterprise', priceArs: 1 })

    expect(res.statusCode).toBe(400)
  })

  test('sin nadie a quien aplicarle, responde que no falta ninguno', async () => {
    const res = await llamar(applyPlanPrice, { plan: 'pro', priceArs: 40000 })

    expect(res.statusCode).toBe(200)
    expect(res.body.data).toMatchObject({ plan: 'pro', processed: 0, remaining: 0 })
  })

  test('la ruta existe, es POST y está detrás del dueño de la plataforma', async () => {
    const { default: router } = await import('../routes/platformRoutes.js')
    const capa = router.stack.find(layer => layer.route?.path === '/plan-prices/apply')

    expect(capa?.route.methods).toEqual({ post: true })
    expect(capa.route.stack.at(-1).handle).toBe(applyPlanPrice)
    // El gate es el router.use del principio: ninguna ruta de plataforma se
    // registra antes que él.
    const indiceGate = router.stack.findIndex(layer => !layer.route)
    expect(indiceGate).toBeGreaterThanOrEqual(0)
    expect(indiceGate).toBeLessThan(router.stack.indexOf(capa))
  })
})

describe('precio de un plan · lo que se confirma antes de guardar', () => {
  const llamar = async (ctrl, body = {}) => {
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

    await runAsPlatformOwner(() =>
      ctrl({ body, user: { email: 'dueno@henko.test', role: 'admin' } }, res, err => {
        if (err) throw err
      }),
    )

    return res
  }

  const precios = () =>
    PlatformAiSetting.find({ setting: PLATFORM_AI_SETTINGS.PLAN_PRICE_STARTER })
      .sort({ createdAt: 1 })
      .lean()

  const MOTIVO = 'ajuste de precio de prueba'
  let piso
  let elDolar

  beforeEach(async () => {
    // Guardar un precio le pregunta el dólar al Banco Central.
    elDolar = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('sin red'))
    await PlatformAiSetting.deleteMany({})
    await refreshPlatformAiSettings()
    piso = getPlanPriceFloorArs('starter')
    // Un precio de partida conocido, apenas sobre el piso.
    await setPlatformAiOverride({
      setting: PLATFORM_AI_SETTINGS.PLAN_PRICE_STARTER,
      value: piso + 1000,
      changedByEmail: 'dueno@henko.test',
      reason: 'precio de partida',
    })
  })

  afterEach(async () => {
    elDolar.mockRestore()
    await PlatformAiSetting.deleteMany({})
    await refreshPlatformAiSettings()
  })

  test('el precio se guarda con el dólar de ese día, y borra los avisos de otro precio', async () => {
    const avisado = (announcedAmountArs, announcedAppliedAt = null) => ({
      announcedPlan: 'starter',
      announcedAmountArs,
      announcedAppliedAt,
    })
    const ids = [1, 2, 3].map(() => new mongoose.Types.ObjectId())
    const nuevo = piso + 5000
    const avisos = [avisado(piso + 1000), avisado(nuevo), avisado(piso + 1000, new Date())]
    for (const [i, mercadoPago] of avisos.entries()) {
      await crearComercio(ids[i], { name: `Avisado ${i}`, plan: 'starter', mercadoPago })
    }
    setRevenueFxRate(1650)

    try {
      const res = await llamar(updatePlanPrice, {
        plan: 'starter',
        priceArs: nuevo,
        reason: MOTIVO,
        // Con ese dólar el piso queda más alto.
        confirmLowPrice: true,
      })

      expect(res.statusCode).toBe(200)
      expect((await precios()).map(f => f.usdArs)).toEqual([null, 1650])
      const quedaron = await Promise.all(ids.map(id => Tenant.findById(id).lean()))
      expect(quedaron.map(t => t.integrations.subscriptionMercadoPago.announcedAmountArs)).toEqual([
        null,
        nuevo,
        piso + 1000,
      ])
    } finally {
      setRevenueFxRate(null)
      await Tenant.deleteMany({ _id: { $in: ids } })
    }
  })

  test('el piso cubre la bolsa de créditos y viaja al panel', async () => {
    expect(piso).toBeGreaterThan(0)

    const res = await llamar(getPlanPrices)

    expect(res.body.data.priceFloors).toEqual({
      starter: piso,
      pro: getPlanPriceFloorArs('pro'),
    })
  })

  test('bajo el piso no se guarda: pide confirmar y dice el mínimo', async () => {
    const res = await llamar(updatePlanPrice, {
      plan: 'starter',
      priceArs: piso - 1,
      reason: MOTIVO,
    })

    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({
      code: 'PLAN_PRICE_NEEDS_CONFIRMATION',
      floorArs: piso,
      currentPriceArs: piso + 1000,
    })
    expect(res.body.message).toMatch(/bolsa de créditos/)
    expect((await precios()).map(f => f.value)).toEqual([piso + 1000])
  })

  test('confirmado, se guarda', async () => {
    const res = await llamar(updatePlanPrice, {
      plan: 'starter',
      priceArs: piso - 1,
      reason: MOTIVO,
      confirmLowPrice: true,
    })

    expect(res.statusCode).toBe(200)
    expect((await precios()).map(f => f.value)).toEqual([piso + 1000, piso - 1])
  })

  test('la confirmación es un true de verdad, no cualquier cosa que lo parezca', async () => {
    const res = await llamar(updatePlanPrice, {
      plan: 'starter',
      priceArs: piso - 1,
      reason: MOTIVO,
      confirmLowPrice: 'true',
    })

    expect(res.statusCode).toBe(409)
    expect((await precios()).map(f => f.value)).toEqual([piso + 1000])
  })

  test('el piso es el precio más bajo cuyo neto para IA paga la bolsa con su impuesto', () => {
    // Este archivo apaga el impuesto de Google, arriba de todo: acá se prende,
    // porque el piso tiene que cubrirlo.
    const antes = process.env.AI_PROVIDER_TAX_RATE
    process.env.AI_PROVIDER_TAX_RATE = '0.21'

    try {
      const { salesTaxRate, paymentFeeRate, providerTaxRate, aiRevenueShare } =
        getRevenueAssumptions()
      // La bolsa base del plan (un crédito vale USD 0,002, USD_PER_CREDIT, que el
      // módulo no exporta), más el impuesto al pagarle a Google. La base y no la
      // que sale del precio: esa entra en cualquier precio por construcción.
      const costoArs =
        getPlanBaseCredits('starter') * 0.002 * getRevenueFxRate() * (1 + providerTaxRate)
      // De cada peso cobrado queda lo que dejan el IVA y la comisión; a IA va su parte.
      const netoParaIa = precio =>
        (precio / (1 + salesTaxRate) - precio * paymentFeeRate) * aiRevenueShare
      const pisoConImpuesto = getPlanPriceFloorArs('starter')

      expect(providerTaxRate).toBe(0.21)
      expect(netoParaIa(pisoConImpuesto)).toBeGreaterThanOrEqual(costoArs - 1e-6)
      expect(netoParaIa(pisoConImpuesto - 1)).toBeLessThan(costoArs)
    } finally {
      process.env.AI_PROVIDER_TAX_RATE = antes
    }
  })

  test('en el piso no pide nada', async () => {
    const res = await llamar(updatePlanPrice, { plan: 'starter', priceArs: piso, reason: MOTIVO })

    expect(res.statusCode).toBe(200)
  })

  test('una baja de más de la mitad se confirma aunque quede sobre el piso', async () => {
    await llamar(updatePlanPrice, { plan: 'starter', priceArs: piso * 4, reason: MOTIVO })

    const res = await llamar(updatePlanPrice, {
      plan: 'starter',
      priceArs: piso * 2 - 1,
      reason: MOTIVO,
    })

    expect(res.statusCode).toBe(409)
    expect(res.body.message).toMatch(/falte un cero/)
    expect(res.body.message).not.toMatch(/bolsa de créditos/)
  })

  test('el cero y quitar el precio no piden confirmación: no le cobran a nadie', async () => {
    expect(
      (await llamar(updatePlanPrice, { plan: 'starter', priceArs: 0, reason: MOTIVO })).statusCode,
    ).toBe(200)
    expect(
      (await llamar(updatePlanPrice, { plan: 'starter', priceArs: null, reason: MOTIVO }))
        .statusCode,
    ).toBe(200)
  })

  test('un motivo de menos de 10 caracteres se rechaza', async () => {
    const res = await llamar(updatePlanPrice, { plan: 'starter', priceArs: piso, reason: ' bhkh ' })

    expect(res.statusCode).toBe(400)
    expect(res.body.message).toMatch(/al menos 10 caracteres/)
    expect(await precios()).toHaveLength(1)
  })

  test.each([
    ['el freno', () => updateAiBudget, { usd: 50 }],
    ['el interruptor', () => updateAiSwitch, { disabled: true }],
    ['el dólar', () => updateUsdRate, { rate: 1500 }],
  ])('%s también pide 10 caracteres', async (_nombre, ctrl, body) => {
    const corto = await llamar(ctrl(), { ...body, reason: '123456789' })

    expect(corto.statusCode).toBe(400)
    expect(corto.body.message).toMatch(/al menos 10 caracteres/)
    expect((await llamar(ctrl(), { ...body, reason: '1234567890' })).statusCode).toBe(200)
  })

  test.each([
    ['suspender un comercio', () => updateTenantStatus, { suspended: true }],
    ['darlo de baja', () => deleteTenant, { confirmName: 'Caro' }],
    ['gobernarlo', () => updateTenantAiPolicy, { share: 0.5 }],
  ])('%s también pide 10 caracteres', async (_nombre, ctrl, body) => {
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

    await ctrl()(
      { params: { tenantId: String(CARO) }, body: { ...body, reason: 'mora' }, user: {} },
      res,
      err => {
        if (err) throw err
      },
    )

    expect(res.statusCode).toBe(400)
    expect(res.body.message).toMatch(/al menos 10 caracteres/)
  })
})

// Lo que Henkart paga por mes por cada servicio fijo, cargado desde el panel.
//
// POR QUÉ
//
// Los fijos estaban solo en variables de entorno, con USD 171 de tarifas públicas
// por defecto. Con todo en planes gratis, el margen informaba una pérdida de
// $ 276.863 que no existía, y corregirla exigía redesplegar.
describe('costos fijos cargados en el panel', () => {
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

  const cargar = async body => {
    const res = respuesta()
    await updateFixedCost({ body, user: { email: 'dueno@henko.test' } }, res, err => {
      if (err) throw err
    })
    return res
  }

  const previo = {}

  beforeEach(async () => {
    await PlatformAiSetting.collection.deleteMany({})
    previo.infra = process.env.PLATFORM_INFRA_MONTHLY_COST_USD
    previo.storage = process.env.PLATFORM_STORAGE_MONTHLY_COST_USD
    // Distintos de cero a propósito: así se ve cuándo manda el entorno y cuándo el panel.
    process.env.PLATFORM_INFRA_MONTHLY_COST_USD = '50'
    process.env.PLATFORM_STORAGE_MONTHLY_COST_USD = '20'
  })

  afterEach(async () => {
    process.env.PLATFORM_INFRA_MONTHLY_COST_USD = previo.infra
    process.env.PLATFORM_STORAGE_MONTHLY_COST_USD = previo.storage
    await PlatformAiSetting.collection.deleteMany({})
  })

  test('sin nada cargado mandan las variables de entorno', async () => {
    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.fixedCostsSource).toBe('environment')
    expect(totals.totalSharedFixedCostsArs).toBe(70_000)
    expect(totals.fixedCostLines.every(linea => linea.usd === null)).toBe(true)
  })

  test('con un servicio cargado manda el panel y lo vacío cuenta como cero', async () => {
    // Sumarle la tarifa de entorno a lo que no se cargó inventaría un costo:
    // quien cargó «Render, 7 dólares» dijo qué paga.
    expect(
      (await cargar({ line: 'server', usd: 7, reason: 'Render plan Starter' })).statusCode,
    ).toBe(200)

    const { totals } = await getPlatformMarginReport(PERIODO)
    const servidor = totals.fixedCostLines.find(linea => linea.key === 'server')

    expect(totals.fixedCostsSource).toBe('panel')
    expect(totals.infraCostArs).toBe(7000)
    expect(totals.storageCostArs).toBe(0)
    expect(totals.totalSharedFixedCostsArs).toBe(7000)
    expect(servidor).toMatchObject({ usd: 7, ars: 7000, changedByEmail: 'dueno@henko.test' })
  })

  test('las imágenes van a almacenamiento y el resto a infraestructura', async () => {
    await cargar({ line: 'images', usd: 89, reason: 'Cloudinary plan Plus' })
    await cargar({ line: 'database', usd: 57.5, reason: 'MongoDB Atlas M10' })
    await cargar({ line: 'web', usd: 20, reason: 'Vercel plan Pro' })

    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.storageCostArs).toBe(89_000)
    expect(totals.infraCostArs).toBe(77_500)
  })

  test('el cero vale, y vaciarlos todos devuelve el mando al entorno', async () => {
    // Cero es «está en el plan gratis», que no es lo mismo que «sin cargar».
    await cargar({ line: 'images', usd: 0, reason: 'Cloudinary plan gratis' })

    let { totals } = await getPlatformMarginReport(PERIODO)
    expect(totals.fixedCostsSource).toBe('panel')
    expect(totals.totalSharedFixedCostsArs).toBe(0)

    await cargar({ line: 'images', usd: null, reason: 'vuelvo a las variables' })
    ;({ totals } = await getPlatformMarginReport(PERIODO))
    expect(totals.fixedCostsSource).toBe('environment')
    expect(totals.totalSharedFixedCostsArs).toBe(70_000)
  })

  test('un mes cerrado no cambia por un costo cargado hoy', async () => {
    await cargar({ line: 'server', usd: 7, reason: 'Render plan Starter' })

    const [anio, mes] = PERIODO.split('-').map(Number)
    const anterior = mes === 1 ? `${anio - 1}-12` : `${anio}-${String(mes - 1).padStart(2, '0')}`
    const { totals } = await getPlatformMarginReport(anterior)

    expect(totals.fixedCostsSource).toBe('environment')
    expect(totals.totalSharedFixedCostsArs).toBe(70_000)
  })

  test('sin variables ni panel dice que son tarifas públicas', async () => {
    delete process.env.PLATFORM_INFRA_MONTHLY_COST_USD
    delete process.env.PLATFORM_STORAGE_MONTHLY_COST_USD

    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.fixedCostsSource).toBe('default')
    expect(totals.totalSharedFixedCostsArs).toBe(171_000)
  })

  test.each([
    ['un servicio que no existe', { line: 'google', usd: 5, reason: 'factura de Google' }],
    ['un monto negativo', { line: 'server', usd: -1, reason: 'Render plan Starter' }],
    ['un monto vacío', { line: 'server', usd: '', reason: 'Render plan Starter' }],
    ['un monto absurdo', { line: 'server', usd: 1_000_000, reason: 'Render plan Starter' }],
    ['un motivo corto', { line: 'server', usd: 7, reason: 'render' }],
  ])('rechaza %s sin guardar nada', async (_caso, body) => {
    expect((await cargar(body)).statusCode).toBe(400)
    expect(await PlatformAiSetting.collection.countDocuments({})).toBe(0)
  })
})

// El IVA de los planes, la comisión de Mercado Pago y los impuestos de Google. No son
// técnicos: dependen de la condición fiscal del dueño, y cambiarlos en Render exigía un
// deploy sin autor ni motivo. Y no solo mueven el margen: el tope de IA sale del neto.
describe('impuestos y comisiones cargados en el panel', () => {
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

  const cargar = async body => {
    const res = respuesta()
    await updateRevenueAssumption({ body, user: { email: 'dueno@henko.test' } }, res, err => {
      if (err) throw err
    })
    return res
  }

  const linea = (totals, key) => totals.revenueAssumptionLines.find(item => item.key === key)

  beforeEach(async () => {
    await PlatformAiSetting.collection.deleteMany({})
    await refreshPlatformAiSettings()
  })

  afterEach(async () => {
    await PlatformAiSetting.collection.deleteMany({})
    await refreshPlatformAiSettings()
  })

  test('sin nada cargado manda la variable de entorno', async () => {
    // Este archivo arranca con PLAN_PRICE_TAX_RATE=0.
    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.salesTaxRate).toBe(0)
    expect(linea(totals, 'salesTaxRate')).toMatchObject({
      rate: 0,
      source: 'environment',
      changedByEmail: null,
    })
  })

  test('lo cargado manda en el margen y en el tope de IA, en el acto', async () => {
    expect(
      (await cargar({ key: 'salesTaxRate', rate: 0.21, reason: 'paso a responsable inscripto' }))
        .statusCode,
    ).toBe(200)

    const { totals } = await getPlatformMarginReport(PERIODO)

    expect(totals.salesTaxRate).toBe(0.21)
    expect(linea(totals, 'salesTaxRate')).toMatchObject({
      rate: 0.21,
      source: 'panel',
      changedByEmail: 'dueno@henko.test',
      reason: 'paso a responsable inscripto',
    })
    // El medidor lo lee de memoria: no espera al próximo refresco.
    expect(getRevenueAssumptions().salesTaxRate).toBe(0.21)
  })

  test('el cero vale, y vaciarlo devuelve el mando al entorno', async () => {
    // Cero es «el monotributista no paga IVA», que no es lo mismo que «sin cargar».
    await cargar({ key: 'providerTaxRate', rate: 0, reason: 'el dólar cargado ya lo incluye' })

    let { totals } = await getPlatformMarginReport(PERIODO)
    expect(totals.providerTaxRate).toBe(0)
    expect(linea(totals, 'providerTaxRate').source).toBe('panel')

    await cargar({ key: 'providerTaxRate', rate: null, reason: 'vuelvo a las variables' })
    ;({ totals } = await getPlatformMarginReport(PERIODO))
    expect(linea(totals, 'providerTaxRate').source).not.toBe('panel')
  })

  test('un mes cerrado no cambia por un IVA cargado hoy', async () => {
    await cargar({ key: 'salesTaxRate', rate: 0.21, reason: 'paso a responsable inscripto' })

    const [anio, mes] = PERIODO.split('-').map(Number)
    const anterior = mes === 1 ? `${anio - 1}-12` : `${anio}-${String(mes - 1).padStart(2, '0')}`
    const { totals } = await getPlatformMarginReport(anterior)

    expect(totals.salesTaxRate).toBe(0)
    expect(linea(totals, 'salesTaxRate').source).toBe('environment')
  })

  test.each([
    [
      'un supuesto que no existe',
      { key: 'aiRevenueShare', rate: 0.5, reason: 'más IA para todos' },
    ],
    [
      'un porcentaje negativo',
      { key: 'salesTaxRate', rate: -0.1, reason: 'responsable inscripto' },
    ],
    ['un porcentaje vacío', { key: 'salesTaxRate', rate: '', reason: 'responsable inscripto' }],
    // 21 en lugar de 0,21: un IVA del 2.100% pondría el neto en negativo.
    [
      'un porcentaje escrito entero',
      { key: 'salesTaxRate', rate: 21, reason: 'responsable inscripto' },
    ],
    ['un motivo corto', { key: 'salesTaxRate', rate: 0.21, reason: 'iva' }],
  ])('rechaza %s sin guardar nada', async (_caso, body) => {
    expect((await cargar(body)).statusCode).toBe(400)
    expect(await PlatformAiSetting.collection.countDocuments({})).toBe(0)
  })
})
