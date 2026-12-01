import crypto from 'node:crypto'
import logger from '../../../config/logger.js'

/**
 * Resolución resiliente de modelos Gemini.
 *
 * Google retira modelos sin aviso. Cuando el modelo vive en una variable de
 * entorno, un retiro rompe producción en silencio y sólo se arregla editando
 * el dashboard. Este módulo mantiene una cadena de respaldos y recuerda qué
 * modelos ya se probaron inservibles.
 *
 * DOS TIPOS DE FALLA, DOS TRATAMIENTOS (corrección de un problema real):
 *
 * La versión anterior trataba igual un 404 y un 429 por cuota: los dos
 * marcaban el modelo muerto para el resto del proceso. Pero significan cosas
 * opuestas:
 *
 *   404 → el modelo ya no existe. Permanente. No volver a probarlo nunca.
 *   429 → la cuota se agotó. TEMPORAL. Vuelve cuando Google la resetea.
 *
 * Marcar un 429 como muerte permanente convertía un problema de una hora en
 * uno que duraba hasta el próximo reinicio del server — y como este estado es
 * global al proceso, un pico de uso en una herramienta interna podía dejar
 * sin modelo al agente de ventas de WhatsApp, que es producto en vivo.
 *
 * Ahora un 429 pone el modelo en cooldown con vencimiento, y se reintenta
 * solo cuando expira.
 */

/**
 * Cadena de respaldos de TEXTO, separada del catálogo de precios.
 *
 * El catálogo de precios conserva modelos históricos y modelos que pueden
 * configurarse explícitamente; eso no los convierte en fallback operativo.
 * Esta lista solo contiene modelos verificados para las llamadas de texto/visión
 * de HENKO. No agregar modelos de generación de imágenes acá.
 *
 * El orden prioriza disponibilidad y costo: dos Flash-Lite antes del Flash
 * estándar. Los modelos grandes quedan fuera del fallback automático porque
 * tienen menor cuota y un costo mayor; solo se usan si fueron configurados
 * explícitamente como modelo principal.
 */
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash']

/**
 * La cadena cuando hay que ahorrar, ordenada por TARIFA y no por calidad.
 *
 * Sale del mismo catálogo verificado de arriba: 3.1-flash-lite cuesta
 * 0,25/1,50 por millón contra 0,30/2,50 del 3.5 y 0,75/3,75 de los flash
 * grandes. O sea un tercio del input y menos de la mitad del output que el más
 * caro de la cadena normal.
 *
 * Los flash grandes NO están: si estuvieran al final, una racha de 429 en los
 * dos lite terminaría cayendo justo en el modelo que este modo vino a evitar.
 * Prefiero que falle contra la API —que se ve en el log y dispara el cooldown—
 * antes que gastar al triple en silencio, que es exactamente el modo de falla
 * que no se nota hasta la factura.
 */
const ECONOMY_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']

/**
 * En qué escalón de servicio está la plataforma.
 *
 * Lo escribe el medidor de presupuesto (aiBudgetService) en cada evaluación del
 * disyuntor, que ocurre en cada operación de IA. Se lee de memoria y no de la
 * base porque getModelChain es SÍNCRONA y la llaman tres servicios en el camino
 * caliente; volverla asíncrona cascadearía por los tres.
 *
 * Arranca en 'normal': antes del primer pedido no hay medición, y degradar sin
 * haber medido nada sería empeorar el servicio por las dudas.
 */
let economyMode = 'normal'

export const setEconomyMode = level => {
  economyMode = level === 'economy' || level === 'essential' ? level : 'normal'
}

export const getEconomyMode = () => economyMode

/**
 * Modelos que NO pueden usar el tool de búsqueda de Google.
 *
 * Gemma es un modelo abierto servido por la misma API, y acepta prompt de
 * sistema y responseSchema — pero no herramientas. Mandarle `tools` no
 * devuelve un error claro: la llamada se queda esperando hasta el timeout, y
 * el análisis de mercado paga esa espera en cada corrida.
 */
const NO_TOOL_SUPPORT = [/^gemma/i]

/** ¿Este modelo puede buscar en Google? */
export const supportsSearchGrounding = model => {
  const name = normalizeModelName(model)
  return Boolean(name) && !NO_TOOL_SUPPORT.some(pattern => pattern.test(name))
}

/** Modelos retirados por Google (404). Permanente para este proceso. */
const deadModels = new Set()

/** Modelos sin cuota (429). Map de modelo → timestamp en que vuelve a probarse. */
const cooldownModels = new Map()
const credentialCooldownModels = new Map()

/**
 * Identificadores aleatorios por credencial, solo en memoria.
 *
 * No calculamos ni almacenamos hashes de API keys: CodeQL los interpreta como
 * hashes de contraseña de esfuerzo insuficiente. La key se usa únicamente como
 * clave de búsqueda dentro de este registro efímero; nunca se persiste, registra
 * ni devuelve. El scope aleatorio es el que se usa en los mapas de cooldown.
 *
 * El registro se limita para que rotaciones o muchos tenants no hagan crecer
 * indefinidamente la memoria del proceso. Si se expulsa una entrada, el cooldown
 * de esa credencial se pierde, comportamiento seguro: podrá volver a intentar.
 */
const MAX_CREDENTIAL_SCOPES = 4096
const credentialScopes = new Map()

export const getCredentialScope = apiKey => {
  const key = String(apiKey || '').trim()
  if (!key) return null

  const existing = credentialScopes.get(key)
  if (existing) {
    // LRU simple: refresca la posición de la credencial usada.
    credentialScopes.delete(key)
    credentialScopes.set(key, existing)
    return existing
  }

  if (credentialScopes.size >= MAX_CREDENTIAL_SCOPES) {
    const oldestKey = credentialScopes.keys().next().value
    credentialScopes.delete(oldestKey)
  }

  const scope = crypto.randomBytes(16).toString('hex')
  credentialScopes.set(key, scope)
  return scope
}

/**
 * Cuánto esperar antes de reintentar un modelo que dio 429.
 *
 * 15 minutos es un compromiso: suficiente para no martillar la API mientras
 * la cuota sigue agotada, y corto frente a una cuota que se resetea por día o
 * por minuto, según el límite que se haya tocado.
 */
const QUOTA_COOLDOWN_MS = Number(process.env.GEMINI_QUOTA_COOLDOWN_MS) || 15 * 60 * 1000

export const normalizeModelName = value =>
  String(value || '')
    .trim()
    .replace(/^models\//, '')

// ─── Qué modelo está configurado ─────────────────────────────────────────────
//
// UN SOLO LUGAR. Antes cada servicio armaba su propia cadena de variables, en
// otro orden: el presupuesto miraba GEMINI_MODEL → GOOGLE_TEXT_MODEL →
// GOOGLE_MODEL, el agente solo GEMINI_MODEL, la visión ignoraba
// GOOGLE_TEXT_MODEL y config/env.js tenía dos campos más con defaults propios.
// Con las variables en distinto valor, cada servicio usaba —y costeaba— un
// modelo distinto sin que nada lo mostrara.
//
// GEMINI_MODEL / GEMINI_IMAGE_MODEL son los nombres vigentes. Los GOOGLE_* son
// los viejos y se siguen leyendo, después, para no romper un entorno que
// todavía los tenga.

/**
 * El modelo de texto por defecto, elegido por medición y no por nombre.
 *
 * Era gemini-3.8-flash. Los Flash "grandes" (3.5 a 3.8) comparten un techo
 * gratuito de 20 pedidos por día y se saturan: el 01/11/2026 tanto 3.5-flash
 * como 3.8-flash dieron 503 "high demand" en producción y entraron en pausa.
 * Medido ese día con imagen + responseSchema, tres llamadas cada uno:
 *
 *   gemini-3.1-flash-lite   6,7 s · 0,8 s · 3,9 s   500/día   USD 0,25/1,50
 *   gemini-3.5-flash-lite  32 s  · 26 s  · 22 s    500/día   USD 0,30/2,50
 *
 * 3.1-flash-lite es el más rápido y el más barato del catálogo, y ya era el
 * respaldo y el primero del modo economía. Los otros quedan detrás, en
 * FALLBACK_MODELS.
 */
export const DEFAULT_TEXT_MODEL = 'gemini-3.1-flash-lite'

/** El que GENERA imágenes (fondos de imageAiService). No sirve para texto ni para leer fotos. */
export const DEFAULT_IMAGE_MODEL = 'gemini-3.1-flash-lite-image'

// Modelos aprobados por rol. Un modelo nuevo no entra a producción solo porque
// alguien lo escribió en Render: primero se incorpora al catálogo de tarifas y
// se valida su capacidad. Los modelos Pro con precios por contexto (>200k) se
// mantienen fuera hasta que el cálculo modele ese umbral. Esto evita mandar un
// generador de imágenes a visión y costear un modelo desconocido con tarifa vieja.
export const SUPPORTED_TEXT_MODELS = Object.freeze([
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  // Su retiro está anunciado para el 28/01/2027; se bloquea desde ese día.
  'gemini-3.7-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
])

export const SUPPORTED_IMAGE_MODELS = Object.freeze([
  'gemini-3.1-flash-lite-image',
  'gemini-3.1-flash-image',
  'gemini-3-pro-image',
  // Google anunció su retiro para 2027-03-15; después se resuelve al default.
  'gemini-2.5-flash-image',
])

const TEXT_MODEL_SET = new Set(SUPPORTED_TEXT_MODELS)
const IMAGE_MODEL_SET = new Set(SUPPORTED_IMAGE_MODELS)
const warnedUnsupportedModels = new Set()

const warnUnsupportedModel = (role, model) => {
  const key = `${role}:${model}`
  if (warnedUnsupportedModels.has(key)) return
  warnedUnsupportedModels.add(key)
  logger.warn('[GEMINI] Modelo configurado no aprobado para este rol; se usa el default', {
    role,
    model,
  })
}

const TEXT_MODEL_RETIREMENTS = new Map([
  ['gemini-3.7-flash', Date.parse('2027-01-28T00:00:00.000Z')],
])

const resolveRoleModel = (value, role, isAllowed, fallback) => {
  const model = normalizeModelName(value)
  if (!model) return fallback
  if (isAllowed(model)) return model
  warnUnsupportedModel(role, model)
  return fallback
}

export const isSupportedTextModel = (value, at = new Date()) => {
  const model = normalizeModelName(value)
  if (!TEXT_MODEL_SET.has(model)) return false

  const now = at instanceof Date && !Number.isNaN(at.getTime()) ? at.getTime() : Date.now()
  const retirementAt = TEXT_MODEL_RETIREMENTS.get(model)
  return retirementAt === undefined || now < retirementAt
}
export const isSupportedImageModel = (value, at = new Date()) => {
  const model = normalizeModelName(value)
  if (!IMAGE_MODEL_SET.has(model)) return false
  const date = at instanceof Date && !Number.isNaN(at.getTime()) ? at.getTime() : Date.now()
  if (model === 'gemini-2.5-flash-image' && date >= Date.parse('2027-03-15T00:00:00.000Z')) {
    return false
  }
  return true
}

/** Modelo de texto: agente, presupuesto, prompts y respaldo de la visión. */
export const resolveTextModel = (source = process.env) => {
  const configured =
    normalizeModelName(source.GEMINI_MODEL) ||
    normalizeModelName(source.GOOGLE_TEXT_MODEL) ||
    normalizeModelName(source.GOOGLE_MODEL)

  return resolveRoleModel(configured, 'text', isSupportedTextModel, DEFAULT_TEXT_MODEL)
}

/** Modelo que LEE fotos de producto: siempre uno aprobado para texto/visión. */
export const resolveVisionModel = (source = process.env) => {
  const configured = normalizeModelName(source.AI_VISION_MODEL)
  if (!configured) return resolveTextModel(source)
  return resolveRoleModel(configured, 'vision', isSupportedTextModel, resolveTextModel(source))
}

/** Modelo que genera fondos: solo modelos de imagen aprobados y costeados. */
export const resolveImageModel = (source = process.env) => {
  const configured =
    normalizeModelName(source.GEMINI_IMAGE_MODEL) ||
    normalizeModelName(source.GOOGLE_IMAGE_MODEL)

  if (!configured) return DEFAULT_IMAGE_MODEL
  if (isSupportedImageModel(configured)) return configured
  warnUnsupportedModel('image', configured)
  return DEFAULT_IMAGE_MODEL
}

/** ¿Este modelo está en cooldown ahora mismo? Limpia la entrada si ya venció. */
const isCoolingDown = (model, credentialScope = null) => {
  const now = Date.now()
  const globalUntil = cooldownModels.get(model)
  if (globalUntil !== undefined) {
    if (now >= globalUntil) {
      cooldownModels.delete(model)
      logger.info('[GEMINI] Cooldown global vencido, el modelo vuelve a la cadena', { model })
    } else {
      return true
    }
  }

  if (!credentialScope) return false
  const scopedKey = `${credentialScope}:${model}`
  const scopedUntil = credentialCooldownModels.get(scopedKey)
  if (scopedUntil === undefined) return false
  if (now >= scopedUntil) {
    credentialCooldownModels.delete(scopedKey)
    logger.info('[GEMINI] Cooldown de credencial vencido, el modelo vuelve a la cadena', {
      model,
      scope: 'credential',
    })
    return false
  }
  return true
}

/**
 * Cadena de modelos a intentar, en orden de preferencia y sin los descartados.
 *
 * Si todos están muertos o en cooldown se devuelven igual los respaldos: es
 * preferible fallar contra la API con un error real que con una lista vacía,
 * que produciría un error interno mucho más confuso de diagnosticar.
 */
const buildModelChain = (credentialScope, preferred) => {
  const approvedPreferred = preferred
    .map(normalizeModelName)
    .filter(Boolean)
    .filter(model => {
      if (isSupportedTextModel(model)) return true
      warnUnsupportedModel('text', model)
      return false
    })
  const base = economyMode === 'normal' ? [...approvedPreferred, ...FALLBACK_MODELS] : ECONOMY_MODELS
  const unique = [...new Set(base.map(normalizeModelName).filter(Boolean))]
  const usable = unique.filter(
    model => !deadModels.has(model) && !isCoolingDown(model, credentialScope),
  )
  if (usable.length > 0) return usable

  // Se reintentan los temporales, nunca los modelos descartados por 404.
  const notPermanentlyDead = unique.filter(model => !deadModels.has(model))
  return notPermanentlyDead.length > 0 ? notPermanentlyDead : unique
}

/** Cadena legacy, con cooldown global para llamadas sin credencial. */
export const getModelChain = (...preferred) => buildModelChain(null, preferred)

/** Cadena aislada: el 429 de una credencial no excluye el modelo para otra. */
export const getModelChainForCredential = (apiKey, ...preferred) =>
  buildModelChain(getCredentialScope(apiKey), preferred)

/** ¿Es un fallo por cuota agotada (temporal) y no por modelo inexistente? */
export const isQuotaError = (status, body = '') =>
  status === 429 && /quota|billing|plan/i.test(String(body))

/**
 * ¿El proveedor está saturado? Google devuelve 503 "This model is currently
 * experiencing high demand" cuando un modelo no da abasto. Es transitorio y
 * NO significa que el modelo no exista, así que se trata como la cuota: se
 * pausa el modelo un rato y se sigue por el siguiente de la cadena.
 *
 * Verificado el 07/09/2026: gemini-3.6-flash devolvía 503 de forma sostenida
 * mientras gemini-3.7-flash respondía normal. Sin este caso, el 503 se
 * propagaba como error y la IA fallaba entera aun teniendo alternativas.
 */
export const isOverloadError = status => Number(status) === 503

/**
 * ¿El fallo indica que conviene pasar al siguiente modelo de la cadena?
 *
 * Cualquier 429, diga lo que diga el texto. Antes se exigía "quota", "billing"
 * o "plan" en el mensaje, mientras markModelDead trataba todo 429 como
 * temporal: un 429 de límite por minuto, sin esas palabras, no pasaba nunca al
 * respaldo y la llamada fallaba teniendo modelos disponibles.
 */
export const isModelUnavailable = (status, body = '') => {
  const code = Number(status)
  if (code === 404) return true
  if (code === 400 && /not found|not supported/i.test(body)) return true
  if (code === 429) return true
  if (isOverloadError(code)) return true
  return false
}

/**
 * Igual que isModelUnavailable pero a partir del error crudo. Cada capa
 * reporta el status distinto: fetch usa response.status, el SDK de Google
 * expone `.status` y además embebe "[404 Not Found]" en el mensaje.
 */
/**
 * Status HTTP de un error crudo, mirando los tres lugares donde puede estar.
 * Se exporta porque markModelDead necesita el mismo número para decidir entre
 * pausa temporal y descarte permanente: sin él, un 429 o un 503 se tratan como
 * "Google retiró el modelo" y lo sacan de la cadena por lo que queda del
 * proceso. Devuelve undefined si no se pudo determinar.
 */
export const extractErrorStatus = error => {
  if (!error) return undefined

  const fromMessage = Number(String(error.message || '').match(/\[(\d{3})\s/)?.[1])

  return (
    error.status ?? error.statusCode ?? (Number.isFinite(fromMessage) ? fromMessage : undefined)
  )
}

export const isModelUnavailableError = error => {
  if (!error) return false

  const message = String(error.message || '')
  const status = extractErrorStatus(error)

  if (isModelUnavailable(status, message)) return true

  return /no longer available|not found for api version|is not supported/i.test(message)
}

/**
 * Descarta un modelo. `status` decide si es permanente o temporal — pasarlo
 * es lo que distingue "Google lo retiró" de "se acabó la cuota".
 *
 * Sin status se asume permanente, que es el comportamiento anterior: los
 * llamadores viejos siguen funcionando igual, solo pierden el cooldown.
 */
/** Un 429 de BYOK queda aislado por credencial; 404/503 conservan alcance global. */
export const markModelDeadForCredential = (model, reason, status = null, apiKey = null) => {
  const scope = getCredentialScope(apiKey)
  if (Number(status) === 429 && scope) {
    const name = normalizeModelName(model)
    if (!name) return
    const key = `${scope}:${name}`
    if (credentialCooldownModels.has(key)) return
    const until = Date.now() + QUOTA_COOLDOWN_MS
    credentialCooldownModels.set(key, until)
    logger.warn('[GEMINI] Cuota agotada para una credencial; cooldown aislado', {
      model: name,
      scope: 'credential',
      retryAt: new Date(until).toISOString(),
      cooldownMinutes: Math.round(QUOTA_COOLDOWN_MS / 60000),
    })
    return
  }
  markModelDead(model, reason, status)
}

export const markModelDead = (model, reason, status = null) => {
  const name = normalizeModelName(model)
  if (!name) return

  // Cuota agotada (429) y saturación del proveedor (503) son las dos causas
  // transitorias: el modelo existe y va a volver. Marcarlas como muerte
  // permanente sacaría de la cadena a un modelo sano por el resto del proceso.
  //
  // Cualquier 429 es temporal, diga lo que diga el texto. Antes se exigía
  // "quota" en `reason`, y los llamadores lo recortan (aiVisionService a 100
  // caracteres): el mensaje del SDK empieza con la URL de Google y la palabra
  // queda afuera. Medido en producción el 01/11/2026: un 429 de cuota de
  // gemini-3-pro-image se logueó como "Modelo retirado por el proveedor" y
  // quedó descartado hasta reiniciar.
  if (Number(status) === 429 || isQuotaError(status, reason) || isOverloadError(status)) {
    if (cooldownModels.has(name)) return

    const until = Date.now() + QUOTA_COOLDOWN_MS
    cooldownModels.set(name, until)

    logger.warn('[GEMINI] Modelo no disponible temporalmente, en pausa', {
      model: name,
      cause: isOverloadError(status) ? 'saturación (503)' : 'cuota (429)',
      reason,
      retryAt: new Date(until).toISOString(),
      cooldownMinutes: Math.round(QUOTA_COOLDOWN_MS / 60000),
    })
    return
  }

  if (deadModels.has(name)) return

  deadModels.add(name)
  logger.warn('[GEMINI] Modelo retirado por el proveedor, descartado', {
    model: name,
    reason,
  })
}

export const isModelDead = model => {
  const name = normalizeModelName(model)
  return deadModels.has(name) || isCoolingDown(name)
}

/** Estado actual, para diagnóstico desde el panel o un healthcheck. */
export const getModelHealth = () => ({
  // La cadena que rige AHORA, no la de siempre: en modo economía son otras, y
  // un healthcheck que informe la lista normal mientras responde la barata
  // manda a buscar el problema al lugar equivocado.
  configuredTextModel: resolveTextModel(),
  visionModel: resolveVisionModel(),
  imageModel: resolveImageModel(),
  chain: getModelChain(resolveTextModel()),
  economyMode,
  dead: [...deadModels],
  coolingDown: [
    ...[...cooldownModels.entries()].map(([model, until]) => ({
      model,
      retryAt: new Date(until).toISOString(),
      scope: 'global',
    })),
    ...[...credentialCooldownModels.entries()].map(([key, until]) => ({
      model: key.slice(key.indexOf(':') + 1),
      retryAt: new Date(until).toISOString(),
      scope: 'credential',
    })),
  ],
})

/** Sólo para tests. */
export const resetDeadModels = () => {
  deadModels.clear()
  cooldownModels.clear()
  credentialCooldownModels.clear()
  // El modo también: es estado de módulo, y un test que degrada dejaría a los
  // siguientes eligiendo modelos distintos según el orden en que corran.
  economyMode = 'normal'
}
