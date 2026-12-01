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
 * Cadena de respaldos, en orden de preferencia.
 *
 * IMPORTANTE — corrección de un error de nomenclatura previo:
 *
 * Esta lista tenía "gemini-3.5-flash" y "gemini-3.6-flash". Google no
 * tiene una versión 3.5: la familia va 1.0 → 1.5 → 2.0 → 2.5. Esos nombres
 * nunca existieron, probablemente por mezcla con nomenclatura de OpenAI o
 * Anthropic. Cuando la API se le pega a un modelo inexistente en el path
 * "generativelanguage.googleapis.com/v1beta/models/<x>:generateContent",
 * Google no siempre devuelve 404: para algunos alias devuelve 503 "This
 * model is currently experiencing high demand", que hace parecer una
 * indisponibilidad temporal cuando en realidad el modelo no existe.
 *
 * La lectura correcta de los códigos: un 429 CON texto de "quota/billing/plan"
 * es cuota (temporal, cooldown); un 429 sin ese texto puede ser cualquier cosa,
 * incluido "no existe" — no alcanza para afirmar que un modelo exista.
 *
 * SEPTIEMBRE 2026 — segunda corrección, esta vez contra la API y no de memoria.
 *
 * El texto anterior afirmaba que "Google no tiene una versión 3.5: la familia
 * va 1.0 → 1.5 → 2.0 → 2.5" y por esa premisa eliminó gemini-3.5-flash como
 * nombre imaginario. Es falso: GET /v1beta/models lista gemini-3.5-flash y
 * gemini-3.5-flash-lite. Sacarlo igual estuvo bien, pero por el motivo
 * contrario al que se escribió — cuesta el doble que 3.6 (USD 1.50/9.00 por
 * 1M contra 0.75/3.75).
 *
 * El daño real fue otro: los tres nombres de esta lista quedaron idénticos
 * tras un reemplazo global, así que getModelChain deduplicaba a UN modelo y
 * la cadena de respaldo no podía respaldar nada. Todo el aparato de cooldowns
 * y modelos muertos de este archivo quedó inerte.
 *
 * EL ORDEN LO DECIDE LA CUOTA, NO SOLO LA CALIDAD.
 *
 * En el nivel gratuito los Flash "grandes" (3.5 a 3.8) comparten un techo de
 * 20 pedidos POR DÍA y 5 por minuto; los Lite tienen 500 por día y 15 por
 * minuto, y Gemma 14.400 por día. Medido en el panel de cuotas del proyecto:
 * 3.6 iba 31/20 y 3.7 iba 24/20 — los dos pasados. Con la cadena vieja, cuando
 * el principal se agotaba se caía en esos dos, que ya estaban al tope, y recién
 * después llegaba al único con margen: dos viajes perdidos y dos pausas de 15
 * minutos por nada.
 *
 * Cadena verificada con generateContent real contra la key del proyecto, cada
 * uno probado además con prompt de sistema y con responseSchema:
 *   gemini-3.5-flash-lite  200 · 500/día · USD 0.30/2.50 por 1M
 *   gemini-3.1-flash-lite  200 · 500/día · USD 0.25/1.50 — degradación barata
 *   gemini-3.8-flash       200 · 20/día  · USD 0.75/3.75 — degradación cara
 *   gemini-3.7-flash       200 · 20/día  · sin tarifa publicada: ver FALLBACK_MODELS
 *
 * El 01/11/2026 el de texto por defecto pasó a 3.1-flash-lite: ver
 * DEFAULT_TEXT_MODEL. 3.8-flash sigue existiendo, pero se saturaba.
 *
 * Gemma va último y no primero, aunque tenga la cuota más grande: es un modelo
 * abierto más chico, su techo real son ~16.000 tokens por minuto (con prompts
 * de 3.900 tokens eso son cuatro mensajes por minuto, no treinta) y NO soporta
 * el tool de búsqueda de Google. Sirve para que el asistente conteste algo
 * antes que quedarse mudo, no para ser la cara del comercio todo el día.
 *
 * No se incluye ningún modelo 2.x: todos dan 404 "no longer available to new
 * users" con esta key, pese a figurar en la documentación de precios.
 *
 * OJO con los precios: los modelos 3.x duplican tarifa el 1/1/2027
 * (0.75/3.75 → 1.50/7.50). El flash-lite 3.1 no tiene ese ajuste anunciado.
 *
 * NINGÚN MODELO DE ESTA CADENA PUEDE SALIR SIN PRECIO PUBLICADO.
 *
 * gemini-3.7-flash era el último escalón y no figura en la página de precios de
 * Google (revisada el 05/11/2026): su costo era una suposición por analogía con 3.6 y
 * 3.8. Lo reemplazó 3.8-flash, con la misma tarifa y publicada. Si se satura, el 503
 * ya lo manda a enfriar.
 *
 * TODO: revisar cada vez que Google anuncie retiros o nuevas versiones, y
 * verificar con una llamada real antes de agregar un nombre acá.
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

/** Modelo de texto: agente, presupuesto, prompts y respaldo de la visión. */
export const resolveTextModel = (source = process.env) =>
  normalizeModelName(source.GEMINI_MODEL) ||
  normalizeModelName(source.GOOGLE_TEXT_MODEL) ||
  normalizeModelName(source.GOOGLE_MODEL) ||
  DEFAULT_TEXT_MODEL

/**
 * Modelo que LEE las fotos de producto. Es de texto con visión: nunca cae al de
 * imágenes, que solo genera (medido el 01/11/2026: con gemini-3-pro-image cada
 * análisis probaba primero el generador, fallaba y recién después respondía).
 */
export const resolveVisionModel = (source = process.env) =>
  normalizeModelName(source.AI_VISION_MODEL) || resolveTextModel(source)

/** Modelo que genera los fondos con IA. */
export const resolveImageModel = (source = process.env) => {
  const configured =
    normalizeModelName(source.GEMINI_IMAGE_MODEL) ||
    normalizeModelName(source.GOOGLE_IMAGE_MODEL) ||
    ''

  // El endpoint de fondos exige un modelo generador de imágenes. Un modelo de
  // texto puede aceptar generateContent pero rechaza imageConfig/aspectRatio
  // con 400 INVALID_ARGUMENT, como ocurrió en producción.
  if (configured && !/-image$/i.test(configured)) return DEFAULT_IMAGE_MODEL

  return configured || DEFAULT_IMAGE_MODEL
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
  const base = economyMode === 'normal' ? [...preferred, ...FALLBACK_MODELS] : ECONOMY_MODELS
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
  chain: economyMode === 'normal' ? FALLBACK_MODELS : ECONOMY_MODELS,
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
