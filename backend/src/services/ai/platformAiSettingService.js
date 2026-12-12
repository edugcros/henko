// 📁 src/services/ai/platformAiSettingService.js
//
// Lectura y escritura de los ajustes de plataforma que se pueden cambiar en
// caliente (ver models/platformAiSettingModel.js para el porqué).
//
// EL PROBLEMA DE LA LECTURA
//
// getPlatformMonthlyTokenBudget() es SÍNCRONA y se llama en el camino caliente:
// en cada reserva de presupuesto y en cada registro de consumo. Volverla
// asíncrona para poder consultar la base cascadea por toda la capa de política
// —getSharedKeyTenantCap, resolveEffectiveLimit, reserveAiBudget— y convierte
// un cambio de configuración en un refactor del medidor entero.
//
// La solución es leer de memoria y refrescar en segundo plano. Un techo mensual
// tolera perfectamente estar desactualizado unos segundos: el error posible es
// gastar unos tokens de más contra un techo viejo, y el número está en el orden
// de los cientos de millones.
//
// Consecuencias que hay que tener presentes:
//
//  - Después de arrancar, la primera lectura devuelve la variable de entorno
//    hasta que termina el primer refresh. Es correcto: sin datos todavía, el
//    valor configurado es la mejor respuesta disponible.
//  - Con varias instancias, un cambio tarda hasta REFRESH_MS en verse en las
//    otras. La que recibe el cambio lo aplica en el acto.

import mongoose from 'mongoose'
import { runWithPlatformBackgroundContext, getPlatformBackgroundContext } from '../../utils/platformAccessContext.js'

import logger from '../../../config/logger.js'
import PlatformAiSetting, { PLATFORM_AI_SETTINGS } from '../../models/platformAiSettingModel.js'
import AiPlatformUsage from '../../models/aiPlatformUsageModel.js'
import AiTenantPolicy from '../../models/aiTenantPolicyModel.js'
import { getCurrentPeriod } from './aiPeriod.js'

export { PLATFORM_AI_SETTINGS }

const REFRESH_MS = 30_000

// null significa dos cosas distintas y hay que poder distinguirlas: "todavía no
// se leyó de la base" y "se leyó y no hay override". Por eso el estado guarda
// `loadedAt` aparte del valor.
const state = {
  values: new Map(),
  // El dólar con el que se puso cada precio de plan, por `priceKey`.
  priceFx: new Map(),
  loadedAt: 0,
  refreshing: false,
}

const readLatest = async () => {
  const rows = await Promise.all(
    Object.values(PLATFORM_AI_SETTINGS).map(async setting => {
      const [row] = await PlatformAiSetting.find({ setting })
        .sort({ createdAt: -1 })
        .limit(1)
        .lean()

      return [setting, row?.value ?? null]
    }),
  )

  return new Map(rows)
}

const priceKey = (setting, value) => `${setting}:${value}`

/** Si un precio se puso más de una vez, vale el dólar de la última. */
const readPriceFx = async () => {
  const rows = await PlatformAiSetting.find({ usdArs: { $gt: 0 } })
    .sort({ createdAt: 1 })
    .select('setting value usdArs')
    .lean()

  return new Map(rows.map(row => [priceKey(row.setting, row.value), row.usdArs]))
}

/** El dólar con el que se puso ese precio de plan, o null si no quedó guardado. */
export const getPlanPriceFxRate = (setting, priceArs) =>
  state.priceFx.get(priceKey(setting, priceArs)) ?? null

/**
 * Refresca la memoria desde la base. No lanza: si falla, se sigue con lo que
 * había, que es mejor que quedarse sin techo por un problema de la base.
 */
export const refreshPlatformAiSettings = async () => {
  if (state.refreshing) return
  state.refreshing = true

  try {
    const [values, priceFx] = await Promise.all([readLatest(), readPriceFx()])
    state.values = values
    state.priceFx = priceFx
    state.loadedAt = Date.now()
  } catch (error) {
    logger.warn('[AI SETTINGS] No se pudieron refrescar los ajustes de plataforma', {
      error: error.message,
    })
  } finally {
    state.refreshing = false
  }
}

/**
 * Override vigente de un ajuste, o null si no hay.
 *
 * Síncrona a propósito. Dispara el refresh si el dato está viejo y devuelve lo
 * que tiene: esperar acá volvería asíncrono a todo el que llame.
 */
export const getPlatformAiOverride = setting => {
  if (Date.now() - state.loadedAt > REFRESH_MS) {
    refreshPlatformAiSettings().catch(() => undefined)
  }

  const value = state.values.get(setting)
  return value === undefined ? null : value
}

/**
 * Al cambiar el techo, borra el estado de aviso del período en curso.
 *
 * Sin esto los avisos se apagan solos, y el modo de falla es silencioso:
 * `alertedThreshold` guarda un escalón —50, 80— pero ese porcentaje está
 * expresado contra el techo que regía cuando se emitió. Si se llegó al 80% de
 * 200M y ahí se sube el techo a 400M, el consumo pasa a ser el 40% y el guardia
 * `alertedThreshold >= reached` sigue dando verdadero para todo lo que venga:
 * al volver a 80% —de 400M ahora— no avisa, porque para el contador ese escalón
 * ya se anunció. El período entero se queda sin avisos justo después de la
 * única maniobra que indica que alguien está mirando el gasto de cerca.
 *
 * Se limpia también breakerTrippedAt cuando el techo sube por encima del
 * consumo: quedaría marcando un corte que ya no está vigente, y la pantalla lo
 * muestra como si la IA siguiera caída.
 *
 * Bajar el techo NO limpia nada: los avisos ya emitidos siguen siendo ciertos y
 * el corte, si estaba, sigue estándolo.
 */
const resetPeriodAlertState = async (previousValue, nextValue) => {
  // Con cualquiera de los dos en null el techo pasa a salir de la variable de
  // entorno o a dejar de existir: en ambos casos el escalón guardado ya no
  // significa lo mismo, así que se limpia igual.
  const subeElTecho =
    previousValue === null || nextValue === null || Number(nextValue) > Number(previousValue)

  if (!subeElTecho) return

  const period = getCurrentPeriod()

  try {
    await AiPlatformUsage.updateOne(
      { period },
      { $set: { alertedThreshold: 0, breakerTrippedAt: null } },
    )
  } catch (error) {
    // No se propaga: el cambio de techo ya se registró y es lo que importaba.
    // Un aviso de más es preferible a rechazar la maniobra.
    logger.warn('[AI SETTINGS] No se pudo reiniciar el estado de avisos del período', {
      period,
      error: error.message,
    })
  }
}

/**
 * Registra un cambio y lo aplica en esta instancia inmediatamente.
 *
 * @param {object} params
 * @param {string} params.setting     una de PLATFORM_AI_SETTINGS
 * @param {number|null} params.value  null = volver a la variable de entorno
 * @param {string} params.changedByEmail
 * @param {string} [params.reason]
 * @param {number|null} [params.usdArs] el dólar del día, solo para el precio de un plan
 */
export const setPlatformAiOverride = async ({
  setting,
  value,
  changedByEmail,
  changedByUserId = null,
  reason = '',
  usdArs = null,
}) => {
  if (!Object.values(PLATFORM_AI_SETTINGS).includes(setting)) {
    throw new Error(`Ajuste desconocido: ${setting}`)
  }

  // Se lee de la base y no de la memoria: el previousValue va a un registro de
  // auditoría, y una caché de hasta 30 segundos puede no reflejar un cambio que
  // hizo otra instancia hace un momento.
  const current = await readLatest()
  const previousValue = current.get(setting) ?? null

  // Guardar el mismo precio de nuevo no es un cambio: conserva su dólar, para no
  // moverle los créditos a nadie.
  let dolar = usdArs
  if (usdArs !== null && value === previousValue) {
    dolar = (await readPriceFx()).get(priceKey(setting, value)) ?? usdArs
  }

  const row = await PlatformAiSetting.create({
    setting,
    value,
    previousValue,
    changedByEmail,
    changedByUserId,
    reason,
    usdArs: dolar,
  })

  if (dolar !== null) state.priceFx.set(priceKey(setting, value), dolar)

  // Sin esperar al refresh: quien acaba de subir el techo porque se cortó el
  // servicio necesita que valga ya, no dentro de medio minuto.
  state.values.set(setting, value)
  state.loadedAt = Date.now()

  // Mover CUALQUIERA de los dos techos cambia en qué porcentaje está el mes,
  // así que el escalón de aviso ya anunciado deja de valer.
  if (
    setting === PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET ||
    setting === PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET
  ) {
    await resetPeriodAlertState(previousValue, value)
  }

  logger.info('[AI SETTINGS] Ajuste de plataforma cambiado', {
    setting,
    previousValue,
    value,
    changedByEmail,
  })

  return row
}

/** El historial completo de un ajuste, del más reciente al más viejo. */
/**
 * La última fila de auditoría de UN ajuste.
 *
 * POR QUÉ NO ALCANZA CON FILTRAR getPlatformAiSettingHistory
 *
 * Esa función hace find({}) sobre todos los ajustes con un tope de 100 filas.
 * El mismo registro guarda los cambios del techo de tokens, del techo en
 * dólares, de la fracción por comercio y de los precios de los dos planes, así
 * que buscar ahí la fila de un ajuste puntual es buscar en una ventana que otros
 * ajustes pueden desplazar.
 *
 * Eso ya mordió: el estado del tipo de cambio se resolvía buscando su fila entre
 * las últimas 50 de todos, y con suficiente actividad del techo —que se mueve en
 * caliente cuando el disyuntor corta— la fila se caía de la ventana y la
 * pantalla afirmaba que nadie había cargado el dólar. Un aviso que grita en
 * falso deja de ser leído.
 *
 * Devuelve null cuando ese ajuste nunca se tocó.
 */
export const getPlatformAiSettingAt = async (setting, at = new Date()) => {
  if (!Object.values(PLATFORM_AI_SETTINGS).includes(setting)) {
    throw new Error(`Ajuste de plataforma desconocido: ${setting}`)
  }

  const cutoff = at instanceof Date ? at : new Date(at)
  if (Number.isNaN(cutoff.getTime())) {
    throw new TypeError('getPlatformAiSettingAt requiere una fecha válida')
  }

  const row = await PlatformAiSetting.findOne({
    setting,
    createdAt: { $lte: cutoff },
  })
    .sort({ createdAt: -1 })
    .lean()

  if (!row) return null

  return {
    setting: row.setting,
    value: row.value,
    previousValue: row.previousValue,
    changedByEmail: row.changedByEmail,
    reason: row.reason || '',
    createdAt: row.createdAt,
  }
}

/** La última fila de auditoría de un ajuste, sin límite de paginación. */
export const getLatestPlatformAiSetting = async setting =>
  getPlatformAiSettingAt(setting, new Date())

/**
 * Los ajustes que gobiernan cuánto y a qué ritmo se usa la IA: los frenos, el
 * reparto, la velocidad y el interruptor. Los precios y el dólar viven en el
 * mismo registro pero tienen su propia pantalla.
 */
export const LIMIT_SETTINGS = Object.freeze([
  PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET,
  PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET,
  PLATFORM_AI_SETTINGS.PER_TENANT_SHARE,
  PLATFORM_AI_SETTINGS.RATE_PER_MINUTE,
  PLATFORM_AI_SETTINGS.RATE_PER_HOUR,
  PLATFORM_AI_SETTINGS.AI_DISABLED,
])

/**
 * Los últimos cambios, del más reciente al más viejo.
 *
 * `settings` filtra en la consulta y no después. Cada pantalla mira solo sus
 * ajustes, y filtrar sobre las últimas N filas de todos dejaba su historial
 * vacío cuando otro ajuste se movía mucho: el mismo problema que describe
 * getPlatformAiSettingAt.
 */
export const getPlatformAiSettingHistory = async (limit = 20, { settings = null } = {}) => {
  const rows = await PlatformAiSetting.find(
    Array.isArray(settings) ? { setting: { $in: settings } } : {},
  )
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(Number(limit) || 20, 1), 100))
    .lean()

  return rows.map(row => ({
    setting: row.setting,
    value: row.value,
    previousValue: row.previousValue,
    changedByEmail: row.changedByEmail,
    reason: row.reason || '',
    createdAt: row.createdAt,
  }))
}

// ─── POLÍTICA POR COMERCIO ───────────────────────────────────────────────────
//
// Lo mismo que arriba pero para UN comercio: su fracción del techo y el
// interruptor. Vive acá y no en un servicio aparte porque es el mismo tema
// —gobernar el gasto en caliente— y el archivo ya trae todo lo que hace falta.
//
// POR QUÉ ESTAS SÍ LEEN DE LA BASE CADA VEZ
//
// Los ajustes de plataforma se leen de memoria porque los consume código
// SÍNCRONO en el camino caliente, y volverlos asíncronos cascadearía por toda
// la capa de política. Acá no pasa: quien los consume ya es asíncrono
// (reserveAiBudget), y el costo es un findOne por índice único al lado de una
// llamada a Gemini que tarda segundos.
//
// Y hay un motivo mejor que el costo: un interruptor con caché de 30 segundos
// no es un interruptor. Quien lo aprieta lo hace porque algo está pasando AHORA
// —un comercio desbocado, uno que dejó de pagar— y "en medio minuto se aplica"
// es justo la respuesta que no sirve. Una fracción mal calculada cuesta unos
// tokens; medio minuto de un loop corriendo cuesta plata de verdad.

/**
 * La política de un comercio, o los valores por defecto si nunca se le tocó
 * nada.
 *
 * Nunca lanza. Si la base falla, devuelve el defecto permisivo: el mismo
 * criterio que el freno de velocidad. Un comercio que no hizo nada mal no se
 * queda sin servicio por un problema nuestro, y el cupo mensual y el disyuntor
 * siguen puestos detrás.
 *
 * @returns {Promise<{share: number|null, suspended: boolean, suspendedReason: string|null}>}
 */
export const getTenantAiPolicy = async tenantId => {
  const id = String(tenantId || '').trim()
  const defecto = { share: null, usdCap: null, suspended: false, suspendedReason: null }

  if (!id) return defecto

  // Sin base conectada se devuelve el defecto YA, sin esperar. Sin esto,
  // mongoose encola la consulta y la deja colgada hasta bufferTimeoutMS —diez
  // segundos— que es exactamente el costo que este camino no puede pagar: lo
  // recorre cada operación de IA. La decisión ante una falla ya es el defecto
  // permisivo; esto es la misma decisión tomada antes y gratis.
  if (mongoose.connection?.readyState !== 1) return defecto

  try {
    const row = await AiTenantPolicy.findOne({ tenantId: id })
      .setOptions({ tenantId: id })
      .maxTimeMS(1000)
      .lean()

    if (!row) return defecto

    return {
      share: Number.isFinite(row.share) ? row.share : null,
      usdCap: Number.isFinite(row.usdCap) ? row.usdCap : null,
      suspended: row.suspended === true,
      suspendedReason: row.suspendedReason || null,
    }
  } catch (error) {
    logger.warn('[AI POLICY] No se pudo leer la política del comercio, se deja pasar', {
      tenantId: id,
      error: error.message,
    })

    return defecto
  }
}

/**
 * Cambia la política de un comercio. Solo los campos que vengan.
 *
 * `share: null` explícito le devuelve el plan entero, que es distinto de
 * no mandar el campo (dejarlo como está). Por eso se mira si la clave EXISTE y
 * no si el valor es falsy.
 *
 * Levantar la suspensión limpia el motivo: un motivo viejo colgado de un
 * comercio activo confunde a quien lo lea después.
 */
export const setTenantAiPolicy = async ({
  tenantId,
  share,
  usdCap,
  suspended,
  suspendedReason = null,
  changedByEmail,
  reason = '',
}) => {
  const id = String(tenantId || '').trim()
  if (!id) throw new Error('setTenantAiPolicy requiere tenantId')

  const $set = { changedByEmail, reason }

  if (share !== undefined) {
    if (share !== null) {
      const parsed = Number(share)

      // Se valida acá y no solo en el controlador porque este servicio también
      // lo puede llamar un script de mantenimiento, y el mismo valor
      // disparatado tiene que rebotar por los dos caminos.
      if (!Number.isFinite(parsed) || parsed < 0.01 || parsed > 1) {
        throw new Error('La fracción por comercio tiene que estar entre 0,01 y 1')
      }

      $set.share = parsed
    } else {
      $set.share = null
    }
  }

  // El techo en PLATA de este comercio, en dólares del mes. `null` lo quita y
  // vuelve a mandar la fracción.
  //
  // Se valida acá y no sólo en el controlador por el mismo motivo que el share:
  // a este servicio también lo puede llamar un script de mantenimiento, y el
  // mismo valor disparatado tiene que rebotar por los dos caminos.
  if (usdCap !== undefined) {
    if (usdCap !== null) {
      const parsed = Number(usdCap)

      // El cero se rechaza en lugar de guardarse: un techo en cero dejaría al
      // comercio sin IA, y para eso está el interruptor `suspended`, que lo
      // dice con esas palabras y se ve en la pantalla. Un cero acá se leería
      // como "sin configurar" en cualquier lectura futura.
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error('El techo en dólares por comercio tiene que ser mayor a cero')
      }

      $set.usdCap = parsed
    } else {
      $set.usdCap = null
    }
  }

  if (suspended !== undefined) {
    $set.suspended = suspended === true
    $set.suspendedReason = suspended === true ? String(suspendedReason || '').trim() || null : null
  }

  const row = await AiTenantPolicy.findOneAndUpdate(
    { tenantId: id },
    { $set, $setOnInsert: { tenantId: id } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).setOptions({ tenantId: id })

  logger.info('[AI POLICY] Política de comercio cambiada', {
    tenantId: id,
    share: row.share,
    suspended: row.suspended,
    changedByEmail,
    reason,
  })

  return {
    tenantId: id,
    share: Number.isFinite(row.share) ? row.share : null,
    suspended: row.suspended === true,
    suspendedReason: row.suspendedReason || null,
    changedByEmail: row.changedByEmail || null,
    reason: row.reason || '',
    updatedAt: row.updatedAt,
  }
}

/**
 * Todas las políticas cargadas, indexadas por tenantId.
 *
 * El panel muestra una fila por comercio y necesita saber cuáles tienen algo
 * distinto. Una consulta y no una por comercio: con diez da igual, con
 * doscientos no.
 */
export const getAllTenantAiPolicies = async () => {
  const background = Boolean(getPlatformBackgroundContext())
  const platformScope = background ? 'worker:platform-commitment' : 'platform:ai-tenant-policies'
  const rows = await AiTenantPolicy.find({})
    .setOptions({
      ignoreTenant: true,
      platformScope,
    })
    .lean()

  return rows.reduce((acc, row) => {
    acc[String(row.tenantId)] = {
      share: Number.isFinite(row.share) ? row.share : null,
      usdCap: Number.isFinite(row.usdCap) ? row.usdCap : null,
      suspended: row.suspended === true,
      suspendedReason: row.suspendedReason || null,
      changedByEmail: row.changedByEmail || null,
      reason: row.reason || '',
      updatedAt: row.updatedAt,
    }

    return acc
  }, {})
}

export default {
  PLATFORM_AI_SETTINGS,
  getPlatformAiOverride,
  setPlatformAiOverride,
  refreshPlatformAiSettings,
  getPlatformAiSettingHistory,
  LIMIT_SETTINGS,
  getPlatformAiSettingAt,
  getTenantAiPolicy,
  setTenantAiPolicy,
  getAllTenantAiPolicies,
}
