// 📁 src/services/ai/aiBudgetService.js
//
// Medidor único de consumo de IA. Reemplaza a aiUsageService (que solo medía
// análisis de imagen) y a la cuota que vivía suelta dentro del cerebro del
// agente con los defaults del schema.
//
// Reglas del medidor:
//
//  - Reservar ANTES de gastar. Si reserve devuelve allowed:false no se llama
//    al proveedor. Devolver la reserva (refund) si el proveedor falló, porque
//    esa falla no es del comercio.
//  - La reserva es atómica: un findOneAndUpdate con el tope dentro del filtro,
//    para que dos requests concurrentes del mismo tenant no puedan pasarse.
//  - Los tokens no se pueden reservar (recién se conocen después de la
//    respuesta): se registran a posteriori y actúan como guarda del mensaje
//    siguiente. Es el mismo criterio que ya usaba el agente.
//  - Si el tenant trae su propia key, no se cobra contra ningún tope de la
//    plataforma, pero se registra igual para poder dimensionar su plan.

import { pasadaProgramada, TRABAJO } from '../../utils/candadoDeTrabajos.js'
import { randomUUID } from 'node:crypto'
import mongoose from 'mongoose'

import AiUsage from '../../models/aiUsageModel.js'
import AiAgent from '../../models/aiAgentModel.js'
import AiPlatformUsage from '../../models/aiPlatformUsageModel.js'
import logger from '../../../config/logger.js'
import { cacheGet, cacheSet, cacheDel } from '../../utils/cache.js'
import {
  AI_METRICS,
  AI_METRIC_LABELS,
  AI_METRIC_LIST,
  UNLIMITED,
  getPlanLimit,
  getPlatformMonthlyTokenBudget,
  getPlatformMonthlyUsdBudget,
  isPlatformAiDisabled,
  getEstimatedCostUsd,
  getSharedKeyTenantCap,
  getSharedKeyTenantUsdCap,
  getTenantPlanFraction,
  isIncludedPlanExhausted,
  applyPeriodAllowanceToCredits,
  applyPeriodAllowanceToUsdCap,
  getPreChargeSpend,
  PERIOD_ALLOWANCE,
  getPlanCredits,
  TOKENS_PER_MESSAGE,
  getCreditCost,
  computeCreditsUsed,
  EXTRA_CREDITS_COUNTER,
  getExtraCredits,
  AI_CREDIT_COSTS,
  getSubscriptionState,
  getUsdToArsQuote,
  normalizeMetric,
  normalizePlan,
  DEGRADATION,
  DEFERRABLE_METRICS,
  degradationLevelFor,
} from './aiPlanPolicy.js'
import { KEY_SOURCE, loadTenantAiProfile,
  invalidateTenantAiProfile,
} from './aiCredentialsService.js'
import {
  computeCostUsd,
  computeToolCostUsd,
  getImagePrice,
  DEFAULT_IMAGE_PROVIDER,
  PRICING_VERSION,
  normalizeModelName,
} from './aiModelPricing.js'
import { getPeriodSpendByMetric, getTenantConsumptionBreakdown } from './aiSpendReportService.js'
import { getCurrentPeriod } from './aiPeriod.js'
import { notifyBudgetPressure, EMAIL_THRESHOLD } from './aiBudgetNotifier.js'
import AiConsumptionLedger, { LEDGER_EVENT } from '../../models/aiConsumptionLedgerModel.js'
import { escapeRegex } from '../../utils/escapeRegex.js'
import AiProviderCall, { CALL_ID } from '../../models/aiProviderCallModel.js'
import AiRateWindow, { RATE_WINDOW, windowStartFor } from '../../models/aiRateWindowModel.js'
// El freno de velocidad se configura por el mismo mecanismo que los techos:
// override en base, con motivo e historial, y la variable de entorno como
// respaldo.
import { getPlatformAiOverride, getTenantAiPolicy } from './platformAiSettingService.js'
// El escalón de servicio se escribe donde lo lee la selección de modelo. La
// dirección de la dependencia es esta y no la inversa: geminiModels lo usan la
// visión, el agente y las imágenes, y hacerlo depender del medidor cerraría un
// ciclo.
import { setEconomyMode, getEconomyMode, resolveTextModel } from './geminiModels.js'
import { PLATFORM_AI_SETTINGS } from '../../models/platformAiSettingModel.js'
import AiOperation, {
  AI_FEATURES,
  AI_OPERATION_STATUS,
  AI_PROVIDERS,
  HOLDS_QUOTA,
} from '../../models/aiOperationModel.js'

// Se reexportan para que quien mide consumo tenga un único import: el medidor
// es la puerta de entrada, la política es un detalle de implementación suyo.
export { AI_METRICS, AI_METRIC_LABELS, UNLIMITED }
// Mismo criterio: quien mide consumo declara de dónde viene con un solo
// import, sin tener que conocer el modelo por dentro.
export { AI_FEATURES, AI_PROVIDERS, AI_OPERATION_STATUS, CALL_ID }

const clean = value => String(value || '').trim()

const BREAKER_CACHE_KEY = 'ai:platform:breaker'
const BREAKER_CACHE_TTL_SEC = 30

/**
 * Las métricas que se miden en tokens y por lo tanto cuestan plata.
 *
 * Antes esto era una comparación contra AGENT_TOKENS solamente, y MARKET_TOKENS
 * quedaba afuera: el consumo de los análisis de mercado no sumaba costo ni
 * llegaba a registerPlatformConsumption, o sea que era invisible para el
 * disyuntor de plataforma — el único techo duro de gasto no veía esa vía
 * entera. Como conjunto, agregar una métrica de tokens nueva no vuelve a
 * requerir acordarse de este lugar.
 */
const TOKEN_METRICS = new Set([AI_METRICS.AGENT_TOKENS, AI_METRICS.MARKET_TOKENS])

/**
 * Último recurso cuando el llamador no informa qué modelo usó.
 *
 * Es un supuesto, no una verdad, y por eso conviene que casi nunca se use: el
 * que corrió la llamada es el único que sabe si hubo respaldo, y la cadena de
 * respaldo cruza tarifas que difieren hasta 5x (3.6-flash 0,75/3,75 contra
 * 3.1-flash-lite 0,25/1,50). Un costo calculado con el modelo equivocado no se
 * nota en ningún lado: sale un número plausible. Hoy visión y el agente pasan
 * el modelo real; esto queda para lo que no lo haga.
 *
 * Se lee en cada llamada, no una vez al arrancar, por la misma razón que el
 * resto de la política (getPlatformMonthlyTokenBudget, getPlanLimit): un valor
 * congelado en el import no se puede corregir ni testear sin recargar el
 * módulo, y es una asimetría que sorprende al que lee el archivo.
 *
 * El orden de precedencia replica el de aiVisionService::MODEL_NAME.
 */
/**
 * Último recurso cuando el llamador NO informa con qué modelo gastó.
 *
 * NO ES EL CAMINO NORMAL, y no debe serlo: en producción, de 122 filas de
 * costo por tokens, CERO llegaron por acá. Los siete llamadores pasan el
 * modelo real que devolvió el proveedor.
 *
 * Si alguna vez se usa, el número que sale es un supuesto: la cadena de
 * respaldo entrega modelos que difieren hasta 3x en tarifa, así que adivinar
 * cuál respondió es adivinar cuánto costó. Por eso quien lo use queda MARCADO
 * con pricingFallback y logueado — un costo supuesto que se ve igual que uno
 * medido es peor que no tenerlo.
 *
 * El orden cambió: antes preguntaba primero por el modelo de IMÁGENES
 * (gemini-3.8-flash, 0,75/3,75) para costear TOKENS, cuando el de texto
 * configurado es gemini-3.1-flash-lite (0,25/1,50). Un llamador que se
 * olvidara del modelo pagaba 3x por un error de precedencia, no por una
 * decisión.
 */
// El mismo modelo de texto que usan los servicios (resolveTextModel): costear
// con uno y llamar con otro es exactamente el error que esto vino a evitar.
const getDefaultPricingModel = () => normalizeModelName(resolveTextModel())

/**
 * Resuelve con qué modelo costear, y si hubo que adivinarlo.
 *
 * @returns {{model: string, pricingFallback: boolean}}
 */
/**
 * Avisa cuando el proveedor cobró más tokens de los que desglosó.
 *
 * computeCostUsd ya los cobra —del lado caro, que es el correcto— pero un
 * remanente sostenido significa que hay una clave nueva en la respuesta que
 * nadie está leyendo por su nombre. Así apareció thoughtsTokenCount: 40 filas
 * de producción con total > entrada + salida, 23.836 tokens y el 21,2% del
 * costo. La próxima vez, esto lo dice el mismo día.
 *
 * No se guarda como columna a propósito: si todo anda bien es cero para
 * siempre, y una columna que siempre vale cero deja de mirarse.
 */
const avisarResidual = (breakdown, { tenantId, metric, model }) => {
  if (!breakdown?.residualTokens) return

  logger.warn('[AI PRICING] El proveedor cobró tokens que no desglosó', {
    tenantId: tenantId ? String(tenantId) : null,
    metric,
    model,
    residualTokens: breakdown.residualTokens,
    detalle: 'se cobraron como salida; revisar si usageMetadata trae una clave nueva',
  })
}

/**
 * Avisa cuando un costo NO se midio, sino que se repartio.
 *
 * Estimar era silencioso: la fila quedaba marcada con costEstimated y nadie la
 * miraba. En produccion dejo cuatro filas repartidas 80/20 —dos del agente,
 * dos de mercado— y hubo que salir a buscarlas con una consulta para
 * enterarse.
 *
 * Va con feature, modelo y operacion porque son las tres cosas que hacen falta
 * para ir a ver POR QUE ese llamador no informo el desglose. Y va en warn: no
 * es un error —el costo se cobra igual— pero tampoco es normal. Desde que
 * readUsage distingue un cero medido de una ausencia, no queda caso conocido
 * que llegue aca; si aparece uno, es una clave nueva del proveedor o un
 * llamador nuevo mal cableado.
 */
const avisarEstimacion = (breakdown, { tenantId, metric, model, operationId }) => {
  if (!breakdown?.estimated) return

  logger.warn('[AI PRICING] Costo REPARTIDO, no medido', {
    tenantId: tenantId ? String(tenantId) : null,
    metric,
    model,
    operationId,
    ratioEntrada: breakdown.assumedRatio?.ratio ?? null,
    ratioOrigen: breakdown.assumedRatio?.source ?? null,
    inputTokens: breakdown.inputTokens,
    outputTokens: breakdown.outputTokens,
    detalle: 'el proveedor no desgloso entrada y salida; el reparto es un supuesto',
  })
}

const resolvePricingModel = (model, { tenantId, metric } = {}) => {
  const informado = normalizeModelName(model)
  if (informado) return { model: informado, pricingFallback: false }

  const inferido = getDefaultPricingModel()

  logger.warn('[AI PRICING] Costo calculado con un modelo INFERIDO', {
    tenantId: tenantId ? String(tenantId) : null,
    metric,
    inferido,
    detalle: 'el llamador no informó con qué modelo gastó; el costo es un supuesto',
  })

  return { model: inferido, pricingFallback: true }
}

/**
 * Escribe una fila del ledger. Nunca lanza.
 *
 * El ledger registra lo que YA pasó, así que un fallo suyo no puede tumbar una
 * operación de IA que salió bien. Se loguea con nivel error y no warn: un libro
 * contable que falla en silencio es peor que no tenerlo, porque igual se confía
 * en él para decir cuánto se gastó.
 */
/**
 * Abre la operación, y de paso decide si esto es un reintento.
 *
 * ES EL CANDADO DEL COBRO. Se escribe ANTES de tocar cualquier contador: si el
 * insert entra, la operación es nueva y el cobro procede; si choca contra el
 * índice único, ese cobro ya ocurrió y hay que saltearlo entero.
 *
 * Medido contra una base real antes de esto, llamando dos veces con la misma
 * clave: el ledger guardaba UNA fila —su índice ya funcionaba— y
 * `counters.agentMessages` marcaba 2, `AiPlatformUsage.tokens` marcaba 3000
 * sobre 1500 reales. El `$inc` corría primero y la escritura del ledger ni
 * siquiera se esperaba, así que el duplicado se detectaba tarde.
 *
 * @returns {Promise<{fresh: boolean, operation: Object|null}>}
 *   fresh:false significa "esto ya se cobró". El llamador NO debe incrementar.
 */
const openOperation = async ({
  tenantId,
  operationId,
  period,
  metric,
  amount,
  feature = null,
  provider = null,
  requestedModel = null,
  reservedCostUsd = 0,
  reservedTenantCostUsd = 0,
  extraCredits = 0,
  status = AI_OPERATION_STATUS.RUNNING,
}) => {
  try {
    const operation = await AiOperation.create({
      tenantId,
      operationId,
      period,
      metric,
      amount,
      feature,
      provider,
      requestedModel,
      reservedCostUsd,
      reservedTenantCostUsd,
      extraCredits,
      attemptId: randomUUID(),
      status,
      startedAt: new Date(),
    })

    return { fresh: true, operation }
  } catch (error) {
    if (error?.code === 11000) {
      // La clave ya existe. Lo que decide qué hacer es EN QUÉ ESTADO quedó:
      //
      //   running / completed → hay cupo reservado a su nombre. Volver a
      //                         cobrarlo es el bug que esto vino a cerrar.
      //   pending / failed / refunded → no hay nada cobrado. Es el caso normal
      //                         de "el proveedor se cayó, probá de nuevo", y
      //                         el reintento tiene que poder reservar.
      //
      // La transición se hace en UNA sola operación con el estado en el
      // filtro: leer y después escribir sería la misma carrera que todo esto
      // intenta cerrar, un nivel más arriba.
      const reabierta = await AiOperation.findOneAndUpdate(
        { tenantId, operationId, status: { $nin: HOLDS_QUOTA } },
        {
          $set: {
            status,
            startedAt: new Date(),
            failedAt: null,
            failureReason: null,
            period,
            reservedCostUsd,
            reservedTenantCostUsd,
            extraCredits,
            attemptId: randomUUID(),
            ...(requestedModel ? { requestedModel } : {}),
          },
        },
        { returnDocument: 'after' },
      )
        .setOptions({ tenantId })
        .lean()

      if (reabierta) {
        logger.info('[AI OPERATION] Reintento de una operación sin cupo retenido', {
          tenantId: String(tenantId),
          operationId,
          metric,
        })

        return { fresh: true, operation: reabierta }
      }

      logger.info('[AI OPERATION] Reintento detectado, no se cobra de nuevo', {
        tenantId: String(tenantId),
        operationId,
        metric,
      })

      const operation = await AiOperation.findOne({ tenantId, operationId })
        .setOptions({ tenantId })
        .lean()

      // Un duplicate key sin documento visible es una inconsistencia, no un
      // replay válido. No se permite continuar sin poder identificar la reserva.
      if (!operation) {
        const inconsistency = new Error(
          'La operación existe según el índice único pero no pudo recuperarse',
        )
        inconsistency.code = 'AI_OPERATION_RECOVERY_FAILED'
        throw inconsistency
      }

      return { fresh: false, operation }
    }

    // No se puede abrir una operación y continuar como si el candado existiera:
    // eso deja una reserva financiera sin propietario recuperable y habilita
    // cobros duplicados. El caller revierte las reservas previas y propaga el
    // error para que el request falle de forma visible.
    logger.error('[AI OPERATION] No se pudo abrir la operación; se aborta la reserva', {
      tenantId: String(tenantId),
      operationId,
      metric,
      error: error.message,
    })
    throw error
  }
}

/**
 * Reclama el consumo de UNA LLAMADA. Devuelve false si ya estaba reclamado.
 *
 * La unidad no es la operación: es la llamada dentro de la operación. Una
 * operación puede hacer varias legítimamente —el agente contesta y repara, el
 * análisis de mercado busca y estructura— y cada una se paga.
 *
 * La versión anterior reclamaba por operación y marcaba 'completed' con la
 * PRIMERA llamada que registrara consumo. Con dos llamadas reales, la segunda
 * se habría descartado como reintento y su costo habría desaparecido de la
 * contabilidad. Eso no se notaba porque aiAgentBrainService le inventaba a la
 * reparación una operación falsa —`${operationId}:repair`— que esquivaba el
 * problema contando dos operaciones donde hay una.
 *
 * El insert de AiProviderCall ES el candado: su índice único (tenant,
 * operación, llamada) impone la unicidad en la base, no una comprobación
 * previa en el código.
 *
 * Sin operationId no hay nada que reclamar y se deja pasar: cerrar el paso
 * sería dejar de registrar consumo real de los llamadores que todavía no
 * informan clave, que es peor que el problema.
 */
const claimConsumption = async ({
  tenantId,
  operationId,
  callId = CALL_ID.MAIN,
  period,
  metric,
  amount = 0,
  provider = null,
  requestedProvider = null,
  requestedModel = null,
  actualModel = null,
  breakdown = null,
  // Lo que el proveedor midió y no entra en el precio, pero explica la fila.
  usage = null,
  // El desglose de una llamada a herramienta, cuando la fila es de eso.
  toolBreakdown = null,
  unitBreakdown = null,
  costUsd = 0,
  // Lo que le cobró el proveedor a la key que se usó, sea de quien sea. Con
  // key de plataforma coincide con costUsd; con key del comercio, costUsd es
  // cero y esto no.
  tenantProviderCostUsd = null,
  ok = true,
  pricingFallback = false,
  // Congelados para que esta fila alcance para reconstruir la del libro si
  // aquella no llega a escribirse. Ver el modelo.
  keySource = null,
  plan = null,
}) => {
  if (!operationId || !tenantId) return true

  try {
    await AiProviderCall.create({
      tenantId,
      operationId,
      callId,
      period,
      metric,
      requestedProvider: requestedProvider || provider,
      provider,
      requestedModel,
      actualModel,
      inputTokens: breakdown?.inputTokens ?? null,
      outputTokens: breakdown?.outputTokens ?? null,
      thinkingTokens: usage?.thinkingTokens ?? null,
      // El desglose manda: es el que se topeó contra la entrada real.
      cachedInputTokens: breakdown?.cachedInputTokens ?? usage?.cachedInputTokens ?? null,
      totalTokens:
        breakdown?.totalTokens ??
        (unitBreakdown || toolBreakdown ? 0 : Math.max(0, Math.round(Number(amount) || 0))),
      usageUnit: toolBreakdown ? 'toolCalls' : unitBreakdown ? 'units' : 'tokens',
      unitQuantity: unitBreakdown?.quantity ?? null,
      unitLabel: unitBreakdown?.unitLabel ?? null,
      unitCostUsd: unitBreakdown?.unitCostUsd ?? null,
      unitCostTotalUsd: unitBreakdown?.costUsd ?? 0,
      unitPricingUnit: unitBreakdown?.pricingUnit ?? null,
      unitPricingSource: unitBreakdown?.source ?? null,
      unitSourceUrl: unitBreakdown?.sourceUrl ?? null,
      unitPricingEstimated: Boolean(unitBreakdown?.estimated),
      unitPricingFallback: Boolean(unitBreakdown?.fallback),
      serviceTier: usage?.serviceTier ?? null,
      costCurrency: 'USD',
      tenantProviderCostCurrency: 'USD',
      costUsd: Number(costUsd) || 0,
      tenantProviderCostUsd:
        tenantProviderCostUsd === null ? Number(costUsd) || 0 : Number(tenantProviderCostUsd) || 0,
      keySource,
      plan,
      priceInputPerMillion: breakdown?.price?.input ?? null,
      priceOutputPerMillion: breakdown?.price?.output ?? null,
      priceCachedInputPerMillion: breakdown?.price?.cachedInput ?? null,
      priceFallback: Boolean(breakdown?.price?.fallback),
      // Con qué catálogo se calculó. Ver PRICING_VERSION en aiModelPricing.js.
      pricingVersion:
        breakdown?.pricingVersion ?? toolBreakdown?.pricingVersion ?? unitBreakdown?.pricingVersion ?? null,
      // El multiplicador que se APLICÓ. `serviceTier` de arriba es lo que
      // INFORMÓ el proveedor; esto es lo que el costeo hizo con esa
      // información, y son dos cosas distintas cuando el tier es desconocido.
      tierMultiplier: breakdown?.price?.tierMultiplier ?? null,
      costEstimated: Boolean(breakdown?.estimated),
      // Con qué proporción se repartió y de qué nivel salió, para que una fila
      // estimada se pueda auditar sin reconstruir la tabla de aquel día.
      assumedInputRatio: breakdown?.assumedRatio?.ratio ?? null,
      assumedRatioSource: breakdown?.assumedRatio?.source ?? null,
      tool: toolBreakdown?.tool ?? null,
      toolFamily: toolBreakdown?.family ?? null,
      toolQuantity: toolBreakdown?.quantity ?? null,
      toolUnitCostUsd: toolBreakdown?.unitCostUsd ?? null,
      toolCostUsd: toolBreakdown?.costUsd ?? 0,
      toolPricingUnit: toolBreakdown?.pricingUnit ?? null,
      toolSourceUrl: toolBreakdown?.sourceUrl ?? null,
      toolPricingFallback: Boolean(toolBreakdown?.fallback),
      toolPricingEstimated: Boolean(toolBreakdown),
      ok,
      pricingFallback,
    })
  } catch (error) {
    if (error?.code === 11000) {
      logger.info('[AI OPERATION] Llamada ya registrada; se reintenta liquidar la reserva', {
        tenantId: String(tenantId),
        operationId,
        callId,
        metric,
      })

      // La fila durable puede haberse insertado antes de que fallara la
      // liquidación. Un retry no debe limitarse a devolver false: debe poder
      // completar el paso financiero que quedó pendiente.
      await liquidarReserva({ tenantId, operationId, period })
      closeOperation({
        tenantId,
        operationId,
        status: AI_OPERATION_STATUS.COMPLETED,
        actualModel,
      })
      return false
    }

    logger.error('[AI OPERATION] No se pudo registrar la llamada; consumo no contabilizado', {
      tenantId: String(tenantId),
      operationId,
      callId,
      metric,
      error: error.message,
    })
    throw error
  }

  // LA LIQUIDACIÓN.
  //
  // Ya se conoce el costo real, así que lo comprometido al reservar se suelta.
  // El gasto verdadero entra por registerPlatformConsumption, que es quien
  // mueve estimatedCostUsd; acá solo se libera la retención.
  //
  //   reservado  0,010
  //   real       0,0034   ← lo cobra registerPlatformConsumption
  //   liberado   0,010    ← lo suelta esto
  //
  // Se libera el total y no la diferencia porque son dos contadores distintos:
  // el techo mira la suma de los dos, así que soltar todo lo retenido y sumar
  // todo lo gastado deja el número final exacto.
  //
  // La liberación se hace ANTES de cerrar la operación y se espera: si el
  // proceso muere en el medio, la reserva queda retenida y la levanta el
  // barrido de colgadas. Al revés —cerrar primero— la operación quedaría
  // 'completed' con plata retenida que ya nadie busca.
  await liquidarReserva({ tenantId, operationId, period })

  // El estado de la operación es observabilidad y no se espera: el dinero ya
  // lo mueven los contadores y el ledger. La última llamada que registre
  // consumo deja la operación completada, que es lo que uno quiere saber.
  closeOperation({
    tenantId,
    operationId,
    status: AI_OPERATION_STATUS.COMPLETED,
    actualModel,
  })

  return true
}

/**
 * Suelta la plata que una operación tenía retenida, una sola vez.
 *
 * El reclamo va en el filtro: solo quien encuentra la operación CON reserva
 * pendiente la libera, así que una liquidación y un barrido que se crucen
 * sobre la misma operación no descuentan dos veces.
 */
const liquidarReserva = async ({ tenantId, operationId, period, session = null }) => {
  if (!operationId || !tenantId) return

  const ejecutar = async tx => {
    let query = AiOperation.findOneAndUpdate(
      {
        tenantId,
        operationId,
        $or: [{ reservedCostUsd: { $gt: 0 } }, { reservedTenantCostUsd: { $gt: 0 } }],
      },
      { $set: { reservedCostUsd: 0, reservedTenantCostUsd: 0 } },
      { returnDocument: 'before' },
    ).setOptions({ tenantId })
    if (tx) query = query.session(tx)
    const operacion = await query.lean()
    if (!operacion) return

    const periodoReal = operacion.period || period
    await releasePlatformCost({
      period: periodoReal,
      amount: Number(operacion.reservedCostUsd || 0),
      session: tx,
    })
    await releaseTenantCost({
      tenantId,
      period: periodoReal,
      amount: Number(operacion.reservedTenantCostUsd || 0),
      session: tx,
    })
  }

  // La operación y ambos agregados se confirman o revierten juntos. Esto evita
  // perder el importe original si falla una de las dos liberaciones.
  if (session) return ejecutar(session)
  const tx = await mongoose.startSession()
  try {
    await tx.withTransaction(async () => ejecutar(tx))
  } finally {
    await tx.endSession()
  }
}

/**
 * Cierra la operación. No se espera a propósito: el estado final es
 * observabilidad, no dinero — el dinero ya lo movieron los contadores y el
 * ledger. Hacer esperar a quien llama por una escritura que no cambia ninguna
 * decisión sería cobrarle latencia al comercio por nuestra trazabilidad.
 */
const closeOperation = ({
  tenantId,
  operationId,
  status,
  actualModel = null,
  failureReason = null,
}) => {
  if (!operationId || !tenantId) return

  const now = new Date()

  AiOperation.updateOne(
    {
      tenantId,
      operationId,
      // Esta escritura no se espera, así que puede llegar después de la
      // devolución. Una operación devuelta no vuelve a figurar completada.
      ...(status === AI_OPERATION_STATUS.COMPLETED
        ? { status: { $ne: AI_OPERATION_STATUS.REFUNDED } }
        : {}),
    },
    {
      $set: {
        status,
        ...(actualModel ? { actualModel } : {}),
        ...(failureReason ? { failureReason: String(failureReason).slice(0, 200) } : {}),
        ...(status === AI_OPERATION_STATUS.COMPLETED ? { completedAt: now } : {}),
        ...(status === AI_OPERATION_STATUS.FAILED || status === AI_OPERATION_STATUS.REFUNDED
          ? { failedAt: now }
          : {}),
      },
    },
  )
    .setOptions({ tenantId })
    .catch(error => {
      logger.warn('[AI OPERATION] No se pudo cerrar la operación', {
        tenantId: String(tenantId),
        operationId,
        status,
        error: error.message,
      })
    })
}

/**
 * La clave con la que el movimiento entra al ledger.
 *
 * El índice único del ledger es (tenant, operación, evento), y una operación
 * con dos llamadas produce legítimamente dos consumos. Componer la clave acá
 * los mantiene distinguibles sin tocar ese índice, que ya está construido
 * sobre datos de producción: cambiarlo exigiría reconstruirlo con la colección
 * en uso, y el beneficio no lo justifica.
 *
 * Es el mismo sufijo que antes armaba aiAgentBrainService a mano. La
 * diferencia es dónde vive: ahora es un detalle del medidor y no una decisión
 * que cada llamador toma por su cuenta — y AiOperation ya no lo ve, así que el
 * conteo de operaciones dejó de estar inflado.
 */
const ledgerKey = (operationId, callId) =>
  !operationId || !callId || callId === CALL_ID.MAIN ? operationId : `${operationId}:${callId}`

const writeLedgerEntry = async ({
  tenantId,
  period,
  event,
  metric,
  amount,
  model = null,
  keySource = null,
  plan = null,
  breakdown = null,
  toolBreakdown = null,
  unitBreakdown = null,
  provider = null,
  costUsd = 0,
  // Lo que le cobro el proveedor a la key usada. Con key de plataforma es el
  // mismo numero; con key del comercio, costUsd es cero y esto no.
  tenantProviderCostUsd = null,
  unit = 'units',
  operationId = null,
  session = null,
  strict = false,
}) => {
  const document = {
    tenantId,
    period,
    event,
    metric,
    amount: Math.max(0, Math.round(Number(amount) || 0)),
    unit,
    operationId,
    model: model || unitBreakdown?.model || null,
    provider: provider || unitBreakdown?.provider || null,
    keySource,
    plan,
    inputTokens: breakdown?.inputTokens ?? null,
    outputTokens: breakdown?.outputTokens ?? null,
    totalTokens: breakdown?.totalTokens ?? null,
    costUsd: Number(costUsd) || 0,
    tenantProviderCostUsd:
      tenantProviderCostUsd === null ? Number(costUsd) || 0 : Number(tenantProviderCostUsd) || 0,
    costCurrency: 'USD',
    tenantProviderCostCurrency: 'USD',
    priceInputPerMillion: breakdown?.price?.input ?? null,
    priceOutputPerMillion: breakdown?.price?.output ?? null,
    priceCachedInputPerMillion: breakdown?.price?.cachedInput ?? null,
    serviceTier: breakdown?.price?.tier ?? null,
    tierMultiplier: breakdown?.price?.tierMultiplier ?? null,
    costEstimated: Boolean(breakdown?.estimated),
    priceFallback: Boolean(breakdown?.price?.fallback),
    tool: toolBreakdown?.tool ?? null,
    toolFamily: toolBreakdown?.family ?? null,
    toolQuantity: toolBreakdown?.quantity ?? null,
    toolUnitCostUsd: toolBreakdown?.unitCostUsd ?? null,
    toolPricingUnit: toolBreakdown?.pricingUnit ?? null,
    toolSourceUrl: toolBreakdown?.sourceUrl ?? null,
    toolPricingFallback: Boolean(toolBreakdown?.fallback),
    toolPricingEstimated: Boolean(toolBreakdown),
    unitLabel: unitBreakdown?.unitLabel ?? null,
    unitCostUsd: unitBreakdown?.unitCostUsd ?? null,
    unitPricingUnit: unitBreakdown?.pricingUnit ?? null,
    unitPricingSource: unitBreakdown?.source ?? null,
    unitSourceUrl: unitBreakdown?.sourceUrl ?? null,
    unitPricingEstimated: Boolean(unitBreakdown?.estimated),
    unitPricingFallback: Boolean(unitBreakdown?.fallback),
    pricingVersion:
      breakdown?.pricingVersion ?? toolBreakdown?.pricingVersion ?? unitBreakdown?.pricingVersion ?? null,
  }

  try {
    if (session) await AiConsumptionLedger.create([document], { session })
    else await AiConsumptionLedger.create(document)
  } catch (error) {
    // 11000 es la violación del índice único de (tenant, operación, evento).
    // No es un fallo: es que este movimiento ya estaba registrado y alguien
    // reintentó. Descartarlo en silencio ES el comportamiento correcto — la
    // primera fila queda, que es la que vale. Se registra en info y no en
    // error, porque un reintento tratado como error entrena a ignorar el log
    // justo donde hay que mirarlo.
    if (error?.code === 11000) {
      logger.info('[AI LEDGER] Movimiento repetido descartado', {
        tenantId: String(tenantId),
        operationId,
        event,
        metric,
      })
      return
    }

    logger.error('[AI LEDGER] No se pudo registrar el movimiento', {
      tenantId: String(tenantId),
      event,
      metric,
      error: error.message,
    })
    if (strict) throw error
  }
}

export const DENY_REASONS = Object.freeze({
  SUBSCRIPTION: 'subscription_inactive',
  NO_API_KEY: 'no_api_key',
  METRIC_LIMIT: 'metric_limit_exceeded',
  GUARD_LIMIT: 'guard_limit_exceeded',
  // Se terminó la bolsa de créditos del plan. Se repone el mes que viene.
  CREDITS: 'ai_credits_exhausted',
  PLATFORM_BUDGET: 'platform_budget_exhausted',
  // El dueño de la plataforma apagó la IA para todos. Lo levanta una persona.
  PLATFORM_DISABLED: 'platform_ai_disabled',
  // ESTE comercio se gastó su techo en plata. Distinto de PLATFORM_BUDGET, que
  // es la plataforma entera: acá los demás comercios siguen funcionando, y es
  // justamente el punto. Antes el único techo en plata era el global, así que
  // un comercio desbocado cortaba la IA de todos.
  TENANT_USD_BUDGET: 'tenant_usd_budget_exhausted',
  // Va demasiado rapido. Es distinto de quedarse sin cupo: el cupo se agota y
  // hay que esperar al mes que viene; esto se destraba solo en un minuto.
  RATE_LIMIT: 'rate_limit_exceeded',
  // El dueño de la plataforma le apagó la IA a ESTE comercio. No se destraba
  // solo ni se repone el mes que viene: lo levanta una persona.
  TENANT_SUSPENDED: 'tenant_suspended',
  // El presupuesto de la plataforma está por encima del 90% y esta función se
  // pospone para que el asistente de las tiendas siga contestando. Es
  // temporal: se levanta solo cuando baja el consumo o arranca el mes.
  DEGRADED: 'service_degraded',
})

/**
 * Código HTTP por motivo de rechazo.
 *
 * 402 es "pagá más y seguís", así que solo corresponde al límite de plan: cuando el
 * servicio está cortado, el comercio no tiene nada que comprar. 403 es un permiso
 * revocado, y el frontend lo distingue para ofrecer cobranza.
 */
export const getAiDenialStatus = reason => {
  if (reason === DENY_REASONS.SUBSCRIPTION) return 403

  if (
    reason === DENY_REASONS.NO_API_KEY ||
    reason === DENY_REASONS.PLATFORM_BUDGET ||
    reason === DENY_REASONS.PLATFORM_DISABLED
  ) {
    return 503
  }

  return 402
}

const SEGUIR_CON_CLAVE_PROPIA =
  'Para seguir ahora, conectá tu propia API key de Google en Configuración del agente IA: lo que uses se factura en tu cuenta de Google.'

// Cuándo vuelve depende de cómo se habilita el cupo (getPeriodAllowance): con cada
// cobro, al activar el plan, o el día 1 para quien no tiene cobros registrados.
// Decirle "el mes que viene" a quien paga el 15 lo manda a esperar en vano.
const CON_COBRO = new Set([PERIOD_ALLOWANCE.PAID, PERIOD_ALLOWANCE.CARRY, PERIOD_ALLOWANCE.UNPAID])

const cuandoVuelve = (mode, { plural }) => {
  if (mode === PERIOD_ALLOWANCE.TRIAL) return 'Al activar tu plan se habilita el cupo completo.'
  // Ya pagó o está por pagar: lo que falta es que llegue la confirmación del cobro.
  if (mode === PERIOD_ALLOWANCE.UNVERIFIED) {
    return 'Cuando se confirme el cobro de tu plan se habilita el cupo completo.'
  }

  const verbo = plural ? 'Se renuevan' : 'Se renueva'
  return CON_COBRO.has(mode)
    ? `${verbo} con el próximo cobro de tu plan, o podés subir de plan.`
    : `${verbo} el mes que viene, o podés subir de plan.`
}

const planAgotado = (result, { enPrueba, delPlan, plural }) =>
  [
    result.allowanceMode === PERIOD_ALLOWANCE.TRIAL ? enPrueba : delPlan,
    result.canUseOwnKey ? SEGUIR_CON_CLAVE_PROPIA : null,
    cuandoVuelve(result.allowanceMode, { plural }),
  ]
    .filter(Boolean)
    .join(' ')

/**
 * Mensaje accionable por motivo de rechazo.
 *
 * Vive acá y no en el middleware porque el mismo rechazo puede llegarle al
 * comercio por tres caminos distintos (ruta admin, análisis de imagen,
 * agente) y tiene que decir siempre lo mismo. Regla: cada mensaje explica qué
 * pasó y qué hacer, sin obligar a abrir un ticket.
 */
export const buildBudgetDenialMessage = (result = {}) => {
  const label = AI_METRIC_LABELS[result.metric] || 'funciones de IA'

  switch (result.reason) {
    case DENY_REASONS.SUBSCRIPTION:
      return 'Las funciones de IA están pausadas porque la suscripción no está al día. El resto de la tienda sigue funcionando normalmente.'

    case DENY_REASONS.NO_API_KEY:
      return 'El servicio de IA no está configurado. Configurá una API key propia desde el panel o contactá al soporte.'

    case DENY_REASONS.PLATFORM_BUDGET:
      return 'El servicio de IA está temporalmente pausado por mantenimiento de capacidad. Volvé a intentar más tarde.'

    case DENY_REASONS.PLATFORM_DISABLED:
      return 'El servicio de IA está pausado temporalmente. El resto de la tienda sigue funcionando normalmente. Volvé a intentar más tarde.'

    // Este caso faltaba y caía en el default, que dice "se alcanzó el límite
    // mensual de tu plan". Era falso y además mandaba al comercio a la acción
    // equivocada: le sugería subir de plan cuando lo único que tenía que hacer
    // era esperar un minuto.
    case DENY_REASONS.RATE_LIMIT:
      return 'Estás haciendo muchas consultas seguidas. Esperá un momento y volvé a intentar.'

    // Se dice que es temporal y que el asistente sigue andando: sin eso, el
    // comercio asume que se quedó sin plan y abre un ticket por algo que se
    // resuelve solo.
    case DENY_REASONS.DEGRADED:
      return `${label} está pausado temporalmente por alta demanda en la plataforma. El asistente de tu tienda sigue funcionando normalmente. Volvé a intentar más tarde.`

    // El motivo se muestra porque lo escribió una persona para que se lea. Si no
    // lo escribió, queda un mensaje que igual dice a dónde ir: un servicio que
    // se apaga sin explicar por qué genera un ticket por cada comercio.
    case DENY_REASONS.TENANT_SUSPENDED:
      return result.detail
        ? `Las funciones de IA de tu cuenta están pausadas: ${result.detail}`
        : 'Las funciones de IA de tu cuenta están pausadas. Contactá al soporte para reactivarlas.'

    // Las dos son el plan agotado: créditos o plata. Si su clave puede pagar lo que
    // pidió y todavía no la conectó, se le dice: es la salida para seguir hoy, y sin
    // el mensaje solo sabe que tiene que esperar o subir de plan.
    case DENY_REASONS.CREDITS:
      return planAgotado(result, {
        enPrueba: 'Se terminaron los créditos de IA de la prueba.',
        delPlan: 'Se terminaron los créditos de IA de tu plan.',
        plural: true,
      })

    case DENY_REASONS.TENANT_USD_BUDGET:
      return planAgotado(result, {
        enPrueba: 'Se terminó lo que incluye la prueba de IA.',
        delPlan: 'Se terminó lo que incluye tu plan de IA.',
        plural: false,
      })

    case DENY_REASONS.GUARD_LIMIT:
      return `Se alcanzó el límite mensual de ${label} de tu plan. Se renueva el mes que viene, o podés subir de plan.`

    default:
      return `Se alcanzó el límite mensual de ${label} de tu plan (${result.limit}). Se renueva el mes que viene, o podés subir de plan.`
  }
}

// Se sigue reexportando desde acá: era el origen del dato y hay call sites
// —platformMarginService, entre otros— que lo importan de este módulo.
export { getCurrentPeriod }

const counterPath = metric => `counters.${metric}`

const readCounter = (usage, metric) => {
  const value = Number(usage?.counters?.[metric])
  if (Number.isFinite(value)) return value

  // Documentos creados antes de este refactor solo tienen analysisCount.
  if (metric === AI_METRICS.VISION) {
    const legacy = Number(usage?.analysisCount)
    return Number.isFinite(legacy) ? legacy : 0
  }

  return 0
}

// Los rechazos que son el plan agotado: los únicos en los que conectar una clave propia
// le devuelve la IA al comercio. Son las dos condiciones de isIncludedPlanExhausted.
const PLAN_AGOTADO = new Set([DENY_REASONS.CREDITS, DENY_REASONS.TENANT_USD_BUDGET])

const buildDeniedResult = ({
  metric,
  limit,
  used,
  reason,
  detail,
  profile,
  forcePlatformBilling = false,
}) => ({
  allowed: false,
  metric,
  limit,
  used,
  remaining: limit === UNLIMITED ? null : Math.max(0, limit - used),
  unlimited: limit === UNLIMITED,
  reason,
  detail: detail || null,
  keySource: profile?.keySource || KEY_SOURCE.NONE,
  plan: normalizePlan(profile?.plan),
  label: AI_METRIC_LABELS[metric] || metric,
  // Con su clave podría seguir: el plan se agotó, su plan la admite, no la conectó, y
  // esto lo puede pagar ella. Las ediciones de imagen y los análisis de mercado las
  // paga siempre Henkart (forcePlatformBilling), así que para ellas no es una salida.
  canUseOwnKey:
    PLAN_AGOTADO.has(reason) &&
    !forcePlatformBilling &&
    Boolean(profile?.byokAllowed) &&
    !profile?.hasTenantKey,
  // Cómo se habilita su cupo: el mensaje dice cuándo vuelve según eso.
  allowanceMode: profile?.allowance?.mode || null,
})

// ─── Disyuntor de plataforma ─────────────────────────────

/**
 * ¿Se agotó el presupuesto global del mes contra la key propia?
 *
 * Se cachea 30 segundos: es un backstop de fin de mes, no un contador exacto.
 * Pagar una lectura extra por cada mensaje del agente para afinarlo al
 * segundo no compra nada.
 */
/**
 * Compromete plata ANTES de llamar al proveedor. Atómica.
 *
 * ES LA DIFERENCIA ENTRE UN TECHO Y UNA SUGERENCIA
 *
 * El costo real se conoce después de la respuesta. Entre la comprobación del
 * techo y ese momento hay una ventana, y con cien requests simultáneos los
 * cien pasan la comprobación y los cien gastan: el techo se supera por
 * concurrencia sin que ninguno haya hecho nada mal.
 *
 * Acá el techo viaja DENTRO del filtro del findOneAndUpdate, igual que el tope
 * de cuota por comercio. Si no entra, no matchea, y no se reserva nada. No hay
 * ventana porque no hay dos pasos.
 *
 * La condición suma las tres cosas: lo ya gastado, lo ya comprometido por
 * otras operaciones en vuelo, y lo que esta pide.
 *
 * @returns {Promise<number>} cuánto se comprometió; 0 si no hacía falta
 *   reservar, null si no entró en el techo.
 */
const reservePlatformCost = async ({ period, estimate, usdBudget }) => {
  if (usdBudget === UNLIMITED || !(estimate > 0)) return 0

  await AiPlatformUsage.updateOne({ period }, { $setOnInsert: { period } }, { upsert: true }).catch(
    () => null,
  )

  const updated = await AiPlatformUsage.findOneAndUpdate(
    {
      period,
      $expr: {
        $lte: [
          {
            $add: [
              { $ifNull: ['$estimatedCostUsd', 0] },
              { $ifNull: ['$reservedCostUsd', 0] },
              estimate,
            ],
          },
          usdBudget,
        ],
      },
    },
    { $inc: { reservedCostUsd: estimate } },
    { returnDocument: 'after' },
  ).lean()

  return updated ? estimate : null
}

/**
 * Lo mismo que reservePlatformCost, pero para UN comercio.
 *
 * POR QUÉ HACÍA FALTA
 *
 * El tope por comercio existía sólo en TOKENS. El propio catálogo de precios
 * explica por qué eso no controla el gasto: entre un modelo y otro de la cadena
 * hay 5x de diferencia de tarifa, así que el mismo tope de tokens puede costar
 * veinte dólares o cien según quién conteste, y eso lo decide la cadena de
 * respaldo y no una política. El techo en plata existía sólo a nivel
 * plataforma, o sea que cuando UN comercio se desbocaba el disyuntor cortaba
 * para TODOS: el daño se repartía entre comercios que no habían hecho nada.
 *
 * MISMO PATRÓN, Y NO POR SIMETRÍA ESTÉTICA
 *
 * El techo viaja DENTRO del filtro del findOneAndUpdate. Si no entra, no
 * matchea, y no se reserva nada. No hay ventana porque no hay dos pasos —
 * comprobar y después gastar deja pasar cien pedidos simultáneos, que es
 * exactamente el modo de falla que este diseño evita en el techo de plataforma.
 *
 * @returns {Promise<number|null>} cuánto se comprometió; 0 si no hacía falta,
 *   null si no entró en el techo del comercio.
 */
const reserveTenantCost = async ({ tenantId, period, estimate, usdCap }) => {
  if (usdCap === UNLIMITED || !(estimate > 0)) return 0

  await AiUsage.updateOne(
    { tenantId, period },
    { $setOnInsert: { tenantId, period } },
    { upsert: true },
  )
    .setOptions({ tenantId })
    .catch(() => null)

  const updated = await AiUsage.findOneAndUpdate(
    {
      tenantId,
      period,
      $expr: {
        $lte: [
          {
            $add: [
              { $ifNull: ['$estimatedCostUsd', 0] },
              { $ifNull: ['$reservedCostUsd', 0] },
              estimate,
            ],
          },
          usdCap,
        ],
      },
    },
    { $inc: { reservedCostUsd: estimate } },
    { returnDocument: 'after' },
  )
    .setOptions({ tenantId })
    .lean()

  return updated ? estimate : null
}

/**
 * Devuelve plata comprometida de UN comercio.
 *
 * Igual que la de plataforma, nunca deja el contador en negativo: el $max con
 * cero lo impide aunque la liberación llegue dos veces.
 */
const releaseTenantCost = async ({ tenantId, period, amount, session = null }) => {
  if (!(amount > 0) || !tenantId) return
  let query = AiUsage.updateOne({ tenantId, period }, [
    {
      $set: {
        reservedCostUsd: {
          $max: [0, { $subtract: [{ $ifNull: ['$reservedCostUsd', 0] }, amount] }],
        },
      },
    },
  ]).setOptions({ tenantId })
  if (session) query = query.session(session)
  await query
}

/**
 * Libera plata comprometida: al liquidarla contra el costo real, al devolver
 * una operación, o al barrer una que quedó colgada.
 *
 * Nunca deja el contador en negativo: el $max con cero lo impide aunque una
 * liberación llegue dos veces, que es exactamente lo que pasaría si un refund
 * y el barrido se cruzaran sobre la misma operación.
 */
const releasePlatformCost = async ({ period, amount, session = null }) => {
  if (!(amount > 0)) return
  try {
    let query = AiPlatformUsage.updateOne({ period }, [
      {
        $set: {
          reservedCostUsd: {
            $max: [0, { $subtract: [{ $ifNull: ['$reservedCostUsd', 0] }, amount] }],
          },
        },
      },
    ])
    if (session) query = query.session(session)
    await query
  } catch (error) {
    logger.error('[AI BUDGET] No se pudo liberar la reserva financiera', {
      period, amount, error: error.message,
    })
    throw error
  }
}

/**
 * Cuál de los dos techos se pasó, si alguno.
 *
 * DOS CONTROLES, NO UNO CON DOS NOMBRES
 *
 *   tokens → volumen. No depende de ningún precio, así que es la red cuando el
 *            catálogo de tarifas está viejo o el modelo no figura en él.
 *   usd    → plata. Es lo que Henkart paga de verdad, y el único que sube cuando
 *            la cadena de respaldo entrega un modelo cinco veces más caro sin
 *            que se mueva un solo token de más.
 *
 * Corta el primero que se pase. No es "uno duro y otro blando": los dos paran
 * la IA, porque pasarse de cualquiera de los dos es un problema —uno de plata
 * y otro de volumen— y ninguno se arregla dejando correr al otro.
 *
 * Sin AI_PLATFORM_MONTHLY_USD_BUDGET ni snapshot de compromisos, rige el
 * respaldo de emergencia finito (USD 1.000); no se desactiva el disyuntor por
 * una variable olvidada.
 *
 * @returns {Promise<{exhausted: boolean, reason: 'tokens'|'usd'|null}>}
 */
// ─── DEGRADACIÓN PROGRESIVA ──────────────────────────────────────────────────
//
// Los escalones y el criterio de qué se pospone viven en aiPlanPolicy.js, que
// es la capa de política y de donde también los lee el panel. Acá está solo lo
// que los APLICA.

/**
 * Deja el nivel puesto donde lo lee la selección de modelo.
 *
 * Va por un setter y no por un import al revés porque geminiModels.js no puede
 * depender del medidor: lo usan la visión, el agente y las imágenes, y sería un
 * ciclo. El nivel se refresca en cada evaluación del presupuesto, que ocurre en
 * cada operación de IA, así que nunca está más viejo que la caché del disyuntor.
 */
const applyDegradation = percentUsed => {
  const level = degradationLevelFor(percentUsed)

  if (level !== getEconomyMode()) {
    logger.warn('[AI DEGRADACIÓN] Cambia el escalón de servicio', {
      level,
      percentUsed: Math.round(percentUsed * 10) / 10,
      detalle:
        level === DEGRADATION.NORMAL
          ? 'vuelve el servicio completo'
          : level === DEGRADATION.ECONOMY
            ? 'se fuerza el modelo mas barato de la cadena'
            : 'ademas se posponen las funciones caras que no ve un cliente',
    })
  }

  setEconomyMode(level)
}

const evaluatePlatformBudget = async () => {
  const tokenBudget = getPlatformMonthlyTokenBudget()
  const usdBudget = getPlatformMonthlyUsdBudget()

  if (tokenBudget === UNLIMITED && usdBudget === UNLIMITED) {
    return { exhausted: false, reason: null }
  }

  // El período va en la clave: si no, un disyuntor que cortó el día 31 sigue
  // cortando hasta 30 segundos después del cambio de mes, cuando el contador
  // real ya arrancó de cero.
  const period = getCurrentPeriod()
  const cacheKey = `${BREAKER_CACHE_KEY}:${period}`

  const cached = await cacheGet(cacheKey)
  if (cached !== null && cached !== undefined) {
    // El nivel se reaplica también desde la caché: el proceso que respondió el
    // primer pedido lo dejó puesto, y cualquier otro que lea la caché tiene que
    // quedar en el mismo estado o degradaría distinto según qué instancia
    // atienda.
    applyDegradation(cached.percentUsed ?? 0)
    return {
      exhausted: Boolean(cached.exhausted),
      reason: cached.reason ?? null,
      percentUsed: cached.percentUsed ?? 0,
      level: degradationLevelFor(cached.percentUsed ?? 0),
    }
  }

  const usage = await AiPlatformUsage.findOne({ period }).lean()

  const tokens = Number(usage?.tokens || 0)
  // Gastado MÁS comprometido. Mirar solo lo gastado dejaría entrar a cien
  // requests simultáneos: ninguno habría liquidado todavía.
  const costUsd = Number(usage?.estimatedCostUsd || 0) + Number(usage?.reservedCostUsd || 0)

  // La plata se evalúa primero: entre dos techos pasados, el que hay que
  // contarle al dueño de la plataforma es el que le cuesta dinero.
  const reason =
    usdBudget !== UNLIMITED && costUsd >= usdBudget
      ? 'usd'
      : tokenBudget !== UNLIMITED && tokens >= tokenBudget
        ? 'tokens'
        : null

  // Qué tan cerca está el techo, por el freno que esté MÁS cerca de cortar.
  //
  // Es el mismo criterio que usa el aviso por email, y por el mismo motivo: con
  // los dos techos puestos, mirar solo el de tokens deja pasar el caso en que
  // la cadena de respaldo entrega un modelo cinco veces más caro y el gasto va
  // por el 90% mientras el volumen va por el 30%.
  const percentUsed = Math.max(
    usdBudget !== UNLIMITED && usdBudget > 0 ? (costUsd / usdBudget) * 100 : 0,
    tokenBudget !== UNLIMITED && tokenBudget > 0 ? (tokens / tokenBudget) * 100 : 0,
  )

  const resultado = { exhausted: reason !== null, reason, percentUsed }

  await cacheSet(cacheKey, resultado, BREAKER_CACHE_TTL_SEC)
  applyDegradation(percentUsed)

  return { ...resultado, level: degradationLevelFor(percentUsed) }
}

/**
 * Escalones de aviso, en porcentaje del presupuesto del mes.
 *
 * El disyuntor avisaba recién al cortar, que es cuando el asistente ya dejó de
 * contestar para TODOS los comercios que comparten la key. El primer síntoma
 * era un cliente escribiendo. Estos avisos existen para que haya margen de
 * reacción: mover el techo o apagar una función cuesta minutos, enterarse
 * tarde cuesta una caída.
 *
 * Dos escalones y no cinco: cada uno tiene que significar algo. El 50% a mitad
 * de mes es normal; el 50% el día 8 no lo es, y esa lectura la hace quien lo
 * recibe con la fecha delante.
 */
const ALERT_THRESHOLDS = Object.freeze([50, 80])

/**
 * Avisa una sola vez por escalón y por mes.
 *
 * No lanza nunca: es un aviso sobre un consumo que ya se registró, así que su
 * fallo no puede voltear la operación que lo disparó.
 */
const announceBudgetPressure = async ({ period, usage, budget, usdBudget = UNLIMITED }) => {
  try {
    const tokens = Number(usage?.tokens || 0)
    const costUsd = Number(usage?.estimatedCostUsd || 0)

    // El aviso sale por el techo MÁS CERCA de cortar, no por el de tokens.
    //
    // Con los dos controles puestos, avisar siempre por tokens dejaría el caso
    // que este bloque vino a resolver: la cadena de respaldo entrega un modelo
    // cinco veces más caro, el gasto va por el 90% y los tokens por el 30%, y
    // el aviso diría "todo bien" hasta que corte.
    const porcentajes = [
      budget !== UNLIMITED && budget > 0
        ? { control: 'tokens', percent: (tokens / budget) * 100 }
        : null,
      usdBudget !== UNLIMITED && usdBudget > 0
        ? { control: 'usd', percent: (costUsd / usdBudget) * 100 }
        : null,
    ].filter(Boolean)

    if (porcentajes.length === 0) return

    const apremiante = porcentajes.reduce((a, b) => (b.percent > a.percent ? b : a))
    const percent = apremiante.percent

    // El escalón más alto alcanzado. Si un consumo grande cruza los dos de una,
    // se anuncia el 80 y no se emite después un 50 que ya quedó viejo.
    const reached = ALERT_THRESHOLDS.filter(threshold => percent >= threshold).pop()

    if (!reached) return
    // Salida barata: la enorme mayoría de los requests del mes muere acá, sin
    // tocar la base.
    if (Number(usage?.alertedThreshold || 0) >= reached) return

    // Solo un proceso gana. La condición va en el filtro, no en un chequeo
    // previo: con varias instancias corriendo, leer-y-después-escribir emite el
    // mismo aviso una vez por instancia.
    const claimed = await AiPlatformUsage.findOneAndUpdate(
      {
        period,
        $or: [{ alertedThreshold: { $exists: false } }, { alertedThreshold: { $lt: reached } }],
      },
      { $set: { alertedThreshold: reached } },
      { returnDocument: 'after' },
    ).lean()

    if (!claimed) return

    // Con el desglose el aviso ya trae la respuesta en vez de abrir una
    // investigación. Si la consulta falla, se avisa igual: el número solo vale
    // más que ningún aviso.
    const byMetric = await getPeriodSpendByMetric(period).catch(() => [])

    const level = reached >= EMAIL_THRESHOLD ? 'error' : 'warn'
    const topSpend = byMetric.slice(0, 3)

    logger[level](`[AI BUDGET] Presupuesto de plataforma al ${reached}%`, {
      period,
      // Cuál de los dos techos es el que está al ${reached}%. Sin esto, un
      // aviso por gasto se lee como un aviso por volumen y manda a buscar el
      // problema donde no está.
      control: apremiante.control,
      percent: percent.toFixed(1),
      tokens,
      budget: budget === UNLIMITED ? null : budget,
      usdBudget: usdBudget === UNLIMITED ? null : usdBudget,
      estimatedCostUsd: costUsd.toFixed(2),
      topSpend,
    })

    // El log alcanza para el escalón informativo. Desde el 80% el aviso tiene
    // que salir a buscar a alguien, porque a partir de ahí hay que decidir algo.
    if (reached >= EMAIL_THRESHOLD) {
      await notifyBudgetPressure({
        period,
        control: apremiante.control,
        percent: percent.toFixed(1),
        tokens,
        budget,
        usdBudget,
        estimatedCostUsd: costUsd,
        topSpend,
      })
    }
  } catch (error) {
    logger.warn('[AI BUDGET] No se pudo emitir el aviso de presupuesto', {
      period,
      error: error.message,
    })
  }
}

const registerPlatformConsumption = async ({ tokens, costUsd, period: requestedPeriod = null }) => {
  const period = requestedPeriod || getCurrentPeriod()
  const budget = getPlatformMonthlyTokenBudget()
  const usdBudget = getPlatformMonthlyUsdBudget()
  const normalizedTokens = Math.max(0, Math.round(Number(tokens) || 0))
  // El costo admite negativo y los tokens no. Un refund de un gasto cobrado por
  // adelantado tiene que poder revertir la plata; los tokens, en cambio, ya se
  // consumieron contra Google pase lo que pase y el disyuntor se mide con ellos,
  // así que devolverlos volvería el techo mentiroso.
  const normalizedCost = Number(costUsd) || 0

  const updated = await AiPlatformUsage.findOneAndUpdate(
    { period },
    {
      $inc: {
        tokens: normalizedTokens,
        estimatedCostUsd: normalizedCost,
      },
      $set: { lastActivityAt: new Date() },
      $setOnInsert: { period },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).lean()

  if (budget === UNLIMITED && usdBudget === UNLIMITED) return updated

  await announceBudgetPressure({ period, usage: updated, budget, usdBudget })

  // Cuál de los dos se pasó. La plata primero: entre dos techos superados, el
  // que hay que contar es el que cuesta dinero.
  const breakerReason =
    usdBudget !== UNLIMITED && Number(updated.estimatedCostUsd || 0) >= usdBudget
      ? 'usd'
      : budget !== UNLIMITED && updated.tokens >= budget
        ? 'tokens'
        : null

  // Solo una instancia puede reclamar el disparo. Se tolera tanto null como
  // campo ausente porque convivimos con documentos creados por versiones viejas.
  if (breakerReason && !updated.breakerTrippedAt) {
    const claimed = await AiPlatformUsage.findOneAndUpdate(
      {
        period,
        $or: [{ breakerTrippedAt: null }, { breakerTrippedAt: { $exists: false } }],
      },
      { $set: { breakerTrippedAt: new Date(), breakerReason } },
      { returnDocument: 'after' },
    ).lean()

    if (claimed) {
      logger.error('[AI BUDGET] Disyuntor de plataforma activado', {
        period,
        // Por cuál cortó. "El disyuntor cortó" a secas no dice si hay que
        // decidir gastar más o buscar qué está consumiendo de más.
        reason: breakerReason,
        tokens: claimed.tokens,
        budget,
        usdBudget: usdBudget === UNLIMITED ? null : usdBudget,
        estimatedCostUsd: Number(claimed.estimatedCostUsd || 0).toFixed(2),
      })

      const topSpend = await getPeriodSpendByMetric(period).catch(() => [])

      await notifyBudgetPressure({
        period,
        control: breakerReason,
        percent: '100',
        tokens: claimed.tokens,
        budget,
        usdBudget,
        estimatedCostUsd: Number(claimed.estimatedCostUsd || 0),
        topSpend: topSpend.slice(0, 3),
        tripped: true,
      }).catch(() => undefined)
    }
  }

  if (updated.tokens >= budget) await cacheDel(`${BREAKER_CACHE_KEY}:${period}`)

  return updated
}

// ─── Reserva y cuota ──────────────────────────────────────

const normalizeAmount = (value, fallback = 1) => {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback
  return Math.max(1, Math.floor(numeric))
}

/**
 * Inicializa el documento del período sin intentar reservar en el mismo upsert.
 * Separar "crear documento" de "incrementar contador" evita que un filtro de
 * cuota que no matchee termine en un upsert que cree un documento sin respetar
 * el límite.
 */
const ensureUsageDocument = async ({ tenantId, period }) => {
  await AiUsage.updateOne(
    { tenantId, period },
    {
      $setOnInsert: {
        tenantId,
        period,
      },
    },
    { upsert: true, setDefaultsOnInsert: true },
  ).setOptions({ tenantId })
}

/**
 * Migra contadores creados por versiones anteriores del servicio.
 *
 * La visión históricamente usaba `analysisCount`. Para las demás métricas un
 * contador ausente significa cero. La inicialización es atómica mediante un
 * update pipeline y solo afecta el campo cuando todavía no existe.
 */
const ensureCounter = async ({ tenantId, period, metric }) => {
  const path = counterPath(metric)
  const valueExpression = metric === AI_METRICS.VISION ? { $ifNull: ['$analysisCount', 0] } : 0

  await AiUsage.updateOne(
    {
      tenantId,
      period,
      [path]: { $exists: false },
    },
    [
      {
        $set: {
          [path]: valueExpression,
        },
      },
    ],
  ).setOptions({ tenantId })
}

const buildQuotaExpression = ({ metric, limit, amount }) => {
  if (limit === UNLIMITED) return null

  const path = `$${counterPath(metric)}`
  return {
    $lte: [
      {
        $add: [{ $ifNull: [path, 0] }, amount],
      },
      limit,
    ],
  }
}

const buildGuardExpression = ({ metric, limit }) => {
  if (limit === UNLIMITED) return null

  return {
    $lt: [{ $ifNull: [`$${counterPath(metric)}`, 0] }, limit],
  }
}

/**
 * La bolsa, en la misma condición atómica que el resto de los cupos.
 *
 * Lo usado se calcula de los contadores dentro del propio filtro, así que dos pedidos
 * simultáneos no pueden pasar los dos: no hay lectura previa que se pueda vencer.
 */
const buildCreditExpression = ({ metric, amount, credits, extraCredits = 0 }) => {
  const cost = getCreditCost(metric)

  if (!credits || credits.limit === UNLIMITED || cost === 0) return null

  return {
    $lte: [
      {
        $add: [
          ...credits.metrics.map(counted => ({
            $multiply: [{ $ifNull: [`$${counterPath(counted)}`, 0] }, getCreditCost(counted)],
          })),
          // Lo cobrado por encima de la base: ver getExtraCredits.
          { $ifNull: [`$${counterPath(EXTRA_CREDITS_COUNTER)}`, 0] },
          amount * cost + extraCredits,
        ],
      },
      credits.limit,
    ],
  }
}

const buildAtomicReservationFilter = ({
  tenantId,
  period,
  metric,
  limit,
  amount,
  guardLimits,
  credits = null,
  extraCredits = 0,
}) => {
  const expressions = []
  const quotaExpression = buildQuotaExpression({ metric, limit, amount })
  if (quotaExpression) expressions.push(quotaExpression)

  const creditExpression = buildCreditExpression({ metric, amount, credits, extraCredits })
  if (creditExpression) expressions.push(creditExpression)

  for (const guard of guardLimits) {
    const expression = buildGuardExpression(guard)
    if (expression) expressions.push(expression)
  }

  return {
    tenantId,
    period,
    ...(expressions.length > 0 ? { $expr: { $and: expressions } } : {}),
  }
}

/**
 * Reserva de forma estrictamente atómica.
 *
 * IMPORTANTE: no usa `upsert:true` con el filtro de cuota. Primero garantiza la
 * existencia del documento y después ejecuta un findOneAndUpdate sin upsert.
 * Así, cuando `used + amount > limit`, la operación simplemente no matchea y
 * jamás crea un documento saltándose el límite.
 */
const applyReservation = async ({
  tenantId,
  period,
  metric,
  amount,
  limit,
  guardLimits,
  credits = null,
  costUsd = 0,
  extraCredits = 0,
}) => {
  const increment = {
    [counterPath(metric)]: amount,
    ...(extraCredits > 0 ? { [counterPath(EXTRA_CREDITS_COUNTER)]: extraCredits } : {}),
    ...(metric === AI_METRICS.VISION ? { analysisCount: amount } : {}),
    // La plata entra en el MISMO $inc que la cuota. Es la única forma de que
    // no se separen: un solo documento, un solo operador, atómico por
    // definición en Mongo. Cuando eran dos escrituras, el contador decía 3 y
    // el dinero decía 2 y nada permitía saber cuál de las tres faltaba.
    ...(costUsd > 0 ? { estimatedCostUsd: costUsd } : {}),
  }

  await ensureUsageDocument({ tenantId, period })
  await ensureCounter({ tenantId, period, metric })

  return AiUsage.findOneAndUpdate(
    buildAtomicReservationFilter({
      tenantId,
      period,
      metric,
      limit,
      amount,
      guardLimits,
      credits,
      extraCredits,
    }),
    {
      $inc: increment,
      $set: {
        lastActivityAt: new Date(),
        ...(metric === AI_METRICS.VISION ? { lastAnalysisAt: new Date() } : {}),
      },
    },
    { returnDocument: 'after', setDefaultsOnInsert: true },
  ).setOptions({ tenantId })
}

/**
 * Autolímite del comercio. Solo puede APRETAR el tope del plan, nunca
 * aflojarlo: si se aceptara un valor más alto, cualquier admin de tenant se
 * subiría la cuota desde su propio panel.
 *
 * `tenantShare` es la parte de SU PLAN que el DUEÑO DE LA PLATAFORMA le dejó a
 * este comercio, cuando lo acotó. Sin acotar recibe el plan entero. No se lee acá
 * adentro porque esto es síncrono y se llama desde cuatro lugares: la lee quien
 * puede (reserveAiBudget y compañía, que ya son asíncronos) y la baja como dato.
 *
 * ANTES ESTA FRACCIÓN NO HACÍA NADA.
 *
 * Solo se usaba con planes ilimitados, y desde que se sacaron free y enterprise no
 * queda ninguno. Gobernar a un comercio mostraba un tope nuevo y seguía aplicando el
 * del plan.
 */
const resolveEffectiveLimit = ({ plan, metric, keySource, tenantShare = null, priceArs = null }) => {
  const planLimit = getPlanLimit(plan, metric, { priceArs })

  if (keySource !== KEY_SOURCE.PLATFORM) return planLimit

  if (planLimit === UNLIMITED) return getSharedKeyTenantCap(metric, { share: tenantShare })

  const fraction = getTenantPlanFraction(tenantShare)

  return fraction < 1 ? Math.max(1, Math.floor(planLimit * fraction)) : planLimit
}

/**
 * La bolsa de un comercio: cuántos créditos tiene y qué consumo cuenta contra ella.
 *
 * Cuenta todo, también lo que corrió con su clave: la clave entra recién con la bolsa
 * agotada, así que lo que factura Henkart igual, como los fondos, tiene que seguir
 * negándose hasta que se renueve el plan.
 */
// `allowance` es la parte del cupo que le toca este mes según lo que pagó (ver
// getPeriodAllowance): puede dejar la bolsa en cero, a diferencia de la fracción.
const resolveCredits = ({ plan, tenantShare = null, priceArs = null, allowance = null }) => ({
  limit: applyPeriodAllowanceToCredits(
    Math.max(
      1,
      Math.floor(getPlanCredits(plan, { priceArs }) * getTenantPlanFraction(tenantShare)),
    ),
    allowance,
  ),
  metrics: Object.keys(AI_CREDIT_COSTS),
})

const creditsUsedBy = (usage, credits) =>
  computeCreditsUsed(metric => readCounter(usage, metric), credits.metrics)

/**
 * Costo que se puede cobrar POR ADELANTADO, en el mismo movimiento que reserva
 * la cuota.
 *
 * La condición es una sola: que el precio sea una tarifa plana por unidad,
 * conocida antes de hacer el trabajo. Las generaciones de imagen la cumplen:
 * Gemini Image se tarifa por imagen y Cloudflare FLUX.1 schnell se estima con
 * las neuronas de su configuración fija. Las métricas de tokens NO la cumplen:
 * su costo se mide después, con el usageMetadata que devuelve el proveedor, y
 * cobrarlas por adelantado sería inventar el número.
 *
 * Todo lo que devuelve algo mayor a cero acá queda contabilizado de forma
 * atómica con su cuota, y se revierte igual de atómicamente en el refund.
 */
const getUpfrontPricing = (
  metric,
  amount,
  provider = null,
  model = null,
  at = new Date(),
) => {
  if (metric !== AI_METRICS.IMAGE_EDITS) return null

  const price = getImagePrice(at, provider || undefined, model)
  const amountValue = Number(amount)
  const quantity =
    Number.isFinite(amountValue) && amountValue > 0 ? Math.round(amountValue) : 0

  if (!quantity || !Number.isFinite(Number(price.perImage)) || Number(price.perImage) < 0) {
    return null
  }

  return {
    provider: price.provider || provider || DEFAULT_IMAGE_PROVIDER,
    model: price.model || null,
    quantity,
    unitLabel: 'image',
    unitCostUsd: price.perImage,
    costUsd: Number((quantity * price.perImage).toFixed(12)),
    pricingUnit: price.pricingUnit || 'image',
    source: price.source || 'catalog',
    sourceUrl: price.sourceUrl || null,
    estimated: true,
    fallback: Boolean(price.fallback),
    pricingVersion: PRICING_VERSION,
  }
}

const getUpfrontCostUsd = (metric, amount, provider = null, model = null, at = new Date()) =>
  getUpfrontPricing(metric, amount, provider, model, at)?.costUsd ?? 0

/**
 * Lo que REALMENTE se cobró por esta operación, leído del libro.
 *
 * POR QUÉ NO SE RECALCULA
 *
 * La devolución usaba getUpfrontCostUsd, que llama a computeImageCostUsd, que
 * a su vez resuelve el precio con `at = new Date()` — o sea el precio de HOY.
 *
 * Mientras la devolución ocurre segundos después de la consumición eso da lo
 * mismo. Pero no siempre ocurre así: sweepStaleOperations barre operaciones
 * colgadas mucho después, y ahí una devolución revierte al precio vigente en
 * vez del que se cobró. Si el precio por imagen cambió en el medio, se
 * devuelve de más o de menos — y el libro Y el agregado guardan la reversión
 * equivocada, coherentemente entre sí, así que ninguna auditoría lo nota.
 *
 * Eso anula la garantía que el libro existe para dar: cada fila lleva el
 * precio del momento congelado adentro. Recalcular es no usarlo.
 *
 * EL RESPALDO NO ES OPCIONAL
 *
 * writeLedgerEntry no se espera, a propósito, para que la contabilidad nunca
 * rompa una operación de IA. Así que una devolución inmediata puede llegar
 * antes que la fila. Sin el respaldo, ese caso devolvería cero y el comercio
 * se quedaría con el cobro.
 */
const resolveUpfrontCostUsd = async ({
  tenantId,
  period,
  operationId,
  metric,
  amount,
  provider = null,
}) => {
  // Solo imageEdits cobra por adelantado. Para el resto no hay nada que leer.
  if (metric !== AI_METRICS.IMAGE_EDITS || !operationId) {
    return getUpfrontCostUsd(metric, amount, provider)
  }

  const prefijo = `^${escapeRegex(String(operationId))}(?::|$)`

  try {
    // La operación identifica el intento vigente. Los asientos de reserva
    // incluyen ese attemptId, así que el reembolso no mezcla precios de
    // ejecuciones anteriores de la misma clave lógica.
    const operation = await AiOperation.findOne({ tenantId, operationId })
      .select('requestedModel createdAt startedAt attemptId')
      .setOptions({ tenantId })
      .lean()

    const prefijoIntento = operation?.attemptId
      ? `^${escapeRegex(`${operationId}:attempt:${operation.attemptId}`)}(?::|$)`
      : prefijo

    // Para costos cobrados por adelantado, el ledger conserva exactamente el
    // precio aplicado al reservar. Tiene prioridad sobre AiProviderCall: una
    // llamada fallida puede tener costo real cero, pero eso NO significa que
    // la reserva previa de la imagen también haya costado cero.
    const ledgerRows = await AiConsumptionLedger.find({
      tenantId,
      period,
      metric,
      event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.RESERVED] },
      unit: 'units',
      operationId: { $regex: prefijoIntento },
    })
      .select('costUsd')
      .lean()

    if (ledgerRows.length) {
      return ledgerRows.reduce((total, row) => total + Number(row.costUsd || 0), 0)
    }

    // AiProviderCall queda como respaldo cuando falta el asiento de reserva.
    // Acotar por startedAt evita recuperar llamadas de intentos históricos
    // que reutilizaron la misma operationId.
    const calls = await AiProviderCall.find({
      tenantId,
      period,
      metric,
      usageUnit: 'units',
      $or: [
        { operationId },
        { operationId: { $regex: prefijo } },
      ],
      ...(operation?.startedAt ? { createdAt: { $gte: operation.startedAt } } : {}),
    })
      .select('costUsd unitCostTotalUsd usageUnit')
      .lean()

    const callCost = calls.reduce(
      (total, call) => total + Number(call.unitCostTotalUsd ?? call.costUsd ?? 0),
      0,
    )
    if (calls.length && callCost > 0) return callCost

    // Último recurso para instalaciones históricas sin ledger ni costo durable.
    // Se usa la fecha/modelo de la operación, no el precio vigente hoy.
    return getUpfrontCostUsd(
      metric,
      amount,
      provider,
      operation?.requestedModel || null,
      operation?.createdAt || new Date(),
    )
  } catch (error) {
    logger.error('[AI BUDGET] No se pudo leer el costo congelado de la imagen', {
      tenantId: String(tenantId),
      operationId,
      error: error.message,
    })
    // Fallar cerrado en el importe de devolución: inventar el precio actual
    // podría devolver plata no cobrada. El reconciliador puede recuperar el
    // dato desde AiProviderCall cuando Mongo vuelva a estar disponible.
    throw error
  }
}

const applyLimitOverride = (planLimit, override) => {
  const value = Number(override)
  if (!Number.isFinite(value) || value <= 0) return planLimit
  if (planLimit === UNLIMITED) return Math.floor(value)
  return Math.min(planLimit, Math.floor(value))
}

/**
 * Autolímites que el comercio configuró en su propio panel, en la forma que
 * espera applyLimitOverride (número o null).
 *
 * Solo lo usa el SNAPSHOT. El cobro no lee de acá a propósito: el cerebro del
 * agente ya tiene el documento en la mano cuando reserva, y agregarle una
 * consulta más a cada mensaje para releer lo mismo sería pagar dos veces por
 * el mismo dato.
 *
 * Un error acá no se traga: si la base no responde, el snapshot entero falla
 * igual por la lectura de AiUsage, y devolver los topes del plan como si nada
 * recrearía en silencio la misma mentira que esto vino a arreglar.
 */
const loadAgentSelfLimits = async tenantId => {
  const agent = await AiAgent.findOne({ tenantId })
    .select('quotas.monthlyMessageLimit quotas.monthlyAiTokenLimit')
    .setOptions({ tenantId })
    .lean()

  return {
    [AI_METRICS.AGENT_MESSAGES]: agent?.quotas?.monthlyMessageLimit || null,
    [AI_METRICS.AGENT_TOKENS]: agent?.quotas?.monthlyAiTokenLimit || null,
  }
}

const buildAllowedResult = ({
  metric,
  limit,
  used,
  profile,
  reason = 'ok',
  byok = false,
  operationId = null,
}) => ({
  allowed: true,
  metric,
  limit,
  used,
  remaining: limit === UNLIMITED ? null : Math.max(0, limit - used),
  unlimited: limit === UNLIMITED,
  byok,
  reason,
  keySource: profile.keySource,
  plan: profile.plan,
  label: AI_METRIC_LABELS[metric],
  // Se devuelve para que quien reservó pase la MISMA clave al registrar el
  // consumo o al devolver la reserva. Sin esto cada paso generaría la suya y
  // las tres filas quedarían sin relación entre sí.
  operationId,
})

/**
 * Reserva consumo para un tenant.
 *
 * Los nombres y el contrato de la función pública se conservan. Se agregan
 * solo parámetros opcionales (`period`) para poder corregir refunds de
 * operaciones que crucen el cambio de mes sin romper callers existentes.
 *
 * @param guards         Métricas que deben seguir por debajo del límite.
 * @param limitOverride  Autolímite del comercio, siempre hacia abajo.
 * @param period         Período explícito para operaciones controladas. Si no
 *                       viene, se usa el período actual como antes.
 */

// ─── FRENO DE VELOCIDAD ─────────────────────────────────────────────────────
//
// El cupo mensual mide ACUMULADO y por eso no protege contra un bug: un loop
// en el agente puede quemar el presupuesto entero en una hora y el disyuntor
// recién se entera cuando ya pasó.
//
// Esto mide RITMO. Va acá y no en un middleware de ruta porque el agente entra
// por WhatsApp, no siempre por una ruta HTTP nuestra — reserveAiBudget es el
// único punto por donde pasa todo consumo.

/**
 * Cuántas operaciones de IA puede hacer un comercio por ventana.
 *
 * LOS NÚMEROS SALEN DEL USO REAL, NO DE UN REDONDEO.
 *
 * Medido sobre el mes en curso: el comercio activo hizo 145 operaciones en
 * todo el mes, o sea unas 5 por día. Un tope de 30 por minuto es casi
 * doscientas veces el uso normal —así que ningún uso legítimo lo toca— y al
 * mismo tiempo acota un loop desbocado a 600 por hora en vez de a infinito.
 *
 * POR QUÉ 600 POR HORA Y NO UN NÚMERO MÁS CHICO. El tope tiene que dejar que
 * el aviso por email llegue a tiempo, no reemplazarlo. Con el presupuesto en
 * USD 50 y un costo medido de ~USD 0,002 por operación, el techo son unas
 * 25.000 operaciones; a 600 por hora un loop desbocado tarda 41 horas en
 * comerse el presupuesto. El aviso del 80% sale mucho antes de eso, que es
 * exactamente lo que el freno tiene que garantizar: tiempo.
 *
 * La ventana de una hora existe porque la de un minuto sola es esquivable sin
 * querer: 29 por minuto sostenidas durante una hora son 1.740 operaciones y
 * ninguna dispara el freno del minuto.
 *
 * Se cuentan OPERACIONES y no tokens porque los tokens se conocen después de
 * llamar al proveedor, y para entonces ya se gastaron. La operación se cuenta
 * antes, que es el único momento en que negarla ahorra plata.
 */
const RATE_DEFAULTS = Object.freeze({
  [RATE_WINDOW.MINUTE]: 30,
  [RATE_WINDOW.HOUR]: 600,
})

/** Un entero positivo de entorno, o null si no está o no sirve. */
const readEnvPositiveInt = name => {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null
}

const rateLimitFor = window => {
  const override = getPlatformAiOverride(
    window === RATE_WINDOW.MINUTE
      ? PLATFORM_AI_SETTINGS.RATE_PER_MINUTE
      : PLATFORM_AI_SETTINGS.RATE_PER_HOUR,
  )

  if (override !== null && Number.isFinite(override) && override > 0) return override

  const env = readEnvPositiveInt(
    window === RATE_WINDOW.MINUTE ? 'AI_RATE_LIMIT_PER_MINUTE' : 'AI_RATE_LIMIT_PER_HOUR',
  )

  return env ?? RATE_DEFAULTS[window]
}

/**
 * Reclama un lugar en la ventana. Devuelve false si ya no hay.
 *
 * EL LÍMITE VIAJA EN EL FILTRO, que es lo que lo hace atómico.
 *
 * Con el tope adentro del filtro y upsert, cuando la ventana está llena el
 * documento no matchea, el upsert intenta insertar y choca contra el índice
 * único con 11000. Ese error ES la respuesta "no hay lugar", resuelta por la
 * base. Leer el contador y después decidir sería la misma carrera que todo
 * este paquete viene cerrando: dos requests simultáneas leerían 19 y las dos
 * pasarían.
 */
const claimRateSlot = async ({ tenantId, window, limit, at }) => {
  const windowStart = windowStartFor(window, at)

  // SIN BASE CONECTADA SE SALTEA, Y NO SE ESPERA.
  //
  // Sin esto, mongoose ENCOLA la operación y la deja esperando hasta que corta
  // por bufferTimeoutMS, que son diez segundos. Como se piden dos ventanas, el
  // freno le agregaba VEINTE SEGUNDOS a cada llamada de IA mientras Mongo
  // estuviera caído, y encima escribía un error por cada una.
  //
  // La decisión de fondo ya estaba tomada abajo —ante una falla se deja pasar—
  // y esto es la misma decisión tomada antes y sin costo. No se pierde nada:
  // con la base caída ninguna operación de IA puede completarse igual, porque
  // el perfil del comercio y el registro del consumo también salen de ahí.
  if (mongoose.connection?.readyState !== 1) return true

  const reclamar = () =>
    AiRateWindow.findOneAndUpdate(
      { tenantId, window, windowStart, count: { $lt: limit } },
      { $inc: { count: 1 }, $setOnInsert: { tenantId, window, windowStart } },
      { upsert: true, returnDocument: 'after' },
    )
      .setOptions({ tenantId })
      // Y con la base conectada pero lenta, el freno tampoco puede ser el que
      // hace esperar: un segundo es dos órdenes de magnitud más de lo que tarda
      // este upsert y sigue siendo ruido al lado de una llamada a Gemini.
      .maxTimeMS(1000)

  try {
    try {
      await reclamar()
    } catch (error) {
      // UN 11000 SOLO NO QUIERE DECIR "LLENA".
      //
      // Con la ventana todavía sin crear, los pedidos que llegan juntos la
      // buscan, no la encuentran y quieren crearla a la vez: uno gana y los
      // demás chocan contra el índice único, con lugar de sobra. Mongo no
      // reintenta solo este upsert porque el filtro lleva el tope además de la
      // clave. Se reintenta una vez acá: la ventana ya existe, así que el
      // segundo intento suma si hay lugar, o vuelve a chocar si está llena.
      if (error?.code !== 11000) throw error
      await reclamar()
    }

    return true
  } catch (error) {
    // 11000 en el segundo intento es la ventana llena, no una falla.
    if (error?.code === 11000) return false

    // Cualquier otro error afloja el freno en vez de endurecerlo. Un limitador
    // que se rompe hacia el lado de negar deja sin IA a comercios que no
    // hicieron nada, y el cupo mensual sigue puesto detrás: el peor caso de
    // aflojar es que un abuso pase unos minutos más; el de endurecer es cortar
    // un servicio que funciona.
    logger.error('[AI RATE] No se pudo contar la operación, se deja pasar', {
      tenantId: String(tenantId),
      window,
      error: error.message,
    })

    return true
  }
}

/**
 * ¿Este comercio está yendo demasiado rápido?
 *
 * Se piden las dos ventanas en ORDEN y se corta en la primera que niegue: si
 * el minuto ya está lleno, consumir un lugar de la hora sería cobrarle al
 * comercio una operación que no va a hacer.
 *
 * @returns {Promise<{allowed:boolean, window?:string, limit?:number}>}
 */
const checkRateLimit = async ({ tenantId, at = new Date() }) => {
  for (const window of [RATE_WINDOW.MINUTE, RATE_WINDOW.HOUR]) {
    const limit = rateLimitFor(window)
    const ok = await claimRateSlot({ tenantId, window, limit, at })

    if (!ok) {
      logger.warn('[AI RATE] Comercio frenado por velocidad', {
        tenantId: String(tenantId),
        window,
        limit,
        detalle: 'el cupo mensual no lo habria frenado: mide acumulado, no ritmo',
      })

      return { allowed: false, window, limit }
    }
  }

  return { allowed: true }
}

export const reserveAiBudget = async ({
  tenantId,
  metric,
  amount = 1,
  guards = [],
  profile = null,
  limitOverride = null,
  // Autolímites del comercio para las métricas de GUARDA, por métrica. Mismo
  // criterio que limitOverride: solo pueden apretar.
  guardOverrides = null,
  period: requestedPeriod = null,
  // Clave de idempotencia de la operación. La provee quien llama cuando puede
  // derivar una estable —el id de un job, el hash de una imagen— y si no, se
  // genera acá y se devuelve en el resultado para que los pasos siguientes
  // usen la misma.
  operationId: requestedOperationId = null,
  // Trazabilidad de la operación. Los tres son opcionales: ningún llamador
  // existente tiene que cambiar para que esto funcione, y el que los manda
  // gana poder responder "¿qué función me está costando la plata?" y "¿cuántas
  // veces el fallback decidió el modelo que pagué?".
  feature = null,
  provider = null,
  requestedModel = null,
  // Algunas funciones usan una key propia para una etapa, pero siguen usando
  // credenciales de plataforma para la operación costosa principal. En ese
  // caso no se puede omitir el presupuesto global por ser BYOK.
  forcePlatformBilling = false,
}) => {
  const normalizedMetric = normalizeMetric(metric)
  const id = clean(tenantId)
  const operationId = clean(requestedOperationId) || randomUUID()
  const reservationAmount = normalizeAmount(amount)

  if (!normalizedMetric) throw new Error(`Métrica de IA desconocida: ${metric}`)
  if (!id) throw new Error('reserveAiBudget requiere tenantId')

  const aiProfile = profile || (await loadTenantAiProfile(id))
  // La función que paga puede ser distinta del origen de la key de Gemini
  // usada por otra etapa. imageAi, por ejemplo, se factura siempre a Henkart.
  const billingKeySource = forcePlatformBilling ? KEY_SOURCE.PLATFORM : aiProfile.keySource
  const subscription = getSubscriptionState(aiProfile)

  // Lo que el DUEÑO DE LA PLATAFORMA decidió sobre este comercio. Se lee una
  // vez y se usa dos veces —para el interruptor y para su fracción del techo—
  // porque son la misma decisión sobre el mismo comercio y leerla dos veces
  // abriría la ventana para que cambie entre una y otra.
  const tenantPolicy = await getTenantAiPolicy(id)

  const limit = applyLimitOverride(
    resolveEffectiveLimit({
      plan: aiProfile.plan,
      metric: normalizedMetric,
      keySource: billingKeySource,
      tenantShare: tenantPolicy.share,
      priceArs: aiProfile.planPriceArs,
    }),
    limitOverride,
  )

  if (!subscription.entitled) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.SUBSCRIPTION,
      detail: subscription.reason,
      profile: aiProfile,
    })
  }

  if (billingKeySource === KEY_SOURCE.NONE) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.NO_API_KEY,
      profile: aiProfile,
    })
  }

  // EL INTERRUPTOR, antes que el freno de velocidad.
  //
  // Un comercio apagado no tiene por qué gastar un lugar de su ventana de
  // velocidad: no va a hacer la operación. Va antes también que el bloque de
  // BYOK porque apagarlo es una decisión de Henkart sobre el uso de SUS
  // funciones, y no cambia porque el comercio ponga la key. Si dejó de pagar,
  // dejó de pagar.
  if (tenantPolicy.suspended) {
    logger.warn('[AI POLICY] Operación rechazada: comercio suspendido', {
      tenantId: id,
      metric: normalizedMetric,
      motivo: tenantPolicy.suspendedReason || '(sin motivo cargado)',
    })

    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.TENANT_SUSPENDED,
      // El motivo va al mensaje que ve el comercio, no solo al log.
      detail: tenantPolicy.suspendedReason || undefined,
      profile: aiProfile,
    })
  }

  // El interruptor general, en el mismo lugar y por el mismo motivo: va antes del
  // bloque de BYOK porque "apagar la IA" tiene que apagarla, también a quien usa su
  // propia clave.
  if (isPlatformAiDisabled()) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.PLATFORM_DISABLED,
      profile: aiProfile,
    })
  }

  // EL FRENO DE VELOCIDAD VA ANTES QUE TODO LO DEMÁS.
  //
  // Antes de mirar cupos, techos o presupuestos: si el comercio va a mil por
  // hora, lo que importa es frenarlo ya, no averiguar cuánto le queda. Y se
  // aplica TAMBIÉN con key propia —el bloque de BYOK está más abajo— porque un
  // loop desbocado con la key del comercio igual satura la API, igual genera
  // carga, e igual es un bug que conviene que se note.
  const rate = await checkRateLimit({ tenantId: id })

  if (!rate.allowed) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.RATE_LIMIT,
      // Cuál ventana cortó: la acción es distinta. El minuto se destraba solo
      // enseguida; la hora, no.
      detail: `${rate.window}:${rate.limit}`,
      profile: aiProfile,
    })
  }

  // BYOK no consume presupuesto de infraestructura de Henkart. Conservamos el
  // registro de uso porque el panel necesita visibilidad del consumo del tenant.
  if (billingKeySource === KEY_SOURCE.TENANT) {
    await recordAiConsumption({
      tenantId: id,
      metric: normalizedMetric,
      amount: reservationAmount,
      profile: aiProfile,
      period: requestedPeriod || undefined,
    })

    return buildAllowedResult({
      metric: normalizedMetric,
      limit: UNLIMITED,
      used: 0,
      profile: aiProfile,
      reason: 'byok',
      byok: true,
      operationId,
    })
  }

  const platformBudget = await evaluatePlatformBudget()

  if (platformBudget.exhausted) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.PLATFORM_BUDGET,
      // Cuál de los dos techos cortó. Lo consume el panel de plataforma: la
      // acción es distinta según cuál sea.
      detail: platformBudget.reason,
      profile: aiProfile,
    })
  }

  // EL SEGUNDO ESCALÓN DE LA DEGRADACIÓN: posponer lo caro que no ve un cliente.
  //
  // El primero —forzar el modelo barato— no se decide acá: lo aplica la cadena
  // de modelos, que ya quedó en modo economía cuando evaluatePlatformBudget
  // midió el porcentaje unas líneas arriba.
  //
  // Va DESPUÉS del disyuntor porque es un escalón más suave: si ya cortó, el
  // motivo que corresponde informar es el corte y no la degradación. Y va antes
  // de reservar plata porque el sentido de posponer es no gastarla.
  if (
    platformBudget.level === DEGRADATION.ESSENTIAL &&
    DEFERRABLE_METRICS.includes(normalizedMetric)
  ) {
    logger.warn('[AI DEGRADACIÓN] Función pospuesta para proteger el servicio', {
      tenantId: id,
      metric: normalizedMetric,
      percentUsed: Math.round(platformBudget.percentUsed * 10) / 10,
    })

    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.DEGRADED,
      profile: aiProfile,
    })
  }

  const period = requestedPeriod || getCurrentPeriod()
  const uniqueGuardMetrics = [...new Set((guards || []).map(normalizeMetric).filter(Boolean))]
  const guardLimits = uniqueGuardMetrics
    .filter(guardMetric => guardMetric !== normalizedMetric)
    .map(guardMetric => ({
      metric: guardMetric,
      // El autolímite del comercio también aprieta las métricas de guarda, no
      // solo la que se reserva. Sin esto, el tope de tokens que el comercio
      // configura en su panel se guardaba y no lo leía nadie: un control que
      // se puede tocar y no hace nada es peor que no ofrecerlo, porque el
      // comercio cree que puso un freno.
      //
      // applyLimitOverride solo permite APRETAR, igual que en la métrica
      // principal: nadie se amplía la cuota desde su propio panel.
      limit: applyLimitOverride(
        resolveEffectiveLimit({
          plan: aiProfile.plan,
          metric: guardMetric,
          keySource: billingKeySource,
          // La misma fracción que la métrica principal. Sin esto, acotar a un
          // comercio le apretaría los tokens que reserva y no los que gasta
          // como guarda — o sea, la mitad del freno.
          tenantShare: tenantPolicy.share,
          priceArs: aiProfile.planPriceArs,
        }),
        guardOverrides?.[guardMetric] ?? null,
      ),
    }))
    .filter(guard => guard.limit !== UNLIMITED)

  // El precio por imagen depende del proveedor y queda congelado en esta
  // operación; el mismo breakdown alimenta la reserva y el libro.
  const upfrontBreakdown = getUpfrontPricing(
    normalizedMetric,
    reservationAmount,
    provider,
    requestedModel,
  )
  const upfrontKnown = Boolean(upfrontBreakdown)
  const upfrontCostUsd = upfrontBreakdown?.costUsd ?? 0
  // Lo que se descuenta de la bolsa por encima de la base, según lo que cuesta el motor.
  const extraCredits = getExtraCredits(normalizedMetric, upfrontCostUsd, reservationAmount)

  // LA RESERVA FINANCIERA, antes que nada.
  //
  // Va primero porque es el único techo compartido por TODOS los comercios:
  // si no entra, no hay nada más que decidir. Y va como reserva y no como
  // comprobación porque el costo real recién se conoce después de la
  // respuesta — comprobar y después gastar deja pasar a cien requests
  // simultáneos.
  //
  // Lo que se compromete es un estimado ALTO. La diferencia contra el costo
  // real se libera apenas se sabe, en claimConsumption.
  //
  // Una edición de imagen no se estima: su tarifa es plana y ya se conoce acá,
  // así que se compromete el número exacto.
  const usdBudget = getPlatformMonthlyUsdBudget()
  const estimateUsd = upfrontKnown ? upfrontCostUsd : getEstimatedCostUsd(normalizedMetric)

  const reservedUsd = await reservePlatformCost({
    period,
    estimate: estimateUsd,
    usdBudget,
  })

  if (reservedUsd === null) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.PLATFORM_BUDGET,
      detail: 'usd',
      profile: aiProfile,
    })
  }

  // EL TECHO EN PLATA DE ESTE COMERCIO.
  //
  // Va después del de plataforma porque el global es el que protege a todos: si
  // la plataforma no tiene plata, no hay nada que decidir sobre un comercio.
  //
  // Y va como reserva por el mismo motivo que el global: el costo real recién
  // se conoce después de la respuesta, así que comprobar-y-después-gastar deja
  // pasar cien pedidos simultáneos.
  const tenantUsdCap = applyPeriodAllowanceToUsdCap(
    getSharedKeyTenantUsdCap({
      plan: aiProfile.plan,
      priceArs: aiProfile.planPriceArs,
      share: tenantPolicy?.share ?? null,
      usdCap: tenantPolicy?.usdCap ?? null,
    }),
    aiProfile.allowance,
  )

  const reservedTenantUsd = await reserveTenantCost({
    tenantId: id,
    period,
    estimate: estimateUsd,
    usdCap: tenantUsdCap,
  })

  if (reservedTenantUsd === null) {
    // La plata del techo global vuelve: este comercio no va a gastar, y
    // dejarla comprometida se la quitaría a los demás hasta fin de mes.
    await releasePlatformCost({ period, amount: reservedUsd })

    // Igual que con los créditos: el perfil cacheado seguiría mandando a la clave de
    // Henkart hasta un minuto más, con la del comercio lista para usar.
    if (aiProfile.hasTenantKey) await invalidateTenantAiProfile(id)

    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.TENANT_USD_BUDGET,
      detail: 'usd',
      profile: aiProfile,
      forcePlatformBilling,
    })
  }

  // EL CANDADO. Antes de este punto no se tocó ningún contador; después de
  // este punto, el `$inc` solo corre si la operación es nueva.
  let operationResult
  try {
    operationResult = await openOperation({
      tenantId: id,
      operationId,
      period,
      metric: normalizedMetric,
      amount: reservationAmount,
      feature,
      provider,
      requestedModel,
      reservedCostUsd: reservedUsd,
      reservedTenantCostUsd: reservedTenantUsd,
      extraCredits,
    })
  } catch (operationError) {
    // Las proyecciones ya reservaron dinero, pero todavía no hay una operación
    // durable que permita al sweeper recuperarlo. Intentar revertir ambas.
    const releases = await Promise.allSettled([
      releasePlatformCost({ period, amount: reservedUsd }),
      releaseTenantCost({ tenantId: id, period, amount: reservedTenantUsd }),
    ])
    const rollbackErrors = releases.filter(result => result.status === 'rejected')
      .map(result => result.reason)

    if (rollbackErrors.length) {
      logger.error('[AI BUDGET] Falló el rollback de reservas sin operación durable', {
        tenantId: id,
        operationId,
        rollbackErrors: rollbackErrors.map(error => error.message),
      })
throw new AggregateError(
  [operationError, ...rollbackErrors],
  'No se pudo abrir la operación ni revertir todas las reservas financieras',
  { cause: operationError },
)
    }

    throw operationError
  }

  const { fresh } = operationResult
  const attemptId = operationResult.operation?.attemptId || randomUUID()

  // Reintento: este cobro ya ocurrió. Se devuelve permitido —porque la reserva
  // original SÍ se hizo y el llamador tiene derecho a seguir— pero sin sumar
  // nada. Devolver denegado sería peor: haría fallar un reintento legítimo de
  // algo que ya estaba pago.
  if (!fresh) {
    // No se cobra, así que no se compromete: lo reservado hace tres líneas se
    // devuelve o quedaría retenido hasta fin de mes por un reintento.
    //
    // Las DOS reservas: la global y la de este comercio. liquidarReserva no
    // cubre este camino porque no hay operación nueva a nombre de la cual
    // liquidar — el reintento matcheó una que ya existía.
    await releasePlatformCost({ period, amount: reservedUsd })
    await releaseTenantCost({ tenantId: id, period, amount: reservedTenantUsd })

    const usage = await AiUsage.findOne({ tenantId: id, period })
      .setOptions({ tenantId: id })
      .lean()
      .catch(() => null)

    return buildAllowedResult({
      metric: normalizedMetric,
      limit,
      used: readCounter(usage, normalizedMetric),
      profile: aiProfile,
      reason: 'replay',
      operationId,
    })
  }

  const credits = resolveCredits({
    plan: aiProfile.plan,
    tenantShare: tenantPolicy.share,
    priceArs: aiProfile.planPriceArs,
    allowance: aiProfile.allowance,
  })

  const updated = await applyReservation({
    tenantId: id,
    period,
    metric: normalizedMetric,
    amount: reservationAmount,
    limit,
    guardLimits,
    credits,
    costUsd: upfrontCostUsd,
    extraCredits,
  })

  if (!updated) {
    // La cuota del comercio no alcanzó: la plata comprometida vuelve. Sin
    // esto, un comercio sin cupo le comería el techo a la plataforma con cada
    // intento fallido.
    //
    // Y también la suya: sin esta línea, un comercio con la cuota agotada se
    // comería su propio techo en plata a fuerza de intentos denegados, y
    // quedaría trabado por partida doble hasta fin de mes.
    await releasePlatformCost({ period, amount: reservedUsd })
    await releaseTenantCost({ tenantId: id, period, amount: reservedTenantUsd })

    const usage = await AiUsage.findOne({ tenantId: id, period })
      .setOptions({ tenantId: id })
      .lean()

    const exhaustedGuard = guardLimits.find(
      guard => readCounter(usage, guard.metric) >= guard.limit,
    )

    if (exhaustedGuard) {
      closeOperation({
        tenantId: id,
        operationId,
        status: AI_OPERATION_STATUS.FAILED,
        failureReason: `${DENY_REASONS.GUARD_LIMIT}:${exhaustedGuard.metric}`,
      })

      return buildDeniedResult({
        metric: exhaustedGuard.metric,
        limit: exhaustedGuard.limit,
        used: readCounter(usage, exhaustedGuard.metric),
        reason: DENY_REASONS.GUARD_LIMIT,
        detail: exhaustedGuard.metric,
        profile: aiProfile,
      })
    }

    // La bolsa antes que el cupo de la métrica: el cupo es lo que entra si se gasta
    // todo en una sola cosa, así que cuando se llega a él lo que se terminó es la bolsa.
    const creditCost = getCreditCost(normalizedMetric) * reservationAmount + extraCredits
    const creditsUsed = creditsUsedBy(usage, credits)

    if (creditCost > 0 && creditsUsed + creditCost > credits.limit) {
      // El perfil se cachea: sin esto, quien tiene clave propia seguiría rebotando hasta
      // un minuto más, con una clave lista para usar.
      if (aiProfile.hasTenantKey) await invalidateTenantAiProfile(id)

      closeOperation({
        tenantId: id,
        operationId,
        status: AI_OPERATION_STATUS.FAILED,
        failureReason: DENY_REASONS.CREDITS,
      })

      return buildDeniedResult({
        metric: normalizedMetric,
        limit: credits.limit,
        used: creditsUsed,
        reason: DENY_REASONS.CREDITS,
        profile: aiProfile,
        forcePlatformBilling,
      })
    }

    const used = readCounter(usage, normalizedMetric)
    if (limit !== UNLIMITED && used + reservationAmount > limit) {
      closeOperation({
        tenantId: id,
        operationId,
        status: AI_OPERATION_STATUS.FAILED,
        failureReason: DENY_REASONS.METRIC_LIMIT,
      })

      return buildDeniedResult({
        metric: normalizedMetric,
        limit,
        used,
        reason: DENY_REASONS.METRIC_LIMIT,
        profile: aiProfile,
      })
    }

    // El rechazo no debería llegar acá salvo que otra condición cambie entre
    // lecturas o que Mongo/Mongoose rechace la expresión de forma transitoria.
    // No reintentamos sin condición porque eso podría convertir un error de
    // concurrencia en una sobrerreserva.
    closeOperation({
      tenantId: id,
      operationId,
      status: AI_OPERATION_STATUS.FAILED,
      failureReason: 'AI_RESERVATION_NOT_CONFIRMED',
    })

    const error = new Error('No se pudo confirmar la reserva atómica de IA')
    error.code = 'AI_RESERVATION_NOT_CONFIRMED'
    error.details = {
      tenantId: id,
      period,
      metric: normalizedMetric,
      amount: reservationAmount,
    }
    throw error
  }

  const used = readCounter(updated, normalizedMetric)

  if (upfrontCostUsd > 0) {
    await registerPlatformConsumption({
      tokens: 0,
      costUsd: upfrontCostUsd,
      period,
    }).catch(error => {
      logger.warn('[AI BUDGET] No se pudo registrar consumo de plataforma (adelantado)', {
        tenantId: id,
        metric: normalizedMetric,
        period,
        error: error.message,
      })
    })
  }

  writeLedgerEntry({
    tenantId: id,
    period,
    // Cuando el costo se cobra por adelantado, reservar Y gastar son el mismo
    // acto: no hay una medición posterior que pueda cambiar el número. Marcarlo
    // 'reserved' dejaría el gasto de imágenes fuera del reporte, que suma
    // 'consumed'; y dejaría abierta la pregunta "¿esta reserva llegó a
    // consumirse?" para un caso donde no puede no haberse consumido.
    event: upfrontKnown ? LEDGER_EVENT.CONSUMED : LEDGER_EVENT.RESERVED,
    operationId: operationId ? `${operationId}:attempt:${attemptId}` : null,
    metric: normalizedMetric,
    amount: reservationAmount,
    unit: TOKEN_METRICS.has(normalizedMetric) ? 'tokens' : 'units',
    keySource: billingKeySource,
    plan: aiProfile.plan,
    costUsd: upfrontCostUsd,
    provider: upfrontBreakdown?.provider ?? provider,
    model: upfrontBreakdown?.model ?? null,
    unitBreakdown: upfrontBreakdown,
    // El costo por imagen es un precio de catálogo/configuración, no una
    // factura del proveedor. Se conserva la fuente y el modelo ejecutado.
    ...(upfrontKnown ? { breakdown: { estimated: true } } : {}),
  })

  // Cuando el costo se cobra por adelantado no hay medición posterior que
  // pueda cerrarla: reservar y consumir fueron el mismo acto, igual que en el
  // ledger, que ya la marca 'consumed' en este caso.
  if (upfrontKnown) {
    // El costo ya pasó a estimatedCostUsd (también puede ser cero). Liberar la reserva evita contar
    // la misma imagen dos veces (gasto liquidado + gasto todavía reservado).
    await liquidarReserva({ tenantId: id, operationId, period })

    closeOperation({
      tenantId: id,
      operationId,
      status: AI_OPERATION_STATUS.COMPLETED,
    })
  }

  return buildAllowedResult({
    metric: normalizedMetric,
    limit,
    used,
    profile: aiProfile,
    operationId,
  })
}

/**
 * Devuelve una reserva cuando el proveedor falló. El período ahora puede ser
 * enviado por el caller; sin él se conserva el comportamiento histórico.
 */
export const refundAiBudget = async ({
  tenantId,
  metric,
  amount = 1,
  period: requestedPeriod = null,
  operationId = null,
  provider = null,
}) => {
  const normalizedMetric = normalizeMetric(metric)
  const id = clean(tenantId)
  const refundAmount = normalizeAmount(amount)
  if (!normalizedMetric || !id) return

  const period = requestedPeriod || getCurrentPeriod()
  const upfrontCostUsd = await resolveUpfrontCostUsd({
    tenantId: id, period, operationId, metric: normalizedMetric,
    amount: refundAmount, provider,
  })

  const session = await mongoose.startSession()
  try {
    let refundCommitted = false
    await session.withTransaction(async () => {
      let operationAttribution = null
      let refundAttemptId = null

      if (operationId) {
        const claim = await AiOperation.findOneAndUpdate(
          { tenantId: id, operationId, status: { $in: HOLDS_QUOTA } },
          {
            $set: {
              status: AI_OPERATION_STATUS.REFUNDED,
              failedAt: new Date(),
            },
          },
          { returnDocument: 'after' },
        ).setOptions({ tenantId: id }).session(session).lean()

        if (!claim) {
          const existing = await AiOperation.findOne({ tenantId: id, operationId })
            .setOptions({ tenantId: id }).session(session).lean()
          // Operación existente y terminal: no se vuelve a devolver. Si no
          // existe, se conserva compatibilidad con los callers legacy.
          if (existing) return
        } else {
          operationAttribution = claim
          refundAttemptId = claim.attemptId || randomUUID()
          if (!claim.attemptId) {
            await AiOperation.updateOne(
              { tenantId: id, operationId },
              { $set: { attemptId: refundAttemptId } },
            ).setOptions({ tenantId: id }).session(session)
          }
          await liquidarReserva({ tenantId: id, operationId, period, session })
        }
        if (!refundAttemptId) refundAttemptId = randomUUID()
      }

      // Lo que la operación cobró por encima de la base. Las anteriores a este campo no
      // cobraron extra, y para ellas es cero: la devolución no deja el contador negativo.
      const extraRefund = Math.max(0, Number(operationAttribution?.extraCredits) || 0)

      const usageRefunded = await AiUsage.findOneAndUpdate(
        {
          tenantId: id,
          period,
          // La condición de lo extra va solo si la operación cobró algo extra: el resto
          // de las devoluciones queda exactamente como antes.
          $expr:
            extraRefund > 0
              ? {
                  $and: [
                    {
                      $gte: [{ $ifNull: [`$${counterPath(normalizedMetric)}`, 0] }, refundAmount],
                    },
                    {
                      $gte: [
                        { $ifNull: [`$${counterPath(EXTRA_CREDITS_COUNTER)}`, 0] },
                        extraRefund,
                      ],
                    },
                  ],
                }
              : { $gte: [{ $ifNull: [`$${counterPath(normalizedMetric)}`, 0] }, refundAmount] },
        },
        {
          $inc: {
            [counterPath(normalizedMetric)]: -refundAmount,
            ...(extraRefund > 0 ? { [counterPath(EXTRA_CREDITS_COUNTER)]: -extraRefund } : {}),
            ...(normalizedMetric === AI_METRICS.VISION ? { analysisCount: -refundAmount } : {}),
            ...(upfrontCostUsd > 0 ? { estimatedCostUsd: -upfrontCostUsd } : {}),
          },
          $set: { lastActivityAt: new Date() },
        },
        { returnDocument: 'after' },
      ).setOptions({ tenantId: id }).session(session)

      if (!usageRefunded) {
        const error = new Error('No se pudo devolver la cuota: el contador no contiene el importe reservado')
        error.code = 'AI_REFUND_COUNTER_MISMATCH'
        throw error
      }

      if (upfrontCostUsd > 0) {
        await AiPlatformUsage.updateOne(
          { period },
          [{
            $set: {
              estimatedCostUsd: {
                $max: [0, { $subtract: [{ $ifNull: ['$estimatedCostUsd', 0] }, upfrontCostUsd] }],
              },
              lastActivityAt: new Date(),
            },
          }],
          { session },
        )
      }

      await writeLedgerEntry({
        tenantId: id,
        period,
        event: LEDGER_EVENT.REFUNDED,
        operationId: operationId ? `${operationId}:attempt:${refundAttemptId}:refund` : null,
        metric: normalizedMetric,
        amount: refundAmount,
        unit: TOKEN_METRICS.has(normalizedMetric) ? 'tokens' : 'units',
        // La devolución de un cobro va al modelo que se cobró: el reservado. El
        // "real" de la operación puede ser otro, porque el optimizador del
        // pedido corre con Gemini texto en la misma operación y lo pisa; con
        // él, la imagen devuelta se restaba del modelo de texto.
        model:
          (upfrontCostUsd > 0
            ? operationAttribution?.requestedModel || operationAttribution?.actualModel
            : operationAttribution?.actualModel || operationAttribution?.requestedModel) || null,
        provider: operationAttribution?.provider || provider || null,
        costUsd: upfrontCostUsd,
        session,
        strict: true,
      })
      refundCommitted = true
    })

    if (!refundCommitted) {
      logger.info('[AI OPERATION] Devolución sin cupo que devolver, descartada', {
        tenantId: String(id), operationId, metric: normalizedMetric,
      })
    }
    return refundCommitted
  } catch (error) {
    logger.error('[AI BUDGET] Devolución transaccional revertida; no se confirmó ningún movimiento', {
      tenantId: id, metric: normalizedMetric, period, operationId,
      code: error.code || null, error: error.message,
    })
    // Mantiene el contrato histórico: un fallo contable no reemplaza el error
    // original del proveedor ni genera un rechazo no controlado en el caller.
    return false
  } finally {
    await session.endSession()
  }
}

/**
 * Registra consumo ya ocurrido (tokens, o consumo de un tenant BYOK).
 *
 * `period` es opcional y mantiene compatibilidad con callers actuales. Cuando
 * el caller conoce el período de la operación, debe enviarlo para que la
 * contabilización no cruce de mes.
 */
export const recordAiConsumption = async ({
  tenantId,
  metric,
  amount = 0,
  profile = null,
  // El objeto que devuelve readUsage(), entero.
  //
  // Los siete llamadores venían repitiendo `inputTokens: usage?.inputTokens ??
  // null, outputTokens: usage?.outputTokens ?? null`, y esa repetición es la
  // razón por la que thoughtsTokenCount tardó en aparecer: agregar un campo
  // medido obligaba a tocar siete archivos, así que no se agregaba. Pasando el
  // objeto, el próximo campo llega solo.
  //
  // Los sueltos siguen aceptándose y GANAN si se informan, para los llamadores
  // que arman el desglose a mano.
  usage = null,
  model = usage?.model ?? null,
  inputTokens = usage?.inputTokens ?? null,
  outputTokens = usage?.outputTokens ?? null,
  period: requestedPeriod = null,
  // La misma clave que devolvió reserveAiBudget. El evento distingue la fila,
  // así que reserva y consumo de una operación conviven; dos consumos de la
  // misma operación son un reintento y el índice los descarta.
  operationId = null,
  callId = CALL_ID.MAIN,
  provider = null,
  requestedProvider = null,
  requestedModel = null,
}) => {
  const normalizedMetric = normalizeMetric(metric)
  const id = clean(tenantId)
  const value = Number(amount)

  if (!normalizedMetric || !id) return
  if (!Number.isFinite(value) || value <= 0) return

  const normalizedAmount = normalizeAmount(value)
  const aiProfile = profile || (await loadTenantAiProfile(id))
  const isByok = aiProfile.keySource === KEY_SOURCE.TENANT
  const isTokenMetric = TOKEN_METRICS.has(normalizedMetric)
  const { model: usedModel, pricingFallback } = resolvePricingModel(model, {
    tenantId: id,
    metric: normalizedMetric,
  })

  // SE CALCULA AUNQUE SEA BYOK, Y ESA ES LA MITAD DEL PUNTO 27.
  //
  // Antes la condición era `isTokenMetric && !isByok`: con key del comercio no
  // se calculaba nada, así que el consumo se registraba y el costo
  // desaparecía. Un comercio con su propia key no tenía forma de saber cuánto
  // estaba gastando — ni él ni nadie.
  //
  // El costo del proveedor existe igual; lo único que cambia es QUIÉN lo paga.
  // Calcularlo siempre también llena el desglose de esas filas: tarifa, tier,
  // caché y modelo estaban todos en null para BYOK.
  const breakdown = isTokenMetric
    ? computeCostUsd({
        model: usedModel,
        inputTokens,
        outputTokens,
        // Al 10% de la entrada, y viene sin pedirlo: Gemini cachea implícito.
        cachedInputTokens: usage?.cachedInputTokens ?? null,
        // El nivel de servicio MULTIPLICA la tarifa: batch y flex valen la
        // mitad, priority 1,8 veces. Sin pasarlo, un trabajo en batch se
        // cobraría al DOBLE de lo que cuesta.
        serviceTier: usage?.serviceTier ?? null,
        totalTokens: normalizedAmount,
        // Si hay que repartir, con la proporcion medida de ESTA feature. El 0,8
        // global se equivocaba en todas: el agente mide 0,988.
        metric: normalizedMetric,
      })
    : null

  avisarResidual(breakdown, { tenantId: id, metric: normalizedMetric, model: usedModel })
  avisarEstimacion(breakdown, {
    tenantId: id,
    metric: normalizedMetric,
    model: usedModel,
    operationId,
  })

  // LAS DOS MITADES DEL COSTO, QUE NO SON LA MISMA PLATA.
  //
  //   platformCostUsd        lo que paga Henkart. Cero con key del comercio.
  //   tenantProviderCostUsd  lo que el proveedor le cobra a ESA key, sin
  //                          importar de quién sea.
  //
  // Con key de plataforma los dos coinciden. Con key propia el primero es cero
  // y el segundo no, y confundirlos es confundir "cuánto me cuesta servir a
  // este comercio" con "cuánto consume este comercio" — dos preguntas que se
  // contestan distinto y se deciden distinto.
  const tenantProviderCostUsd = breakdown?.costUsd || 0
  const costUsd = isByok ? 0 : tenantProviderCostUsd
  const period = requestedPeriod || getCurrentPeriod()

  // Mismo candado que en recordTokenSpend: acá también se incrementan
  // contadores del comercio y de la plataforma.
  const nuevo = await claimConsumption({
    tenantId: id,
    // Congelados acá también: esta fila es el respaldo desde el que se
    // reconstruye la del libro si aquella se pierde.
    keySource: aiProfile.keySource,
    plan: aiProfile.plan,
    operationId,
    callId,
    period,
    metric: normalizedMetric,
    amount: normalizedAmount,
    requestedProvider: requestedProvider || provider,
    provider,
    requestedModel,
    actualModel: isTokenMetric ? usedModel : null,
    breakdown,
    usage,
    costUsd,
    tenantProviderCostUsd,
    pricingFallback,
  })

  if (!nuevo) return

  try {
    await ensureUsageDocument({ tenantId: id, period })
    await AiUsage.updateOne(
      { tenantId: id, period },
      {
        $inc: {
          [counterPath(normalizedMetric)]: normalizedAmount,
          ...(isTokenMetric && isByok ? { byokTokens: normalizedAmount } : {}),
          ...(costUsd > 0 ? { estimatedCostUsd: costUsd } : {}),
        },
        $set: { lastActivityAt: new Date() },
      },
    ).setOptions({ tenantId: id })
  } catch (error) {
    logger.warn('[AI BUDGET] No se pudo registrar consumo', {
      tenantId: id,
      metric: normalizedMetric,
      period,
      error: error.message,
    })
  }

  // LAS BÚSQUEDAS DE GROUNDING SE COBRAN APARTE DE LOS TOKENS.
  //
  // Van acá y no en cada llamador por el mismo motivo que el desglose: un
  // costo que depende de que alguien se acuerde de cablearlo es un costo que
  // no se cobra. readUsage ya cuenta las consultas, así que cualquier llamador
  // que pase el objeto entero queda cubierto sin tocar su código.
  //
  // Hoy nunca entra: `tools` no lo pasa nadie y con él la API devuelve 429 en
  // toda la cadena. El día que eso cambie, se cobra solo.
  if (usage?.groundingQueries > 0) {
    await recordToolSpend({
      tenantId: id,
      metric: normalizedMetric,
      tool: 'google_search',
      quantity: usage.groundingQueries,
      profile: aiProfile,
      period,
      operationId,
      // Un callId propio: el grounding es otra llamada de la misma operación y
      // tiene que convivir con la de tokens sin que el índice único la
      // descarte como reintento.
      callId: `${callId}:grounding`,
      provider,
    }).catch(error => {
      logger.warn('[AI BUDGET] No se pudo registrar el costo de grounding', {
        tenantId: id,
        queries: usage.groundingQueries,
        error: error.message,
      })
    })
  }

  if (isTokenMetric && !isByok) {
    await registerPlatformConsumption({ tokens: normalizedAmount, costUsd, period }).catch(
      error => {
        logger.warn('[AI BUDGET] No se pudo registrar consumo de plataforma', {
          tenantId: id,
          metric: normalizedMetric,
          period,
          error: error.message,
        })
      },
    )
  }

  writeLedgerEntry({
    tenantId: id,
    period,
    event: LEDGER_EVENT.CONSUMED,
    operationId: ledgerKey(operationId, callId),
    metric: normalizedMetric,
    amount: normalizedAmount,
    model: isTokenMetric ? usedModel : null,
    provider,
    keySource: aiProfile.keySource,
    plan: aiProfile.plan,
    breakdown,
    costUsd,
    tenantProviderCostUsd,
    unit: isTokenMetric ? 'tokens' : 'units',
  })
}

/**
 * Tokens de una operación que al tenant ya se le cobró POR UNIDAD.
 *
 * Esta función no toca counters de cuota: la unidad (por ejemplo, un análisis
 * de visión) ya fue descontada por reserveAiBudget. Solo registra costo,
 * consumo de plataforma y ledger.
 */
/**
 * Consumo de una HERRAMIENTA: lo que se paga por llamada, no por token.
 *
 * QUÉ PROBLEMA RESUELVE
 *
 * Toda la contabilidad de IA asumía tokens. Para el análisis de mercado eso
 * deja afuera lo que más cuesta: sobre 2026-09, los tokens de mercado sumaron
 * USD 0,0585 y los créditos de Tavily USD 1,5360 — 26 veces más, y sin una
 * fila en ningún lado. Ni el ledger, ni el disyuntor, ni el reporte los veían.
 *
 * Son 4,00 créditos por análisis, medidos sobre las tres primeras corridas con
 * registro (las tres dieron lo mismo: 3 de búsqueda y 1 de extracción). El
 * número anterior de este comentario, ~5, salía de leer el código y se
 * equivocaba de los dos lados: shopping busca dos veces cuando la primera trae
 * pocas ofertas, y la extracción entró en un solo tramo de cinco URLs en vez
 * de tres.
 *
 * Y el cupo importa aunque no se facture: Tavily regala 1.000 créditos por
 * mes, ya se iba el 19% en un mes, y un cupo agotado a mitad de mes deja sin
 * análisis a todos los comercios. Eso es precisamente lo que el disyuntor
 * existe para anticipar.
 *
 * CÓMO SE PARECE Y CÓMO SE DIFERENCIA DE recordTokenSpend
 *
 * Se parece en todo lo que importa: mismo candado de idempotencia por
 * (operación, llamada), misma fila en AiProviderCall, mismo ledger, mismo
 * contador de plataforma. Un reintento no cobra dos veces.
 *
 * Se diferencia en que NO toca el contador de tokens del disyuntor —no gastó
 * tokens— pero SÍ el de dólares, que es donde este gasto se tiene que ver.
 *
 * No descuenta cuota del comercio: la unidad que se le cobró (el análisis) ya
 * la descontó reserveAiBudget. Esto registra lo que le cuesta a Henkart.
 *
 * @param {Object} params
 * @param {string} params.tool     - 'tavily_search', 'tavily_extract'…
 * @param {number} params.quantity - unidades consumidas (créditos, consultas)
 * @param {string} params.callId   - distingue esta llamada dentro de la operación
 */
export const recordToolSpend = async ({
  tenantId,
  metric,
  tool,
  quantity,
  profile = null,
  period: requestedPeriod = null,
  operationId = null,
  callId = null,
  provider = null,
}) => {
  const normalizedMetric = normalizeMetric(metric)
  const id = clean(tenantId)

  if (!normalizedMetric || !id || !tool) return

  const toolBreakdown = computeToolCostUsd({ tool, quantity })
  if (toolBreakdown.quantity <= 0) return

  const aiProfile = profile || (await loadTenantAiProfile(id))

  // Con key propia el comercio le paga a Google, pero la herramienta la paga
  // Henkart igual: la clave de Tavily es de la plataforma, no del comercio. Por
  // eso acá no hay rama de BYOK como en los tokens.
  const costUsd = toolBreakdown.costUsd
  const period = requestedPeriod || getCurrentPeriod()

  // El callId por defecto nombra la herramienta: una operación puede hacer una
  // búsqueda y una extracción, y son dos llamadas distintas que tienen que
  // convivir sin que el índice único descarte la segunda como reintento.
  const llamada = callId || `tool:${toolBreakdown.tool}`

  const nuevo = await claimConsumption({
    tenantId: id,
    // Tavily/Search se pagan con credenciales de Henkart, aun cuando Gemini
    // haya corrido con BYOK. keySource identifica quién paga ESTA llamada.
    keySource: KEY_SOURCE.PLATFORM,
    tenantProviderCostUsd: costUsd,
    plan: aiProfile.plan,
    operationId,
    callId: llamada,
    period,
    metric: normalizedMetric,
    amount: 0,
    provider,
    toolBreakdown,
    // costUsd conserva el costo de tokens. La herramienta permanece en
    // toolCostUsd y tenantProviderCostUsd para que los agregados históricos
    // que leen costUsd no sumen el mismo gasto dos veces.
    costUsd: 0,
  })

  if (!nuevo) return

  if (costUsd > 0) {
    try {
      await ensureUsageDocument({ tenantId: id, period })
      await AiUsage.updateOne(
        { tenantId: id, period },
        { $inc: { estimatedCostUsd: costUsd }, $set: { lastActivityAt: new Date() } },
      ).setOptions({ tenantId: id })
    } catch (error) {
      logger.warn('[AI BUDGET] No se pudo registrar el costo de la herramienta', {
        tenantId: id,
        tool: toolBreakdown.tool,
        error: error.message,
      })
    }

    // Tokens en cero: el disyuntor de volumen no se toca, el de plata sí.
    await registerPlatformConsumption({ tokens: 0, costUsd, period }).catch(error => {
      logger.warn('[AI BUDGET] No se pudo registrar el gasto de plataforma de la herramienta', {
        tenantId: id,
        tool: toolBreakdown.tool,
        error: error.message,
      })
    })
  }

  writeLedgerEntry({
    tenantId: id,
    period,
    event: LEDGER_EVENT.CONSUMED,
    operationId: ledgerKey(operationId, llamada),
    metric: normalizedMetric,
    amount: toolBreakdown.quantity,
    provider,
    keySource: KEY_SOURCE.PLATFORM,
    plan: aiProfile.plan,
    costUsd,
    tenantProviderCostUsd: costUsd,
    toolBreakdown,
    // La unidad dice qué se está contando. 'tokens' y 'units' ya existían;
    // esta es la tercera clase y mezclarla con las otras dos haría que el
    // reporte sume créditos de Tavily con análisis de mercado.
    unit: 'toolCalls',
  })
}

/**
 * Registra un intento de proveedor de imagen que falló sin contabilizarlo
 * como consumo. Es una fila de observabilidad durable, no una reserva ni un
 * movimiento del ledger: ok=false y costo cero.
 *
 * La clave única por operación/proveedor evita duplicar el mismo intento en
 * reintentos del controlador.
 */
export const recordImageProviderFailure = async ({
  tenantId,
  operationId,
  provider,
  requestedProvider = null,
  requestedModel = null,
  model = null,
  errorCode = 'IMAGE_PROVIDER_FAILED',
  statusCode = null,
  callId = null,
} = {}) => {
  const id = clean(tenantId)
  const operation = clean(operationId)
  const actualProvider = clean(provider).toLowerCase()

  if (!id || !operation || !actualProvider) return false

  try {
    const operationRow = await AiOperation.findOne({ tenantId: id, operationId: operation })
      .setOptions({ tenantId: id })
      .lean()
    const safeCode = String(errorCode || 'IMAGE_PROVIDER_FAILED')
      .replace(/[^a-zA-Z0-9_.:-]/g, '_')
      .slice(0, 96)
    const status = Number(statusCode)
    const durableCallId = clean(callId) || `image-edit-attempt:${actualProvider}`

    await AiProviderCall.create({
      tenantId: id,
      operationId: operation,
      callId: durableCallId,
      period: operationRow?.period || getCurrentPeriod(),
      metric: AI_METRICS.IMAGE_EDITS,
      requestedProvider: clean(requestedProvider) || actualProvider,
      provider: actualProvider,
      requestedModel: clean(requestedModel) || null,
      actualModel: clean(model) || null,
      costCurrency: 'USD',
      tenantProviderCostCurrency: 'USD',
      costUsd: 0,
      tenantProviderCostUsd: 0,
      keySource: KEY_SOURCE.PLATFORM,
      plan: operationRow?.plan || null,
      ok: false,
      errorCode:
        Number.isFinite(status) && status > 0 ? `${safeCode}:HTTP_${status}` : safeCode,
    })

    return true
  } catch (error) {
    if (error?.code === 11000) return false
    logger.warn('[AI IMAGE ACCOUNTING] No se pudo guardar el intento fallido del proveedor', {
      tenantId: id,
      operationId: operation,
      provider: actualProvider,
      error: error.message,
    })
    return false
  }
}

/**
 * Registra la llamada durable de un proveedor de generación de imágenes.
 *
 * La reserva de imageEdits ya liquidó la cuota y el costo estimado en el
 * camino normal. Esta función agrega AiProviderCall como respaldo durable para
 * reconstruir el ledger si su escritura asíncrona falla.
 *
 * En el único caso en que la imagen ya se generó pero la reserva del proveedor
 * real fue denegada (fallback entre proveedores), forceCharge liquida el gasto
 * ocurrido: no se puede deshacer una inferencia entregada al cliente.
 */
export const recordImageProviderCall = async ({
  tenantId,
  operationId,
  provider,
  requestedProvider = null,
  requestedModel = null,
  model = null,
  forceCharge = false,
} = {}) => {
  const id = clean(tenantId)
  const operation = clean(operationId)
  const actualProvider = clean(provider).toLowerCase()

  if (!id || !operation || !actualProvider) return false

  try {
    const operationRow = await AiOperation.findOne({
      tenantId: id,
      operationId: operation,
    })
      .setOptions({ tenantId: id })
      .lean()

    // La reserva de imágenes usa una clave por intento. Buscar solo por la
    // operationId lógica deja afuera el asiento real, hace que se pierda la
    // tarifa congelada y puede impedir reconstruir el ledger.
    const ledgerBaseFilter = {
      tenantId: id,
      metric: AI_METRICS.IMAGE_EDITS,
      event: LEDGER_EVENT.CONSUMED,
      unit: 'units',
    }

    // Primero el intento actual: nunca permitir que un asiento legacy o de
    // otra ejecución gane por el orden natural de MongoDB.
    let existingLedger = operationRow?.attemptId
      ? await AiConsumptionLedger.findOne({
          ...ledgerBaseFilter,
          operationId: {
            $regex: `^${escapeRegex(`${operation}:attempt:${operationRow.attemptId}`)}(?::|$)`,
          },
        })
          .setOptions({ tenantId: id })
          .lean()
      : null

    // Compatibilidad con operaciones históricas anteriores a attemptId.
    if (!existingLedger) {
      existingLedger = await AiConsumptionLedger.findOne({
        ...ledgerBaseFilter,
        operationId: operation,
      })
        .setOptions({ tenantId: id })
        .lean()
    }

    const profile = await loadTenantAiProfile(id)

    const period = operationRow?.period || existingLedger?.period || getCurrentPeriod()
    const quantity = Math.max(1, Math.round(Number(operationRow?.amount) || Number(existingLedger?.amount) || 1))

    // Si la reserva ya escribió el libro, su tarifa congelada manda. No se
    // vuelve a consultar el catálogo para una operación histórica.
    const unitBreakdown = existingLedger
      ? {
          provider: existingLedger.provider || actualProvider,
          model: existingLedger.model || model || null,
          quantity,
          unitLabel: existingLedger.unitLabel || 'image',
          unitCostUsd:
            existingLedger.unitCostUsd ??
            Number(existingLedger.costUsd || 0) / quantity,
          costUsd: Number(existingLedger.costUsd || 0),
          pricingUnit: existingLedger.unitPricingUnit || 'image',
          source: existingLedger.unitPricingSource || 'legacy_ledger',
          sourceUrl: existingLedger.unitSourceUrl || null,
          estimated: existingLedger.unitPricingEstimated ?? true,
          fallback: Boolean(existingLedger.unitPricingFallback),
          pricingVersion: existingLedger.pricingVersion || null,
        }
      : getUpfrontPricing(AI_METRICS.IMAGE_EDITS, quantity, actualProvider, model)

    if (!unitBreakdown || !Number.isFinite(Number(unitBreakdown.costUsd)) || unitBreakdown.costUsd < 0) {
      logger.error('[AI IMAGE ACCOUNTING] No hay tarifa válida para registrar la generación', {
        tenantId: id,
        operationId: operation,
        provider: actualProvider,
      })
      return false
    }

    const costUsd = Number(unitBreakdown.costUsd)
    const callRegistered = await claimConsumption({
      tenantId: id,
      operationId: operation,
      callId: CALL_ID.MAIN,
      period,
      metric: AI_METRICS.IMAGE_EDITS,
      amount: quantity,
      requestedProvider: requestedProvider || actualProvider,
      provider: actualProvider,
      requestedModel: requestedModel || unitBreakdown.model,
      actualModel: model || unitBreakdown.model,
      unitBreakdown,
      costUsd,
      tenantProviderCostUsd: costUsd,
      keySource: KEY_SOURCE.PLATFORM,
      plan: operationRow?.plan || profile?.plan || 'starter',
    })

    // El índice único de AiProviderCall ganó la carrera: esta imagen ya quedó
    // registrada. No se tocan contadores ni el ledger por segunda vez.
    if (!callRegistered) return false

    const mustCharge = forceCharge && !existingLedger

    if (mustCharge) {
      // La reserva del proveedor real fue denegada DESPUÉS de generar la
      // imagen. El gasto ocurrió igualmente: contabilizarlo sin volver a
      // consultar el presupuesto sería mentir sobre el costo real.
      await ensureUsageDocument({ tenantId: id, period })
      // También lo que cuesta por encima de la base: la imagen la hizo este motor.
      const extraCredits = getExtraCredits(AI_METRICS.IMAGE_EDITS, costUsd, quantity)

      await AiUsage.updateOne(
        { tenantId: id, period },
        {
          $inc: {
            [counterPath(AI_METRICS.IMAGE_EDITS)]: quantity,
            ...(extraCredits > 0 ? { [counterPath(EXTRA_CREDITS_COUNTER)]: extraCredits } : {}),
            ...(costUsd > 0 ? { estimatedCostUsd: costUsd } : {}),
          },
          $set: { lastActivityAt: new Date() },
        },
      ).setOptions({ tenantId: id })

      if (costUsd > 0) {
        await registerPlatformConsumption({ tokens: 0, costUsd, period })
      }

      // La llamada durable ya existe; el ledger puede reponerse desde ella.
      // La escritura habitual sigue sin bloquear la respuesta del comercio.
      writeLedgerEntry({
        tenantId: id,
        period,
        event: LEDGER_EVENT.CONSUMED,
        operationId: operation,
        metric: AI_METRICS.IMAGE_EDITS,
        amount: quantity,
        unit: 'units',
        model: unitBreakdown.model,
        provider: actualProvider,
        keySource: KEY_SOURCE.PLATFORM,
        plan: operationRow?.plan || profile?.plan || 'starter',
        costUsd,
        tenantProviderCostUsd: costUsd,
        unitBreakdown,
      })
    }

    return true
  } catch (error) {
    // La imagen ya está generada. Un fallo de registro no debe convertir una
    // respuesta entregable en un 500; AiProviderCall/ledger dejan trazas y la
    // auditoría operativa debe alertar para reintento.
    logger.error('[AI IMAGE ACCOUNTING] No se pudo registrar la llamada de imagen', {
      tenantId: id,
      operationId: operation,
      provider: actualProvider,
      forceCharge,
      error: error.message,
    })
    return false
  }
}

export const recordTokenSpend = async ({
  tenantId,
  metric,
  // Ver recordAiConsumption: el objeto entero de readUsage(), y los sueltos
  // ganan si se informan.
  usage = null,
  model = usage?.model ?? null,
  inputTokens = usage?.inputTokens ?? null,
  outputTokens = usage?.outputTokens ?? null,
  totalTokens = usage?.totalTokens ?? null,
  profile = null,
  period: requestedPeriod = null,
  // La misma clave que devolvió reserveAiBudget. El evento distingue la fila,
  // así que reserva y consumo de una operación conviven; dos consumos de la
  // misma operación son un reintento y el índice los descarta.
  operationId = null,
  // Cuál de las llamadas de la operación. El default cubre el caso de siempre
  // —una operación, una llamada— sin que ningún llamador cambie.
  callId = CALL_ID.MAIN,
  provider = null,
  requestedProvider = null,
  requestedModel = null,
  // La llamada usó la clave de Henkart, tenga el comercio la suya o no. Mismo sentido que
  // en reserveAiBudget. El perfil dice qué clave usa el comercio, no cuál usó ESTA
  // llamada: el optimizador de la edición de imágenes siempre corre con la de Henkart, y
  // con el comercio en su propia clave ese gasto quedaba en cero y como suyo.
  forcePlatformBilling = false,
}) => {
  const normalizedMetric = normalizeMetric(metric)
  const id = clean(tenantId)

  if (!normalizedMetric || !id) return

  const { model: usedModel, pricingFallback } = resolvePricingModel(model, {
    tenantId: clean(tenantId),
    metric: normalizeMetric(metric),
  })

  const breakdown = computeCostUsd({
    model: usedModel,
    inputTokens,
    outputTokens,
    cachedInputTokens: usage?.cachedInputTokens ?? null,
    serviceTier: usage?.serviceTier ?? null,
    totalTokens,
    metric: normalizedMetric,
  })

  avisarResidual(breakdown, { tenantId: id, metric: normalizedMetric, model: usedModel })
  avisarEstimacion(breakdown, {
    tenantId: id,
    metric: normalizedMetric,
    model: usedModel,
    operationId,
  })

  if (breakdown.totalTokens <= 0) return

  const aiProfile = profile || (await loadTenantAiProfile(id))
  const keySource = forcePlatformBilling ? KEY_SOURCE.PLATFORM : aiProfile.keySource
  const isByok = keySource === KEY_SOURCE.TENANT

  // LAS DOS MITADES DEL COSTO, QUE NO SON LA MISMA PLATA.
  //
  //   platformCostUsd        lo que paga Henkart. Cero con key del comercio.
  //   tenantProviderCostUsd  lo que el proveedor le cobra a ESA key, sin
  //                          importar de quién sea.
  //
  // Con key de plataforma los dos números coinciden. Con key propia, el
  // primero es cero y el segundo no — y ese segundo no se calculaba en ningún
  // lado, así que un comercio con su propia key no tenía forma de saber cuánto
  // estaba gastando. El consumo se registraba y el costo desaparecía.
  const tenantProviderCostUsd = breakdown.costUsd
  const costUsd = isByok ? 0 : tenantProviderCostUsd
  const period = requestedPeriod || getCurrentPeriod()

  // Antes de este punto no se tocó nada. Medido contra una base real, sin este
  // candado dos llamadas con la misma clave dejaban AiPlatformUsage.tokens en
  // 3000 sobre 1500 realmente gastados — y ese contador es el que mide el
  // disyuntor de plataforma, así que un reintento podía dispararlo antes de
  // tiempo y dejar sin IA a todos los comercios.
  const nuevo = await claimConsumption({
    tenantId: id,
    // Congelados acá también: esta fila es el respaldo desde el que se
    // reconstruye la del libro si aquella se pierde.
    keySource,
    plan: aiProfile.plan,
    operationId,
    callId,
    period,
    metric: normalizedMetric,
    amount: breakdown.totalTokens,
    requestedProvider: requestedProvider || provider,
    provider,
    requestedModel,
    // El modelo que EFECTIVAMENTE respondió. Es el dato que explica una factura
    // rara: se pide gemini-3.8-flash, el fallback entrega 3.1-flash-lite, y lo
    // que se paga es lo segundo.
    actualModel: breakdown.price?.model || usedModel,
    breakdown,
    usage,
    costUsd,
    tenantProviderCostUsd,
    pricingFallback,
  })

  if (!nuevo) return

  // UN SOLO CAMINO PARA BYOK, Y ESTE BLOQUE ESTABA DETRÁS DE `if (costUsd > 0)`.
  //
  // Con key propia el costo para Henkart es cero, así que el bloque entero se
  // salteaba y byokTokens NUNCA se incrementaba — mientras que
  // recordAiConsumption sí lo hacía. Dos funciones que registran el mismo tipo
  // de consumo y llevaban contabilidades distintas del mismo campo.
  //
  // El único llamador de recordTokenSpend es visión, así que el hueco es
  // latente y no vivo: todavía no hubo un análisis de imagen con key del
  // comercio. Latente hasta que alguien active BYOK y su consumo de visión
  // desaparezca sin dejar rastro.
  //
  // La condición pasa a ser "¿hubo algo que registrar?" en vez de "¿le costó
  // plata a Henkart?", que son preguntas distintas.
  if (costUsd > 0 || isByok) {
    try {
      await ensureUsageDocument({ tenantId: id, period })
      await AiUsage.updateOne(
        { tenantId: id, period },
        {
          $inc: {
            ...(costUsd > 0 ? { estimatedCostUsd: costUsd } : {}),
            // Mismo campo y mismo criterio que recordAiConsumption. Acá no
            // hace falta preguntar si la métrica es de tokens: esta función
            // solo registra tokens, eso dice su nombre y eso calcula.
            ...(isByok ? { byokTokens: breakdown.totalTokens } : {}),
          },
          $set: { lastActivityAt: new Date() },
        },
      ).setOptions({ tenantId: id })
    } catch (error) {
      logger.warn('[AI BUDGET] No se pudo registrar el costo de tokens', {
        tenantId: id,
        metric: normalizedMetric,
        period,
        error: error.message,
      })
    }
  }

  if (!isByok) {
    await registerPlatformConsumption({
      tokens: breakdown.totalTokens,
      costUsd,
      period,
    }).catch(error => {
      logger.warn('[AI BUDGET] No se pudo registrar consumo de plataforma', {
        tenantId: id,
        metric: normalizedMetric,
        period,
        error: error.message,
      })
    })
  }

  writeLedgerEntry({
    tenantId: id,
    period,
    event: LEDGER_EVENT.CONSUMED,
    operationId: ledgerKey(operationId, callId),
    metric: normalizedMetric,
    amount: breakdown.totalTokens,
    unit: 'tokens',
    model: breakdown.price.model || model,
    provider,
    keySource,
    plan: aiProfile.plan,
    breakdown,
    costUsd,
    // Con key propia costUsd es cero y esto no: sin pasarlo, el libro decía que
    // el análisis no le había costado nada al comercio.
    tenantProviderCostUsd,
  })
}

// ─── RESERVAS COLGADAS ──────────────────────────────────────────────────────

/** Entero positivo de entorno, o el default medido. Nada fijo a mano. */
const envPositiveInt = (name, fallback) => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/**
 * Cuánto puede estar corriendo una operación antes de considerarla muerta.
 *
 * Tiene que ser holgado: la operación más lenta medida es un análisis de
 * mercado, que llegó a 116 segundos cuando el modelo estaba saturado y hubo
 * que esperar la cadena de respaldo. Treinta minutos deja margen de sobra y
 * sigue siendo mucho menos que el mes que el cupo quedaría tomado.
 *
 * Barrer de más tiene un costo real y acotado: si la operación seguía viva y
 * termina después, el cupo ya se devolvió y el comercio se lleva ese mensaje
 * gratis. Barrer de menos deja al comercio pagando algo que nunca recibió,
 * hasta que cambie el mes. Por eso el umbral es generoso y el sesgo, a esperar.
 */
const STALE_AFTER_MS = envPositiveInt('AI_STALE_OPERATION_MS', 30 * 60 * 1000)

/** Cuántas se barren por ciclo. Un tope evita que un incidente viejo monopolice. */
const STALE_BATCH = envPositiveInt('AI_STALE_OPERATION_BATCH', 200)

/**
 * Devuelve el cupo de las operaciones que quedaron corriendo para siempre.
 *
 * Una operación entra en 'running' cuando se reserva el cupo y sale cuando se
 * registra el consumo o se devuelve la reserva. Si el proceso muere en el
 * medio —un deploy a mitad de una llamada, un timeout del contenedor, un
 * crash— no pasa ninguna de las dos cosas: el comercio queda pagando un
 * mensaje que nunca se envió, y nada lo devuelve hasta que cambia el mes.
 *
 * Esta función es la razón por la que AiOperation existe como colección
 * separada y no como una vista derivada del ledger: encontrar estas
 * operaciones es un índice sobre (status, startedAt), y derivarlo del ledger
 * sería una agregación buscando reservas sin su consumo ni su devolución.
 *
 * NO duplica la lógica de devolución: llama a refundAiBudget, que ya tiene el
 * reclamo atómico. Dos barredoras corriendo a la vez —dos instancias del
 * servidor— no pueden devolver la misma reserva dos veces, por el mismo
 * mecanismo que protege a los refunds normales.
 *
 * @param {Object} [params]
 * @param {number} [params.olderThanMs]
 * @param {number} [params.limit]
 * @returns {Promise<{found:number, swept:number}>}
 */
export const sweepStaleOperations = async ({
  olderThanMs = STALE_AFTER_MS,
  limit = STALE_BATCH,
} = {}) => {
  const corte = new Date(Date.now() - olderThanMs)

  const colgadas = await AiOperation.find({
    status: AI_OPERATION_STATUS.RUNNING,
    startedAt: { $lt: corte },
  })
    .sort({ startedAt: 1 })
    .limit(limit)
    .select('tenantId operationId metric amount period startedAt feature')
    .setOptions({ ignoreTenant: true, platformScope: 'worker:stale-ai-operations' })
    .lean()

  if (colgadas.length === 0) return { found: 0, swept: 0 }

  let swept = 0

  for (const operacion of colgadas) {
    try {
      await refundAiBudget({
        tenantId: operacion.tenantId,
        metric: operacion.metric,
        amount: operacion.amount || 1,
        period: operacion.period,
        operationId: operacion.operationId,
      })

      swept += 1
    } catch (error) {
      logger.warn('[AI SWEEP] No se pudo devolver una reserva colgada', {
        tenantId: String(operacion.tenantId),
        operationId: operacion.operationId,
        error: error.message,
      })
    }
  }

  // Nivel warn y no info: que haya reservas colgadas significa que algo se
  // murió a mitad de camino. El barrido arregla la plata, no la causa.
  logger.warn('[AI SWEEP] Reservas colgadas devueltas', {
    found: colgadas.length,
    swept,
    olderThanMinutes: Math.round(olderThanMs / 60000),
    features: [...new Set(colgadas.map(o => o.feature).filter(Boolean))],
  })

  return { found: colgadas.length, swept }
}

let sweepInterval = null

/**
 * Arranca el barrido periódico.
 *
 * Vive acá y no en src/workers/ a propósito: es lógica de presupuesto —decide
 * devolver plata— y su cuerpo son diez líneas que llaman a refundAiBudget, que
 * está en este mismo archivo. Un archivo aparte separaría la decisión de
 * devolver del resto de las reglas de cobro.
 */
export const startStaleOperationSweeper = ({ logger: log = logger } = {}) => {
  if (process.env.AI_STALE_SWEEPER_ENABLED === 'false') {
    log.info?.('[AI SWEEP] Barrido de reservas colgadas deshabilitado')
    return
  }

  if (sweepInterval) return

  // Cada quince minutos. No hace falta más: el daño de una reserva colgada es
  // cupo tomado durante el mes, no una urgencia de segundos.
  const intervalMs = envPositiveInt('AI_STALE_SWEEP_INTERVAL_MS', 15 * 60 * 1000)

  // UNA PASADA AL ARRANCAR, y es lo que hace que esto sirva de verdad.
  //
  // El intervalo se reinicia en cada deploy. Verificado en producción: dos
  // operaciones quedaron 67 y 59 minutos en 'running' con la barredora
  // desplegada y funcionando —su consulta las encontraba— porque entre deploy
  // y deploy el tick de quince minutos nunca llegó a dispararse. En un
  // servicio que se reinicia seguido, un timer largo sin pasada inicial es un
  // timer que no corre nunca.
  //
  // Va con un retraso corto y no en el instante cero: al arrancar hay
  // conexiones abriéndose y migraciones corriendo, y este barrido no tiene
  // ninguna urgencia de segundos.
  const arranqueMs = envPositiveInt('AI_STALE_SWEEP_ON_START_MS', 60 * 1000)

  const primeraPasada = setTimeout(() => {
    pasadaProgramada(TRABAJO.OPERACIONES_COLGADAS, sweepStaleOperations, intervalMs).catch(
      error => {
        log.error?.('[AI SWEEP] El barrido de arranque falló', { error: error.message })
      },
    )
  }, arranqueMs)

  primeraPasada.unref?.()

  sweepInterval = setInterval(() => {
    pasadaProgramada(TRABAJO.OPERACIONES_COLGADAS, sweepStaleOperations, intervalMs).catch(
      error => {
        log.error?.('[AI SWEEP] El barrido falló', { error: error.message })
      },
    )
  }, intervalMs)

  // No mantiene vivo el proceso: si no queda nada más que hacer, que Node
  // pueda salir.
  sweepInterval.unref?.()

  log.info?.('[AI SWEEP] Barrido de reservas colgadas iniciado', {
    intervalMinutes: Math.round(intervalMs / 60000),
    staleAfterMinutes: Math.round(STALE_AFTER_MS / 60000),
  })

  anunciarFrenos(log)
}

/**
 * Qué frenos quedaron armados, al arrancar.
 *
 * Los dos techos se configuran por variable de entorno y no había forma de
 * saber cuáles estaban puestos sin leer el panel o esperar a que cortaran.
 * "¿Está activo el techo en dólares?" se contestaba deduciendo, y el modo de
 * falla es silencioso: una variable mal escrita deja el freno apagado y todo
 * se ve exactamente igual hasta la factura.
 *
 * Una línea en el arranque lo vuelve verificable desde los logs del servicio.
 */
const anunciarFrenos = (log = logger) => {
  const tokens = getPlatformMonthlyTokenBudget()
  const usd = getPlatformMonthlyUsdBudget()

  log.info?.('[AI BUDGET] Frenos de plataforma', {
    ia: isPlatformAiDisabled() ? 'APAGADA' : 'prendida',
    tokenBudget: tokens === UNLIMITED ? 'sin techo' : tokens,
    usdBudget: usd === UNLIMITED ? 'sin techo' : usd,
    // Con los dos sin techo no hay disyuntor. Es una decisión válida, y
    // conviene que se lea como tal y no como un olvido.
    disyuntor: tokens === UNLIMITED && usd === UNLIMITED ? 'APAGADO' : 'armado',
  })
}

export const stopStaleOperationSweeper = () => {
  if (sweepInterval) {
    clearInterval(sweepInterval)
    sweepInterval = null
  }
}

/**
 * Chequeo sin reservar, para el middleware de ruta: corta temprano al que ya
 * está sin cupo o sin suscripción, sin duplicar el contador que después
 * incrementa el servicio.
 */
export const checkAiEntitlement = async ({
  tenantId,
  metric,
  profile = null,
  forcePlatformBilling = false,
}) => {
  const normalizedMetric = normalizeMetric(metric)
  const id = clean(tenantId)

  if (!normalizedMetric || !id) {
    return { allowed: false, reason: DENY_REASONS.NO_API_KEY, metric: normalizedMetric }
  }

  const aiProfile = profile || (await loadTenantAiProfile(id))
  const subscription = getSubscriptionState(aiProfile)
  const tenantPolicy = await getTenantAiPolicy(id)

  const limit = resolveEffectiveLimit({
    plan: aiProfile.plan,
    metric: normalizedMetric,
    keySource: aiProfile.keySource,
    tenantShare: tenantPolicy.share,
    priceArs: aiProfile.planPriceArs,
  })

  if (!subscription.entitled) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.SUBSCRIPTION,
      detail: subscription.reason,
      profile: aiProfile,
    })
  }

  if (aiProfile.keySource === KEY_SOURCE.NONE) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.NO_API_KEY,
      profile: aiProfile,
    })
  }

  // El mismo interruptor que en la reserva, en el mismo lugar del orden: acá no
  // se reserva nada, solo hace que el rechazo llegue en el borde de la ruta en
  // vez de adentro del servicio, que es para lo que existe este chequeo.
  //
  // Tiene que estar en los DOS lugares. Este no cubre al agente —entra por
  // WhatsApp, sin pasar por el middleware— y el de la reserva no le ahorra al
  // comercio el trabajo previo de la ruta.
  if (tenantPolicy.suspended) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.TENANT_SUSPENDED,
      detail: tenantPolicy.suspendedReason || undefined,
      profile: aiProfile,
    })
  }

  if (isPlatformAiDisabled()) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.PLATFORM_DISABLED,
      profile: aiProfile,
    })
  }

  if (aiProfile.keySource === KEY_SOURCE.TENANT) {
    return {
      allowed: true,
      metric: normalizedMetric,
      limit: UNLIMITED,
      unlimited: true,
      byok: true,
      keySource: aiProfile.keySource,
      plan: aiProfile.plan,
    }
  }

  const platformBudget = await evaluatePlatformBudget()

  if (platformBudget.exhausted) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used: 0,
      reason: DENY_REASONS.PLATFORM_BUDGET,
      detail: platformBudget.reason,
      profile: aiProfile,
    })
  }

  if (limit === UNLIMITED) {
    return {
      allowed: true,
      metric: normalizedMetric,
      limit: UNLIMITED,
      unlimited: true,
      keySource: aiProfile.keySource,
      plan: aiProfile.plan,
    }
  }

  const usage = await AiUsage.findOne({ tenantId: id, period: getCurrentPeriod() })
    .setOptions({ tenantId: id })
    .lean()

  const used = readCounter(usage, normalizedMetric)

  // La misma bolsa que la reserva: sin esto, este chequeo dejaría pasar una operación
  // que la reserva va a rechazar, y el rechazo llegaría tarde y con otro mensaje.
  const credits = resolveCredits({
    plan: aiProfile.plan,
    tenantShare: tenantPolicy.share,
    priceArs: aiProfile.planPriceArs,
    allowance: aiProfile.allowance,
  })
  const creditCost = getCreditCost(normalizedMetric)
  const creditsUsed = creditsUsedBy(usage, credits)

  if (creditCost > 0 && creditsUsed + creditCost > credits.limit) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit: credits.limit,
      used: creditsUsed,
      reason: DENY_REASONS.CREDITS,
      profile: aiProfile,
      forcePlatformBilling,
    })
  }

  if (used >= limit) {
    return buildDeniedResult({
      metric: normalizedMetric,
      limit,
      used,
      reason: DENY_REASONS.METRIC_LIMIT,
      profile: aiProfile,
    })
  }

  return {
    allowed: true,
    metric: normalizedMetric,
    limit,
    used,
    remaining: Math.max(0, limit - used),
    unlimited: false,
    keySource: aiProfile.keySource,
    plan: aiProfile.plan,
  }
}

// ─── Lectura para el panel ───────────────────────────────

/**
 * Estado completo del mes: todas las métricas, el plan, la suscripción y de
 * qué key sale el gasto. Es lo que necesita el admin para entender por qué
 * la IA dejó de responder, sin tener que preguntar.
 */
export const getAiBudgetSnapshot = async tenantId => {
  const id = clean(tenantId)
  const period = getCurrentPeriod()

  const profile = await loadTenantAiProfile(id)
  const usage = await AiUsage.findOne({ tenantId: id, period }).setOptions({ tenantId: id }).lean()
  const selfLimits = await loadAgentSelfLimits(id)
  const tenantPolicy = await getTenantAiPolicy(id)

  // El desglose sale del LIBRO, no de este contador, y es la misma función que
  // alimenta la pantalla de plataforma: un solo número para los dos lados.
  //
  // El contador no sirve para esto aunque tenga el total: no distingue tokens
  // de llamadas a herramientas, y esa distinción es justamente la que explica
  // el gasto. Si el libro no contesta, el panel sigue mostrando el total —que
  // es el dato importante— sin el detalle.
  const breakdown = await getTenantConsumptionBreakdown(id, period).catch(error => {
    logger.warn('No se pudo leer el desglose de consumo del comercio', {
      tenantId: id,
      period,
      error: error.message,
    })
    return null
  })

  // Los topes del snapshot pasan por la misma resolución que el cobro: si el
  // panel mostrara "sin límite" y el medidor cortara igual, el comercio no
  // tendría forma de entender por qué se le apagó el asistente.
  //
  // La fracción asignada a este comercio entra por el mismo motivo, y es la
  // parte fácil de olvidar: bajársela y que el panel siguiera mostrando el
  // tope viejo reproduciría exactamente ese problema, pero solo para el
  // comercio acotado — o sea, para el único que iba a chocar contra el tope.
  const limits = AI_METRIC_LIST.reduce((acc, metric) => {
    acc[metric] = resolveEffectiveLimit({
      plan: profile.plan,
      metric,
      keySource: profile.keySource,
      tenantShare: tenantPolicy.share,
      priceArs: profile.planPriceArs,
    })
    return acc
  }, {})
  const subscription = getSubscriptionState(profile)
  const credits = resolveCredits({
    plan: profile.plan,
    tenantShare: tenantPolicy.share,
    priceArs: profile.planPriceArs,
    allowance: profile.allowance,
  })
  // Con el cobro a mitad de mes, la bolsa se agranda en lo gastado antes del cobro, que
  // salió del cupo anterior (cargarCupoDelPeriodo). El panel muestra este cupo solo: lo
  // gastado desde el cobro contra lo del plan, no los dos cupos sumados.
  const antesDelCobro = getPreChargeSpend(profile.allowance).credits
  const creditsLimit = credits.limit - antesDelCobro
  const creditsUsed = Math.max(0, creditsUsedBy(usage, credits) - antesDelCobro)
  const creditsRemaining = Math.max(0, creditsLimit - creditsUsed)

  // Se acota a cero por el cruce del despliegue: una edición reservada por la
  // versión vieja (que no cobraba al reservar) y devuelta por la nueva (que sí
  // descuenta) resta una plata que nunca se sumó. Son centavos y una ventana de
  // minutos, pero un total negativo en el panel se lee como un error de la
  // plataforma, no como el redondeo que es.
  const costoUsd = Math.max(0, Number(usage?.estimatedCostUsd || 0))
  const fxQuote = await getUsdToArsQuote()
  const usdToArs = Number(fxQuote?.rate)
  if (!Number.isFinite(usdToArs) || usdToArs <= 0) {
    throw new Error('No se puede mostrar el costo de IA: la cotización USD/ARS es inválida.')
  }

  const metrics = AI_METRIC_LIST.reduce((acc, metric) => {
    const planLimit = limits[metric]

    // ...y por el mismo autolímite. Esta línea faltaba: el cobro aplicaba el
    // autolímite del comercio (reserveAiBudget → applyLimitOverride) y el
    // panel seguía mostrando el tope del plan, así que quien se ponía un
    // freno de 2.000 mensajes veía "10K" y se quedaba sin asistente en 2.000
    // sin ninguna explicación a la vista.
    const propio = applyLimitOverride(planLimit, selfLimits[metric] ?? null)
    const used = readCounter(usage, metric)

    // Lo que le queda de verdad: la bolsa es compartida, así que gastar en una función
    // achica lo disponible en las otras. Sin esto el panel mostraría cupos enteros que
    // la reserva ya no puede cumplir.
    const creditCost = credits.metrics.includes(metric) ? getCreditCost(metric) : 0
    // Los tokens no descuentan créditos, pero el asistente no gasta más de los que
    // alcanzan para los mensajes que le quedan.
    const queda =
      metric === AI_METRICS.AGENT_TOKENS && credits.metrics.includes(AI_METRICS.AGENT_MESSAGES)
        ? creditsRemaining * TOKENS_PER_MESSAGE
        : creditCost > 0
          ? Math.floor(creditsRemaining / creditCost)
          : null
    const limit = queda !== null && propio !== UNLIMITED ? Math.min(propio, used + queda) : propio

    acc[metric] = {
      label: AI_METRIC_LABELS[metric],
      used,
      limit,
      // Ilimitado lo decide el tope, no lo que queda: cuando la bolsa no alcanza para
      // una más, el límite da cero, que es también el valor de UNLIMITED.
      unlimited: propio === UNLIMITED,
      remaining: propio === UNLIMITED ? null : Math.max(0, limit - used),
      // El tope del plan viaja aparte para que el panel pueda decir de dónde
      // sale el recorte. Sin esto, un tope más bajo que el contratado se lee
      // como un error de facturación.
      planLimit,
      selfLimited: propio !== planLimit,
      creditCost,
      // Una edición de imagen descuenta según el motor: el costo de arriba es el mínimo.
      creditCostVaries: metric === AI_METRICS.IMAGE_EDITS && creditCost > 0,
    }

    return acc
  }, {})

  return {
    period,
    plan: profile.plan,
    subscription: {
      status: subscription.status,
      entitled: subscription.entitled,
      reason: subscription.reason,
      trialEndsAt: profile.trialEndsAt,
    },
    credentials: {
      source: profile.keySource,
      byokEnabled: profile.byokEnabled,
      byokAllowed: profile.byokAllowed,
      hasTenantKey: profile.hasTenantKey,
    },
    // La bolsa del mes. `contracted` es lo que incluye su plan: si Henkart se lo bajó, el
    // comercio tiene que poder leerlo, porque el checkout le prometió ese número.
    credits: {
      used: creditsUsed,
      limit: creditsLimit,
      remaining: creditsRemaining,
      contracted: getPlanCredits(profile.plan, { priceArs: profile.planPriceArs }),
      // Con la misma regla con la que el medidor pasa a la clave del comercio: el panel
      // le ofrece conectarla cuando de verdad la va a usar.
      // Cómo se habilita su cupo este mes y qué parte del plan le toca: el panel
      // explica con esto por qué la bolsa es más chica que la del plan.
      allowance: {
        mode: profile.allowance?.mode || PERIOD_ALLOWANCE.UNRESTRICTED,
        fraction: profile.allowance?.fraction ?? 1,
      },
      planExhausted: isIncludedPlanExhausted({
        creditsRemaining,
        usdCap: applyPeriodAllowanceToUsdCap(
          getSharedKeyTenantUsdCap({
            plan: profile.plan,
            priceArs: profile.planPriceArs,
            share: tenantPolicy.share,
            usdCap: tenantPolicy.usdCap,
          }),
          profile.allowance,
        ),
        usdSpent: Number(usage?.estimatedCostUsd || 0) + Number(usage?.reservedCostUsd || 0),
      }),
    },
    metrics,
    // La suspensión viaja al panel del comercio. Sin esto, el panel mostraría
    // cupo disponible y el asistente no respondería: el comercio abriría un
    // ticket para que le expliquen algo que ya estaba decidido y escrito.
    //
    // Va el motivo pero no quién lo decidió: eso es para adentro.
    suspended: tenantPolicy.suspended,
    suspendedReason: tenantPolicy.suspendedReason,
    estimatedCostUsd: costoUsd,
    // EL MISMO COSTO EN PESOS, Y CALCULADO ACÁ Y NO EN EL FRONT.
    //
    // Usa exactamente la misma resolución que el reporte de margen: override
    // del panel, entorno y BCRA REF como respaldo. Se agrega procedencia para
    // que la conversión en pesos sea auditable desde el panel.
    estimatedCostArs: Math.round(costoUsd * usdToArs),
    usdToArs,
    usdToArsQuote: {
      source: fxQuote.source || null,
      sourceUrl: fxQuote.sourceUrl || null,
      rateType: fxQuote.rateType || null,
      effectiveDate: fxQuote.effectiveDate || null,
      capturedAt: fxQuote.capturedAt || null,
      historical: Boolean(fxQuote.historical),
      verified: Boolean(fxQuote.verified),
    },
    /**
     * De dónde sale la plata, en serio.
     *
     * El panel mostraba el costo con la leyenda «estimación sobre los tokens
     * consumidos» y era falso: medido en producción, los tokens eran el 1,7% y
     * las llamadas a herramientas el 98,3%. Sin este desglose el comercio no
     * tiene forma de saber qué palanca mover para gastar menos.
     *
     * Puede venir en null si el libro no respondió; el panel muestra el total
     * igual.
     */
    breakdown,
    byokTokens: Number(usage?.byokTokens || 0),
    lastActivityAt: usage?.lastActivityAt || null,
  }
}

/**
 * Snapshot legacy del análisis de imágenes.
 *
 * Mantiene exactamente la forma que ya consume ProductAnalysisPage
 * (`{ period, plan, used, limit, unlimited, remaining }`). No cambiarla acá
 * sin cambiar el panel.
 */
export const getAiUsageSnapshot = async tenantId => {
  const snapshot = await getAiBudgetSnapshot(tenantId)
  const vision = snapshot.metrics[AI_METRICS.VISION]

  return {
    period: snapshot.period,
    plan: snapshot.plan,
    used: vision.used,
    limit: vision.limit,
    unlimited: vision.unlimited,
    remaining: vision.remaining,
  }
}

export default {
  AI_METRICS,
  DENY_REASONS,
  getCurrentPeriod,
  reserveAiBudget,
  refundAiBudget,
  recordAiConsumption,
  checkAiEntitlement,
  getAiBudgetSnapshot,
  getAiUsageSnapshot,
  buildBudgetDenialMessage,
}
