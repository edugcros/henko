// 📁 src/test/aiDualBudget.test.js
//
// Dos controles de gasto, no uno con dos nombres.
//
//   tokens → VOLUMEN. No depende de ningún precio, así que es la red cuando el
//            catálogo de tarifas está viejo o el modelo no figura en él.
//   usd    → PLATA. Es lo que Henkart paga, y el único que sube cuando la cadena
//            de respaldo entrega un modelo cinco veces más caro sin que se
//            mueva un solo token de más.
//
// El caso que motiva todo esto: entre gemini-3.6-flash (0,75/3,75 por millón) y
// gemini-3.1-flash-lite (0,25/1,50) hay 5x. El mismo tope de tokens puede
// costar veinte dólares o cien según qué modelo esté respondiendo, y eso lo
// decide la cadena de respaldo cuando el pedido está saturado, no una
// configuración.
//
// Contra base real: lo que se prueba es el disyuntor que corta la IA de TODOS
// los comercios, y con mocks se probaría el mock.

import { readFileSync } from 'node:fs'

import mongoose from 'mongoose'
import { crearReplicaEnMemoria, esperarA, runAsPlatformOwner } from './testDB.js'

process.env.AI_AGENT_SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64url')
// El panel del comercio resuelve su clave: sin la de plataforma no habria tope que mostrar.
process.env.GEMINI_API_KEY = 'AIzaTEST'
// Cotización fija para evitar consultas externas del BCRA durante los tests.
process.env.USD_ARS_RATE = '1530'

const { default: AiOperation } = await import('../models/aiOperationModel.js')
const { default: AiProviderCall } = await import('../models/aiProviderCallModel.js')
const { default: AiConsumptionLedger } = await import('../models/aiConsumptionLedgerModel.js')
const { default: AiPlatformUsage } = await import('../models/aiPlatformUsageModel.js')
const { default: AiUsage } = await import('../models/aiUsageModel.js')
const { default: AiTenantPolicy } = await import('../models/aiTenantPolicyModel.js')
const { default: AiRateWindow } = await import('../models/aiRateWindowModel.js')
const {
  reserveAiBudget,
  refundAiBudget,
  recordTokenSpend,
  recordImageProviderCall,
  recordImageProviderFailure,
  AI_METRICS,
  DENY_REASONS,
  buildBudgetDenialMessage,
  checkAiEntitlement,
  getAiDenialStatus,
} = await import('../services/ai/aiBudgetService.js')
const { getAiBudgetSnapshot } = await import('../services/ai/aiBudgetService.js')
const { getCurrentPeriod, getPreviousPeriod } = await import('../services/ai/aiPeriod.js')
const {
  getExtraCredits,
  getNetRevenueArs,
  getPlanAiUsdCeiling,
  getContractedPlanPriceArs,
  getPlanCommitment,
  getPlanCredits,
  getPlanLimit,
  getPlanNetRevenueUsd,
  getRevenueAssumptions,
  getPlatformBrakeOverrides,
  getPlatformBudgetSource,
  getPlatformMonthlyTokenBudget,
  getPlatformMonthlyUsdBudget,
  getPlatformUsdBudgetSource,
  getSharedKeyTenantUsdCap,
  getTenantPlanFraction,
  getTrialPlanShare,
  setPlatformCommitmentSnapshot,
  setRevenueFxRate,
} = await import('../services/ai/aiPlanPolicy.js')
const { invalidateTenantAiProfile, loadTenantAiProfile, markAiRenewal } =
  await import('../services/ai/aiCredentialsService.js')
const { encryptSecret } = await import('../services/aiAgent/secretCryptoService.js')
const { refreshPlatformAiSettings, setPlatformAiOverride, setTenantAiPolicy } =
  await import('../services/ai/platformAiSettingService.js')
const { PLATFORM_AI_SETTINGS } = await import('../models/platformAiSettingModel.js')
const { getPlatformCommitment: getPlatformCommitmentRaw, refreshPlatformCommitment } =
  await import('../services/ai/aiSpendReportService.js')
const getPlatformCommitment = (...args) =>
  runAsPlatformOwner(() => getPlatformCommitmentRaw(...args))
const { cacheDel, cacheSet } = await import('../utils/cache.js')

const TENANT = '64b7f0000000000000000001'

const PERFIL = {
  tenantId: TENANT,
  plan: 'starter',
  subscriptionStatus: 'active',
  trialEndsAt: null,
  keySource: 'platform',
  apiKey: 'AIzaTEST',
}

// "Activo" lo pone la autorización de la suscripción, no el cobro: sin un cobro
// verificado el comercio recibe solo la parte de la prueba. Los comercios de los tests
// que no miden el cobro se eximen, que es como se comportaba un activo sin cobro antes.
const eximir = (...ids) => {
  const ya = (process.env.AI_BILLING_EXEMPT_TENANT_IDS || '').split(',').filter(Boolean)
  process.env.AI_BILLING_EXEMPT_TENANT_IDS = [...ya, ...ids.map(String)].join(',')
}

let mongod
let contador = 0

/**
 * El disyuntor se pregunta por AHORA, no por el período que pide la reserva:
 * usa getCurrentPeriod() para leer el consumo y para su caché. Escribir el
 * consumo en un período inventado no lo afecta — el primer intento de estos
 * tests lo hacía y todos pasaban por el lado equivocado.
 */
const PERIODO_REAL = getCurrentPeriod()

beforeAll(async () => {
  mongod = await crearReplicaEnMemoria()
  await mongoose.connect(mongod.getUri())
  // Estos índices sostienen las garantías de concurrencia y deben existir
  // antes de lanzar reservas paralelas.
  await AiOperation.init()
  await AiProviderCall.init()
  await AiConsumptionLedger.init()
  await AiPlatformUsage.init()
  await AiUsage.init()
  await AiRateWindow.init()
}, 180000)

afterAll(async () => {
  await mongoose.disconnect()
  await mongod.stop()
})

beforeEach(async () => {
  delete process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET
  delete process.env.AI_PLATFORM_MONTHLY_USD_BUDGET
  delete process.env.AI_BILLING_EXEMPT_TENANT_IDS
  // La fracción por comercio decide su techo en plata, así que un test que la
  // mueve se la dejaría puesta al siguiente.
  delete process.env.AI_PLATFORM_PER_TENANT_SHARE

  // La decisión se cachea 30 segundos por período. Sin borrarla, el segundo
  // test leería la del primero.
  await cacheDel(`ai:platform:breaker:${PERIODO_REAL}`)
  await AiPlatformUsage.deleteMany({ period: PERIODO_REAL })
  // El limitador de velocidad es independiente del presupuesto mensual.
  // Cada caso arranca con ventanas limpias para no contaminar al siguiente.
  await AiRateWindow.collection.deleteMany({})

  // También el contador del comercio: los casos que usan el tenant fijo
  // comparten período y tenant, así que sin esto el cupo llega acumulado y una
  // reserva se deniega por cuota cuando el test creía estar midiendo el techo
  // de plataforma.
  await AiUsage.deleteMany({ period: PERIODO_REAL }).setOptions({ ignoreTenant: true, platformScope: 'test:fixture-cleanup' })

  // Lo que un caso le decidió al comercio no puede llegar al siguiente.
  await AiTenantPolicy.collection.deleteMany({})
})

/** Una clave de operación distinta por caso; el período es siempre el real. */
const nuevaClave = () => `caso-${contador++}`

const conConsumo = async ({ tokens = 0, costUsd = 0 }) => {
  await AiPlatformUsage.updateOne(
    { period: PERIODO_REAL },
    {
      $set: { tokens, estimatedCostUsd: costUsd },
      $setOnInsert: { period: PERIODO_REAL },
    },
    { upsert: true },
  )
}

const reservar = (operationId, tenantId = TENANT) =>
  reserveAiBudget({
    tenantId,
    metric: AI_METRICS.AGENT_MESSAGES,
    profile: { ...PERFIL, tenantId },
    period: PERIODO_REAL,
    operationId,
  })

const usoDelComercio = () =>
  AiUsage.findOne({ tenantId: TENANT, period: PERIODO_REAL })
    .setOptions({ tenantId: TENANT })
    .lean()

const operacion = operationId =>
  AiOperation.findOne({ tenantId: TENANT, operationId }).setOptions({ tenantId: TENANT }).lean()

describe('una operación reabierta retiene y libera su reserva', () => {
  test('el reintento tras una devolución no deja plata retenida', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10'
    process.env.AI_PLATFORM_PER_TENANT_SHARE = '1'

    const operationId = nuevaClave()

    await reservar(operationId)
    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      operationId,
      period: PERIODO_REAL,
    })
    await reservar(operationId)

    const reabierta = await operacion(operationId)

    expect(reabierta.status).toBe('running')
    expect(reabierta.reservedCostUsd).toBeGreaterThan(0)
    expect(reabierta.reservedTenantCostUsd).toBeGreaterThan(0)

    await recordTokenSpend({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      model: 'gemini-3.1-flash-lite',
      profile: PERFIL,
      period: PERIODO_REAL,
      operationId,
    })

    const [comercio, plataforma] = await Promise.all([
      usoDelComercio(),
      AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean(),
    ])

    expect(comercio.reservedCostUsd).toBe(0)
    expect(plataforma.reservedCostUsd).toBe(0)
  })

  test('el reintento en otro mes libera la reserva de ese mes', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10'

    const operationId = nuevaClave()
    const pedir = period =>
      reserveAiBudget({
        tenantId: TENANT,
        metric: AI_METRICS.AGENT_MESSAGES,
        profile: PERFIL,
        period,
        operationId,
      })

    await pedir('2031-01')
    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      operationId,
      period: '2031-01',
    })
    await pedir('2031-02')

    expect((await operacion(operationId)).period).toBe('2031-02')
  })
})

describe('una imagen no deja plata retenida', () => {
  const imagen = operationId =>
    reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      amount: 1,
      profile: PERFIL,
      period: PERIODO_REAL,
      operationId,
      provider: 'cloudflare',
      forcePlatformBilling: true,
    })

  test('un intento fallido queda auditado sin convertirse en consumo ni duplicarse', async () => {
    const operationId = nuevaClave()
    const antes = await usoDelComercio()
    await imagen(operationId)

    const input = {
      tenantId: TENANT,
      operationId,
      provider: 'cloudflare',
      requestedProvider: 'gemini',
      requestedModel: 'gemini-3.1-flash-image',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
      errorCode: 'IMAGE_INPUT_REJECTED',
      statusCode: 400,
      callId: 'image-edit-attempt:cloudflare',
    }

    expect(await recordImageProviderFailure(input)).toBe(true)
    expect(await recordImageProviderFailure(input)).toBe(false)

    // La imagen se contabiliza al reservar porque su precio es conocido por
    // adelantado. Si el proveedor la rechaza, el flujo debe registrar el
    // intento y luego compensar ese consumo con el evento refunded.
    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      operationId,
      period: PERIODO_REAL,
      provider: 'cloudflare',
    })

    // writeLedgerEntry es deliberadamente asíncrono para que la contabilidad
    // nunca bloquee una respuesta de IA. Esperamos el asiento append-only en
    // vez de asumir que ya se confirmó al volver refundAiBudget.
    const devoluciones = await esperarA(
      () =>
        AiConsumptionLedger.countDocuments({
          tenantId: TENANT,
          operationId: { $regex: '^' + operationId + ':attempt:.*:refund$' },
          event: 'refunded',
        }).setOptions({ tenantId: TENANT }),
      count => count === 1,
    )

    const [llamada, despues, consumos] = await Promise.all([
      AiProviderCall.findOne({
        tenantId: TENANT,
        operationId,
        callId: 'image-edit-attempt:cloudflare',
      }).setOptions({ tenantId: TENANT }).lean(),
      usoDelComercio(),
      AiConsumptionLedger.countDocuments({
        tenantId: TENANT,
        operationId: { $regex: '^' + operationId + ':attempt:' },
        event: 'consumed',
      }).setOptions({ tenantId: TENANT }),
    ])

    expect(llamada).toMatchObject({
      provider: 'cloudflare',
      requestedProvider: 'gemini',
      requestedModel: 'gemini-3.1-flash-image',
      actualModel: '@cf/black-forest-labs/flux-2-klein-9b',
      ok: false,
      errorCode: 'IMAGE_INPUT_REJECTED:HTTP_400',
      costUsd: 0,
      tenantProviderCostUsd: 0,
    })
    expect(despues.counters.imageEdits).toBe(antes?.counters?.imageEdits || 0)
    expect(despues.reservedCostUsd).toBe(antes?.reservedCostUsd || 0)
    expect(despues.estimatedCostUsd).toBeCloseTo(antes?.estimatedCostUsd || 0, 10)
    // El ledger es append-only: conserva el cargo original y su compensación.
    // El consumo neto, no el número de filas consumidas, debe ser cero.
    expect(consumos).toBe(1)
    expect(devoluciones).toBe(1)
    expect(consumos - devoluciones).toBe(0)
  })

  test('devolver una imagen no deja reservas ni gasto', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10'
    process.env.AI_PLATFORM_PER_TENANT_SHARE = '1'

    const operationId = nuevaClave()

    await imagen(operationId)
    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      operationId,
      period: PERIODO_REAL,
      provider: 'cloudflare',
    })

    const [comercio, plataforma] = await Promise.all([
      usoDelComercio(),
      AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean(),
    ])

    expect(comercio.reservedCostUsd).toBe(0)
    expect(comercio.estimatedCostUsd).toBeCloseTo(0, 10)
    expect(plataforma.reservedCostUsd).toBe(0)
    expect(plataforma.estimatedCostUsd).toBeCloseTo(0, 10)
  })

  // Optimizar el prompt son tokens de Gemini: Google los cobra aunque la imagen
  // después falle, y no son parte de la cuota de imágenes.
  test('los tokens del prompt no tocan la cuota y sobreviven a la devolución', async () => {
    const operationId = nuevaClave()

    await imagen(operationId)
    await recordTokenSpend({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      inputTokens: 1000,
      outputTokens: 100,
      totalTokens: 1100,
      model: 'gemini-3.1-flash-lite',
      profile: PERFIL,
      period: PERIODO_REAL,
      operationId,
      callId: 'prompt:gemini-3.1-flash-lite',
    })

    expect((await usoDelComercio()).counters.imageEdits).toBe(1)

    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      operationId,
      period: PERIODO_REAL,
      provider: 'cloudflare',
    })

    const devuelto = await usoDelComercio()

    expect(devuelto.counters.imageEdits).toBe(0)
    expect(devuelto.estimatedCostUsd).toBeCloseTo(0.0004, 8)
  })
})

describe('imágenes facturadas a la plataforma aunque Gemini use BYOK', () => {
  test('clasifica el pagador como plataforma y libera la reserva al liquidar', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10'
    process.env.AI_PLATFORM_PER_TENANT_SHARE = '1'

    const operationId = nuevaClave()
    const resultado = await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      amount: 1,
      profile: { ...PERFIL, keySource: 'tenant' },
      period: PERIODO_REAL,
      operationId,
      provider: 'cloudflare',
      forcePlatformBilling: true,
    })

    expect(resultado.allowed).toBe(true)

    const costoEsperado = 0.0006336
    const operacion = await esperarA(
      () =>
        AiOperation.findOne({ tenantId: TENANT, operationId })
          .setOptions({ tenantId: TENANT })
          .lean(),
      row => row?.status === 'completed',
    )
    const [usoTenant, usoPlataforma] = await Promise.all([
      AiUsage.findOne({ tenantId: TENANT, period: PERIODO_REAL })
        .setOptions({ tenantId: TENANT })
        .lean(),
      AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean(),
    ])

    expect(operacion.status).toBe('completed')
    expect(operacion.reservedCostUsd).toBe(0)
    expect(operacion.reservedTenantCostUsd).toBe(0)

    // El importe pasa a gasto liquidado y deja de figurar como reserva.
    expect(usoTenant.estimatedCostUsd).toBeCloseTo(costoEsperado, 10)
    expect(usoTenant.reservedCostUsd).toBe(0)
    expect(usoPlataforma.estimatedCostUsd).toBeCloseTo(costoEsperado, 10)
    expect(usoPlataforma.reservedCostUsd).toBe(0)

    // AiProviderCall queda como respaldo durable para reconstruir la fila
    // contable si la escritura asíncrona del ledger se pierde.
    await recordImageProviderCall({
      tenantId: TENANT,
      operationId,
      provider: 'cloudflare',
    })

    const llamadaDurable = await AiProviderCall.findOne({
      tenantId: TENANT,
      operationId,
      callId: 'main',
    })
      .setOptions({ tenantId: TENANT })
      .lean()
    expect(llamadaDurable.usageUnit).toBe('units')
    expect(llamadaDurable.unitQuantity).toBe(1)
    expect(llamadaDurable.unitLabel).toBe('image')
    expect(llamadaDurable.unitCostTotalUsd).toBeCloseTo(costoEsperado, 10)
    expect(llamadaDurable.costCurrency).toBe('USD')
    expect(llamadaDurable.tenantProviderCostCurrency).toBe('USD')
    expect(llamadaDurable.costUsd).toBeCloseTo(costoEsperado, 10)
    expect(llamadaDurable.tenantProviderCostUsd).toBeCloseTo(costoEsperado, 10)
    expect(llamadaDurable.provider).toBe('cloudflare')
    expect(llamadaDurable.actualModel).toBe('@cf/black-forest-labs/flux-1-schnell')
    expect(llamadaDurable.unitPricingSource).toBe('catalog')
    expect(llamadaDurable.unitSourceUrl).toBe(
      'https://developers.cloudflare.com/workers-ai/platform/pricing/',
    )

    // Aunque el perfil del comercio es BYOK, el gasto de esta operación lo
    // paga Henkart y debe figurar como platform en el libro.
    const fila = await esperarA(
      () =>
        AiConsumptionLedger.findOne({
          tenantId: TENANT,
          period: PERIODO_REAL,
          operationId: { $regex: '^' + operationId + ':attempt:' },
          event: 'consumed',
        })
          .setOptions({ tenantId: TENANT })
          .lean(),
      row => Boolean(row),
    )
    expect(fila.keySource).toBe('platform')
    expect(fila.costUsd).toBeCloseTo(costoEsperado, 10)
    expect(fila.unit).toBe('units')
  })
})

describe('los límites de emergencia cuando faltan ENV explícitos', () => {
  test('el techo de tokens sigue operando cuando el margen USD no se agotó', async () => {
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '1000'
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '2000000'

    await conConsumo({ tokens: 1000, costUsd: 999999 })

    const resultado = await reservar(nuevaClave())

    expect(resultado.allowed).toBe(false)
    expect(resultado.reason).toBe(DENY_REASONS.PLATFORM_BUDGET)
    expect(resultado.detail).toBe('tokens')
  })

  test('sin ENV global explícito, el consumo bajo los límites de emergencia se permite', async () => {
    // Los defaults de emergencia son finitos: 4.000 millones de tokens y USD 1.000.
    // Este consumo queda por debajo de ambos y deja margen para la reserva de USD 0,01.
    await conConsumo({ tokens: 99_999_999, costUsd: 999 })

    const resultado = await reservar(nuevaClave())

    expect(resultado.allowed).toBe(true)

    const uso = await AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean()
    expect(uso.reservedCostUsd).toBeCloseTo(0.01, 6)
  })
})

describe('el techo en dólares corta por su cuenta', () => {
  test('el gasto se pasa y los tokens no: corta igual', async () => {
    // ESTE es el caso que el tope de tokens no puede ver. La cadena de
    // respaldo entregó un modelo cinco veces más caro: el volumen va por el
    // 10% y la plata ya se pasó.
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '1000000'
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '100'

    await conConsumo({ tokens: 100000, costUsd: 100.5 })

    const resultado = await reservar(nuevaClave())

    expect(resultado.allowed).toBe(false)
    expect(resultado.detail).toBe('usd')
  })

  test('los tokens se pasan y el gasto no: también corta', async () => {
    // El techo de tokens no queda decorativo. Es la red cuando el número en
    // dólares está mal: sale de multiplicar tokens por un catálogo de precios,
    // y un modelo que no figura se cobra con la tarifa de respaldo.
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '1000'
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '100'

    await conConsumo({ tokens: 1500, costUsd: 3 })

    const resultado = await reservar(nuevaClave())

    expect(resultado.allowed).toBe(false)
    expect(resultado.detail).toBe('tokens')
  })

  test('con los dos pasados, se informa el de la plata', async () => {
    // Entre dos techos superados, el que hay que contarle al dueño de la
    // plataforma es el que le cuesta dinero.
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '1000'
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10'

    await conConsumo({ tokens: 5000, costUsd: 50 })

    const resultado = await reservar(nuevaClave())

    expect(resultado.allowed).toBe(false)
    expect(resultado.detail).toBe('usd')
  })

  test('debajo de los dos techos, pasa', async () => {
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '1000000'
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '100'

    await conConsumo({ tokens: 500, costUsd: 4.2 })

    const resultado = await reservar(nuevaClave())

    expect(resultado.allowed).toBe(true)
  })

  test('el techo en dólares admite decimales', async () => {
    // A diferencia del de tokens, no se redondea a entero: un techo de 99,50
    // es perfectamente razonable y redondearlo a 99 cortaría medio dólar antes.
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '99.50'

    await conConsumo({ tokens: 10, costUsd: 99.4 })
    expect((await reservar(nuevaClave())).allowed).toBe(true)

    await cacheDel(`ai:platform:breaker:${PERIODO_REAL}`)
    await conConsumo({ tokens: 10, costUsd: 99.6 })
    expect((await reservar(nuevaClave())).allowed).toBe(false)
  })
})

// ─── BLOQUE 10 · cien al mismo tiempo ───────────────────────────────────────
//
// El costo real se conoce DESPUÉS de la respuesta. Entre comprobar el techo y
// ese momento hay una ventana, y con cien requests simultáneos los cien pasan
// la comprobación y los cien gastan. Un techo que se comprueba y no se reserva
// no es un techo: es una sugerencia.

describe('concurrencia · el techo se reserva, no se consulta', () => {
  const PLATA = 0.01 // lo que se compromete por operación de agentMessages

  test('cien reservas simultáneas contra un techo de USD 1', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '1'

    // Esta prueba mide únicamente el techo GLOBAL. Cada solicitud usa un
    // tenant distinto, así no interviene el rate limit individual ni el techo
    // en dólares de un solo comercio. La fracción completa evita ese segundo
    // límite como factor de interferencia.
    process.env.AI_PLATFORM_PER_TENANT_SHARE = '1'

    const resultados = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        reservar(`concurrente-${i}`, new mongoose.Types.ObjectId().toString()),
      ),
    )

    const permitidas = resultados.filter(r => r.allowed).length
    const denegadas = resultados.filter(r => !r.allowed)

    // USD 1 / USD 0,01 = 100 exactas. Ni una más.
    expect(permitidas).toBeLessThanOrEqual(1 / PLATA)

    const doc = await AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean()

    // Lo comprometido no puede pasarse del techo. Sin la reserva atómica esto
    // daba 100 permitidas sin importar el techo.
    expect(doc.reservedCostUsd).toBeLessThanOrEqual(1)
    expect(doc.reservedCostUsd).toBeCloseTo(permitidas * PLATA, 6)

    if (denegadas.length > 0) {
      expect(denegadas[0].reason).toBe(DENY_REASONS.PLATFORM_BUDGET)
      expect(denegadas[0].detail).toBe('usd')
    }
  }, 60000)

  test('con techo holgado, las cien entran', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '1000'

    // Igual que en el caso anterior, cada reserva corresponde a otro comercio
    // para aislar la concurrencia del presupuesto global.
    const resultados = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        reservar(`holgadas-${i}`, new mongoose.Types.ObjectId().toString()),
      ),
    )

    expect(resultados.filter(r => r.allowed)).toHaveLength(100)
  }, 60000)
})

describe('liquidación · se devuelve la diferencia', () => {
  test('reservado 0,01 · real 0,0034 · queda retenido 0', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10'

    const operationId = nuevaClave()
    const reserva = await reservar(operationId)
    expect(reserva.allowed).toBe(true)

    const conReserva = await AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean()
    expect(conReserva.reservedCostUsd).toBeCloseTo(0.01, 6)
    // Todavía no se gastó nada: la auditoría contable compara este número
    // contra el libro y no puede incluir plata comprometida.
    expect(conReserva.estimatedCostUsd || 0).toBe(0)

    await recordTokenSpend({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 2000,
      outputTokens: 500,
      profile: PERFIL,
      period: PERIODO_REAL,
      operationId,
    })
    // Se sondea la liquidación en vez de dormir 300 ms a ojo: termina apenas
    // ocurre, y si la máquina está lenta aguanta en lugar de fallar sin que
    // nada esté roto.
    const liquidado = await esperarA(
      () => AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean(),
      doc => doc?.reservedCostUsd === 0,
    )

    // La retención vuelve a cero y queda SOLO el gasto real.
    expect(liquidado.reservedCostUsd).toBe(0)
    expect(liquidado.estimatedCostUsd).toBeGreaterThan(0)
    expect(liquidado.estimatedCostUsd).toBeLessThan(0.01)
  })

  test('una reserva denegada por cuota del comercio no retiene plata', async () => {
    // Sin esto, un comercio sin cupo le comería el techo a la plataforma con
    // cada intento fallido.
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period: PERIODO_REAL,
      operationId: nuevaClave(),
      limitOverride: 1,
    })
    const denegada = await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period: PERIODO_REAL,
      operationId: nuevaClave(),
      limitOverride: 1,
    })

    expect(denegada.allowed).toBe(false)

    const doc = await AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean()
    // Solo la que sí reservó retiene.
    expect(doc.reservedCostUsd).toBeCloseTo(0.01, 6)
  })

  test('devolver la operación suelta lo comprometido', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10'

    const operationId = nuevaClave()
    await reservar(operationId)

    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      period: PERIODO_REAL,
      operationId,
    })
    const doc = await esperarA(
      () => AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean(),
      d => d?.reservedCostUsd === 0,
    )
    expect(doc.reservedCostUsd).toBe(0)
  })

  test('sin ENV USD explícito reserva contra el presupuesto de emergencia', async () => {
    // El fallback finito mantiene una reserva atómica también cuando Render
    // todavía no tiene el presupuesto específico cargado.
    const resultado = await reservar(nuevaClave())

    expect(resultado.allowed).toBe(true)

    const doc = await AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean()
    expect(doc?.reservedCostUsd || 0).toBeCloseTo(0.01, 6)
  })
})

// EL TECHO EN PLATA DE UN COMERCIO.
//
// POR QUE NO ALCANZABA EL DE TOKENS
//
// Lo dice el catalogo de precios: entre un modelo y otro de la cadena hay 5x de
// diferencia de tarifa, asi que el mismo tope de tokens puede costar veinte
// dolares o cien segun quien conteste — y eso lo decide la cadena de respaldo,
// no una politica. El techo en plata existia SOLO a nivel plataforma, o sea que
// cuando UN comercio se desbocaba el disyuntor cortaba para TODOS: el control
// existia, pero en la unidad equivocada y repartiendo el dano entre comercios
// que no habian hecho nada.
describe('techo en plata por comercio', () => {
  const PLATA = 0.01 // lo que se compromete por operacion de agentMessages

  const acotarEnPlata = usdCap =>
    setTenantAiPolicy({
      tenantId: TENANT,
      usdCap,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })

  test('corta a este comercio y no a la plataforma entera', async () => {
    // Techo global holgado, tope del comercio chico: lo que tiene que morder es el
    // del comercio, no el global.
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '2'
    // Este caso valida el disyuntor monetario, no el límite de frecuencia.
    // Deshabilitamos solo el throttle temporal en el entorno de test para que
    // las solicitudes concurrentes lleguen a competir por el usdCap.
    process.env.AI_RATE_LIMIT_PER_MINUTE = '1000'
    process.env.AI_RATE_LIMIT_PER_HOUR = '10000'
    await acotarEnPlata(0.1)

    const resultados = await Promise.all(
      Array.from({ length: 30 }, (_, i) => reservar(`plata-tenant-${i}`)),
    )

    const permitidas = resultados.filter(r => r.allowed).length
    const denegadas = resultados.filter(r => !r.allowed)

    // USD 0,10 / USD 0,01 = 10 exactas.
    expect(permitidas).toBeLessThanOrEqual(10)
    expect(denegadas.length).toBeGreaterThan(0)

    // El motivo distingue quien se quedo sin plata. Si dijera
    // platform_budget_exhausted, quien mire el log concluiria que hay que subir
    // el techo global cuando el problema es un solo comercio.
    expect(denegadas[0].reason).toBe(DENY_REASONS.TENANT_USD_BUDGET)

    // Y la plataforma sigue con plata: el daño no se reparte.
    const plataforma = await AiPlatformUsage.findOne({ period: PERIODO_REAL }).lean()
    expect(plataforma.reservedCostUsd).toBeLessThan(2)
  }, 60000)

  test('lo comprometido del comercio no se pasa de su techo', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '2'
    process.env.AI_RATE_LIMIT_PER_MINUTE = '1000'
    process.env.AI_RATE_LIMIT_PER_HOUR = '10000'
    await acotarEnPlata(0.1)

    await Promise.all(Array.from({ length: 30 }, (_, i) => reservar(`plata-tope-${i}`)))

    const usage = await AiUsage.findOne({ tenantId: TENANT, period: PERIODO_REAL })
      .setOptions({ tenantId: TENANT })
      .lean()

    // Sin la reserva atomica esto daba 30 permitidas sin importar el techo: el
    // costo real recien se conoce despues de la respuesta, asi que
    // comprobar-y-despues-gastar deja pasar las treinta.
    expect(usage.reservedCostUsd).toBeLessThanOrEqual(0.1 + 1e-9)
  }, 60000)

  test('sin acotar, el comercio entra igual que antes', async () => {
    // La regresion que importa: el tope nuevo no puede apretar a quien ya
    // funcionaba. Diez operaciones son USD 0,10, lejos de lo que cuesta su plan.
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '100'

    const resultados = await Promise.all(
      Array.from({ length: 10 }, (_, i) => reservar(`plata-holgado-${i}`)),
    )

    expect(resultados.every(r => r.allowed)).toBe(true)
  }, 60000)

  test('una denegacion no se come la plata del comercio', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '2'
    await acotarEnPlata(0.1)

    // Se llena el techo del comercio y despues se insiste.
    await Promise.all(Array.from({ length: 10 }, (_, i) => reservar(`plata-llena-${i}`)))

    const antes = await AiUsage.findOne({ tenantId: TENANT, period: PERIODO_REAL })
      .setOptions({ tenantId: TENANT })
      .lean()

    await Promise.all(Array.from({ length: 5 }, (_, i) => reservar(`plata-insiste-${i}`)))

    const despues = await AiUsage.findOne({ tenantId: TENANT, period: PERIODO_REAL })
      .setOptions({ tenantId: TENANT })
      .lean()

    // Los intentos denegados no comprometen nada: si sumaran, un comercio
    // trabado se quedaria trabado hasta fin de mes a fuerza de reintentos.
    expect(despues.reservedCostUsd).toBeCloseTo(antes.reservedCostUsd, 6)
  }, 60000)
})

// El tope en dolares puesto a mano sobre UN comercio.
//
// La fraccion acota cantidades y tiene piso de 1%, asi que no sirve para decir
// "este comercio no me puede costar mas de veinte dolares este mes". Para eso esta
// el usdCap, que manda mientras no supere lo que cuesta su plan.
describe('tope en dolares puesto a mano', () => {
  test('el usdCap le gana a la fraccion', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '100'

    await setTenantAiPolicy({
      tenantId: TENANT,
      usdCap: 0.05,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })

    const resultados = await Promise.all(
      Array.from({ length: 30 }, (_, i) => reservar(`usdcap-${i}`)),
    )

    const permitidas = resultados.filter(r => r.allowed).length

    // USD 0,05 / USD 0,01 = 5 exactas, aunque su plan cueste mucho mas.
    expect(permitidas).toBeLessThanOrEqual(5)
    expect(resultados.some(r => r.reason === DENY_REASONS.TENANT_USD_BUDGET)).toBe(true)
  }, 60000)
})

// La reserva financiera del comercio se libera por su propio monto,
// independientemente del origen del presupuesto global. Sin un ENV explícito,
// el presupuesto global ahora usa un fallback finito de emergencia. Este caso
// conserva la garantía de que una operación liquidada no deja saldo reservado
// en el contador del comercio.
describe('liberacion con fallback global', () => {
  test('la plata comprometida del comercio vuelve al liquidar', async () => {
    const { setTenantAiPolicy } = await import('../services/ai/platformAiSettingService.js')
    const { recordAiConsumption } = await import('../services/ai/aiBudgetService.js')

    // Sin ENV explícito se usa el techo global de emergencia, finito.
    delete process.env.AI_PLATFORM_MONTHLY_USD_BUDGET

    await setTenantAiPolicy({
      tenantId: TENANT,
      usdCap: 1,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })

    const permiso = await reservar('liberacion-sin-global')
    expect(permiso.allowed).toBe(true)

    const durante = await AiUsage.findOne({ tenantId: TENANT, period: PERIODO_REAL })
      .setOptions({ tenantId: TENANT })
      .lean()

    // Mientras corre, hay plata comprometida.
    expect(durante.reservedCostUsd).toBeGreaterThan(0)

    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      amount: 1,
      profile: PERFIL,
      operationId: 'liberacion-sin-global',
      period: PERIODO_REAL,
      costUsd: 0.001,
    }).catch(() => null)

    const despues = await AiUsage.findOne({ tenantId: TENANT, period: PERIODO_REAL })
      .setOptions({ tenantId: TENANT })
      .lean()

    // Y al liquidar vuelve. Sin esto el comercio se bloqueaba solo.
    expect(despues.reservedCostUsd).toBe(0)
  }, 60000)
})

// Cada comercio tiene por defecto lo que compró, y gobernarlo solo lo baja.
//
// ANTES LA FRACCION NO HACIA NADA.
//
// Solo se aplicaba a planes ilimitados, y desde que se sacaron free y enterprise no
// queda ninguno. El panel decia "1% del techo = 2.000.000 tokens para este comercio" y
// el medidor seguia aplicando los 10.000.000 del plan. Los tests no lo veian porque
// usaban un plan ilimitado inventado.
describe('el cupo de cada comercio sale de su plan', () => {
  const reservarTokens = (plan, amount = 1000, extra = {}) =>
    reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount,
      profile: { ...PERFIL, plan },
      period: PERIODO_REAL,
      operationId: nuevaClave(),
      ...extra,
    })

  const acotar = (cambios, tenantId = TENANT) =>
    setTenantAiPolicy({
      tenantId,
      ...cambios,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })

  test.each(['starter', 'pro'])('sin tocar nada, %s tiene el plan entero', async plan => {
    const resultado = await reservarTokens(plan)

    expect(resultado.allowed).toBe(true)
    expect(resultado.limit).toBe(getPlanLimit(plan, AI_METRICS.AGENT_TOKENS))
  })

  test('el freno de la plataforma no cambia el cupo de nadie', async () => {
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '400000'

    expect((await reservarTokens('pro')).limit).toBe(48_750_000)
  })

  test('gobernarlo le baja el cupo de verdad', async () => {
    // ESTA ES LA PROPIEDAD. Con el 1% seguia con el plan entero.
    await acotar({ share: 0.01 })

    expect((await reservarTokens('starter')).limit).toBe(300_000)
  })

  test('y deja de entrar lo que supera ese cupo', async () => {
    await acotar({ share: 0.01 })

    const resultado = await reservarTokens('starter', 400_000)

    expect(resultado.allowed).toBe(false)
    expect(resultado.limit).toBe(300_000)
  })

  test('baja todas las metricas, no solo los tokens', async () => {
    await acotar({ share: 0.5 })

    const mensajes = await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period: PERIODO_REAL,
      operationId: nuevaClave(),
      guards: [AI_METRICS.AGENT_TOKENS],
    })

    expect(mensajes.limit).toBe(2000)
  })

  test('un comercio con clave propia no se ve afectado', async () => {
    await acotar({ share: 0.01 })

    const resultado = await reservarTokens('starter', 1000, {
      profile: { ...PERFIL, keySource: 'tenant' },
    })

    expect(resultado.allowed).toBe(true)
    expect(resultado.byok).toBe(true)
  })

  test.each([
    [null, 1],
    [0.25, 0.25],
    // Gobernar solo baja: lo que llegue de mas no le da mas que su plan.
    [5, 1],
    [0, 0.01],
  ])('la parte del plan de %s es %s', (share, esperada) => {
    expect(getTenantPlanFraction(share)).toBe(esperada)
  })

  test('acotar a uno no toca a los demas', async () => {
    await acotar({ share: 0.01 }, '64b7f0000000000000000002')

    expect((await reservarTokens('starter')).limit).toBe(30_000_000)
  })

  test('volver a null le devuelve el plan entero', async () => {
    await acotar({ share: 0.01 })
    await acotar({ share: null })

    expect((await reservarTokens('starter')).limit).toBe(30_000_000)
  })

  test('el panel calcula la bolsa con el precio de suscripción contratado', async () => {
    const tenantId = '64b7f00000000000000000c1'
    const keys = [
      'PLAN_PRICE_ARS_STARTER',
      'PLAN_PRICE_TAX_RATE',
      'SUBSCRIPTION_PAYMENT_FEE_RATE',
      'AI_PROVIDER_TAX_RATE',
      'AI_INCLUDED_REVENUE_SHARE',
      'USD_ARS_RATE',
      'AI_PLATFORM_PER_TENANT_SHARE',
    ]
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))

    Object.assign(process.env, {
      PLAN_PRICE_ARS_STARTER: '50000',
      PLAN_PRICE_TAX_RATE: '0.21',
      SUBSCRIPTION_PAYMENT_FEE_RATE: '0.08',
      AI_PROVIDER_TAX_RATE: '0.21',
      AI_INCLUDED_REVENUE_SHARE: '0.65',
      USD_ARS_RATE: '1545',
      AI_PLATFORM_PER_TENANT_SHARE: '1',
    })

    try {
      await mongoose.connection.collection('tenants').insertOne({
        _id: new mongoose.Types.ObjectId(tenantId),
        name: 'Comercio con cuota histórica',
        slug: 'comercio-cuota-historica',
        plan: 'starter',
        status: 'active',
        subscriptionStatus: 'active',
        integrations: {
          subscriptionMercadoPago: {
            amountArs: 40000,
            lastPaymentAmountArs: 40000,
            lastPaymentAmountAt: new Date(),
          },
        },
      })
      await invalidateTenantAiProfile(tenantId)

      const snapshot = await getAiBudgetSnapshot(tenantId)
      const expected = Math.floor(
        getPlanAiUsdCeiling('starter', { priceArs: 40000 }) / 0.002,
      )

      expect(snapshot.credits.contracted).toBe(expected)
      expect(snapshot.credits.limit).toBe(expected)
      expect(snapshot.credits.contracted).toBeLessThan(getPlanCredits('starter'))
    } finally {
      await invalidateTenantAiProfile(tenantId)
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      setRevenueFxRate(null)
    }
  })

  test('el panel del comercio muestra lo que se le aplica y lo que compro', async () => {
    // Un comercio propio: el perfil se cachea por id y otro caso ya dejo el de TENANT.
    const ACOTADO = '64b7f00000000000000000b2'

    await mongoose.connection.collection('tenants').insertOne({
      _id: new mongoose.Types.ObjectId(ACOTADO),
      name: 'Comercio acotado',
      slug: 'comercio-acotado',
      plan: 'starter',
      status: 'active',
      subscriptionStatus: 'active',
    })
    eximir(ACOTADO)
    await acotar({ share: 0.5 }, ACOTADO)

    const { credits, metrics } = await getAiBudgetSnapshot(ACOTADO)

    expect(credits).toMatchObject({ limit: 2000, contracted: 4000, used: 0, remaining: 2000 })
    expect(metrics[AI_METRICS.AGENT_TOKENS].limit).toBe(15_000_000)
  })

  describe('en dolares', () => {
    const ACOTADO = { plan: 'starter', share: 0.5 }

    beforeEach(() => {
      process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '270'
    })

    test('depende del plan, y no del freno de la plataforma', () => {
      const starter = getSharedKeyTenantUsdCap({ plan: 'starter' })
      const pro = getSharedKeyTenantUsdCap({ plan: 'pro' })

      expect(starter).toBe(getPlanCommitment('starter').usd)
      expect(pro).toBeGreaterThan(starter * 1.5)

      process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '5000'
      expect(getSharedKeyTenantUsdCap({ plan: 'starter' })).toBe(starter)
    })

    test('gobernarlo lo baja en la misma proporcion', () => {
      expect(getSharedKeyTenantUsdCap(ACOTADO)).toBe(getPlanCommitment('starter').usd * 0.5)
    })

    test('un numero a mano baja el tope, pero no lo sube', () => {
      const delPlan = getPlanCommitment('starter').usd

      expect(getSharedKeyTenantUsdCap({ plan: 'starter', usdCap: 5 })).toBe(5)
      expect(getSharedKeyTenantUsdCap({ plan: 'starter', usdCap: delPlan * 10 })).toBe(delPlan)
    })

    test('el tope propio del plan sigue activo aunque falte el ENV global', () => {
      delete process.env.AI_PLATFORM_MONTHLY_USD_BUDGET

      expect(getSharedKeyTenantUsdCap({ plan: 'starter' })).toBe(8)
      expect(getSharedKeyTenantUsdCap({ plan: 'starter', usdCap: 5 })).toBe(5)
    })

    test('un override ilimitado de una métrica no amplía el tope USD del plan', () => {
      process.env.AI_LIMIT_STARTER_VISION = '0'

      try {
        expect(getPlanCommitment('starter').unbounded).toBe(true)
        expect(getSharedKeyTenantUsdCap({ plan: 'starter' })).toBe(8)
        expect(getSharedKeyTenantUsdCap({ plan: 'starter', share: 0.5 })).toBe(4)
      } finally {
        delete process.env.AI_LIMIT_STARTER_VISION
      }
    })

    test('un comercio que ya no existe no tiene tope', () => {
      expect(getSharedKeyTenantUsdCap({ plan: null })).toBe(0)
    })
  })

  describe('lo que compromete un plan', () => {
    test('toma el peor destino de la bolsa, sin sumar lo que no puede pasar junto', () => {
      // La bolsa entera en mensajes, que es lo que mas tokens gasta por credito.
      expect(getPlanCommitment('starter').tokens).toBe(30_000_000)
      expect(getPlanCommitment('pro').tokens).toBe(48_750_000)
    })

    test('el tope en dolares queda por debajo de lo que deja cada plan', () => {
      // ESTA ES LA PROPIEDAD. Neto de IVA y unos 6% de comision, al A3500 de $1.545,50:
      // ningun comercio puede costar mas de lo que deja, sin importar cuantos haya.
      expect(getPlanCommitment('starter').usd).toBe(8)
      expect(getPlanCommitment('pro').usd).toBe(13)
      expect(getPlanCommitment('starter').usd).toBeLessThan(24.8)
      expect(getPlanCommitment('pro').usd).toBeLessThan(32.2)
    })

    describe('con el precio del plan cargado', () => {
      // Los precios de noviembre de 2026 y el dólar del panel.
      const PRECIOS = {
        PLAN_PRICE_ARS_STARTER: '50000',
        PLAN_PRICE_ARS_PRO: '65000',
        USD_ARS_RATE: '1545',
        AI_INCLUDED_REVENUE_SHARE: '0.65',
      }
      const SUPUESTOS = [
        'PLAN_PRICE_TAX_RATE',
        'SUBSCRIPTION_PAYMENT_FEE_RATE',
        'AI_PROVIDER_TAX_RATE',
        'AI_CREDITS_STARTER',
        'AI_CREDITS_PRO',
      ]
      let previos

      beforeEach(() => {
        previos = Object.fromEntries(
          [...Object.keys(PRECIOS), ...SUPUESTOS].map(k => [k, process.env[k]]),
        )
        Object.assign(process.env, PRECIOS)
      })

      afterEach(() => {
        for (const [k, v] of Object.entries(previos)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
        setRevenueFxRate(null)
      })

      test('ningún comercio puede costar en IA más de lo que deja su plan', () => {
        // ESTA ES LA PROPIEDAD. El gasto a precio de lista, más los impuestos de Google,
        // no pasa del 65% de lo que deja el plan después de IVA y comisión.
        for (const plan of ['starter', 'pro']) {
          const tope = getPlanCommitment(plan).usd
          const neto = getPlanNetRevenueUsd(plan)

          expect(tope * 1.21).toBeLessThanOrEqual(neto * 0.65 + 1e-9)
        }

        expect(getPlanCommitment('starter').usd).toBeCloseTo(12.976, 6)
        expect(getPlanCommitment('pro').usd).toBeCloseTo(16.868, 6)
      })

      test('con la bolsa bajada por el entorno, la plata baja con ella', () => {
        process.env.AI_CREDITS_STARTER = '3000'
        process.env.AI_CREDITS_PRO = '4500'

        expect(getPlanCommitment('starter')).toMatchObject({ credits: 3000, tokens: 22_500_000 })
        expect(getPlanCommitment('pro')).toMatchObject({ credits: 4500, tokens: 33_750_000 })
        expect(getPlanCommitment('starter').usd).toBeCloseTo(6, 6)
        expect(getPlanCommitment('pro').usd).toBeCloseTo(9, 6)
      })

      test('la bolsa de créditos y los cupos se dimensionan al 65% neto del precio', () => {
        for (const plan of ['starter', 'pro']) {
          const ceiling = getPlanAiUsdCeiling(plan)
          const credits = Math.floor(ceiling / 0.002)

          expect(getPlanCredits(plan)).toBe(credits)
          expect(getPlanCommitment(plan).credits).toBe(credits)
          expect(getPlanLimit(plan, AI_METRICS.AGENT_MESSAGES)).toBe(credits)
          expect(getPlanLimit(plan, AI_METRICS.AGENT_TOKENS)).toBeGreaterThanOrEqual(
            credits * 7500,
          )
        }
      })

      test('sin precio, los créditos manuales tampoco amplían la bolsa de respaldo', () => {
        const precioAnterior = process.env.PLAN_PRICE_ARS_STARTER
        const creditosAnteriores = process.env.AI_CREDITS_STARTER

        delete process.env.PLAN_PRICE_ARS_STARTER

        try {
          process.env.AI_CREDITS_STARTER = '5000'
          expect(getPlanCredits('starter')).toBe(4000)

          process.env.AI_CREDITS_STARTER = '100'
          expect(getPlanCredits('starter')).toBe(100)
        } finally {
          if (precioAnterior === undefined) delete process.env.PLAN_PRICE_ARS_STARTER
          else process.env.PLAN_PRICE_ARS_STARTER = precioAnterior
          if (creditosAnteriores === undefined) delete process.env.AI_CREDITS_STARTER
          else process.env.AI_CREDITS_STARTER = creditosAnteriores
        }
      })

      test('AI_CREDITS_<PLAN> puede reducir, pero nunca ampliar la bolsa', () => {
        const calculada = getPlanCredits('starter')
        process.env.AI_CREDITS_STARTER = String(calculada + 1000)
        expect(getPlanCredits('starter')).toBe(calculada)

        process.env.AI_CREDITS_STARTER = '100'
        expect(getPlanCredits('starter')).toBe(100)
        delete process.env.AI_CREDITS_STARTER
      })

      test('los créditos suben con el aumento real: el precio menos el dólar', async () => {
        process.env.AI_CREDITS_STARTER = '3000'
        process.env.AI_CREDITS_PRO = '4500'
        const { PLAN_PRICE_STARTER, PLAN_PRICE_PRO } = PLATFORM_AI_SETTINGS
        const cargar = (setting, value, usdArs) =>
          setPlatformAiOverride({ setting, value, usdArs, changedByEmail: 'a@b.c', reason: 'x' })

        try {
          // El mismo dólar: lo que sube el precio.
          await cargar(PLAN_PRICE_STARTER, 60_000, 1628.09)
          await cargar(PLAN_PRICE_PRO, 78_000, 1628.09)
          expect(getPlanCredits('starter')).toBe(3600)
          expect(getPlanCredits('pro')).toBe(5400)

          // Quien todavía paga el precio anterior sigue con los de ese precio.
          expect(getPlanCredits('starter', { priceArs: 50_000 })).toBe(3000)

          // El dólar subió lo mismo que el precio: no hay aumento real.
          await cargar(PLAN_PRICE_STARTER, 70_000, 1628.09 * 1.4)
          expect(getPlanCredits('starter')).toBe(3000)

          // Subió más que el precio: no pierde créditos.
          await cargar(PLAN_PRICE_STARTER, 71_000, 1628.09 * 2)
          expect(getPlanCredits('starter')).toBe(3000)

          // Sin el dólar de ese precio no se regala nada.
          await cargar(PLAN_PRICE_STARTER, 90_000, null)
          expect(getPlanCredits('starter')).toBe(3000)
        } finally {
          for (const setting of [PLAN_PRICE_STARTER, PLAN_PRICE_PRO]) {
            await cargar(setting, null, null)
          }
        }
      })

      test('volver a guardar el mismo precio no le cambia los créditos a quien ya lo paga', async () => {
        process.env.AI_CREDITS_STARTER = '3000'
        const { PLAN_PRICE_STARTER } = PLATFORM_AI_SETTINGS
        const cargar = (value, usdArs) =>
          setPlatformAiOverride({
            setting: PLAN_PRICE_STARTER,
            value,
            usdArs,
            changedByEmail: 'a@b.c',
            reason: 'x',
          })

        try {
          await cargar(62_000, 1628.09)
          const antes = getPlanCredits('starter')
          await cargar(62_000, 1628.09 * 2)
          expect(getPlanCredits('starter')).toBe(antes)
          expect(antes).toBe(3720)
        } finally {
          await cargar(null, null)
        }
      })

      test('el 70% es un techo absoluto aunque el entorno pida más', () => {
        process.env.AI_INCLUDED_REVENUE_SHARE = '0.95'

        const net = getPlanNetRevenueUsd('starter')

        expect(getRevenueAssumptions().aiRevenueShare).toBe(0.7)
        expect(getPlanCommitment('starter').usd * 1.21).toBeLessThanOrEqual(net * 0.7 + 1e-9)
      })

      test('la comisión se descuenta del cobro entero, no del importe sin IVA', () => {
        // Mercado Pago la cobra sobre lo que paga el comercio, IVA incluido. Restarla
        // del importe ya sin IVA daba un neto casi 2% más alto, y el tope con él.
        expect(getNetRevenueArs(50_000)).toBeCloseTo(50_000 / 1.21 - 4_000, 6)
        expect(getPlanNetRevenueUsd('starter')).toBeCloseTo((50_000 / 1.21 - 4_000) / 1545, 9)
        expect(getNetRevenueArs(null)).toBeNull()
        expect(getNetRevenueArs(0)).toBe(0)
      })

      test('la bolsa de créditos sigue entrando: el uso normal no se corta', () => {
        // USD 0,002 por crédito con el modelo por defecto.
        expect(getPlanCommitment('starter').usd).toBeGreaterThanOrEqual(4_000 * 0.002)
        expect(getPlanCommitment('pro').usd).toBeGreaterThanOrEqual(6_500 * 0.002)
      })

      test('el tope por comercio es el mismo que aplica la reserva', () => {
        expect(getSharedKeyTenantUsdCap({ plan: 'starter' })).toBeCloseTo(12.976, 6)
        expect(getSharedKeyTenantUsdCap({ plan: 'pro', share: 0.5 })).toBeCloseTo(8.434, 6)
      })

      test('si se devalúa el peso, el tope baja solo', () => {
        const antes = getPlanCommitment('starter').usd

        setRevenueFxRate(3090)

        expect(getPlanCommitment('starter').usd).toBeCloseTo(antes / 2, 1)
      })

      test('manda el dólar más alto entre el del panel y el del BCRA', () => {
        const conElDelPanel = getPlanAiUsdCeiling('starter')

        setRevenueFxRate(1400)

        expect(getPlanAiUsdCeiling('starter')).toBe(conElDelPanel)
      })

      test('un plan barato no deja el tope en cero, que sería sin límite', () => {
        process.env.PLAN_PRICE_ARS_STARTER = '10'

        // Con centavos el tope de un plan así redondeaba a cero. En microdólares
        // queda por encima de cero y nunca por encima de lo que deja el plan.
        const usd = getPlanCommitment('starter').usd

        expect(usd).toBeGreaterThan(0)
        expect(usd).toBeLessThanOrEqual(getPlanAiUsdCeiling('starter'))
      })

      test('los supuestos se mueven por entorno, y uno fuera de rango se ignora', () => {
        const normal = getPlanAiUsdCeiling('starter')

        process.env.AI_INCLUDED_REVENUE_SHARE = '0.3'
        expect(getPlanAiUsdCeiling('starter')).toBeCloseTo(normal * (0.3 / 0.65), 6)

        process.env.AI_INCLUDED_REVENUE_SHARE = '1.5'
        expect(getPlanAiUsdCeiling('starter')).toBeCloseTo(normal, 6)
      })

      test('el nombre viejo de la proporción se sigue respetando', () => {
        // Un despliegue con AI_MAX_REVENUE_SHARE en 0,6 no puede pasar solo al
        // 65% porque la variable cambió de nombre.
        const normal = getPlanAiUsdCeiling('starter')
        const previa = process.env.AI_MAX_REVENUE_SHARE

        delete process.env.AI_INCLUDED_REVENUE_SHARE
        process.env.AI_MAX_REVENUE_SHARE = '0.6'

        try {
          expect(getPlanAiUsdCeiling('starter')).toBeCloseTo(normal * (0.6 / 0.65), 6)

          // El nombre nuevo, si está, manda.
          process.env.AI_INCLUDED_REVENUE_SHARE = '0.65'
          expect(getPlanAiUsdCeiling('starter')).toBeCloseTo(normal, 6)
        } finally {
          if (previa === undefined) delete process.env.AI_MAX_REVENUE_SHARE
          else process.env.AI_MAX_REVENUE_SHARE = previa
        }
      })

      describe('el precio que paga cada comercio', () => {
        const conSuscripcion = (plan, subscriptionMercadoPago) => ({
          plan,
          integrations: { subscriptionMercadoPago },
        })

        test('sin suscripción, el del catálogo', () => {
          expect(getContractedPlanPriceArs({ plan: 'starter' })).toBe(50_000)
        })

        test('un precio nuevo aplicado a los suscriptos no agranda el cupo antes de cobrarlo', () => {
          // Medido el 09/12/2026: pagó ARS 15, se le aplicó la cuota de 50.000 y el
          // cupo pasó a ser el de 50.000 un mes antes de pagarla.
          expect(
            getContractedPlanPriceArs(
              conSuscripcion('starter', { amountArs: 50_000, lastPaymentAmountArs: 15 }),
            ),
          ).toBe(15)
        })

        test('una cuota más baja rige en el momento: dar menos de lo pagado no pierde plata', () => {
          expect(
            getContractedPlanPriceArs(
              conSuscripcion('starter', { amountArs: 40_000, lastPaymentAmountArs: 42_000 }),
            ),
          ).toBe(40_000)
        })

        test('una subida de plan da el cupo nuevo con el cobro nuevo, no antes', () => {
          // Subir cambia el plan y la cuota en el momento, pero no cobra la diferencia:
          // con la cuota se usaba Pro todo el mes pagando Starter.
          const tenant = conSuscripcion('pro', { amountArs: 65_000, lastPaymentAmountArs: 50_000 })

          expect(getContractedPlanPriceArs(tenant)).toBe(50_000)
          expect(getPlanCredits('pro', { priceArs: getContractedPlanPriceArs(tenant) })).toBe(
            getPlanCredits('starter'),
          )
        })

        test('llegado el cobro con el precio nuevo, el cupo es el del precio nuevo', () => {
          expect(
            getContractedPlanPriceArs(
              conSuscripcion('pro', { amountArs: 65_000, lastPaymentAmountArs: 65_000 }),
            ),
          ).toBe(65_000)
        })

        test('sin un cobro todavía, la cuota', () => {
          expect(getContractedPlanPriceArs(conSuscripcion('starter', { amountArs: 42_000 }))).toBe(
            42_000,
          )
        })

        test('con una baja programada, lo que pagó este período', () => {
          // La baja ya bajó la cuota del próximo cobro, pero el plan sigue siendo
          // Pro hasta la renovación: el cupo sale de lo que pagó por Pro.
          const tenant = conSuscripcion('pro', {
            amountArs: 50_000,
            lastPaymentAmountArs: 65_000,
            pendingPlan: 'starter',
          })

          expect(getContractedPlanPriceArs(tenant)).toBe(65_000)
          expect(getPlanCredits('pro', { priceArs: getContractedPlanPriceArs(tenant) })).toBe(
            getPlanCredits('pro'),
          )
        })

        test('con una baja programada y sin cobros todavía, el catálogo del plan actual', () => {
          expect(
            getContractedPlanPriceArs(
              conSuscripcion('pro', { amountArs: 50_000, pendingPlan: 'starter' }),
            ),
          ).toBe(65_000)
        })

        test('la cuenta de Henkart usa el catálogo: una suscripción de prueba no le achica el tope', () => {
          // Medido el 20/12/2026: Henkart se suscribió de prueba a ARS 15 y su tope de IA
          // quedó en USD 0,002 al mes.
          expect(
            getContractedPlanPriceArs({
              isPlatform: true,
              ...conSuscripcion('pro', { amountArs: 15, lastPaymentAmountArs: 15 }),
            }),
          ).toBe(65_000)
        })

        test('una cuenta eximida por variable sigue con su cuota: la decide quien la exime', () => {
          const id = '64b7f00000000000000000e1'
          const previa = process.env.AI_BILLING_EXEMPT_TENANT_IDS
          process.env.AI_BILLING_EXEMPT_TENANT_IDS = id

          try {
            expect(
              getContractedPlanPriceArs({
                _id: id,
                ...conSuscripcion('starter', { amountArs: 20_000 }),
              }),
            ).toBe(20_000)
          } finally {
            if (previa === undefined) delete process.env.AI_BILLING_EXEMPT_TENANT_IDS
            else process.env.AI_BILLING_EXEMPT_TENANT_IDS = previa
          }
        })

        test('un importe inválido no cuenta como precio', () => {
          expect(
            getContractedPlanPriceArs(
              conSuscripcion('starter', { amountArs: 0, lastPaymentAmountArs: 'x' }),
            ),
          ).toBe(50_000)
        })
      })
    })

    test('un override ilimitado identifica la métrica sin borrar los topes del plan', () => {
      process.env.AI_LIMIT_STARTER_VISION = '0'

      try {
        const commitment = getPlanCommitment('starter')
        expect(commitment.unbounded).toBe(true)
        expect(commitment.unboundedMetrics).toEqual([AI_METRICS.VISION])
        expect(commitment.credits).toBe(4_000)
        expect(commitment.usd).toBe(8)
        expect(getSharedKeyTenantUsdCap({ plan: 'starter' })).toBe(8)
      } finally {
        delete process.env.AI_LIMIT_STARTER_VISION
      }
    })
  })
})

// Una sola bolsa por comercio: cada accion descuenta de la misma.
describe('la bolsa de creditos', () => {
  // Un comercio por caso: el perfil y el contador no se contaminan entre si.
  let numero = 0
  const comercio = () => `64b7f00000000000000001${String(++numero).padStart(2, '0')}`

  const reservarAccion = (tenantId, metric, extra = {}) =>
    reserveAiBudget({
      tenantId,
      metric,
      profile: { ...PERFIL, tenantId },
      period: PERIODO_REAL,
      operationId: nuevaClave(),
      ...extra,
    })

  const gastado = (tenantId, counters) =>
    AiUsage.collection.updateOne(
      { tenantId: new mongoose.Types.ObjectId(tenantId), period: PERIODO_REAL },
      { $set: Object.fromEntries(Object.entries(counters).map(([k, v]) => [`counters.${k}`, v])) },
      { upsert: true },
    )

  test('las herramientas pagadas por Henkart se bloquean al agotar la bolsa', async () => {
    const tenantId = '64b7f00000000000000000c2'
    const previousShare = process.env.AI_PLATFORM_PER_TENANT_SHARE
    const previousBudget = process.env.AI_PLATFORM_MONTHLY_USD_BUDGET
    process.env.AI_PLATFORM_PER_TENANT_SHARE = '1'
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10000'

    try {
      await gastado(tenantId, { agentMessages: 4000 })

      const result = await reservarAccion(tenantId, AI_METRICS.MARKET_ANALYSES, {
        profile: { ...PERFIL, tenantId, keySource: 'tenant' },
        forcePlatformBilling: true,
      })

      expect(result.allowed).toBe(false)
      expect(result.reason).toBe(DENY_REASONS.CREDITS)
    } finally {
      if (previousShare === undefined) delete process.env.AI_PLATFORM_PER_TENANT_SHARE
      else process.env.AI_PLATFORM_PER_TENANT_SHARE = previousShare
      if (previousBudget === undefined) delete process.env.AI_PLATFORM_MONTHLY_USD_BUDGET
      else process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = previousBudget
    }
  })

  test('gastar en una funcion achica lo disponible en las otras', async () => {
    // ESTA ES LA PROPIEDAD. Con cupos separados esto entraba: 2.000 mensajes no le
    // quitaban nada a los analisis de mercado.
    const tenantId = comercio()

    await gastado(tenantId, { agentMessages: 3980 })

    const mercado = await reservarAccion(tenantId, AI_METRICS.MARKET_ANALYSES)

    expect(mercado.allowed).toBe(false)
    expect(mercado.reason).toBe(DENY_REASONS.CREDITS)
    expect(mercado.used).toBe(3980)
    expect(mercado.limit).toBe(4000)
  })

  test('lo que queda se puede usar en otra cosa mas barata', async () => {
    const tenantId = comercio()

    await gastado(tenantId, { agentMessages: 3980 })

    expect((await reservarAccion(tenantId, AI_METRICS.VISION)).allowed).toBe(true)
  })

  test('alcanza exactamente hasta el ultimo credito', async () => {
    const tenantId = comercio()

    await gastado(tenantId, { agentMessages: 3975 })

    expect((await reservarAccion(tenantId, AI_METRICS.MARKET_ANALYSES)).allowed).toBe(true)
    expect((await reservarAccion(tenantId, AI_METRICS.AGENT_MESSAGES)).reason).toBe(
      DENY_REASONS.CREDITS,
    )
  })

  test('el mensaje que ve el comercio habla de creditos', () => {
    expect(buildBudgetDenialMessage({ reason: DENY_REASONS.CREDITS })).toMatch(/créditos de IA/)
  })

  test('dos pedidos simultaneos no gastan el mismo credito', async () => {
    // La condicion vive en el filtro: no hay lectura previa que se pueda vencer.
    const tenantId = comercio()

    await gastado(tenantId, { agentMessages: 3990 })

    const resultados = await Promise.all(
      Array.from({ length: 30 }, () => reservarAccion(tenantId, AI_METRICS.AGENT_MESSAGES)),
    )

    expect(resultados.filter(r => r.allowed)).toHaveLength(10)
  }, 60000)

  test('devolver una operacion devuelve sus creditos', async () => {
    const tenantId = comercio()

    await gastado(tenantId, { agentMessages: 3980 })

    const vision = await reservarAccion(tenantId, AI_METRICS.VISION)

    await refundAiBudget({
      tenantId,
      metric: AI_METRICS.VISION,
      operationId: vision.operationId,
    })

    const usage = await AiUsage.findOne({ tenantId, period: PERIODO_REAL })
      .setOptions({ tenantId })
      .lean()

    expect(usage.counters.vision).toBe(0)
    expect((await reservarAccion(tenantId, AI_METRICS.VISION)).allowed).toBe(true)
  })

  test('gobernarlo achica la bolsa', async () => {
    const tenantId = comercio()

    await setTenantAiPolicy({
      tenantId,
      share: 0.5,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })
    await gastado(tenantId, { agentMessages: 2000 })

    expect((await reservarAccion(tenantId, AI_METRICS.VISION)).reason).toBe(DENY_REASONS.CREDITS)
  })

  test('el chequeo previo corta igual que la reserva', async () => {
    const tenantId = comercio()

    await gastado(tenantId, { agentMessages: 3980 })

    const resultado = await checkAiEntitlement({
      tenantId,
      metric: AI_METRICS.MARKET_ANALYSES,
      profile: { ...PERFIL, tenantId },
    })

    expect(resultado.allowed).toBe(false)
    expect(resultado.reason).toBe(DENY_REASONS.CREDITS)
  })

  test('el panel muestra lo que queda de verdad en cada funcion', async () => {
    const tenantId = comercio()

    await mongoose.connection.collection('tenants').insertOne({
      _id: new mongoose.Types.ObjectId(tenantId),
      name: 'Comercio con bolsa',
      slug: `comercio-bolsa-${tenantId}`,
      plan: 'starter',
      status: 'active',
      subscriptionStatus: 'active',
    })
    eximir(tenantId)
    await gastado(tenantId, { agentMessages: 1000, vision: 100 })

    const { credits, metrics } = await getAiBudgetSnapshot(tenantId)

    expect(credits).toMatchObject({ used: 1300, limit: 4000, remaining: 2700 })
    // 2.700 creditos entran en 2.700 mensajes mas, o en 108 analisis de mercado.
    expect(metrics[AI_METRICS.AGENT_MESSAGES]).toMatchObject({ used: 1000, limit: 3700 })
    expect(metrics[AI_METRICS.MARKET_ANALYSES]).toMatchObject({ used: 0, limit: 108 })
    // Los tokens acompañan a los mensajes que quedan: 2.700 x 7.500.
    expect(metrics[AI_METRICS.AGENT_TOKENS]).toMatchObject({ used: 0, limit: 20_250_000 })
    expect(metrics[AI_METRICS.VISION].creditCost).toBe(3)
  })
})

// Primero lo que el comercio pago con su plan, despues su clave.
describe('el cupo del mes sigue al cobro', () => {
  // Un pago, un cupo. Con la bolsa renovada el día 1, quien se registraba el 20 y
  // pagaba el 3 se llevaba tres cupos por un pago: el de la prueba, el del mes del
  // pago y el del mes siguiente, gastado el 1 antes de cancelar.
  const ANTERIOR = getPreviousPeriod(PERIODO_REAL)
  const DIA = 24 * 60 * 60 * 1000
  const inicio = period => {
    const [year, month] = period.split('-').map(Number)
    return new Date(Date.UTC(year, month - 1, 1))
  }
  let numero = 0
  // Un cobro verificado es importe + fecha. El importe es el precio que paga, y la bolsa
  // sale de él (getContractedPlanPriceArs): la de quien cobró es la de ese precio.
  const PRECIO = 40000

  const comercio = async ({ subscriptionStatus = 'active', cobro = null, extra = {} } = {}) => {
    const tenantId = `64b7f00000000000000003${String(++numero).padStart(2, '0')}`

    await mongoose.connection.collection('tenants').insertOne({
      _id: new mongoose.Types.ObjectId(tenantId),
      name: `Comercio ${tenantId}`,
      slug: `cupo-${tenantId}`,
      plan: 'starter',
      status: 'active',
      subscriptionStatus,
      integrations: cobro
        ? { subscriptionMercadoPago: { lastPaymentAmountArs: PRECIO, lastPaymentAmountAt: cobro } }
        : {},
      ...extra,
    })

    return tenantId
  }

  const usoEn = async (tenantId, period, campos) => {
    await AiUsage.collection.updateOne(
      { tenantId: new mongoose.Types.ObjectId(tenantId), period },
      { $set: campos },
      { upsert: true },
    )
    await invalidateTenantAiProfile(tenantId)
  }

  // La del plan sin precio (prueba, sin cobro verificado) y la de quien pagó PRECIO.
  const bolsa = () => getPlanCredits('starter')
  const bolsaPagada = () => getPlanCredits('starter', { priceArs: PRECIO })
  const topePagado = () => getSharedKeyTenantUsdCap({ plan: 'starter', priceArs: PRECIO })

  const reservar = async (tenantId, metric = AI_METRICS.AGENT_MESSAGES) =>
    reserveAiBudget({
      tenantId,
      metric,
      profile: await loadTenantAiProfile(tenantId),
      period: PERIODO_REAL,
      operationId: nuevaClave(),
    })

  test('quien cobró este mes tiene la bolsa entera', async () => {
    const tenantId = await comercio({ cobro: new Date(inicio(PERIODO_REAL).getTime() + 1000) })

    const { credits } = await getAiBudgetSnapshot(tenantId)

    expect(credits.limit).toBe(bolsaPagada())
    expect(credits.allowance.mode).toBe('paid')
  })

  test('si el último cobro fue el mes pasado, sigue con lo que le quedó', async () => {
    const tenantId = await comercio({ cobro: new Date(inicio(ANTERIOR).getTime() + 5 * DIA) })
    await usoEn(tenantId, ANTERIOR, { 'counters.agentMessages': 3000 })

    const { credits } = await getAiBudgetSnapshot(tenantId)
    expect(credits).toMatchObject({ limit: bolsaPagada() - 3000, allowance: { mode: 'carry' } })

    // Lo que le quedó se gasta y se termina: el día 1 no le trae otro cupo.
    await usoEn(tenantId, PERIODO_REAL, { 'counters.agentMessages': bolsaPagada() - 3000 })
    const r = await reservar(tenantId)

    expect(r).toMatchObject({ allowed: false, reason: DENY_REASONS.CREDITS })
    expect(buildBudgetDenialMessage(r)).toMatch(/con el próximo cobro/)
  })

  test('sin cobro ni este mes ni el anterior, no estrena cupo ni usa la IA', async () => {
    const tenantId = await comercio({ cobro: new Date(inicio(ANTERIOR).getTime() - 2 * DIA) })

    const snapshot = await getAiBudgetSnapshot(tenantId)
    expect(snapshot.credits).toMatchObject({ limit: 0, allowance: { mode: 'unpaid' } })
    // Un tope en cero es "no queda nada", no "sin límite": UNLIMITED también vale 0.
    expect(snapshot.metrics.agentMessages.unlimited).toBe(false)

    // Figura activa sin que nada la pague: se corta la IA entera, clave propia incluida.
    const r = await reservar(tenantId)
    expect(r).toMatchObject({ allowed: false, reason: DENY_REASONS.SUBSCRIPTION })
    expect(buildBudgetDenialMessage(r)).toMatch(/suscripción no está al día/)
  })

  test('en mora sin ningún cobro, no estrena cupo', async () => {
    // El primer cobro falló: no es un comercio viejo al que le faltan datos.
    const tenantId = await comercio({
      subscriptionStatus: 'past_due',
      extra: { subscriptionPastDueAt: new Date(Date.now() - DIA) },
    })

    expect((await getAiBudgetSnapshot(tenantId)).credits.limit).toBe(0)
  })

  test('activo sin un cobro verificado tiene la parte de la prueba, no el cupo entero', async () => {
    // Recién autorizado sin el aviso del cobro, o un alta manual: el cupo entero se lo
    // daba a quien no pagó nada, y cero dejaría sin IA a quien paga y espera el aviso.
    const tenantId = await comercio()
    await usoEn(tenantId, ANTERIOR, { 'counters.agentMessages': 100 })

    const { credits } = await getAiBudgetSnapshot(tenantId)
    const parte = Math.floor(bolsa() * getTrialPlanShare())

    // Como la prueba: lo del mes anterior se descuenta, el día 1 no estrena otra parte.
    expect(credits).toMatchObject({
      limit: parte - 100,
      allowance: { mode: 'unverified', fraction: getTrialPlanShare() },
    })

    await usoEn(tenantId, PERIODO_REAL, { 'counters.agentMessages': parte - 100 })
    const r = await reservar(tenantId)

    expect(r).toMatchObject({ allowed: false, reason: DENY_REASONS.CREDITS })
    expect(buildBudgetDenialMessage(r)).toMatch(/de tu plan.*Cuando se confirme el cobro/)
  })

  test('la fecha de la autorización sola no es un cobro', async () => {
    // `lastPaymentAt` lo escribe también la autorización, que no cobra nada.
    const tenantId = await comercio({
      extra: { integrations: { subscriptionMercadoPago: { lastPaymentAt: cobroDeHoy() } } },
    })

    expect((await getAiBudgetSnapshot(tenantId)).credits.allowance.mode).toBe('unverified')
  })

  test('una fecha sin importe, o en el futuro, no es un cobro', async () => {
    const sinImporte = await comercio({
      extra: { integrations: { subscriptionMercadoPago: { lastPaymentAmountAt: cobroDeHoy() } } },
    })
    const futuro = await comercio({ cobro: new Date(Date.now() + 2 * 60 * 60 * 1000) })

    expect((await getAiBudgetSnapshot(sinImporte)).credits.allowance.mode).toBe('unverified')
    expect((await getAiBudgetSnapshot(futuro)).credits.allowance.mode).toBe('unverified')
  })

  test('una cuenta exenta tiene el cupo entero sin cobro', async () => {
    const tenantId = await comercio()
    eximir(tenantId)
    await invalidateTenantAiProfile(tenantId)

    expect((await getAiBudgetSnapshot(tenantId)).credits).toMatchObject({
      limit: bolsa(),
      allowance: { mode: 'unrestricted' },
    })
  })

  test('la prueba tiene una parte del plan, una sola vez aunque cruce el día 1', async () => {
    const tenantId = await comercio({
      subscriptionStatus: 'trialing',
      extra: { trialEndsAt: new Date(Date.now() + 7 * DIA) },
    })
    await usoEn(tenantId, ANTERIOR, { 'counters.agentMessages': 100 })

    const { credits } = await getAiBudgetSnapshot(tenantId)
    const deLaPrueba = Math.floor(bolsa() * 0.15)

    expect(credits).toMatchObject({
      limit: deLaPrueba - 100,
      allowance: { mode: 'trial', fraction: 0.15 },
    })

    await usoEn(tenantId, PERIODO_REAL, { 'counters.agentMessages': deLaPrueba - 100 })
    const r = await reservar(tenantId)

    expect(r).toMatchObject({ allowed: false, reason: DENY_REASONS.CREDITS })
    expect(buildBudgetDenialMessage(r)).toMatch(/de la prueba.*Al activar tu plan/)
  })

  test('el tope en plata también sigue con lo que le quedó', async () => {
    const tenantId = await comercio({ cobro: new Date(inicio(ANTERIOR).getTime() + 5 * DIA) })
    const tope = topePagado()
    await usoEn(tenantId, ANTERIOR, { estimatedCostUsd: tope - 0.001 })

    expect(await reservar(tenantId)).toMatchObject({
      allowed: false,
      reason: DENY_REASONS.TENANT_USD_BUDGET,
    })
  })

  // El cobro llega cualquier día y los contadores son del mes: lo gastado antes del cobro
  // salió del cupo anterior. Se usa extraCredits para no chocar con el cupo de una métrica.
  const cobroDeHoy = () => new Date(Math.max(inicio(PERIODO_REAL).getTime(), Date.now() - 1000))

  test('el cobro a mitad de mes trae un cupo entero desde el cobro', async () => {
    const cobro = cobroDeHoy()
    const tenantId = await comercio({ cobro })
    await usoEn(tenantId, PERIODO_REAL, { 'counters.extraCredits': 3000 })
    await markAiRenewal(tenantId, cobro)

    // El panel muestra este cupo solo, no los dos sumados.
    expect((await getAiBudgetSnapshot(tenantId)).credits).toMatchObject({
      used: 0,
      limit: bolsaPagada(),
      remaining: bolsaPagada(),
      allowance: { mode: 'paid' },
    })

    await usoEn(tenantId, PERIODO_REAL, { 'counters.extraCredits': 3000 + bolsaPagada() - 1 })
    expect(await reservar(tenantId)).toMatchObject({ allowed: true })
    expect(await reservar(tenantId)).toMatchObject({
      allowed: false,
      reason: DENY_REASONS.CREDITS,
    })
  })

  test('el tope en plata también arranca con el cobro', async () => {
    const cobro = cobroDeHoy()
    const tenantId = await comercio({ cobro })
    const tope = topePagado()
    await usoEn(tenantId, PERIODO_REAL, { estimatedCostUsd: tope - 0.001 })
    await markAiRenewal(tenantId, cobro)

    expect(await reservar(tenantId)).toMatchObject({ allowed: true })
  })

  test('el mes siguiente se descuenta solo lo gastado desde el cobro', async () => {
    const cobro = new Date(inicio(ANTERIOR).getTime() + 15 * DIA)
    const tenantId = await comercio({ cobro })
    await usoEn(tenantId, ANTERIOR, { 'counters.extraCredits': 3000 })
    await markAiRenewal(tenantId, cobro)
    await usoEn(tenantId, ANTERIOR, { 'counters.extraCredits': 3500 })

    expect((await getAiBudgetSnapshot(tenantId)).credits).toMatchObject({
      limit: bolsaPagada() - 500,
      allowance: { mode: 'carry' },
    })
  })

  test('la marca de otro cobro no cuenta, y uno más viejo no pisa al último', async () => {
    const cobro = new Date(inicio(ANTERIOR).getTime() + 15 * DIA)
    const tenantId = await comercio({ cobro })
    await usoEn(tenantId, ANTERIOR, { 'counters.extraCredits': 3000 })
    await markAiRenewal(tenantId, new Date(cobro.getTime() - DIA))
    await usoEn(tenantId, ANTERIOR, { 'counters.extraCredits': 3500 })
    await markAiRenewal(tenantId, new Date(cobro.getTime() - 2 * DIA))

    const marca = await AiUsage.findOne({ tenantId, period: ANTERIOR })
      .setOptions({ tenantId })
      .lean()
    expect(marca.renewal).toMatchObject({
      chargedAt: new Date(cobro.getTime() - DIA),
      credits: 3000,
    })
    // La marca es de otro cobro: se descuenta el mes entero, como antes.
    expect((await getAiBudgetSnapshot(tenantId)).credits.limit).toBe(bolsaPagada() - 3500)
  })

  test('un perfil guardado el mes pasado no se usa este mes', async () => {
    const tenantId = await comercio({ cobro: cobroDeHoy() })
    // eslint-disable-next-line no-unused-vars
    const { apiKey, ...perfil } = await loadTenantAiProfile(tenantId)
    const guardar = period =>
      cacheSet(`ai:profile:${tenantId}`, {
        ...perfil,
        allowance: { ...perfil.allowance, mode: 'carry', period },
      })

    await guardar(PERIODO_REAL)
    expect((await loadTenantAiProfile(tenantId)).allowance.mode).toBe('carry')

    await guardar(ANTERIOR)
    expect((await loadTenantAiProfile(tenantId)).allowance).toMatchObject({
      mode: 'paid',
      period: PERIODO_REAL,
    })
  })

  test('lo comprometido cuenta solo la parte de la prueba', async () => {
    const antes = await getPlatformCommitment()
    await comercio({
      subscriptionStatus: 'trialing',
      extra: { trialEndsAt: new Date(Date.now() + 7 * DIA) },
    })

    const despues = await getPlatformCommitment()

    expect(despues.credits - antes.credits).toBe(Math.floor(bolsa() * 0.15))
  })
})

describe('cuando se terminan los creditos', () => {
  const CLAVE = 'AIzaDELCOMERCIO'
  let numero = 0

  const comercio = async ({ conClave = true, plan = 'starter' } = {}) => {
    const tenantId = `64b7f00000000000000002${String(++numero).padStart(2, '0')}`

    await mongoose.connection.collection('tenants').insertOne({
      _id: new mongoose.Types.ObjectId(tenantId),
      name: `Comercio ${tenantId}`,
      slug: `comercio-${tenantId}`,
      plan,
      status: 'active',
      subscriptionStatus: 'active',
      ai: conClave ? { byokEnabled: true, geminiApiKey: encryptSecret(CLAVE) } : {},
    })
    eximir(tenantId)

    return tenantId
  }

  const consumo = async (tenantId, campos) => {
    await AiUsage.collection.updateOne(
      { tenantId: new mongoose.Types.ObjectId(tenantId), period: PERIODO_REAL },
      { $set: campos },
      { upsert: true },
    )
    await invalidateTenantAiProfile(tenantId)
  }

  const agotar = tenantId => consumo(tenantId, { 'counters.agentMessages': 4000 })

  const perfil = tenantId => loadTenantAiProfile(tenantId)

  const reservar = async (tenantId, metric, extra = {}) =>
    reserveAiBudget({
      tenantId,
      metric,
      profile: await perfil(tenantId),
      period: PERIODO_REAL,
      operationId: nuevaClave(),
      ...extra,
    })

  test('con creditos disponibles, paga Henkart aunque tenga clave guardada', async () => {
    // ESTA ES LA PROPIEDAD. Si la clave mandara desde el principio, el comercio pagaria
    // dos veces: el plan y su cuenta de Google.
    const tenantId = await comercio()

    await consumo(tenantId, { 'counters.agentMessages': 100 })

    expect((await perfil(tenantId)).keySource).toBe('platform')
  })

  test('sin creditos entra su clave, tambien en Starter', async () => {
    const tenantId = await comercio()

    await agotar(tenantId)

    expect(await perfil(tenantId)).toMatchObject({ keySource: 'tenant', apiKey: CLAVE })
  })

  test('con centavos de su tope en plata, ya entra su clave', async () => {
    // La reserva rechaza en cuanto lo que queda no cubre la operación. Si su clave
    // esperara a que el gasto llegue al tope, este comercio quedaba bloqueado hasta
    // fin de mes: a USD 0,97 de 1 ningún análisis entra y el tope nunca se alcanza.
    const tenantId = await comercio()
    await setTenantAiPolicy({
      tenantId,
      usdCap: 1,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })

    await consumo(tenantId, { 'counters.agentMessages': 100, estimatedCostUsd: 0.97 })

    expect(await perfil(tenantId)).toMatchObject({ keySource: 'tenant', apiKey: CLAVE })
  })

  test('con plata de sobra en su tope, sigue pagando Henkart', async () => {
    const tenantId = await comercio()
    await setTenantAiPolicy({
      tenantId,
      usdCap: 1,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })

    await consumo(tenantId, { 'counters.agentMessages': 100, estimatedCostUsd: 0.9 })

    expect((await perfil(tenantId)).keySource).toBe('platform')
  })

  describe('al que no conectó su clave', () => {
    afterEach(() => {
      delete process.env.AI_BYOK_ALLOWED_PLANS
    })

    test('el rechazo le dice que puede conectarla', async () => {
      const tenantId = await comercio({ conClave: false })
      await agotar(tenantId)

      const r = await reservar(tenantId, AI_METRICS.AGENT_MESSAGES)

      expect(r).toMatchObject({ allowed: false, reason: DENY_REASONS.CREDITS, canUseOwnKey: true })
      expect(buildBudgetDenialMessage(r)).toMatch(/conectá tu propia API key/)
    })

    test('también en el chequeo de la ruta', async () => {
      const tenantId = await comercio({ conClave: false })
      await agotar(tenantId)

      const r = await checkAiEntitlement({ tenantId, metric: AI_METRICS.VISION })

      expect(r).toMatchObject({ allowed: false, reason: DENY_REASONS.CREDITS, canUseOwnKey: true })
    })

    test('no se la ofrece para lo que paga siempre Henkart', async () => {
      // Una edición de imagen se cobra a Henkart aunque el comercio tenga clave: con
      // ella conectada, seguiría bloqueada.
      const tenantId = await comercio({ conClave: false })
      await agotar(tenantId)

      const r = await checkAiEntitlement({
        tenantId,
        metric: AI_METRICS.IMAGE_EDITS,
        forcePlatformBilling: true,
      })

      expect(r).toMatchObject({ allowed: false, reason: DENY_REASONS.CREDITS, canUseOwnKey: false })
      expect(buildBudgetDenialMessage(r)).not.toMatch(/API key/)
    })

    test('no se la ofrece si su plan no admite clave propia', async () => {
      process.env.AI_BYOK_ALLOWED_PLANS = 'pro'
      const tenantId = await comercio({ conClave: false })
      await agotar(tenantId)

      const r = await reservar(tenantId, AI_METRICS.AGENT_MESSAGES)

      expect(r).toMatchObject({ allowed: false, canUseOwnKey: false })
      expect(buildBudgetDenialMessage(r)).not.toMatch(/API key/)
    })

    test('el panel sabe que se le terminó el plan', async () => {
      const tenantId = await comercio({ conClave: false })

      await consumo(tenantId, { 'counters.agentMessages': 100 })
      expect((await getAiBudgetSnapshot(tenantId)).credits.planExhausted).toBe(false)

      await agotar(tenantId)
      expect((await getAiBudgetSnapshot(tenantId)).credits.planExhausted).toBe(true)
    })
  })

  describe('las claves no van a la caché compartida', () => {
    // Con REDIS_URL, el perfil cacheado dejaba en texto plano la clave de Henkart y la del
    // comercio, que en la base está cifrada.
    const guardado = async tenantId => {
      const { cacheGet } = await import('../utils/cache.js')
      return cacheGet(`ai:profile:${tenantId}`)
    }

    test('el perfil con la clave del comercio se cachea sin ella', async () => {
      const tenantId = await comercio()
      await agotar(tenantId)

      expect((await perfil(tenantId)).apiKey).toBe(CLAVE)

      const enCache = await guardado(tenantId)
      expect(enCache.keySource).toBe('tenant')
      expect(enCache).not.toHaveProperty('apiKey')
      expect(JSON.stringify(enCache)).not.toContain(CLAVE)
    })

    test('una lectura desde la caché sigue entregando la clave', async () => {
      const tenantId = await comercio()
      await agotar(tenantId)

      await perfil(tenantId)

      expect(await perfil(tenantId)).toMatchObject({ keySource: 'tenant', apiKey: CLAVE })
    })

    test('otra instancia sin la clave en memoria la vuelve a leer del comercio', async () => {
      const { cacheSet } = await import('../utils/cache.js')
      const tenantId = await comercio()
      await agotar(tenantId)

      const { apiKey: _clave, ...sinClave } = await perfil(tenantId)
      // Lo que encuentra una instancia nueva: el perfil compartido, sin la clave en memoria.
      await invalidateTenantAiProfile(tenantId)
      await cacheSet(`ai:profile:${tenantId}`, sinClave, 60)

      expect(await perfil(tenantId)).toMatchObject({ keySource: 'tenant', apiKey: CLAVE })
    })

    test('la de Henkart tampoco se guarda, y se sigue entregando', async () => {
      const tenantId = await comercio()

      expect(await perfil(tenantId)).toMatchObject({
        keySource: 'platform',
        apiKey: 'AIzaTEST',
      })
      expect(await guardado(tenantId)).not.toHaveProperty('apiKey')
      expect((await perfil(tenantId)).apiKey).toBe('AIzaTEST')
    })
  })

  test('puede seguir con mensajes y analisis, sin pasar por la bolsa', async () => {
    const tenantId = await comercio()

    await agotar(tenantId)

    const mensaje = await reservar(tenantId, AI_METRICS.AGENT_MESSAGES)
    const vision = await reservar(tenantId, AI_METRICS.VISION)

    expect(mensaje).toMatchObject({ allowed: true, byok: true })
    expect(vision).toMatchObject({ allowed: true, byok: true })
  })

  test('los fondos siguen cortados: esos los paga Henkart a otro proveedor', async () => {
    const tenantId = await comercio()

    await agotar(tenantId)

    const fondo = await reservar(tenantId, AI_METRICS.IMAGE_EDITS, { forcePlatformBilling: true })

    expect(fondo.allowed).toBe(false)
    expect(fondo.reason).toBe(DENY_REASONS.CREDITS)
  })

  test('el analisis de mercado no sale gratis con la clave del comercio', async () => {
    // Las busquedas de Tavily las paga Henkart: una clave de Google no las cubre.
    const tenantId = await comercio()

    await agotar(tenantId)

    const analisis = await reservar(tenantId, AI_METRICS.MARKET_ANALYSES, {
      forcePlatformBilling: true,
    })

    expect(analisis.reason).toBe(DENY_REASONS.CREDITS)

    const fuente = readFileSync(
      new URL('../services/marketIntelligence/marketIntelligenceService.js', import.meta.url),
      'utf8',
    )

    expect(fuente).toMatch(
      /feature: AI_FEATURES\.MARKET_INTELLIGENCE[\s\S]*?forcePlatformBilling: true/,
    )
  })

  test('sin clave guardada, la IA espera a la renovacion', async () => {
    const tenantId = await comercio({ conClave: false })

    await agotar(tenantId)

    expect((await perfil(tenantId)).keySource).toBe('platform')
    expect((await reservar(tenantId, AI_METRICS.AGENT_MESSAGES)).reason).toBe(DENY_REASONS.CREDITS)
  })

  test('tambien entra si no alcanza para un analisis, aunque queden creditos', async () => {
    const tenantId = await comercio()

    await consumo(tenantId, { 'counters.agentMessages': 3998 })

    expect((await perfil(tenantId)).keySource).toBe('tenant')
  })

  test('tambien entra si llego a su tope en dolares', async () => {
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '500'

    const tenantId = await comercio()

    await consumo(tenantId, { estimatedCostUsd: 16, 'counters.agentMessages': 10 })

    expect((await perfil(tenantId)).keySource).toBe('tenant')
  })

  test('gobernarlo adelanta el momento en que entra la clave', async () => {
    const tenantId = await comercio()

    await setTenantAiPolicy({
      tenantId,
      share: 0.5,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })
    await consumo(tenantId, { 'counters.agentMessages': 2000 })

    expect((await perfil(tenantId)).keySource).toBe('tenant')
  })

  test('el rechazo destraba la clave sin esperar el minuto del cache', async () => {
    const tenantId = await comercio()

    await consumo(tenantId, { 'counters.agentMessages': 100 })
    expect((await perfil(tenantId)).keySource).toBe('platform')

    // El contador llega a la bolsa con el perfil de plataforma todavia en cache.
    await AiUsage.collection.updateOne(
      { tenantId: new mongoose.Types.ObjectId(tenantId), period: PERIODO_REAL },
      { $set: { 'counters.agentMessages': 4000 } },
    )

    expect((await reservar(tenantId, AI_METRICS.AGENT_MESSAGES)).reason).toBe(DENY_REASONS.CREDITS)
    expect((await perfil(tenantId)).keySource).toBe('tenant')
  })

  test('el mes siguiente vuelven los creditos y deja de usarse la clave', async () => {
    const tenantId = await comercio()

    await AiUsage.collection.insertOne({
      tenantId: new mongoose.Types.ObjectId(tenantId),
      period: '2020-01',
      counters: { agentMessages: 4000 },
    })
    await invalidateTenantAiProfile(tenantId)

    expect((await perfil(tenantId)).keySource).toBe('platform')
  })

  test('si no se puede saber, no se le factura al comercio', async () => {
    const tenantId = await comercio()
    const original = AiUsage.findOne

    AiUsage.findOne = () => {
      throw new Error('sin conexion')
    }

    try {
      await invalidateTenantAiProfile(tenantId)
      expect((await perfil(tenantId)).keySource).toBe('platform')
    } finally {
      AiUsage.findOne = original
      await invalidateTenantAiProfile(tenantId)
    }
  })

  describe('con la IA apagada para todos', () => {
    const interruptor = async value => {
      await setPlatformAiOverride({
        setting: PLATFORM_AI_SETTINGS.AI_DISABLED,
        value,
        changedByEmail: 'dueno@henko.test',
        reason: 'prueba',
      })
      await refreshPlatformAiSettings()
    }

    afterEach(async () => {
      await mongoose.connection.collection('platformaisettings').deleteMany({})
      await refreshPlatformAiSettings()
    })

    test('corta la clave de Henkart', async () => {
      const tenantId = await comercio({ conClave: false })

      await interruptor(1)

      const reserva = await reservar(tenantId, AI_METRICS.AGENT_MESSAGES)

      expect(reserva.allowed).toBe(false)
      expect(reserva.reason).toBe(DENY_REASONS.PLATFORM_DISABLED)
    })

    test('corta tambien a quien usa su propia clave', async () => {
      const tenantId = await comercio()

      await agotar(tenantId)
      expect((await perfil(tenantId)).keySource).toBe('tenant')

      await interruptor(1)

      const reserva = await reservar(tenantId, AI_METRICS.AGENT_MESSAGES)
      const chequeo = await checkAiEntitlement({
        tenantId,
        metric: AI_METRICS.AGENT_MESSAGES,
        profile: await perfil(tenantId),
      })

      expect(reserva.reason).toBe(DENY_REASONS.PLATFORM_DISABLED)
      expect(chequeo.reason).toBe(DENY_REASONS.PLATFORM_DISABLED)
    })

    test('al prenderla vuelve a funcionar', async () => {
      const tenantId = await comercio({ conClave: false })

      await interruptor(1)
      await interruptor(null)

      expect((await reservar(tenantId, AI_METRICS.AGENT_MESSAGES)).allowed).toBe(true)
    })

    test('una suscripcion caida se sigue informando como suscripcion', async () => {
      const tenantId = await comercio({ conClave: false })

      await mongoose.connection
        .collection('tenants')
        .updateOne(
          { _id: new mongoose.Types.ObjectId(tenantId) },
          { $set: { subscriptionStatus: 'cancelled' } },
        )
      await invalidateTenantAiProfile(tenantId)
      await interruptor(1)

      expect((await reservar(tenantId, AI_METRICS.AGENT_MESSAGES)).reason).toBe(
        DENY_REASONS.SUBSCRIPTION,
      )
    })

    test('dice que es temporal y no manda a subir de plan', () => {
      expect(buildBudgetDenialMessage({ reason: DENY_REASONS.PLATFORM_DISABLED })).toMatch(
        /pausado temporalmente/i,
      )
      expect(getAiDenialStatus(DENY_REASONS.PLATFORM_DISABLED)).toBe(503)
      expect(getAiDenialStatus(DENY_REASONS.PLATFORM_BUDGET)).toBe(503)
      expect(getAiDenialStatus(DENY_REASONS.METRIC_LIMIT)).toBe(402)
      expect(getAiDenialStatus(DENY_REASONS.SUBSCRIPTION)).toBe(403)
    })

    test('las rutas que reservan usan ese mismo codigo', () => {
      // Respondian 402 a cualquier rechazo, y eso manda a subir de plan.
      for (const ruta of ['imageAiCtrl', 'socialPromotionCtrl']) {
        const fuente = readFileSync(new URL(`../controller/${ruta}.js`, import.meta.url), 'utf8')

        expect(fuente).toMatch(/status\(getAiDenialStatus\(reservation\.reason\)\)/)
        expect(fuente).not.toMatch(/\? 403 : 402/)
      }
    })
  })
})

describe('el freno automatico', () => {
  const COMPROMETIDO = { tokens: 100_000_000, usd: 1000 }

  afterEach(async () => {
    setPlatformCommitmentSnapshot(null)
    await mongoose.connection.collection('tenants').deleteMany({})
    await mongoose.connection.collection('platformaisettings').deleteMany({})
    await refreshPlatformAiSettings()
    delete process.env.AI_BRAKE_MARGIN
    delete process.env.AI_BRAKE_FLOOR_USD
    await mongoose.connection.collection('aiusages').deleteMany({ period: PERIODO_REAL })
    await AiConsumptionLedger.collection.deleteMany({ tenantId: { $in: EXENTAS } })
  })

  // Las cuentas de estos casos: las filas del libro que les escriben no pueden quedar.
  const EXENTAS = ['99', '97', '96', '95'].map(
    n => new mongoose.Types.ObjectId(`64b7f00000000000000003${n}`),
  )

  const tokensDelLibro = (tenantId, amount, extra = {}) =>
    AiConsumptionLedger.collection.insertOne({
      tenantId,
      period: PERIODO_REAL,
      event: 'consumed',
      metric: 'vision',
      amount,
      unit: 'tokens',
      keySource: 'platform',
      costUsd: 0,
      ...extra,
    })

  const maximo = async (setting, value) => {
    await setPlatformAiOverride({
      setting,
      value,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })
    await refreshPlatformAiSettings()
  }

  test('es lo comprometido por planes mas un margen', () => {
    setPlatformCommitmentSnapshot(COMPROMETIDO)

    expect(getPlatformMonthlyTokenBudget()).toBe(125_000_000)
    expect(getPlatformMonthlyUsdBudget()).toBe(1250)
    expect(getPlatformBudgetSource()).toBe('auto')
    expect(getPlatformUsdBudgetSource()).toBe('auto')
  })

  test('el valor de Render ya no corta cuando hay una suma', () => {
    // ESTA ES LA PROPIEDAD. Un numero fijo cortaba a todos con cada venta nueva.
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '1000'
    setPlatformCommitmentSnapshot(COMPROMETIDO)

    expect(getPlatformMonthlyTokenBudget()).toBe(125_000_000)
  })

  test('crece solo con cada comercio nuevo', async () => {
    await mongoose.connection.collection('tenants').insertMany(
      ['01', '02'].map(n => ({
        _id: new mongoose.Types.ObjectId(`64b7f00000000000000003${n}`),
        name: `Comercio ${n}`,
        slug: `comercio-freno-${n}`,
        plan: 'starter',
        status: 'active',
        subscriptionStatus: 'active',
      })),
    )
    eximir(...['01', '02'].map(n => `64b7f00000000000000003${n}`))

    await refreshPlatformCommitment()

    expect(getPlatformMonthlyTokenBudget()).toBe(75_000_000)
  })

  test('el maximo del panel solo puede bajarlo', async () => {
    setPlatformCommitmentSnapshot(COMPROMETIDO)

    await maximo(PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET, 50_000_000)
    expect(getPlatformMonthlyTokenBudget()).toBe(50_000_000)
    expect(getPlatformBudgetSource()).toBe('panel')

    await maximo(PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET, 900_000_000)
    expect(getPlatformMonthlyTokenBudget()).toBe(125_000_000)
    expect(getPlatformBudgetSource()).toBe('auto')
  })

  test('un cero guardado en el panel no anula el freno automatico', async () => {
    // UNLIMITED vale 0: este cero dejaba a la plataforma sin freno.
    setPlatformCommitmentSnapshot(COMPROMETIDO)

    await maximo(PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET, 0)
    await maximo(PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET, 0)

    expect(getPlatformMonthlyTokenBudget()).toBe(125_000_000)
    expect(getPlatformMonthlyUsdBudget()).toBeCloseTo(COMPROMETIDO.usd * 1.25)
    expect(getPlatformBudgetSource()).toBe('auto')
    expect(getPlatformUsdBudgetSource()).toBe('auto')
    expect(getPlatformBrakeOverrides()).toEqual({ tokens: null, usd: null })
  })

  test('sin suma, un cero guardado deja el valor configurado', async () => {
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '200000000'

    await maximo(PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET, 0)

    expect(getPlatformMonthlyTokenBudget()).toBe(200_000_000)
    expect(getPlatformBudgetSource()).toBe('env')
  })

  test('sin snapshot ni ENV aplica los techos de seguridad finitos', () => {
    setPlatformCommitmentSnapshot(null)
    delete process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET
    delete process.env.AI_PLATFORM_MONTHLY_USD_BUDGET

    expect(getPlatformMonthlyTokenBudget()).toBe(4_000_000_000)
    expect(getPlatformMonthlyUsdBudget()).toBe(1_000)
    expect(getPlatformBudgetSource()).toBe('default')
    expect(getPlatformUsdBudgetSource()).toBe('default')
  })

  test('sin suma todavia, sigue el valor configurado', () => {
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '200000000'

    expect(getPlatformMonthlyTokenBudget()).toBe(200_000_000)
  })

  test('sin comercios sigue el valor configurado', () => {
    process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '200000000'
    setPlatformCommitmentSnapshot({ tokens: 0, usd: 0 })

    expect(getPlatformMonthlyTokenBudget()).toBe(200_000_000)
  })

  test('si la suma falla, se queda con lo ultimo que supo', async () => {
    setPlatformCommitmentSnapshot(COMPROMETIDO)

    const { default: Tenant } = await import('../models/tenantModel.js')
    const original = Tenant.find

    Tenant.find = () => {
      throw new Error('sin conexion')
    }

    try {
      await refreshPlatformCommitment()
    } finally {
      Tenant.find = original
    }

    expect(getPlatformMonthlyTokenBudget()).toBe(125_000_000)
  })

  // Un solo comercio con un plan chico comprometía USD 0,09: el freno quedaba en USD 0,12
  // para todo el mes y unos centavos de gasto cortaban la IA a todos, también al comercio
  // que tenía la bolsa sin usar.
  test('con poco comprometido, el freno no baja del piso', () => {
    setPlatformCommitmentSnapshot({ tokens: 352_500, usd: 0.09 })

    expect(getPlatformMonthlyUsdBudget()).toBe(10)
    // El de tokens sale del mismo piso: USD 10 son 5.000 créditos de 7.500 tokens.
    expect(getPlatformMonthlyTokenBudget()).toBe(37_500_000)
    expect(getPlatformUsdBudgetSource()).toBe('auto')
  })

  test('el piso se mueve por entorno, y en cero no hay piso', () => {
    setPlatformCommitmentSnapshot({ tokens: 352_500, usd: 0.09 })

    process.env.AI_BRAKE_FLOOR_USD = '25'
    expect(getPlatformMonthlyUsdBudget()).toBe(25)

    process.env.AI_BRAKE_FLOOR_USD = '0'
    expect(getPlatformMonthlyUsdBudget()).toBeCloseTo(0.1125)
  })

  test('el maximo del panel manda aunque quede debajo del piso', async () => {
    setPlatformCommitmentSnapshot({ tokens: 352_500, usd: 0.09 })

    await maximo(PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET, 5)

    expect(getPlatformMonthlyUsdBudget()).toBe(5)
    expect(getPlatformUsdBudgetSource()).toBe('panel')
  })

  test('con mucho comprometido, el piso no cambia nada', () => {
    setPlatformCommitmentSnapshot(COMPROMETIDO)

    expect(getPlatformMonthlyUsdBudget()).toBe(1250)
    expect(getPlatformMonthlyTokenBudget()).toBe(125_000_000)
  })

  // La cuenta de Henkart no tiene tope y por su plan no comprometía casi nada, pero lo que
  // gastaba entraba en el contador del freno: cada prueba del dueño se comía el margen de
  // los comercios que pagan.
  test('una cuenta que no paga suma lo que gastó en el mes, no solo lo de su plan', async () => {
    const id = new mongoose.Types.ObjectId('64b7f0000000000000000399')
    await mongoose.connection.collection('tenants').insertOne({
      _id: id,
      name: 'Henkart',
      slug: 'henkart-freno',
      plan: 'starter',
      status: 'active',
      subscriptionStatus: 'active',
    })
    eximir(id)

    const soloElPlan = await getPlatformCommitment()
    expect(soloElPlan.exemptSpendUsd).toBe(0)

    await mongoose.connection.collection('aiusages').insertOne({
      tenantId: id,
      period: PERIODO_REAL,
      estimatedCostUsd: 40,
      reservedCostUsd: 2,
      counters: { agentTokens: 1 },
    })
    await tokensDelLibro(id, 900_000_000, { metric: 'agentTokens' })

    const conGasto = await getPlatformCommitment()
    expect(conGasto.usd).toBe(42)
    expect(conGasto.exemptSpendUsd).toBe(42)
    expect(conGasto.tokens).toBe(900_000_000)

    await refreshPlatformCommitment()
    expect(getPlatformMonthlyUsdBudget()).toBeCloseTo(52.5)
  })

  // El análisis de imagen cuenta usos en el consumo del comercio, no tokens; sus tokens
  // sí entran en el contador del freno, así que salen del libro.
  test('los tokens de imagen de una cuenta que no paga suman, y los de su propia clave no', async () => {
    const id = EXENTAS[2]
    await mongoose.connection.collection('tenants').insertOne({
      _id: id,
      name: 'Henkart imagenes',
      slug: 'henkart-imagenes',
      plan: 'starter',
      status: 'active',
      subscriptionStatus: 'active',
    })
    eximir(id)

    await mongoose.connection.collection('aiusages').insertOne({
      tenantId: id,
      period: PERIODO_REAL,
      estimatedCostUsd: 1,
      counters: { vision: 3 },
    })
    await tokensDelLibro(id, 800_000_000)
    await tokensDelLibro(id, 500_000_000, { keySource: 'tenant' })
    await tokensDelLibro(id, 700_000_000, { event: 'reserved' })

    expect((await getPlatformCommitment()).tokens).toBe(800_000_000)
  })

  test('una cuenta exenta a mano suma aunque su suscripcion no este activa', async () => {
    const id = EXENTAS[1]
    await mongoose.connection.collection('tenants').insertOne({
      _id: id,
      name: 'Exenta cancelada',
      slug: 'exenta-cancelada',
      plan: 'starter',
      status: 'active',
      subscriptionStatus: 'canceled',
    })
    eximir(id)
    await mongoose.connection.collection('aiusages').insertOne({
      tenantId: id,
      period: PERIODO_REAL,
      estimatedCostUsd: 30,
    })

    expect(await getPlatformCommitment()).toMatchObject({ usd: 30, exemptSpendUsd: 30 })
  })

  test('una cuenta exenta con la IA suspendida sigue sumando lo que ya gasto', async () => {
    const id = EXENTAS[3]
    await mongoose.connection.collection('tenants').insertOne({
      _id: id,
      name: 'Exenta suspendida',
      slug: 'exenta-suspendida',
      plan: 'starter',
      status: 'active',
      subscriptionStatus: 'active',
    })
    eximir(id)
    await mongoose.connection.collection('aiusages').insertOne({
      tenantId: id,
      period: PERIODO_REAL,
      estimatedCostUsd: 20,
    })
    await tokensDelLibro(id, 90_000_000)
    await setTenantAiPolicy({
      tenantId: id,
      suspended: true,
      changedByEmail: 'dueno@henko.test',
      reason: 'prueba',
    })

    expect(await getPlatformCommitment()).toMatchObject({
      tenants: 0,
      usd: 20,
      tokens: 90_000_000,
      exemptSpendUsd: 20,
    })
  })

  test('el gasto de un comercio que paga no se suma: su tope ya es lo de su plan', async () => {
    const id = new mongoose.Types.ObjectId('64b7f0000000000000000398')
    await mongoose.connection.collection('tenants').insertOne({
      _id: id,
      name: 'Pagador',
      slug: 'pagador-freno',
      plan: 'starter',
      status: 'active',
      subscriptionStatus: 'active',
    })
    eximir()

    const antes = await getPlatformCommitment()
    await mongoose.connection.collection('aiusages').insertOne({
      tenantId: id,
      period: PERIODO_REAL,
      estimatedCostUsd: 40,
      counters: {},
    })

    expect(await getPlatformCommitment()).toMatchObject({ usd: antes.usd, exemptSpendUsd: 0 })
  })

  test('el margen se puede mover por entorno, pero nunca por debajo de lo vendido', () => {
    setPlatformCommitmentSnapshot(COMPROMETIDO)

    process.env.AI_BRAKE_MARGIN = '1.5'
    expect(getPlatformMonthlyTokenBudget()).toBe(150_000_000)

    process.env.AI_BRAKE_MARGIN = '0.5'
    expect(getPlatformMonthlyTokenBudget()).toBe(100_000_000)
  })
})

// ─── UNA EDICIÓN DE IMAGEN DESCUENTA LO QUE CUESTA ──────────────────────────
//
// Con 5 créditos fijos (USD 0,01), una edición con Gemini (USD 0,067) se cobraba seis
// veces menos de lo que costaba. Ahora descuenta según el motor que la hizo.

describe('créditos de imagen según el motor', () => {
  let numero = 0
  const comercio = () => `64b7f00000000000000003${String(++numero).padStart(2, '0')}`

  const editar = (tenantId, motor, extra = {}) =>
    reserveAiBudget({
      tenantId,
      metric: AI_METRICS.IMAGE_EDITS,
      profile: { ...PERFIL, tenantId },
      period: PERIODO_REAL,
      operationId: nuevaClave(),
      forcePlatformBilling: true,
      ...motor,
      ...extra,
    })

  const GEMINI = { provider: 'gemini', requestedModel: 'gemini-3.1-flash-image' }
  const KLEIN = { provider: 'cloudflare', requestedModel: '@cf/black-forest-labs/flux-2-klein-9b' }
  const SCHNELL = { provider: 'cloudflare' }

  const contadores = async tenantId =>
    (await AiUsage.findOne({ tenantId, period: PERIODO_REAL }).setOptions({ tenantId }).lean())
      ?.counters || {}

  const gastado = (tenantId, counters) =>
    AiUsage.collection.updateOne(
      { tenantId: new mongoose.Types.ObjectId(tenantId), period: PERIODO_REAL },
      { $set: Object.fromEntries(Object.entries(counters).map(([k, v]) => [`counters.${k}`, v])) },
      { upsert: true },
    )

  test('cada motor descuenta lo que cuesta, y nunca menos que la base', () => {
    expect(getExtraCredits(AI_METRICS.IMAGE_EDITS, 0.0006336)).toBe(0)
    expect(getExtraCredits(AI_METRICS.IMAGE_EDITS, 0.01562)).toBe(3)
    expect(getExtraCredits(AI_METRICS.IMAGE_EDITS, 0.067)).toBe(29)
    expect(getExtraCredits(AI_METRICS.AGENT_MESSAGES, 0.5)).toBe(0)
  })

  test('ningún motor cuesta más que los créditos que descuenta', () => {
    // ESTA ES LA PROPIEDAD: lo que se cobra en créditos cubre lo que se paga.
    for (const costo of [0.0006336, 0.01562, 0.0336, 0.067, 0.134, 0.24]) {
      const creditos = 5 + getExtraCredits(AI_METRICS.IMAGE_EDITS, costo)
      expect(creditos * 0.002).toBeGreaterThanOrEqual(costo - 1e-12)
    }
  })

  test('una edición con Gemini descuenta 34 créditos y la operación lo recuerda', async () => {
    const tenantId = comercio()

    const reserva = await editar(tenantId, GEMINI)

    expect(reserva.allowed).toBe(true)
    expect(await contadores(tenantId)).toMatchObject({ imageEdits: 1, extraCredits: 29 })
    const operacion = await AiOperation.findOne({ tenantId, operationId: reserva.operationId })
      .setOptions({ tenantId })
      .lean()
    expect(operacion.extraCredits).toBe(29)
  })

  test('FLUX schnell sigue descontando la base', async () => {
    const tenantId = comercio()

    await editar(tenantId, SCHNELL)

    expect(await contadores(tenantId)).toMatchObject({ imageEdits: 1, extraCredits: 0 })
  })

  test('devolverla devuelve también lo extra', async () => {
    const tenantId = comercio()
    const reserva = await editar(tenantId, KLEIN)

    await refundAiBudget({
      tenantId,
      metric: AI_METRICS.IMAGE_EDITS,
      period: PERIODO_REAL,
      operationId: reserva.operationId,
      provider: 'cloudflare',
    })

    expect(await contadores(tenantId)).toMatchObject({ imageEdits: 0, extraCredits: 0 })
  })

  test('la bolsa no deja pasar una edición cara que ya no entra', async () => {
    const tenantId = comercio()

    // Quedan 10 créditos: alcanza para FLUX schnell (5), no para Gemini (34).
    await gastado(tenantId, { agentMessages: 3990 })

    const cara = await editar(tenantId, GEMINI)
    const barata = await editar(tenantId, SCHNELL)

    expect(cara.allowed).toBe(false)
    expect(cara.reason).toBe(DENY_REASONS.CREDITS)
    expect(barata.allowed).toBe(true)
  })

  test('lo extra ya gastado también achica la bolsa', async () => {
    const tenantId = comercio()

    // 3.960 en mensajes y 36 extra de imágenes: quedan 4, no alcanza ni para la base.
    await gastado(tenantId, { agentMessages: 3960, extraCredits: 36 })

    const reserva = await editar(tenantId, SCHNELL)

    expect(reserva.allowed).toBe(false)
    expect(reserva.reason).toBe(DENY_REASONS.CREDITS)
  })

  test('lo extra cuenta en la bolsa que ve el comercio', async () => {
    const tenantId = comercio()
    await mongoose.connection.collection('tenants').insertOne({
      _id: new mongoose.Types.ObjectId(tenantId),
      name: 'Comercio que edita',
      slug: `comercio-edita-${tenantId}`,
      plan: 'starter',
      status: 'active',
      subscriptionStatus: 'active',
    })
    eximir(tenantId)

    await editar(tenantId, GEMINI)

    const { credits, metrics } = await getAiBudgetSnapshot(tenantId)
    expect(credits.used).toBe(34)
    expect(metrics[AI_METRICS.IMAGE_EDITS]).toMatchObject({ creditCost: 5, creditCostVaries: true })
  })

  test('una imagen cobrada a la fuerza también descuenta lo que cuesta', async () => {
    // El proveedor que generó no pudo reservar: la imagen ya existe y se cobra igual.
    const tenantId = comercio()
    await mongoose.connection.collection('tenants').insertOne({
      _id: new mongoose.Types.ObjectId(tenantId),
      name: 'Comercio cobrado a la fuerza',
      slug: `comercio-forzado-${tenantId}`,
      plan: 'starter',
      status: 'active',
      subscriptionStatus: 'active',
    })
    eximir(tenantId)

    await recordImageProviderCall({
      tenantId,
      operationId: nuevaClave(),
      provider: 'cloudflare',
      requestedProvider: 'gemini',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
      forceCharge: true,
    })

    expect(await contadores(tenantId)).toMatchObject({ imageEdits: 1, extraCredits: 3 })
  })

  test('una reserva anterior al cambio se devuelve sin dejar el contador negativo', async () => {
    const tenantId = comercio()
    const reserva = await editar(tenantId, GEMINI)

    // Como quedaría una operación abierta antes de este campo.
    await AiOperation.updateOne(
      { tenantId, operationId: reserva.operationId },
      { $set: { extraCredits: 0 } },
    ).setOptions({ tenantId })
    await gastado(tenantId, { extraCredits: 0 })

    const devuelto = await refundAiBudget({
      tenantId,
      metric: AI_METRICS.IMAGE_EDITS,
      period: PERIODO_REAL,
      operationId: reserva.operationId,
      provider: 'gemini',
    })

    expect(devuelto).toBe(true)
    expect(await contadores(tenantId)).toMatchObject({ imageEdits: 0, extraCredits: 0 })
  })
})
