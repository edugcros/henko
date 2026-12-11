/**
 * marketIntelligenceService.js
 *
 * Orquestador del Henkart Market Intelligence Agent.
 *
 * Coordina fuentes de datos (precios de tiendas, búsqueda con IA, BI interna),
 * pasa sus outputs crudos al scoring determinístico y devuelve un contrato
 * de respuesta estable.
 *
 * DOS REGLAS NO NEGOCIABLES:
 *
 * 1. El score NUNCA lo calcula un LLM. Gemini solo produce señales
 *    estructuradas; el cálculo vive en scoring/demandScoreEngine.js.
 *
 * 2. Todo consumo de Gemini pasa por aiBudgetService, igual que el agente de
 *    ventas y el análisis de imágenes. Sin esto, el análisis de mercado
 *    quemaría la key compartida sin aparecer en ningún medidor, y podría
 *    hacer saltar el disyuntor de plataforma dejando sin asistente a todos
 *    los comercios.
 */

import logger from '../../../config/logger.js'
import { resolveTextModel } from '../ai/geminiModels.js'
import { loadTenantAiProfile } from '../ai/aiCredentialsService.js'
import {
  AI_FEATURES,
  AI_METRICS,
  AI_PROVIDERS,
  reserveAiBudget,
  refundAiBudget,
  recordAiConsumption,
  recordToolSpend,
  buildBudgetDenialMessage,
} from '../ai/aiBudgetService.js'

import { getShoppingSignals } from './sources/shoppingSource.js'
import { getWebResearchSignals } from './sources/webResearchSource.js'
import { getInternalBiSignals } from './sources/internalBiSource.js'
import { calculateDemandScore, SCORING_VERSION } from './scoring/demandScoreEngine.js'
import { classifyTrend } from './scoring/trendClassifier.js'
import { calculateConfidence } from './scoring/confidenceCalculator.js'
import { calculateProfitability } from './scoring/profitabilityEngine.js'
import { buildMarketAnalysisResponse } from './schemas/marketAnalysisContract.js'
import MarketAnalysis from './schemas/MarketAnalysis.js'

/**
 * Cuánto vale un análisis guardado. Configurable porque depende del rubro: un
 * precio de electrónica se mueve más rápido que uno de indumentaria, y el
 * operador conoce su mercado mejor que este archivo.
 */
const CACHE_TTL_HOURS =
  Number(process.env.MARKET_CACHE_TTL_HOURS) > 0 ? Number(process.env.MARKET_CACHE_TTL_HOURS) : 24

/**
 * @param {Object} params
 * @param {string} params.tenantId
 * @param {string} params.product        - Producto, categoría o keyword
 * @param {string} [params.country='AR'] - Mercado objetivo (ISO-2)
 * @param {boolean} [params.forceRefresh=false]
 */
export async function analyzeMarketDemand({
  tenantId,
  product,
  country = 'AR',
  forceRefresh = false,
  costs = null,
}) {
  if (!tenantId)
    throw new Error('tenantId es requerido: el análisis nunca corre sin contexto de tenant')
  if (!product || typeof product !== 'string')
    throw new Error('product es requerido y debe ser string')

  const normalizedQuery = normalizeProductQuery(product)

  // El cache se consulta ANTES de reservar cuota: servir un análisis guardado
  // no consume Gemini, así que cobrarlo sería cobrar dos veces lo mismo.
  if (!forceRefresh) {
    // El filtro incluye scoringVersion: un análisis calculado con una
    // fórmula anterior no se sirve nunca, aunque siga dentro del TTL.
    const cached = await MarketAnalysis.findOne({
      tenantId,
      normalizedQuery,
      country,
      scoringVersion: SCORING_VERSION,
      expiresAt: { $gt: new Date() },
    })
      .setOptions({ tenantId })
      .lean()

    if (cached) {
      logger.info('[marketIntelligence] cache hit', {
        normalizedQuery,
        country,
        tenantId: String(tenantId),
      })

      // La rentabilidad NO se sirve desde cache: depende de los costos que
      // el comercio ingresó en ESTA consulta, no en la que llenó el cache.
      // Los precios de mercado sí se reutilizan — esos no cambian por quién
      // pregunta. Así el usuario puede probar varios escenarios de costo sin
      // gastar una consulta al proveedor de scraping por cada uno.
      const recalculated = costs
        ? calculateProfitability(costs, cached.rawSignals?.shopping?.priceStats || null)
        : null

      return {
        ...buildMarketAnalysisResponse({ ...cached, profitability: recalculated }),
        fromCache: true,
      }
    }
  }

  // Un solo load del perfil, reutilizado en reserva, credencial y registro:
  // loadTenantAiProfile cachea 60s, pero pasarlo explícito evita 3 lecturas.
  const profile = await loadTenantAiProfile(tenantId)

  // El guard impide seguir si ya se agotó el presupuesto de tokens de
  // análisis del mes — mismo criterio que usa el agente para no contestar
  // un mensaje más cuando se pasó de sus propios tokens.
  const budget = await reserveAiBudget({
    tenantId,
    metric: AI_METRICS.MARKET_ANALYSES,
    amount: 1,
    // El guard es MARKET_TOKENS: un tenant que agotó el presupuesto de
    // tokens de análisis no puede seguir. No se usa AGENT_TOKENS acá para
    // no dejar sin research a alguien cuyo bot de ventas tuvo un mes activo
    // — son productos distintos con presupuestos distintos.
    guards: [AI_METRICS.MARKET_TOKENS],
    feature: AI_FEATURES.MARKET_INTELLIGENCE,
    // El que cobra los tokens de la extracción. Tavily cobra aparte, en
    // créditos propios que no pasan por este presupuesto.
    provider: AI_PROVIDERS.GEMINI,
    requestedModel: resolveTextModel(),
    profile,
    // Las búsquedas de Tavily las paga Henkart aunque el comercio tenga su clave de
    // Google: con los créditos agotados, un análisis saldría gratis para él.
    forcePlatformBilling: true,
  })

  if (!budget.allowed) {
    logger.info('[marketIntelligence] análisis bloqueado por cuota', {
      tenantId: String(tenantId),
      reason: budget.reason,
    })

    return {
      blocked: true,
      reason: budget.reason,
      message: buildBudgetDenialMessage(budget),
      budget: {
        metric: budget.metric,
        limit: budget.limit,
        used: budget.used,
        remaining: budget.remaining,
      },
    }
  }

  // Las fuentes son independientes: el fallo de una degrada la confianza pero
  // no tumba el análisis. allSettled es intencional.
  //
  // MercadoLibre estuvo acá y se fue: cerró /sites/{id}/search a integradores
  // externos y devuelve 403 PA_UNAUTHORIZED_RESULT_FROM_POLICIES con cualquier
  // credencial —verificado contra las tres combinaciones posibles—. No hay
  // configuración que lo resuelva, así que el stub que fallaba rápido también
  // se retiró: ocupaba un lugar en cada análisis para devolver siempre lo mismo.
  //
  // La fuente interna corre PRIMERO, sola: es la única local —una consulta a
  // Mongo contra dos llamadas de red— y es la que sabe la marca del producto.
  // Esa marca es lo que después distingue una página de la gorra buscada de
  // una gorra cualquiera, así que las otras dos la necesitan antes de salir.
  // Los creditos de herramienta que gaste este analisis. Las fuentes anotan
  // aca y al final se registran bajo la misma operacion que los tokens.
  //
  // Hace falta porque el costo de este analisis NO esta en los tokens: sobre
  // 2026-09, los tokens de mercado sumaron USD 0,0585 y los 192 creditos de
  // Tavily, USD 1,5360 — 26 veces mas, y sin una fila en ningun lado.
  //
  // Son 4,00 creditos por analisis (3 de busqueda, 1 de extraccion), iguales
  // en las tres primeras corridas medidas.
  const toolUsage = []

  const [internalResult] = await Promise.allSettled([getInternalBiSignals({ tenantId, product })])

  const brand = internalResult.status === 'fulfilled' ? internalResult.value?.brand || null : null

  const [shoppingResult, researchResult] = await Promise.allSettled([
    getShoppingSignals({ product, country, brand, toolUsage }),
    getWebResearchSignals({ product, country, brand, apiKey: profile.apiKey, toolUsage }),
  ])

  const rawSignals = {
    shopping: unwrapSettled(shoppingResult, 'shoppingSource'),
    research: unwrapSettled(researchResult, 'webResearchSource'),
    internal: unwrapSettled(internalResult, 'internalBiSource'),
  }

  // Los tokens se registran SIEMPRE que se hayan gastado, incluso si el
  // análisis después falla: lo que ya se le pagó a Google no se recupera.
  //
  // Van a MARKET_TOKENS, no a AGENT_TOKENS: mezclarlos hacía que el panel
  // atribuyera al bot de WhatsApp un consumo que gastó esta herramienta.
  const tokensUsed = Number(rawSignals.research?.tokensUsed || 0)
  const usage = rawSignals.research?.usage || null

  if (tokensUsed > 0) {
    await recordAiConsumption({
      tenantId,
      metric: AI_METRICS.MARKET_TOKENS,
      amount: tokensUsed,
      profile,
      // La operación que reservó. Sin ella, recordAiConsumption entra sin
      // candado: el consumo queda con operationId nulo, no genera fila en
      // AiProviderCall, no liquida la reserva y —lo que más duele— NO CIERRA
      // LA OPERACIÓN, que es lo único que la marca 'completed'.
      //
      // Medido en producción: de 155 consumos del ledger, 68 tenían la clave
      // en nulo, y 'marketAnalyses' tenía 0 operaciones completadas contra 2
      // colgadas en 'running'. Las colgadas las levanta el barrido de reservas
      // viejas, que las REEMBOLSA: el análisis salía, el comercio lo recibía y
      // la cuota se le devolvía igual.
      operationId: budget.operationId,
      provider: 'gemini',
      requestedProvider: 'gemini',
      model: rawSignals.research?.model,
      requestedModel: rawSignals.research?.requestedModel,
      // El desglose medido y el modelo real, cuando la fuente los informa. Sin
      // ellos el costo se reparte con una proporción supuesta, y como la salida
      // cuesta cinco veces la entrada, ese reparto es justo donde más se
      // equivoca uno. Va entero: adentro viajan los tokens de pensamiento.
      usage,
    })
  }

  // ─── Lo que costaron las HERRAMIENTAS ────────────────────────────────
  //
  // Va aparte del costo por tokens y es el punto: si los dos se sumaran en un
  // solo numero, la pregunta que importa —"¿esto se va en modelo o en
  // herramientas?"— no tendria respuesta, y las dos respuestas llevan a
  // palancas opuestas. Si se va en tokens, se toca el modelo o el prompt; si
  // se va en herramientas, cuantas paginas se extraen.
  //
  // Se agrupa por herramienta antes de registrar: una busqueda de shopping y
  // una de research son dos llamadas al mismo endpoint, y lo que interesa es
  // cuantos creditos de 'tavily_search' gasto la operacion. Registrarlas por
  // separado necesitaria un callId distinto para cada una y no agrega nada.
  //
  // Se registra SIEMPRE que se hayan gastado creditos, incluso si el analisis
  // despues falla: lo que ya se le pago a Tavily no se recupera.
  const creditosPorHerramienta = new Map()
  for (const { tool, quantity } of toolUsage) {
    creditosPorHerramienta.set(tool, (creditosPorHerramienta.get(tool) || 0) + quantity)
  }

  for (const [tool, quantity] of creditosPorHerramienta) {
    // Si Tavily ya cobró pero no podemos persistir el consumo, no devolvemos
    // un análisis como si la contabilidad estuviera completa. La llamada falla
    // de forma visible y el error queda disponible para alerta/reconciliación.
    await recordToolSpend({
      tenantId,
      metric: AI_METRICS.MARKET_TOKENS,
      tool,
      quantity,
      profile,
      operationId: budget.operationId,
      provider: 'tavily',
    })
  }

  const breakdown = calculateDemandScore(rawSignals)
  const trendClassification = classifyTrend(rawSignals)
  const confidenceScore = calculateConfidence(rawSignals, breakdown.measuredWeight)

  // Rentabilidad: solo si el comercio declaró su costo. Sin ese dato no se
  // calcula ni se estima — un margen inventado es peor que ningún margen.
  const profitability = costs
    ? calculateProfitability(costs, rawSignals.shopping?.priceStats || null)
    : null

  // Refund solo si el análisis no produjo NADA. Con fuentes externas caídas
  // pero BI interna suficiente sí hay un resultado útil (limitado al propio
  // catálogo), así que ahí el consumo se cobra: el trabajo se hizo.
  const noExternalSources = !rawSignals.shopping?.available && !rawSignals.research?.available
  const producedNothing = breakdown.total === null

  if (producedNothing) {
    await refundAiBudget({
      tenantId,
      metric: AI_METRICS.MARKET_ANALYSES,
      amount: 1,
      operationId: budget.operationId,
    })

    logger.warn('[marketIntelligence] cobertura insuficiente, reserva devuelta', {
      tenantId: String(tenantId),
      normalizedQuery,
      research: rawSignals.research?.reason || rawSignals.research?.error,
    })
  } else if (noExternalSources) {
    logger.info('[marketIntelligence] análisis basado solo en datos internos del tenant', {
      tenantId: String(tenantId),
      normalizedQuery,
      measuredWeight: breakdown.measuredWeight,
    })
  }

  const analysisDoc = {
    tenantId,
    product,
    normalizedQuery,
    country,
    demandScore: breakdown.total, // null si nada fue medible
    confidenceScore,
    trendClassification,
    breakdown: breakdown.components,
    scoringVersion: SCORING_VERSION,
    measuredWeight: breakdown.measuredWeight,
    unmeasured: breakdown.unmeasured,
    degenerate: breakdown.degenerate ?? false,
    rawSignals,
    profitability,
    generatedAt: new Date(),
    expiresAt: new Date(Date.now() + CACHE_TTL_HOURS * 60 * 60 * 1000),
  }

  if (breakdown.total !== null) {
    // tenantId va en el filtro y en setOnInsert, NUNCA en $set: el
    // tenantPlugin bloquea cualquier update que intente modificarlo.
    const { tenantId: _omit, ...updatableFields } = analysisDoc

    // El filtro NO incluye scoringVersion a propósito: queremos un solo
    // documento por (tenant, query, país), y que un recálculo con fórmula
    // nueva PISE al de la fórmula vieja. Si scoringVersion estuviera acá,
    // cada cambio de versión dejaría un documento huérfano más por producto,
    // que nadie volvería a leer pero seguiría ocupando espacio hasta el TTL.
    await MarketAnalysis.findOneAndUpdate(
      { tenantId, normalizedQuery, country },
      {
        $set: updatableFields,
        $setOnInsert: { tenantId },
      },
      { upsert: true, setDefaultsOnInsert: true },
    ).setOptions({ tenantId })
  }

  return buildMarketAnalysisResponse(analysisDoc)
}

function normalizeProductQuery(product) {
  return product.trim().toLowerCase().replace(/\s+/g, ' ')
}

function unwrapSettled(settledResult, sourceName) {
  if (settledResult.status === 'fulfilled') return settledResult.value

  logger.warn(`[marketIntelligence] fuente ${sourceName} falló`, {
    error: settledResult.reason?.message,
    code: settledResult.reason?.code,
  })

  return {
    available: false,
    // El código distingue causas que llegan con el mismo mensaje de Google.
    // Sin él, "se agotó la búsqueda con Google" y "se agotaron los tokens del
    // modelo" son indistinguibles, y llevan a revisar cosas distintas.
    code: settledResult.reason?.code || null,
    error: settledResult.reason?.message || 'NO_DISPONIBLE',
  }
}
