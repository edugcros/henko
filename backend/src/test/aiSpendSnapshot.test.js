// 📁 src/test/aiSpendSnapshot.test.js
//
// El armado completo de lo que consume la pantalla de gasto de plataforma.
//
// POR QUÉ APARECE, Y QUÉ NO CUBRÍA LA SUITE
//
// getPlatformSpendSnapshot ya se llamaba en aiReconciliation.test.js, pero con
// el período '2040-08' — uno futuro, elegido para aislar la reconciliación. Y
// dos de los bloques nuevos cortan temprano cuando el período NO es el actual:
// el pronóstico no proyecta sobre un mes cerrado y las anomalías no se calculan.
//
// O sea que el camino que recorre la pantalla de verdad —período en curso, con
// todos los bloques ejecutándose— no lo ejercitaba nadie. Esta prueba es el
// punto de ensamble de todo lo que se agregó: si algo quedó mal importado o una
// agregación revienta, acá se ve antes que en producción.
//
// Contra base real porque el snapshot son seis agregaciones cruzando comercios
// con el aislamiento salteado a propósito. Con mocks se probarían los mocks.

import mongoose from 'mongoose'
import { crearMongoEnMemoria, runAsPlatformOwner } from './testDB.js'

process.env.AI_AGENT_SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64url')
// Techos fijos para que las cuentas del test se puedan seguir a mano.
process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '1000000'
process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '100'
process.env.AI_PLATFORM_PER_TENANT_SHARE = '0.5'

const { default: Tenant } = await import('../models/tenantModel.js')
const { default: AiTenantPolicy } = await import('../models/aiTenantPolicyModel.js')
const { default: AiPlatformUsage } = await import('../models/aiPlatformUsageModel.js')
const { default: AiConsumptionLedger, LEDGER_EVENT } =
  await import('../models/aiConsumptionLedgerModel.js')
const { default: AiProviderCall } = await import('../models/aiProviderCallModel.js')
const {
  getPlatformCommitment: getPlatformCommitmentRaw,
  getPlatformSpendSnapshot: getPlatformSpendSnapshotRaw,
} = await import('../services/ai/aiSpendReportService.js')
const getPlatformCommitment = (...args) =>
  runAsPlatformOwner(() => getPlatformCommitmentRaw(...args))
const getPlatformSpendSnapshot = (...args) =>
  runAsPlatformOwner(() => getPlatformSpendSnapshotRaw(...args))
const { setTenantAiPolicy } = await import('../services/ai/platformAiSettingService.js')
const { getCurrentPeriod } = await import('../services/ai/aiPeriod.js')
const { getPlanCredits } = await import('../services/ai/aiPlanPolicy.js')

const PERIODO = getCurrentPeriod()

const ACTIVO = new mongoose.Types.ObjectId('64b7f00000000000000000d1')
const PAUSADO = new mongoose.Types.ObjectId('64b7f00000000000000000d2')

const AHORA = new Date()
const diaDelMes = dia =>
  new Date(Date.UTC(AHORA.getUTCFullYear(), AHORA.getUTCMonth(), dia, 10, 0, 0))

let mongod

// "Activo" lo pone la autorización, no el cobro: sin un cobro verificado el comercio
// compromete solo la parte de la prueba. Este snapshot no mide el cobro: sus comercios se
// eximen, que es como se comportaba un activo sin cobro antes.
const eximir = id => {
  const ya = (process.env.AI_BILLING_EXEMPT_TENANT_IDS || '').split(',').filter(Boolean)
  process.env.AI_BILLING_EXEMPT_TENANT_IDS = [...ya, String(id)].join(',')
}

const crearComercio = (id, name, plan = 'pro') => {
  eximir(id)
  return Tenant.collection.insertOne({
    _id: id,
    name,
    slug: name.toLowerCase().replace(/\s+/g, '-'),
    plan,
    status: 'active',
    subscriptionStatus: 'active',
    createdAt: new Date(),
    updatedAt: new Date(),
  })
}

const asentar = ({ tenantId, day, costUsd, tokens = 1000, model = 'gemini-3.1-flash-lite' }) =>
  AiConsumptionLedger.collection.insertOne({
    tenantId,
    period: PERIODO,
    event: LEDGER_EVENT.CONSUMED,
    metric: 'agentTokens',
    unit: 'tokens',
    amount: tokens,
    costUsd,
    tenantProviderCostUsd: costUsd,
    keySource: 'platform',
    model,
    createdAt: diaDelMes(day),
    updatedAt: diaDelMes(day),
  })

beforeAll(async () => {
  mongod = await crearMongoEnMemoria()
  await mongoose.connect(mongod.getUri())
  await AiTenantPolicy.init()
}, 180000)

afterAll(async () => {
  await mongoose.disconnect()
  await mongod.stop()
})

beforeEach(async () => {
  delete process.env.AI_BILLING_EXEMPT_TENANT_IDS
  await Tenant.collection.deleteMany({})
  await AiTenantPolicy.collection.deleteMany({})
  await AiPlatformUsage.collection.deleteMany({})
  await AiConsumptionLedger.collection.deleteMany({})
  await AiProviderCall.collection.deleteMany({})
})

describe('el snapshot del panel de gasto', () => {
  test('se arma entero sobre el período EN CURSO', async () => {
    // ESTA ES LA PRUEBA QUE FALTABA. El único llamado que existía usaba un
    // período futuro, donde el pronóstico y las anomalías no se ejecutan.
    await crearComercio(ACTIVO, 'Comercio Activo')
    await asentar({ tenantId: ACTIVO, day: 1, costUsd: 2 })
    await asentar({ tenantId: ACTIVO, day: 2, costUsd: 3 })

    await AiPlatformUsage.collection.insertOne({
      period: PERIODO,
      tokens: 2000,
      estimatedCostUsd: 5,
      reservedCostUsd: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const snapshot = await getPlatformSpendSnapshot()

    expect(snapshot.period).toBe(PERIODO)
    // Los bloques que consume la pantalla. Que existan importa tanto como su
    // contenido: la pantalla desestructura el objeto, y un bloque ausente es un
    // undefined que revienta recién al renderizar.
    expect(snapshot.budget).toBeDefined()
    expect(snapshot.consumption).toBeDefined()
    expect(snapshot.breaker).toBeDefined()
    expect(Array.isArray(snapshot.byMetric)).toBe(true)
    expect(Array.isArray(snapshot.byModel)).toBe(true)
    expect(Array.isArray(snapshot.byModelRoute)).toBe(true)
    expect(Array.isArray(snapshot.byTenant)).toBe(true)
    expect(Array.isArray(snapshot.anomalies)).toBe(true)
    expect(snapshot.forecast).toBeDefined()
    expect(snapshot.degradation).toBeDefined()
  })

  test('el reporte conserva la ruta solicitada y el modelo que realmente se usó', async () => {
    await AiProviderCall.collection.insertOne({
      tenantId: ACTIVO,
      operationId: 'route-fallback',
      callId: 'main',
      period: PERIODO,
      metric: 'agentTokens',
      usageUnit: 'tokens',
      requestedProvider: 'gemini',
      provider: 'gemini',
      requestedModel: 'gemini-3.8-flash',
      actualModel: 'gemini-3.1-flash-lite',
      inputTokens: 900,
      outputTokens: 100,
      totalTokens: 1000,
      costUsd: 0.004,
      tenantProviderCostUsd: 0.004,
      priceFallback: false,
      createdAt: diaDelMes(2),
    })

    const { byModelRoute } = await getPlatformSpendSnapshot()
    const route = byModelRoute.find(row => row.requestedModel === 'gemini-3.8-flash')

    expect(route).toMatchObject({
      requestedProvider: 'gemini',
      provider: 'gemini',
      actualModel: 'gemini-3.1-flash-lite',
      platformCostUsd: 0.004,
      providerCostUsd: 0.004,
      tokens: 1000,
      calls: 1,
      fallbackCalls: 1,
      priceFallbackCalls: 0,
      unattributedCalls: 0,
    })
  })

  test('el reporte incluye la ruta real de generación de imágenes por unidades', async () => {
    await AiProviderCall.collection.insertOne({
      tenantId: ACTIVO,
      operationId: 'route-image-cloudflare',
      callId: 'main',
      period: PERIODO,
      metric: 'imageEdits',
      requestedProvider: 'cloudflare',
      provider: 'cloudflare',
      requestedModel: '@cf/black-forest-labs/flux-1-schnell',
      actualModel: '@cf/black-forest-labs/flux-1-schnell',
      usageUnit: 'units',
      unitQuantity: 1,
      unitLabel: 'image',
      totalTokens: 0,
      costUsd: 0.0006336,
      tenantProviderCostUsd: 0.0006336,
      createdAt: diaDelMes(3),
    })

    const { byModelRoute } = await getPlatformSpendSnapshot()
    const route = byModelRoute.find(
      row => row.actualModel === '@cf/black-forest-labs/flux-1-schnell',
    )

    expect(route).toMatchObject({
      requestedProvider: 'cloudflare',
      provider: 'cloudflare',
      requestedModel: '@cf/black-forest-labs/flux-1-schnell',
      actualModel: '@cf/black-forest-labs/flux-1-schnell',
      usageUnit: 'units',
      platformCostUsd: 0.0006336,
      providerCostUsd: 0.0006336,
      tokens: 0,
      units: 1,
      calls: 1,
      fallbackCalls: 0,
      unattributedCalls: 0,
    })
  })

  test('el reporte de rutas excluye consumos de herramientas pagadas', async () => {
    await AiProviderCall.collection.insertOne({
      tenantId: ACTIVO,
      operationId: 'tool-call-not-model-route',
      callId: 'tavily-search',
      period: PERIODO,
      metric: 'marketAnalyses',
      provider: 'tavily',
      requestedProvider: 'tavily',
      usageUnit: 'toolCalls',
      tool: 'tavily_search',
      toolFamily: 'webSearch',
      toolCostUsd: 0.05,
      costUsd: 0,
      tenantProviderCostUsd: 0.05,
      totalTokens: 0,
      createdAt: diaDelMes(3),
    })

    const { byModelRoute } = await getPlatformSpendSnapshot()

    expect(byModelRoute).toEqual([])
  })

  test('el reporte marca como no atribuida una llamada sin proveedor real', async () => {
    await AiProviderCall.collection.insertOne({
      tenantId: ACTIVO,
      operationId: 'route-without-provider',
      callId: 'main',
      period: PERIODO,
      metric: 'agentTokens',
      usageUnit: 'tokens',
      requestedProvider: 'gemini',
      provider: null,
      requestedModel: 'gemini-3.8-flash',
      actualModel: 'gemini-3.8-flash',
      totalTokens: 500,
      costUsd: 0.002,
      tenantProviderCostUsd: 0.002,
      priceFallback: false,
      createdAt: diaDelMes(3),
    })

    const { byModelRoute } = await getPlatformSpendSnapshot()
    const route = byModelRoute.find(row => row.requestedModel === 'gemini-3.8-flash')

    expect(route).toMatchObject({
      requestedProvider: 'gemini',
      provider: null,
      fallbackCalls: 0,
      unattributedCalls: 1,
    })
  })

  test('el pronóstico viene con la serie y los dos ritmos', async () => {
    await crearComercio(ACTIVO, 'Comercio Activo')
    await asentar({ tenantId: ACTIVO, day: 1, costUsd: 2 })

    await AiPlatformUsage.collection.insertOne({
      period: PERIODO,
      tokens: 1000,
      estimatedCostUsd: 2,
      reservedCostUsd: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const { forecast } = await getPlatformSpendSnapshot()

    expect(Array.isArray(forecast.daily)).toBe(true)
    expect(typeof forecast.dailyAvgUsd).toBe('number')
    expect(typeof forecast.recentAvgUsd).toBe('number')
    expect(forecast.daysInPeriod).toBeGreaterThanOrEqual(28)
    expect(forecast.recentWindowDays).toBe(7)
  })

  test('el escalón de servicio sale del MISMO porcentaje que muestra el panel', async () => {
    // Dos números que tendrían que coincidir y se calculan por caminos
    // distintos terminan no coincidiendo. Acá se verifica que el nivel se
    // deriva del peor de los dos techos, igual que el medidor.
    //
    // USD 85 de un techo de 100 son 85%: modo economía, y todavía no el
    // escalón donde se posponen funciones.
    await AiPlatformUsage.collection.insertOne({
      period: PERIODO,
      tokens: 10000,
      estimatedCostUsd: 85,
      reservedCostUsd: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const { degradation } = await getPlatformSpendSnapshot()

    expect(degradation.level).toBe('economy')
    expect(degradation.percentUsed).toBe(85)
    expect(degradation.economyAt).toBe(80)
    expect(degradation.essentialAt).toBe(90)
  })

  test('el escalón mira también el techo de TOKENS, no solo el de plata', async () => {
    // Con los dos techos puestos, mirar uno solo deja pasar el caso inverso:
    // mucho volumen y poca plata.
    await AiPlatformUsage.collection.insertOne({
      period: PERIODO,
      tokens: 950000, // 95% del techo de 1.000.000
      estimatedCostUsd: 1, // 1% del techo de USD 100
      reservedCostUsd: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const { degradation } = await getPlatformSpendSnapshot()

    expect(degradation.level).toBe('essential')
    expect(degradation.percentUsed).toBe(95)
  })

  test('cada comercio viene con su política para poder gobernarlo', async () => {
    // La tabla es el lugar donde se mira Y se actúa: sin estos campos, la
    // pantalla no puede mostrar quién está acotado ni quién pausado.
    await crearComercio(ACTIVO, 'Comercio Activo')
    await asentar({ tenantId: ACTIVO, day: 1, costUsd: 2 })

    await setTenantAiPolicy({
      tenantId: String(ACTIVO),
      share: 0.1,
      changedByEmail: 'duenio@henko.com',
      reason: 'consumía de más',
    })

    const { byTenant } = await getPlatformSpendSnapshot()
    const fila = byTenant.find(t => t.tenantId === String(ACTIVO))

    expect(fila.name).toBe('Comercio Activo')
    expect(fila.share).toBe(0.1)
    expect(fila.suspended).toBe(false)
    // Y el tope mostrado es el que se le aplica: el 10% de su plan Pro.
    expect(fila.planCredits).toBe(6500)
    expect(fila.creditCap).toBe(650)
  })

  test('sin acotar, el tope mostrado es el plan entero', async () => {
    await crearComercio(ACTIVO, 'Comercio Activo', 'starter')
    await asentar({ tenantId: ACTIVO, day: 1, costUsd: 2 })
    await mongoose.connection.collection('aiusages').insertOne({
      tenantId: ACTIVO,
      period: PERIODO,
      counters: { agentMessages: 10, marketAnalyses: 2, vision: 0, imageEdits: 0 },
    })

    const { byTenant } = await getPlatformSpendSnapshot()
    const fila = byTenant.find(t => t.tenantId === String(ACTIVO))

    // 10 mensajes y 2 analisis de mercado son 60 creditos de 4.000.
    expect(fila.creditCap).toBe(4000)
    expect(fila.creditsUsed).toBe(60)
    expect(fila.percentOfCap).toBe(1.5)
  })

  test('una métrica ilimitada no oculta los topes económicos del plan en el reporte', async () => {
    process.env.AI_LIMIT_STARTER_VISION = '0'

    try {
      await crearComercio(ACTIVO, 'Comercio con visión abierta', 'starter')
      await asentar({ tenantId: ACTIVO, day: 1, costUsd: 0.01 })

      const { byTenant } = await getPlatformSpendSnapshot()
      const fila = byTenant.find(t => t.tenantId === String(ACTIVO))

      expect(fila.planCredits).toBe(4000)
      expect(fila.creditCap).toBe(4000)
      expect(fila.usdCap).toBe(8)
    } finally {
      delete process.env.AI_LIMIT_STARTER_VISION
    }
  })

  test('un comercio pausado sin consumo igual muestra sus topes', async () => {
    await crearComercio(PAUSADO, 'Comercio Pausado', 'starter')
    await setTenantAiPolicy({
      tenantId: String(PAUSADO),
      suspended: true,
      changedByEmail: 'duenio@henko.com',
      reason: 'mora',
    })

    const { byTenant } = await getPlatformSpendSnapshot()
    const fila = byTenant.find(t => t.tenantId === String(PAUSADO))

    expect(fila.creditCap).toBe(4000)
    expect(fila.percentOfCap).toBe(0)
  })

  test('un comercio pausado muestra el tope de lo que paga, no el del catálogo', async () => {
    // Las filas de los pausados se cargan con otra consulta. Si esa consulta no
    // trae la cuota, la fila muestra el cupo del catálogo y el medidor aplica otro.
    await crearComercio(PAUSADO, 'Comercio Pausado', 'starter')
    await Tenant.collection.updateOne(
      { _id: PAUSADO },
      { $set: { 'integrations.subscriptionMercadoPago.amountArs': 20_000 } },
    )
    await setTenantAiPolicy({
      tenantId: String(PAUSADO),
      suspended: true,
      changedByEmail: 'duenio@henko.com',
      reason: 'mora',
    })

    const { byTenant } = await getPlatformSpendSnapshot()
    const fila = byTenant.find(t => t.tenantId === String(PAUSADO))
    const delQuePaga = getPlanCredits('starter', { priceArs: 20_000 })

    expect(delQuePaga).not.toBe(4000)
    expect(fila.creditCap).toBe(delQuePaga)
  })

  describe('lo comprometido por planes', () => {
    const insertar = (doc = {}) => {
      const _id = new mongoose.Types.ObjectId()
      // Solo los activos: la exención saltea el cobro, y una prueba vencida o una mora
      // fuera de gracia son lo que este bloque quiere ver afuera.
      if ((doc.subscriptionStatus ?? 'active') === 'active') eximir(_id)

      return Tenant.collection
        .insertOne({
          _id,
          name: `Comercio ${_id}`,
          slug: String(_id),
          plan: 'starter',
          status: 'active',
          subscriptionStatus: 'active',
          createdAt: new Date(),
          updatedAt: new Date(),
          ...doc,
        })
        .then(() => _id)
    }

    const politica = (tenantId, cambios) =>
      setTenantAiPolicy({
        tenantId: String(tenantId),
        ...cambios,
        changedByEmail: 'duenio@henko.com',
        reason: 'prueba',
      })

    test('crece con cada comercio segun su plan', async () => {
      await insertar()
      await insertar({ plan: 'pro' })

      const compromiso = await getPlatformCommitment()

      expect(compromiso.tenants).toBe(2)
      expect(compromiso.credits).toBe(10_500)
      expect(compromiso.tokens).toBe(30_000_000 + 48_750_000)
      expect(compromiso.byPlan).toEqual({ starter: 1, pro: 1 })
      expect(compromiso.usd).toBeGreaterThan(0)

      await insertar()

      expect((await getPlatformCommitment()).tokens).toBe(60_000_000 + 48_750_000)
    })

    test('cuenta las pruebas vigentes y a los que van en gracia', async () => {
      await insertar({ subscriptionStatus: 'trialing', trialEndsAt: new Date(Date.now() + 864e5) })
      await insertar({ subscriptionStatus: 'past_due', subscriptionPastDueAt: new Date() })

      expect((await getPlatformCommitment()).tenants).toBe(2)
    })

    test('no cuenta a quien no le cuesta a Henkart', async () => {
      const pausado = await insertar()

      await politica(pausado, { suspended: true })
      await insertar({ status: 'suspended' })
      await insertar({ subscriptionStatus: 'cancelled' })
      await insertar({ subscriptionStatus: 'trialing', trialEndsAt: new Date(Date.now() - 864e5) })
      await insertar({
        subscriptionStatus: 'past_due',
        subscriptionPastDueAt: new Date(Date.now() - 30 * 864e5),
      })

      expect((await getPlatformCommitment()).tenants).toBe(0)
    })

    test('cuenta a quien tiene su propia clave: primero gasta la bolsa de Henkart', async () => {
      await insertar({ plan: 'pro', ai: { byokEnabled: true, geminiApiKey: 'cifrada' } })

      expect((await getPlatformCommitment()).tenants).toBe(1)
    })

    test('un comercio acotado compromete lo que se le dejo', async () => {
      const acotado = await insertar()

      await politica(acotado, { share: 0.5 })

      expect((await getPlatformCommitment()).tokens).toBe(15_000_000)
    })

    test('avisa si el freno manual quedo por debajo de lo vendido', async () => {
      await insertar()

      // El freno de esta suite es de 1.000.000 de tokens, y un Starter compromete 30.000.000.
      process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '500'

      try {
        const { commitment } = await getPlatformSpendSnapshot()

        expect(commitment.brakeBelowTokens).toBe(true)
        expect(commitment.brakeBelowUsd).toBe(false)
      } finally {
        process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '100'
      }
    })

    test('con el freno por encima no avisa', async () => {
      await insertar()

      process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '200000000'

      try {
        expect((await getPlatformSpendSnapshot()).commitment.brakeBelowTokens).toBe(false)
      } finally {
        process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET = '1000000'
      }
    })

    test('avisa tambien por el freno en dolares', async () => {
      await insertar({ plan: 'pro' })

      process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '1'

      try {
        expect((await getPlatformSpendSnapshot()).commitment.brakeBelowUsd).toBe(true)
      } finally {
        process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '100'
      }
    })
  })

  test('un comercio pausado aparece aunque no tenga consumo', async () => {
    // Dejó de consumir, así que no tiene filas en el libro y se caería de la
    // tabla — justo el que alguien decidió vigilar, invisible en la pantalla
    // desde donde se lo tiene que poder levantar.
    await crearComercio(PAUSADO, 'Comercio Pausado')

    await setTenantAiPolicy({
      tenantId: String(PAUSADO),
      suspended: true,
      suspendedReason: 'factura impaga',
      changedByEmail: 'duenio@henko.com',
      reason: 'mora',
    })

    const { byTenant } = await getPlatformSpendSnapshot()
    const fila = byTenant.find(t => t.tenantId === String(PAUSADO))

    expect(fila).toBeDefined()
    expect(fila.name).toBe('Comercio Pausado')
    expect(fila.suspended).toBe(true)
    expect(fila.suspendedReason).toBe('factura impaga')
    expect(fila.tokens).toBe(0)
  })

  test('los cambios de límites no traen los precios ni el dólar', async () => {
    // Viven en el mismo registro, pero tienen su propia pantalla. Mezclados,
    // la tabla mostraba «50.000 → 65.000» al lado de los frenos, sin decir de qué.
    const ajustes = mongoose.connection.collection('platformaisettings')
    const fila = (setting, value, minutos) => ({
      setting,
      value,
      previousValue: null,
      changedByEmail: 'duenio@henko.com',
      reason: 'prueba del test',
      createdAt: new Date(Date.now() - minutos * 60_000),
    })

    await ajustes.deleteMany({})

    try {
      await ajustes.insertMany([
        fila('monthlyUsdBudget', 50, 3),
        fila('planPriceStarterArs', 65_000, 2),
        fila('usdArsRate', 1_500, 1),
      ])

      const { settingHistory } = await getPlatformSpendSnapshot()

      expect(settingHistory.map(cambio => cambio.setting)).toEqual(['monthlyUsdBudget'])
    } finally {
      await ajustes.deleteMany({})
    }
  })

  test('un mes sin nada no rompe la pantalla', async () => {
    // El caso del día 1, o el de un despliegue nuevo. Una pantalla de control
    // que revienta cuando no hay datos es peor que no tenerla: falla justo
    // cuando uno entra a ver por qué no hay datos.
    const snapshot = await getPlatformSpendSnapshot()

    expect(snapshot.byTenant).toEqual([])
    expect(snapshot.anomalies).toEqual([])
    expect(snapshot.consumption.tokens).toBe(0)
    expect(snapshot.degradation.level).toBe('normal')
    // Sin días cerrados no hay ritmo, y un pronóstico salido de cero datos
    // sería un número inventado con apariencia de medición.
    expect(snapshot.forecast.projectedUsd).toBe(null)
  })

  test('un período pasado tampoco rompe', async () => {
    // La pantalla deja elegir período. Los bloques que solo tienen sentido
    // sobre el mes en curso se apagan en vez de fallar.
    const snapshot = await getPlatformSpendSnapshot('2024-03')

    expect(snapshot.period).toBe('2024-03')
    expect(snapshot.anomalies).toEqual([])
    expect(snapshot.forecast.projectedUsd).toBe(null)
    expect(snapshot.degradation).toBeDefined()
  })
})

// Estas variables se fijan a nivel de modulo para el armado de ESTE archivo, y
// process.env se comparte entre archivos cuando Jest corre con --runInBand. Sin
// limpiarlas quedan puestas para los que siguen.
//
// Importa desde que existe el techo en PLATA por comercio: antes un techo en
// dolares filtrado solo afectaba al contador de plataforma, que cada archivo
// resetea. Ahora hace finito el tope de cada comercio, asi que una variable
// olvidada puede denegar operaciones en otro archivo y el fallo aparece lejos
// de su causa.
afterAll(() => {
  delete process.env.AI_PLATFORM_MONTHLY_TOKEN_BUDGET
  delete process.env.AI_PLATFORM_MONTHLY_USD_BUDGET
  delete process.env.AI_PLATFORM_PER_TENANT_SHARE
})
