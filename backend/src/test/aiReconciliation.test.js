// 📁 src/test/aiReconciliation.test.js
//
// Lo que convierte a AiUsage en una PROYECCIÓN y no en una segunda verdad.
//
// El tope de cuota vive dentro del filtro del findOneAndUpdate que reserva, así
// que el contador tiene que estar materializado: un número que hay que calcular
// agregando el ledger no puede ir adentro de ese filtro sin leer primero y
// escribir después, que es la carrera que todo este trabajo viene cerrando.
//
// Entonces el contador se queda. Lo que lo hace una proyección es que se pueda
// RECONSTRUIR desde el ledger y que la diferencia se pueda ver.
//
// Contra base real: son agregaciones de Mongo y el punto es justamente que
// coincidan con lo que el medidor escribió por el otro camino.

import mongoose from 'mongoose'
import { crearReplicaEnMemoria, runAsPlatformOwner } from './testDB.js'

process.env.AI_AGENT_SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64url')

const { default: AiConsumptionLedger } = await import('../models/aiConsumptionLedgerModel.js')
const { default: AiOperation } = await import('../models/aiOperationModel.js')
const { default: AiProviderCall } = await import('../models/aiProviderCallModel.js')
const { default: AiUsage } = await import('../models/aiUsageModel.js')
const { default: AiPlatformUsage } = await import('../models/aiPlatformUsageModel.js')
const { default: Tenant } = await import('../models/tenantModel.js')
const { getCurrentPeriod } = await import('../services/ai/aiPeriod.js')

const {
  reserveAiBudget,
  refundAiBudget,
  recordAiConsumption,
  recordToolSpend,
  sweepStaleOperations,
  AI_METRICS,
} = await import('../services/ai/aiBudgetService.js')
const { getPlatformSpendSnapshot: getPlatformSpendSnapshotRaw } =
  await import('../services/ai/aiSpendReportService.js')
const getPlatformSpendSnapshot = (...args) =>
  runAsPlatformOwner(() => getPlatformSpendSnapshotRaw(...args))
const {
  rebuildTenantProjection,
  rebuildPlatformProjection,
  auditAccounting,
  runAccountingAudit,
  backfillLedgerFromProviderCalls,
} = await import('../services/ai/aiAccountingService.js')

const TENANT = '64b7f0000000000000000001'

const PERFIL = {
  tenantId: TENANT,
  plan: 'starter',
  subscriptionStatus: 'active',
  trialEndsAt: null,
  keySource: 'platform',
  apiKey: 'AIzaTEST',
}

let mongod

beforeAll(async () => {
  mongod = await crearReplicaEnMemoria()
  await mongoose.connect(mongod.getUri())
  await AiOperation.init()
  await AiProviderCall.init()
  await AiConsumptionLedger.init()
}, 180000)

afterAll(async () => {
  await mongoose.disconnect()
  await mongod.stop()
})

const asentar = () => new Promise(r => setTimeout(r, 300))

const contador = async (period, metric) => {
  const usage = await AiUsage.findOne({ tenantId: TENANT, period })
    .setOptions({ tenantId: TENANT })
    .lean()

  return usage?.counters?.[metric] ?? 0
}

describe('reconciliación · el ledger reconstruye el contador', () => {
  test('sin desviación, no reporta nada y no escribe', async () => {
    const period = '2040-01'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: 'a',
    })
    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: 'b',
    })
    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1200,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 900,
      outputTokens: 300,
      profile: PERFIL,
      period,
      operationId: 'a',
    })
    await asentar()

    const reporte = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(reporte.hasDrift).toBe(false)
    expect(reporte.applied).toBe(false)
    expect(reporte.counters.agentMessages).toEqual({ stored: 2, ledger: 2, drift: 0 })
    expect(reporte.counters.agentTokens).toEqual({ stored: 1200, ledger: 1200, drift: 0 })
  })

  test('la devolución se resta de los dos lados', async () => {
    const period = '2040-02'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: 'va-y-vuelve',
    })
    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      period,
      operationId: 'va-y-vuelve',
    })
    await asentar()

    const reporte = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(reporte.counters.agentMessages).toEqual({ stored: 0, ledger: 0, drift: 0 })
    expect(reporte.hasDrift).toBe(false)
  })

  test('visión: la unidad separa el cupo de los tokens que gastó', async () => {
    // El caso que rompe cualquier reconciliación ingenua. Reservar una visión
    // escribe una fila de UNA UNIDAD; los tokens que esa visión gastó escriben
    // otra fila con la MISMA métrica y unidad 'tokens'. El contador de cuota
    // solo contiene la primera. Sumarlas daría un contador de visión en
    // cientos de miles y la reconciliación "corregiría" el número bueno.
    const period = '2040-03'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.VISION,
      profile: PERFIL,
      period,
      operationId: 'una-vision',
    })

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.VISION,
      amount: 48000,
      unit: 'tokens',
      operationId: 'una-vision-tokens',
      keySource: 'platform',
      costUsd: 0.02,
    })
    await asentar()

    const reporte = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(reporte.counters.vision).toEqual({ stored: 1, ledger: 1, drift: 0 })
  })

  test('detecta una desviación real y la corrige contra el ledger', async () => {
    const period = '2040-04'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: 'legitima',
    })
    await asentar()

    // Un contador inflado, que es exactamente lo que dejaba el bug del
    // reintento antes del Bloque 1: el $inc corría dos veces y el ledger
    // guardaba una sola fila.
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $inc: { 'counters.agentMessages': 4 } },
    ).setOptions({ tenantId: TENANT })

    expect(await contador(period, 'agentMessages')).toBe(5)

    const informe = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(informe.hasDrift).toBe(true)
    expect(informe.counters.agentMessages).toEqual({ stored: 5, ledger: 1, drift: 4 })
    // Por defecto NO escribe: primero se mira, después se decide.
    expect(informe.applied).toBe(false)
    expect(await contador(period, 'agentMessages')).toBe(5)

    const aplicado = await rebuildTenantProjection({ tenantId: TENANT, period, apply: true })

    expect(aplicado.applied).toBe(true)
    expect(await contador(period, 'agentMessages')).toBe(1)
  })

  test('correr la corrección dos veces da lo mismo', async () => {
    // Se escribe el VALOR del ledger, no la diferencia: por eso es idempotente
    // sin importar cuántas veces se corra ni qué la desalineó.
    const period = '2040-05'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: 'idempotente',
    })
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $inc: { 'counters.agentMessages': 7 } },
    ).setOptions({ tenantId: TENANT })
    await asentar()

    await rebuildTenantProjection({ tenantId: TENANT, period, apply: true })
    const primera = await contador(period, 'agentMessages')

    const segunda = await rebuildTenantProjection({ tenantId: TENANT, period, apply: true })

    expect(primera).toBe(1)
    expect(segunda.hasDrift).toBe(false)
    expect(await contador(period, 'agentMessages')).toBe(1)
  })
})

describe('reconciliación de plataforma · el contador del disyuntor', () => {
  test('detecta el contador inflado que dispararía el freno antes de tiempo', async () => {
    const period = '2040-06'

    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 5000,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 4000,
      outputTokens: 1000,
      profile: PERFIL,
      period,
      operationId: 'plataforma-1',
    })
    await asentar()

    // Lo que dejaba el reintento: 5000 reales contados como 15000.
    await AiPlatformUsage.updateOne({ period }, { $inc: { tokens: 10000 } })

    const informe = await rebuildPlatformProjection({ period })

    expect(informe.hasDrift).toBe(true)
    expect(informe.tokens).toEqual({ stored: 15000, ledger: 5000, drift: 10000 })

    const aplicado = await rebuildPlatformProjection({ period, apply: true })
    expect(aplicado.applied).toBe(true)

    const despues = await AiPlatformUsage.findOne({ period }).lean()
    expect(despues.tokens).toBe(5000)
  })

  test('el consumo con key del comercio no le cuenta a la plataforma', async () => {
    // BYOK gasta la cuota de Google del comercio, no la de Henkart. Contarlo
    // acercaría el disyuntor sin que la plataforma hubiera gastado un peso.
    const period = '2040-07'

    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 9000,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 7000,
      outputTokens: 2000,
      profile: { ...PERFIL, keySource: 'tenant' },
      period,
      operationId: 'byok-1',
    })
    await asentar()

    const informe = await rebuildPlatformProjection({ period })

    expect(informe.tokens.ledger).toBe(0)
  })
})

describe('la diferencia se ve sin que nadie corra nada', () => {
  test('el snapshot de plataforma la trae, y NO la corrige', async () => {
    // Una reconciliación que hay que acordarse de correr es código muerto. Y
    // corregir un agregado como efecto secundario de abrir una pantalla es la
    // clase de sorpresa que uno no quiere en el camino de la plata: el reporte
    // muestra, la corrección se pide aparte.
    const period = '2040-08'

    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 3000,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 2000,
      outputTokens: 1000,
      profile: PERFIL,
      period,
      operationId: 'para-el-snapshot',
    })
    await asentar()
    await AiPlatformUsage.updateOne({ period }, { $inc: { tokens: 2000 } })

    const snapshot = await getPlatformSpendSnapshot(period)

    expect(snapshot.reconciliation.hasDrift).toBe(true)
    expect(snapshot.reconciliation.tokens.drift).toBe(2000)
    expect(snapshot.reconciliation.applied).toBe(false)

    // El contador sigue como estaba: mirar no corrige.
    const despues = await AiPlatformUsage.findOne({ period }).lean()
    expect(despues.tokens).toBe(5000)
  })
})

// ─── BLOQUE 5 · el libro es la verdad, pero solo si está completo ───────────
//
// Declarar al ledger fuente de verdad solo vale si el ledger tiene todo. Hoy
// puede no tenerlo: writeLedgerEntry no se espera y se traga los errores que
// no son clave repetida, a propósito, para que la contabilidad nunca rompa
// una operación de IA. Si esa escritura falla, el contador subió y la fila no
// existe.
//
// Medido antes de esta guarda: un contador CORRECTO en 3, con una fila
// perdida, quedaba en 2 después de "corregirlo". La reconciliación destruía
// el número bueno.

describe('fuente de verdad · no se corrige contra un libro corto', () => {
  test('detecta que al ledger le faltan operaciones y NO toca el contador', async () => {
    const period = '2050-01'

    // Claves propias: operationId es unico POR COMERCIO, no por periodo.
    // Reusar una de otro test la trata como reintento y no incrementa nada,
    // que es el comportamiento correcto de una clave de idempotencia.
    for (const operationId of ['corto-1', 'corto-2', 'corto-3']) {
      await reserveAiBudget({
        tenantId: TENANT,
        metric: AI_METRICS.AGENT_MESSAGES,
        profile: PERFIL,
        period,
        operationId,
      })
    }
    await asentar()

    // La escritura del ledger de una de ellas falló.
    await AiConsumptionLedger.deleteOne({
      tenantId: TENANT,
      operationId: { $regex: '^corto-3:attempt:' },
    }).setOptions({
      tenantId: TENANT,
    })

    const informe = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(informe.ledgerComplete).toBe(false)
    expect(informe.missingFromLedger).toContain('corto-3')

    // Aunque se pida aplicar, no se aplica: corregir contra un libro corto
    // sería borrar consumo real.
    const intento = await rebuildTenantProjection({ tenantId: TENANT, period, apply: true })

    expect(intento.applied).toBe(false)
    expect(await contador(period, 'agentMessages')).toBe(3)
  })

  test('con el libro completo, sí corrige', async () => {
    const period = '2050-02'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: 'completa',
    })
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $inc: { 'counters.agentMessages': 3 } },
    ).setOptions({ tenantId: TENANT })
    await asentar()

    const aplicado = await rebuildTenantProjection({ tenantId: TENANT, period, apply: true })

    expect(aplicado.ledgerComplete).toBe(true)
    expect(aplicado.applied).toBe(true)
    expect(await contador(period, 'agentMessages')).toBe(1)
  })

  test('una llamada extra no cuenta como operación faltante', async () => {
    // La reparación entra al ledger como 'operacion:repair'. Compararla de
    // forma literal la daría por ausente y bloquearía toda corrección.
    const period = '2050-03'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: 'con-reparacion',
    })
    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 600,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 400,
      outputTokens: 200,
      profile: PERFIL,
      period,
      operationId: 'con-reparacion',
      callId: 'repair',
    })
    await asentar()

    const informe = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(informe.ledgerComplete).toBe(true)
    expect(informe.missingFromLedger).toHaveLength(0)
  })

  test('una clave CON dos puntos propios tampoco falta', async () => {
    // ESTE ERA EL BUG, Y EL TEST DE ARRIBA NO LO AGARRABA.
    //
    // El de arriba usa 'con-reparacion', una clave sin dos puntos. El agente
    // namespacea la suya:
    //
    //   AiOperation     agent:<tenant>:msg_<uuid>
    //   ledger          agent:<tenant>:msg_<uuid>:main
    //
    // El chequeo hacia split(':')[0], que sobre esa clave devuelve "agent" y
    // no coincide con nada. Medido en produccion: 8 de 23 operaciones del
    // periodo se reportaban ausentes TENIENDO sus filas, ledgerComplete
    // quedaba en false y la correccion se negaba a aplicar. O sea que el drift
    // que la reconciliacion existe para cerrar no se cerraba nunca.
    //
    // Y fallaba justo para el agente: el unico llamador que namespacea su
    // clave es el que mas filas escribe.
    const period = '2050-04'
    const operationId = `agent:${TENANT}:msg_9f1c2d3e-4a5b-6c7d-8e9f-0a1b2c3d4e5f`

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId,
    })
    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 800,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 600,
      outputTokens: 200,
      profile: PERFIL,
      period,
      operationId,
      callId: 'main',
    })
    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 500,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 400,
      outputTokens: 100,
      profile: PERFIL,
      period,
      operationId,
      callId: 'repair',
    })
    await asentar()

    const informe = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(informe.missingFromLedger).toHaveLength(0)
    expect(informe.ledgerComplete).toBe(true)
  })

  test('un callId de varios segmentos tampoco la pierde', async () => {
    // Una llamada a herramienta entra como 'operacion:tool:tavily_search':
    // el callId agrega DOS segmentos, no uno. Cualquier arreglo que recorte
    // una cantidad fija de segmentos vuelve a romperse aca.
    const period = '2050-05'
    const operationId = `agent:${TENANT}:msg_herramienta`

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.MARKET_ANALYSES,
      profile: PERFIL,
      period,
      operationId,
    })
    await recordToolSpend({
      tenantId: TENANT,
      metric: AI_METRICS.MARKET_TOKENS,
      tool: 'tavily_search',
      quantity: 4,
      profile: PERFIL,
      period,
      operationId,
      provider: 'tavily',
    })
    await asentar()

    const informe = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(informe.missingFromLedger).toHaveLength(0)
    expect(informe.ledgerComplete).toBe(true)
  })

  test('una operacion que de verdad falta SIGUE detectandose', async () => {
    // La red no puede quedar tan laxa que deje pasar el caso real: si la
    // operacion no tiene NINGUNA fila, corregir contra el libro borraria
    // consumo de verdad.
    const period = '2050-06'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: `agent:${TENANT}:msg_sin_libro`,
    })
    await asentar()

    // Se borran TODAS sus filas del ledger: la operacion queda huerfana.
    await AiConsumptionLedger.deleteMany({ operationId: { $regex: 'msg_sin_libro' } }).setOptions({
      tenantId: TENANT,
    })

    const informe = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(informe.ledgerComplete).toBe(false)
    expect(informe.missingFromLedger).toContain(`agent:${TENANT}:msg_sin_libro`)
  })
})

// ─── Reservas colgadas ──────────────────────────────────────────────────────
//
// Una operación entra en 'running' cuando se reserva el cupo y sale cuando se
// registra el consumo o se devuelve la reserva. Si el proceso muere en el
// medio —un deploy a mitad de una llamada, un crash— no pasa ninguna de las
// dos: el comercio queda pagando algo que nunca recibió, hasta que cambie el
// mes.

describe('reservas colgadas · el cupo vuelve solo', () => {
  const vieja = async (operationId, period, minutos = 60) => {
    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId,
    })

    // Se la envejece: el barrido mira startedAt.
    await AiOperation.updateOne(
      { tenantId: TENANT, operationId },
      { $set: { startedAt: new Date(Date.now() - minutos * 60000) } },
    ).setOptions({ tenantId: TENANT })
  }

  test('devuelve el cupo de una operación que quedó corriendo', async () => {
    const period = '2051-01'
    await vieja('murio-a-mitad', period)
    await asentar()
    expect(await contador(period, 'agentMessages')).toBe(1)

    const resultado = await sweepStaleOperations()

    expect(resultado.swept).toBeGreaterThanOrEqual(1)
    expect(await contador(period, 'agentMessages')).toBe(0)

    const op = await AiOperation.findOne({ tenantId: TENANT, operationId: 'murio-a-mitad' })
      .setOptions({ tenantId: TENANT })
      .lean()
    expect(op.status).toBe('refunded')
  })

  test('no toca las que todavía están corriendo', async () => {
    const period = '2051-02'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: 'recien-empezada',
    })
    await asentar()

    await sweepStaleOperations()

    // El análisis de mercado más lento medido tardó 116 segundos. Barrer algo
    // vivo le regala el trabajo al comercio y, peor, descuenta cupo de algo
    // que sí se va a entregar.
    expect(await contador(period, 'agentMessages')).toBe(1)
  })

  test('barrer dos veces no devuelve dos veces', async () => {
    const period = '2051-03'
    await vieja('doble-barrido', period)
    await asentar()

    await sweepStaleOperations()
    await sweepStaleOperations()

    // Reusa refundAiBudget, que tiene el reclamo atómico: dos instancias del
    // servidor barriendo a la vez no pueden devolver la misma reserva dos
    // veces.
    expect(await contador(period, 'agentMessages')).toBe(0)
  })

  test('no barre una que ya se completó', async () => {
    const period = '2051-04'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_MESSAGES,
      profile: PERFIL,
      period,
      operationId: 'termino-bien',
    })
    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 300,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 200,
      outputTokens: 100,
      profile: PERFIL,
      period,
      operationId: 'termino-bien',
    })
    await AiOperation.updateOne(
      { tenantId: TENANT, operationId: 'termino-bien' },
      { $set: { startedAt: new Date(Date.now() - 3600000) } },
    ).setOptions({ tenantId: TENANT })
    await asentar()

    await sweepStaleOperations()

    expect(await contador(period, 'agentMessages')).toBe(1)
  })
})

// ─── BLOQUE 7 · las tres representaciones tienen que dar lo mismo ───────────
//
// El libro, la suma de lo que cree cada comercio y el contador de plataforma
// se escriben en el MISMO acto, con el mismo número. Si no coinciden, alguien
// pagó algo que no se le cobró o al revés.

// La reposición automática del libro viene apagada: escribe en la fuente de
// verdad, y su detector ya dio falsos positivos que duplicaban el gasto. Los
// tests de lo que hace encendida la encienden solo mientras corren.
const conReposicion = async correr => {
  process.env.AI_ACCOUNTING_AUTO_BACKFILL_ENABLED = 'true'
  try {
    return await correr()
  } finally {
    delete process.env.AI_ACCOUNTING_AUTO_BACKFILL_ENABLED
  }
}

describe('auditoría contable · detectar, no corregir', () => {
  test('cuando todo cuadra, no hay hallazgos', async () => {
    const period = '2060-01'

    await recordAiConsumption({
      tenantId: TENANT,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 12000,
      model: 'gemini-3.1-flash-lite',
      inputTokens: 9000,
      outputTokens: 3000,
      profile: PERFIL,
      period,
      operationId: 'cuadra-1',
    })
    await asentar()

    const auditoria = await auditAccounting(period)

    expect(auditoria.balanced).toBe(true)
    expect(auditoria.findings).toHaveLength(0)
    expect(auditoria.cost.ledger).toBe(auditoria.cost.platformUsage)
    expect(auditoria.cost.ledger).toBe(auditoria.cost.tenantUsage)
  })

  test('el caso del enunciado: el comercio quedó corto', async () => {
    //   Ledger:           82.31
    //   AiPlatformUsage:  82.31
    //   AiUsage:          80.21   ← 2,10 que alguien pagó y nadie le cobró
    const period = '2060-02'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'enunciado',
      keySource: 'platform',
      costUsd: 82.31,
    })
    await AiPlatformUsage.updateOne(
      { period },
      { $set: { estimatedCostUsd: 82.31, tokens: 1 } },
      { upsert: true },
    )
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 80.21 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    const auditoria = await auditAccounting(period)

    expect(auditoria.balanced).toBe(false)
    // Sin BYOK en juego, el libro entero y el libro sin BYOK son el mismo
    // número: esta fila la pagó la plataforma.
    expect(auditoria.cost).toEqual({
      ledger: 82.31,
      ledgerSinByok: 82.31,
      byok: 0,
      platformUsage: 82.31,
      tenantUsage: 80.21,
      // Gasto de comercios sin contador. Cero acá: el comercio de esta prueba
      // existe y tiene el suyo. Ver el bloque de huérfanos más abajo.
      orphanUsd: 0,
      // Y ninguno vivo al que le falte el contador entero.
      missingCounterTenants: [],
      // LO COMPROMETIDO VA EN EL INFORME AUNQUE NO ENTRE EN LA COMPARACIÓN.
      //
      // Se compara contra `platformUsage` —lo gastado— porque una reserva sin
      // liquidar todavía no tiene fila de consumo en el libro. Pero el
      // disyuntor NO corta con ese campo solo: corta con gastado MÁS
      // reservado. Sin estos dos renglones, quien lee el aviso no puede
      // distinguir «el contador mide de menos» de «hay reservas colgadas»,
      // que son diagnósticos opuestos.
      platformReserved: 0,
      platformUsageConReservas: 82.31,
    })

    // La diferencia dice DÓNDE mirar: el libro y la plataforma coinciden, así
    // que el roto es el agregado por comercio.
    expect(auditoria.findings).toEqual([
      { between: ['ledger', 'tenantUsage'], difference: 2.1 },
      { between: ['platformUsage', 'tenantUsageSinByok'], difference: 2.1 },
    ])
  })

  test('el informe dice EN QUÉ se compone el libro, no sólo cuánto falta', async () => {
    // EL CASO REAL QUE LO PIDIÓ.
    //
    // El 13/10/2026 esta auditoría venía avisando cada hora que faltaban USD
    // 0,194564 en el contador de plataforma. Un número y nada más. Con eso no
    // se diagnostica: hay cinco caminos distintos que escriben al libro y al
    // contador, y el aviso no decía por cuál se escapó la plata — hubo que ir
    // a leer los cinco a mano.
    //
    // El contador de plataforma es UN total y no se puede desglosar, así que
    // la atribución es por eliminación: con los renglones del libro al lado,
    // la métrica que el total no alcanza a cubrir se lee de un vistazo.
    const period = '2060-03'

    const movimiento = extra => ({
      tenantId: TENANT,
      period,
      event: 'consumed',
      keySource: 'platform',
      ...extra,
    })

    await AiConsumptionLedger.create([
      movimiento({
        metric: 'vision',
        unit: 'units',
        amount: 1,
        operationId: 'vis-1',
        costUsd: 0.19,
      }),
      movimiento({
        metric: AI_METRICS.AGENT_TOKENS,
        unit: 'tokens',
        amount: 1000,
        operationId: 'tok-1',
        costUsd: 0.04,
      }),
      // Con key propia queda FUERA del desglose: el contador de plataforma no
      // la incluye, así que sumarla haría que los renglones no cierren contra
      // el total con el que se comparan.
      movimiento({
        metric: 'vision',
        unit: 'units',
        amount: 1,
        operationId: 'vis-byok',
        keySource: 'tenant',
        costUsd: 9,
      }),
    ])

    const auditoria = await auditAccounting(period)

    expect(auditoria.ledgerByMetric).toEqual([
      { metric: 'vision', unit: 'units', costUsd: 0.19, rows: 1 },
      { metric: 'agentTokens', unit: 'tokens', costUsd: 0.04, rows: 1 },
    ])

    // Los renglones suman exactamente el total contra el que se compara, y no
    // uno parecido: si no cerraran, el desglose confundiría más de lo que
    // explica.
    const suma = auditoria.ledgerByMetric.reduce((total, f) => total + f.costUsd, 0)

    expect(suma).toBeCloseTo(auditoria.cost.ledgerSinByok, 6)
  })

  test('reconstruye el disyuntor, pero no altera cuotas por comercio automáticamente', async () => {
    // El contador global se puede reconstruir desde el ledger y AiProviderCall.
    // El agregado del comercio no se toca automáticamente porque también guarda
    // reservas y devoluciones que no se reconstruyen desde llamadas al proveedor.
    const period = '2060-03'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'no-corregir',
      keySource: 'platform',
      costUsd: 50,
    })
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 10 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    const resultado = await conReposicion(() => runAccountingAudit({ period }))

    expect(resultado.balanced).toBe(false)

    // La auditoría no reescribe el contador del comercio cuando no hay una
    // llamada durable que respalde la corrección. El descuadre sigue visible.
    const despues = await AiUsage.findOne({ tenantId: TENANT, period })
      .setOptions({ tenantId: TENANT })
      .lean()

    expect(despues.estimatedCostUsd).toBe(10)

    const proyeccionGlobal = await AiPlatformUsage.findOne({ period }).lean()
    // La reconstrucción agrega todos los asientos platform del período. En
    // este fixture ya existe un asiento de otra métrica, por eso el total no
    // es exactamente el costo del único asiento creado arriba.
    expect(proyeccionGlobal.estimatedCostUsd).toBeCloseTo(50.23, 6)
    expect(resultado.platformProjectionRepaired).toBe(true)
  })

  // LAS DOS RECONCILIACIONES TAMBIEN REDONDEABAN ANTES DE COMPARAR
  //
  // rebuildTenantProjection y rebuildPlatformProjection redondeaban a 4
  // decimales —el default de round()— y recien despues comparaban contra
  // COST_TOLERANCE_USD, que es 0.0001. Cuantizado a diezmilesimas, la minima
  // diferencia no nula ES la tolerancia, y la comparacion es `>`: una deriva
  // de exactamente un diezmilesimo quedaba callada.
  //
  // Mismo defecto que tenia auditAccounting, en version mas leve. Medido el
  // 19/09/2026 sobre Henkart: la auditoria veia 0.000027 y el reconciliador
  // informaba deriva CERO, porque 1.066759 y 1.066786 caen en el mismo
  // diezmilesimo. Dos herramientas sobre los mismos datos sin acuerdo sobre
  // que significa "cuadra".

  test('una deriva apenas sobre la tolerancia se informa, y por lo que vale', async () => {
    // 0.00012 es el caso que separa las dos versiones: redondeado a 4
    // decimales da 0.0001, que NO es > 0.0001, asi que quedaba callado.
    const period = '2060-09'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'apenas-encima',
      keySource: 'platform',
      costUsd: 10,
    })
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 10.00012 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    const reporte = await rebuildTenantProjection({ tenantId: TENANT, period })

    expect(reporte.hasDrift).toBe(true)
    expect(reporte.cost.drift).toBeCloseTo(0.00012, 6)
    // Y NO el 0.0001 al que lo achataba el redondeo previo.
    expect(reporte.cost.drift).toBeGreaterThan(0.0001)
  })

  test('una diferencia de centésimas de centavo no es un hallazgo', async () => {
    // Son las mismas sumas hechas en otro orden. Reportarlas entrenaría a
    // ignorar el aviso que importa.
    const period = '2060-04'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'ruido',
      keySource: 'platform',
      costUsd: 10.000_02,
    })
    await AiPlatformUsage.updateOne(
      { period },
      { $set: { estimatedCostUsd: 10 } },
      { upsert: true },
    )
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 10 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    const auditoria = await auditAccounting(period)

    expect(auditoria.balanced).toBe(true)
  })

  // EL REDONDEO PREVIO A COMPARAR HACÍA INALCANZABLE LA TOLERANCIA
  //
  // auditAccounting redondeaba cada total a centavos y recién después comparaba
  // contra COST_TOLERANCE_USD (0.0001). Cuantizado a centavos, la mínima
  // diferencia no nula es 0.01: cien veces la tolerancia. O daba exactamente
  // cero, o se reportaba.
  //
  // La prueba de acá arriba pasaba con el código viejo, pero por el motivo
  // equivocado: el redondeo llevaba 10.00002 y 10 al mismo centavo. No medía la
  // tolerancia, medía el redondeo. Estas dos sí la miden.

  test('dos montos en centavos distintos, pero la diferencia real es ruido', async () => {
    // Caen a los lados de un borde de redondeo: 1.00499 -> 1.00 y 1.00502 ->
    // 1.01. El código viejo reportaba 0.01 de descuadre. La diferencia real es
    // 0.00003, por debajo de la tolerancia: no hay nada que avisar.
    const period = '2060-05'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'borde-de-centavo',
      keySource: 'platform',
      costUsd: 1.00499,
    })
    await AiPlatformUsage.updateOne(
      { period },
      { $set: { estimatedCostUsd: 1.00502 } },
      { upsert: true },
    )
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 1.00499 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    const auditoria = await auditAccounting(period)

    expect(auditoria.balanced).toBe(true)
    expect(auditoria.findings).toHaveLength(0)
  })

  test('una diferencia real de medio centavo se informa por lo que vale', async () => {
    // Los números son los de producción del 18/09/2026, período 2026-09. El
    // descuadre es real —49 veces la tolerancia— pero vale 0.004943, no 0.01.
    // El código viejo informaba el doble, indistinguible de ruido amplificado,
    // y con eso no se puede decidir si hay que reconstruir el contador.
    const period = '2060-06'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'medio-centavo',
      keySource: 'platform',
      costUsd: 1.071712,
    })
    await AiPlatformUsage.updateOne(
      { period },
      { $set: { estimatedCostUsd: 1.076655 } },
      { upsert: true },
    )
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 1.071712 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    const auditoria = await auditAccounting(period)

    expect(auditoria.balanced).toBe(false)

    // Sin BYOK, 'ledgerSinByok' es el libro entero. El nombre cambia porque
    // ahora la comparación declara sobre qué base se hace.
    const contraPlataforma = auditoria.findings.find(
      f => f.between[0] === 'ledgerSinByok' && f.between[1] === 'platformUsage',
    )

    expect(contraPlataforma).toBeDefined()
    expect(contraPlataforma.difference).toBeCloseTo(-0.004943, 6)

    // Y NO el centavo entero que informaba antes.
    expect(Math.abs(contraPlataforma.difference)).toBeLessThan(0.01)

    // El libro y los comercios coinciden: eso es lo que señala al contador de
    // plataforma como el roto.
    expect(
      auditoria.findings.find(
        f => f.between.includes('tenantUsage') && f.between.includes('ledger'),
      ),
    ).toBeUndefined()
  })

  // BYOK NO PONE A LOS TRES NÚMEROS EN LA MISMA BASE
  //
  // Con key propia del comercio, Henkart no paga nada — pero el LIBRO sí guarda
  // lo que ese comercio le pagó a su proveedor, porque es la única forma de
  // que vea su gasto. AiUsage también lo guarda. AiPlatformUsage no:
  // registerPlatformConsumption recibe costUsd=0 y rebuildPlatformProjection
  // filtra keySource != 'tenant'.
  //
  // La auditoría comparaba el libro ENTERO contra el contador de plataforma,
  // así que apenas un comercio usara su propia key el descuadre era permanente
  // y del tamaño exacto del BYOK. Medido en producción: 0.056 de BYOK haciendo
  // que la deriva informada (0.004943) no se pareciera a la real (0.060943).

  test('con BYOK en el libro, los números siguen cuadrando', async () => {
    // ESTA ES LA PROPIEDAD. Todo consistente, más una fila BYOK. Antes esto
    // reportaba descuadre por el monto del BYOK, para siempre.
    const period = '2060-07'
    const OTRO = new mongoose.Types.ObjectId()

    // Lo que pagó la plataforma.
    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'byok-plataforma',
      keySource: 'platform',
      costUsd: 1,
    })
    // Lo que pagó el comercio con su propia key: entra al libro y a su
    // agregado, NO al contador de plataforma.
    await AiConsumptionLedger.create({
      tenantId: OTRO,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'byok-comercio',
      keySource: 'tenant',
      costUsd: 0.056,
    })

    await AiPlatformUsage.updateOne({ period }, { $set: { estimatedCostUsd: 1 } }, { upsert: true })
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 1 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })
    await AiUsage.updateOne(
      { tenantId: OTRO, period },
      { $set: { estimatedCostUsd: 0.056 }, $setOnInsert: { tenantId: OTRO, period } },
      { upsert: true },
    ).setOptions({ tenantId: OTRO })

    const auditoria = await auditAccounting(period)

    expect(auditoria.balanced).toBe(true)
    expect(auditoria.findings).toHaveLength(0)

    // Y el desglose queda a la vista, que es lo que permite leer el correo.
    expect(auditoria.cost.byok).toBeCloseTo(0.056, 6)
    expect(auditoria.cost.ledgerSinByok).toBeCloseTo(1, 6)
    expect(auditoria.cost.ledger).toBeCloseTo(1.056, 6)
  })

  test('con BYOK, una deriva real del contador se ve por lo que vale', async () => {
    // Mismo escenario, pero el contador de plataforma tiene medio centavo de
    // más. La deriva que hay que informar es ESA, no la que sale de comparar
    // contra el libro entero —que sería 0.056 más grande y apuntaría al lugar
    // equivocado.
    const period = '2060-08'
    const OTRO = new mongoose.Types.ObjectId()

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'deriva-plataforma',
      keySource: 'platform',
      costUsd: 1,
    })
    await AiConsumptionLedger.create({
      tenantId: OTRO,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: 'deriva-comercio',
      keySource: 'tenant',
      costUsd: 0.056,
    })

    await AiPlatformUsage.updateOne(
      { period },
      { $set: { estimatedCostUsd: 1.004943 } },
      { upsert: true },
    )
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 1 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })
    await AiUsage.updateOne(
      { tenantId: OTRO, period },
      { $set: { estimatedCostUsd: 0.056 }, $setOnInsert: { tenantId: OTRO, period } },
      { upsert: true },
    ).setOptions({ tenantId: OTRO })

    const auditoria = await auditAccounting(period)

    expect(auditoria.balanced).toBe(false)

    const contraContador = auditoria.findings.find(
      f => f.between[0] === 'ledgerSinByok' && f.between[1] === 'platformUsage',
    )
    expect(contraContador).toBeDefined()
    expect(contraContador.difference).toBeCloseTo(-0.004943, 6)

    // El libro y los comercios coinciden: no hay hallazgo entre ellos.
    expect(
      auditoria.findings.find(f => f.between[0] === 'ledger' && f.between[1] === 'tenantUsage'),
    ).toBeUndefined()
  })
})

describe('reservas colgadas · también sueltan la plata comprometida', () => {
  test('barrer una colgada devuelve el cupo Y la reserva financiera', async () => {
    // Sin esto, un proceso que muere entre reservar y responder deja plata
    // retenida contra el techo de la plataforma hasta que cambia el mes — y
    // ese techo lo comparten TODOS los comercios.
    process.env.AI_PLATFORM_MONTHLY_USD_BUDGET = '10'
    const period = getCurrentPeriod()

    try {
      await AiPlatformUsage.deleteMany({ period })

      const operationId = 'colgada-con-plata'
      await reserveAiBudget({
        tenantId: TENANT,
        metric: AI_METRICS.AGENT_MESSAGES,
        profile: PERFIL,
        period,
        operationId,
      })

      const retenida = await AiPlatformUsage.findOne({ period }).lean()
      expect(retenida.reservedCostUsd).toBeGreaterThan(0)

      await AiOperation.updateOne(
        { tenantId: TENANT, operationId },
        { $set: { startedAt: new Date(Date.now() - 3600000) } },
      ).setOptions({ tenantId: TENANT })

      await sweepStaleOperations()
      await asentar()

      const suelta = await AiPlatformUsage.findOne({ period }).lean()
      expect(suelta.reservedCostUsd).toBe(0)
    } finally {
      delete process.env.AI_PLATFORM_MONTHLY_USD_BUDGET
    }
  })
})

// ─── La auditoria automatica ────────────────────────────────────────────────

describe('auditoria automatica · un timer largo que nunca corre no sirve', () => {
  test('hace UNA pasada al arrancar, sin esperar el intervalo', async () => {
    // MEDIDO EN LOS LOGS DE PRODUCCION, y este es el motivo del test:
    //
    // Entre las 00:46 y las 06:25 de un mismo dia hay VEINTICINCO lineas de
    // "[AI ACCOUNTING] Auditoria automatica iniciada" y CERO de "Contabilidad
    // cuadrada" o "La contabilidad NO cuadra". El servicio arranco 25 veces y
    // el tick de sesenta minutos no llego a dispararse ni una; la ventana mas
    // larga entre reinicios fue de 60 minutos justos, al borde.
    //
    // O sea: la auditoria existia, estaba encendida, tenia su prueba, y no se
    // ejecuto nunca. Es la misma leccion que ya tenia escrita el barrido de
    // reservas viejas, y aca pegaba mas fuerte porque el intervalo es cuatro
    // veces mas largo.
    const { startAccountingAudit, stopAccountingAudit } =
      await import('../services/ai/aiAccountingService.js')

    const lineas = []
    const log = {
      info: (msg, meta) => lineas.push({ nivel: 'info', msg, meta }),
      warn: (msg, meta) => lineas.push({ nivel: 'warn', msg, meta }),
      error: (msg, meta) => lineas.push({ nivel: 'error', msg, meta }),
    }

    // La pasada de arranque se adelanta para no esperarla en el test.
    process.env.AI_ACCOUNTING_AUDIT_ON_START_MS = '50'

    try {
      startAccountingAudit({ logger: log })

      const arranque = lineas.find(
        l =>
          l.msg?.includes('Auditoria automatica iniciada') ||
          l.msg?.includes('Auditoría automática iniciada'),
      )
      expect(arranque).toBeDefined()
      // El anuncio dice cuando va a correr la primera, no solo cada cuanto.
      expect(arranque.meta.primeraPasadaEnSegundos).toBeGreaterThanOrEqual(0)

      await new Promise(r => setTimeout(r, 400))
    } finally {
      stopAccountingAudit()
      delete process.env.AI_ACCOUNTING_AUDIT_ON_START_MS
    }
  })

  test('apagarla cancela TAMBIEN la pasada de arranque', async () => {
    // Sin esto, stop dejaba una auditoria pendiente que se disparaba despues
    // de haber apagado el ciclo — en un test, sobre una base ya cerrada.
    const { startAccountingAudit, stopAccountingAudit } =
      await import('../services/ai/aiAccountingService.js')

    process.env.AI_ACCOUNTING_AUDIT_ON_START_MS = '150'

    const lineas = []
    const log = {
      info: msg => lineas.push(msg),
      warn: msg => lineas.push(msg),
      error: msg => lineas.push(msg),
    }

    try {
      startAccountingAudit({ logger: log })
      stopAccountingAudit()

      const antes = lineas.length

      // Esta espera NO se puede reemplazar por un sondeo: lo que se afirma es
      // que NO aparece nada, y la ausencia de un evento no se puede sondear.
      // Hay que esperar un plazo de verdad y recién ahí mirar.
      //
      // Siete veces el plazo de arranque (150 ms) en vez de dos. El riesgo
      // acá no es la intermitencia sino la INDULGENCIA: si la pasada se
      // dispara tarde en una máquina ocupada, un margen corto la deja pasar
      // y la prueba termina aprobando el bug que vino a detectar.
      await new Promise(r => setTimeout(r, 1100))

      // Pasado el plazo de arranque, no aparecio ninguna linea nueva.
      expect(lineas.length).toBe(antes)
    } finally {
      stopAccountingAudit()
      delete process.env.AI_ACCOUNTING_AUDIT_ON_START_MS
    }
  })
})

// LA DEVOLUCION TIENE QUE DEVOLVER LO QUE SE COBRO
//
// getUpfrontCostUsd llamaba a computeImageCostUsd, que resuelve el precio con
// `at = new Date()`: el precio de HOY, no el del cobro. Mientras la devolucion
// ocurre segundos despues da lo mismo, pero sweepStaleOperations barre
// operaciones colgadas mucho despues.
//
// Si el precio por imagen cambio en el medio, se devuelve de mas o de menos —
// y el libro Y el agregado guardan la reversion equivocada, coherentes entre
// si, asi que ninguna auditoria lo nota. Eso anula la garantia que el libro
// existe para dar: el precio del momento, congelado en la fila.

describe('devolución · respeta la tarifa congelada del proveedor gratuito', () => {
  const PRECIO_ORIGINAL = process.env.AI_COST_USD_PER_IMAGE_EDIT

  afterEach(() => {
    if (PRECIO_ORIGINAL === undefined) delete process.env.AI_COST_USD_PER_IMAGE_EDIT
    else process.env.AI_COST_USD_PER_IMAGE_EDIT = PRECIO_ORIGINAL
  })

  const costoGuardado = async period => {
    const u = await AiUsage.findOne({ tenantId: TENANT, period })
      .setOptions({ tenantId: TENANT })
      .lean()
    return Number(u?.estimatedCostUsd || 0)
  }

  const modeloImagen = '@cf/black-forest-labs/flux-1-schnell'

  test('una variable heredada no altera el costo reservado ni el monto reembolsado', async () => {
    const period = '2061-10'

    // Esta variable era un override de Gemini Image. Hoy se ignora: nuevas
    // imágenes usan el catálogo de Cloudflare y congelan su tarifa por unidad.
    process.env.AI_COST_USD_PER_IMAGE_EDIT = '0.04'

    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      profile: { ...PERFIL, plan: 'pro' },
      period,
      operationId: 'imagen-precio',
      provider: 'cloudflare',
      requestedModel: modeloImagen,
    })
    await asentar()

    const trasCobrar = await costoGuardado(period)
    expect(trasCobrar).toBeCloseTo(0.0006336, 10)

    // Cambiar la variable obsoleta después de la reserva no cambia el refund.
    process.env.AI_COST_USD_PER_IMAGE_EDIT = '0.05'

    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      period,
      operationId: 'imagen-precio',
      provider: 'cloudflare',
    })
    await asentar()

    expect(await costoGuardado(period)).toBeCloseTo(0, 10)
  })

  test('la fila de devolución guarda el monto original de FLUX.1 schnell', async () => {
    const period = '2061-11'

    process.env.AI_COST_USD_PER_IMAGE_EDIT = '0.04'
    await reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      profile: { ...PERFIL, plan: 'pro' },
      period,
      operationId: 'imagen-libro',
      provider: 'cloudflare',
      requestedModel: modeloImagen,
    })
    await asentar()

    process.env.AI_COST_USD_PER_IMAGE_EDIT = '0.05'
    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      period,
      operationId: 'imagen-libro',
      provider: 'cloudflare',
    })
    await asentar()

    const devolucion = await AiConsumptionLedger.findOne({
      tenantId: TENANT,
      period,
      event: 'refunded',
      metric: AI_METRICS.IMAGE_EDITS,
    }).lean()

    expect(Number(devolucion?.costUsd)).toBeCloseTo(0.0006336, 10)
    expect(devolucion?.model).toBe(modeloImagen)
    expect(devolucion?.provider).toBe('cloudflare')
  })
})

// RELLENAR EL LIBRO DESDE LAS LLAMADAS AL PROVEEDOR
//
// writeLedgerEntry escribe SIN esperar y se traga los errores que no son clave
// repetida: la contabilidad no puede ser el motivo por el que un comercio se
// quede sin IA. Pero si esa escritura falla, los contadores subieron y la fila
// no existe, y el libro —que es la fuente de verdad— queda incompleto.
//
// rebuildTenantProjection ya DETECTA el caso y se niega a corregir contadores
// con el libro incompleto. Lo que faltaba era repararlo.
//
// No hace falta una coleccion nueva: AiProviderCall se escribe CON await antes
// de tocar ningun contador y guarda todo lo necesario.

describe('relleno del libro · desde las llamadas al proveedor', () => {
  // El indice unico de AiProviderCall es (tenant, operacion, llamada) y NO
  // incluye el periodo, asi que cada caso necesita su propia operacion.
  const opDe = period => `op-perdida-${period}`

  const llamada = (period, extra = {}) =>
    AiProviderCall.create({
      tenantId: TENANT,
      operationId: opDe(period),
      callId: 'main',
      period,
      metric: AI_METRICS.AGENT_TOKENS,
      provider: 'gemini',
      actualModel: 'gemini-3.1-flash-lite',
      inputTokens: 900,
      outputTokens: 300,
      totalTokens: 1200,
      costUsd: 0.000239,
      tenantProviderCostUsd: 0.000239,
      keySource: 'platform',
      plan: 'starter',
      ...extra,
    })

  test('detecta la fila que falta y por defecto NO escribe', async () => {
    // ESTA ES LA PROPIEDAD. Sin esto el libro queda incompleto para siempre.
    const period = '2062-01'
    await llamada(period)

    const informe = await backfillLedgerFromProviderCalls({ period })

    expect(informe.checked).toBe(1)
    expect(informe.missing).toHaveLength(1)
    expect(informe.missing[0].operationId).toBe(opDe(period))
    expect(informe.applied).toBe(false)

    const filas = await AiConsumptionLedger.countDocuments({ period }).setOptions({
      tenantId: TENANT,
    })
    expect(filas).toBe(0)
  })

  test('con apply la repone con el costo congelado de la llamada', async () => {
    const period = '2062-02'
    await llamada(period)

    const informe = await backfillLedgerFromProviderCalls({ period, apply: true })

    expect(informe.written).toBe(1)

    const fila = await AiConsumptionLedger.findOne({ period })
      .setOptions({ tenantId: TENANT })
      .lean()
    expect(fila.event).toBe('consumed')
    expect(fila.operationId).toBe(opDe(period))
    expect(Number(fila.costUsd)).toBeCloseTo(0.000239, 9)
    expect(fila.amount).toBe(1200)
    expect(fila.unit).toBe('tokens')
    // Congelados en la llamada, no adivinados.
    expect(fila.keySource).toBe('platform')
    expect(fila.plan).toBe('starter')
  })

  test('reconstruye herramientas como toolCalls, no como tokens', async () => {
    const period = '2062-08'
    const operationId = 'op-tool-perdido'
    await AiProviderCall.create({
      tenantId: TENANT,
      operationId,
      callId: 'tool:tavily_search',
      period,
      metric: AI_METRICS.MARKET_TOKENS,
      provider: 'tavily',
      actualModel: null,
      totalTokens: 0,
      costUsd: 0,
      tenantProviderCostUsd: 0.04,
      keySource: 'platform',
      plan: 'starter',
      tool: 'tavily_search',
      toolFamily: 'webSearch',
      toolQuantity: 5,
      toolUnitCostUsd: 0.008,
      toolCostUsd: 0.04,
      toolPricingUnit: 'credit',
      toolSourceUrl: 'https://docs.tavily.com/documentation/api-credits',
      toolPricingFallback: false,
      pricingVersion: 'henko-ai-pricing-2026-11+testhash',
    })

    const informe = await backfillLedgerFromProviderCalls({ period, apply: true })

    expect(informe.missing).toHaveLength(1)
    expect(informe.missing[0].unit).toBe('toolCalls')
    expect(informe.missing[0].tool).toBe('tavily_search')
    expect(informe.missing[0].costUsd).toBe(0.04)
    expect(informe.written).toBe(1)

    const fila = await AiConsumptionLedger.findOne({ period })
      .setOptions({ tenantId: TENANT })
      .lean()
    expect(fila.unit).toBe('toolCalls')
    expect(fila.amount).toBe(5)
    expect(fila.costUsd).toBe(0.04)
    expect(fila.tenantProviderCostUsd).toBe(0.04)
    expect(fila.keySource).toBe('platform')
    expect(fila.tool).toBe('tavily_search')
    expect(fila.toolUnitCostUsd).toBe(0.008)
    expect(fila.toolSourceUrl).toBe('https://docs.tavily.com/documentation/api-credits')
    expect(fila.totalTokens).toBeNull()
  })

  test('reconstruye imágenes generadas como unidades y conserva su tarifa', async () => {
    const period = '2062-07'
    const operationId = 'op-image-perdida'

    await AiProviderCall.create({
      tenantId: TENANT,
      operationId,
      callId: 'main',
      period,
      metric: AI_METRICS.IMAGE_EDITS,
      provider: 'cloudflare',
      requestedModel: '@cf/black-forest-labs/flux-1-schnell',
      actualModel: '@cf/black-forest-labs/flux-1-schnell',
      usageUnit: 'units',
      unitQuantity: 2,
      unitLabel: 'image',
      unitCostUsd: 0.0006336,
      unitCostTotalUsd: 0.0012672,
      unitPricingUnit: 'image_1024_4_steps',
      unitPricingSource: 'catalog',
      unitSourceUrl: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
      unitPricingEstimated: true,
      unitPricingFallback: false,
      pricingVersion: 'henko-ai-pricing-2026-11+testhash',
      totalTokens: 0,
      costUsd: 0.0012672,
      tenantProviderCostUsd: 0.0012672,
      keySource: 'platform',
      plan: 'starter',
    })

    const informe = await backfillLedgerFromProviderCalls({ period, apply: true })

    expect(informe.missing).toHaveLength(1)
    expect(informe.missing[0].unit).toBe('units')
    expect(informe.missing[0].provider).toBe('cloudflare')
    expect(informe.missing[0].costUsd).toBe(0.0012672)
    expect(informe.written).toBe(1)

    const fila = await AiConsumptionLedger.findOne({ period })
      .setOptions({ tenantId: TENANT })
      .lean()
    expect(fila.unit).toBe('units')
    expect(fila.amount).toBe(2)
    expect(fila.totalTokens).toBeNull()
    expect(fila.costUsd).toBe(0.0012672)
    expect(fila.tenantProviderCostUsd).toBe(0.0012672)
    expect(fila.provider).toBe('cloudflare')
    expect(fila.model).toBe('@cf/black-forest-labs/flux-1-schnell')
    expect(fila.unitLabel).toBe('image')
    expect(fila.unitCostUsd).toBe(0.0006336)
    expect(fila.unitPricingSource).toBe('catalog')
    expect(fila.unitSourceUrl).toBe(
      'https://developers.cloudflare.com/workers-ai/platform/pricing/',
    )
    expect(fila.unitPricingEstimated).toBe(true)
  })

  test('no duplica lo que ya está en el libro', async () => {
    const period = '2062-03'
    await llamada(period)
    await backfillLedgerFromProviderCalls({ period, apply: true })

    const segunda = await backfillLedgerFromProviderCalls({ period, apply: true })

    expect(segunda.missing).toHaveLength(0)
    expect(
      await AiConsumptionLedger.countDocuments({ period }).setOptions({ tenantId: TENANT }),
    ).toBe(1)
  })

  test('la clave compuesta de una llamada secundaria se respeta', async () => {
    // El medidor guarda `operacion:llamada` cuando no es la principal. Si el
    // reconstructor usara solo operationId, chocaria con la fila de la
    // principal y no repondria nada — o peor, duplicaria con otra clave.
    const period = '2062-04'
    await llamada(period, { callId: 'herramienta-1' })

    await backfillLedgerFromProviderCalls({ period, apply: true })

    const fila = await AiConsumptionLedger.findOne({ period })
      .setOptions({ tenantId: TENANT })
      .lean()
    expect(fila.operationId).toBe(`${opDe(period)}:herramienta-1`)
  })

  test('no reconstruye los intentos fallidos como consumo', async () => {
    const period = '2062-10'
    await AiProviderCall.create({
      tenantId: TENANT,
      operationId: 'image-edit-rechazada',
      callId: 'image-edit-attempt:cloudflare',
      period,
      metric: AI_METRICS.IMAGE_EDITS,
      provider: 'cloudflare',
      requestedProvider: 'gemini',
      requestedModel: 'gemini-3.1-flash-image',
      actualModel: '@cf/black-forest-labs/flux-2-klein-9b',
      usageUnit: 'units',
      unitQuantity: 1,
      unitLabel: 'image',
      costUsd: 0,
      tenantProviderCostUsd: 0,
      ok: false,
      errorCode: 'IMAGE_INPUT_REJECTED:HTTP_400',
    })

    const informe = await backfillLedgerFromProviderCalls({ period, apply: true })
    const filas = await AiConsumptionLedger.countDocuments({ period }).setOptions({
      tenantId: TENANT,
    })

    expect(informe.checked).toBe(0)
    expect(informe.missing).toHaveLength(0)
    expect(informe.written).toBe(0)
    expect(filas).toBe(0)
  })

  test('sin llamadas no hace nada', async () => {
    const informe = await backfillLedgerFromProviderCalls({ period: '2062-99' })

    expect(informe.checked).toBe(0)
    expect(informe.missing).toHaveLength(0)
  })
})

// UN LIBRO INCOMPLETO NO PUEDE INFORMARSE COMO CUADRADO
//
// auditAccounting compara las proyecciones CONTRA el libro, asi que su
// respuesta se apoya en que el libro este entero. Y puede no estarlo:
// writeLedgerEntry no se espera y se traga los errores, a proposito.
//
// Sin comprobarlo, un libro al que le faltan filas puede dar "cuadra" —si lo
// que falta cae bajo la tolerancia— y eso es peor que un descuadre: es un
// veredicto tranquilizador sobre datos incompletos.

describe('ciclo de auditoría · mira si el libro está completo', () => {
  test('repone una fila faltante desde AiProviderCall y audita el estado reparado', async () => {
    const period = '2063-01'
    const operationId = `huerfana-${period}`

    // La llamada durable existe, pero el libro perdió su asiento.
    await AiProviderCall.create({
      tenantId: TENANT,
      operationId,
      callId: 'main',
      period,
      metric: AI_METRICS.AGENT_TOKENS,
      provider: 'gemini',
      actualModel: 'gemini-3.1-flash-lite',
      usageUnit: 'tokens',
      inputTokens: 8,
      outputTokens: 2,
      totalTokens: 10,
      costUsd: 0.000001,
      tenantProviderCostUsd: 0.000001,
      keySource: 'platform',
      plan: 'starter',
    })

    // Simula el orden real: AiUsage y AiPlatformUsage se incrementaron al
    // completar el consumo; el fallo asíncrono afectó solamente al asiento.
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      {
        $set: { estimatedCostUsd: 0.000001, 'counters.agentTokens': 10 },
        $setOnInsert: { tenantId: TENANT, period },
      },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })
    await AiPlatformUsage.updateOne(
      { period },
      { $set: { estimatedCostUsd: 0.000001, tokens: 10 } },
      { upsert: true },
    )

    const resultado = await conReposicion(() => runAccountingAudit({ period }))

    expect(resultado.ledgerRepaired).toBe(1)
    expect(resultado.ledgerMissing).toBe(0)
    expect(resultado.balanced).toBe(true)
    expect(
      await AiConsumptionLedger.countDocuments({ tenantId: TENANT, period, operationId }).setOptions({
        tenantId: TENANT,
      }),
    ).toBe(1)
    const plataforma = await AiPlatformUsage.findOne({ period }).lean()
    expect(plataforma.estimatedCostUsd).toBeCloseTo(0.000001, 9)
  })

  test('sin filas faltantes y con las cuentas dando, cuadra', async () => {
    // El caso normal tiene que seguir siendo silencioso, o el aviso se vuelve
    // ruido y se deja de leer.
    const period = '2063-02'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: `completa-${period}`,
      keySource: 'platform',
      costUsd: 5,
    })
    await AiPlatformUsage.updateOne({ period }, { $set: { estimatedCostUsd: 5 } }, { upsert: true })
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 5 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    const resultado = await runAccountingAudit({ period })

    expect(resultado.ledgerMissing).toBe(0)
    expect(resultado.balanced).toBe(true)
  })

  test('sin encenderla, detecta la fila faltante pero no la repone ni toca el disyuntor', async () => {
    const period = '2063-03'
    const operationId = `huerfana-${period}`

    await AiProviderCall.create({
      tenantId: TENANT,
      operationId,
      callId: 'main',
      period,
      metric: AI_METRICS.AGENT_TOKENS,
      provider: 'gemini',
      actualModel: 'gemini-3.1-flash-lite',
      usageUnit: 'tokens',
      inputTokens: 8,
      outputTokens: 2,
      totalTokens: 10,
      costUsd: 0.000001,
      tenantProviderCostUsd: 0.000001,
      keySource: 'platform',
      plan: 'starter',
    })
    await AiPlatformUsage.updateOne(
      { period },
      { $set: { estimatedCostUsd: 7, tokens: 10 } },
      { upsert: true },
    )

    const resultado = await runAccountingAudit({ period })

    expect(resultado.autoRepairEnabled).toBe(false)
    expect(resultado.ledgerMissing).toBe(1)
    expect(resultado.ledgerRepaired).toBe(0)
    expect(resultado.balanced).toBe(false)
    expect(
      await AiConsumptionLedger.countDocuments({
        tenantId: TENANT,
        period,
        operationId,
      }).setOptions({
        tenantId: TENANT,
      }),
    ).toBe(0)
    expect((await AiPlatformUsage.findOne({ period }).lean()).estimatedCostUsd).toBe(7)
  })

  test('un problema que sigue igual se avisa una vez, y otra si vuelve después de resolverse', async () => {
    // La auditoría corre cada hora y en cada arranque: sin esto, el mismo
    // descuadre mandaba un correo en cada pasada.
    const period = '2063-04'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: `aviso-${period}`,
      keySource: 'platform',
      costUsd: 5,
    })
    const contadores = async costUsd => {
      await AiPlatformUsage.updateOne(
        { period },
        { $set: { estimatedCostUsd: costUsd } },
        { upsert: true },
      )
      await AiUsage.updateOne(
        { tenantId: TENANT, period },
        { $set: { estimatedCostUsd: costUsd }, $setOnInsert: { tenantId: TENANT, period } },
        { upsert: true },
      ).setOptions({ tenantId: TENANT })
    }

    // El correo se simula: así el test no depende de un proveedor ni manda nada.
    const enviados = []
    const notify = async aviso => {
      enviados.push(aviso)
      return { sent: true, delivered: 1, attempted: 1 }
    }
    const auditar = () => runAccountingAudit({ period, notify })

    await contadores(2)
    expect((await auditar()).accountingAlert).toBe('new')

    // La diferencia crece, pero es el mismo problema: no se vuelve a avisar.
    await contadores(1)
    expect((await auditar()).accountingAlert).toBe('repeated')
    expect(enviados).toHaveLength(1)

    await contadores(5)
    expect((await auditar()).balanced).toBe(true)
    expect((await AiPlatformUsage.findOne({ period }).lean()).accountingAlertKey).toBeNull()

    await contadores(2)
    expect((await auditar()).accountingAlert).toBe('new')
    expect(enviados).toHaveLength(2)
  })

  test('un aviso que no salió queda pendiente hasta que haya a quién mandarlo', async () => {
    // Si la marca quedaba puesta sin destinatarios, cargar PLATFORM_OWNER_EMAILS
    // después no mandaba nada mientras el problema siguiera igual.
    const period = '2063-05'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 1,
      unit: 'tokens',
      operationId: `pendiente-${period}`,
      keySource: 'platform',
      costUsd: 5,
    })
    await AiPlatformUsage.create({ period, estimatedCostUsd: 2 })
    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 2 }, $setOnInsert: { tenantId: TENANT, period } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    let respuesta = { sent: false, reason: 'no_recipients' }
    const notify = async () => respuesta

    expect((await runAccountingAudit({ period, notify })).accountingAlert).toBe('unsent')
    expect((await AiPlatformUsage.findOne({ period }).lean()).accountingAlertKey).toBeNull()
    expect((await runAccountingAudit({ period, notify })).accountingAlert).toBe('unsent')

    respuesta = { sent: true, delivered: 1, attempted: 1 }
    expect((await runAccountingAudit({ period, notify })).accountingAlert).toBe('new')
    expect((await runAccountingAudit({ period, notify })).accountingAlert).toBe('repeated')
  })
})

// ─── LO QUE PAGÓ Henkart NO ES LO MISMO QUE «NO ES BYOK» ──────────────────────

describe('reconciliación · las herramientas las paga la plataforma', () => {
  const OTRO = '64b7f0000000000000000002'

  test('una herramienta de un comercio BYOK cuenta como gasto de plataforma', async () => {
    // EL CASO DESTRUCTIVO QUE CERRABA.
    //
    // «Con key propia el comercio le paga a Google, pero la herramienta la
    // paga Henkart igual: la clave de Tavily es de la plataforma» — eso está
    // escrito en recordToolSpend, y por eso esa función incrementa
    // AiPlatformUsage aunque el comercio sea BYOK.
    //
    // Pero la fila del libro lleva el keySource del COMERCIO. Filtrando por
    // `keySource != 'tenant'` quedaba afuera, así que reconstruir el contador
    // BORRABA plata que Henkart pagó de verdad — y la auditoría posterior daba
    // el número rebajado por bueno.
    const period = '2061-12'

    await AiConsumptionLedger.create([
      // Tokens con key propia: esto NO lo paga Henkart.
      {
        tenantId: TENANT,
        period,
        event: 'consumed',
        metric: AI_METRICS.AGENT_TOKENS,
        amount: 1000,
        unit: 'tokens',
        operationId: 'byok-tokens',
        keySource: 'tenant',
        costUsd: 5,
      },
      // La herramienta del MISMO comercio: la clave de Tavily es nuestra.
      {
        tenantId: TENANT,
        period,
        event: 'consumed',
        metric: AI_METRICS.MARKET_TOKENS,
        amount: 2,
        unit: 'toolCalls',
        operationId: 'byok-tool',
        keySource: 'tenant',
        costUsd: 0.16,
      },
    ])

    const informe = await rebuildPlatformProjection({ period })

    // Los 5 de tokens quedan afuera; los 0,16 de la herramienta, adentro.
    expect(informe.cost.ledger).toBeCloseTo(0.16, 6)

    // Y la auditoría tiene que contar lo mismo: si las dos definiciones
    // discreparan, el descuadre sería permanente y sin síntoma.
    const auditoria = await auditAccounting(period)

    expect(auditoria.cost.ledgerSinByok).toBeCloseTo(0.16, 6)
    expect(auditoria.cost.byok).toBeCloseTo(5, 6)
  })

  test('el barrido del libro distingue comercios con la misma clave', async () => {
    // aiOperationModel lo dice: «dos comercios pueden derivar la misma clave
    // de sus propios datos —el id de un job, el hash de una imagen— sin tener
    // nada que ver entre sí». La verificación usaba un conjunto plano de
    // operationId sin comercio, así que la fila faltante de uno quedaba tapada
    // por la fila presente del otro — y el guard de «el libro está completo»
    // decía que sí sobre un libro al que le faltaba plata.
    const period = '2061-02'

    await AiProviderCall.create({
      tenantId: TENANT,
      period,
      operationId: 'clave-compartida',
      callId: 'llamada-1',
      metric: AI_METRICS.AGENT_TOKENS,
      totalTokens: 100,
      costUsd: 1,
    })

    // La MISMA clave compuesta, pero la fila es del OTRO comercio: la de
    // TENANT se perdió. Antes esto se daba por presente.
    await AiConsumptionLedger.create({
      tenantId: OTRO,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 100,
      unit: 'tokens',
      operationId: 'clave-compartida:llamada-1',
      keySource: 'platform',
      costUsd: 1,
    })

    const informe = await backfillLedgerFromProviderCalls({ period })

    expect(informe.missing).toHaveLength(1)
    expect(informe.missing[0]).toMatchObject({
      tenantId: TENANT,
      operationId: 'clave-compartida:llamada-1',
    })
  })
})

describe('auditoría · el gasto de un comercio dado de baja', () => {
  const BORRADO = '64b7f0000000000000000003'

  test('no se reporta como descuadre: se informa aparte', async () => {
    // EL FALSO DESCUADRE PERMANENTE, MEDIDO EN PRODUCCIÓN.
    //
    // Dar de baja un comercio borra su AiUsage pero NO sus filas del libro —
    // deliberado, porque esa plata Henkart ya la pagó. Pero la comparación
    // `ledger vs tenantUsage` daba por sentado que todo comercio del libro
    // tiene contador, así que desde la primera baja reportaba una diferencia
    // IMPOSIBLE DE CERRAR: no hay contador que reparar.
    //
    // El 15/10/2026 sobre 2026-10 eran USD 0,004776 en 2 filas de un comercio
    // borrado, avisando cada hora, y cada baja futura habría sumado otra.
    const period = '2062-05'

    await AiConsumptionLedger.create([
      {
        tenantId: TENANT,
        period,
        event: 'consumed',
        metric: AI_METRICS.AGENT_TOKENS,
        amount: 1000,
        unit: 'tokens',
        operationId: 'vivo',
        keySource: 'platform',
        costUsd: 1,
      },
      // Del comercio borrado: queda la fila, no queda el contador.
      {
        tenantId: BORRADO,
        period,
        event: 'consumed',
        metric: AI_METRICS.AGENT_TOKENS,
        amount: 50,
        unit: 'tokens',
        operationId: 'del-borrado',
        keySource: 'platform',
        costUsd: 0.004776,
      },
    ])

    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 1 } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    await AiPlatformUsage.updateOne(
      { period },
      // El contador de plataforma SÍ tiene el gasto del borrado: se contó
      // cuando ocurrió, y la baja no lo revierte.
      { $set: { estimatedCostUsd: 1.004776, tokens: 1050 } },
      { upsert: true },
    )

    const auditoria = await auditAccounting(period)

    expect(auditoria.cost.orphanUsd).toBeCloseTo(0.004776, 6)
    // Y con el huérfano contado aparte, las cuentas CIERRAN.
    expect(auditoria.findings).toEqual([])
    expect(auditoria.balanced).toBe(true)
  })

  test('un comercio VIVO sin contador NO se exime: es una escritura perdida', async () => {
    // CAMBIAR UN FALSO POSITIVO POR UN FALSO NEGATIVO HABRÍA SIDO PEOR.
    //
    // «Sin contador» tiene dos causas opuestas. recordAiConsumption envuelve
    // el update de AiUsage en un try/catch que sólo loguea y escribe el libro
    // igual, así que un comercio ACTIVO puede quedarse sin contador — y eso
    // se repara. Si se eximiera por el solo hecho de faltar, la auditoría
    // devolvería `balanced: true` sobre un contador que se puede arreglar.
    //
    // (Y dar de baja tampoco borra el contador: deleteTenant sólo mueve
    // `status`. El huérfano real es el que ya no tiene documento.)
    const period = '2062-06'
    const VIVO = new mongoose.Types.ObjectId()

    await Tenant.collection.insertOne({
      _id: VIVO,
      name: 'Sigue Operando',
      status: 'active',
      domains: [],
    })

    await AiConsumptionLedger.create({
      tenantId: VIVO,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 100,
      unit: 'tokens',
      operationId: 'del-vivo',
      keySource: 'platform',
      costUsd: 2,
    })

    const auditoria = await auditAccounting(period)

    // No cuenta como huérfano...
    expect(auditoria.cost.orphanUsd).toBe(0)
    // ...se lo nombra para poder repararlo...
    expect(auditoria.cost.missingCounterTenants).toEqual([String(VIVO)])
    // ...y la diferencia se reporta en vez de taparse.
    expect(auditoria.balanced).toBe(false)

    await Tenant.collection.deleteOne({ _id: VIVO })
  })
})

// ─── CONSUMO CONCURRENTE: NO CORREGIR A CIEGAS ──────────────────────────────
//
// POR QUÉ EL CONTRATO ES «NO ESCRIBE», Y NO «ESCRIBE BIEN»
//
// La corrección se calcula con DOS lecturas independientes —el contador y el
// libro— y el consumo normal escribe en los dos lados sin atomicidad entre
// ellos. Según cómo se intercalen, el mismo arreglo puede quedarse corto o
// contar de más:
//
//   $set de la foto     pisa el incremento concurrente     → se pierde plata
//   $inc del desvío     si la fila del libro llegó antes
//                       que la lectura del contador        → se cuenta dos veces
//
// No hay orden de lecturas que salve los dos casos. Así que la escritura va
// CONDICIONADA a que el contador siga igual que cuando se lo leyó: si cambió,
// no se escribe y se avisa. Mejor no corregir y decirlo que corregir mal en
// silencio — y como el desvío se vuelve a medir en cada corrida, repetirla
// con el sistema quieto la resuelve.

describe('reconciliación · corregir sin pisar el consumo concurrente', () => {
  test('el contador de un comercio no se corrige si cambió en el medio', async () => {
    const period = '2061-04'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 100,
      unit: 'tokens',
      operationId: 'base-comercio',
      keySource: 'platform',
      costUsd: 1,
    })

    await AiUsage.updateOne(
      { tenantId: TENANT, period },
      { $set: { estimatedCostUsd: 0, 'counters.agentTokens': 0 } },
      { upsert: true },
    ).setOptions({ tenantId: TENANT })

    const aggregateOriginal = AiConsumptionLedger.aggregate.bind(AiConsumptionLedger)
    let inyectado = false

    AiConsumptionLedger.aggregate = function (...args) {
      const consulta = aggregateOriginal(...args)
      const thenOriginal = consulta.then.bind(consulta)

      consulta.then = (resolve, reject) =>
        thenOriginal(async filas => {
          if (!inyectado) {
            inyectado = true
            await AiUsage.updateOne(
              { tenantId: TENANT, period },
              { $inc: { estimatedCostUsd: 0.5, 'counters.agentTokens': 50 } },
            ).setOptions({ tenantId: TENANT })
          }

          return resolve(filas)
        }, reject)

      return consulta
    }

    let informe

    try {
      informe = await rebuildTenantProjection({ tenantId: TENANT, period, apply: true })
    } finally {
      AiConsumptionLedger.aggregate = aggregateOriginal
    }

    const contador = await AiUsage.findOne({ tenantId: TENANT, period })
      .setOptions({ tenantId: TENANT })
      .lean()

    expect(inyectado).toBe(true)
    expect(informe.raced).toBe(true)
    expect(informe.applied).toBe(false)

    // Lo concurrente quedó intacto: no se pisó ni se duplicó. Son contadores
    // de CUOTA, así que cualquiera de los dos errores le cambia el cupo al
    // comercio.
    expect(contador.estimatedCostUsd).toBeCloseTo(0.5, 6)
    expect(contador.counters.agentTokens).toBe(50)
  })

  test('el contador de plataforma no se corrige si cambió en el medio', async () => {
    // LA CARRERA, INYECTADA A PROPÓSITO.
    //
    // Se envuelve el aggregate para que una operación incremente el contador
    // justo entre las dos lecturas. Sin inyectarla, cualquier implementación
    // —$set, $inc o condicional— da el mismo resultado y el test no probaría
    // nada.
    const period = '2061-03'

    await AiConsumptionLedger.create({
      tenantId: TENANT,
      period,
      event: 'consumed',
      metric: AI_METRICS.AGENT_TOKENS,
      amount: 100,
      unit: 'tokens',
      operationId: 'base',
      keySource: 'platform',
      costUsd: 1,
    })

    await AiPlatformUsage.updateOne(
      { period },
      { $set: { tokens: 0, estimatedCostUsd: 0 } },
      { upsert: true },
    )

    const aggregateOriginal = AiConsumptionLedger.aggregate.bind(AiConsumptionLedger)
    let inyectado = false

    AiConsumptionLedger.aggregate = function (...args) {
      const consulta = aggregateOriginal(...args)
      const thenOriginal = consulta.then.bind(consulta)

      consulta.then = (resolve, reject) =>
        thenOriginal(async filas => {
          // Una sola vez: la operación concurrente que llega en el hueco.
          if (!inyectado) {
            inyectado = true
            await AiPlatformUsage.updateOne(
              { period },
              { $inc: { tokens: 50, estimatedCostUsd: 0.5 } },
            )
          }

          return resolve(filas)
        }, reject)

      return consulta
    }

    let informe

    try {
      informe = await rebuildPlatformProjection({ period, apply: true })
    } finally {
      AiConsumptionLedger.aggregate = aggregateOriginal
    }

    const contador = await AiPlatformUsage.findOne({ period }).lean()

    expect(inyectado).toBe(true)
    expect(informe.raced).toBe(true)
    expect(informe.applied).toBe(false)

    // Queda lo que dejó la operación concurrente, sin pisar ni duplicar. Con
    // `$set` habría quedado en 1 (perdida) y con un `$inc` a ciegas en 2
    // (contada dos veces).
    expect(contador.estimatedCostUsd).toBeCloseTo(0.5, 6)
    expect(contador.tokens).toBe(50)
  })
})

// ─── LA RESERVA ASIENTA POR INTENTO ─────────────────────────────────────────
//
// La reserva de una imagen asienta `operación:attempt:<id>` y la llamada al proveedor
// queda con `operación`. El detector comparaba la clave exacta y daba toda imagen por
// faltante: en producción avisó 8 filas que estaban. Reponerlas con apply duplicaba el
// gasto de imágenes en el libro.

const { recordImageProviderCall } = await import('../services/ai/aiBudgetService.js')

describe('relleno del libro · claves por intento', () => {
  const imagen = ({ period, provider = 'cloudflare', operationId, requestedModel = null }) =>
    reserveAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      profile: PERFIL,
      period,
      provider,
      requestedModel,
      operationId,
      forcePlatformBilling: true,
    })

  const consumos = period =>
    AiConsumptionLedger.countDocuments({ period, event: 'consumed' }).setOptions({
      tenantId: TENANT,
    })

  test('una imagen asentada por su reserva no figura como faltante', async () => {
    const period = '2064-01'
    const reserva = await imagen({ period })
    await recordImageProviderCall({
      tenantId: TENANT,
      operationId: reserva.operationId,
      provider: 'cloudflare',
      requestedProvider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-1-schnell',
    })
    await asentar()

    const informe = await backfillLedgerFromProviderCalls({ period, apply: true })

    expect(informe.checked).toBe(1)
    expect(informe.missing).toEqual([])
    expect(informe.written).toBe(0)
    expect(await consumos(period)).toBe(1)
  })

  test('el cambio de proveedor tampoco: el caso de producción', async () => {
    const period = '2064-02'
    const primera = await imagen({
      period,
      provider: 'gemini',
      requestedModel: 'gemini-3.1-flash-image',
    })
    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      operationId: primera.operationId,
      period,
      provider: 'gemini',
    })

    const actual = `${primera.operationId}:cloudflare`
    await imagen({
      period,
      operationId: actual,
      requestedModel: '@cf/black-forest-labs/flux-2-klein-9b',
    })
    await recordImageProviderCall({
      tenantId: TENANT,
      operationId: actual,
      provider: 'cloudflare',
      requestedProvider: 'gemini',
      model: '@cf/black-forest-labs/flux-2-klein-9b',
    })
    await asentar()

    const informe = await backfillLedgerFromProviderCalls({ period, apply: true })

    expect(informe.missing).toEqual([])
    expect(informe.written).toBe(0)
  })

  test('un intento devuelto no tapa la fila que de verdad falta', async () => {
    const period = '2064-03'
    const reserva = await imagen({ period })
    await refundAiBudget({
      tenantId: TENANT,
      metric: AI_METRICS.IMAGE_EDITS,
      operationId: reserva.operationId,
      period,
      provider: 'cloudflare',
    })
    await asentar()

    // La llamada existe y su asiento no: el del único intento quedó devuelto.
    await AiProviderCall.create({
      tenantId: TENANT,
      operationId: reserva.operationId,
      callId: 'main',
      period,
      metric: AI_METRICS.IMAGE_EDITS,
      provider: 'cloudflare',
      usageUnit: 'units',
      unitQuantity: 1,
      unitCostTotalUsd: 0.0006336,
      costUsd: 0.0006336,
      keySource: 'platform',
      plan: 'starter',
    })

    const informe = await backfillLedgerFromProviderCalls({ period })

    expect(informe.missing.map(m => m.operationId)).toEqual([reserva.operationId])
  })
})
