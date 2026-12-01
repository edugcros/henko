// 📁 src/services/ai/aiModelPricing.js
//
// Catálogo central de precios de los modelos de IA.
//
// Antes de esto el costo salía de una sola tarifa mezclada
// (AI_COST_USD_PER_1M_TOKENS) que no distinguía entrada de salida ni un modelo
// de otro. Servía para el panel; no para contabilidad.
//
// Las tarifas tienen VIGENCIA. Google ya anunció que los modelos 3.x duplican
// precio el 1/1/2027, así que un catálogo sin fechas haría que una operación
// de agosto cambie de costo retroactivamente el día que suba la tarifa. Por eso
// getModelPrice recibe la fecha del consumo, y por eso el ledger guarda el
// precio que se usó en vez de una referencia al catálogo.
//
// Verificado contra las fuentes oficiales de cada proveedor el 04/11/2026.
// Los precios son USD por millón de tokens.

import crypto from 'node:crypto'

import logger from '../../../config/logger.js'
import { DEFAULT_IMAGE_MODEL } from './geminiModels.js'

const M = 1_000_000

/**
 * Una entrada por modelo y ventana de vigencia.
 *
 * `until: null` significa "hasta nuevo aviso". Cuando Google anuncie otro
 * cambio, se cierra la ventana abierta y se agrega la nueva — no se edita la
 * vieja, o se reescribe la historia.
 */
const CATALOG = [
  // Gemini 4: tarifas estándar vigentes. Argon mantiene su ventana histórica
  // separada para no reescribir consumos anteriores.
  {
    models: ['gemini-4-carbon'],
    from: '2026-12-01T00:00:00.000Z',
    until: null,
    input: 4,
    output: 20,
    cachedInput: 0.2,
  },
  {
    models: ['gemini-4-argon'],
    from: null,
    until: '2026-12-01T00:00:00.000Z',
    input: 2,
    output: 10,
    cachedInput: 0.1,
  },
  {
    models: ['gemini-4-argon'],
    from: '2026-12-01T00:00:00.000Z',
    until: null,
    input: 4,
    output: 20,
    cachedInput: 0.2,
  },
  {
    models: ['gemini-4-neon'],
    from: null,
    until: null,
    input: 3,
    output: 15,
    cachedInput: 0.15,
  },
  {
    models: ['gemini-4-hydrogen'],
    from: null,
    until: null,
    input: 1.5,
    output: 7.5,
    cachedInput: 0.075,
  },

  // Familia 3.x — la tarifa vigente hasta fin de 2026.
  //
  // gemini-3.7-flash no figura en la página de precios de Google: se le asume la de sus
  // vecinos 3.6 y 3.8. Sigue acá porque lo ya registrado con ese modelo se costea con
  // este catálogo, y sacarlo lo pasaría a la tarifa conservadora. Ya no sale de la
  // cadena de respaldo: ver FALLBACK_MODELS.
  {
    models: ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash'],
    from: null,
    until: '2027-01-01T00:00:00.000Z',
    input: 0.75,
    output: 3.75,
  },
  // La duplicación ya anunciada. Entra sola el 1/1/2027 sin tocar código.
  {
    models: ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash'],
    from: '2027-01-01T00:00:00.000Z',
    until: null,
    input: 1.5,
    output: 7.5,
  },

  { models: ['gemini-3.5-flash'], from: null, until: null, input: 1.5, output: 9.0 },
  { models: ['gemini-3.5-flash-lite'], from: null, until: null, input: 0.3, output: 2.5 },
  { models: ['gemini-3.1-flash-lite'], from: null, until: null, input: 0.25, output: 1.5 },
  { models: ['gemini-2.5-flash'], from: null, until: null, input: 0.3, output: 2.5 },
  { models: ['gemini-2.5-flash-lite'], from: null, until: null, input: 0.1, output: 0.4 },
]

/**
 * Herramientas: lo que se paga POR LLAMADA, no por token.
 *
 * POR QUÉ HACE FALTA, CON EL NÚMERO QUE LO JUSTIFICA
 *
 * Toda la contabilidad de este archivo asumía que la IA se cobra por tokens.
 * Para el análisis de mercado eso deja afuera lo que más cuesta. Sobre
 * 2026-09, con el consumo de herramientas ya medido:
 *
 *   tokens de mercado               48 llamadas · USD 0,0585
 *   créditos de Tavily             192          · USD 1,5360   ← era invisible
 *
 * La herramienta cuesta 26 VECES lo que los tokens, y no aparecía en ningún
 * lado: ni en el ledger, ni en el disyuntor, ni en el reporte. Con eso ya se
 * iba el 19% del cupo gratis mensual sin que nadie lo viera.
 *
 * EL CONSUMO POR ANÁLISIS ES MEDIDO, NO ESTIMADO
 *
 * La primera versión de este comentario decía "~5 créditos" y salía de leer el
 * código: una búsqueda de shopping, una de research y una extracción de hasta
 * 12 URLs. Las tres primeras corridas reales, ya con las filas en la base,
 * dieron 4,00 créditos las tres:
 *
 *   tavily_search   3   shopping busca una vez y REINTENTA con filtro de país
 *                       cuando la primera trae pocas ofertas, más la de
 *                       research
 *   tavily_extract  1   las páginas que resolvieron entraron en un solo tramo
 *                       de cinco, no en tres
 *
 * O sea que la lectura del código se equivocaba de los dos lados a la vez:
 * de menos en las búsquedas y de más en la extracción. Por eso el número que
 * queda acá es el de la base y no el del razonamiento.
 *
 * EL PRECIO SALE DE LA TARIFA PUBLICADA, NO DE UN SUPUESTO
 *
 * Tavily: 1.000 créditos gratis por mes; pay-as-you-go a USD 0,008 el crédito
 * (los planes mensuales bajan de 0,0075 a 0,005). Se costea al precio de
 * pay-as-you-go a propósito: es el techo, y para un disyuntor conviene el
 * número que no subestima. Los créditos dentro del cupo gratis no se facturan,
 * pero sí se gastan, y un cupo que se agota a mitad de mes deja sin análisis a
 * todos los comercios — exactamente lo que el disyuntor existe para anticipar.
 *
 * Google Search grounding está declarado y hoy vale cero porque NO SE USA: el
 * parámetro `tools` de callGemini no lo pasa ningún llamador, y el grounding
 * se probó y se abandonó (con `tools`, la API devuelve 429 en todos los
 * modelos de la cadena — ver webResearchSource.js). Queda con su entrada lista
 * para el día que se reactive, con cantidad cero mientras tanto.
 *
 * Lleva vigencia por el mismo motivo que los modelos: corregir una tarifa
 * hacia adelante no puede reescribir lo que costó el mes pasado.
 */
/**
 * Familias de herramientas.
 *
 * POR QUÉ UNA FAMILIA Y NO UN CAMPO POR HERRAMIENTA.
 *
 * El pedido era una estructura tipo toolCost.googleSearch / .maps /
 * .grounding / .function, con la consigna correcta al lado: "no agregar
 * campos aislados cada vez que aparece una nueva herramienta".
 *
 * Esa consigna es justo la que rompe esa estructura: cada herramienta nueva
 * sería una clave nueva —o sea, un campo aislado— más una migración, más cada
 * consulta del reporte tocada. Por eso la herramienta viaja como VALOR y no
 * como campo: `tool: 'tavily_search'`. Sumar una es agregar una fila a este
 * catálogo y nada más; el esquema, el reporte y la reconciliación no se
 * enteran.
 *
 * Lo que sí faltaba de ese pedido, y es lo que aporta, es poder agrupar sin
 * enumerar nombres: "cuánto se fue en buscar" no debería obligar a acordarse
 * de que existen tavily_search y google_search. Para eso está la familia.
 *
 * Las familias describen QUÉ HACE la herramienta, no quién la vende: el día
 * que se cambie de proveedor de búsqueda, la serie histórica sigue siendo
 * comparable.
 */
export const TOOL_FAMILY = Object.freeze({
  WEB_SEARCH: 'webSearch',
  CONTENT_EXTRACTION: 'contentExtraction',
  MAPS: 'maps',
  FUNCTION_CALLING: 'functionCalling',
  OTHER: 'other',
})

const TOOL_CATALOG = [
  // Tavily — https://docs.tavily.com/documentation/api-credits
  // La unidad es el CRÉDITO, no la llamada: una búsqueda basic gasta 1, una
  // advanced 2, y una extracción 1 cada 5 URLs resueltas. Quien llama cuenta
  // los créditos; acá solo se los pone precio.
  {
    tools: ['tavily_search'],
    family: TOOL_FAMILY.WEB_SEARCH,
    pricingUnit: 'credit',
    sourceUrl: 'https://docs.tavily.com/documentation/api-credits',
    from: null,
    until: null,
    unitCostUsd: 0.008,
  },
  {
    tools: ['tavily_extract'],
    family: TOOL_FAMILY.CONTENT_EXTRACTION,
    pricingUnit: 'credit',
    sourceUrl: 'https://docs.tavily.com/documentation/api-credits',
    from: null,
    until: null,
    unitCostUsd: 0.008,
  },

  /**
   * Google Search grounding. USD 14 por 1.000 consultas = USD 0,014 por consulta
   * luego de las 5.000 consultas mensuales gratuitas compartidas por Gemini 3.x.
   *
   * LA UNIDAD ES LA CONSULTA, Y ESO CAMBIÓ CON LA GENERACIÓN 3.
   *
   * En Gemini 3 se factura cada consulta individual que ejecuta el modelo, no
   * cada prompt del cliente. Esta tarifa representa el precio de lista posterior
   * al cupo gratuito compartido. El medidor usa el precio de lista como techo
   * conservador; no descuenta el cupo gratuito porque su saldo se comparte por
   * proyecto Google y no existe todavía una lectura fiable de ese saldo por key.
   *
   * Hoy la cantidad es siempre cero: el parámetro `tools` de callGemini no lo
   * pasa ningún llamador. Si se reactiva, la cantidad se registra desde
   * groundingMetadata y el costo queda explícitamente como costo bruto de lista,
   * no como importe conciliado de factura. Fuente: documentación oficial de
   * precios de Gemini API.
   */
  {
    tools: ['google_search'],
    family: TOOL_FAMILY.WEB_SEARCH,
    pricingUnit: 'query',
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
    from: null,
    until: null,
    unitCostUsd: 0.014,
  },
]

/** Tarifa a aplicar si la herramienta no está en el catálogo. */
const TOOL_FALLBACK_UNIT_COST = 0.05

const warnedTools = new Set()

/**
 * Precio por unidad de una herramienta, a la fecha del consumo.
 *
 * @param {string} tool
 * @param {Date} [at=new Date()]
 * @returns {{tool:string, unitCostUsd:number, fallback?:boolean}}
 */
export const getToolPrice = (tool, at = new Date()) => {
  const name = String(tool || '')
    .trim()
    .toLowerCase()
  const when = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date()

  const entry = TOOL_CATALOG.find(e => e.tools.includes(name) && inWindow(e, when))

  if (entry) {
    return {
      tool: name,
      family: entry.family || TOOL_FAMILY.OTHER,
      unitCostUsd: entry.unitCostUsd,
      pricingUnit: entry.pricingUnit || 'unit',
      sourceUrl: entry.sourceUrl || null,
    }
  }

  if (name && !warnedTools.has(name)) {
    warnedTools.add(name)
    logger.warn('[AI PRICING] Herramienta fuera del catálogo, se usa la tarifa conservadora', {
      tool: name,
      assumedUnitCostUsd: TOOL_FALLBACK_UNIT_COST,
    })
  }

  return {
    tool: name,
    family: TOOL_FAMILY.OTHER,
    unitCostUsd: TOOL_FALLBACK_UNIT_COST,
    pricingUnit: 'unknown',
    sourceUrl: null,
    fallback: true,
  }
}

/**
 * Costo de N unidades de una herramienta.
 *
 * SEPARADO DEL COSTO POR TOKENS, Y ES EL PUNTO.
 *
 * Mezclarlos en un solo número hace imposible contestar la pregunta que
 * importa —"¿esto se va en modelo o en herramientas?"— y esa pregunta tiene
 * respuestas opuestas: si se va en tokens, la palanca es el modelo o el
 * prompt; si se va en herramientas, es cuántas páginas se extraen.
 *
 * @param {Object} params
 * @param {string} params.tool     - 'tavily_search', 'google_search'…
 * @param {number} params.quantity - unidades (créditos, consultas)
 * @param {Date}   [params.at]     - fecha del consumo, no del cálculo
 * @returns {{tool:string, quantity:number, unitCostUsd:number, costUsd:number, fallback:boolean}}
 */
export const computeToolCostUsd = ({ tool, quantity, at = new Date() } = {}) => {
  const price = getToolPrice(tool, at)
  const amount = Number(quantity)
  const unidades = Number.isFinite(amount) && amount > 0 ? Math.round(amount) : 0

  return {
    tool: price.tool,
    // Para poder preguntar "cuánto se fue en buscar" sin tener que acordarse
    // de qué herramientas hacen eso.
    family: price.family,
    quantity: unidades,
    unitCostUsd: price.unitCostUsd,
    pricingUnit: price.pricingUnit,
    sourceUrl: price.sourceUrl,
    pricingVersion: PRICING_VERSION,
    costUsd: Number((unidades * price.unitCostUsd).toFixed(12)),
    fallback: Boolean(price.fallback),
  }
}

/**
 * Generación de imágenes, que NO se cobra por token.
 *
 * Gemini Image cobra por la generación de imagen, así que no entra en la tabla
 * de arriba: no hay entrada ni salida de texto que separar. El costo se registra
 * como estimación por imagen y se puede ajustar con AI_COST_USD_PER_IMAGE_EDIT.
 *
 * Lleva vigencia por el mismo motivo que los modelos: el día que se corrija la
 * tarifa con datos reales de facturación, las imágenes de agosto tienen que
 * seguir costando lo que costaron. Sin fechas, corregir el número hacia
 * adelante reescribe la historia hacia atrás.
 *
 * EL PRECIO DEPENDE DE QUIÉN GENERA (imageAiService prueba Cloudflare y
 * después Gemini). Con una sola tarifa, cada fondo de Cloudflare se anotaba a
 * USD 0,0336: con el techo de plataforma en USD 50, unas 1.490 imágenes que no
 * costaron nada disparaban el disyuntor de IA de todos los comercios.
 *
 *   gemini      USD 0,0336  estimación de 1K con Gemini 3.1 Flash Lite Image,
 *                           no una factura; AI_COST_USD_PER_IMAGE_EDIT la ajusta
 *   cloudflare  USD 0,0006336 FLUX.1 schnell: 57,6 neuronas por imagen de 1024×1024
 *                           y 4 pasos, a USD 0,011 cada 1.000 neuronas (Workers
 *                           AI, verificado el 01/11/2026). Dentro de las 10.000
 *                           neuronas gratis por día no se factura, pero se costea
 *                           a la tarifa paga: es el techo, el mismo criterio que
 *                           Tavily, y un disyuntor no puede subestimar.
 */
const CLOUDFLARE_IMAGE_NEURONS =
  4 * 4.8 + // cuatro mosaicos de 512×512 para una salida de 1024×1024
  4 * 9.6 // cuatro pasos de FLUX.1 schnell

const CLOUDFLARE_USD_PER_1000_NEURONS = 0.011

const IMAGE_CATALOG = [
  {
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite-image',
    from: null,
    until: null,
    perImage: 0.0336,
    pricingUnit: 'image_1k',
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
  },
  {
    provider: 'gemini',
    model: 'gemini-3.1-flash-image',
    from: null,
    until: null,
    perImage: 0.067,
    pricingUnit: 'image_1k',
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
  },
  {
    provider: 'gemini',
    model: 'gemini-3-pro-image',
    from: null,
    until: null,
    perImage: 0.134,
    pricingUnit: 'image_1k_2k',
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
  },
  {
    provider: 'gemini',
    model: 'gemini-2.5-flash-image',
    from: null,
    // Retirado del Gemini Developer API el 2026-10-02. Se conserva solo para
    // reconstruir/recalcular consumos históricos anteriores al retiro.
    until: '2026-10-02T00:00:00.000Z',
    perImage: 0.039,
    pricingUnit: 'image_1k',
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
  },
  {
    provider: 'cloudflare',
    model: '@cf/black-forest-labs/flux-1-schnell',
    from: null,
    until: null,
    // El endpoint usa 4 pasos y salida cuadrada 1024×1024. Se calcula desde
    // las unidades oficiales, sin redondear 57,6 neuronas a 58 antes del costo.
    perImage: (CLOUDFLARE_IMAGE_NEURONS * CLOUDFLARE_USD_PER_1000_NEURONS) / 1000,
    pricingUnit: 'image_1024_4_steps',
    estimatedNeurons: CLOUDFLARE_IMAGE_NEURONS,
    sourceUrl: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
  },
]

/** Proveedor contra el que se costea una imagen cuando nadie lo dice. */
export const DEFAULT_IMAGE_PROVIDER = 'gemini'

/**
 * Precio de UNA generación de imagen, a la fecha del consumo.
 *
 * @param {Date} [at=new Date()] - fecha del consumo, no del cálculo
 * @param {string} [provider='gemini'] - quién genera la imagen
 * @returns {{perImage:number, source:'env'|'catalog'}}
 */
export const getImagePrice = (
  at = new Date(),
  provider = DEFAULT_IMAGE_PROVIDER,
  model = null,
) => {
  const name = String(provider || DEFAULT_IMAGE_PROVIDER).trim().toLowerCase()
  const configuredGeminiModel = normalize(
    process.env.GEMINI_IMAGE_MODEL || process.env.GOOGLE_IMAGE_MODEL || DEFAULT_IMAGE_MODEL,
  )
  const requestedModel = normalize(
    model || (name === DEFAULT_IMAGE_PROVIDER ? configuredGeminiModel : ''),
  )

  const when = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date()
  const enVigencia = IMAGE_CATALOG.filter(e => inWindow(e, when))
  const providerEntries = enVigencia.filter(e => e.provider === name)
  const exactEntry = providerEntries.find(e => e.model === requestedModel) ||
    (requestedModel ? null : providerEntries[0])

  // El override explícito solo puede ajustar el default, nunca otro modelo.
  // Además se aplica un piso de catálogo: una variable vieja de USD 0,0336 no
  // puede subcostear un modelo más caro ni convertir una imagen paga en gratis.
  const overrideRaw = String(process.env.AI_COST_USD_PER_IMAGE_EDIT ?? '').trim()
  const override = overrideRaw === '' ? Number.NaN : Number(overrideRaw)
  const minimumDefaultPrice =
    enVigencia.find(
      entry => entry.provider === DEFAULT_IMAGE_PROVIDER && entry.model === DEFAULT_IMAGE_MODEL,
    )?.perImage ?? 0.0336
  if (
    name === DEFAULT_IMAGE_PROVIDER &&
    requestedModel === DEFAULT_IMAGE_MODEL &&
    configuredGeminiModel === DEFAULT_IMAGE_MODEL &&
    Number.isFinite(override) &&
    override >= minimumDefaultPrice
  ) {
    return {
      perImage: override,
      source: 'env',
      provider: DEFAULT_IMAGE_PROVIDER,
      model: requestedModel,
      pricingUnit: 'image_1k',
      sourceUrl: null,
      estimated: true,
      fallback: false,
    }
  }

  if (
    name === DEFAULT_IMAGE_PROVIDER &&
    requestedModel === DEFAULT_IMAGE_MODEL &&
    configuredGeminiModel === DEFAULT_IMAGE_MODEL &&
    Number.isFinite(override) &&
    override >= 0 &&
    override < minimumDefaultPrice
  ) {
    logger.warn('[AI PRICING] AI_COST_USD_PER_IMAGE_EDIT quedó debajo de la tarifa oficial; se ignora', {
      configured: override,
      minimum: minimumDefaultPrice,
      model: DEFAULT_IMAGE_MODEL,
    })
  }

  if (exactEntry) {
    return {
      perImage: exactEntry.perImage,
      source: 'catalog',
      provider: exactEntry.provider,
      model: exactEntry.model,
      pricingUnit: exactEntry.pricingUnit,
      sourceUrl: exactEntry.sourceUrl,
      estimated: true,
      fallback: false,
      ...(exactEntry.estimatedNeurons !== undefined
        ? { estimatedNeurons: exactEntry.estimatedNeurons }
        : {}),
    }
  }

  // Modelo/proveedor desconocido: usar la tarifa más cara del catálogo vigente
  // como techo, pero preservar el identificador pedido y marcar el fallback.
  const conservativeEntry =
    providerEntries.reduce(
      (highest, entry) => (!highest || entry.perImage > highest.perImage ? entry : highest),
      null,
    ) ||
    enVigencia.reduce(
      (highest, entry) => (!highest || entry.perImage > highest.perImage ? entry : highest),
      null,
    )
  // Gemini Pro Image puede costar USD 0,24 en 4K. El máximo de las filas
  // image_1k del catálogo no alcanza como techo para un modelo desconocido.
  const conservativePerImage =
    name === 'cloudflare'
      ? Number(conservativeEntry?.perImage || 0)
      : Math.max(Number(conservativeEntry?.perImage || 0), 0.24)

  return {
    perImage: conservativePerImage,
    source: 'catalog',
    provider: name || conservativeEntry?.provider || null,
    model: requestedModel || conservativeEntry?.model || null,
    pricingUnit:
      name === 'cloudflare'
        ? conservativeEntry?.pricingUnit ?? null
        : 'unknown_gemini_model_max_4k',
    sourceUrl: conservativeEntry?.sourceUrl ?? null,
    estimated: true,
    fallback: true,
    ...(conservativeEntry?.estimatedNeurons !== undefined
      ? { estimatedNeurons: conservativeEntry.estimatedNeurons }
      : {}),
  }
}

/**
 * Costo de N generaciones de imagen.
 *
 * Vivía en aiPlanPolicy.js como estimateImageCostUsd. Se mudó acá sin cambiar
 * el número: dos archivos que saben precios es exactamente la forma en que
 * vuelve el problema que el catálogo vino a resolver.
 */
export const computeImageCostUsd = (count, at = new Date(), provider = DEFAULT_IMAGE_PROVIDER) => {
  const amount = Number(count)
  if (!Number.isFinite(amount) || amount <= 0) return 0

  return amount * getImagePrice(at, provider).perImage
}

/**
 * Tarifa a aplicar por defecto cuando el modelo no está en el catálogo.
 *
 * Se usa la MÁS CARA de la familia en uso, no un promedio: si aparece un modelo
 * desconocido, sobreestimar el costo hace que el presupuesto corte antes de
 * tiempo, y subestimarlo hace que se pase sin avisar. De los dos errores, el
 * primero se nota y el segundo llega en la factura.
 */
const FALLBACK = { input: 4, output: 20, fallback: true }

/**
 * Los tokens de entrada servidos desde caché se cobran al 10% de la entrada.
 *
 * NO ES UN SUPUESTO: sale de la tabla de precios de Google, donde la línea de
 * caché de contexto es exactamente la décima parte de la de entrada, modelo
 * por modelo.
 *
 *   gemini-3.8-flash       entrada 0,75   caché 0,075
 *   gemini-3.5-flash-lite  entrada 0,30   caché 0,030
 *
 * Y NO HACE FALTA PEDIRLO. El caché implícito viene encendido por defecto en
 * Gemini 2.5 en adelante y Google pasa el ahorro solo: si el prompt repite
 * contexto reciente, la parte repetida se factura barata sin tocar una línea.
 *
 * Por eso importa. HENKO no configura caché ninguno y lo estaba usando igual,
 * sin verlo: medido en producción apenas se empezó a leer la clave, la llamada
 * de REPARACIÓN del agente —que reenvía la conversación entera— llegó con
 * 4.075 de sus 8.525 tokens de entrada servidos desde caché. Cobrándolos a
 * tarifa plena, esa fila salía USD 0,002236 contra 0,001319 reales: 41% de
 * MÁS.
 *
 * Y de más es tan malo como de menos, por otro motivo: el disyuntor de
 * plataforma corta cuando el gasto acumulado llega al techo. Sobrestimarlo
 * deja sin IA a todos los comercios antes de tiempo.
 *
 * El caché implícito no tiene costo de almacenamiento, así que no hay una
 * tercera línea que sumar. El explícito sí lo tiene, y el día que se use habrá
 * que contarlo aparte — no existe hoy en el código.
 */
const CACHED_INPUT_RATIO = 0.1

/**
 * Proporción de ENTRADA supuesta cuando el proveedor no desglosó.
 *
 * ES UN CAMINO EXCEPCIONAL Y NO DEBERÍA RECORRERSE NUNCA. Gemini devuelve
 * promptTokenCount en toda respuesta —verificado incluso en una cortada a un
 * token de salida— así que desde que readUsage dejó de confundir un cero
 * medido con una ausencia, no queda caso conocido que llegue acá. Si alguno
 * llega, sale por log con tenant, métrica, modelo y operación, y la fila queda
 * marcada con costEstimated para poder encontrarla.
 *
 * VA POR FEATURE PORQUE LA MEDICIÓN DICE QUE IMPORTA.
 *
 * Había un único 0,8 global. Medido sobre las 119 filas con desglose real de
 * producción, al 16/09/2026:
 *
 *   agentTokens    69 filas · entrada 510.200 · salida  6.365 → 0,988
 *   marketTokens   42 filas · entrada  91.848 · salida  5.751 → 0,941
 *   vision          8 filas · entrada  67.519 · salida 10.942 → 0,861
 *   global                                                    → 0,967
 *
 * El 0,8 se equivocaba en todas, y hacia arriba: suponer 20% de salida donde
 * la realidad es 1,2% casi duplica el costo de una fila del agente. No es
 * inocuo — el disyuntor de plataforma corta con ese número.
 *
 * Y TAMBIÉN POR MODELO, PERO SOLO DONDE HAY CON QUÉ.
 *
 * La proporción es sobre todo una propiedad del TRABAJO: un prompt del agente
 * es largo y su respuesta corta, conteste quien conteste. La medición por
 * (feature, modelo) lo confirma — donde hay muestra, el modelo no mueve la
 * aguja:
 *
 *   agentTokens   gemini-3.1-flash-lite   33 filas   0,987   (feature: 0,988)
 *   agentTokens   gemini-3.6-flash        28 filas   0,989
 *   marketTokens  gemini-3.1-flash-lite   20 filas   0,938   (feature: 0,941)
 *   marketTokens  gemini-3.5-flash-lite   18 filas   0,950
 *
 * Las divergencias que parecen grandes salen todas de muestras ínfimas:
 * agentTokens con gemini-3.5-flash-lite da 0,748 con UNA fila, y marketTokens
 * con gemini-3.6-flash da 0,827 con cuatro. Meter esos números en la tabla
 * sería precisión inventada, que es peor que el promedio de la feature.
 *
 * Por eso la dimensión por modelo EXISTE y se respeta, con una regla: solo
 * entra a la tabla el par que llegó a MUESTRA_MINIMA filas medidas. El que no
 * llega cae a la proporción de su feature, y una feature sin medición propia
 * cae al global. Tres niveles, del más específico al más general, y el
 * resultado informa cuál se usó para que un costo repartido se pueda auditar
 * sin adivinar de dónde salió el número.
 *
 * Al día de hoy los cuatro pares que califican difieren de su feature en menos
 * de 0,01 — o sea que la dimensión por modelo casi no cambia el número. Está
 * igual porque el día que un modelo nuevo tenga un perfil distinto de verdad,
 * la tabla ya tiene dónde ponerlo y la regla ya dice cuándo creerle.
 *
 * Estos números salen de una medición con fecha y hay que recalibrarlos si el
 * uso cambia. Por eso están acá, con el catálogo, y no escondidos en un
 * parámetro por defecto.
 */

/** Filas medidas que hace falta juntar antes de creerle a un par. */
const MUESTRA_MINIMA = 15

const ASSUMED_INPUT_RATIO = Object.freeze({
  agentTokens: 0.988,
  marketTokens: 0.941,
  vision: 0.861,
})

/**
 * Por (feature, modelo). Clave `${metric}|${model}`.
 *
 * Solo pares con MUESTRA_MINIMA filas medidas o más; el conteo va al lado
 * para que se pueda revisar si el número sigue mereciendo estar acá.
 */
const ASSUMED_INPUT_RATIO_BY_MODEL = Object.freeze({
  'agentTokens|gemini-3.1-flash-lite': 0.987, // 33 filas
  'agentTokens|gemini-3.6-flash': 0.989, //     28 filas
  'marketTokens|gemini-3.1-flash-lite': 0.938, // 20 filas
  'marketTokens|gemini-3.5-flash-lite': 0.95, //  18 filas
})

/** El global, para una métrica sin medición propia. */
const ASSUMED_INPUT_RATIO_DEFAULT = 0.967

/**
 * Proporción de entrada a suponer, del dato más específico al más general.
 *
 *   metric+model  el par medido, si junta muestra suficiente
 *   metric        el promedio de la feature
 *   default       el global, para una feature sin medir
 *
 * @param {string} [metric] - la métrica del consumo (agentTokens, vision…)
 * @param {string} [model]  - el modelo que respondió
 * @returns {{ratio:number, source:'metric+model'|'metric'|'default'}}
 */
export const getAssumedInputRatio = (metric, model) => {
  // normalize() es la misma forma canónica con la que se busca el precio: sin
  // esto 'models/Gemini-3.6-Flash' no encontraría su par y caería un nivel.
  const porModelo =
    metric && model ? ASSUMED_INPUT_RATIO_BY_MODEL[`${metric}|${normalize(model)}`] : undefined

  if (porModelo !== undefined) return { ratio: porModelo, source: 'metric+model' }

  const porMetrica = ASSUMED_INPUT_RATIO[metric]
  if (porMetrica !== undefined) return { ratio: porMetrica, source: 'metric' }

  return { ratio: ASSUMED_INPUT_RATIO_DEFAULT, source: 'default' }
}

/**
 * Forma canónica del nombre de un modelo.
 *
 * Se exporta porque el nombre viaja a dos lados —al catálogo para buscar el
 * precio, y al ledger como dato del movimiento— y tienen que coincidir. Con
 * dos criterios distintos, 'models/Gemini-3.6-Flash' y 'gemini-3.6-flash'
 * quedan como dos filas del mismo modelo y el reporte por modelo los muestra
 * como dos gastos separados.
 */
export const normalizeModelName = model =>
  String(model || '')
    .trim()
    .replace(/^models\//, '')
    .toLowerCase()

const normalize = normalizeModelName

const inWindow = (entry, at) => {
  const t = at.getTime()
  if (entry.from && t < Date.parse(entry.from)) return false
  if (entry.until && t >= Date.parse(entry.until)) return false
  return true
}

const warnedModels = new Set()

// Precios de los TOKENS DE ENTRADA de Gemini Image. La imagen generada se
// cobra aparte por getImagePrice(), así que los tokens de salida de imagen
// nunca deben volver a entrar en computeCostUsd().
// Fuente oficial: https://ai.google.dev/gemini-api/docs/pricing
const IMAGE_PROMPT_PRICING = Object.freeze({
  'gemini-3.1-flash-lite-image': { input: 0.25, output: 1.5, cachedInput: 0.25 },
  'gemini-3.1-flash-image': { input: 0.5, output: 3, cachedInput: 0.5 },
  'gemini-3-pro-image': { input: 2, output: 12, cachedInput: 0.2 },
  // Tarifa de prompt retenida para trazabilidad de operaciones históricas.
  'gemini-2.5-flash-image': { input: 0.3, output: 2.5, cachedInput: 0.03 },
})

/**
 * Precio vigente de un modelo en una fecha.
 *
 * @param {string} model
 * @param {Date} [at=new Date()] - fecha del consumo, no del cálculo
 * @returns {{input:number, output:number, fallback?:boolean, model:string}}
 */
export const getModelPrice = (model, at = new Date(), serviceTier = null) => {
  const name = normalize(model)
  const when = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date()

  // El nivel de servicio multiplica TODA la tarifa —entrada, salida y caché—
  // así que se aplica acá y no en cada uso, donde habría que acordarse tres
  // veces. Ver TIER_MULTIPLIER.
  const { tier, multiplier } = getTierMultiplier(serviceTier)

  const entry = CATALOG.find(e => e.models.includes(name) && inWindow(e, when))
  const imagePromptPrice = IMAGE_PROMPT_PRICING[name]

  if (imagePromptPrice) {
    return {
      model: name,
      tier,
      tierMultiplier: multiplier,
      input: imagePromptPrice.input * multiplier,
      output: imagePromptPrice.output * multiplier,
      // No se aplica descuento de caché sin una tarifa de caché publicada
      // para este modelo de imagen.
      cachedInput: imagePromptPrice.cachedInput * multiplier,
    }
  }

  if (entry) {
    return {
      model: name,
      tier,
      tierMultiplier: multiplier,
      input: entry.input * multiplier,
      output: entry.output * multiplier,
      // Por modelo si alguna vez Google rompe la regla del 10%; derivada
      // mientras tanto, para no repetir el mismo número siete veces.
      cachedInput: (entry.cachedInput ?? entry.input * CACHED_INPUT_RATIO) * multiplier,
    }
  }

  // Una sola advertencia por modelo y proceso: si aparece uno nuevo conviene
  // enterarse, pero no a razón de una línea de log por request.
  if (name && !warnedModels.has(name)) {
    warnedModels.add(name)
    logger.warn('[AI PRICING] Modelo fuera del catálogo, se usa la tarifa conservadora', {
      model: name,
      assumedInputPerMillion: FALLBACK.input,
      assumedOutputPerMillion: FALLBACK.output,
    })
  }

  return {
    model: name,
    tier,
    tierMultiplier: multiplier,
    fallback: true,
    input: FALLBACK.input * multiplier,
    output: FALLBACK.output * multiplier,
    cachedInput: FALLBACK.input * CACHED_INPUT_RATIO * multiplier,
  }
}

/**
 * El nivel de servicio MULTIPLICA la tarifa, y por mucho.
 *
 * Tomado de la tabla de precios de Google, sobre gemini-3.8-flash:
 *
 *   standard   0,75 / 3,75    1,0x
 *   batch      0,375 / 1,875  0,5x
 *   flex       0,375 / 1,875  0,5x
 *   priority   1,35 / 6,75    1,8x
 *
 * El campo `serviceTier` ya se guardaba en cada fila —viene en toda respuesta
 * de Gemini— pero el catálogo no lo miraba, así que todo se costeaba a tarifa
 * standard. Una llamada que volviera en 'flex' se cobraba al DOBLE de lo que
 * cuesta, y una en 'priority' al 55% de lo que cuesta.
 *
 * Hoy todas las respuestas medidas dicen 'standard', así que no hay error
 * vivo. Pero el campo existe justamente porque eso puede cambiar sin aviso —
 * activar Batch para un trabajo pesado es una decisión de una línea— y un
 * costeo que ignora el tier convierte un ahorro del 50% en un número que no
 * se mueve.
 *
 * Un tier desconocido se costea como standard: es el multiplicador más alto
 * de los dos baratos y el más bajo del caro, o sea el que menos se equivoca
 * en cualquier dirección. Y sale por log una vez, para que se note.
 */
const TIER_MULTIPLIER = Object.freeze({
  standard: 1,
  batch: 0.5,
  flex: 0.5,
  priority: 1.8,
})

const warnedTiers = new Set()

/**
 * Cuánto multiplica la tarifa un nivel de servicio.
 *
 * @param {string} [tier]
 * @returns {{tier:string, multiplier:number, known:boolean}}
 */
export const getTierMultiplier = tier => {
  const name =
    String(tier || 'standard')
      .trim()
      .toLowerCase() || 'standard'
  const multiplier = TIER_MULTIPLIER[name]

  if (multiplier !== undefined) return { tier: name, multiplier, known: true }

  if (!warnedTiers.has(name)) {
    warnedTiers.add(name)
    logger.warn('[AI PRICING] Nivel de servicio desconocido, se costea como standard', {
      serviceTier: name,
      conocidos: Object.keys(TIER_MULTIPLIER).join(', '),
    })
  }

  return { tier: name, multiplier: 1, known: false }
}

/**
 * Identifica el catálogo con el que se calculó un costo.
 *
 * POR QUÉ NO ES SOLO UNA CONSTANTE ESCRITA A MANO.
 *
 * La etiqueta legible —'henko-ai-pricing-2026-11'— dice de qué tabla de precios
 * se trata y es lo que uno quiere leer. Pero una versión que hay que subir a
 * mano solo sirve mientras alguien se acuerde, y ese fue el motivo por el que
 * esto no se hizo en el Bloque 5.
 *
 * Por eso la versión lleva pegado un hash del CONTENIDO de los catálogos. Si
 * alguien corrige una tarifa y se olvida de tocar la etiqueta, el hash cambia
 * igual y las filas de antes y de después quedan distinguibles. La etiqueta
 * explica, el hash garantiza.
 *
 * Qué agrega sobre las tarifas ya congeladas en cada fila: esas contestan
 * "cuánto costó ESTA fila". La versión contesta "qué tabla estaba activa",
 * que es lo que permite agarrar un grupo entero de filas y decir si un deploy
 * cambió el costeo — incluso en las métricas donde la tarifa no se guarda.
 */
const PRICING_LABEL = 'henko-ai-pricing-2026-11'

const hashDelCatalogo = () =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        modelos: CATALOG,
        herramientas: TOOL_CATALOG,
        imagen: IMAGE_CATALOG,
        tiers: TIER_MULTIPLIER,
        cacheRatio: CACHED_INPUT_RATIO,
        fallback: FALLBACK,
      }),
    )
    .digest('hex')
    .slice(0, 8)

/** Ej.: 'henko-ai-pricing-2026-11+1a2b3c4d'. Se calcula una vez por proceso. */
export const PRICING_VERSION = `${PRICING_LABEL}+${hashDelCatalogo()}`

/**
 * Costo en USD de un consumo, con el desglose que lo justifica.
 *
 * Devuelve también la tarifa aplicada para que el ledger la congele: sin eso,
 * recalcular un costo histórico daría un número distinto en cuanto cambie el
 * catálogo.
 *
 * Cuando solo se conoce el total de tokens hay que repartirlo, y eso es un
 * ÚLTIMO RECURSO, no el camino normal: ver ASSUMED_INPUT_RATIO. El resultado
 * viaja con `estimated: true` y con la proporción que se usó, para que un
 * costo repartido no se confunda nunca con uno medido.
 */
export const computeCostUsd = ({
  model,
  inputTokens = null,
  outputTokens = null,
  // Parte de inputTokens —no se suma aparte— que vino de caché y se cobra al
  // 10%. Ver CACHED_INPUT_RATIO.
  cachedInputTokens = null,
  // 'standard' | 'batch' | 'flex' | 'priority'. Multiplica toda la tarifa.
  serviceTier = null,
  totalTokens = null,
  at = new Date(),
  // De qué feature es el consumo. Solo se usa si hay que estimar, y ahí decide
  // con qué proporción: medida por feature, no una global para todas.
  metric = null,
  // El llamador puede imponer una, pero por defecto manda la medición.
  assumedInputRatio = null,
} = {}) => {
  const price = getModelPrice(model, at, serviceTier)

  let input = Number(inputTokens)
  let output = Number(outputTokens)
  let estimated = false
  let assumedRatio = null

  // Se pregunta si el dato VINO, no si su conversión es finita: Number(null)
  // es 0 y 0 es finito, así que confiar en Number.isFinite tomaba los defaults
  // en null por un desglose real de cero entrada y cero salida, y el costo
  // salía 0 con el precio correcto al lado.
  const given = v => v !== null && v !== undefined && Number.isFinite(Number(v))
  const hasDetail = given(inputTokens) && given(outputTokens)

  if (!hasDetail) {
    const total = Number(totalTokens ?? inputTokens ?? 0)

    if (!Number.isFinite(total) || total <= 0) {
      return {
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        price,
        estimated: false,
      }
    }

    const supuesto =
      assumedInputRatio !== null && Number.isFinite(Number(assumedInputRatio))
        ? { ratio: Number(assumedInputRatio), source: 'caller' }
        : getAssumedInputRatio(metric, model)

    input = Math.round(total * supuesto.ratio)
    output = total - input
    estimated = true
    assumedRatio = supuesto
  }

  input = Math.max(0, input)
  output = Math.max(0, output)

  // RED DE SEGURIDAD: el total manda sobre la suma del desglose.
  //
  // Así se descubrió que los tokens de pensamiento no se contaban: 40 filas de
  // producción tenían totalTokenCount mayor que promptTokenCount +
  // candidatesTokenCount, porque thoughtsTokenCount viajaba en una clave que
  // nadie leía. 23.836 tokens desaparecidos, 21,2% del costo histórico.
  //
  // aiUsageMetadata.js ya cierra ESE hueco por nombre. Esto cierra el próximo,
  // sea cual sea la clave que Google agregue: si el proveedor dice que el total
  // es mayor que lo que desglosó, el remanente se cobra, y se cobra como
  // SALIDA. No es arbitrario — es la categoría cara, y equivocarse hacia
  // abajo en el costo propio es el error que no se nota hasta la factura.
  const declaredTotal = Number(totalTokens)
  const residualTokens =
    hasDetail && Number.isFinite(declaredTotal) && declaredTotal > input + output
      ? declaredTotal - input - output
      : 0

  output += residualTokens

  // La parte cacheada sale de la entrada, no se suma: cachedContentTokenCount
  // es un SUBCONJUNTO de promptTokenCount. Sumarla contaría dos veces los
  // mismos tokens; el tope contra `input` es por si un proveedor informa algo
  // incoherente, porque cobrar entrada negativa sería peor que el bug.
  const cached = Math.min(Math.max(0, Number(cachedInputTokens) || 0), input)
  const freshInput = input - cached

  const costUsd =
    (freshInput * price.input + cached * price.cachedInput + output * price.output) / M

  return {
    // Almacenar precisión de cálculo; redondear por llamada a 6 decimales
    // pierde importes pequeños y amplifica el error en operaciones masivas.
    costUsd: Number(costUsd.toFixed(12)),
    inputTokens: input,
    cachedInputTokens: cached || null,
    outputTokens: output,
    totalTokens: input + output,
    // Tokens que el proveedor cobró y no desglosó. Distinto de `estimated`:
    // acá el desglose vino, pero incompleto. Un valor > 0 sostenido es un
    // campo nuevo del proveedor que conviene leer por su nombre.
    residualTokens,
    price,
    // Qué catálogo produjo este número. Ver PRICING_VERSION.
    pricingVersion: PRICING_VERSION,
    estimated,
    // Con qué proporción se repartió, y de dónde salió. null cuando no hubo
    // que repartir, que es como debería ser siempre.
    assumedRatio,
  }
}

/** Todo el catálogo, para el panel y para diagnóstico. */
export const listModelPricing = (at = new Date()) =>
  CATALOG.filter(e => inWindow(e, at)).flatMap(e =>
    e.models.map(model => ({
      model,
      inputPerMillion: e.input,
      outputPerMillion: e.output,
      until: e.until,
    })),
  )
