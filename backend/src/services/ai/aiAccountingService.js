// 📁 src/services/ai/aiAccountingService.js
//
// Mantiene las proyecciones fieles al libro, y avisa cuando no lo son.
//
// LA REGLA
//
//   AiConsumptionLedger = fuente de verdad
//   AiUsage             = proyección
//   AiPlatformUsage     = proyección
//   Reportes            = consultas
//
// POR QUÉ LAS PROYECCIONES NO SE DERIVAN EN CALIENTE
//
// Sería lo natural: escribir el libro y que los agregados salgan de él. No se
// puede con AiUsage, y el motivo es concreto: el tope de cuota viaja DENTRO
// del filtro del findOneAndUpdate que reserva, y eso es lo que hace atómico el
// control. Un número que hay que calcular agregando el ledger no puede ir
// adentro de ese filtro — habría que leerlo primero y escribir después, que es
// la carrera que este paquete entero viene cerrando.
//
// Así que el medidor sigue escribiendo el agregado y el libro en el mismo
// acto. Lo que hace de AiUsage una PROYECCIÓN y no una segunda verdad es que
// se pueda reconstruir desde el libro, y que la diferencia se vea.
//
// POR QUÉ ESTO ES UN ARCHIVO Y NO DOS
//
// Proyectar y reconciliar son la misma responsabilidad mirada desde dos
// momentos: reconstruir el agregado desde el libro, y comparar antes de
// reconstruir. Separarlas dejaría un archivo cuyo único consumidor es el otro.
//
// PRIMERO DETECTAR, DESPUÉS CORREGIR
//
// El ciclo automático NUNCA corrige. Detecta, registra y avisa. Corregir un
// agregado sin que una persona haya mirado la evidencia es la forma más rápida
// de convertir un bug de lectura en pérdida de datos — y ya pasó una vez acá:
// la primera versión de esta reconciliación bajaba un contador correcto de 3 a
// 2 cuando al libro le faltaba una fila.

import { pasadaProgramada, TRABAJO } from '../../utils/candadoDeTrabajos.js'
import mongoose from 'mongoose'

import AiConsumptionLedger, { LEDGER_EVENT } from '../../models/aiConsumptionLedgerModel.js'
import AiOperation from '../../models/aiOperationModel.js'
import AiProviderCall, { CALL_ID } from '../../models/aiProviderCallModel.js'
import AiPlatformUsage from '../../models/aiPlatformUsageModel.js'
import AiUsage from '../../models/aiUsageModel.js'
import Tenant from '../../models/tenantModel.js'
import logger from '../../../config/logger.js'
import { AI_METRICS, AI_METRIC_LIST } from './aiPlanPolicy.js'
import { getCurrentPeriod } from './aiPeriod.js'
import { notifyAccountingDrift } from './aiBudgetNotifier.js'
import { runWithPlatformBackgroundContext } from '../../utils/platformAccessContext.js'

const round = (value, decimals = 4) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Number(number.toFixed(decimals))
}

/**
 * Las métricas cuyo `amount` son tokens. Sus filas llevan unit:'tokens' y las
 * de cuota llevan unit:'units'; mezclarlas da un número sin sentido.
 */
const TOKEN_METRIC_NAMES = new Set([AI_METRICS.AGENT_TOKENS, AI_METRICS.MARKET_TOKENS])

/**
 * Debajo de esto, una diferencia de costo es ruido de punto flotante y no
 * plata perdida: son las mismas sumas hechas en otro orden. Un décimo de
 * centavo.
 */
const COST_TOLERANCE_USD = 0.0001

/** El $match de una agregación necesita el ObjectId, no la cadena. */
const toObjectId = value =>
  value instanceof mongoose.Types.ObjectId ? value : new mongoose.Types.ObjectId(String(value))

/** Las filas viejas anteriores al campo `unit` valen como unidades, igual que el default del schema. */
const UNIT = { $ifNull: ['$unit', 'units'] }

// ─── RECONCILIACIÓN ─────────────────────────────────────────────────────────
//
// QUÉ HACE A AiUsage UNA PROYECCIÓN Y NO UNA FUENTE PARALELA
//
// El pipeline es AiOperation → claim → AiProviderCall → ledger → agregados.
// El ledger es el libro: append-only, una fila por movimiento, con el precio
// del momento congelado adentro. AiUsage y AiPlatformUsage son agregados que
// existen por una razón operativa: el tope de cuota vive DENTRO del filtro del
// findOneAndUpdate que reserva, y eso es lo que hace atómico el control. Un
// número que hay que calcular agregando el ledger no puede ir adentro de ese
// filtro — habría que leerlo primero y escribir después, que es exactamente la
// carrera que todo este trabajo viene cerrando.
//
// Así que los agregados se quedan materializados. Lo que los convierte en
// PROYECCIONES y no en una segunda verdad es esto: que se puedan recalcular
// desde el ledger, y que la diferencia se pueda ver.
//
// CÓMO SE RECONSTRUYE CADA CONTADOR
//
// `unit` es lo que separa las filas que suman de las que no, y sin eso el
// número da cualquier cosa. El caso que lo demuestra es `vision`: reservar
// escribe una fila de UNA UNIDAD, y los tokens que esa unidad gastó escriben
// otra fila de TOKENS, con la misma métrica. El contador de cuota solo
// contiene la primera — recordTokenSpend no toca counters, solo el costo—.
// Sumar las dos daría un contador de visión en cientos de miles.
//
// Las devoluciones restan. Las reservas SUMAN, a diferencia del reporte de
// gasto, porque el contador de cuota se incrementa al reservar: ahí el número
// no mide plata gastada sino cupo tomado.

/**
 * Recalcula los contadores de un comercio desde el ledger y reporta la
 * diferencia. Por defecto NO escribe.
 *
 * @param {Object} params
 * @param {string} params.tenantId
 * @param {string} params.period
 * @param {boolean} [params.apply=false] - si corrige AiUsage o solo informa
 * @returns {Promise<ReconciliationReport>}
 *
 * @typedef {Object} ReconciliationReport
 * @property {Object} counters - por métrica: { stored, ledger, drift }
 * @property {Object} cost     - { stored, ledger, drift }
 * @property {boolean} hasDrift
 * @property {boolean} applied
 */
export const rebuildTenantProjection = async ({ tenantId, period, apply = false }) => {
  if (!tenantId || !period) {
    throw new Error('rebuildTenantProjection requiere tenantId y period')
  }

  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const conSigno = campo => ({ $cond: [esDevolucion, { $multiply: [campo, -1] }, campo] })

  // EL CONTADOR SE LEE PRIMERO. Mismo motivo que en rebuildPlatformProjection:
  // leyendo el libro antes, una operación que entra en el medio queda contada
  // de los dos lados de la resta —su fila todavía no está en el libro pero su
  // incremento ya está en el contador— y la corrección se la come.
  const almacenado = await AiUsage.findOne({ tenantId, period }).setOptions({ tenantId }).lean()

  const filas = await AiConsumptionLedger.aggregate([
    { $match: { tenantId: toObjectId(tenantId), period } },
    {
      $group: {
        _id: { metric: '$metric', unit: UNIT },
        amount: { $sum: conSigno('$amount') },
        costUsd: { $sum: conSigno('$costUsd') },
      },
    },
  ]).option({ tenantId: toObjectId(tenantId) })

  // ¿ESTÁ COMPLETO EL LIBRO?
  //
  // Declarar al ledger fuente de verdad solo vale si el ledger tiene todo. Y
  // hoy puede no tenerlo: writeLedgerEntry no se espera y se traga los errores
  // que no son clave repetida, justamente para que la contabilidad nunca rompa
  // una operación de IA. Si esa escritura falla, el contador subió y la fila
  // no existe.
  //
  // Sin esta comprobación, corregir "desde el libro" DESTRUYE el número bueno:
  // medido, un contador correcto en 3 con una fila perdida quedaba en 2.
  //
  // AiOperation es el contraste confiable porque se escribe ANTES de tocar
  // ningún contador y SÍ se espera: es el candado del cobro. Si tiene
  // operaciones que el ledger no conoce, el que está incompleto es el ledger.
  const [operaciones, enElLedger] = await Promise.all([
    AiOperation.distinct('operationId', { tenantId, period }).setOptions({ tenantId }),
    AiConsumptionLedger.distinct('operationId', { tenantId, period }).setOptions({ tenantId }),
  ])

  // Las filas de una llamada extra entran al ledger como 'operacion:llamada',
  // así que hay que reconocer la operación adentro de esa clave compuesta.
  //
  // ESTO DECÍA split(':')[0] Y ERA UN BUG QUE APAGABA LA RECONCILIACIÓN ENTERA.
  //
  // Asumía que un operationId no lleva dos puntos. El del agente sí:
  //
  //   AiOperation     agent:6a4dcc91…:msg_d87f0262-…
  //   ledger          agent:6a4dcc91…:msg_d87f0262-…:main
  //   split(':')[0]   "agent"                            ← no coincide con nada
  //
  // Resultado medido en producción: 8 de 23 operaciones del período se
  // reportaban como ausentes del libro teniendo sus tres filas —la reserva y
  // las dos llamadas—, ledgerComplete quedaba en false, y la corrección
  // automática se negaba a aplicar. O sea que el drift real que la
  // reconciliación existe para cerrar (−17.223 tokens, −0,006 USD) no se
  // cerraba nunca, y el panel mostraba números viejos sin que nada avisara.
  //
  // Y fallaba justo para el agente, que es el mayor consumidor: el único
  // llamador que namespacea su clave es el que más filas escribe.
  //
  // Ahora se indexan TODOS los prefijos en los límites de ':', así que la
  // operación se encuentra sin importar cuántos segmentos tenga su clave ni
  // cuántos le agregue el callId — 'tool:tavily_search' agrega dos.
  const conocidas = new Set()
  for (const id of enElLedger.filter(Boolean)) {
    const partes = String(id).split(':')
    for (let i = 1; i <= partes.length; i += 1) {
      conocidas.add(partes.slice(0, i).join(':'))
    }
  }

  const missingFromLedger = operaciones.filter(id => id && !conocidas.has(id))
  const ledgerComplete = missingFromLedger.length === 0

  // Cada métrica lee SOLO las filas de su propia unidad. Es la línea de la que
  // depende que el número signifique algo — ver el caso de `vision` arriba.
  const delLedger = new Map(filas.map(f => [`${f._id.metric}:${f._id.unit}`, f]))

  const counters = {}
  let hasDrift = false

  for (const metric of AI_METRIC_LIST) {
    const unidad = TOKEN_METRIC_NAMES.has(metric) ? 'tokens' : 'units'
    const ledger = Math.round(delLedger.get(`${metric}:${unidad}`)?.amount || 0)
    const stored = Math.round(Number(almacenado?.counters?.[metric] || 0))
    const drift = stored - ledger

    counters[metric] = { stored, ledger, drift }
    if (drift !== 0) hasDrift = true
  }

  // NO SE REDONDEA ANTES DE COMPARAR
  //
  // Acá se redondeaba a 4 decimales —el default de round()— y recién después
  // se comparaba contra COST_TOLERANCE_USD, que es 0.0001. Cuantizado a
  // diezmilésimas, la mínima diferencia no nula ES la tolerancia, y la
  // comparación es `>`: o sea que una deriva de exactamente un diezmilésimo
  // no se reporta y la siguiente visible es el doble.
  //
  // Es el mismo defecto que tenía auditAccounting, en version más leve: allá
  // se redondeaba a centavos y la tolerancia quedaba cien veces fuera de
  // alcance. Medido el 19/09/2026 sobre Henkart: la auditoría veía 0.000027 de
  // diferencia y esta función informaba deriva CERO, porque 1.066759 y
  // 1.066786 caen en el mismo diezmilésimo. Dos herramientas sobre los mismos
  // datos, sin acuerdo sobre qué significa "cuadra".
  //
  // Redondear sigue estando bien para PRESENTAR. Para comparar, no.
  const costoLedger = filas.reduce((suma, f) => suma + Number(f.costUsd || 0), 0)
  const costoAlmacenado = Number(almacenado?.estimatedCostUsd || 0)
  const costDrift = costoAlmacenado - costoLedger

  // La tolerancia absorbe el ruido real de punto flotante, que sobre este
  // libro se midió en 6.7e-16 con 203 filas y 2.7e-8 proyectado a dos
  // millones — doce órdenes de magnitud por debajo de este umbral.
  if (Math.abs(costDrift) > COST_TOLERANCE_USD) hasDrift = true

  const report = {
    tenantId: String(tenantId),
    period,
    counters,
    // Redondeado solo para INFORMAR, a la misma precisión que auditAccounting.
    // La comparación de arriba ya se hizo con los valores crudos.
    cost: {
      stored: round(costoAlmacenado, 6),
      ledger: round(costoLedger, 6),
      drift: round(costDrift, 6),
    },
    hasDrift,
    // false = al libro le faltan filas, así que la diferencia de arriba NO es
    // un contador inflado: es un libro corto. Corregir contra él sería borrar
    // consumo real.
    ledgerComplete,
    missingFromLedger: missingFromLedger.slice(0, 20),
    applied: false,
  }

  if (!apply || !hasDrift) return report

  if (!ledgerComplete) {
    logger.error('[AI RECONCILE] No se corrige: al ledger le faltan operaciones', {
      tenantId: String(tenantId),
      period,
      missing: missingFromLedger.length,
      ejemplos: missingFromLedger.slice(0, 5),
    })

    return report
  }

  /**
   * SE CORRIGE CON $inc DEL DESVÍO, NO CON $set DEL VALOR DEL LIBRO.
   *
   * Acá decía que un `$set` «deja el agregado exactamente en lo que el libro
   * dice, sin importar cuántas veces se corra esto», y la idempotencia es
   * cierta. Lo que no contemplaba es la CONCURRENCIA: entre la lectura y esta
   * escritura, una operación de IA puede incrementar los mismos contadores, y
   * el `$set` la pisa. En contadores de CUOTA eso le regala consumo al
   * comercio; en `estimatedCostUsd`, le abarata el costo que ve el margen.
   *
   * `$inc` del desvío es atómico y conmuta con esos incrementos: lo que entra
   * en el medio sobrevive sumándose. Y sigue siendo idempotente, porque el
   * desvío se vuelve a medir en cada corrida: la segunda vez vale cero.
   */
  const incrementos = { estimatedCostUsd: -costDrift }
  // El filtro lleva los valores leídos, por el mismo motivo que en la
  // proyección de plataforma: `$inc` no pisa lo concurrente pero tampoco
  // vuelve coherentes dos lecturas independientes. Si algo cambió desde la
  // foto, no se escribe y se informa.
  const filtro = { tenantId, period, estimatedCostUsd: costoAlmacenado }

  for (const [metric, valores] of Object.entries(counters)) {
    if (valores.drift === 0) continue

    incrementos[`counters.${metric}`] = -valores.drift
    filtro[`counters.${metric}`] = valores.stored
  }

  const escritura = await AiUsage.updateOne(filtro, { $inc: incrementos }).setOptions({ tenantId })

  if (escritura.matchedCount === 0) {
    logger.warn(
      '[AI RECONCILE] El contador del comercio cambió durante el cálculo: no se corrigió',
      {
        tenantId: String(tenantId),
        period,
        nota: 'Hubo consumo concurrente. Volvé a correrlo con el sistema quieto.',
      },
    )

    return { ...report, applied: false, raced: true }
  }

  logger.warn('[AI RECONCILE] Contadores corregidos desde el ledger', {
    tenantId: String(tenantId),
    period,
    counters: Object.fromEntries(
      Object.entries(counters)
        .filter(([, v]) => v.drift !== 0)
        .map(([k, v]) => [k, v.drift]),
    ),
    costDrift,
  })

  return { ...report, applied: true }
}

/**
 * Lo mismo para el contador de plataforma, que es el que mide el disyuntor.
 *
 * Es el más importante de los dos: si este se desalinea hacia arriba, el freno
 * de emergencia se dispara antes de tiempo y deja sin IA a TODOS los
 * comercios. Hacia abajo es peor todavía, porque el freno no se dispara.
 *
 * Solo cuenta las filas de tokens que NO son de una key del comercio: un
 * consumo BYOK gasta la cuota de Google del comercio, no la de la plataforma.
 */
/**
 * QUÉ FILAS DEL LIBRO LAS PAGÓ Henkart, QUE NO ES LO MISMO QUE «NO ES BYOK».
 *
 * EL CASO QUE ROMPÍA, Y ERA DESTRUCTIVO
 *
 * «Con key propia el comercio le paga a Google, pero la herramienta la paga
 * Henkart igual: la clave de Tavily es de la plataforma, no del comercio.» Eso
 * está escrito en recordToolSpend, y por eso esa función incrementa
 * AiPlatformUsage aunque el comercio sea BYOK.
 *
 * Pero la fila que escribe al libro lleva el `keySource` del COMERCIO
 * ('tenant'), porque describe con qué key corrió la operación. Filtrar por
 * `keySource != 'tenant'` dejaba esas filas afuera: el contador tenía ese
 * gasto y el libro reconstruido no.
 *
 * Con `apply` eso no es un informe inexacto, es destructivo — reescribe el
 * contador SIN el costo de las herramientas de los comercios BYOK, borrando
 * plata que Henkart pagó de verdad, y la auditoría posterior da el número
 * rebajado por bueno.
 *
 * Hoy no muerde porque no hay ningún comercio con key propia; muerde el día
 * que se active el primero. Las dos definiciones viven acá juntas y no una en
 * cada función, porque si discrepan el descuadre es permanente y sin síntoma.
 */
const PAGADO_POR_LA_PLATAFORMA = {
  $or: [{ keySource: { $ne: 'tenant' } }, { unit: 'toolCalls' }],
}

/** La misma regla, como expresión, para los `$group` que separan BYOK. */
const ES_BYOK = {
  $and: [
    { $eq: [{ $ifNull: ['$keySource', 'platform'] }, 'tenant'] },
    { $ne: [{ $ifNull: ['$unit', 'units'] }, 'toolCalls'] },
  ],
}

/**
 * Los tokens que Henkart pagó en el período por cada comercio pedido, con la misma regla
 * que el contador del disyuntor: filas de tokens consumidas y pagadas por la plataforma.
 *
 * El consumo del comercio no alcanza para esto: el análisis de imagen guarda cuántas
 * veces se usó, no cuántos tokens gastó, y esos tokens sí entran en el contador. Las
 * devoluciones no restan, igual que en el contador: los tokens ya se gastaron.
 *
 * Devuelve un Map de id (cadena) a tokens.
 */
export const getPlatformTokensByTenant = async ({ period, tenantIds = [] }) => {
  const ids = tenantIds.map(toObjectId)
  if (!period || !ids.length) return new Map()

  const filas = await AiConsumptionLedger.aggregate([
    {
      $match: {
        period,
        tenantId: { $in: ids },
        event: LEDGER_EVENT.CONSUMED,
        unit: 'tokens',
        ...PAGADO_POR_LA_PLATAFORMA,
      },
    },
    { $group: { _id: '$tenantId', tokens: { $sum: '$amount' } } },
  ]).option({ ignoreTenant: true, platformScope: 'platform:internal-readonly' })

  return new Map(filas.map(fila => [String(fila._id), Math.round(Number(fila.tokens) || 0)]))
}

const rebuildPlatformProjectionInternal = async ({ period, apply = false }) => {
  if (!period) throw new Error('rebuildPlatformProjection requiere period')

  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }

  /**
   * EL CONTADOR SE LEE PRIMERO, Y EL ORDEN ES PARTE DE LA CORRECCIÓN.
   *
   * Esto leía el libro y DESPUÉS el contador. Con esa secuencia, una
   * operación que entra en el medio queda contada de los dos lados de la
   * resta —su fila todavía no está en el libro pero su incremento ya está en
   * el contador— así que el desvío la toma por error y la corrección se la
   * come. Da igual que la escritura sea `$set` o `$inc`: el número ya venía
   * mal calculado.
   *
   * Leyendo el contador primero, todo lo que entra después queda fuera de la
   * foto y sobrevive como un `$inc` más encima de la corrección. El resultado
   * es `libro + lo que entró`, que es exactamente la verdad.
   */
  const almacenado = await AiPlatformUsage.findOne({ period }).lean()

  const [fila] = await AiConsumptionLedger.aggregate([
    {
      $match: {
        period,
        event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.REFUNDED] },
        ...PAGADO_POR_LA_PLATAFORMA,
      },
    },
    {
      $group: {
        _id: null,
        // Los tokens NO se devuelven aunque la operación se devuelva: ya se
        // gastaron contra Google pase lo que pase, y el disyuntor se mide con
        // ellos. Devolverlos volvería el techo mentiroso.
        tokens: {
          $sum: {
            $cond: [
              { $and: [{ $eq: [UNIT, 'tokens'] }, { $ne: ['$event', LEDGER_EVENT.REFUNDED] }] },
              '$amount',
              0,
            ],
          },
        },
        costUsd: {
          $sum: { $cond: [esDevolucion, { $multiply: ['$costUsd', -1] }, '$costUsd'] },
        },
      },
    },
  ]).option({ ignoreTenant: true, platformScope: 'platform:reconciliacion-ia' })

  const tokensLedger = Math.round(Number(fila?.tokens || 0))
  const tokensAlmacenados = Math.round(Number(almacenado?.tokens || 0))
  // Mismo criterio que rebuildTenantProjection: se compara crudo y se redondea
  // solo para informar. Redondear antes deja la tolerancia fuera de alcance.
  const costoLedger = Number(fila?.costUsd || 0)
  const costoAlmacenado = Number(almacenado?.estimatedCostUsd || 0)

  const tokenDrift = tokensAlmacenados - tokensLedger
  const costDrift = costoAlmacenado - costoLedger
  const hasDrift = tokenDrift !== 0 || Math.abs(costDrift) > COST_TOLERANCE_USD

  const report = {
    period,
    tokens: { stored: tokensAlmacenados, ledger: tokensLedger, drift: tokenDrift },
    // Redondeado solo para INFORMAR, a la misma precisión que auditAccounting.
    // La comparación de arriba ya se hizo con los valores crudos.
    cost: {
      stored: round(costoAlmacenado, 6),
      ledger: round(costoLedger, 6),
      drift: round(costDrift, 6),
    },
    hasDrift,
    applied: false,
  }

  if (!apply || !hasDrift) return report

  /**
   * SE CORRIGE CON $inc DEL DESVÍO, NO CON $set DE LA FOTO.
   *
   * LA CARRERA QUE CERRABA, SOBRE EL CONTADOR DE LA PLATA
   *
   * Entre el `aggregate` de arriba y esta escritura pasan milisegundos, y en
   * ese hueco una operación de IA puede incrementar el mismo documento. Con
   * `$set` de la foto, ese incremento se pisa: el gasto desaparece del
   * contador y el disyuntor queda midiendo de menos — exactamente el problema
   * que esta función viene a arreglar, reintroducido por el arreglo.
   *
   * `$inc` del desvío es atómico y CONMUTA con los incrementos normales: el
   * consumo que entra en el medio sobrevive, porque se suma en vez de
   * perderse. El resultado es el mismo cuando no hay concurrencia, y es el
   * correcto cuando la hay.
   *
   * El upsert conserva `$set` para los campos del documento nuevo: si no
   * existía, no hay nada que pisar y el desvío ES el total.
   */
  /**
   * Y LA CORRECCIÓN VA CONDICIONADA A QUE LA FOTO SIGA SIENDO LA FOTO.
   *
   * `$inc` evita PISAR un incremento concurrente, pero no vuelve coherentes
   * dos lecturas independientes. El caso: se lee el contador en 0, una
   * operación lo sube a 1 y su fila del libro entra antes de la agregación,
   * así que el desvío sale −1 y el `$inc` deja el contador en 2. Donde antes
   * se perdía plata, ahora se contaba dos veces.
   *
   * El filtro lleva los valores leídos: si el documento cambió desde
   * entonces, no hay match, no se escribe nada y se informa. Mejor no
   * corregir y decirlo que corregir mal en silencio — y como el desvío se
   * vuelve a medir en cada corrida, repetirla cuando el sistema está quieto
   * la resuelve.
   */
  const escritura = await AiPlatformUsage.updateOne(
    almacenado
      ? { period, tokens: tokensAlmacenados, estimatedCostUsd: costoAlmacenado }
      : { period },
    {
      $inc: { tokens: -tokenDrift, estimatedCostUsd: -costDrift },
      $setOnInsert: { period },
    },
    { upsert: !almacenado },
  )

  if (almacenado && escritura.matchedCount === 0) {
    logger.warn('[AI RECONCILE] El contador cambió durante el cálculo: no se corrigió', {
      period,
      nota: 'Hubo consumo concurrente. Volvé a correrlo con el sistema quieto.',
    })

    return { ...report, applied: false, raced: true }
  }

  logger.error('[AI RECONCILE] Contador de plataforma corregido desde el ledger', {
    period,
    tokenDrift,
    costDrift,
  })

  return { ...report, applied: true }
}

// ─── RELLENAR EL LIBRO DESDE LAS LLAMADAS AL PROVEEDOR ─────────────────────
//
// EL AGUJERO QUE CIERRA
//
// writeLedgerEntry escribe la fila SIN esperar y se traga los errores que no
// son clave repetida. Es deliberado: la contabilidad no puede ser el motivo
// por el que un comercio se quede sin IA. Pero si esa escritura falla, los
// contadores subieron y la fila no existe — y el libro, que es la fuente de
// verdad, queda incompleto sin que nada lo repare.
//
// rebuildTenantProjection ya DETECTA el caso: compara los operationId de
// AiOperation contra los del libro y se niega a "corregir" un contador cuando
// el libro está incompleto, justamente para no destruir el número bueno. Lo
// que faltaba era poder repararlo.
//
// NO HACE FALTA UNA COLECCIÓN NUEVA
//
// Una auditoría externa propuso agregar un AiAccountingOutbox. El outbox ya
// existe: es AiProviderCall. Se escribe CON await, antes de tocar ningún
// contador, y guarda costUsd, tenantProviderCostUsd, los tokens, el modelo
// que respondió, las tarifas aplicadas y —desde este cambio— keySource y
// plan. Agregar una tercera escritura al camino caliente para datos que ya
// están sería pagar dos veces por lo mismo.
//
// QUÉ RECONSTRUYE
//
// Reconstruye consumos con una llamada durable: tokens de modelos,
// créditos/consultas de herramientas y unidades como imágenes generadas.
// Las reservas y devoluciones no tienen una llamada al proveedor detrás: si
// falta una de esas filas, no hay de dónde sacar un importe real y este
// reconstructor no debe inventarlo.
//
// ES IDEMPOTENTE POR LA BASE, NO POR UNA COMPROBACIÓN
//
// La clave del libro es (tenant, operación, evento) con índice único, y la
// operación se compone igual que en el medidor —operationId, o
// `operationId:callId` cuando no es la llamada principal—. Escribir dos veces
// choca con 11000 y se descarta. No hay un `if (ya existe)` que pueda perder
// la carrera.

/** La misma clave que arma el medidor. Si difiere, esto duplica en vez de rellenar. */
const claveDeLibro = (operationId, callId) =>
  !operationId || !callId || callId === CALL_ID.MAIN ? operationId : `${operationId}:${callId}`

/**
 * La proyección global solo se reconstruye desde una tarea interna de
 * contabilidad. Los reportes HTTP pueden leer el resultado, no repararlo.
 */
export const rebuildPlatformProjection = options =>
  runWithPlatformBackgroundContext(() => rebuildPlatformProjectionInternal(options))

/**
 * Encuentra llamadas al proveedor sin fila en el libro y las repone.
 *
 * Por defecto NO escribe: primero se mira, después se decide. Mismo criterio
 * que el resto de este archivo.
 *
 * @returns {Promise<{period:string, checked:number, missing:Array, applied:boolean, written:number}>}
 */
const backfillLedgerFromProviderCallsInternal = async ({
  period = getCurrentPeriod(),
  apply = false,
} = {}) => {
  // ignoreTenant por el mismo motivo que el resto de este archivo: la
  // pregunta es de la plataforma y el barrido cruza comercios.
  // Las llamadas fallidas se guardan para observabilidad, pero nunca deben
  // reconstruirse como consumo: no representan una inferencia entregada.
  const llamadas = await AiProviderCall.find({ period, ok: { $ne: false } })
    .setOptions({ ignoreTenant: true, platformScope: 'platform:relleno-libro' })
    .lean()

  if (!llamadas.length) {
    return { period, checked: 0, missing: [], applied: false, written: 0 }
  }

  /**
   * Qué filas ya están, POR COMERCIO Y NO SÓLO POR CLAVE.
   *
   * EL FALSO NEGATIVO QUE CERRABA
   *
   * Esto usaba `distinct('operationId')` con ignoreTenant: un conjunto plano
   * de claves de TODOS los comercios. La unicidad del libro, en cambio, es
   * (tenantId, operationId) — y aiOperationModel documenta por qué: «dos
   * comercios pueden derivar la misma clave de sus propios datos —el id de un
   * job, el hash de una imagen— sin tener nada que ver entre sí».
   *
   * O sea que si al comercio A se le perdía la fila de una operación cuya
   * clave compuesta también existe para el comercio B, el barrido la daba por
   * presente. Dos consecuencias, y la segunda es la grave: no se reponía esa
   * fila, y el guard de «el libro está completo» que usa reconcileAiAccounting
   * decía que sí sobre un libro al que le faltaba el gasto de A.
   */
  const clavePorComercio = (tenantId, operationId, callId) =>
    `${String(tenantId)}|${claveDeLibro(operationId, callId)}`

  const presentes = await AiConsumptionLedger.find({
    period,
    event: { $in: [LEDGER_EVENT.CONSUMED, LEDGER_EVENT.REFUNDED] },
  })
    .select('tenantId operationId event')
    .setOptions({ ignoreTenant: true, platformScope: 'platform:relleno-libro' })
    .lean()

  const enElLibro = new Set()
  const intentosDevueltos = new Set()

  for (const fila of presentes) {
    if (fila.event !== LEDGER_EVENT.REFUNDED) continue
    const intento = String(fila.operationId || '').replace(/:refund$/, '')
    intentosDevueltos.add(`${String(fila.tenantId)}|${intento}`)
  }

  for (const fila of presentes) {
    if (fila.event !== LEDGER_EVENT.CONSUMED) continue
    const clave = `${String(fila.tenantId)}|${fila.operationId}`
    enElLibro.add(clave)

    /**
     * LA RESERVA ASIENTA POR INTENTO, LA LLAMADA NO.
     *
     * Desde que cada reintento tiene su propio attemptId, el consumo que deja la reserva
     * de una imagen va con clave `operación:attempt:<id>`, y la llamada al proveedor queda
     * con `operación` a secas. Comparando la clave exacta, toda imagen figuraba como
     * faltante: en producción saltó el aviso con 8 filas que estaban, con su costo. Y
     * reponerlas con apply escribía una segunda fila por imagen, o sea el doble de gasto.
     *
     * Un intento que se devolvió no cuenta: si una operación se reintentó, la fila del
     * intento devuelto no puede tapar la del intento que de verdad falta.
     */
    const intento = /^(.*):attempt:[^:]+$/.exec(String(fila.operationId || ''))
    if (intento && !intentosDevueltos.has(clave)) {
      enElLibro.add(`${String(fila.tenantId)}|${intento[1]}`)
    }
  }

  const faltantes = llamadas.filter(
    ll => !enElLibro.has(clavePorComercio(ll.tenantId, ll.operationId, ll.callId)),
  )

  const report = {
    period,
    checked: llamadas.length,
    missing: faltantes.map(ll => ({
      tenantId: String(ll.tenantId),
      operationId: claveDeLibro(ll.operationId, ll.callId),
      metric: ll.metric,
      unit: ll.tool || ll.usageUnit === 'toolCalls' ? 'toolCalls' : ll.usageUnit === 'units' ? 'units' : 'tokens',
      tool: ll.tool || null,
      provider: ll.provider || null,
      costUsd: round(
        Number(
          ll.tool
            ? ll.toolCostUsd || 0
            : ll.usageUnit === 'units'
              ? ll.unitCostTotalUsd || ll.costUsd || 0
              : ll.costUsd || 0,
        ),
        9,
      ),
    })),
    applied: false,
    written: 0,
  }

  if (!apply || !faltantes.length) return report

  let escritas = 0

  for (const ll of faltantes) {
    const isToolCall = Boolean(ll.tool) || ll.usageUnit === 'toolCalls'
    const isUnitCall = !isToolCall && ll.usageUnit === 'units'
    const providerCostUsd = isToolCall
      ? Number(ll.toolCostUsd) || 0
      : isUnitCall
        ? Number(ll.unitCostTotalUsd || ll.costUsd) || 0
        : Number(ll.costUsd) || 0
    const amount = isToolCall
      ? Number(ll.toolQuantity) || 0
      : isUnitCall
        ? Number(ll.unitQuantity) || 0
        : Number(ll.totalTokens) || 0

    try {
      await AiConsumptionLedger.create({
        tenantId: ll.tenantId,
        period: ll.period,
        event: LEDGER_EVENT.CONSUMED,
        operationId: claveDeLibro(ll.operationId, ll.callId),
        metric: ll.metric,
        amount: Math.max(0, Math.round(amount)),
        unit: isToolCall ? 'toolCalls' : isUnitCall ? 'units' : 'tokens',
        model: isToolCall ? null : ll.actualModel,
        provider: ll.provider ?? null,
        // null cuando la llamada es anterior a estos campos. No saber es
        // mejor que inventar un plan o una procedencia de key.
        keySource: ll.keySource ?? null,
        plan: ll.plan ?? null,
        inputTokens: isToolCall || isUnitCall ? null : ll.inputTokens ?? null,
        outputTokens: isToolCall || isUnitCall ? null : ll.outputTokens ?? null,
        totalTokens: isToolCall || isUnitCall ? null : ll.totalTokens ?? null,
        costUsd: providerCostUsd,
        tenantProviderCostUsd: Number(ll.tenantProviderCostUsd) || providerCostUsd,
        costCurrency: ll.costCurrency || 'USD',
        tenantProviderCostCurrency:
          ll.tenantProviderCostCurrency || ll.costCurrency || 'USD',
        priceInputPerMillion:
          isToolCall || isUnitCall ? null : ll.priceInputPerMillion ?? null,
        priceOutputPerMillion:
          isToolCall || isUnitCall ? null : ll.priceOutputPerMillion ?? null,
        priceCachedInputPerMillion:
          isToolCall || isUnitCall ? null : ll.priceCachedInputPerMillion ?? null,
        serviceTier: isToolCall || isUnitCall ? null : ll.serviceTier ?? null,
        tierMultiplier: isToolCall || isUnitCall ? null : ll.tierMultiplier ?? null,
        costEstimated: isToolCall
          ? false
          : isUnitCall
            ? Boolean(ll.unitPricingEstimated)
            : Boolean(ll.costEstimated),
        priceFallback: isToolCall
          ? false
          : isUnitCall
            ? Boolean(ll.unitPricingFallback)
            : Boolean(ll.priceFallback),
        tool: isToolCall ? ll.tool : null,
        toolFamily: isToolCall ? ll.toolFamily : null,
        toolQuantity: isToolCall ? ll.toolQuantity : null,
        toolUnitCostUsd: isToolCall ? ll.toolUnitCostUsd : null,
        toolPricingUnit: isToolCall ? ll.toolPricingUnit : null,
        toolSourceUrl: isToolCall ? ll.toolSourceUrl : null,
        toolPricingFallback: isToolCall ? Boolean(ll.toolPricingFallback) : false,
        toolPricingEstimated: isToolCall ? Boolean(ll.toolPricingEstimated ?? true) : false,
        unitLabel: isUnitCall ? ll.unitLabel : null,
        unitCostUsd: isUnitCall ? ll.unitCostUsd : null,
        unitPricingUnit: isUnitCall ? ll.unitPricingUnit : null,
        unitPricingSource: isUnitCall ? ll.unitPricingSource : null,
        unitSourceUrl: isUnitCall ? ll.unitSourceUrl : null,
        unitPricingEstimated: isUnitCall ? Boolean(ll.unitPricingEstimated) : false,
        unitPricingFallback: isUnitCall ? Boolean(ll.unitPricingFallback) : false,
        pricingVersion: ll.pricingVersion ?? null,
      })

      escritas += 1
    } catch (error) {
      // 11000: otra instancia la repuso entre el listado y la escritura. Es
      // el resultado deseado, no un fallo.
      if (error?.code !== 11000) {
        logger.error('[AI LEDGER] No se pudo reponer la fila', {
          operationId: claveDeLibro(ll.operationId, ll.callId),
          error: error.message,
        })
      }
    }
  }

  logger.warn('[AI LEDGER] Filas repuestas desde las llamadas al proveedor', {
    period,
    faltaban: faltantes.length,
    repuestas: escritas,
  })

  return { ...report, applied: true, written: escritas }
}

// ─── AUDITORÍA CRUZADA ──────────────────────────────────────────────────────

/**
 * Backfill global reservado a tareas internas (CLI/worker).
 * No acepta una identidad desde HTTP ni permite acceso desde una request tenant.
 */
export const backfillLedgerFromProviderCalls = options =>
  runWithPlatformBackgroundContext(() => backfillLedgerFromProviderCallsInternal(options))

/**
 * Compara las TRES representaciones del mismo dinero.
 *
 *   ledger            — la suma del libro, que es la verdad
 *   AiUsage           — la suma de lo que cree cada comercio
 *   AiPlatformUsage   — lo que cree la plataforma, y lo que mide el disyuntor
 *
 * El caso que motiva esto es exactamente el del enunciado:
 *
 *   Ledger:           82.31
 *   AiPlatformUsage:  82.31
 *   AiUsage:          80.21   ← acá hay 2,10 que alguien pagó y nadie le cobró
 *
 * Los tres se escriben en el mismo acto, pero NO sobre la misma base, y eso
 * hay que tenerlo en cuenta para compararlos:
 *
 *   libro            incluye BYOK (lo que el comercio le pagó a su proveedor)
 *   AiUsage          incluye BYOK
 *   AiPlatformUsage  NO: con key propia Henkart no paga nada
 *
 * Acá decía que BYOK "no desalinea nada porque ahí el costo es cero en los
 * tres". Es falso: el libro guarda el costo del proveedor del comercio, que
 * es justamente lo que le permite a ese comercio ver su gasto. Comparar el
 * libro entero contra el contador de plataforma daba descuadre permanente.
 *
 * Cuando NO dan lo mismo, la diferencia dice dónde mirar:
 *
 *   ledger ≠ plataforma  → se perdió una escritura de una de las dos partes
 *   ledger ≠ comercios   → lo mismo, del lado del agregado por comercio
 *   plataforma ≠ comercios, ledger de acuerdo con uno → el otro es el roto
 *
 * NO corrige. Devuelve evidencia.
 *
 * @param {string} [period]
 * @returns {Promise<AccountingAudit>}
 */
const auditAccountingInternal = async (period = getCurrentPeriod()) => {
  const esDevolucion = { $eq: ['$event', LEDGER_EVENT.REFUNDED] }
  const conSigno = campo => ({ $cond: [esDevolucion, { $multiply: [campo, -1] }, campo] })

  const [libro, porMetrica, comercios, plataforma] = await Promise.all([
    // Agrupado por si la fila la pagó el comercio con su key o la plataforma.
    // Sin esa separación no hay forma de comparar: ver el bloque de abajo.
    // Se agrupa además POR COMERCIO para poder separar el gasto HUÉRFANO:
    // el de los comercios que ya no tienen contador. Ver el bloque que lo usa.
    AiConsumptionLedger.aggregate([
      { $match: { period } },
      {
        $group: {
          // La MISMA regla que usa rebuildPlatformProjection, y por eso es una
          // constante compartida: una herramienta la paga Henkart aunque la
          // operación haya corrido con la key del comercio.
          _id: { byok: ES_BYOK, tenantId: '$tenantId' },
          costUsd: { $sum: conSigno('$costUsd') },
        },
      },
    ]).option({ ignoreTenant: true, platformScope: 'platform:auditoria-contable-ia' }),

    /**
     * EN QUÉ SE COMPONE el lado del libro, función por función.
     *
     * POR QUÉ HACÍA FALTA, MEDIDO EN UN CASO REAL
     *
     * El 13/10/2026 esta auditoría venía informando, cada hora, que faltaban
     * USD 0,194564 en el contador de plataforma. Un número y nada más. Con
     * eso no se puede diagnosticar nada: hay cinco caminos distintos que
     * escriben al libro y al contador, y el informe no decía por cuál se
     * había escapado la plata. Hubo que ir a leer los cinco a mano.
     *
     * El contador de plataforma es UN total y no se puede desglosar, así que
     * esto no da el desvío por métrica. Da algo que alcanza: la composición
     * del libro. Si el contador dice 0,04 y el libro dice {visión 0,19,
     * tokens 0,04}, la métrica que se escapó se lee de un vistazo.
     *
     * Mismo filtro que rebuildPlatformProjection —sin BYOK— para que los
     * renglones sumen exactamente el total contra el que se compara, y no
     * uno parecido.
     */
    AiConsumptionLedger.aggregate([
      { $match: { period, ...PAGADO_POR_LA_PLATAFORMA } },
      {
        $group: {
          _id: { metric: '$metric', unit: { $ifNull: ['$unit', 'units'] } },
          costUsd: { $sum: conSigno('$costUsd') },
          filas: { $sum: 1 },
        },
      },
      { $sort: { costUsd: -1 } },
    ]).option({ ignoreTenant: true, platformScope: 'platform:auditoria-contable-ia' }),

    // La suma de lo que cree cada comercio. Va con ignoreTenant por el mismo
    // motivo que el resto de este archivo: la pregunta es de la plataforma, y
    // lo que devuelve es un total sin nada identificable.
    AiUsage.aggregate([
      { $match: { period } },
      {
        $group: {
          _id: null,
          costUsd: { $sum: '$estimatedCostUsd' },
          // Qué comercios TIENEN contador en este período. Es la lista contra
          // la que se decide si una fila del libro es huérfana.
          comercios: { $addToSet: '$tenantId' },
        },
      },
    ]).option({ ignoreTenant: true, platformScope: 'platform:auditoria-contable-ia' }),

    AiPlatformUsage.findOne({ period }).lean(),
  ])

  // NO SE REDONDEA ANTES DE COMPARAR, Y ANTES SÍ
  //
  // Acá se redondeaba cada total a centavos y recién después se comparaba
  // contra COST_TOLERANCE_USD, que es 0.0001. Después de cuantizar a centavos
  // la mínima diferencia distinta de cero es 0.01: cien veces la tolerancia.
  // O sea que la tolerancia era INALCANZABLE. O los tres números caían en el
  // mismo centavo y la diferencia daba exactamente cero, o se reportaba. El
  // ruido de punto flotante que la tolerancia existe para absorber no podía
  // absorberse nunca.
  //
  // Medido en producción el 18/09/2026, período 2026-09:
  //
  //   ledger         1.071712     tenantUsage   1.071685
  //   platformUsage  1.076655
  //
  //   ledger - tenantUsage    = 0.000027   ← ruido, POR DEBAJO de la tolerancia
  //   ledger - platformUsage  = 0.004943   ← real, 49x la tolerancia
  //
  // Los dos se reportaban igual: 0.01. Uno era ruido que había que callar y el
  // otro era medio centavo real informado como el doble. Un aviso que no
  // distingue esas dos cosas no sirve para decidir nada, y encima se disparaba
  // siempre — que es la forma más rápida de que se deje de leer.
  // LOS TRES NÚMEROS NO ESTABAN EN LA MISMA BASE, Y ASÍ NO PODÍAN CUADRAR
  //
  // El encabezado de esta función decía que BYOK "no desalinea nada porque ahí
  // el costo es cero en los tres". Es falso, y se ve en producción:
  //
  //   keySource=tenant  consumed  26 filas  costo 0.056
  //
  // Con key propia el costo para Henkart es cero, pero el LIBRO igual guarda lo
  // que el comercio le pagó a su proveedor — y está bien que lo guarde, es la
  // única forma de que ese comercio vea su gasto. Lo que no está bien es
  // comparar ese total contra un contador que por definición no lo incluye:
  // registerPlatformConsumption recibe costUsd=0 para BYOK, y
  // rebuildPlatformProjection filtra keySource != 'tenant'.
  //
  //   libro completo    incluye BYOK   ← comparable con AiUsage
  //   AiUsage           incluye BYOK
  //   AiPlatformUsage   NO incluye BYOK
  //
  // Medido en 2026-09: libro 1.071712, AiUsage 1.071685 (coinciden), y
  // platformUsage 1.076655 contra un libro sin BYOK de 1.015712. La auditoría
  // informaba 0.004943 de deriva cuando la real, en la base correcta, era
  // 0.060943 — y con BYOK en cero habría informado descuadre igual, para
  // siempre, porque comparaba peras con manzanas.
  //
  // Ahora cada comparación va contra la base que le corresponde.
  /**
   * EL GASTO HUÉRFANO: filas del libro de comercios QUE YA NO TIENEN CONTADOR.
   *
   * EL FALSO DESCUADRE PERMANENTE QUE CIERRA
   *
   * Dar de baja un comercio borra su AiUsage pero NO sus filas del libro, y
   * eso es deliberado: esa plata Henkart ya la pagó, y si las filas
   * desaparecieran el total del mes dejaría de cuadrar con lo que facturó el
   * proveedor. Está escrito así en deleteTenant.
   *
   * Pero la comparación `ledger vs tenantUsage` daba por sentado que todo
   * comercio del libro tiene contador. Desde la primera baja deja de ser
   * cierto, y la auditoría reporta una diferencia que NO SE PUEDE CERRAR: no
   * hay contador que reparar. Medido en producción el 15/10/2026 sobre
   * 2026-10: USD 0,004776 en 2 filas de un comercio borrado, avisando cada
   * hora, para siempre — y cada baja futura sumaría una más.
   *
   * Un aviso permanente que nadie puede resolver es la forma más rápida de
   * que se deje de leer el aviso.
   *
   * Así que se cuenta aparte y se informa como lo que es. El libro sigue
   * siendo el total real; lo que cambia es contra qué se lo compara.
   */
  const conContador = new Set((comercios?.[0]?.comercios || []).map(String))

  /**
   * NO ALCANZA CON QUE FALTE EL CONTADOR: HAY QUE MIRAR SI EL COMERCIO EXISTE.
   *
   * «Sin contador» tiene DOS causas y son opuestas:
   *
   *   el comercio ya no está       → huérfano legítimo, nada que reparar
   *   el comercio existe y activo  → se perdió la escritura del contador
   *
   * La segunda pasa de verdad: recordAiConsumption envuelve el update de
   * AiUsage en un try/catch que solo loguea, y escribe el libro igual. Si
   * esas dos se tratan igual, la auditoría EXIME un contador que se puede —y
   * se debe— reparar, y encima devuelve `balanced: true`. Sería cambiar un
   * falso positivo permanente por un falso negativo silencioso, que es peor.
   *
   * Tampoco sirve asumir que dar de baja borra el contador: deleteTenant solo
   * mueve `status` a 'deleted' y no toca AiUsage. O sea que un comercio dado
   * de baja CONSERVA su contador y se sigue comparando normalmente — el
   * huérfano real es el que ya no tiene documento, como el que apareció el
   * 15/10/2026: borrado a mano de la base.
   */
  const sinContador = [
    ...new Set(
      (libro || [])
        .map(f => f._id?.tenantId)
        .filter(id => id && !conContador.has(String(id)))
        .map(String),
    ),
  ]

  const vivos = sinContador.length
    ? await Tenant.find({ _id: { $in: sinContador }, status: { $ne: 'deleted' } })
        .select('_id')
        .lean()
        .then(filas => new Set(filas.map(t => String(t._id))))
        .catch(() => new Set())
    : new Set()

  // Huérfano SOLO si además el comercio no existe o está dado de baja. Si
  // sigue vivo, su gasto se compara como el de cualquiera y la diferencia se
  // reporta: es un contador que falta, no una baja.
  const esHuerfano = fila => {
    const id = String(fila._id?.tenantId)
    return !conContador.has(id) && !vivos.has(id)
  }

  const sumar = filtro =>
    (libro || []).filter(filtro).reduce((total, f) => total + Number(f.costUsd || 0), 0)

  const byokCost = sumar(f => f._id?.byok === true)
  const plataformaCost = sumar(f => f._id?.byok === false)
  const ledgerCost = byokCost + plataformaCost

  // El huérfano, y su mitad no-BYOK: el contador de plataforma SÍ incluye
  // este gasto —se contó cuando ocurrió— así que la comparación de plataforma
  // no lo descuenta. La que lo necesita es la de los comercios.
  const huerfanoCost = sumar(esHuerfano)
  const huerfanoSinByok = sumar(f => esHuerfano(f) && f._id?.byok === false)

  const tenantsCost = Number(comercios?.[0]?.costUsd || 0)
  const platformCost = Number(plataforma?.estimatedCostUsd || 0)

  const findings = []

  const anotar = (left, right, leftName, rightName) => {
    const difference = left - right
    if (Math.abs(difference) <= COST_TOLERANCE_USD) return

    // Seis decimales: por debajo de la tolerancia y muy por encima de lo que
    // necesita una diferencia de medio centavo. Redondear acá es presentación,
    // no comparación.
    findings.push({ between: [leftName, rightName], difference: round(difference, 6) })
  }

  // Con BYOK: el libro entero contra lo que creen los comercios MÁS el gasto
  // huérfano, que ningún contador puede representar porque su comercio ya no
  // está. Sin ese sumando la comparación nunca cerraría después de una baja.
  anotar(ledgerCost, tenantsCost + huerfanoCost, 'ledger', 'tenantUsage')
  // Sin BYOK: la parte que pagó la plataforma contra su propio contador. Acá
  // el huérfano NO se descuenta: ese gasto está en el contador de plataforma.
  anotar(plataformaCost, platformCost, 'ledgerSinByok', 'platformUsage')
  // Y la tercera pata, que es la que permite triangular cuál de las dos
  // proyecciones se rompió cuando las otras dos comparaciones fallan. Se le
  // resta el BYOK a los comercios para ponerla en la base del contador, y se
  // le suma el huérfano por el mismo motivo que arriba.
  anotar(
    platformCost,
    tenantsCost - byokCost + huerfanoSinByok,
    'platformUsage',
    'tenantUsageSinByok',
  )

  /**
   * LA PLATA COMPROMETIDA, QUE NO ENTRA EN LA COMPARACIÓN PERO SÍ EN EL CORTE.
   *
   * `estimatedCostUsd` es lo gastado y es contra eso que se compara el libro,
   * porque una reserva sin liquidar todavía no tiene fila de consumo. Pero el
   * disyuntor NO mira ese campo solo: corta con gastado MÁS reservado (ver
   * aiBudgetService, donde se arma `gastadoUsd`).
   *
   * O sea que un informe que sólo muestra `platformUsage` deja abierta la
   * pregunta más importante que se hace quien lo lee: «¿el disyuntor está
   * midiendo de menos, o la plata está comprometida y sin liquidar?». Son
   * diagnósticos opuestos —uno es un agujero en el contador, el otro son
   * reservas colgadas— y se resuelven distinto. Informarlo cuesta un campo.
   */
  const reservedCost = Number(plataforma?.reservedCostUsd || 0)

  return {
    period,
    // A la misma precisión que las diferencias. Mostrar los montos en centavos
    // y la diferencia en diezmilésimas haría que el correo se contradiga solo:
    // "1.07 contra 1.08" al lado de "diferencia 0.0049".
    cost: {
      ledger: round(ledgerCost, 6),
      ledgerSinByok: round(plataformaCost, 6),
      byok: round(byokCost, 6),
      tenantUsage: round(tenantsCost, 6),
      // Gasto de comercios que ya no tienen contador, casi siempre porque se
      // dieron de baja. No es un descuadre: es plata que se pagó y cuyo
      // agregado por comercio dejó de existir. Se informa para que el total
      // del libro siga cerrando y para que se vea cuánto es.
      orphanUsd: round(huerfanoCost, 6),
      // Comercios VIVOS cuyo contador no existe en este período: una
      // escritura de AiUsage que se perdió. No se exime —se compara y la
      // diferencia aparece en findings— y además se nombra, porque es
      // reparable con rebuildTenantProjection y sin el id no se sabe a quién.
      missingCounterTenants: sinContador.filter(id => vivos.has(id)),
      platformUsage: round(platformCost, 6),
      platformReserved: round(reservedCost, 6),
      // Lo que el disyuntor realmente mira. Si ESTE número cuadra con el
      // libro y `platformUsage` no, no hay agujero: hay reservas sin liquidar.
      platformUsageConReservas: round(platformCost + reservedCost, 6),
    },
    // En qué se compone el lado del libro. El contador de plataforma es un
    // total que no se puede desglosar, así que la atribución se hace por
    // eliminación: la métrica que no esté reflejada en el total es la que se
    // escapó.
    ledgerByMetric: (porMetrica || []).map(fila => ({
      metric: fila._id?.metric || null,
      unit: fila._id?.unit || null,
      costUsd: round(fila.costUsd, 6),
      rows: fila.filas,
    })),
    findings,
    balanced: findings.length === 0,
  }
}

// ─── CICLO AUTOMÁTICO ───────────────────────────────────────────────────────
//
// DETECTAR → AUDITAR → AVISAR. Reparar, solo si se encendió a propósito.
//
// El backfill puede recuperar consumos desde AiProviderCall, que se confirmó
// antes que el agregado y trae el costo y el modelo que informó el proveedor.
// Pero escribe en el libro, que es la fuente de verdad, y su detector ya se
// equivocó: el 04/12/2026 daba por faltante toda imagen con clave
// `op:attempt:<id>` (PR 526), y reponerlas escribía una segunda fila por
// imagen, o sea el doble de gasto. Por eso viene APAGADO y se enciende con
// AI_ACCOUNTING_AUTO_BACKFILL_ENABLED=true. Encendido, repone y, si el libro
// quedó completo, reconstruye la proyección global del disyuntor.
//
// Los contadores de cuota por comercio siguen en el script explícito: además
// de consumos incluyen reservas y devoluciones, y no se deben inventar desde
// llamadas al proveedor.

let cicloRef = null

// Evita que el timer local y el disparador externo ejecuten dos auditorías a la vez.
let accountingAuditRunning = false

// El timer de la pasada de arranque. Se guarda para poder cancelarlo: sin
// esto, stopAccountingAudit dejaba una auditoria pendiente que se disparaba
// despues de haber apagado el ciclo — en un test, sobre una base ya cerrada.
let arranqueRef = null

const envPositiveInt = (name, fallback) => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

// UN CORREO POR PROBLEMA, NO UNO POR PASADA.
//
// La auditoría corre cada hora y en cada arranque, y el servicio arranca
// muchas veces por día. Un descuadre que sigue ahí mandaba el mismo correo en
// cada pasada, y un aviso repetido se deja de leer.
//
// El problema es QUÉ no cuadra: qué representaciones difieren y si al libro le
// faltan filas. Que la diferencia crezca no vuelve a avisar: el número al día
// está en el panel. Que se resuelva y vuelva, sí.
const claveDelProblema = ({ findings = [], ledgerMissing = 0 }) =>
  [
    ...findings.map(finding => finding.between.join('~')).sort(),
    ...(ledgerMissing > 0 ? ['libro-incompleto'] : []),
  ].join('|')

// La marca vive en la fila del período, como el escalón del aviso de
// presupuesto, y se toma con un findOneAndUpdate condicionado: entre dos
// procesos que auditan a la vez, uno solo la gana y avisa. Devuelve 'new' si
// el correo salió en esta pasada, 'repeated' si ya estaba avisado y 'unsent'
// si no se pudo mandar.
const avisarSiEsNuevo = async (aviso, log, notify) => {
  const clave = claveDelProblema(aviso)

  let tomada
  try {
    tomada = await AiPlatformUsage.findOneAndUpdate(
      { period: aviso.period, accountingAlertKey: { $ne: clave } },
      { $set: { accountingAlertKey: clave } },
      { upsert: true, returnDocument: 'after' },
    ).lean()
  } catch (error) {
    // Ya estaba avisado: el filtro no encontró la fila, el upsert intentó
    // crear otra del mismo período y el índice único la rechazó.
    if (error?.code === 11000) return 'repeated'
    throw error
  }

  if (!tomada) return 'repeated'

  const envio = await notify(aviso)

  // Si el correo no salió, la marca se devuelve para que la próxima pasada lo
  // intente de nuevo. También sin destinatarios: si la marca quedara, cargar
  // PLATFORM_OWNER_EMAILS después no mandaría nada mientras el problema siga
  // igual. El costo es una línea de log por pasada mientras falten, y eso
  // también hay que arreglarlo.
  if (!envio?.sent) {
    await AiPlatformUsage.updateOne(
      { period: aviso.period, accountingAlertKey: clave },
      { $set: { accountingAlertKey: null } },
    ).catch(error =>
      log.warn?.('[AI ACCOUNTING] No se pudo liberar la marca del aviso', {
        period: aviso.period,
        error: error.message,
      }),
    )
    return 'unsent'
  }

  return 'new'
}

/**
 * Auditoría de plataforma de solo lectura, reservada a ejecución interna.
 */
export const auditAccounting = period =>
  runWithPlatformBackgroundContext(() => auditAccountingInternal(period))

/**
 * Una pasada: audita el período en curso y avisa si no cuadra.
 *
 * @returns {Promise<AccountingAudit|null>}
 */
const runAccountingAuditInternal = async ({
  period = getCurrentPeriod(),
  logger: log = logger,
  // Solo para tests: el aviso sin depender de un proveedor de correo.
  notify = notifyAccountingDrift,
} = {}) => {
  if (accountingAuditRunning) {
    log.info?.('[AI ACCOUNTING] Auditoría omitida: ya hay una pasada en curso', { period })
    return { period, skipped: true, reason: 'already_running' }
  }

  accountingAuditRunning = true

  try {
    // AiProviderCall se confirma antes de actualizar los agregados y funciona
    // como outbox durable: si falló la escritura asíncrona del libro, la fila se
    // puede reponer desde ahí sin recalcular tarifas ni inventar reservas o
    // devoluciones. Solo se repone si se encendió (ver arriba).
    const autoBackfill =
      String(process.env.AI_ACCOUNTING_AUTO_BACKFILL_ENABLED || '')
        .trim()
        .toLowerCase() === 'true'

    const relleno = await backfillLedgerFromProviderCalls({
      period,
      apply: autoBackfill,
    })
    const verificacion = autoBackfill
      ? await backfillLedgerFromProviderCalls({ period })
      : relleno
    const faltanFilas = Number(verificacion.missing?.length || 0)

    if (Number(relleno.written || 0) > 0) {
      log.warn?.('[AI LEDGER] Se repusieron consumos desde AiProviderCall', {
        period,
        repuestas: relleno.written,
        revisadas: relleno.checked,
      })
    }

    if (faltanFilas > 0) {
      log.error?.('[AI LEDGER] Al libro le faltan filas que sí están en las llamadas', {
        period,
        faltantes: faltanFilas,
        reposicionAutomatica: autoBackfill,
        // Para poder reponerlas sin volver a buscarlas.
        operaciones: verificacion.missing.slice(0, 20).map(m => m.operationId),
        ...(autoBackfill
          ? {}
          : {
              comoReponer:
                'revisar que no estén con otra clave (:attempt:, :refund) y correr backfillLedgerFromProviderCalls({ period, apply: true })',
            }),
      })
    }

    // El contador global gobierna el disyuntor de costos y tokens. Sólo se
    // reconstruye cuando verificamos que no quedan llamadas exitosas sin
    // asentar. rebuildPlatformProjection aplica un $inc condicionado a la
    // fotografía leída, por lo que una escritura concurrente no se pisa.
    // Los contadores por comercio siguen el flujo explícito de reconcile:ai
    // porque también incluyen reservas y devoluciones, que no se reconstruyen
    // desde AiProviderCall.
    let platformProjection = null
    if (autoBackfill && faltanFilas === 0) {
      platformProjection = await rebuildPlatformProjection({ period, apply: true })
      if (platformProjection.applied) {
        log.warn?.('[AI ACCOUNTING] Proyección global reconstruida desde el ledger', {
          period,
          tokens: platformProjection.tokens,
          cost: platformProjection.cost,
        })
      } else if (platformProjection.raced) {
        log.warn?.('[AI ACCOUNTING] Proyección global no corregida por consumo concurrente', {
          period,
        })
      }
    }

    // La auditoría se ejecuta DESPUÉS del backfill y de la posible reparación
    // del disyuntor. Así el resultado describe el estado posterior a la
    // recuperación y no una fotografía que ya quedó vieja.
    const auditoria = await auditAccounting(period)

    const reparacion = {
      ledgerRepaired: Number(relleno.written || 0),
      platformProjectionRepaired: Boolean(platformProjection?.applied),
      autoRepairEnabled: autoBackfill,
    }

    if (auditoria.balanced && !faltanFilas) {
      log.info?.('[AI ACCOUNTING] Contabilidad cuadrada', {
        period,
        costUsd: auditoria.cost.ledger,
        ...reparacion,
      })

      // Resuelto: si el problema vuelve, es uno nuevo y se avisa otra vez.
      await AiPlatformUsage.updateOne(
        { period, accountingAlertKey: { $ne: null } },
        { $set: { accountingAlertKey: null } },
      ).catch(error =>
        log.warn?.('[AI ACCOUNTING] No se pudo limpiar la marca del aviso', {
          period,
          error: error.message,
        }),
      )

      return { ...auditoria, ledgerMissing: 0, ...reparacion }
    }

    if (auditoria.balanced) {
      log.warn?.('[AI ACCOUNTING] Las cuentas dan, pero el libro está incompleto', {
        period,
        faltantes: faltanFilas,
      })

      const accountingAlert = await avisarSiEsNuevo(
        { ...auditoria, ledgerMissing: faltanFilas, ...reparacion },
        log,
        notify,
      )

      return {
        ...auditoria,
        balanced: false,
        ledgerMissing: faltanFilas,
        ...reparacion,
        accountingAlert,
      }
    }

    log.error?.('[AI ACCOUNTING] La contabilidad NO cuadra', {
      period,
      ...auditoria.cost,
      findings: auditoria.findings,
      ledgerMissing: faltanFilas,
      ledgerByMetric: auditoria.ledgerByMetric,
    })

    const accountingAlert = await avisarSiEsNuevo(
      { ...auditoria, ledgerMissing: faltanFilas, ...reparacion },
      log,
      notify,
    )

    return { ...auditoria, ledgerMissing: faltanFilas, ...reparacion, accountingAlert }
  } catch (error) {
    log.error?.('[AI ACCOUNTING] La auditoría falló', {
      period,
      error: error.message,
    })
    // El disparador externo debe recibir el fallo como HTTP 500; devolver null
    // ocultaría una auditoría que no llegó a completarse y marcaría el cron verde.
    throw error
  } finally {
    accountingAuditRunning = false
  }
}

/**
 * La auditoría contable corre como tarea interna privilegiada. El contexto
 * solo se emite aquí, no desde parámetros ni desde una request HTTP.
 */
export const runAccountingAudit = options =>
  runWithPlatformBackgroundContext(() => runAccountingAuditInternal(options))

/**
 * Arranca la auditoría periódica.
 *
 * Una vez por hora alcanza: la diferencia que busca no aparece de golpe, se
 * acumula. Y cada pasada son tres agregaciones sobre el período en curso, así
 * que correrla más seguido es gasto sin información nueva.
 */
export const startAccountingAudit = ({ logger: log = logger } = {}) => {
  if (process.env.AI_ACCOUNTING_AUDIT_ENABLED === 'false') {
    log.info?.('[AI ACCOUNTING] Auditoría automática deshabilitada')
    return
  }

  if (cicloRef) return

  const intervalMs = envPositiveInt('AI_ACCOUNTING_AUDIT_INTERVAL_MS', 60 * 60 * 1000)

  // UNA PASADA AL ARRANCAR, Y SIN ESTO LA AUDITORÍA NO CORRÍA NUNCA.
  //
  // Es la misma lección que ya tiene escrita el barrido de reservas viejas
  // (ver startStaleOperationSweeper), y acá pegaba más fuerte porque el
  // intervalo es cuatro veces más largo.
  //
  // Medido en los logs de producción: entre las 00:46 y las 06:25 de un mismo
  // día hay VEINTICINCO líneas de "[AI ACCOUNTING] Auditoría automática
  // iniciada" y CERO de "Contabilidad cuadrada" o "La contabilidad NO cuadra".
  // O sea: el servicio arrancó 25 veces y el tick de sesenta minutos no llegó
  // a dispararse ni una. La ventana más larga entre reinicios fue de 60
  // minutos justos, al borde.
  //
  // La auditoría existía, estaba encendida, tenía su prueba, y no se ejecutó
  // nunca. Un timer largo en un servicio que se reinicia seguido es un timer
  // que no corre.
  //
  // Va con un retraso corto y no en el instante cero: al arrancar hay
  // conexiones abriéndose y migraciones corriendo, y tres agregaciones sobre
  // el período no tienen ninguna urgencia de segundos.
  const arranqueMs = envPositiveInt('AI_ACCOUNTING_AUDIT_ON_START_MS', 90 * 1000)

  arranqueRef = setTimeout(() => {
    pasadaProgramada(TRABAJO.CONTABILIDAD_IA, runAccountingAudit, intervalMs).catch(error => {
      log.error?.('[AI ACCOUNTING] La auditoría de arranque falló', {
        error: error.message,
      })
    })
  }, arranqueMs)

  arranqueRef.unref?.()

  cicloRef = setInterval(() => {
    pasadaProgramada(TRABAJO.CONTABILIDAD_IA, runAccountingAudit, intervalMs).catch(error => {
      log.error?.('[AI ACCOUNTING] El ciclo falló', { error: error.message })
    })
  }, intervalMs)

  cicloRef.unref?.()

  log.info?.('[AI ACCOUNTING] Auditoría automática iniciada', {
    intervalMinutes: Math.round(intervalMs / 60000),
    primeraPasadaEnSegundos: Math.round(arranqueMs / 1000),
  })
}

export const stopAccountingAudit = () => {
  if (cicloRef) {
    clearInterval(cicloRef)
    cicloRef = null
  }

  if (arranqueRef) {
    clearTimeout(arranqueRef)
    arranqueRef = null
  }
}

export default {
  rebuildTenantProjection,
  rebuildPlatformProjection,
  auditAccounting,
  runAccountingAudit,
  startAccountingAudit,
  stopAccountingAudit,
}
