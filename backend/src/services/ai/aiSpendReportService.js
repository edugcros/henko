// 📁 src/services/ai/aiSpendReportService.js
//
// Lecturas del libro de consumo.
//
// El ledger venía escribiendo sin que nadie lo leyera. Esta es la primera
// consulta que lo usa, y existe por una razón concreta: un aviso de
// presupuesto que dice "vas por el 80%" obliga a ir a investigar; uno que dice
// "vas por el 80% y el 70% se lo lleva visión" ya trae la respuesta.
//
// SOBRE EL CRUCE DE TENANTS
//
// Estas consultas son deliberadamente cross-tenant: la pregunta que contestan
// es "¿cuánto va a pagar Henkart este mes?", que no tiene sentido tenant por
// tenant. Por eso llevan `ignoreTenant`, que es justamente el tipo de opción
// que no debería aparecer sin justificar.
//
// Lo que las hace seguras es que no devuelven nada identificable: agrupan por
// métrica y por modelo, y lo que sale son totales. Ningún resultado de este
// archivo debe servirse a un comercio — es información de la plataforma.

import mongoose from 'mongoose'
import AiConsumptionLedger, { LEDGER_EVENT } from '../../models/aiConsumptionLedgerModel.js'
import AiProviderCall from '../../models/aiProviderCallModel.js'
import AiPlatformUsage from '../../models/aiPlatformUsageModel.js'
import AiUsage from '../../models/aiUsageModel.js'
import logger from '../../../config/logger.js'
import { escapeRegex } from '../../utils/escapeRegex.js'
import {
  AI_METRIC_LABELS,
  applyPeriodAllowanceToCredits,
  applyPeriodAllowanceToUsdCap,
  getMonthSpend,
  getPreChargeSpend,
  settlePeriodAllowance,
  getPlatformMonthlyTokenBudget,
  getPlatformMonthlyUsdBudget,
  getPlanCommitment,
  CONTRACTED_PRICE_FIELDS,
  getContractedPlanPriceArs,
  getPeriodAllowance,
  PERIOD_ALLOWANCE_FIELDS,
  getPlatformBrakeOverrides,
  getSharedKeyTenantUsdCap,
  getSubscriptionState,
  getTenantPlanFraction,
  getBillingExemptTenantIds,
  isBillingExemptTenant,
  setPlatformCommitmentSnapshot,
  refreshRevenueFxRate,
  getPlatformBudgetSource,
  getPlatformUsdBudgetSource,
  isPlatformAiDisabled,
  UNLIMITED,
  degradationLevelFor,
  DEGRADATION_ECONOMY_PERCENT,
  DEGRADATION_ESSENTIAL_PERCENT,
} from './aiPlanPolicy.js'
import {
  getPlatformAiSettingHistory,
  getAllTenantAiPolicies,
  getLatestPlatformAiSetting,
  LIMIT_SETTINGS,
  PLATFORM_AI_SETTINGS,
} from './platformAiSettingService.js'
import Tenant from '../../models/tenantModel.js'
import { getCurrentPeriod, getPreviousPeriod } from './aiPeriod.js'
import { runWithPlatformBackgroundContext, getPlatformOwnerContext } from '../../utils/platformAccessContext.js'
import { getPlatformTenantFilter, isPlatformTenant } from '../platform/platformLegal.js'
// La contabilidad vive aparte: este archivo REPORTA, aquel RECONCILIA.
import { getPlatformTokensByTenant, rebuildPlatformProjection } from './aiAccountingService.js'

// `amount` mide unidades o tokens según la fila; sumar las dos juntas daría un
// número sin sentido. El campo `unit` es el que lo dice.
const sumTokens = {
  $sum: { $cond: [{ $eq: ['$unit', 'tokens'] }, '$amount', 0] },
}

const round = (value, decimals = 4) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Number(number.toFixed(decimals))
}

/**
 * Gasto del período agrupado por métrica, de lo más caro a lo más barato.
 *
 * Mira los 'consumed' y RESTA los 'refunded'. Las reservas quedan afuera:
 * siguen siendo intención.
 *
 * La resta es nueva y hace falta desde que el costo de tarifa plana se cobra en
 * el mismo movimiento que la cuota. Antes un 'consumed' solo se escribía cuando
 * la operación ya había salido bien, así que la devolución no tenía nada que
 * descontar; ahora la edición de imagen se cobra al reservar y se devuelve si
 * el proveedor falla, y sin esta resta el reporte contaría un gasto que se
 * revirtió.
 *
 * Para las métricas de tokens no cambia nada: sus filas de devolución llevan
 * costo cero, porque esos tokens sí se gastaron contra Google.
 *
 * @param {string} period
 * @returns {Promise<Array<{metric:string, costUsd:number, tokens:number, operations:number}>>}
 */
export const getPeriodSpendByMetric = async period => {
  if (!period) return []

  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const conSigno = campo => ({ $cond: [esDevolucion, { $multiply: [campo, -1] }, campo] })

  const rows = await AiConsumptionLedger.aggregate([
    {
      $match: {
        period,
        event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.REFUNDED] },
      },
    },
    {
      $group: {
        _id: '$metric',
        costUsd: { $sum: conSigno('$costUsd') },
        tokens: {
          $sum: conSigno({ $cond: [{ $eq: ['$unit', 'tokens'] }, '$amount', 0] }),
        },
        // Lo que se fue en HERRAMIENTAS, separado de lo que se fue en tokens.
        //
        // Va aparte porque las dos mitades llevan a palancas opuestas: si el
        // gasto se concentra en tokens, se toca el modelo o el prompt; si se
        // concentra en herramientas, cuántas páginas se extraen. Con un solo
        // número, la pregunta no tiene respuesta.
        //
        // Sobre 2026-09: marketTokens gastó USD 0,0585 en tokens y USD 1,5360
        // en créditos de Tavily. El 96% del costo de esa feature estaba
        // afuera del reporte.
        toolCostUsd: {
          $sum: conSigno({ $cond: [{ $eq: ['$unit', 'toolCalls'] }, '$costUsd', 0] }),
        },
        toolCalls: {
          $sum: conSigno({ $cond: [{ $eq: ['$unit', 'toolCalls'] }, '$amount', 0] }),
        },
        operations: { $sum: conSigno(1) },
      },
    },
    { $sort: { costUsd: -1 } },
  ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })

  return rows.map(row => {
    const toolCostUsd = round(row.toolCostUsd || 0)

    return {
      metric: row._id,
      // El total de la feature: tokens MÁS herramientas. Sigue significando lo
      // mismo que antes —el gasto de esa métrica— y ahora incluye lo que antes
      // faltaba.
      costUsd: round(row.costUsd),
      // Y las dos mitades, para poder mirarlas por separado.
      tokenCostUsd: round(row.costUsd - toolCostUsd),
      toolCostUsd,
      tokens: row.tokens || 0,
      toolCalls: row.toolCalls || 0,
      operations: row.operations || 0,
    }
  })
}

// Las devoluciones que deshacen un COBRO: las de costo mayor que cero.
//
// Hoy son las de la edición de imagen, que se cobra al reservar y se devuelve
// si el proveedor falla. Las demás devoluciones llevan costo cero y no tienen
// una fila 'consumed' propia que descontar: la de un mensaje del agente, por
// ejemplo, se escribe con unidad 'units' y el modelo de texto, y restarla
// quitaría del modelo una operación cuyos tokens sí se gastaron.
const DEVOLUCION_DE_UN_COBRO = { event: LEDGER_EVENT.REFUNDED, costUsd: { $gt: 0 } }

// La devolución apunta a su cobro por el operationId. Desde el 3/12/2026 es el
// del cobro más este sufijo (refundAiBudget lo arma así); antes, el mismo que
// el cobro: el evento era lo único que los distinguía en el índice único.
const SUFIJO_DE_DEVOLUCION = ':refund'

const claveDelCobro = operationId =>
  typeof operationId === 'string'
    ? operationId.endsWith(SUFIJO_DE_DEVOLUCION)
      ? operationId.slice(0, -SUFIJO_DE_DEVOLUCION.length)
      : operationId
    : null

// La operación de un cobro del libro: `op:attempt:<id>` → `op`. Los cobros de
// antes del 3/12/2026 no llevaban intento: su clave es la operación misma.
const operacionDeUnCobro = operationId => {
  const intento = /^(.*):attempt:[^:]+$/.exec(String(operationId || ''))
  return intento ? intento[1] : operationId || null
}

// La operación de una devolución: `op:attempt:<id>:refund` → `op`. Las de
// antes del 3/12/2026 son `op` a secas, como su cobro.
const operacionDeUnaDevolucion = operationId => {
  const actual = /^(.*):attempt:[^:]+:refund$/.exec(String(operationId || ''))
  return actual ? actual[1] : operationId || null
}

/**
 * Las devoluciones de un cobro del período, con el modelo y el proveedor DEL
 * COBRO que deshacen.
 *
 * No se usa el modelo de la fila de devolución: refundAiBudget lo toma de la
 * operación, y el optimizador del pedido, que corre con Gemini texto dentro de
 * la misma operación, lo pisa con el modelo de texto. Medido en producción en
 * 2026-12: las ediciones devueltas restaban ARS 2.197 a gemini-3.1-flash-lite,
 * que quedaba en negativo, mientras gemini-3.1-flash-image seguía mostrando
 * todo lo cobrado. Leerlo del cobro corrige también las filas ya escritas.
 *
 * El cobro se busca primero con la clave exacta y la misma métrica: la clave es
 * `op:attempt:<id>`, o `op` en las de antes del 3/12/2026. La métrica hace
 * falta porque hasta entonces la llamada al proveedor también se asentaba como
 * `op`. Si no está, por la operación: con cualquier intento, o sin intento.
 * Quedaron devoluciones cuyo cobro está bajo otro intento (2026-12: cuatro
 * filas restaban ARS 4 a los modelos de texto de cloudflare).
 *
 * Una devolución sin ningún cobro de su operación sale marcada `sinCobro`: su
 * modelo propio no es confiable para las filas viejas, que traían el del
 * optimizador del pedido.
 */
const getRefundsByChargedModel = async period => {
  const opciones = { ignoreTenant: true, platformScope: 'platform:internal-readonly' }

  const devoluciones = await AiConsumptionLedger.find({ period, ...DEVOLUCION_DE_UN_COBRO })
    .select('tenantId operationId metric model provider costUsd')
    .setOptions(opciones)
    .lean()

  const operaciones = [...new Set(devoluciones.map(d => claveDelCobro(d.operationId)))].filter(
    Boolean,
  )
  const comercios = [...new Map(devoluciones.map(d => [String(d.tenantId), d.tenantId])).values()]

  // Con tenantId y operationId en el filtro la consulta usa el índice único
  // del libro; el $type es lo que lo habilita, porque ese índice es parcial.
  const cobros = operaciones.length
    ? await AiConsumptionLedger.find({
        tenantId: { $in: comercios },
        event: LEDGER_EVENT.CONSUMED,
        operationId: { $type: 'string', $in: operaciones },
      })
        .select('tenantId operationId metric model provider')
        .setOptions(opciones)
        .lean()
    : []

  // Con la métrica en la clave: la misma operación también tiene filas de
  // tokens (el optimizador del pedido), y esas no son el cobro de la imagen.
  const claveConMetrica = (fila, claveDe) =>
    `${fila.tenantId}|${fila.metric}|${claveDe(fila.operationId)}`
  const cobroPorOperacion = new Map(
    cobros.map(cobro => [claveConMetrica(cobro, operationId => operationId), cobro]),
  )
  const cobroExacto = devolucion =>
    cobroPorOperacion.get(claveConMetrica(devolucion, claveDelCobro))

  // Las que no tienen cobro con su clave: se busca por la operación, con o sin
  // intento. Es la excepción, así que esta consulta casi nunca corre.
  const sinClave = devoluciones.filter(
    d => !cobroExacto(d) && operacionDeUnaDevolucion(d.operationId),
  )
  const comerciosSinClave = [
    ...new Map(sinClave.map(d => [String(d.tenantId), d.tenantId])).values(),
  ]
  const operacionesSinClave = [
    ...new Set(sinClave.map(d => operacionDeUnaDevolucion(d.operationId))),
  ]
  const otrosIntentos = sinClave.length
    ? await AiConsumptionLedger.find({
        tenantId: { $in: comerciosSinClave },
        event: LEDGER_EVENT.CONSUMED,
        model: { $ne: null },
        operationId: {
          $type: 'string',
          $in: [
            ...operacionesSinClave,
            ...operacionesSinClave.map(op => new RegExp(`^${escapeRegex(op)}:attempt:[^:]+$`)),
          ],
        },
      })
        .select('tenantId operationId metric model provider')
        .setOptions(opciones)
        .lean()
    : []

  const cobroPorOperacionLogica = new Map(
    otrosIntentos.map(cobro => [claveConMetrica(cobro, operacionDeUnCobro), cobro]),
  )

  return devoluciones.map(devolucion => {
    const cobro =
      cobroExacto(devolucion) ||
      cobroPorOperacionLogica.get(claveConMetrica(devolucion, operacionDeUnaDevolucion))

    return {
      provider: (cobro || devolucion).provider || null,
      model: (cobro || devolucion).model || null,
      costUsd: Number(devolucion.costUsd) || 0,
      sinCobro: !cobro,
    }
  })
}

/**
 * Lo mismo por modelo. Sirve para una decisión distinta: si el gasto se
 * concentra en un modelo caro, cambiar de modelo es una palanca que no
 * requiere tocar el producto.
 *
 * Resta las devoluciones de un cobro, como getPeriodSpendByMetric, y las resta
 * del modelo que COBRÓ (ver getRefundsByChargedModel). Sin la resta, una
 * edición que Gemini rechazó figuraba como gasto de Gemini aunque se hubiera
 * devuelto.
 */
export const getPeriodSpendByModel = async period => {
  if (!period) return []

  const [consumos, devoluciones] = await Promise.all([
    AiConsumptionLedger.aggregate([
      { $match: { period, event: LEDGER_EVENT.CONSUMED, model: { $ne: null } } },
      {
        $group: {
          _id: {
            provider: { $ifNull: ['$provider', 'unknown'] },
            model: '$model',
          },
          costUsd: { $sum: '$costUsd' },
          tokens: sumTokens,
          operations: { $sum: 1 },
          // Cuántas filas se calcularon con la tarifa conservadora por no tener
          // el modelo en el catálogo. Si esto crece, el catálogo quedó viejo y
          // el costo que muestra el panel está inflado.
          fallbackRows: { $sum: { $cond: ['$priceFallback', 1, 0] } },
        },
      },
    ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' }),
    getRefundsByChargedModel(period),
  ])

  const clave = (provider, model) => `${provider}|${model}`
  const porModelo = new Map(consumos.map(row => [clave(row._id.provider, row._id.model), row]))

  // Una devolución sin cobro no se resta de ningún modelo: restarla del que
  // dice su fila dejaba al modelo de texto en negativo. Sigue restando en el
  // total del mes (getPeriodSpendByMetric); acá queda fuera y se avisa.
  const sinCobro = devoluciones.filter(devolucion => devolucion.sinCobro)
  if (sinCobro.length) {
    logger.warn('[AI SPEND] Devoluciones sin su cobro en el libro: no se restan por modelo', {
      period,
      devoluciones: sinCobro.length,
      costUsd: sinCobro.reduce((sum, devolucion) => sum + devolucion.costUsd, 0),
    })
  }

  for (const devolucion of devoluciones) {
    // Igual que los consumos: lo que no tiene modelo no entra en esta tabla.
    if (!devolucion.model || devolucion.sinCobro) continue

    const provider = devolucion.provider || 'unknown'
    const key = clave(provider, devolucion.model)
    if (!porModelo.has(key)) {
      porModelo.set(key, {
        _id: { provider, model: devolucion.model },
        costUsd: 0,
        tokens: 0,
        operations: 0,
        fallbackRows: 0,
      })
    }
    const row = porModelo.get(key)
    row.costUsd -= devolucion.costUsd
    row.operations -= 1
  }

  return [...porModelo.values()]
    .sort((a, b) => b.costUsd - a.costUsd)
    .map(row => ({
      provider: row._id.provider === 'unknown' ? null : row._id.provider,
      model: row._id.model,
      costUsd: round(row.costUsd),
      tokens: row.tokens || 0,
      operations: row.operations || 0,
      fallbackRows: row.fallbackRows || 0,
    }))
}

/**
 * Ruta de cada consumo: qué proveedor/modelo se pidió y cuál terminó cobrando.
 * AiConsumptionLedger sigue siendo la fuente del total; AiProviderCall aporta
 * la explicación de fallback, incluidas llamadas pagadas con BYOK.
 */
export const getPeriodModelRouteSpend = async period => {
  if (!period) return []

  const rows = await AiProviderCall.aggregate([
    {
      $match: {
        period,
        // Incluye rutas de tokens (texto/visión) y unidades (imágenes).
        // Los toolCalls siguen fuera: son servicios pagados, no modelos.
        usageUnit: { $in: ['tokens', 'units'] },
        $or: [{ costUsd: { $gt: 0 } }, { tenantProviderCostUsd: { $gt: 0 } }],
      },
    },
    {
      $group: {
        _id: {
          requestedProvider: { $ifNull: ['$requestedProvider', 'unknown'] },
          provider: { $ifNull: ['$provider', 'unknown'] },
          requestedModel: { $ifNull: ['$requestedModel', 'unknown'] },
          actualModel: { $ifNull: ['$actualModel', 'unknown'] },
          usageUnit: { $ifNull: ['$usageUnit', 'tokens'] },
        },
        platformCostUsd: { $sum: '$costUsd' },
        providerCostUsd: { $sum: '$tenantProviderCostUsd' },
        tokens: { $sum: { $ifNull: ['$totalTokens', 0] } },
        units: { $sum: { $ifNull: ['$unitQuantity', 0] } },
        calls: { $sum: 1 },
        priceFallbackCalls: {
          $sum: { $cond: [{ $eq: ['$priceFallback', true] }, 1, 0] },
        },
        fallbackCalls: {
          $sum: {
            $cond: [
              {
                $or: [
                  {
                    $and: [
                      { $ne: ['$requestedProvider', null] },
                      { $ne: ['$provider', null] },
                      { $ne: ['$requestedProvider', '$provider'] },
                    ],
                  },
                  {
                    $and: [
                      { $ne: ['$requestedModel', null] },
                      { $ne: ['$actualModel', null] },
                      { $ne: ['$requestedModel', '$actualModel'] },
                    ],
                  },
                ],
              },
              1,
              0,
            ],
          },
        },
        unattributedCalls: {
          $sum: {
            $cond: [
              {
                $or: [
                  { $eq: ['$requestedProvider', null] },
                  { $eq: ['$provider', null] },
                  { $eq: ['$requestedModel', null] },
                  { $eq: ['$actualModel', null] },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
    { $sort: { platformCostUsd: -1, providerCostUsd: -1 } },
  ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })

  return rows.map(row => ({
    requestedProvider: row._id.requestedProvider === 'unknown' ? null : row._id.requestedProvider,
    provider: row._id.provider === 'unknown' ? null : row._id.provider,
    requestedModel: row._id.requestedModel === 'unknown' ? null : row._id.requestedModel,
    actualModel: row._id.actualModel === 'unknown' ? null : row._id.actualModel,
    usageUnit: row._id.usageUnit || 'tokens',
    // Los costos marginales de imagen pueden ser menores a USD 0,0001.
    // Conservar 8 decimales evita que el reporte redondee USD 0,0006336 a 0,0006.
    platformCostUsd: round(row.platformCostUsd || 0, 8),
    providerCostUsd: round(row.providerCostUsd || 0, 8),
    tokens: row.tokens || 0,
    units: row.units || 0,
    calls: row.calls || 0,
    fallbackCalls: row.fallbackCalls || 0,
    priceFallbackCalls: row.priceFallbackCalls || 0,
    unattributedCalls: row.unattributedCalls || 0,
  }))
}

/**
 * Cuánta de la contabilidad del período es medida, y cuánta plata hay detrás
 * de cada clase de supuesto.
 *
 * Va en el reporte y no en una nota al pie porque cambia cómo hay que leer el
 * total. Un costo repartido con una proporción asumida y uno calculado con el
 * usageMetadata real no son la misma clase de dato, y quien mira el número para
 * decidir algo tiene que saber cuál está mirando.
 *
 * SOLO CUENTA LAS FILAS DE TOKENS, Y ESA ES LA CORRECCIÓN QUE MÁS IMPORTA.
 *
 * Antes miraba TODOS los movimientos, y el resultado mentía. Medido en
 * producción sobre 2026-09:
 *
 *   todos los movimientos   160 filas · 27 estimadas (17%) · 24 sin modelo
 *   solo las de tokens      132 filas ·  4 estimadas  (3%) ·  0 sin modelo
 *
 * Las 19 de diferencia son ediciones de imagen. Llevan costEstimated porque el
 * precio es por imagen y se cobra al reservar, y no llevan modelo porque no lo
 * tienen: las sirve Replicate, no Gemini. Contarlas como "contabilidad
 * supuesta" inflaba el defecto cuatro veces y tapaba la señal real. Lo que se
 * cobra por unidad se informa aparte, en `flatRate`.
 *
 * LAS CUATRO CLASES SON EXCLUYENTES Y SUMAN EL TOTAL.
 *
 * Si se contaran solapadas, una fila estimada Y con tarifa de respaldo sumaría
 * dos veces y el reporte no cerraría contra el gasto. Van de peor a mejor:
 *
 *   unknownModel   ni siquiera se sabe qué modelo respondió
 *   priceFallback  el modelo se sabe, pero no está en el catálogo
 *   estimated      la tarifa se sabe; el reparto entrada/salida fue supuesto
 *   measured       todo real
 *
 * UNA ACLARACIÓN DE NOMBRES QUE CUESTA CARA SI SE PASA POR ALTO.
 *
 * `priceFallback` (ledger) y `pricingFallback` (AiProviderCall) se escriben
 * casi igual y significan cosas distintas: el primero es "sé el modelo, no
 * tengo su tarifa"; el segundo, "no sé ni el modelo". Acá se usa el nombre del
 * campo que se está contando, y el segundo caso viaja como `unknownModel`,
 * que dice lo que es.
 */
export const getPeriodQuality = async period => {
  const ES_TOKENS = { $eq: [{ $ifNull: ['$unit', 'units'] }, 'tokens'] }
  const NO_ES_TOKENS = { $ne: [{ $ifNull: ['$unit', 'units'] }, 'tokens'] }
  const SIN_MODELO = { $in: [{ $ifNull: ['$model', null] }, [null, '']] }
  const FALLBACK_UNIDAD = {
    $or: [
      { $eq: ['$toolPricingFallback', true] },
      { $eq: ['$unitPricingFallback', true] },
    ],
  }

  // Las categorías de costo unitario no se cobran por tokens: el uso puede
  // estar medido (créditos o imágenes), pero el importe se deriva del catálogo
  // y todavía no es una factura conciliada. Por eso se etiqueta estimated.
  // Para tokens, measured significa que el proveedor entregó desglose real
  // entrada/salida; no significa que exista conciliación de factura.
  const clase = {
    $switch: {
      branches: [
        {
          case: NO_ES_TOKENS,
          then: { $cond: [FALLBACK_UNIDAD, 'priceFallback', 'estimated'] },
        },
        { case: SIN_MODELO, then: 'unknownModel' },
        { case: { $eq: ['$priceFallback', true] }, then: 'priceFallback' },
        { case: { $eq: ['$costEstimated', true] }, then: 'estimated' },
      ],
      default: 'measured',
    },
  }

  // Las devoluciones de un cobro restan: una edición cobrada y devuelta no es
  // un movimiento de precio por unidad. La fila de devolución no copia las
  // marcas de precio de su cobro, así que cae en la clase 'estimated'; si el
  // cobro había sido de tarifa de respaldo, ese subtotal queda contándolo, que
  // es el error del lado prudente.
  //
  // Las de tokens siguen afuera: llevan costo cero y esos tokens se gastaron.
  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const conSigno = campo => ({ $cond: [esDevolucion, { $multiply: [campo, -1] }, campo] })

  const filas = await AiConsumptionLedger.aggregate([
    {
      $match: {
        period,
        $or: [{ event: LEDGER_EVENT.CONSUMED }, DEVOLUCION_DE_UN_COBRO],
      },
    },
    {
      $group: {
        _id: { tokens: ES_TOKENS, clase },
        rows: { $sum: conSigno(1) },
        costUsd: { $sum: conSigno({ $ifNull: ['$costUsd', 0] }) },
      },
    },
  ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })

  const acc = {
    measured: { rows: 0, costUsd: 0 },
    estimated: { rows: 0, costUsd: 0 },
    priceFallback: { rows: 0, costUsd: 0 },
    unknownModel: { rows: 0, costUsd: 0 },
  }
  const flatRate = {
    rows: 0,
    costUsd: 0,
    estimatedRows: 0,
    estimatedCostUsd: 0,
    fallbackRows: 0,
    fallbackCostUsd: 0,
  }

  for (const f of filas) {
    if (f._id.tokens) {
      const destino = acc[f._id.clase]
      if (!destino) continue
      destino.rows += f.rows
      destino.costUsd += f.costUsd
      continue
    }

    flatRate.rows += f.rows
    flatRate.costUsd += f.costUsd
    // Las unidades (imágenes/herramientas) llevan precio de lista estimado.
    flatRate.estimatedRows += f.rows
    flatRate.estimatedCostUsd += f.costUsd
    if (f._id.clase === 'priceFallback') {
      flatRate.fallbackRows += f.rows
      flatRate.fallbackCostUsd += f.costUsd
    }
  }

  const rows =
    acc.measured.rows + acc.estimated.rows + acc.priceFallback.rows + acc.unknownModel.rows
  const costUsd =
    acc.measured.costUsd +
    acc.estimated.costUsd +
    acc.priceFallback.costUsd +
    acc.unknownModel.costUsd

  return {
    // Los tres nombres que el panel ya leía. Siguen significando lo mismo, pero
    // ahora sobre las filas de tokens, que es donde la pregunta tiene sentido.
    rows,
    estimatedRows: acc.estimated.rows,
    fallbackRows: acc.priceFallback.rows,

    // El total de tokens, para que la suma de las cuatro clases se pueda
    // verificar contra él en vez de tener que confiar.
    costUsd: round(costUsd, 6),

    measured: acc.measured.rows,
    measuredCostUsd: round(acc.measured.costUsd, 6),
    estimated: acc.estimated.rows,
    estimatedCostUsd: round(acc.estimated.costUsd, 6),
    priceFallback: acc.priceFallback.rows,
    fallbackCostUsd: round(acc.priceFallback.costUsd, 6),
    unknownModel: acc.unknownModel.rows,
    unknownModelCostUsd: round(acc.unknownModel.costUsd, 6),

    // El número que contesta la pregunta de una sola lectura: qué porcentaje
    // del gasto en tokens salió de una medición y no de un supuesto. null
    // cuando no hubo gasto — es distinto de 0%.
    measuredShare: costUsd > 0 ? round((acc.measured.costUsd / costUsd) * 100, 1) : null,

    // Imágenes y herramientas: cantidad por unidad, no por token. El uso
    // puede ser real, pero el importe usa tarifa de catálogo y no está
    // conciliado contra factura de proveedor.
    flatRate: {
      rows: flatRate.rows,
      costUsd: round(flatRate.costUsd, 6),
      estimatedRows: flatRate.estimatedRows,
      estimatedCostUsd: round(flatRate.estimatedCostUsd, 6),
      fallbackRows: flatRate.fallbackRows,
      fallbackCostUsd: round(flatRate.fallbackCostUsd, 6),
      pricingBasis: 'catalog',
      invoiceReconciled: false,
    },
  }
}

/**
 * Todo lo que hace falta para contestar "¿cuánto va a pagar Henkart este mes y
 * en qué?" en una sola lectura.
 *
 * Junta las dos fuentes a propósito, porque miden cosas distintas y verlas
 * juntas es el control:
 *
 *  - AiPlatformUsage.tokens es lo que el DISYUNTOR cuenta. Es la cifra que
 *    decide si se corta, y la única que importa para saber cuánto falta.
 *  - El ledger explica ese número: qué función y qué modelo lo consumieron.
 *
 * Pueden no coincidir, y eso no es un error: el consumo de los comercios con
 * key propia entra al ledger con costo 0 y NO al contador de plataforma,
 * porque no lo paga Henkart. Por eso el desglose se informa aparte del total
 * contra el techo en vez de mezclarlos en un solo número.
 */
/**
 * Quien paga cada consumo, separado de cuanto se consume.
 *
 * Es la respuesta al "separar claramente costo de Henkart y consumo del tenant":
 * las dos cifras existen siempre y solo coinciden cuando la key es de la
 * plataforma. Mezclarlas es mezclar la caja de Henkart con la del comercio.
 */
const getSpendByKeySource = async period => {
  const rows = await AiConsumptionLedger.aggregate([
    { $match: { period, event: LEDGER_EVENT.CONSUMED } },
    {
      $group: {
        _id: { $ifNull: ['$keySource', 'unknown'] },
        platformCostUsd: { $sum: { $ifNull: ['$costUsd', 0] } },
        tenantProviderCostUsd: {
          // Las filas viejas no tienen el campo: ahi el costo del proveedor es
          // el mismo que el de plataforma, porque antes de BYOK toda key era
          // de Henkart.
          $sum: { $ifNull: ['$tenantProviderCostUsd', { $ifNull: ['$costUsd', 0] }] },
        },
        tokens: {
          $sum: { $cond: [{ $eq: [{ $ifNull: ['$unit', 'units'] }, 'tokens'] }, '$amount', 0] },
        },
        rows: { $sum: 1 },
      },
    },
    { $sort: { platformCostUsd: -1 } },
  ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })

  return rows.map(row => ({
    keySource: row._id,
    rows: row.rows,
    tokens: row.tokens || 0,
    platformCostUsd: round(row.platformCostUsd, 6),
    tenantProviderCostUsd: round(row.tenantProviderCostUsd, 6),
  }))
}

// ─── CONTRA EL MES ANTERIOR ──────────────────────────────────────────────────
//
// Todo el reporte mira UN mes. Eso contesta "cuánto llevo" y no contesta la
// pregunta con la que uno abre esta pantalla: "¿esto es normal?".
//
// Un comercio con USD 4 en el mes no dice nada solo. USD 4 contra los USD 1,20
// que llevaba a esta altura del mes pasado dice que triplicó, y esa es la
// señal que hace falta para ir a mirarlo ANTES de que toque su techo. El
// detector de anomalías cubre el salto de un día contra los días del mismo
// mes; esto cubre el deslizamiento lento, que es el que nunca dispara nada y
// termina en la factura.

/** Cuántos días tiene el mes del período. Día 0 del mes siguiente, en UTC. */
const diasDelPeriodo = period => {
  const [anio, mes] = String(period).split('-').map(Number)
  return new Date(Date.UTC(anio, mes, 0)).getUTCDate()
}

/**
 * Cuántos días del período se pueden comparar honestamente contra el anterior.
 *
 * ESTE ES EL NÚMERO QUE DECIDE SI LA COMPARACIÓN SIRVE O MIENTE.
 *
 * El mes en curso va por la mitad y el anterior está entero. Comparar los dos
 * totales el día 5 muestra a TODOS los comercios desplomados un 80%, que no es
 * un dato: es una propiedad del calendario. La comparación tiene que ser contra
 * los MISMOS días del mes anterior.
 *
 * Y se corta en el último día CERRADO, no en hoy: hoy va a medio andar, y
 * medirlo contra un día completo del mes pasado vuelve a inclinar la cuenta
 * para abajo — más suave, pero siempre para el mismo lado. Un mes ya cerrado se
 * compara entero, que ahí sí es mes contra mes.
 *
 * Devuelve 0 el día 1: no hay ningún día cerrado y no hay nada que comparar.
 */
const diasComparables = (period, now) =>
  period === getCurrentPeriod() ? now.getUTCDate() - 1 : diasDelPeriodo(period)

/**
 * Cuánto cambió cada comercio contra el mes anterior, a igualdad de días.
 *
 * UNA SOLA CONSULTA PARA LOS DOS MESES. Agrupa por (comercio, período) con el
 * `$match` sobre ambos: dos consultas separadas traerían lo mismo con el doble
 * de viajes, y esta agregación corre en cada apertura de la pantalla.
 *
 * @returns {Promise<Map<string, {previousUsd:number, comparableUsd:number,
 *   previousComparableUsd:number, changePercent:number|null}>>}
 */
const getTenantTrends = async (period, { now = new Date() } = {}) => {
  const anterior = getPreviousPeriod(period)
  const comparables = diasComparables(period, now)

  // El día 1 del mes no hay días cerrados. Se devuelve vacío en vez de una
  // comparación contra cero días, que daría "-100%" para todo el mundo.
  if (!anterior || comparables < 1) return new Map()

  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const costoConSigno = {
    $cond: [
      esDevolucion,
      { $multiply: [{ $ifNull: ['$costUsd', 0] }, -1] },
      { $ifNull: ['$costUsd', 0] },
    ],
  }

  const filas = await AiConsumptionLedger.aggregate([
    {
      $match: {
        period: { $in: [period, anterior] },
        event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.REFUNDED] },
      },
    },
    {
      $group: {
        _id: { tenantId: '$tenantId', period: '$period' },
        total: { $sum: costoConSigno },
        // El mismo total pero acotado a los días comparables. Va en la misma
        // pasada que el total: separarlo en dos agregaciones recorrería el
        // mismo conjunto de filas dos veces.
        comparable: {
          $sum: {
            $cond: [
              { $lte: [{ $dayOfMonth: { date: '$createdAt', timezone: 'UTC' } }, comparables] },
              costoConSigno,
              0,
            ],
          },
        },
      },
    },
  ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })

  const porComercio = new Map()

  for (const f of filas) {
    const tenantId = String(f._id.tenantId)
    const entrada = porComercio.get(tenantId) || { actual: null, previo: null }

    entrada[f._id.period === period ? 'actual' : 'previo'] = {
      total: f.total || 0,
      comparable: f.comparable || 0,
    }

    porComercio.set(tenantId, entrada)
  }

  const tendencias = new Map()

  for (const [tenantId, { actual, previo }] of porComercio) {
    const comparableUsd = actual?.comparable || 0
    const previousComparableUsd = previo?.comparable || 0

    tendencias.set(tenantId, {
      previousUsd: round(previo?.total || 0, 6),
      comparableUsd: round(comparableUsd, 6),
      previousComparableUsd: round(previousComparableUsd, 6),
      // `null` cuando el mes pasado no gastó nada: no hay porcentaje que
      // calcular sobre cero. Es el mismo criterio que usa el detector de
      // anomalías con `factor`, y es distinto de un 0% — que significa que
      // gastó lo mismo.
      changePercent:
        previousComparableUsd > 0
          ? round(((comparableUsd - previousComparableUsd) / previousComparableUsd) * 100, 1)
          : null,
    })
  }

  return tendencias
}

/**
 * Quién se está gastando el presupuesto.
 *
 * POR QUÉ FALTABA Y POR QUÉ IMPORTA
 *
 * Todo el reporte era agregado: por métrica, por modelo, por calidad, por
 * origen de key. Ninguna de esas vistas contesta la pregunta que uno se hace
 * cuando el disyuntor corta — "¿quién fue?" — y el dato estaba a mano: AiUsage
 * es por comercio y el ledger tiene tenantId en cada fila.
 *
 * Con un comercio, el agregado y el detalle son el mismo número. Con diez, el
 * agregado deja de servir para decidir nada: un techo compartido sin saber
 * quién lo consume solo permite castigar a todos por igual.
 *
 * SE LEE DEL LEDGER Y NO DE AiUsage, a propósito. AiUsage es la proyección y
 * puede driftear —ya pasó, 17.223 tokens— mientras que el libro es la fuente
 * de verdad. Y permite separar lo que paga Henkart de lo que consume el
 * comercio, que en AiUsage vive en un solo número.
 *
 * LA COMPARACIÓN CONTRA EL MES ANTERIOR SE PIDE, NO VIENE SOLA.
 *
 * Es una agregación cruzada sobre DOS meses del libro, y quien más llama a
 * esta función es el reporte de margen, que no la usa. Con el flag en true por
 * omisión, abrir la pantalla de gasto la calcularía dos veces —una por el
 * reporte de gasto y otra por el de margen, que se piden juntos— y la segunda
 * se tiraría. Un costo que se paga sin pedirlo es el que nadie encuentra
 * después.
 */
/**
 * El consumo de cada comercio en un mes: contadores, plata y la marca del cobro.
 *
 * Son los mismos documentos que lee el medidor. El libro no sirve para esto: dice
 * cuánto se pagó, y la bolsa se mide por operaciones, no por plata.
 */
const getUsageByTenant = async (period, tenantIds) => {
  const filas = await AiUsage.find({ period, tenantId: { $in: tenantIds } })
    .select('tenantId counters estimatedCostUsd reservedCostUsd renewal')
    .setOptions({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })
    .lean()

  return new Map(filas.map(fila => [String(fila.tenantId), fila]))
}

/**
 * El cupo de este mes de cada comercio, con la regla del medidor (settlePeriodAllowance):
 * la prueba recibe una parte del plan y quien todavía no cobró este mes sigue con lo que
 * le quedó del anterior. Con el plan solo, la columna marcaba 30% a un comercio que ya
 * estaba cortado.
 *
 * Solo para el mes en curso. La regla mira el último cobro, así que para un mes cerrado
 * diría cómo está el comercio hoy y no cómo estaba entonces: esos meses se muestran
 * contra el plan. Una lectura más, y solo de los que arrastran el mes anterior.
 */
const getAllowancesByTenant = async (period, tenants, consumoDelMes) => {
  if (period !== getCurrentPeriod() || tenants.length === 0) return new Map()

  const reglas = tenants.map(tenant => [tenant._id, getPeriodAllowance(tenant, { period })])
  const conArrastre = reglas.filter(([, regla]) => regla.carry).map(([id]) => id)
  const delMesAnterior =
    conArrastre.length > 0
      ? await getUsageByTenant(getPreviousPeriod(period), conArrastre)
      : new Map()

  return new Map(
    reglas.map(([id, regla]) => [
      String(id),
      settlePeriodAllowance(regla, {
        current: consumoDelMes.get(String(id)),
        previous: delMesAnterior.get(String(id)),
      }),
    ]),
  )
}

// Sin cupo el tope es cero y no hay porcentaje que calcular: se informa como agotado.
const porcentajeDelTope = (usado, tope) => (tope > 0 ? round((usado / tope) * 100, 1) : 100)

/**
 * Los topes reales de un comercio, para mostrarlos.
 *
 * Son los del plan, con lo que el dueño de la plataforma le haya bajado y lo que le toca
 * este mes según lo que pagó (`cupo`): el mismo cálculo que aplica el medidor. Antes se
 * mostraba una fracción del techo que el medidor no aplicaba: la columna decía una cosa
 * y el corte llegaba en otra.
 *
 * Con el cobro de este mes, lo gastado antes del cobro (`antes`) se saca del tope y de
 * lo usado, igual que en el panel del comercio: se ve este cupo solo.
 *
 * `planCredits` es la bolsa entera del plan, para poder decir de cuánto sale el recorte.
 */
const topesDelComercio = (tenant, politica, cupo = null) => {
  const plan = tenant?.plan || null
  const priceArs = plan ? getContractedPlanPriceArs(tenant) : null
  const compromiso = plan ? getPlanCommitment(plan, { priceArs }) : null
  const planCredits = compromiso ? compromiso.credits : null
  const antes = getPreChargeSpend(cupo)
  const usdCap = applyPeriodAllowanceToUsdCap(
    getSharedKeyTenantUsdCap({
      plan,
      priceArs,
      share: politica?.share ?? null,
      usdCap: politica?.usdCap ?? null,
    }),
    cupo,
  )

  return {
    // El precio del que sale todo lo demás: el que contrató, no el del catálogo. Sin
    // mostrarlo, un comercio que contrató con un precio de prueba figuraba al 3.000% de un
    // cupo que no se entendía de dónde salía.
    priceArs,
    planCredits,
    creditCap:
      planCredits === null
        ? null
        : applyPeriodAllowanceToCredits(
            Math.max(1, Math.floor(planCredits * getTenantPlanFraction(politica?.share ?? null))),
            cupo,
          ) - antes.credits,
    // Null es sin techo. Se decide antes de redondear: UNLIMITED vale 0, y un tope sin cupo
    // (una millonésima) redondea a 0 y se leía como "sin techo".
    usdCap: usdCap === UNLIMITED ? null : Math.max(0, round(usdCap - antes.usd, 4)),
    antes,
  }
}

// Cómo se habilitó el cupo de este mes y qué parte del plan le toca, para que la tabla
// explique un tope más chico que el del plan. Null en un mes cerrado.
const cupoParaMostrar = cupo => (cupo ? { mode: cupo.mode, fraction: cupo.fraction ?? 1 } : null)

export const getPeriodSpendByTenant = async (period, { now = new Date(), trend = false } = {}) => {
  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const conSigno = campo => ({ $cond: [esDevolucion, { $multiply: [campo, -1] }, campo] })

  const filas = await AiConsumptionLedger.aggregate([
    {
      $match: {
        period,
        event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.REFUNDED] },
      },
    },
    {
      $group: {
        _id: '$tenantId',
        // Lo que paga Henkart. Es lo que pega contra el techo.
        platformCostUsd: { $sum: conSigno({ $ifNull: ['$costUsd', 0] }) },
        // Lo que le cobró el proveedor a la key usada, sea de quien sea. Con
        // key propia del comercio el de arriba es cero y este no.
        tenantProviderCostUsd: {
          $sum: conSigno({
            $ifNull: ['$tenantProviderCostUsd', { $ifNull: ['$costUsd', 0] }],
          }),
        },
        tokens: {
          $sum: conSigno({
            $cond: [{ $eq: [{ $ifNull: ['$unit', 'units'] }, 'tokens'] }, '$amount', 0],
          }),
        },
        toolCalls: {
          $sum: conSigno({
            $cond: [{ $eq: [{ $ifNull: ['$unit', 'units'] }, 'toolCalls'] }, '$amount', 0],
          }),
        },
        operations: { $sum: conSigno(1) },
        // Con qué key vino el consumo. Un comercio puede cambiar de key a
        // mitad de mes, así que se recolectan todas las que aparecieron.
        keySources: { $addToSet: '$keySource' },
      },
    },
    { $sort: { platformCostUsd: -1 } },
    // El nombre del comercio: sin él la tabla es una lista de ObjectId y no se
    // puede actuar sobre ella.
    {
      $lookup: {
        from: 'tenants',
        localField: '_id',
        foreignField: '_id',
        as: 'tenant',
      },
    },
  ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })

  const usdBudget = getPlatformMonthlyUsdBudget()

  // Lo que el dueño de la plataforma decidió sobre cada comercio, y cuánto
  // cambió cada uno contra el mes anterior. Una consulta para todos y no una
  // por fila: con cientos de comercios, una por fila sería la pantalla entera.
  //
  // La tendencia no tumba la tabla si falla. Es la información que explica un
  // número, no el número: perderla deja la tabla igual de usable que antes de
  // que existiera, y quedarse sin pantalla de gasto no es una opción.
  const [politicas, tendencias, consumoPorComercio] = await Promise.all([
    getAllTenantAiPolicies().catch(() => ({})),
    trend
      ? getTenantTrends(period, { now }).catch(error => {
          logger.warn('[AI TENDENCIA] No se pudo comparar contra el mes anterior', {
            period,
            error: error.message,
          })
          return new Map()
        })
      : new Map(),
    getUsageByTenant(
      period,
      filas.map(fila => fila._id),
    ).catch(error => {
      logger.warn('[AI CRÉDITOS] No se pudieron leer los créditos gastados', {
        period,
        error: error.message,
      })
      return new Map()
    }),
  ])

  // Si falla, la tabla queda contra el plan, como antes: sin pantalla de gasto no hay
  // dónde gobernar a nadie.
  const cupos = await getAllowancesByTenant(
    period,
    filas.map(fila => fila.tenant?.[0]).filter(Boolean),
    consumoPorComercio,
  ).catch(error => {
    logger.warn('[AI CUPO] No se pudo calcular el cupo del mes en el reporte', {
      period,
      error: error.message,
    })
    return new Map()
  })

  const filasConPolitica = filas.map(fila => {
    const tenant = fila.tenant?.[0] || null
    const tenantId = String(fila._id)
    const tokens = fila.tokens || 0
    const platformCostUsd = round(fila.platformCostUsd, 6)
    const politica = politicas[tenantId] || null
    const tendencia = tendencias.get(tenantId) || null

    const cupo = cupos.get(tenantId) || null
    const { priceArs, planCredits, creditCap, usdCap, antes } = topesDelComercio(
      tenant,
      politica,
      cupo,
    )
    const claves = (fila.keySources || []).filter(Boolean)
    const creditsUsed = Math.max(
      0,
      getMonthSpend(consumoPorComercio.get(tenantId)).credits - antes.credits,
    )
    // Lo que cuenta contra el techo en plata: con el cobro de este mes, lo gastado antes del
    // cobro queda afuera, igual que en el techo. La pantalla lo muestra junto al techo: con el
    // gasto del mes entero, el cartel decía «USD 4 de un techo de USD 2» y la columna, 50%.
    const usdUsedForCap = round(Math.max(0, platformCostUsd - antes.usd), 6)

    return {
      tenantId,
      name: tenant?.name || tenant?.hostname || '(comercio eliminado)',
      plan: tenant?.plan || null,

      /**
       * Si el comercio todavía existe, y en qué estado.
       *
       * POR QUÉ UN COMERCIO BORRADO SIGUE APARECIENDO ACÁ
       *
       * Este reporte no se arma desde la lista de comercios: se arma desde el
       * LIBRO. Y el libro tiene las filas de todas formas, porque esa plata
       * Henkart ya la pagó. Borrar al comercio no deshace el gasto: si la fila
       * desapareciera, el total de la plataforma dejaría de cuadrar con lo que
       * facturó Google y el historial del disyuntor quedaría mal.
       *
       * O sea que la fila tiene que seguir, y lo que hace falta es que la
       * pantalla pueda distinguirla: un comercio borrado es HISTORIA, no una
       * fila sobre la que se pueda acotar, pausar ni suspender. Sin este dato
       * la tabla le ofrecía "Gobernar" a un comercio que ya no existe.
       *
       * `tenantGone` es distinto de `tenantStatus: 'deleted'`: el primero es un
       * documento que no está en la base —alguien lo borró a mano— y el segundo
       * es una baja hecha desde el panel, que deja el documento con su motivo.
       */
      tenantGone: !tenant,
      tenantStatus: tenant?.status || null,

      tokens,
      toolCalls: fila.toolCalls || 0,
      operations: fila.operations || 0,
      platformCostUsd,
      tenantProviderCostUsd: round(fila.tenantProviderCostUsd, 6),
      // Con key propia Henkart no paga, así que el comercio no consume techo.
      keySources: claves,
      // `keySources` es historia del mes: si el comercio quitó su clave, sigue ahí.
      usesOwnKey: claves.includes('tenant') && Boolean(tenant?.ai?.byokEnabled),
      contractedPriceArs: priceArs,
      // La cuenta de Henkart: su cupo sale del catálogo (getContractedPlanPriceArs).
      platformAccount: Boolean(tenant) && isPlatformTenant(tenant),
      planCredits,
      creditCap,
      creditsUsed,
      percentOfCap: creditCap === null ? null : porcentajeDelTope(creditsUsed, creditCap),
      allowance: cupoParaMostrar(cupo),

      /**
       * El techo en PLATA de este comercio, y cuánto lleva usado.
       *
       * POR QUÉ NO ALCANZABA CON percentOfCap
       *
       * Ese porcentaje es sobre el tope de TOKENS, y el catálogo de precios
       * explica por qué eso no dice cuánto va a costar: entre un modelo y otro
       * de la cadena hay 5x de diferencia de tarifa. Un comercio puede ir al
       * 40% de sus tokens y al 95% de su plata, o al revés, y la columna de
       * tokens no distingue los dos casos.
       *
       * Es además la columna que anticipa el corte por plata, que es el que
       * ahora existe por comercio.
       */
      usdCap,
      usdUsedForCap,
      percentOfUsdCap: usdCap === null ? null : porcentajeDelTope(usdUsedForCap, usdCap),
      // `null` quiere decir "usa su fracción"; un número, que alguien le puso
      // ese techo a mano. La pantalla tiene que poder distinguirlo.
      usdCapOverride: Number.isFinite(politica?.usdCap) ? politica.usdCap : null,

      percentOfPlatformUsd:
        usdBudget === UNLIMITED || usdBudget <= 0
          ? null
          : round((platformCostUsd / usdBudget) * 100, 1),
      // La política, para que la tabla sea el lugar donde se mira Y se actúa.
      // `share: null` quiere decir "usa la global", y la pantalla tiene que
      // poder distinguir eso de "le pusieron justo la global".
      share: Number.isFinite(politica?.share) ? politica.share : null,
      suspended: politica?.suspended === true,
      suspendedReason: politica?.suspendedReason || null,

      /**
       * CÓMO VIENE ESTE COMERCIO CONTRA EL MES PASADO.
       *
       * Las demás columnas comparan contra un TECHO, y eso deja ciego al
       * comercio que se desliza: duplica su consumo todos los meses y sigue
       * lejos de su tope, así que ninguna alarma se enciende hasta que ya se
       * comió el presupuesto. Acá se compara contra SÍ MISMO.
       *
       * `comparableUsd` y `previousComparableUsd` son los MISMOS días de cada
       * mes (ver diasComparables), no los totales: el mes en curso va por la
       * mitad y compararlo entero contra el anterior mostraría a todos los
       * comercios cayendo. `previousUsd` sí es el mes anterior completo, que
       * es otro dato y sirve para otra cosa: cuánto costó de verdad.
       *
       * Todo en null cuando no hay con qué comparar —el día 1, o un comercio
       * que arrancó este mes—, que es distinto de un 0%.
       */
      previousUsd: tendencia?.previousUsd ?? null,
      comparableUsd: tendencia?.comparableUsd ?? null,
      previousComparableUsd: tendencia?.previousComparableUsd ?? null,
      changePercent: tendencia?.changePercent ?? null,
    }
  })

  // Un comercio suspendido dejó de consumir, así que no tiene filas en el libro
  // y se caía de la tabla — justo el que alguien decidió vigilar, invisible en
  // la pantalla desde donde se lo tiene que poder levantar. Se agregan en cero.
  const yaEstan = new Set(filasConPolitica.map(f => f.tenantId))
  const faltantes = Object.entries(politicas).filter(
    ([tenantId, politica]) => !yaEstan.has(tenantId) && politica.suspended,
  )

  if (faltantes.length === 0) return filasConPolitica

  // `status` va en el select porque las filas de abajo informan si el comercio
  // todavía existe. Sin él la bandera quedaría siempre en undefined y la
  // pantalla le ofrecería acciones a un comercio dado de baja.
  const tenants = await Tenant.find({ _id: { $in: faltantes.map(([id]) => id) } })
    // Con lo que paga: la fila muestra su tope, y sin esto saldría del catálogo.
    .select(`name hostname status ${CONTRACTED_PRICE_FIELDS} ${PERIOD_ALLOWANCE_FIELDS}`)
    
    .lean()

  const porId = new Map(tenants.map(t => [String(t._id), t]))
  // No tienen filas en el libro este mes, o sea que no gastaron: nada de antes del cobro.
  const cuposEnCero = await getAllowancesByTenant(period, tenants, new Map()).catch(() => new Map())

  const enCero = faltantes.map(([tenantId, politica]) => {
    const tenant = porId.get(tenantId) || null
    // Un comercio pausado tiene tendencia igual, y es justo la que explica por
    // qué está en cero: gastaba y dejó de gastar. Sin esto la fila mostraría
    // guiones donde la respuesta ya estaba calculada.
    const tendencia = tendencias.get(tenantId) || null
    const cupo = cuposEnCero.get(tenantId) || null
    const topes = topesDelComercio(tenant, politica, cupo)

    return {
      tenantId,
      name: tenant?.name || tenant?.hostname || '(comercio eliminado)',
      plan: tenant?.plan || null,

      // Las mismas banderas que el bloque de arriba, y por el mismo motivo.
      // Este reporte devuelve filas por dos caminos —las que tienen movimientos
      // en el libro y las de comercios pausados sin consumo— y una bandera que
      // sólo existe en uno de los dos deja la guarda de la pantalla a medias:
      // en la otra mitad vuelve a ofrecer acciones sobre comercios que ya no
      // están.
      tenantGone: !tenant,
      tenantStatus: tenant?.status || null,

      tokens: 0,
      toolCalls: 0,
      operations: 0,
      platformCostUsd: 0,
      tenantProviderCostUsd: 0,
      keySources: [],
      usesOwnKey: false,
      // Mismos campos que el bloque de arriba: un comercio pausado tiene topes
      // igual, y una bandera que solo existe en uno de los dos caminos deja la
      // pantalla a medias.
      contractedPriceArs: topes.priceArs,
      platformAccount: Boolean(tenant) && isPlatformTenant(tenant),
      planCredits: topes.planCredits,
      creditCap: topes.creditCap,
      creditsUsed: 0,
      percentOfCap: topes.creditCap === null ? null : porcentajeDelTope(0, topes.creditCap),
      allowance: cupoParaMostrar(cupo),
      usdCap: topes.usdCap,
      usdUsedForCap: 0,
      percentOfUsdCap: topes.usdCap === null ? null : porcentajeDelTope(0, topes.usdCap),
      usdCapOverride: Number.isFinite(politica.usdCap) ? politica.usdCap : null,
      percentOfPlatformUsd: null,
      share: Number.isFinite(politica.share) ? politica.share : null,
      suspended: true,
      suspendedReason: politica.suspendedReason || null,

      // Los mismos campos que el bloque de arriba, por el mismo motivo: una
      // columna que solo existe en la mitad de las filas deja la tabla a
      // medias.
      previousUsd: tendencia?.previousUsd ?? null,
      comparableUsd: tendencia?.comparableUsd ?? null,
      previousComparableUsd: tendencia?.previousComparableUsd ?? null,
      changePercent: tendencia?.changePercent ?? null,
    }
  })

  return [...filasConPolitica, ...enCero]
}

// ─── RITMO DE QUEMA Y PRONÓSTICO ─────────────────────────────────────────────
//
// Todo lo de arriba contesta "cuánto llevo". Ninguna contesta "cuánto voy a
// llevar", que es la única que permite actuar ANTES.
//
// La diferencia entre las dos es el tiempo que uno tiene para hacer algo. El
// disyuntor corta cuando ya se gastó; el aviso del 80% avisa cuando faltan dos
// días a ritmo normal y unas horas a ritmo desbocado. Un pronóstico que dice
// "al ritmo de esta semana llegás al techo el día 18" avisa el día 6.

/**
 * El gasto día por día del período.
 *
 * Sale del LIBRO y no del contador agregado: el contador tiene un solo número
 * por mes y no se puede derivar de él ninguna serie. Es también la base de la
 * detección de anomalías, que necesita comparar un día contra los anteriores.
 *
 * @returns {Promise<Array<{day: number, costUsd: number, tokens: number, operations: number}>>}
 */
export const getPeriodDailySpend = async period => {
  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const conSigno = campo => ({ $cond: [esDevolucion, { $multiply: [campo, -1] }, campo] })

  const filas = await AiConsumptionLedger.aggregate([
    {
      $match: {
        period,
        event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.REFUNDED] },
      },
    },
    {
      $group: {
        // UTC, igual que el período: agrupar en hora local haría que el gasto
        // del día 1 a las 00:30 de Buenos Aires cayera en el día anterior, que
        // ni siquiera pertenece a este período.
        _id: { $dayOfMonth: { date: '$createdAt', timezone: 'UTC' } },
        costUsd: { $sum: conSigno({ $ifNull: ['$costUsd', 0] }) },
        tokens: {
          $sum: conSigno({
            $cond: [{ $eq: [{ $ifNull: ['$unit', 'units'] }, 'tokens'] }, '$amount', 0],
          }),
        },
        operations: { $sum: conSigno(1) },
      },
    },
    { $sort: { _id: 1 } },
  ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })

  return filas.map(fila => ({
    day: fila._id,
    costUsd: round(fila.costUsd, 6),
    tokens: fila.tokens || 0,
    operations: fila.operations || 0,
  }))
}

// Cuántos días mira el ritmo "reciente".
//
// SIETE Y NO TRES NI TREINTA. Tres días capturan cualquier pico —un bulk
// import de un martes proyecta un mes catastrófico que no va a pasar— y el mes
// entero diluye justamente lo que hay que ver: un comercio que se desbocó el
// día 20 queda escondido bajo diecinueve días normales. Siete además cubre la
// semana completa, y el consumo de una tienda tiene forma semanal: los fines de
// semana no se parecen a los martes.
const DIAS_RITMO_RECIENTE = 7

/**
 * A este ritmo, ¿cuándo se llega al techo?
 *
 * DOS RITMOS Y NO UNO, Y SE PROYECTA CON EL PEOR
 *
 * El promedio del mes es estable pero lento en reaccionar; el de los últimos
 * siete días ve el cambio pero se sacude con un pico. Se calculan los dos, se
 * proyecta con el MAYOR y se dice cuál se usó.
 *
 * Proyectar con el mayor no es pesimismo: este número existe para dar tiempo, y
 * un pronóstico que subestima el gasto no da ninguno. El costo de equivocarse
 * hacia arriba es mirar la pantalla un día de más; hacia abajo, es el
 * presupuesto agotado sin aviso.
 *
 * QUÉ PASA CON UN PERÍODO PASADO
 *
 * No se proyecta nada: ya terminó, y "va a llegar al techo el día 18" sobre un
 * mes cerrado es una afirmación sin sentido. Se devuelve la serie igual, que es
 * lo que sirve para mirar un mes viejo.
 */
export const buildForecast = ({ period, daily, spentUsd, usdBudget, now = new Date() }) => {
  const esPeriodoEnCurso = period === getCurrentPeriod()
  const diasDelMes = diasDelPeriodo(period)

  // Los días transcurridos incluyen el de hoy, que está a medio andar. Contarlo
  // entero bajaría el promedio diario y correría el pronóstico hacia adelante —
  // justo el error que este número no puede cometer.
  const diaDeHoy = esPeriodoEnCurso ? now.getUTCDate() : diasDelMes
  const diasCompletos = Math.max(1, diaDeHoy - 1)

  // Se excluye HOY de los dos promedios, por lo mismo.
  const cerrados = daily.filter(d => d.day < diaDeHoy)
  const gastoCerrado = cerrados.reduce((total, d) => total + d.costUsd, 0)

  const promedioDelMes = gastoCerrado / diasCompletos

  const recientes = cerrados.filter(d => d.day > diaDeHoy - 1 - DIAS_RITMO_RECIENTE)
  const diasRecientes = Math.min(diasCompletos, DIAS_RITMO_RECIENTE)
  const promedioReciente =
    recientes.reduce((total, d) => total + d.costUsd, 0) / Math.max(1, diasRecientes)

  const base = {
    dailyAvgUsd: round(promedioDelMes, 4),
    recentAvgUsd: round(promedioReciente, 4),
    daysElapsed: diasCompletos,
    daysInPeriod: diasDelMes,
    recentWindowDays: DIAS_RITMO_RECIENTE,
    daily,
  }

  // Sin techo en plata no hay nada contra qué proyectar, y sin días cerrados no
  // hay ritmo: el día 1 del mes, cualquier proyección sería inventada.
  if (!esPeriodoEnCurso || usdBudget === UNLIMITED || usdBudget <= 0 || cerrados.length === 0) {
    return { ...base, projectedUsd: null, exhaustionDay: null, willExhaust: null, basis: null }
  }

  const ritmo = Math.max(promedioDelMes, promedioReciente)
  const basis = promedioReciente >= promedioDelMes ? 'recent' : 'month'

  const diasQueFaltan = diasDelMes - diasCompletos
  const proyectado = spentUsd + ritmo * diasQueFaltan

  // El día en que el acumulado cruza el techo, si lo cruza dentro del mes.
  // Se resuelve con una división y no iterando día por día porque el ritmo es
  // constante por construcción: iterar daría el mismo número con más código.
  const loQueFalta = usdBudget - spentUsd
  const exhaustionDay =
    ritmo > 0 && loQueFalta >= 0 && Math.ceil(loQueFalta / ritmo) <= diasQueFaltan
      ? diasCompletos + Math.max(1, Math.ceil(loQueFalta / ritmo))
      : null

  return {
    ...base,
    projectedUsd: round(proyectado, 2),
    // Cuánto del techo se va a haber usado al cerrar el mes. Arriba de 100 es
    // la señal: el disyuntor va a cortar antes de que termine.
    projectedPercent: round((proyectado / usdBudget) * 100, 1),
    // null = a este ritmo no llega al techo este mes. Distinto de que falte el
    // dato para calcularlo, que es cuando todo el bloque viene en null.
    exhaustionDay,
    willExhaust: proyectado > usdBudget,
    // Con cuál de los dos ritmos se proyectó: el reciente avisa que algo cambió
    // esta semana, y es una información distinta de la proyección misma.
    basis,
  }
}

// ─── ANOMALÍAS ───────────────────────────────────────────────────────────────
//
// Todo lo demás compara contra un TECHO. Eso deja ciego el caso más común de
// desborde: un comercio chico que multiplica por cincuenta su consumo habitual
// y sigue lejísimos del techo, porque su techo estaba pensado para un comercio
// grande. No va a disparar ninguna alarma hasta que sea tarde, y para entonces
// se comió el presupuesto de todos.
//
// Lo que detecta esto es distinto: cada comercio contra SÍ MISMO. No importa
// cuánto gasta, importa cuánto cambió.

// Cuántos días de historia hacen falta antes de poder decir "esto es raro".
//
// Con menos, cualquier comercio nuevo aparecería como anomalía el día que
// empieza a usar el producto, que es exactamente lo que uno quiere que pase y
// no algo para alarmarse.
const MINIMO_DIAS_BASE = 3

// Cuánto tiene que multiplicar su propia costumbre para llamar la atención.
//
// TRES Y NO DOS. El consumo de una tienda tiene forma semanal: un lunes puede
// ser el doble de un domingo sin que pase nada raro. Duplicar generaría un
// aviso por semana y eso entrena a ignorarlos.
const FACTOR_ANOMALIA = 3

// Piso en plata, para que un múltiplo grande sobre nada no sea noticia.
//
// Sin esto, pasar de USD 0,001 a USD 0,01 son "diez veces más" y no significa
// nada. USD 0,25 en un día es, medido, unas 125 operaciones contra las ~5 que
// hace por día un comercio activo — y es el 15% de lo que la plataforma ENTERA
// puede gastar en un día con un techo de USD 50 al mes.
const PISO_ANOMALIA_USD = 0.25

/** La mediana, que es lo que hace que un solo pico no corrompa la base. */
const mediana = valores => {
  if (valores.length === 0) return 0

  const ordenados = [...valores].sort((a, b) => a - b)
  const medio = Math.floor(ordenados.length / 2)

  return ordenados.length % 2 === 0
    ? (ordenados[medio - 1] + ordenados[medio]) / 2
    : ordenados[medio]
}

/**
 * Comercios que hoy están gastando muy por encima de SU propia costumbre.
 *
 * MEDIANA Y NO PROMEDIO. Un solo día desbocado dentro de la base levantaría el
 * promedio lo suficiente como para que el segundo día desbocado pareciera
 * normal — o sea que el mecanismo se desactivaría solo justo cuando empieza a
 * hacer falta. La mediana no se mueve por un valor extremo.
 *
 * SE COMPARA HOY, NO EL ÚLTIMO DÍA CERRADO. Un día de atraso puede ser todo el
 * presupuesto: el objetivo es enterarse mientras está pasando. La contra es que
 * a las 2 de la mañana el día lleva poco acumulado y no dispara nada — es un
 * falso negativo temprano, no un falso positivo, y esa es la dirección correcta
 * para equivocarse acá.
 *
 * @returns {Promise<Array>} ordenadas por cuánto se pasaron, la peor primero
 */
export const getSpendAnomalies = async (period, { now = new Date() } = {}) => {
  // Solo tiene sentido sobre el mes en curso: sobre uno cerrado no hay nada que
  // hacer con el dato.
  if (period !== getCurrentPeriod()) return []

  const hoy = now.getUTCDate()
  if (hoy <= MINIMO_DIAS_BASE) return []

  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const conSigno = campo => ({ $cond: [esDevolucion, { $multiply: [campo, -1] }, campo] })

  const filas = await AiConsumptionLedger.aggregate([
    {
      $match: {
        period,
        event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.REFUNDED] },
      },
    },
    {
      $group: {
        _id: {
          tenantId: '$tenantId',
          day: { $dayOfMonth: { date: '$createdAt', timezone: 'UTC' } },
        },
        costUsd: { $sum: conSigno({ $ifNull: ['$costUsd', 0] }) },
        operations: { $sum: conSigno(1) },
      },
    },
  ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })

  // Por comercio: los días cerrados son la base, hoy es lo que se compara.
  const porComercio = new Map()

  for (const fila of filas) {
    const tenantId = String(fila._id.tenantId)
    const entrada = porComercio.get(tenantId) || { base: [], hoy: null }

    if (fila._id.day === hoy) {
      entrada.hoy = { costUsd: fila.costUsd || 0, operations: fila.operations || 0 }
    } else if (fila._id.day < hoy) {
      entrada.base.push(fila.costUsd || 0)
    }

    porComercio.set(tenantId, entrada)
  }

  const sospechosos = []

  for (const [tenantId, { base, hoy: consumoDeHoy }] of porComercio) {
    if (!consumoDeHoy || base.length < MINIMO_DIAS_BASE) continue
    if (consumoDeHoy.costUsd < PISO_ANOMALIA_USD) continue

    const habitual = mediana(base)

    // Un comercio que nunca gastó nada y hoy gasta: la división no sirve, pero
    // el caso es real y hay que reportarlo. Se informa el múltiplo en null, que
    // es distinto de "no se pasó".
    const factor = habitual > 0 ? consumoDeHoy.costUsd / habitual : null

    if (factor !== null && factor < FACTOR_ANOMALIA) continue

    sospechosos.push({
      tenantId,
      todayUsd: round(consumoDeHoy.costUsd, 4),
      todayOperations: consumoDeHoy.operations,
      typicalUsd: round(habitual, 4),
      // null = arrancó de cero, no hay múltiplo que calcular.
      factor: factor === null ? null : round(factor, 1),
      baselineDays: base.length,
    })
  }

  if (sospechosos.length === 0) return []

  // La peor primero. Las que arrancan de cero van arriba de todo: no tienen
  // múltiplo con qué ordenarse y son, por definición, un cambio total. Se
  // comparan por separado y no con un Infinity de relleno, porque dos null
  // darían Infinity − Infinity = NaN y un comparador que devuelve NaN deja el
  // orden indefinido.
  sospechosos.sort((a, b) => {
    if (a.factor === null && b.factor === null) return b.todayUsd - a.todayUsd
    if (a.factor === null) return -1
    if (b.factor === null) return 1
    return b.factor - a.factor
  })

  // El nombre del comercio: sin él la lista es de ObjectId y no se puede actuar
  // sobre ella. Una consulta para todos y no una por fila.
  const tenants = await Tenant.find({ _id: { $in: sospechosos.map(s => s.tenantId) } })
    .select('name hostname')
    
    .lean()

  const porId = new Map(tenants.map(t => [String(t._id), t]))

  return sospechosos.map(s => ({
    ...s,
    name: porId.get(s.tenantId)?.name || porId.get(s.tenantId)?.hostname || '(comercio eliminado)',
  }))
}

// ─── UN COMERCIO, DÍA POR DÍA ────────────────────────────────────────────────
//
// La tabla dice QUIÉN y cuánto cambió. Esto contesta las dos que vienen
// después, y que hasta acá no tenían dónde mirarse:
//
//   ¿CUÁNDO cambió?  Un comercio que triplicó puede haberlo hecho de a poco
//                    —creció el negocio, y eso se cobra— o en un día, que es
//                    un bug o un abuso. La decisión no es la misma y el total
//                    del mes no las distingue.
//   ¿EN QUÉ?         El mismo total repartido en análisis de mercado o en
//                    mensajes del agente lleva a palancas distintas.
//
// Va en su propio endpoint y NO en el reporte general: una serie diaria por
// comercio son treinta y un valores por cada uno, y la pantalla se abre para
// mirar el total. Con cientos de comercios eso es un reporte que nadie puede
// cargar para contestar una pregunta que se hace sobre uno solo.

/**
 * Rellena los días que no tienen movimientos.
 *
 * El gráfico necesita la serie COMPLETA: con los días salteados, un comercio
 * que gastó el 3 y el 20 dibuja dos barras pegadas y parece que gastó dos días
 * seguidos. Se rellena acá y no en la pantalla para que el dato llegue ya con
 * la forma que tiene el mes.
 */
/**
 * Un id de Mongo de verdad: 24 caracteres hexadecimales.
 *
 * NO SE USA mongoose.Types.ObjectId.isValid, Y ESTO LO DESCUBRIÓ UN TEST.
 *
 * Esa función acepta además CUALQUIER string de 12 caracteres, porque un
 * ObjectId son 12 bytes y lo interpreta como los bytes crudos: 'no-soy-un-id'
 * pasa la validación y se convierte en el id 6e6f2d736f792d756e2d6964. El
 * efecto no es un error —es una pantalla vacía que dice "(comercio
 * eliminado)"— que es la peor forma de fallar: parece una respuesta.
 */
const ES_OBJECT_ID = /^[0-9a-f]{24}$/i

const serieDensa = (filas, dias) => {
  const porDia = new Map(filas.map(f => [f._id, f]))

  return Array.from({ length: dias }, (_, i) => {
    const fila = porDia.get(i + 1)

    return {
      day: i + 1,
      costUsd: round(fila?.costUsd || 0, 6),
      tokens: fila?.tokens || 0,
      operations: fila?.operations || 0,
    }
  })
}

/**
 * Todo lo que hace falta para entender a UN comercio: su mes día por día, el
 * mes anterior para comparar, y en qué se le fue.
 *
 * @param {string} tenantId
 * @param {string} period
 * @returns {Promise<object|null>} null si el id no es válido
 */
export const getTenantSpendDetail = async (tenantId, period, { now = new Date() } = {}) => {
  if (!ES_OBJECT_ID.test(String(tenantId || ''))) return null

  const id = new mongoose.Types.ObjectId(String(tenantId))
  const anterior = getPreviousPeriod(period)

  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const conSigno = campo => ({ $cond: [esDevolucion, { $multiply: [campo, -1] }, campo] })
  const soloTokens = {
    $cond: [{ $eq: [{ $ifNull: ['$unit', 'units'] }, 'tokens'] }, '$amount', 0],
  }

  // El filtro base de las tres consultas. `tenantId` primero y `period`
  // después es el orden del índice { tenantId, period, metric }, así que las
  // tres se resuelven sin recorrer la colección.
  const movimientos = {
    event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.REFUNDED] },
  }

  const scope = { tenantId: id }

  const [porDia, porMetrica, porModelo, tenant] = await Promise.all([
    // Los dos meses en una sola pasada, por el mismo motivo que en la
    // tendencia: es el mismo conjunto de filas.
    AiConsumptionLedger.aggregate([
      {
        $match: {
          tenantId: id,
          period: { $in: [period, anterior].filter(Boolean) },
          ...movimientos,
        },
      },
      {
        $group: {
          _id: {
            period: '$period',
            day: { $dayOfMonth: { date: '$createdAt', timezone: 'UTC' } },
          },
          costUsd: { $sum: conSigno({ $ifNull: ['$costUsd', 0] }) },
          tokens: { $sum: conSigno(soloTokens) },
          operations: { $sum: conSigno(1) },
        },
      },
    ]).option(scope),

    AiConsumptionLedger.aggregate([
      { $match: { tenantId: id, period, ...movimientos } },
      {
        $group: {
          _id: '$metric',
          costUsd: { $sum: conSigno({ $ifNull: ['$costUsd', 0] }) },
          tokens: { $sum: conSigno(soloTokens) },
          operations: { $sum: conSigno(1) },
        },
      },
      { $sort: { costUsd: -1 } },
    ]).option(scope),

    // Por modelo van solo los consumos: una devolución no lleva modelo
    // confiable y restarla de un modelo que no es el suyo movería el gasto de
    // un renglón a otro.
    AiConsumptionLedger.aggregate([
      { $match: { tenantId: id, period, event: LEDGER_EVENT.CONSUMED, model: { $ne: null } } },
      {
        $group: {
          _id: '$model',
          costUsd: { $sum: { $ifNull: ['$costUsd', 0] } },
          tokens: { $sum: soloTokens },
          operations: { $sum: 1 },
        },
      },
      { $sort: { costUsd: -1 } },
    ]).option(scope),

    Tenant.findById(id)
      .select('name hostname plan status')
      .lean()
      .catch(() => null),
  ])

  const delMes = porDia.filter(f => f._id.period === period).map(f => ({ ...f, _id: f._id.day }))
  const delAnterior = porDia
    .filter(f => f._id.period === anterior)
    .map(f => ({ ...f, _id: f._id.day }))

  const daily = serieDensa(delMes, diasDelPeriodo(period))
  const previousDaily = anterior ? serieDensa(delAnterior, diasDelPeriodo(anterior)) : []

  const sumar = (serie, campo) => serie.reduce((total, d) => total + (d[campo] || 0), 0)

  // Los mismos días de cada mes, con el mismo criterio que la columna de la
  // tabla: el total del mes en curso contra el del anterior completo mostraría
  // una caída que es del calendario y no del comercio.
  const dias = diasComparables(period, now)
  const comparableUsd = dias >= 1 ? sumar(daily.slice(0, dias), 'costUsd') : null
  const previousComparableUsd = dias >= 1 ? sumar(previousDaily.slice(0, dias), 'costUsd') : null

  return {
    tenantId: String(id),
    name: tenant?.name || tenant?.hostname || '(comercio eliminado)',
    plan: tenant?.plan || null,
    tenantGone: !tenant,
    tenantStatus: tenant?.status || null,

    period,
    previousPeriod: anterior,

    daily,
    previousDaily,

    totals: {
      costUsd: round(sumar(daily, 'costUsd'), 6),
      tokens: sumar(daily, 'tokens'),
      operations: sumar(daily, 'operations'),
    },
    previousTotals: {
      costUsd: round(sumar(previousDaily, 'costUsd'), 6),
      tokens: sumar(previousDaily, 'tokens'),
      operations: sumar(previousDaily, 'operations'),
    },

    comparison: {
      days: dias >= 1 ? dias : 0,
      costUsd: comparableUsd === null ? null : round(comparableUsd, 6),
      previousCostUsd: previousComparableUsd === null ? null : round(previousComparableUsd, 6),
      changePercent:
        previousComparableUsd > 0
          ? round(((comparableUsd - previousComparableUsd) / previousComparableUsd) * 100, 1)
          : null,
    },

    byMetric: porMetrica.map(f => ({
      metric: f._id,
      costUsd: round(f.costUsd, 6),
      tokens: f.tokens || 0,
      operations: f.operations || 0,
    })),
    byModel: porModelo.map(f => ({
      model: f._id,
      costUsd: round(f.costUsd, 6),
      tokens: f.tokens || 0,
      operations: f.operations || 0,
    })),
  }
}

/**
 * Lo que Henkart vendió sobre la key compartida: la suma de los planes vigentes.
 *
 * Es el techo que crece solo con cada comercio. No corta nada: lo que limita a cada
 * uno es su plan, así que esta suma es lo máximo que la plataforma puede tener que
 * pagar. Contra ella se mide el freno manual, que sí corta para todos: por debajo de
 * este número, el freno puede dejar sin IA a comercios dentro de lo que compraron.
 *
 * Cuentan los que hoy tienen derecho a la IA, incluidas las pruebas vigentes. Quien
 * tiene su propia clave cuenta igual: la clave entra recién con la bolsa agotada, y la
 * bolsa la paga Henkart. No cuentan los pausados.
 */
const getPlatformCommitmentInternal = async ({ background = false } = {}) => {
  const [tenants, politicas] = await Promise.all([
    Tenant.find({
      status: 'active',
      // La cuenta de Henkart gasta sin suscripción: si no contara, el freno quedaría corto.
      // Las exentas a mano tampoco dependen de su estado: sin traerlas por id, una con la
      // suscripción cancelada gastaba sin tope y su gasto no entraba en la suma.
      $or: [
        { subscriptionStatus: { $in: ['trialing', 'active', 'past_due'] } },
        ...[getPlatformTenantFilter()].filter(Boolean),
        { _id: { $in: getBillingExemptTenantIds().filter(id => mongoose.isValidObjectId(id)) } },
      ],
    })
      .select(
        `subscriptionPastDueAt updatedAt ${CONTRACTED_PRICE_FIELDS} ${PERIOD_ALLOWANCE_FIELDS}`,
      )
      
      .lean(),
    getAllTenantAiPolicies(
      background ? { platformScope: 'worker:platform-commitment' } : undefined,
    ),
  ])

  const compromiso = { tenants: 0, credits: 0, tokens: 0, usd: 0, byPlan: {}, exemptSpendUsd: 0 }

  // LAS CUENTAS QUE NO PAGAN CUENTAN POR LO QUE GASTAN.
  //
  // La de Henkart (y las de AI_BILLING_EXEMPT_TENANT_IDS) no tienen tope: su cupo es
  // ilimitado. Por su plan comprometían casi nada, pero lo que gastaban sí entraba en el
  // contador contra el que corta el freno. Cada prueba del dueño se comía el margen de los
  // comercios que pagan, hasta cortarles la IA con su bolsa sin usar. Ahora suman lo que
  // gastaron este mes, si es más que lo de su plan.
  const exentas = tenants.filter(tenant => isBillingExemptTenant(tenant))
  const gastoExentas = new Map()

  if (exentas.length) {
    const period = getCurrentPeriod()
    const tenantIds = exentas.map(tenant => tenant._id)
    // Los tokens salen del libro y no de los contadores del comercio: el análisis de
    // imagen cuenta usos, no tokens, y sus tokens sí entran en el contador del freno.
    const [filas, tokensPorComercio] = await Promise.all([
      AiUsage.find({ period, tenantId: { $in: tenantIds } })
        .select('tenantId estimatedCostUsd reservedCostUsd')
        .setOptions({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })
        .lean(),
      getPlatformTokensByTenant({ period, tenantIds }),
    ])
    const plataPorComercio = new Map(
      filas.map(fila => [String(fila.tenantId), getMonthSpend(fila).usd]),
    )

    for (const id of tenantIds.map(String)) {
      const usd = plataPorComercio.get(id) || 0
      const tokens = tokensPorComercio.get(id) || 0
      if (usd > 0 || tokens > 0) gastoExentas.set(id, { usd, tokens })
    }
  }

  for (const tenant of tenants) {
    const politica = politicas[String(tenant._id)] || null
    const gastado = gastoExentas.get(String(tenant._id))

    if (politica?.suspended || !getSubscriptionState(tenant).entitled) {
      // Suspendida ya no compromete nada para adelante, pero lo que gastó este mes
      // sigue en el contador del freno: si no se suma, se come el margen de los demás.
      compromiso.tokens += gastado?.tokens || 0
      compromiso.usd += gastado?.usd || 0
      compromiso.exemptSpendUsd += gastado?.usd || 0
      continue
    }

    const delPlan = getPlanCommitment(tenant.plan, {
      priceArs: getContractedPlanPriceArs(tenant),
    })
    // Una prueba compromete su parte del plan, y quien no pagó ni este mes ni el
    // anterior no compromete nada (getPeriodAllowance). Lo que se arrastra del mes
    // anterior no se descuenta: lo comprometido es un máximo, y quedarse corto acá
    // apretaría el freno de todos.
    const fraccion =
      getTenantPlanFraction(politica?.share ?? null) * getPeriodAllowance(tenant).fraction
    const manual = Number.isFinite(politica?.usdCap) ? politica.usdCap : null
    const plata = delPlan.usd * fraccion

    const delPlanUsd = manual !== null ? Math.min(manual, plata) : plata
    const delPlanTokens = Math.floor(delPlan.tokens * fraccion)

    compromiso.tenants += 1
    compromiso.credits += Math.floor(delPlan.credits * fraccion)
    compromiso.tokens += Math.max(delPlanTokens, gastado?.tokens || 0)
    compromiso.usd += Math.max(delPlanUsd, gastado?.usd || 0)
    compromiso.exemptSpendUsd += gastado?.usd || 0
    compromiso.byPlan[tenant.plan] = (compromiso.byPlan[tenant.plan] || 0) + 1
  }

  return {
    ...compromiso,
    usd: round(compromiso.usd, 2),
    exemptSpendUsd: round(compromiso.exemptSpendUsd, 2),
  }
}

 
export const getPlatformCommitment = ({ background = false } = {}) =>
  background
    ? runWithPlatformBackgroundContext(() => getPlatformCommitmentInternal({ background: true }))
    : getPlatformCommitmentInternal()

// Cada cuánto se vuelve a sumar lo comprometido. El freno tiene margen para que un
// comercio nuevo entre sin problema hasta la próxima pasada.
const COMMITMENT_REFRESH_MS = 5 * 60 * 1000

let commitmentTimer = null

/**
 * Suma lo comprometido y lo deja en memoria para el freno.
 *
 * Si falla, se sigue con lo último que se supo: un error de lectura no puede mover el
 * freno de todos los comercios.
 */
export const refreshPlatformCommitment = async () => {
  try {
    setPlatformCommitmentSnapshot(await getPlatformCommitment({ background: true }))
  } catch (error) {
    logger.warn('[AI COMPROMISO] No se pudo actualizar el freno automático', {
      error: error.message,
    })
  }
}

// El tope de cada comercio sale de lo que deja su plan en dólares, así que el dólar va
// primero: lo comprometido se suma con la cotización ya actualizada.
const refrescarDolarYCompromiso = () =>
  refreshRevenueFxRate()
    .catch(() => undefined)
    .then(() => refreshPlatformCommitment())
    .catch(() => undefined)

export const startPlatformCommitmentRefresher = () => {
  if (commitmentTimer) return

  refrescarDolarYCompromiso()
  commitmentTimer = setInterval(refrescarDolarYCompromiso, COMMITMENT_REFRESH_MS)
  commitmentTimer.unref?.()
}

export const stopPlatformCommitmentRefresher = () => {
  if (commitmentTimer) clearInterval(commitmentTimer)
  commitmentTimer = null
}

const getPlatformSpendSnapshotInternal = async (period = getCurrentPeriod()) => {
  const budget = getPlatformMonthlyTokenBudget()
  const usdBudget = getPlatformMonthlyUsdBudget()

  // UN SOLO reloj para todo el reporte. La tabla por comercio y el bloque que
  // explica contra qué se comparó usan el mismo corte de días, y dos llamadas
  // a `new Date()` pueden caer a los dos lados de la medianoche UTC: el
  // reporte diría "doce días" sobre filas calculadas con trece.
  const ahora = new Date()

  const [
    usage,
    byMetric,
    byModel,
    byModelRoute,
    quality,
    byKeySource,
    byTenant,
    daily,
    anomalies,
    settingHistory,
    reconciliation,
    commitment,
    ultimoInterruptor,
  ] = await Promise.all([
    AiPlatformUsage.findOne({ period }).lean(),
    getPeriodSpendByMetric(period),
    getPeriodSpendByModel(period),
    getPeriodModelRouteSpend(period).catch(error => {
      logger.warn('[AI MODELO] No se pudieron calcular las rutas', {
        period,
        error: error.message,
      })
      return []
    }),
    getPeriodQuality(period),
    getSpendByKeySource(period),
    getPeriodSpendByTenant(period, { now: ahora, trend: true }),
    getPeriodDailySpend(period),
    // No tumba el reporte si falla: es una señal adicional, y perderla no
    // puede dejar sin pantalla a quien necesita ver el gasto.
    getSpendAnomalies(period, { now: ahora }).catch(error => {
      logger.warn('[AI ANOMALÍAS] No se pudieron calcular', {
        period,
        error: error.message,
      })
      return []
    }),
    getPlatformAiSettingHistory(10, { settings: LIMIT_SETTINGS }).catch(() => []),
    // La diferencia entre el contador y el libro, SIN corregir. Va acá y no
    // en un script que alguien tiene que acordarse de correr: una
    // reconciliación que nadie mira es código muerto, y este contador es el
    // que decide si el disyuntor corta la IA de todos los comercios.
    //
    // Nunca escribe desde esta lectura. Corregir un agregado como efecto
    // secundario de abrir una pantalla es la clase de sorpresa que uno no
    // quiere en el camino de la plata: el reporte muestra, la corrección se
    // pide.
    rebuildPlatformProjection({ period }).catch(error => {
      logger.warn('[AI RECONCILE] No se pudo calcular la diferencia', {
        period,
        error: error.message,
      })
      return null
    }),
    // Tampoco tumba la pantalla: sin este número se sigue viendo todo el gasto.
    getPlatformCommitment().catch(error => {
      logger.warn('[AI COMPROMISO] No se pudo sumar lo vendido por plan', {
        error: error.message,
      })
      return null
    }),
    // Quién lo tocó es contexto: sin ese dato la pantalla igual dice si está apagada.
    getLatestPlatformAiSetting(PLATFORM_AI_SETTINGS.AI_DISABLED).catch(() => null),
  ])

  const tokens = Number(usage?.tokens || 0)
  const hasBudget = budget !== UNLIMITED

  // Lo gastado Y lo comprometido: el pronóstico tiene que partir del mismo
  // número contra el que corta el disyuntor, o diría que hay margen donde el
  // medidor ya está cortando.
  const gastadoUsd = Number(usage?.estimatedCostUsd || 0) + Number(usage?.reservedCostUsd || 0)

  // El porcentaje del techo que esté MÁS CERCA de cortar — el mismo criterio
  // que usa el medidor para decidir el escalón, y el mismo que usa el aviso por
  // email. Con los dos techos puestos, mirar solo el de tokens deja pasar el
  // caso en que la cadena de respaldo entrega un modelo cinco veces más caro:
  // el gasto va por el 90% y el volumen por el 30%.
  const percentPeorTecho = Math.max(
    usdBudget !== UNLIMITED && usdBudget > 0 ? (gastadoUsd / usdBudget) * 100 : 0,
    hasBudget && budget > 0 ? (tokens / budget) * 100 : 0,
  )

  const forecast = buildForecast({
    period,
    daily,
    spentUsd: gastadoUsd,
    usdBudget,
    now: ahora,
  })

  return {
    period,
    budget: {
      // null y no 0: "sin disyuntor configurado" es una situación distinta de
      // "el techo es cero", y la pantalla las tiene que mostrar distinto.
      tokens: hasBudget ? budget : null,
      configured: hasBudget,
      // De dónde sale el valor vigente: 'panel', 'env', el cálculo automático
      // o 'default' (respaldo de emergencia cuando no hay ENV ni snapshot).
      source: getPlatformBudgetSource(),
      // Los avisos viven en el mismo objeto que el techo porque se leen juntos:
      // un 47% no dice nada sin saber que el próximo escalón es 50.
      alertedThreshold: Number(usage?.alertedThreshold || 0),
      // El techo en PLATA, que es lo que Henkart paga. Va al lado del de tokens
      // y no en lugar de él: miden cosas distintas, y la pantalla tiene que
      // poder mostrar que el gasto va por el 90% mientras el volumen va por el
      // 30% — que es exactamente lo que pasa cuando la cadena de respaldo
      // entrega un modelo cinco veces más caro.
      usd: usdBudget === UNLIMITED ? null : usdBudget,
      usdConfigured: usdBudget !== UNLIMITED,
      usdSource: getPlatformUsdBudgetSource(),
      // Los máximos a mano, para editarlos: `tokens` y `usd` son los que rigen.
      overrides: getPlatformBrakeOverrides(),
    },
    // El interruptor general, con quién lo tocó y por qué: viendo "apagada" lo primero
    // que hace falta saber es si se puede prender.
    aiSwitch: {
      disabled: isPlatformAiDisabled(),
      changedByEmail: ultimoInterruptor?.changedByEmail || null,
      reason: ultimoInterruptor?.reason || null,
      changedAt: ultimoInterruptor?.createdAt || null,
    },
    // Lo vendido por plan, y si el freno manual quedó por debajo. El freno corta
    // para todos: si es menor a lo vendido, puede dejar sin IA a quien pagó.
    commitment: commitment && {
      ...commitment,
      brakeBelowTokens: hasBudget && budget < commitment.tokens,
      brakeBelowUsd: usdBudget !== UNLIMITED && usdBudget < commitment.usd,
    },
    consumption: {
      tokens,
      percentUsed: hasBudget && budget > 0 ? round((tokens / budget) * 100, 1) : null,
      remainingTokens: hasBudget ? Math.max(0, budget - tokens) : null,
      // El costo del contador de plataforma, que es el que Henkart paga.
      estimatedCostUsd: round(usage?.estimatedCostUsd || 0, 2),
      // Plata comprometida por operaciones en vuelo, todavía sin liquidar. El
      // techo mira la SUMA de las dos; la auditoría contable, solo la gastada.
      reservedCostUsd: round(usage?.reservedCostUsd || 0, 2),
      percentUsdUsed:
        usdBudget !== UNLIMITED && usdBudget > 0
          ? round(
              ((Number(usage?.estimatedCostUsd || 0) + Number(usage?.reservedCostUsd || 0)) /
                usdBudget) *
                100,
              1,
            )
          : null,
      lastActivityAt: usage?.lastActivityAt || null,
    },
    breaker: {
      trippedAt: usage?.breakerTrippedAt || null,
      tripped: Boolean(usage?.breakerTrippedAt),
      // 'tokens' o 'usd'. La acción es distinta: si cortó la plata hay que
      // decidir si se gasta más; si cortó el volumen, hay que buscar qué está
      // consumiendo de más.
      reason: usage?.breakerReason || null,
    },
    // Hacia dónde va el mes. Es lo único de esta pantalla que mira adelante:
    // todo lo demás dice cuánto se gastó, y para cuando eso alarma, ya se
    // gastó.
    forecast,
    // Comercios que hoy están gastando muy por encima de SU propia costumbre.
    // Es la única señal que no compara contra un techo: un comercio chico puede
    // multiplicar por cincuenta su consumo y seguir lejísimos del suyo.
    anomalies,
    // En qué escalón de servicio está la plataforma AHORA, y dónde empieza cada
    // uno. Se deriva del mismo porcentaje que ya está en `consumption` y no de
    // una segunda medición: dos números que tendrían que coincidir y se
    // calculan por caminos distintos terminan no coincidiendo.
    //
    // Los umbrales viajan con el nivel porque sin ellos "modo economía" es una
    // etiqueta sin referencia: lo que hace falta saber es a cuánto está del
    // siguiente escalón.
    degradation: {
      level: degradationLevelFor(percentPeorTecho),
      percentUsed: round(percentPeorTecho, 1),
      economyAt: DEGRADATION_ECONOMY_PERCENT,
      essentialAt: DEGRADATION_ESSENTIAL_PERCENT,
    },
    // null cuando no se pudo calcular: es distinto de "no hay diferencia", y
    // la pantalla lo tiene que poder distinguir.
    reconciliation,
    byMetric,
    byModel,
    byModelRoute,
    quality,
    // QUIEN PAGA, QUE NO ES LO MISMO QUE CUANTO SE CONSUME.
    //
    //   platformCostUsd        lo que paga Henkart
    //   tenantProviderCostUsd  lo que el proveedor le cobro a la key usada
    //
    // Con key de plataforma coinciden. Con key del comercio el primero es cero
    // y el segundo no, y antes ese segundo no se calculaba: el consumo BYOK
    // entraba al libro con costo cero y ahi moria. El comercio no sabia cuanto
    // gastaba y Henkart no sabia cuanto le estaba ahorrando esa key.
    byKeySource,
    // QUIÉN se lo gastó.
    //
    // Es la vista que convierte un total en algo sobre lo que se puede actuar.
    // Todo el resto del reporte es agregado —por métrica, por modelo, por
    // calidad, por origen de key— y ninguna de esas vistas contesta la
    // pregunta que uno se hace cuando el disyuntor corta: quién fue.
    //
    // Con un comercio, el agregado y el detalle son el mismo número. Con diez,
    // un techo compartido sin saber quién lo consume solo permite castigar a
    // todos por igual.
    byTenant,
    /**
     * CONTRA QUÉ se comparó cada comercio.
     *
     * El porcentaje de cambio de cada fila no se puede leer sin esto. «+180%»
     * significa una cosa si son doce días contra doce y otra si es un mes
     * entero contra otro, y la pantalla tiene que poder decirlo en vez de
     * dejar que cada uno suponga.
     *
     * `days: 0` quiere decir que no hubo comparación: es el día 1 del mes y no
     * hay ningún día cerrado todavía.
     */
    comparison: {
      previousPeriod: getPreviousPeriod(period),
      days: Math.max(0, diasComparables(period, ahora)),
      // Un mes cerrado se compara entero contra el anterior entero; el mes en
      // curso, solo hasta el último día cerrado.
      partial: period === getCurrentPeriod(),
    },
    // Quién movió el techo, cuándo y por qué. Va en el mismo reporte porque un
    // salto en el consumo y un cambio de límite se leen juntos o no se leen.
    settingHistory,
  }
}

/**
 * El desglose del mes de UN comercio, por unidad y por función.
 *
 * POR QUÉ EXISTE: EL PANEL DEL COMERCIO DECÍA DE DÓNDE SALÍA LA PLATA, Y SE
 * EQUIVOCABA.
 *
 * El panel mostraba un costo con la leyenda «estimación sobre los tokens
 * consumidos». Medido contra producción el 16/10/2026, en el período 2026-10:
 *
 *   1.605 tokens de gemini-3.1-flash-lite      USD 0,000553     1,7%
 *   3 búsquedas Tavily + 1 extracción          USD 0,032       98,3%
 *   -------------------------------------------------------------
 *   total                                      USD 0,032553
 *
 * Los tokens explicaban el 1,7% de un costo que la leyenda les atribuía
 * entero. No es un detalle de redacción: un comercio que quiere gastar menos
 * mira «tokens» y toca la palanca equivocada. La que mueve la aguja es cuántos
 * análisis de mercado corre, porque cada uno dispara llamadas a herramientas
 * que cuestan ~59 veces más que los tokens que generan.
 *
 * POR QUÉ DEL LEDGER Y NO DE AiUsage
 *
 * Mismo motivo que getPeriodSpendByTenant: AiUsage es la proyección y no tiene
 * el concepto de llamada a herramienta —sus contadores son de tokens y
 * unidades—, así que el dato no existe de ese lado. Se comprobó contra la base:
 * las filas de herramienta traían amount 3 y 1, y el contador marketTokens
 * quedó en 1.605, no en 1.609. Las herramientas no incrementan ninguna métrica
 * que el comercio pueda ver, pero sí su costo y el techo de la plataforma.
 *
 * Leer del libro es además lo que hace que el panel del comercio y el reporte
 * de plataforma muestren el MISMO detalle: una sola fuente, un solo número.
 *
 * Es una agregación chica y acotada por { tenantId, period }, que es el prefijo
 * del índice: no recorre la colección.
 */
export const getTenantConsumptionBreakdown = async (tenantId, period) => {
  const vacio = {
    period,
    totalCostUsd: 0,
    totalTenantProviderCostUsd: 0,
    byUnit: {
      tokens: { amount: 0, costUsd: 0, tenantProviderCostUsd: 0, operations: 0 },
      toolCalls: { amount: 0, costUsd: 0, tenantProviderCostUsd: 0, operations: 0 },
      units: { amount: 0, costUsd: 0, tenantProviderCostUsd: 0, operations: 0 },
    },
    byMetric: [],
  }

  if (!ES_OBJECT_ID.test(String(tenantId || '')) || !period) return vacio

  const id = new mongoose.Types.ObjectId(String(tenantId))

  // Una devolución resta, igual que en el resto del reporte: sin el signo, un
  // fallo del proveedor que devolvió la reserva inflaría el consumo del mes.
  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const conSigno = campo => ({ $cond: [esDevolucion, { $multiply: [campo, -1] }, campo] })

  const filas = await AiConsumptionLedger.aggregate([
    {
      $match: {
        tenantId: id,
        period,
        event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.REFUNDED] },
      },
    },
    {
      $group: {
        _id: { metric: '$metric', unit: { $ifNull: ['$unit', 'units'] } },
        // costUsd es lo que paga Henkart; tenantProviderCostUsd es lo que
        // factura el proveedor a la key del comercio. En BYOK son distintos.
        // Las filas históricas sin el nuevo campo conservan el costo anterior.
        costUsd: { $sum: conSigno({ $ifNull: ['$costUsd', 0] }) },
        tenantProviderCostUsd: {
          $sum: conSigno({
            $ifNull: ['$tenantProviderCostUsd', { $ifNull: ['$costUsd', 0] }],
          }),
        },
        amount: { $sum: conSigno('$amount') },
        operations: { $sum: conSigno(1) },
      },
    },
  ]).option({ tenantId: id })

  if (!filas.length) return vacio

  const byUnit = { ...vacio.byUnit }
  const porMetrica = new Map()

  for (const fila of filas) {
    const unidad = fila._id.unit in byUnit ? fila._id.unit : 'units'

    byUnit[unidad] = {
      amount: byUnit[unidad].amount + (fila.amount || 0),
      costUsd: byUnit[unidad].costUsd + (fila.costUsd || 0),
      tenantProviderCostUsd:
        byUnit[unidad].tenantProviderCostUsd + (fila.tenantProviderCostUsd || 0),
      operations: byUnit[unidad].operations + (fila.operations || 0),
    }

    const metric = fila._id.metric || 'otros'
    const previo = porMetrica.get(metric) || {
      metric,
      label: AI_METRIC_LABELS[metric] || metric,
      costUsd: 0,
      tenantProviderCostUsd: 0,
      tokens: 0,
      toolCalls: 0,
      units: 0,
      operations: 0,
    }

    previo.costUsd += fila.costUsd || 0
    previo.tenantProviderCostUsd += fila.tenantProviderCostUsd || 0
    previo[unidad] += fila.amount || 0
    previo.operations += fila.operations || 0
    porMetrica.set(metric, previo)
  }

  const redondearUnidad = u => ({
    ...u,
    costUsd: round(u.costUsd, 6),
    tenantProviderCostUsd: round(u.tenantProviderCostUsd, 6),
  })

  return {
    period,
    totalCostUsd: round(
      Object.values(byUnit).reduce((total, u) => total + u.costUsd, 0),
      6,
    ),
    totalTenantProviderCostUsd: round(
      Object.values(byUnit).reduce((total, u) => total + u.tenantProviderCostUsd, 0),
      6,
    ),
    byUnit: {
      tokens: redondearUnidad(byUnit.tokens),
      toolCalls: redondearUnidad(byUnit.toolCalls),
      units: redondearUnidad(byUnit.units),
    },
    byMetric: [...porMetrica.values()]
      .map(m => ({
        ...m,
        costUsd: round(m.costUsd, 6),
        tenantProviderCostUsd: round(m.tenantProviderCostUsd, 6),
      }))
      .sort((a, b) => b.costUsd - a.costUsd),
  }
}

/**
 * Reporte consolidado reservado al dueño de la plataforma. Este wrapper no
 * obtiene identidad de argumentos; la identidad la establece el middleware
 * tras validar usuario admin + allowlist.
 */
export const getPlatformSpendSnapshot = (period = getCurrentPeriod()) => {
  if (!getPlatformOwnerContext()) {
    throw Object.assign(new Error('El reporte de gasto requiere dueño de plataforma autenticado'), {
      code: 'PLATFORM_OWNER_CONTEXT_REQUIRED',
    })
  }
  return getPlatformSpendSnapshotInternal(period)
}
export default {
  getPeriodSpendByMetric,
  getPeriodSpendByModel,
  getPeriodQuality,
  getPeriodSpendByTenant,
  getTenantSpendDetail,
  getTenantConsumptionBreakdown,
  getPlatformSpendSnapshot,
}
