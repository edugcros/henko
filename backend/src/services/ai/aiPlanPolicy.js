// 📁 src/services/ai/aiPlanPolicy.js
//
// Única fuente de verdad de "cuánta IA le corresponde a cada plan".
//
// Antes de este módulo el sistema tenía tres medidores independientes que no
// se conocían entre sí:
//
//   1. Análisis de imagen  → cuota por plan en aiUsageService (50/300/1500).
//   2. Agente comercial    → cuota tomada de los *defaults del schema* de
//                            aiAgentModel (3000 mensajes y 1M de tokens),
//                            idéntica para un tenant free y uno enterprise
//                            porque nadie la escribía nunca al aprovisionar.
//   3. Editor de imágenes  → sin medidor de ningún tipo.
//
// El (2) es el que duele: 3000 mensajes/mes contra la key de la plataforma
// son del orden de USD 9 por tenant gratuito. Con 30 tenants free eso es la
// factura entera del proyecto, generada por gente que no paga.
//
// Acá se calcula la bolsa monetaria desde el precio del plan y se traduce a
// créditos y límites por métrica. El cobro atómico vive en aiBudgetService.js
// y el corte por suscripción se decide con getSubscriptionState().
//
// Convención heredada de aiUsageService: 0 = ilimitado.

import logger from '../../../config/logger.js'
import {
  getPlatformAiOverride,
  getPlatformAiSettingAt,
  getPlanPriceFxRate,
  PLATFORM_AI_SETTINGS,
} from './platformAiSettingService.js'
import { getBcraUsdArsQuote } from './aiExchangeRateService.js'
import { getCurrentPeriod, getPreviousPeriod } from './aiPeriod.js'
import { isPlatformTenant } from '../platform/platformLegal.js'

const clean = value => String(value || '').trim()

export const AI_METRICS = Object.freeze({
  VISION: 'vision',
  AGENT_MESSAGES: 'agentMessages',
  AGENT_TOKENS: 'agentTokens',
  IMAGE_EDITS: 'imageEdits',
  MARKET_ANALYSES: 'marketAnalyses',
  MARKET_TOKENS: 'marketTokens',
})

export const AI_METRIC_LIST = Object.freeze(Object.values(AI_METRICS))

/**
 * Los planes que existen. Dos, y los dos se pagan.
 *
 * Había cuatro. `free` y `enterprise` se sacaron por decisión de negocio, y
 * `free` hacía además tres trabajos que no eran "ser un plan": era el default
 * del tenant, el destino de una baja y el fallback de un plan desconocido. Cada
 * uno se resolvió aparte —ver normalizePlan acá abajo, el default en
 * tenantModel y las bajas en subscriptionCtrl— porque mezclarlos en un plan
 * gratuito es lo que hacía que un comercio sin pagar tuviera cuota de IA.
 *
 * Quién no paga ya no se distingue por el plan sino por subscriptionStatus, y
 * eso lo hace cumplir getSubscriptionState.
 */
export const AI_PLANS = Object.freeze(['starter', 'pro'])

/**
 * Cuántos productos entran en cada plan; `null` es sin tope.
 *
 * Es lo que prometen la pantalla de planes, la landing y el asistente de Henkart ("Hasta
 * 100 productos" en Emprendedor). Antes no se aplicaba en ningún lado: el plan barato
 * cargaba los mismos productos que el caro. Lo aplica createProductRecord.
 */
export const PLAN_PRODUCT_LIMITS = Object.freeze({ starter: 100, pro: null })

/**
 * El tope de productos de un comercio leído de la base, o `null` si no tiene.
 *
 * Una cuenta a la que Henkart no le cobra no tiene tope. Un plan que no está en la lista
 * (un valor viejo en la base) toma el del plan más chico: abrirle la puerta sin tope
 * sería regalarle el plan caro.
 */
export const getTenantProductLimit = tenant => {
  if (isBillingExemptTenant(tenant)) return null

  const plan = tenant?.plan
  return Object.hasOwn(PLAN_PRODUCT_LIMITS, plan)
    ? PLAN_PRODUCT_LIMITS[plan]
    : PLAN_PRODUCT_LIMITS.starter
}

export const UNLIMITED = 0

/**
 * La bolsa de créditos: lo que compra un comercio con su plan.
 *
 * POR QUÉ UNA SOLA BOLSA.
 *
 * Eran seis cupos separados, y el peor caso de un plan era agotarlos todos a la vez.
 * Con una bolsa, el comercio elige en qué gastar y el costo queda acotado sin importar
 * la mezcla. Es como lo hacen Wix, Canva y Photoroom. Nadie le vende tokens a un
 * comercio: es una unidad que no significa nada para quien vende zapatillas.
 *
 * QUÉ VALE UN CRÉDITO.
 *
 * USD 0,002, costo de referencia de un mensaje del asistente con el modelo por defecto.
 * La bolsa real se calcula desde el precio de cada plan y la participación de IA incluida;
 * 4.000 / 6.500 son solo respaldos conservadores cuando todavía no hay precio configurado.
 *
 * Cada acción descuenta según lo que cuesta, redondeando para que ninguna gaste más
 * plata por crédito que un mensaje, que es la cuenta que sostiene el presupuesto. Un
 * test la recalcula con el catálogo vigente:
 *
 *   mensaje             1   USD 0,0020
 *   análisis de imagen  3   USD 0,0042
 *   fondo con IA        5   USD 0,0006 (Cloudflare). El respaldo de Gemini cuesta
 *                           0,0336 y se cubre con el margen de los demás.
 *   análisis de mercado 25  USD 0,04: tokens y cuatro créditos de Tavily
 *
 * Las métricas de tokens no descuentan: son el freno de una conversación anormalmente
 * cara, no algo que el comercio elija hacer.
 */
export const AI_CREDIT_COSTS = Object.freeze({
  [AI_METRICS.AGENT_MESSAGES]: 1,
  [AI_METRICS.VISION]: 3,
  [AI_METRICS.IMAGE_EDITS]: 5,
  [AI_METRICS.MARKET_ANALYSES]: 25,
})

const PLAN_CREDITS = Object.freeze({ starter: 4_000, pro: 6_500 })

// Lo medido en producción: ver las notas de la bolsa y getPlanCommitment.
export const TOKENS_PER_MESSAGE = 7_500
const TOKENS_PER_MARKET_ANALYSIS = 25_000

const USD_PER_CREDIT = 0.002

// Safety fallback when the commitment snapshot is empty/unavailable and the
// explicit Render environment variables are missing. These match the
// production fallback values documented in AI_COST_CONTAINMENT.md.
const DEFAULT_PLATFORM_MONTHLY_TOKEN_BUDGET = 4_000_000_000
const DEFAULT_PLATFORM_MONTHLY_USD_BUDGET = 1_000

/** Lo que descuenta una unidad de esta métrica. Cero si no sale de la bolsa. */
export const getCreditCost = metric => AI_CREDIT_COSTS[metric] ?? 0

/** El contador de los créditos cobrados por encima del costo base de una métrica. */
export const EXTRA_CREDITS_COUNTER = 'extraCredits'

/**
 * Créditos que hay que cobrar además del costo base, según lo que cuesta de verdad.
 *
 * Solo las ediciones de imagen: su precio depende del motor, y es el único costo que se
 * conoce antes de hacer el trabajo. Con 5 créditos fijos, una edición con Gemini (USD
 * 0,067) se cobraba como USD 0,01: seis veces menos de lo que costaba. Ahora descuenta
 * lo que cuesta, redondeado para arriba, y nunca menos que la base.
 *
 *   FLUX schnell   USD 0,00063   5 créditos (la base)
 *   FLUX.2 klein   USD 0,0156    8
 *   Gemini         USD 0,067    34
 */
export const getExtraCredits = (metric, costUsd, amount = 1) => {
  if (metric !== AI_METRICS.IMAGE_EDITS) return 0

  const cost = Number(costUsd)
  if (!Number.isFinite(cost) || cost <= 0) return 0

  // El margen evita que un error de redondeo del costo sume un crédito de más.
  const reales = Math.ceil(cost / USD_PER_CREDIT - 1e-9)
  return Math.max(0, reales - getCreditCost(metric) * amount)
}

// Etiquetas para el admin y para los mensajes de error. El usuario final del
// panel no sabe qué es "agentMessages".
export const AI_METRIC_LABELS = Object.freeze({
  [AI_METRICS.VISION]: 'análisis de imágenes de producto',
  [AI_METRICS.AGENT_MESSAGES]: 'mensajes del asistente de ventas',
  [AI_METRICS.AGENT_TOKENS]: 'tokens del asistente de ventas',
  [AI_METRICS.IMAGE_EDITS]: 'generaciones de fondo con IA',
  [AI_METRICS.MARKET_ANALYSES]: 'análisis de demanda de mercado',
  [AI_METRICS.MARKET_TOKENS]: 'consumo de los análisis de mercado',
})

/**
 * Topes mensuales por plan.
 *
 * MEDICIÓN REAL (agosto 2026, gemini-3.6-flash, catálogo vacío, un
 * saludo de una línea): **2.617 tokens** para un solo mensaje. Ese es el piso
 * absoluto — un mensaje con catálogo, promociones y memoria de conversación
 * en el prompt cuesta bastante más.
 *
 * De ahí sale la relación entre los dos topes del agente. La primera versión
 * de estos defaults daba 300 mensajes y 150k tokens a un tenant free, o sea
 * ~500 tokens por mensaje: el tope de tokens se agotaba a los ~57 mensajes y
 * el panel seguía prometiendo 300. Un medidor que promete cinco veces lo que
 * entrega es el mismo problema que este refactor vino a arreglar.
 *
 * Regla: los tokens se dimensionan como mensajes x 7.500, lo que pesó de verdad cada
 * llamada del asistente en producción (septiembre de 2026). Con ~5.000, el tope de
 * tokens se agotaba antes: Starter prometía 2.000 mensajes y entregaba unos 1.340.
 *
 * LOS CUPOS SALEN DE LA BOLSA DE CRÉDITOS.
 *
 * Cada métrica puede llevarse la bolsa entera, así que su tope es lo que entra si el
 * comercio usa todos sus créditos en ella. Lo que limita de verdad es la bolsa: ver
 * AI_CREDIT_COSTS.
 *
 * Cualquiera se puede sobrescribir por entorno sin tocar código:
 *   AI_LIMIT_STARTER_AGENT_MESSAGES=500
 */
const limitesDeLaBolsa = credits => ({
  [AI_METRICS.VISION]: Math.floor(credits / AI_CREDIT_COSTS[AI_METRICS.VISION]),
  [AI_METRICS.AGENT_MESSAGES]: credits,
  [AI_METRICS.AGENT_TOKENS]: credits * TOKENS_PER_MESSAGE,
  [AI_METRICS.IMAGE_EDITS]: Math.floor(credits / AI_CREDIT_COSTS[AI_METRICS.IMAGE_EDITS]),
  [AI_METRICS.MARKET_ANALYSES]: Math.floor(credits / AI_CREDIT_COSTS[AI_METRICS.MARKET_ANALYSES]),
  [AI_METRICS.MARKET_TOKENS]:
    Math.floor(credits / AI_CREDIT_COSTS[AI_METRICS.MARKET_ANALYSES]) * TOKENS_PER_MARKET_ANALYSIS,
})

// Nombre de la variable de entorno por métrica. Se escribe a mano en vez de
// derivarlo con una regex para que un `grep AI_LIMIT_` en el repo encuentre
// todas las claves reales.
const METRIC_ENV_SUFFIX = Object.freeze({
  [AI_METRICS.VISION]: 'VISION',
  [AI_METRICS.AGENT_MESSAGES]: 'AGENT_MESSAGES',
  [AI_METRICS.AGENT_TOKENS]: 'AGENT_TOKENS',
  [AI_METRICS.IMAGE_EDITS]: 'IMAGE_EDITS',
  [AI_METRICS.MARKET_ANALYSES]: 'MARKET_ANALYSES',
  [AI_METRICS.MARKET_TOKENS]: 'MARKET_TOKENS',
})

/**
 * El plan, normalizado. Un valor desconocido cae al MÁS CHICO.
 *
 * Antes caía a 'free', que no cobraba nada. Ahora que los dos planes se pagan,
 * el fallback tiene que ser el de menor cuota: un valor raro no puede terminar
 * regalando las cuotas del pro.
 *
 * Ojo: esto normaliza, no autoriza. Quien recibe un plan del exterior —el alta
 * de suscripción, el cambio de plan— tiene que validar el valor CRUDO contra
 * AI_PLANS antes de normalizarlo, o "cualquier cosa" se convierte en starter y
 * se cobra.
 */
export const normalizePlan = plan => {
  const value = clean(plan).toLowerCase()
  return AI_PLANS.includes(value) ? value : AI_PLANS[0]
}

export const normalizeMetric = metric => {
  const value = clean(metric)
  return AI_METRIC_LIST.includes(value) ? value : null
}

const readEnvLimit = name => {
  const raw = clean(process.env[name])
  if (!raw) return null

  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return null

  return Math.floor(parsed)
}

/**
 * Tope mensual de una métrica para un plan. 0 = ilimitado.
 */
export const getPlanLimit = (plan, metric, { priceArs = null } = {}) => {
  const normalizedPlan = normalizePlan(plan)
  const normalizedMetric = normalizeMetric(metric)

  if (!normalizedMetric) return UNLIMITED

  const envLimit = readEnvLimit(
    `AI_LIMIT_${normalizedPlan.toUpperCase()}_${METRIC_ENV_SUFFIX[normalizedMetric]}`,
  )
  if (envLimit !== null) return envLimit

  // Los cupos unitarios derivan de la bolsa económica vigente del plan.
  // Así el catálogo, el checkout y el medidor ofrecen el mismo volumen y no
  // quedan cuotas fijas que no acompañan el precio real del plan.
  return limitesDeLaBolsa(getPlanCredits(normalizedPlan, { priceArs }))[normalizedMetric]
}

/**
 * La bolsa de un plan sin precio: la histórica, que AI_CREDITS_<PLAN> solo puede bajar.
 *
 * Es la que se entrega mientras el plan no tiene precio, y la que el piso de precio
 * tiene que poder pagar. Una sola definición para las dos cosas: si el piso usara
 * otra, el panel aceptaría un precio que no cubre lo que el plan entrega sin él.
 */
export const getPlanBaseCredits = plan => {
  const normalizedPlan = normalizePlan(plan)
  const configuredCredits = readEnvLimit(`AI_CREDITS_${normalizedPlan.toUpperCase()}`)
  const baseCredits = PLAN_CREDITS[normalizedPlan]

  return configuredCredits === null ? baseCredits : Math.min(configuredCredits, baseCredits)
}

// Con qué precio y qué dólar del Banco Central se fijaron los créditos que hoy dan
// AI_CREDITS_STARTER y AI_CREDITS_PRO (3.000 y 4.500): los del 10/12/2026.
const CREDITS_REFERENCE = Object.freeze({
  starter: { priceArs: 50_000, usdArs: 1628.09 },
  pro: { priceArs: 65_000, usdArs: 1628.09 },
})

/**
 * Por cuánto se multiplican los créditos base al subir el precio: el aumento REAL, o sea
 * lo que subió el precio menos lo que subió el dólar.
 *
 * La IA se paga en dólares. Un aumento que solo acompaña al dólar no deja más plata para
 * IA, y darle más créditos por él se comería el margen. Nunca baja de 1: si el dólar subió
 * más que el precio, el comercio conserva los créditos que tenía.
 *
 * Sale del dólar guardado con ese precio, así que quien todavía paga el precio anterior
 * sigue con los créditos de ese precio.
 */
const getRealPriceGrowth = (plan, priceArs) => {
  const precio = priceArs === null ? getPlanMonthlyPriceArs(plan) : Number(priceArs)
  const usdArs = getPlanPriceFxRate(PLAN_PRICE_SETTING[plan], precio)
  if (!(precio > 0) || !(usdArs > 0)) return 1

  const base = CREDITS_REFERENCE[plan]
  return Math.max(1, precio / base.priceArs / (usdArs / base.usdArs))
}

/**
 * Bolsa mensual incluida por plan.
 *
 * El valor dinámico sale del precio ARS vigente, menos IVA y comisión de cobro,
 * convertido a USD y multiplicado por la participación de IA permitida. Un
 * crédito representa USD_PER_CREDIT de costo de proveedor antes de impuestos.
 *
 * AI_CREDITS_<PLAN> son los créditos base del plan: crecen con el aumento real del precio
 * (getRealPriceGrowth). Solo pueden REDUCIR la bolsa dinámica; no pueden ampliarla
 * por encima del límite económico. Si el plan aún no tiene precio configurado,
 * se conserva el fallback histórico hasta que el plan pueda venderse.
 */
export const getPlanCredits = (plan, { priceArs = null } = {}) => {
  const normalizedPlan = normalizePlan(plan)
  const configuredCredits = readEnvLimit(`AI_CREDITS_${normalizedPlan.toUpperCase()}`)
  const aiBudgetUsd = getPlanAiUsdCeiling(normalizedPlan, { priceArs })

  if (aiBudgetUsd === null) return getPlanBaseCredits(normalizedPlan)

  const revenueCredits = Math.max(1, Math.floor(aiBudgetUsd / USD_PER_CREDIT))
  if (configuredCredits === null) return revenueCredits

  // El 1e-6 es por los decimales: 3.000 x 1,2 puede dar 3.599,9999.
  const base = Math.floor(configuredCredits * getRealPriceGrowth(normalizedPlan, priceArs) + 1e-6)
  return Math.min(base, revenueCredits)
}

/**
 * Cuántos créditos gastó este consumo.
 *
 * Se CALCULA de los contadores y no se guarda aparte, a propósito: no hay un segundo
 * número que se pueda desviar, una devolución corrige la bolsa sola, y el consumo que
 * ya estaba en el mes cuenta desde el día del despliegue sin migrar nada.
 *
 * `metrics` acota qué métricas cuentan: a quien usa su propia clave no se le descuenta
 * lo que paga él.
 */
export const computeCreditsUsed = (readCounter, metrics = Object.keys(AI_CREDIT_COSTS)) =>
  metrics.reduce((total, metric) => total + readCounter(metric) * getCreditCost(metric), 0) +
  (Number(readCounter(EXTRA_CREDITS_COUNTER)) || 0)

/**
 * Todos los topes de un plan de una sola vez (para el snapshot del admin).
 */
/**
 * Que fraccion del techo global puede llevarse UN comercio.
 *
 * SE EXPORTA PARA QUE HAYA UNA SOLA DEFINICION.
 *
 * Estaba inline adentro de resolveEffectiveLimit, que es quien APLICA el tope.
 * El reporte del panel necesita el mismo numero para mostrar cuanto lleva
 * usado cada comercio de SU parte, y con la formula duplicada la pantalla
 * diria una cosa y el medidor cortaria en otra — el error mas caro posible en
 * una pantalla de control, porque se descubre cuando el servicio ya se corto.
 *
 * El override de base gana sobre la variable de entorno, y el resultado se
 * acota entre 1% y 100%: una fraccion de cero dejaria a todos sin nada, y una
 * mayor a uno permitiria que un solo comercio se lleve mas que el techo
 * entero.
 */
export const getPerTenantShare = () => {
  const override = getPlatformAiOverride(PLATFORM_AI_SETTINGS.PER_TENANT_SHARE)
  const raw =
    override !== null && Number.isFinite(override)
      ? override
      : (readEnvNumber('AI_PLATFORM_PER_TENANT_SHARE') ?? 0.5)

  return Math.min(Math.max(raw, 0.01), 1)
}

// ─── ESCALONES DE DEGRADACIÓN ────────────────────────────────────────────────
//
// El disyuntor es binario: hasta el 99,9% todo normal y en el 100% la IA se
// apaga para todos los comercios de la key compartida. El primer síntoma de esa
// transición es un cliente escribiéndole a una tienda que no contesta.
//
// Entre "todo normal" y "nada" hay dos escalones que valen plata y casi no
// cuestan calidad. Viven ACÁ, en la capa de política, y no en el medidor ni en
// el reporte, porque los dos necesitan el mismo número: el medidor para
// aplicarlo y el panel para mostrarlo. Duplicar la fórmula haría que la
// pantalla dijera una cosa y el servicio hiciera otra — el mismo error que
// motivó extraer getPerTenantShare.
//
// Es el mismo motivo por el que el período vive en aiPeriod.js: un dato que dos
// módulos comparten no pertenece a ninguno de los dos.

export const DEGRADATION = Object.freeze({
  NORMAL: 'normal',
  // 80%: se fuerza el modelo más barato de la cadena. Medido sobre el catálogo
  // propio: 3.1-flash-lite cuesta 0,25/1,50 por millón contra 0,75/3,75 de los
  // flash grandes. El asistente contesta igual, un poco menos fino.
  ECONOMY: 'economy',
  // 90%: además se posponen las funciones caras que NO ve un cliente.
  ESSENTIAL: 'essential',
})

// Un escalón MÁS abajo que el aviso por email del 80%, a propósito: el aviso le
// pide a una persona que haga algo, y esto lo hace solo mientras esa persona se
// entera.
export const DEGRADATION_ECONOMY_PERCENT = 80
export const DEGRADATION_ESSENTIAL_PERCENT = 90

/** En qué escalón está la plataforma, según cuán cerca del techo esté. */
export const degradationLevelFor = percentUsed => {
  if (percentUsed >= DEGRADATION_ESSENTIAL_PERCENT) return DEGRADATION.ESSENTIAL
  if (percentUsed >= DEGRADATION_ECONOMY_PERCENT) return DEGRADATION.ECONOMY
  return DEGRADATION.NORMAL
}

/**
 * Funciones que se posponen en el escalón 'essential'.
 *
 * EL CRITERIO ES QUIÉN LAS VE, NO CUÁNTO CUESTAN.
 *
 * Lo que toca un cliente —el asistente contestando en WhatsApp— no se apaga
 * hasta el disyuntor: apagarlo es apagar la tienda, y el comercio paga
 * justamente por eso. Lo que se pospone es herramienta interna del comercio,
 * que puede esperar los días que faltan para que el mes cierre.
 *
 * El análisis de mercado encabeza la lista con motivo medido: es el único que
 * además de tokens gasta herramientas —tres búsquedas de Tavily por corrida más
 * grounding— así que es el que más baja el gasto por función apagada.
 *
 * VISIÓN QUEDA ADENTRO del servicio a propósito, aunque no la vea un cliente:
 * es el paso obligado para cargar un producto, apagarla bloquea el alta, y su
 * costo ya está acotado por la cuota del plan (300 y 1.500 al mes). No es de
 * donde viene un desborde.
 */
export const DEFERRABLE_METRICS = Object.freeze([
  AI_METRICS.MARKET_ANALYSES,
  AI_METRICS.MARKET_TOKENS,
  AI_METRICS.IMAGE_EDITS,
])

export const getPlanLimits = (plan, { priceArs = null } = {}) => {
  const normalizedPlan = normalizePlan(plan)

  return AI_METRIC_LIST.reduce((limits, metric) => {
    limits[metric] = getPlanLimit(normalizedPlan, metric, { priceArs })
    return limits
  }, {})
}

/**
 * Si el tenant trae su propia API key (BYOK), los topes de la plataforma
 * dejan de tener sentido: el gasto lo paga él directamente contra Google.
 * Igual seguimos contando el consumo, porque sin ese número no hay forma de
 * responder "¿por qué está lento?" ni de dimensionar un plan.
 *
 * Todos los planes pueden: es la salida cuando se terminan los créditos. La clave se
 * usa recién ahí, ver loadTenantAiProfile. AI_BYOK_ALLOWED_PLANS sigue pudiendo acotarlo.
 */
export const isByokAllowedForPlan = plan => {
  const normalizedPlan = normalizePlan(plan)
  const raw = clean(process.env.AI_BYOK_ALLOWED_PLANS)

  if (!raw) return AI_PLANS.includes(normalizedPlan)

  return raw
    .split(',')
    .map(value => clean(value).toLowerCase())
    .filter(Boolean)
    .includes(normalizedPlan)
}

// ─── Suscripción ─────────────────────────────────────────

const SUBSCRIPTION_BLOCKED = Object.freeze(new Set(['cancelled', 'expired']))
const SUBSCRIPTION_GRACE = Object.freeze(new Set(['past_due']))

// Number('') es 0, no NaN: leer una variable de entorno sin definir con
// Number(clean(...)) devuelve 0 silenciosamente, y ese 0 se interpretaba como
// "cero días de gracia" y "tarifa cero". Por eso el valor vacío se descarta
// antes de convertir.
const readEnvNumber = (name, { min = 0 } = {}) => {
  const raw = clean(process.env[name])
  if (!raw) return null

  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < min) return null

  return parsed
}

const getGraceDays = () => readEnvNumber('AI_SUBSCRIPTION_GRACE_DAYS') ?? 7

/**
 * El corte por suscripción viene ENCENDIDO, y hasta hace poco no podía estarlo.
 *
 * Venía apagado por una razón concreta: el alta creaba el tenant en 'trialing'
 * y nada en el backend lo pasaba nunca a 'active', porque no existía flujo de
 * cobro. Con el corte encendido, todo comercio perdía la IA a los 14 días sin
 * forma de recuperarla salvo editando la base a mano. Una regla que nada puede
 * satisfacer no es una regla, es una trampa.
 *
 * Esa razón se terminó: hoy el alta cobra de verdad contra Mercado Pago y deja
 * el tenant en 'active', y el webhook mantiene el campo cuando el cobro se
 * renueva, falla o se cancela. Ya hay algo que satisface la regla.
 *
 * Y ahora hace falta. Al sacar el plan gratuito, el plan dejó de distinguir a
 * quien paga de quien no: los dos que quedan se cobran. Esa distinción vive
 * enteramente en subscriptionStatus, y sin este corte no la hace cumplir nadie
 * — cualquiera que se registre tendría cuota de IA sin pagar.
 *
 * Se apaga con AI_ENFORCE_SUBSCRIPTION=false si hace falta desactivarlo rápido.
 */
const isEnforcementEnabled = () => {
  const raw = clean(process.env.AI_ENFORCE_SUBSCRIPTION).toLowerCase()
  if (!raw) return true
  return !['false', '0', 'no', 'off'].includes(raw)
}

const daysSince = date => {
  // `new Date(null)` is the Unix epoch, not an invalid date. Treat absent
  // timestamps as unverifiable instead of silently expiring the grace period.
  if (date === null || date === undefined || date === '') return null

  const time = new Date(date).getTime()
  if (!Number.isFinite(time)) return null
  return (Date.now() - time) / (24 * 60 * 60 * 1000)
}

/**
 * ¿Este comercio tiene derecho a gastar IA de la plataforma hoy?
 *
 * Importante: solo corta IA. La tienda y el checkout siguen funcionando hasta que
 * vence el plazo de platform/storePauseService.js, que avisa antes por correo. El panel
 * no se corta nunca: es donde el comercio paga.
 *
 * Política fail-closed: solo 'active', un trial con fecha válida futura, o
 * 'past_due' dentro de una gracia calculable habilitan consumo. Un estado
 * desconocido o una fecha ausente/inválida nunca se interpreta como acceso
 * ilimitado. El bypass de emergencia por entorno sigue siendo explícito.
 */
export const getSubscriptionState = (tenant = {}) => {
  const status = clean(tenant?.subscriptionStatus) || 'trialing'
  const plan = normalizePlan(tenant?.plan)

  if (!isEnforcementEnabled()) {
    return { entitled: true, status, plan, reason: 'enforcement_disabled' }
  }

  // Henkart es quien cobra las suscripciones: no tiene una propia que pueda vencer o
  // cancelarse. Va antes del bloqueo de abajo por eso.
  if (isPlatformAccount(tenant)) {
    return { entitled: true, status, plan, reason: 'platform' }
  }

  if (SUBSCRIPTION_BLOCKED.has(status)) {
    return { entitled: false, status, plan, reason: `subscription_${status}` }
  }

  // Una cuenta que Henkart decidió no cobrarle (AI_BILLING_EXEMPT_TENANT_IDS). Se saltea
  // el control del cobro, no una baja: cancelada sigue cortada.
  if (isBillingExemptTenant(tenant)) {
    return { entitled: true, status, plan, reason: 'billing_exempt' }
  }

  if (status === 'active') {
    // "Activo" lo pone la autorización de la suscripción, no el cobro. Lo que dice si
    // pagó es el cobro verificado (getPeriodAllowance). El perfil ya trae el cupo
    // calculado; un comercio leído de la base, no.
    const cupo = tenant?.allowance?.mode ? tenant.allowance : getPeriodAllowance(tenant)

    // Pagó alguna vez, pero no este mes ni el anterior: la suscripción figura activa
    // sin que nada la pague. Se corta también la clave propia, que es parte del plan.
    if (cupo.mode === PERIOD_ALLOWANCE.UNPAID) {
      return { entitled: false, status, plan, reason: 'subscription_payment_period_expired' }
    }

    return {
      entitled: true,
      status,
      plan,
      reason:
        cupo.mode === PERIOD_ALLOWANCE.UNVERIFIED
          ? 'subscription_payment_unverified'
          : 'subscription_active',
    }
  }

  if (SUBSCRIPTION_GRACE.has(status)) {
    const graceDays = getGraceDays()
    const overdueAt = tenant?.subscriptionPastDueAt
    const overdueDays = daysSince(overdueAt)

    if (overdueDays === null) {
      return {
        entitled: false,
        status,
        plan,
        reason: 'subscription_past_due_timestamp_missing',
        graceDays,
      }
    }

    if (overdueDays > graceDays) {
      return {
        entitled: false,
        status,
        plan,
        reason: 'subscription_past_due_grace_expired',
        graceDays,
      }
    }

    return { entitled: true, status, plan, reason: 'subscription_grace', graceDays }
  }

  if (status === 'trialing') {
    const trialEndsAt = tenant?.trialEndsAt
    const remainingDays = trialEndsAt ? daysSince(trialEndsAt) : null

    if (remainingDays === null) {
      return { entitled: false, status, plan, reason: 'trial_end_missing_or_invalid' }
    }

    if (remainingDays > 0) {
      return { entitled: false, status, plan, reason: 'trial_expired' }
    }

    return { entitled: true, status, plan, reason: 'trial_active' }
  }

  return { entitled: false, status, plan, reason: 'subscription_status_invalid' }
}

// ─── El cupo del mes sigue al cobro ──────────────────────
//
// Los créditos se cuentan por mes calendario y el cobro llega en la fecha de alta de
// cada comercio. Si el cupo se renovara solo el día 1, un mismo pago alcanzaba para
// más de un cupo: quien se registraba el 20 gastaba en la prueba el de ese mes y el
// del siguiente; pagaba el 3, gastaba el 1 el del mes que venía y cancelaba antes del
// cobro del 3. Tres cupos por un pago: en Starter, unos $72.000 de IA contra $37.000
// netos. La mora daba lo mismo: siete días de gracia con el cupo nuevo sin pagarlo.
//
// Ahora cada cobro habilita un cupo. El del mes en que se cobró entra entero; hasta
// el cobro siguiente, aunque cambie el mes, el comercio sigue con lo que le quedó.
//
// Los contadores siguen siendo del mes calendario, así que el cupo nuevo arranca desde
// la marca que deja el cobro en el consumo de su mes (AiUsage.renewal): lo gastado ese
// mes antes del cobro salió del cupo anterior y no se descuenta del nuevo.

export const PERIOD_ALLOWANCE = Object.freeze({
  // Cobró este mes: un cupo entero desde el cobro.
  PAID: 'paid',
  // El último cobro fue el mes pasado: sigue con lo que le quedó de ese cupo.
  CARRY: 'carry',
  // Ni este mes ni el anterior: no estrena cupo.
  UNPAID: 'unpaid',
  // Una sola bolsa chica para toda la prueba, que no se renueva el día 1.
  TRIAL: 'trial',
  // Activo sin ningún cobro verificado: recién autorizado y todavía sin el aviso del
  // primer cobro, un alta manual, o un cobro anterior a que se guardara el importe.
  // Recibe la parte de la prueba hasta que llegue el cobro: el cupo entero se lo daba
  // a quien no pagó nada, y cero dejaría sin IA a quien paga y espera el aviso.
  UNVERIFIED: 'unverified',
  // Sin el control de suscripción, o una cuenta exenta de cobro
  // (AI_BILLING_EXEMPT_TENANT_IDS): el cupo entero.
  UNRESTRICTED: 'unrestricted',
})

/** Los campos que necesita getPeriodAllowance, para el .select() de quien lo cargue. */
export const PERIOD_ALLOWANCE_FIELDS = [
  'subscriptionStatus',
  'trialEndsAt',
  'integrations.subscriptionMercadoPago.lastPaymentAmountAt',
  'integrations.subscriptionMercadoPago.lastPaymentAmountArs',
  // Para reconocer a la cuenta de Henkart (isPlatformTenant).
  'domains.hostname',
  'domains.status',
].join(' ')

/** ¿Es la cuenta de Henkart? Un comercio leído con sus dominios, o su perfil de IA. */
const isPlatformAccount = tenant => Boolean(tenant?.isPlatform) || isPlatformTenant(tenant)

/**
 * ¿Es una cuenta a la que Henkart no le cobra? La propia de Henkart, o una cuyo id está en
 * AI_BILLING_EXEMPT_TENANT_IDS (separados por coma). No se deduce de nada más: un estado
 * activo o la falta de suscripción no alcanzan.
 *
 * Acepta un comercio leído de la base (`_id`) o un perfil de IA (`tenantId`).
 */
export const isBillingExemptTenant = tenant => {
  if (isPlatformAccount(tenant)) return true

  const id = clean(tenant?._id || tenant?.tenantId)
  if (!id) return false

  return getBillingExemptTenantIds().includes(id)
}

/** Los ids de AI_BILLING_EXEMPT_TENANT_IDS, sin vacíos. No incluye a la cuenta de Henkart. */
export const getBillingExemptTenantIds = () =>
  clean(process.env.AI_BILLING_EXEMPT_TENANT_IDS).split(',').map(clean).filter(Boolean)

// Un cobro con fecha más adelante que esto no es un cobro: es un dato mal cargado.
// El margen cubre la diferencia de reloj con Mercado Pago.
const MARGEN_DE_RELOJ_MS = 10 * 60 * 1000

/**
 * Cuándo fue el último cobro verificado, en milisegundos; NaN si no hay ninguno.
 *
 * Solo cuenta el par importe + fecha que guarda el aviso de un cobro aprobado de
 * Mercado Pago. `lastPaymentAt` no alcanza: también lo escribe la autorización de la
 * suscripción, que no cobra nada.
 */
export const getLastChargeTime = tenant => {
  const suscripcion = tenant?.integrations?.subscriptionMercadoPago || {}
  if (!(Number(suscripcion.lastPaymentAmountArs) > 0)) return NaN

  const cobro = new Date(suscripcion.lastPaymentAmountAt || NaN).getTime()
  return cobro > Date.now() + MARGEN_DE_RELOJ_MS ? NaN : cobro
}

/** Qué parte del cupo del plan recibe una prueba, para toda la prueba. */
export const getTrialPlanShare = () => {
  const value = readEnvNumber('AI_TRIAL_PLAN_SHARE')
  return value !== null && value >= 0 && value <= 1 ? value : 0.15
}

const inicioDelPeriodo = period => {
  const [year, month] = String(period).split('-').map(Number)
  return Date.UTC(year, month - 1, 1)
}

const finDelPeriodo = period => {
  const [year, month] = String(period).split('-').map(Number)
  return Date.UTC(year, month, 1)
}

/**
 * Qué parte del cupo de este mes le corresponde a un comercio según lo que pagó.
 *
 * `fraction` multiplica el cupo del plan. `carry` dice que lo gastado el mes anterior
 * se descuenta de él: la prueba es una sola bolsa aunque cruce el día 1, y quien
 * todavía no tuvo el cobro de este mes sigue con lo que le quedó del anterior.
 *
 * `chargedAt` es el cobro que abrió el cupo (getLastChargeTime): con él se busca la
 * marca de lo gastado antes de ese cobro.
 */
export const getPeriodAllowance = (tenant, { period = getCurrentPeriod() } = {}) => {
  if (!isEnforcementEnabled()) {
    return { mode: PERIOD_ALLOWANCE.UNRESTRICTED, fraction: 1, carry: false }
  }

  if (isBillingExemptTenant(tenant)) {
    return { mode: PERIOD_ALLOWANCE.UNRESTRICTED, fraction: 1, carry: false }
  }

  const status = clean(tenant?.subscriptionStatus) || 'trialing'

  if (status === 'trialing') {
    return { mode: PERIOD_ALLOWANCE.TRIAL, fraction: getTrialPlanShare(), carry: true }
  }

  const cobro = getLastChargeTime(tenant)

  if (!Number.isFinite(cobro)) {
    // En mora sin ningún cobro: el primero falló.
    if (status === 'past_due') return { mode: PERIOD_ALLOWANCE.UNPAID, fraction: 0, carry: false }

    // Como la prueba: lo gastado el mes anterior se descuenta, así el día 1 no estrena
    // otra parte sin haber pagado.
    return { mode: PERIOD_ALLOWANCE.UNVERIFIED, fraction: getTrialPlanShare(), carry: true }
  }

  if (cobro >= inicioDelPeriodo(period)) {
    return { mode: PERIOD_ALLOWANCE.PAID, fraction: 1, carry: false, chargedAt: cobro }
  }

  if (cobro >= inicioDelPeriodo(getPreviousPeriod(period))) {
    return { mode: PERIOD_ALLOWANCE.CARRY, fraction: 1, carry: true, chargedAt: cobro }
  }

  return { mode: PERIOD_ALLOWANCE.UNPAID, fraction: 0, carry: false }
}

/**
 * ¿Hay un cobro verificado que pague este mes? Uno de este mes, o el del mes anterior
 * mientras sigue con lo que le quedó de ese cupo. No depende del control de suscripción:
 * es para contar ingresos, no para cortar la IA.
 */
export const isPeriodPaid = (tenant, { period = getCurrentPeriod() } = {}) => {
  const cobro = getLastChargeTime(tenant)
  return (
    Number.isFinite(cobro) &&
    cobro >= inicioDelPeriodo(getPreviousPeriod(period)) &&
    cobro < finDelPeriodo(period)
  )
}

/**
 * La bolsa de créditos de este mes con lo que le corresponde según lo que pagó.
 *
 * `allowance` es el del perfil del comercio: trae además lo que gastó el mes anterior
 * cuando hay que descontarlo. Con el cobro de este mes, ese número es negativo: lo que
 * los contadores del mes traen de antes del cobro, que no cuenta contra este cupo. Sin
 * `allowance`, la bolsa queda como está.
 */
export const applyPeriodAllowanceToCredits = (credits, allowance) => {
  if (!allowance) return credits

  return Math.max(
    0,
    Math.floor(credits * (allowance.fraction ?? 1)) - (Number(allowance.creditsUsedBefore) || 0),
  )
}

/** El tope en plata de este mes, con la misma regla que los créditos. */
export const applyPeriodAllowanceToUsdCap = (usdCap, allowance) => {
  if (!allowance || usdCap === UNLIMITED) return usdCap

  const disponible = usdCap * (allowance.fraction ?? 1) - (Number(allowance.usdSpentBefore) || 0)

  // Un tope en cero significaría sin límite: lo mínimo es un microdólar.
  return Math.max(
    MIN_TENANT_USD_CAP,
    Math.floor(disponible * MICRODOLARES_POR_DOLAR) / MICRODOLARES_POR_DOLAR,
  )
}

/** Lo gastado en un mes según su consumo: créditos, y plata cobrada más reservada. */
export const getMonthSpend = usage => ({
  credits: computeCreditsUsed(metric => Number(usage?.counters?.[metric] || 0)),
  usd: Number(usage?.estimatedCostUsd || 0) + Number(usage?.reservedCostUsd || 0),
})

// Lo gastado ese mes antes del cobro que abrió el cupo de ahora, según la marca que dejó
// el cobro (markAiRenewal). La marca de otro cobro no sirve: sin la de este, cero.
const gastoAntesDelCobro = (usage, chargedAt) =>
  new Date(usage?.renewal?.chargedAt || NaN).getTime() === chargedAt
    ? { credits: Number(usage.renewal.credits) || 0, usd: Number(usage.renewal.usd) || 0 }
    : { credits: 0, usd: 0 }

/**
 * La regla del cupo del mes (getPeriodAllowance) con lo que hay que descontarle o
 * devolverle, a partir del consumo de este mes (`current`) y del anterior (`previous`).
 *
 * Es la misma cuenta para el medidor y para el reporte del dueño de la plataforma: si
 * cada uno la hiciera por su lado, el reporte mostraría un tope y el corte llegaría en
 * otro.
 */
export const settlePeriodAllowance = (regla, { current = null, previous = null } = {}) => {
  // Cobró este mes: lo que gastó antes del cobro salió del cupo anterior. Va negativo
  // porque los contadores del mes ya lo traen y este cupo no lo tiene que pagar.
  if (regla.mode === PERIOD_ALLOWANCE.PAID) {
    const antes = gastoAntesDelCobro(current, regla.chargedAt)
    return { ...regla, creditsUsedBefore: -antes.credits, usdSpentBefore: -antes.usd }
  }

  if (!regla.carry) return { ...regla, creditsUsedBefore: 0, usdSpentBefore: 0 }

  // Sigue con el cupo del mes anterior: se descuenta lo que gastó de él, o sea lo de ese
  // mes desde el cobro. La prueba no tiene cobro: cuenta el mes entero.
  const gastado = getMonthSpend(previous)
  const antes =
    regla.mode === PERIOD_ALLOWANCE.CARRY
      ? gastoAntesDelCobro(previous, regla.chargedAt)
      : { credits: 0, usd: 0 }

  return {
    ...regla,
    creditsUsedBefore: Math.max(0, gastado.credits - antes.credits),
    usdSpentBefore: Math.max(0, gastado.usd - antes.usd),
  }
}

/**
 * Lo que los contadores de este mes traen de antes del cobro, cuando el cobro fue este
 * mes. Los paneles lo restan de lo usado y del tope: muestran este cupo solo, no los dos
 * sumados.
 */
export const getPreChargeSpend = allowance => ({
  credits: Math.max(0, -(Number(allowance?.creditsUsedBefore) || 0)),
  usd: Math.max(0, -(Number(allowance?.usdSpentBefore) || 0)),
})

// ─── Costo ───────────────────────────────────────────────
//
// ACÁ NO HAY PRECIOS, Y ES A PROPÓSITO.
//
// Este archivo define lo que el comercio RECIBE: planes, topes, cuotas. Cuánto
// le cuesta a Henkart servirlo es otra pregunta y vive en services/ai/
// aiModelPricing.js, que es el catálogo: una entrada por modelo, con vigencia,
// y desde ahora también el precio por imagen — que estaba suelto acá.
//
// Dos archivos que saben precios es exactamente la forma en que vuelve el
// problema que el catálogo vino a resolver: el que sobra se usa por accidente
// y nadie nota que los números no coinciden.

// ─── Precio de plan ──────────────────────────────────────
//
// UN SOLO LUGAR, Y EN PESOS.
//
// Antes el precio vivía en cuatro: acá, en SubscriptionPage, en
// SubscriptionManagementPage y en CheckoutPage, cada uno con su propia copia del
// tipo de cambio. El del panel decía 26,14 USD — el resultado de dividir 40.000
// pesos por el dólar del 24/08/2026, congelado. Cuatro copias de un número que
// cambia es una garantía de que en algún momento muestran cosas distintas, y no
// hay forma de saber cuál es la buena.
//
// Y no hay precio en dólares. Henkart cobra en pesos, a través de una cuenta de
// Mercado Pago argentina —que además solo admite ARS en una suscripción—, así
// que el dólar nunca fue el precio: era una traducción para mostrar. Guardar la
// traducción y no el hecho es lo que hacía que el margen se corriera solo.
//
// El dueño lo cambia desde el panel y vale en todos lados. La precedencia es:
// override del panel → variable de entorno → default de acá.

/**
 * Precio mensual por plan, en PESOS. Sin default: el motivo está adentro.
 *
 * El docblock que estaba acá seguía documentando los 40.000 del starter y los
 * 151.470 del pro cuando el objeto de abajo ya no traía ninguno de los dos.
 */
const DEFAULT_PLAN_PRICE_ARS = Object.freeze({
  // Ninguno tiene precio por defecto, a propósito.
  //
  // Tenían 40.000 y 151.470 escritos acá. Un número puesto en el código meses
  // atrás y que después alguien cobra de verdad es exactamente lo que este
  // trabajo vino a sacar: el precio es una decisión del dueño y su lugar es el
  // panel, donde queda con autor, fecha y motivo.
  //
  // `null` significa "no configurado", y un plan sin precio NO SE VENDE:
  // buildMercadoPagoSubscriptionData lo rechaza y la pantalla de planes no
  // ofrece contratarlo. Es preferible que un plan no se pueda contratar a que
  // se cobre un número que nadie eligió.
  starter: null,
  pro: null,
})

/** El ajuste de plataforma que le corresponde a cada plan, si existe. */
const PLAN_PRICE_SETTING = Object.freeze({
  starter: PLATFORM_AI_SETTINGS.PLAN_PRICE_STARTER,
  pro: PLATFORM_AI_SETTINGS.PLAN_PRICE_PRO,
})

/**
 * Precio mensual del plan, en pesos. `null` significa precio a medida (no hay
 * un número fijo que asumir) — distinguirlo de 0 importa para cualquier cálculo
 * de margen que use este valor.
 *
 * Se puede sobrescribir sin tocar código, en este orden:
 *   1. El panel de plataforma (queda con autor, fecha y motivo).
 *   2. PLAN_PRICE_ARS_STARTER=45000
 */
export const getPlanMonthlyPriceArs = plan => {
  const normalizedPlan = normalizePlan(plan)

  const setting = PLAN_PRICE_SETTING[normalizedPlan]
  if (setting) {
    const override = getPlatformAiOverride(setting)
    if (override !== null && Number.isFinite(override) && override >= 0) {
      return Math.round(override)
    }
  }

  const envPrice = readEnvNumber(`PLAN_PRICE_ARS_${normalizedPlan.toUpperCase()}`)
  if (envPrice !== null) return Math.round(envPrice)

  return DEFAULT_PLAN_PRICE_ARS[normalizedPlan]
}

/**
 * Los campos del comercio que necesita getContractedPlanPriceArs, para el .select()
 * de quien lo cargue. Uno que faltara no rompe nada a la vista: el precio cae al
 * del catálogo y la pantalla muestra otro cupo que el que aplica el medidor.
 */
export const CONTRACTED_PRICE_FIELDS = [
  'plan',
  'integrations.subscriptionMercadoPago.amountArs',
  'integrations.subscriptionMercadoPago.lastPaymentAmountArs',
  'integrations.subscriptionMercadoPago.pendingPlan',
  // Para reconocer a la cuenta de Henkart (isPlatformAccount), que no tiene cuota.
  'domains.hostname',
  'domains.status',
].join(' ')

const importePositivo = value => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

/**
 * Lo que paga de verdad un comercio por su plan, en pesos por mes. Null si no se
 * sabe y el plan tampoco tiene precio de catálogo.
 *
 * El cupo de IA sale de acá, así que tiene que ser lo que paga ESTE período:
 *
 * - Con un cobro y una cuota, LO MENOR DE LOS DOS. La cuota es lo que se va a
 *   cobrar; el cobro, lo que ya se cobró. Una cuota más alta todavía no se pagó:
 *   sale de una subida de plan, que no cobra la diferencia, o de un precio nuevo
 *   aplicado a los suscriptos. Con la cuota, el cupo crecía antes de que entrara
 *   la plata. Medido el 09/12/2026: un comercio pagó ARS 15, se le aplicó la cuota
 *   de 50.000, y su cupo de IA pasó a ser el de 50.000 un mes antes de pagarla. Y
 *   con una subida se podía usar Pro todo el mes pagando Starter, repetido cada mes
 *   subiendo después de cada cobro y bajando antes del siguiente. Una cuota más
 *   baja rige en el momento: dar menos de lo pagado no pierde plata.
 * - Con una baja programada, el último cobro. La baja ya bajó la cuota del próximo
 *   cobro, pero el plan sigue siendo el que pagó hasta que llegue la renovación:
 *   con la cuota, un comercio que pagó Pro recibía el resto del mes un cupo de Pro
 *   calculado con el precio de Starter.
 * - Sin cobro todavía, la cuota; sin ninguno de los dos, el precio de catálogo.
 * - La cuenta de Henkart, el catálogo siempre: es quien cobra, no paga una cuota, así que
 *   lo que figure en su suscripción es una prueba. Medido el 20/12/2026: se suscribió de
 *   prueba a ARS 15 y su tope de IA pasó a ser de USD 0,002 al mes, con el freno
 *   cortándole la IA a la plataforma. Las de AI_BILLING_EXEMPT_TENANT_IDS no: ahí la
 *   cuota la decide quien las exime.
 */
export const getContractedPlanPriceArs = tenant => {
  const subscription = tenant?.integrations?.subscriptionMercadoPago || {}
  const cuota = importePositivo(subscription.amountArs)
  const ultimoCobro = importePositivo(subscription.lastPaymentAmountArs)
  const catalogo = getPlanMonthlyPriceArs(tenant?.plan)

  if (isPlatformAccount(tenant)) return catalogo

  if (AI_PLANS.includes(subscription.pendingPlan)) return ultimoCobro ?? catalogo

  if (cuota !== null && ultimoCobro !== null) return Math.min(cuota, ultimoCobro)

  return cuota ?? ultimoCobro ?? catalogo
}

/**
 * De dónde sale el precio vigente. Solo para mostrarlo: quien mira un precio en
 * el panel tiene que poder distinguir el que alguien decidió del que quedó por
 * defecto.
 */
export const getPlanPriceSource = plan => {
  const normalizedPlan = normalizePlan(plan)

  const setting = PLAN_PRICE_SETTING[normalizedPlan]
  if (setting) {
    const override = getPlatformAiOverride(setting)
    if (override !== null && Number.isFinite(override)) return 'panel'
  }

  if (readEnvNumber(`PLAN_PRICE_ARS_${normalizedPlan.toUpperCase()}`) !== null) {
    return 'env'
  }

  // Distinguir "no configurado" de "por defecto" importa: el primero es un plan
  // que todavía no se puede vender y hay que decirlo, el segundo sería un precio
  // que alguien tiene que revisar. Desde que ningún plan del catálogo trae
  // default, hoy siempre da 'unset' — la rama queda porque es la que avisaría si
  // alguien vuelve a escribir un precio en el código.
  return DEFAULT_PLAN_PRICE_ARS[normalizedPlan] === null ? 'unset' : 'default'
}

/**
 * El catálogo completo, que es lo que consume el panel para dejar de tener los
 * precios escritos a mano.
 */
export const getPlanCatalog = () =>
  AI_PLANS.map(plan => ({
    plan,
    monthlyPriceArs: getPlanMonthlyPriceArs(plan),
    currency: 'ARS',
    source: getPlanPriceSource(plan),
    // Las cuotas viajan con el precio porque son parte de lo que se compra.
    // El checkout las tenía escritas a mano —"300 análisis de imágenes/mes" y
    // compañía—, duplicando la política del backend. Ahora cada cifra se deriva
    // del precio vigente del plan y de la bolsa económica calculada arriba.
    //
    // La bolsa va adentro de `limits` porque es la cuota que se compra: quien arma los
    // planes para mostrarlos pasa ese objeto entero, y así no se pierde en el camino.
    limits: {
      ...getPlanLimits(plan),
      credits: getPlanCredits(plan),
      creditCosts: AI_CREDIT_COSTS,
    },
  }))

// ─── Costos operativos de Henkart (Bloque 8.10) ────────────
//
// ESTOS SÍ ESTÁN EN DÓLARES, Y NO ES UNA INCOHERENCIA.
//
// Henkart cobra en pesos y le paga a Google, Replicate, SendGrid y Meta en
// dólares. El precio de un plan es una decisión y se toma en pesos; un costo es
// un hecho y llega en la moneda en que lo facturan. Convertir el precio a
// dólares para "emparejar" es lo que hacía que el margen se corriera solo
// cuando se movía el cambio.
//
// El único lugar donde el cruce es inevitable es el reporte de margen, que
// resta costos de ingresos. Ese reporte trabaja en pesos —la moneda del
// negocio— y para eso convierte los COSTOS, con el tipo de cambio de acá abajo.
//

/**
 * Pesos por dólar, para expresar en pesos los costos que llegan en dólares.
 *
 * NO es un precio ni interviene en ninguno: los planes se cotizan en pesos y
 * nada los convierte. Sirve solo para que el reporte de margen pueda restar
 * costos a ingresos sin mezclar unidades.
 *
 * Si está viejo, el margen se ve mejor o peor de lo que es. Por eso vale
 * mantenerlo, y por eso el reporte informa con qué valor se calculó.
 */
export const getUsdToArsRate = () => {
  // El panel primero, igual que los precios de planes: cuando el dólar se
  // mueve, corregirlo no puede depender de un deploy. El default de 1530 queda
  // como último recurso y no como el valor normal de operación.
  const override = getPlatformAiOverride(PLATFORM_AI_SETTINGS.USD_ARS_RATE)
  if (override !== null && Number.isFinite(override) && override > 0) {
    return Math.max(1, override)
  }

  const envRate = readEnvNumber('USD_ARS_RATE')
  return envRate !== null && envRate > 0 ? envRate : 1530
}

/**
 * Cotización de USD a ARS con procedencia y fecha verificables.
 *
 * `asOf` permite reconstruir qué override del panel estaba vigente al cierre
 * del período informado. Las variables de entorno no tienen historial; cuando
 * son la fuente, la respuesta lo declara expresamente y no presenta el dato
 * como una cotización histórica demostrada.
 *
 * La tasa sigue siendo pesos argentinos por un dólar estadounidense.
 */
export const getUsdToArsQuote = async ({ asOf = new Date() } = {}) => {
  const cutoff = asOf instanceof Date ? asOf : new Date(asOf)
  if (Number.isNaN(cutoff.getTime())) {
    throw new TypeError('getUsdToArsQuote requiere una fecha válida')
  }

  // El historial puede no estar disponible durante una caída de Mongo. En
  // ese caso no se rompe el reporte: se conserva la mejor tasa operativa
  // disponible, pero se etiqueta como no verificada históricamente.
  let setting = null
  try {
    setting = await getPlatformAiSettingAt(PLATFORM_AI_SETTINGS.USD_ARS_RATE, cutoff)
  } catch {
    const cachedOverride = getPlatformAiOverride(PLATFORM_AI_SETTINGS.USD_ARS_RATE)
    if (cachedOverride !== null && Number.isFinite(cachedOverride) && cachedOverride > 0) {
      return {
        rate: cachedOverride,
        baseCurrency: 'USD',
        quoteCurrency: 'ARS',
        source: 'platform_setting_cache',
        sourceUrl: null,
        rateType: 'cached_manual',
        capturedAt: null,
        changedBy: null,
        reason: 'El historial no está disponible; se utiliza el override en caché.',
        historical: false,
        verified: false,
      }
    }
  }

  const configuredRate = Number(setting?.value)

  if (setting && setting.value !== null && Number.isFinite(configuredRate) && configuredRate > 0) {
    return {
      rate: configuredRate,
      baseCurrency: 'USD',
      quoteCurrency: 'ARS',
      source: 'platform_setting',
      sourceUrl: null,
      rateType: 'manual',
      capturedAt: setting.createdAt,
      changedBy: setting.changedByEmail,
      reason: setting.reason,
      // El panel deja trazabilidad del valor y de quién lo cambió, pero
      // una cotización manual no queda verificada contra una fuente oficial.
      historical: true,
      verified: false,
    }
  }

  const envRate = readEnvNumber('USD_ARS_RATE')
  if (envRate !== null && envRate > 0) {
    return {
      rate: Math.max(1, envRate),
      baseCurrency: 'USD',
      quoteCurrency: 'ARS',
      source: 'environment',
      sourceUrl: null,
      rateType: 'configured_unversioned',
      capturedAt: null,
      changedBy: null,
      reason: null,
      historical: false,
      verified: false,
    }
  }

  // Sin override manual ni variable heredada, se utiliza la cotización
  // oficial de referencia A 3500 publicada por el BCRA (código REF).
  try {
    const bcraQuote = await getBcraUsdArsQuote({ asOf: cutoff })
    if (bcraQuote?.rate > 0) return bcraQuote
  } catch (error) {
    // La API externa no debe dejar sin informe al administrador. Se conserva
    // el fallback legado, pero la respuesta queda explícitamente no verificada.
    logger.warn('[AI FX] No se pudo obtener la cotización del BCRA', {
      asOf: cutoff.toISOString(),
      error: error.message,
    })
  }

  return {
    rate: 1530,
    baseCurrency: 'USD',
    quoteCurrency: 'ARS',
    source: 'legacy_fallback',
    sourceUrl: null,
    rateType: 'fallback',
    capturedAt: null,
    changedBy: null,
    reason: 'No existe override, USD_ARS_RATE ni snapshot disponible del BCRA; se usa el fallback legado.',
    historical: false,
    verified: false,
  }
}
//
// A diferencia de la primera versión de esto (que quedaba en 0 porque no
// había números reales a mano), estos defaults salen de una búsqueda de
// precios públicos de los proveedores que Henkart ya usa (Render, MongoDB
// Atlas, Cloudinary, SendGrid, Meta WhatsApp) — NO son la factura real de
// Henkart, que puede diferir por el plan/tier contratado, volumen o
// descuentos. Es una estimación razonable y documentada, sobrescribible por
// variable de entorno en cuanto haya una factura real para comparar.
//
// Estos números son de INFRAESTRUCTURA —servidores, base, CDN— y no tienen
// nada que ver con lo que cobran los proveedores de IA. Eso vive en
// aiModelPricing.js y no se mezcla acá: son dos facturas distintas, con
// proveedores distintos, que cambian por motivos distintos.

// Render Standard (backend con workers en background, no puede dormir como
// el free/starter tier): ~$25/mes. + MongoDB Atlas M10 dedicado: ~$57/mes
// por nodo listado — un replica set de producción real son 3 nodos, así que
// la factura real de Atlas puede ser bastante mayor a este número; se deja
// el precio de un solo nodo (el dato público más citado) en vez de estimar
// un multiplicador que no se puede confirmar sin la factura real.
// Total infra: 25 + 57 = 82.
export const getPlatformMonthlyInfraCostUsd = () =>
  Math.max(0, readEnvNumber('PLATFORM_INFRA_MONTHLY_COST_USD') ?? 82)

// Cloudinary Plus (storage/transformaciones de imágenes de producto de
// todos los comercios, plan mensual sin compromiso anual): $89/mes.
export const getPlatformMonthlyStorageCostUsd = () =>
  Math.max(0, readEnvNumber('PLATFORM_STORAGE_MONTHLY_COST_USD') ?? 89)

// Si alguno de los dos fijos viene de Render. Sin esto, la pantalla no puede
// distinguir «lo cargaste en Render» de «son tarifas públicas que nadie revisó».
export const isPlatformFixedCostFromEnv = () =>
  readEnvNumber('PLATFORM_INFRA_MONTHLY_COST_USD') !== null ||
  readEnvNumber('PLATFORM_STORAGE_MONTHLY_COST_USD') !== null

/**
 * A diferencia de infra/storage (costos fijos de la plataforma, no
 * atribuibles a un comercio puntual sin inventar un criterio de reparto), el
 * correo sí tiene volumen real y medible por comercio: cada envío se cuenta en
 * AiUsage.emailSends (emailService.js) — ver platformMarginService.js.
 * Acá solo la tarifa por envío.
 *
 * WhatsApp no tiene tarifa acá: cada comercio conecta su propia cuenta de Meta
 * (channels.whatsapp.accessToken del asistente) y Meta le cobra a él, no a Henkart.
 */

// SendGrid Essentials: $19.95/mes por 50.000 emails incluidos →
// 19.95 / 50000 ≈ $0.0004 por envío (costo promedio dentro del plan, no la
// tarifa de excedente que solo aplica pasado ese volumen).
export const getEmailCostPerSendUsd = () =>
  Math.max(0, readEnvNumber('EMAIL_COST_USD_PER_SEND') ?? 0.0004)

// Correos de marketing por comercio y por mes (recuperación de carrito,
// reactivación, promociones de la lista de deseos). Es el único correo con tope:
// el transaccional (compras, verificación, contraseña) sale siempre, porque
// cortarlo rompe la tienda. 1.000 envíos son USD 0,40 a la tarifa de arriba.
// 0 apaga el correo de marketing; vacío o inválido usa el valor por defecto.
export const getMarketingEmailMonthlyCap = () =>
  Math.floor(readEnvNumber('MARKETING_EMAIL_MONTHLY_CAP') ?? 1000)

/**
 * Tope global de tokens de la plataforma para el mes, contra la key propia.
 * Es el disyuntor: aunque la suma de las cuotas por tenant se dispare (por
 * un plan mal cargado, un bug o un tope puesto en ilimitado), la factura tiene un
 * techo duro que no depende de que ninguna otra cuenta esté bien puesta.
 *
 * 0 = sin disyuntor (no recomendado en producción).
 */
/**
 * Lo comprometido por planes, tal como lo sumó la última pasada.
 *
 * El freno se pregunta en cada operación y esa suma recorre todos los comercios, así
 * que se calcula aparte y se lee de memoria: ver refreshPlatformCommitment.
 */
let commitmentSnapshot = null

export const setPlatformCommitmentSnapshot = snapshot => {
  commitmentSnapshot = snapshot || null
}

const getBrakeMargin = () => Math.max(1, readEnvNumber('AI_BRAKE_MARGIN') ?? 1.25)

/**
 * EL FRENO AUTOMÁTICO TIENE UN PISO.
 *
 * Lo comprometido por planes se achica a centavos cuando hay pocos comercios o planes
 * baratos: con un solo comercio de 47 créditos, el freno quedaba en USD 0,12 para el mes.
 * Con eso, un par de análisis de la cuenta de Henkart y lo que estaba retenido por las
 * operaciones en vuelo alcanzaban para cortarle la IA a TODOS, también al comercio que
 * tenía casi toda su bolsa sin usar (el freno corta antes que el cupo de cada uno).
 *
 * El piso es lo máximo que la plataforma acepta perder por encima de lo vendido mientras
 * es chica. Con muchos comercios lo comprometido lo supera y deja de importar. El máximo
 * del panel sigue mandando por encima del piso: si alguien lo puso más bajo, lo quiso.
 *
 * AI_BRAKE_FLOOR_USD lo mueve (USD 10 por defecto); en 0 no hay piso. El de tokens sale del
 * mismo número, con la misma conversión que la bolsa de créditos.
 */
const DEFAULT_BRAKE_FLOOR_USD = 10

const getBrakeFloor = field => {
  const usd = readEnvNumber('AI_BRAKE_FLOOR_USD') ?? DEFAULT_BRAKE_FLOOR_USD
  return field === 'tokens' ? (usd / USD_PER_CREDIT) * TOKENS_PER_MESSAGE : usd
}

/** Lo comprometido más el margen, nunca debajo del piso. Cero si no hay nada comprometido. */
const automaticBrake = field => {
  const comprometido = Number(commitmentSnapshot?.[field]) || 0
  if (comprometido <= 0) return 0

  return Math.max(comprometido * getBrakeMargin(), getBrakeFloor(field))
}

/**
 * EL FRENO SE CALCULA SOLO.
 *
 * Un número fijo no escala: con 111 comercios, 200 millones de tokens cortaban a todos
 * con un 5% de uso, y subirlo dependía de que alguien se acordara con cada venta. Ahora
 * es lo comprometido por planes más un margen, para que un comercio nuevo no quede
 * afuera hasta la próxima pasada.
 *
 * El valor del panel es un máximo y solo puede bajarlo. La variable de entorno queda
 * como respaldo para cuando la suma no se pudo hacer: sin esto, el freno viejo de
 * Render seguiría cortando aunque el automático haya subido.
 *
 * Sin comercios no hay nada comprometido, y el automático daría cero, que para un freno
 * significa sin límite: en ese caso se sigue con el valor manual.
 */
const resolveBrake = (field, override, fallback) => {
  const automatico = automaticBrake(field)

  if (automatico <= 0) return override ?? fallback

  return override !== null ? Math.min(override, automatico) : automatico
}

/**
 * El máximo a mano, o null si no hay.
 *
 * Cero no es un máximo. UNLIMITED vale 0, así que un override en cero ganaba el mínimo
 * contra el automático y dejaba a la plataforma sin ningún freno, justo lo contrario de
 * lo que parece. El panel ya no lo acepta, y esto cubre las filas que quedaron guardadas.
 * Para apagar la IA está isPlatformAiDisabled.
 */
const readManualBrake = value => (Number.isFinite(value) && value > 0 ? value : null)

/** El interruptor general. Corta aparte de los frenos, y también con clave propia. */
export const isPlatformAiDisabled = () =>
  Number(getPlatformAiOverride(PLATFORM_AI_SETTINGS.AI_DISABLED)) > 0

export const getPlatformMonthlyTokenBudget = () => {
  // El override del panel gana sobre la variable de entorno. La variable no
  // deja de ser la configuración base —es lo que vale mientras nadie tocó
  // nada— pero cambiarla exige reiniciar el servicio, y el momento en que este
  // número importa de verdad es cuando el disyuntor ya cortó y hay que moverlo
  // sin esperar un deploy.
  //
  // Para que esto no se vuelva un misterio, la pantalla muestra las dos cosas:
  // el valor vigente y de dónde salió.
  const override = getPlatformAiOverride(PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET)
  const budget = readEnvNumber('AI_PLATFORM_MONTHLY_TOKEN_BUDGET')

  return Math.floor(
    resolveBrake(
      'tokens',
      readManualBrake(override),
      budget ?? DEFAULT_PLATFORM_MONTHLY_TOKEN_BUDGET,
    ),
  )
}

/**
 * Techo de GASTO del mes, en dólares.
 *
 * Es el control que mide lo que Henkart realmente paga. El de tokens mide
 * volumen, y los dos hacen falta porque no son lo mismo: entre gemini-3.6-flash
 * (0,75/3,75 por millón) y gemini-3.1-flash-lite (0,25/1,50) hay 5x, así que el
 * mismo tope de tokens puede costar veinte dólares o cien según qué modelo esté
 * respondiendo. Y quién responde lo decide la cadena de respaldo cuando el
 * modelo pedido está saturado, no una configuración.
 *
 * POR QUÉ EL DE TOKENS NO PASA A SER DECORATIVO
 *
 * El número en dólares es un ESTIMADO: sale de multiplicar tokens por el
 * catálogo de precios, y un modelo que no está en el catálogo se cobra con la
 * tarifa de respaldo (1,50/9,00), elegida a propósito cara porque subestimar
 * llega en la factura. Un modelo nuevo puede inflar ese número o —si el
 * catálogo quedó viejo hacia el otro lado— achicarlo. El tope de tokens sigue
 * siendo la red: no depende de ningún precio.
 *
 * Sin variable ni compromiso automático se usa un techo de seguridad finito
 * (USD 1.000). No se deja la key compartida sin disyuntor por un ENV olvidado.
 *
 * A diferencia del de tokens, NO se redondea a entero: un techo de 99,50 es
 * perfectamente razonable.
 */
export const getPlatformMonthlyUsdBudget = () => {
  const override = getPlatformAiOverride(PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET)
  const budget = readEnvNumber('AI_PLATFORM_MONTHLY_USD_BUDGET')

  return resolveBrake(
    'usd',
    readManualBrake(override),
    budget ?? DEFAULT_PLATFORM_MONTHLY_USD_BUDGET,
  )
}

/**
 * Cuánto se compromete por adelantado para una operación de esta métrica.
 *
 * POR QUÉ HACE FALTA ESTIMAR
 *
 * El costo real se conoce DESPUÉS de la respuesta, cuando el proveedor
 * devuelve cuántos tokens gastó. Entre la comprobación del techo y ese momento
 * hay una ventana, y con cien requests simultáneos los cien pasan la
 * comprobación y los cien gastan. Un techo que se comprueba y no se reserva no
 * es un techo: es una sugerencia.
 *
 * Reservando primero, el que no entra no entra — y la diferencia entre lo
 * reservado y lo real se devuelve apenas se sabe.
 *
 * LOS NÚMEROS, Y POR QUÉ ESTÁN ALTOS
 *
 * Se estima por ARRIBA, igual que la tarifa de respaldo del catálogo de
 * precios. Los dos errores no cuestan lo mismo: estimar de más deniega alguna
 * operación cerca del techo y se devuelve en segundos; estimar de menos deja
 * pasar la concurrencia que esto vino a frenar, y eso llega en la factura.
 *
 * Las referencias salen de corridas reales medidas:
 *   - una extracción de mercado gastó entre 1.980 y 3.700 tokens con
 *     gemini-3.1-flash-lite (0,25/1,50 por millón) → menos de un milésimo de
 *     dólar; se reserva un centavo
 *   - un análisis de visión mueve decenas de miles de tokens → cinco centavos
 *   - una edición de imagen tiene tarifa plana conocida y no se estima: se
 *     cobra el número exacto al reservar (getUpfrontCostUsd)
 */
const ESTIMATED_COST_USD = Object.freeze({
  [AI_METRICS.AGENT_MESSAGES]: 0.01,
  [AI_METRICS.AGENT_TOKENS]: 0.01,
  // Baseline conservador medido: ~USD 0,0195 de Gemini + 4 créditos
  // Tavily (USD 0,032 a PAYG) = USD 0,0515. Se redondea hacia arriba.
  // No reemplaza límites máximos de tokens/créditos; esos deben mantenerse
  // acotados en las fuentes y el exceso se registra como gasto real.
  [AI_METRICS.MARKET_ANALYSES]: 0.06,
  [AI_METRICS.MARKET_TOKENS]: 0.01,
  [AI_METRICS.VISION]: 0.05,
})

export const getEstimatedCostUsd = metric => {
  const override = readEnvNumber(`AI_ESTIMATED_COST_USD_${String(metric || '').toUpperCase()}`)
  if (override !== null) return override

  return ESTIMATED_COST_USD[metric] ?? 0.01
}

/**
 * ¿Se terminó lo que incluye el plan este mes?
 *
 * Una sola definición para dos decisiones: pasar a la clave del comercio, si la
 * conectó, y avisarle en el panel que puede conectarla. Si fueran dos, el panel
 * podría ofrecer una salida que el medidor todavía no toma.
 *
 * Se mide contra un análisis de visión, lo más caro que la clave del comercio
 * puede pagar, en créditos y en dólares. En dólares no alcanza con haber llegado
 * al tope: la reserva rechaza en cuanto lo que queda no cubre la operación, y con
 * `gastado >= tope` un comercio al que le quedaban centavos quedaba bloqueado
 * hasta fin de mes, con su clave lista para usar.
 */
export const isIncludedPlanExhausted = ({ creditsRemaining, usdCap, usdSpent }) =>
  creditsRemaining < getCreditCost(AI_METRICS.VISION) ||
  (usdCap !== UNLIMITED && usdCap - usdSpent < getEstimatedCostUsd(AI_METRICS.VISION))

// Cuando hay automático, el panel solo figura si es el que está mandando.
const brakeSource = (field, override) => {
  const automatico = automaticBrake(field)
  const manual = readManualBrake(override)

  if (automatico <= 0) return null
  return manual !== null && manual < automatico ? 'panel' : 'auto'
}

/** De dónde sale el techo en dólares. Solo para mostrarlo, no para decidir. */
export const getPlatformUsdBudgetSource = () => {
  const override = getPlatformAiOverride(PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET)
  const calculado = brakeSource('usd', override)

  if (calculado) return calculado
  if (readManualBrake(override) !== null) return 'panel'
  return readEnvNumber('AI_PLATFORM_MONTHLY_USD_BUDGET') === null ? 'default' : 'env'
}

/** De dónde sale el techo vigente. Solo para mostrarlo, no para decidir. */
export const getPlatformBudgetSource = () => {
  const override = getPlatformAiOverride(PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET)
  const calculado = brakeSource('tokens', override)

  if (calculado) return calculado
  if (readManualBrake(override) !== null) return 'panel'
  return readEnvNumber('AI_PLATFORM_MONTHLY_TOKEN_BUDGET') === null ? 'default' : 'env'
}

/**
 * Cuántos caracteres del mensaje entrante llegan al modelo.
 *
 * La salida de una llamada está acotada en varios lugares —8192 tokens como
 * techo duro en aiAgentLLMService— y el prompt de sistema tiene su propio
 * límite. La ENTRADA que manda el cliente no tenía ninguno: el body admite
 * 1 MB en producción, o sea unos 250.000 tokens en un solo mensaje. A tarifa de
 * entrada eso son ~USD 0,19 por mensaje, y le vacía la cuota mensual a un
 * comercio free en seis.
 *
 * Se recorta en vez de rechazar: el visitante escribió algo y merece una
 * respuesta aunque haya pegado media página. Rechazar convertiría un tope de
 * costo en una falla visible para alguien que no hizo nada malo.
 *
 * 2.000 caracteres es holgado para un mensaje de chat — nadie legítimo se
 * acerca — así que el tope es invisible en el uso real.
 */
/** Los máximos cargados a mano, para mostrarlos al editarlos. Null = sin máximo. */
export const getPlatformBrakeOverrides = () => {
  const leer = setting => readManualBrake(getPlatformAiOverride(setting))

  return {
    tokens: leer(PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET),
    usd: leer(PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET),
  }
}

export const getMaxInboundMessageChars = () =>
  Math.min(Math.max(readEnvNumber('AI_AGENT_MAX_INBOUND_CHARS') ?? 2000, 200), 20000)

/**
 * Tokens que consume un análisis de visión.
 *
 * MEDICIÓN (agosto 2026, gemini-3.6-flash): ~3.900 tokens de entrada más la
 * imagen contra ~1.000 de salida. Se usa solo para convertir el techo del
 * presupuesto —que está en tokens— a la unidad en que se mide visión, que son
 * análisis. No interviene en ningún costo: el costo de visión se calcula con
 * el usageMetadata real que devuelve Gemini.
 *
 * El promedio se va a mover cuando cambie el prompt. Desde que existe el
 * ledger ese número se puede MEDIR en vez de estimar: el promedio de
 * totalTokens de las filas de visión del período lo dice. Cuando el panel de
 * costos exista, conviene contrastarlo y ajustar por entorno.
 */
const getVisionTokensPerCall = () => Math.max(1, readEnvNumber('AI_VISION_TOKENS_PER_CALL') ?? 4900)

/**
 * Techo por tenant sobre la key COMPARTIDA de la plataforma.
 *
 * "Ilimitado" es una entitlement coherente cuando el comercio paga su propio
 * consumo (BYOK), y una contradicción cuando corre sobre la key de todos: un
 * único tenant con el tope en ilimitado y sin key propia podía consumir el
 * presupuesto mensual entero y hacer saltar el disyuntor, que corta para TODOS los que
 * comparten esa key. El tenant grande no pierde nada y los chicos se quedan
 * sin asistente.
 *
 * La regla es una sola y sale de un número que ya existe: nadie sobre la key
 * compartida puede pasarse de una fracción del presupuesto de la plataforma.
 * Con el disyuntor apagado no hay fracción que calcular y no se aplica.
 *
 * Solo toca las métricas que traducen a dinero contra el presupuesto de la
 * plataforma: los tokens, y visión, que se mide en unidades pero gasta tokens
 * igual. Aplica únicamente donde el plan dice "ilimitado", algo que solo pasa
 * forzándolo por entorno: los dos planes que se venden tienen topes finitos, y a
 * esos los gobierna getTenantPlanFraction.
 *
 * Lo que queda deliberadamente afuera: las ediciones de imagen se pagan por
 * imagen a otro proveedor y no consumen tokens, así que derivarles un techo de
 * un presupuesto medido en tokens no significaría nada. Su freno son las
 * cuotas por plan.
 */
// ─── LO QUE DEJA UN PLAN ─────────────────────────────────────────────────────
//
// El tope en dólares de un comercio era un número fijo: dos veces su presupuesto. No
// miraba el precio del plan, el dólar ni los impuestos. Si el peso se devaluaba, si el
// plan bajaba de precio o si Google facturaba con IVA, el tope podía quedar por encima
// de lo que el comercio deja, y Henkart perdía plata con cada comercio que lo usara entero.
//
// Ahora el tope sale de lo que el plan deja de verdad. Los supuestos son conservadores
// a propósito y se mueven por entorno cuando haya números reales:
//
//   PLAN_PRICE_TAX_RATE           0,21  el precio del plan incluye IVA
//   SUBSCRIPTION_PAYMENT_FEE_RATE 0,08  comisión de Mercado Pago sobre el cobro
//   AI_PROVIDER_TAX_RATE          0,21  impuestos sobre la factura de Google
//   AI_INCLUDED_REVENUE_SHARE     0,65  objetivo de beneficios variables; nunca más de 0,70

const leerProporcion = (name, fallback) => {
  const value = readEnvNumber(name)
  return value !== null && value <= 1 ? value : fallback
}

/**
 * Los supuestos del neto que el dueño puede cargar en el panel (ver
 * PLATFORM_AI_SETTINGS.PLAN_PRICE_TAX_RATE). Cada uno: el del panel, si no la variable
 * de entorno, y si no el valor por defecto.
 */
export const REVENUE_ASSUMPTIONS = Object.freeze([
  {
    key: 'salesTaxRate',
    setting: PLATFORM_AI_SETTINGS.PLAN_PRICE_TAX_RATE,
    env: 'PLAN_PRICE_TAX_RATE',
    fallback: 0.21,
  },
  {
    key: 'paymentFeeRate',
    setting: PLATFORM_AI_SETTINGS.SUBSCRIPTION_PAYMENT_FEE_RATE,
    env: 'SUBSCRIPTION_PAYMENT_FEE_RATE',
    fallback: 0.08,
  },
  {
    key: 'providerTaxRate',
    setting: PLATFORM_AI_SETTINGS.AI_PROVIDER_TAX_RATE,
    env: 'AI_PROVIDER_TAX_RATE',
    fallback: 0.21,
  },
])

/** Un valor del panel solo vale como proporción: entre 0 y 1. */
const esProporcion = value => {
  if (value === null || value === undefined) return false
  const numero = Number(value)
  return Number.isFinite(numero) && numero >= 0 && numero <= 1
}

/** El valor de un supuesto y de dónde sale, dado lo cargado en el panel (o null). */
const resolverSupuesto = ({ env, fallback }, cargado) => {
  if (esProporcion(cargado)) return { rate: Number(cargado), source: 'panel' }

  const delEntorno = readEnvNumber(env)
  if (delEntorno !== null && delEntorno <= 1) return { rate: delEntorno, source: 'environment' }

  return { rate: fallback, source: 'default' }
}

/**
 * Los supuestos del neto vigentes a una fecha, con quién los cargó.
 *
 * Para el reporte de margen: igual que el dólar y los costos fijos, el margen de un mes
 * cerrado no puede cambiar porque hoy se cargó otro IVA. Si la base no contesta, usa
 * los de memoria, que son los que está aplicando el medidor.
 */
export const getRevenueAssumptionsAt = async (asOf = new Date()) => {
  const lines = await Promise.all(
    REVENUE_ASSUMPTIONS.map(async definicion => {
      let row
      try {
        row = await getPlatformAiSettingAt(definicion.setting, asOf)
      } catch {
        row = { value: getPlatformAiOverride(definicion.setting) }
      }

      const { rate, source } = resolverSupuesto(definicion, row?.value ?? null)

      return {
        key: definicion.key,
        rate,
        source,
        // De quién y cuándo, solo si manda el panel.
        changedByEmail: source === 'panel' ? row?.changedByEmail || null : null,
        updatedAt: source === 'panel' ? row?.createdAt || null : null,
        reason: source === 'panel' ? row?.reason || null : null,
      }
    }),
  )

  return {
    ...Object.fromEntries(lines.map(line => [line.key, line.rate])),
    aiRevenueShare: getRevenueAssumptions().aiRevenueShare,
    lines,
  }
}

export const getRevenueAssumptions = () => {
  // Política comercial: 65% del ingreso neto cobrado es el presupuesto
  // máximo de beneficios variables incluidos. 70% es un techo absoluto,
  // incluso ante una configuración de entorno equivocada.
  //
  // AI_MAX_REVENUE_SHARE es el nombre anterior. Se sigue leyendo para que un
  // despliegue que lo tenía en un valor más bajo no pase solo al 65%.
  const configuredShare = leerProporcion(
    'AI_INCLUDED_REVENUE_SHARE',
    leerProporcion('AI_MAX_REVENUE_SHARE', 0.65),
  )

  // El IVA, la comisión y los impuestos de Google: los del panel, si no el entorno.
  const supuestos = Object.fromEntries(
    REVENUE_ASSUMPTIONS.map(definicion => [
      definicion.key,
      resolverSupuesto(definicion, getPlatformAiOverride(definicion.setting)).rate,
    ]),
  )

  return {
    ...supuestos,
    aiRevenueShare: Math.min(configuredShare, 0.7),
  }
}

/**
 * El dólar con el que se convierte lo que cobra un plan. La más alta entre la del panel y
 * la última del BCRA: un dólar más alto da menos dólares por plan y un tope más bajo, y
 * de los dos errores ese es el que no hace perder plata.
 */
let revenueFxRate = null

// null lo borra: sirve para los tests y para volver al dólar del panel.
export const setRevenueFxRate = rate => {
  if (rate === null) {
    revenueFxRate = null
    return
  }
  const value = Number(rate)
  if (Number.isFinite(value) && value > 0) revenueFxRate = value
}

export const getRevenueFxRate = () => Math.max(getUsdToArsRate(), revenueFxRate || 0)

/** Trae la cotización del BCRA para el tope. Si falla, sigue la última que se supo. */
export const refreshRevenueFxRate = async () => {
  try {
    const quote = await getBcraUsdArsQuote()

    if (!quote?.rate || !quote.verified) {
      logger.warn('[AI FX] La cotización BCRA está demasiado antigua; se conserva el último valor operativo', {
        effectiveDate: quote?.effectiveDate || null,
        ageDays: quote?.effectiveAgeDays ?? null,
        maxAgeDays: quote?.maxEffectiveAgeDays ?? null,
        seUsa: getRevenueFxRate(),
      })
      return {
        updated: false,
        reason: 'stale_quote',
        effectiveDate: quote?.effectiveDate || null,
        effectiveAgeDays: quote?.effectiveAgeDays ?? null,
      }
    }

    setRevenueFxRate(quote.rate)
    return {
      updated: true,
      rate: quote.rate,
      effectiveDate: quote.effectiveDate,
    }
  } catch (error) {
    logger.warn('[AI FX] No se pudo actualizar el dólar del tope por comercio', {
      error: error.message,
      seUsa: getRevenueFxRate(),
    })
    return { updated: false, reason: 'provider_error' }
  }
}

/** El dólar del Banco Central con el que se fijan los créditos de un precio nuevo, o null. */
export const getCreditsFxRate = async () => {
  const resultado = await refreshRevenueFxRate()
  return resultado.updated ? resultado.rate : revenueFxRate
}

/**
 * Lo que le queda a Henkart de un cobro en pesos, después del IVA y de la comisión.
 *
 * La comisión de Mercado Pago se calcula sobre el cobro entero, IVA incluido. Antes se
 * restaba del importe ya sin IVA, y eso daba un neto casi 2% más alto que el real: el
 * tope de IA de cada comercio quedaba por encima de lo que el plan deja.
 *
 * Es la única fórmula del neto: la usan el tope y el reporte de margen.
 */
export const getNetRevenueArs = (grossArs, supuestos = getRevenueAssumptions()) => {
  const gross = Number(grossArs)
  if (grossArs === null || !Number.isFinite(gross)) return null

  const { salesTaxRate, paymentFeeRate } = supuestos
  return gross / (1 + salesTaxRate) - gross * paymentFeeRate
}

/** Lo que deja un plan por mes, en dólares, después de IVA y comisión. Null sin precio. */
export const getPlanNetRevenueUsd = (plan, { priceArs = null } = {}) => {
  const grossPriceArs = priceArs === null ? getPlanMonthlyPriceArs(plan) : Number(priceArs)
  const net = getNetRevenueArs(grossPriceArs)
  return net === null ? null : net / getRevenueFxRate()
}

/**
 * Lo máximo que puede gastar en IA un comercio de este plan, a precio de lista.
 *
 * Los costos se registran a precio de lista y la factura de Google llega con impuestos,
 * así que la parte del neto que le toca a la IA se divide por esos impuestos.
 */
export const getPlanAiUsdCeiling = (plan, { priceArs = null } = {}) => {
  const net = getPlanNetRevenueUsd(plan, { priceArs })
  if (net === null) return null

  const { providerTaxRate, aiRevenueShare } = getRevenueAssumptions()
  return (net * aiRevenueShare) / (1 + providerTaxRate)
}

/**
 * El precio mínimo de un plan, en pesos por mes, para que Henkart pueda darle su
 * bolsa de créditos sin perder plata.
 *
 * Es getPlanAiUsdCeiling despejado al revés: el precio con el que la parte del
 * neto que le toca a la IA alcanza justo para la bolsa (créditos por lo que
 * cuesta cada uno). Por debajo, el tope de plata del comercio queda más chico
 * que lo que compró, y lo que deja el plan no cubre lo que promete. Usa los
 * mismos supuestos (IVA, comisión, impuestos de Google, dólar), así que si
 * sube el dólar sube el piso.
 *
 * Null si los supuestos no dejan nada para la IA: con eso no hay piso que
 * calcular, y quien pregunta decide.
 */
export const getPlanPriceFloorArs = plan => {
  // La bolsa que sale del precio siempre entra en el precio: por eso el piso se
  // calcula con la base, que es el mínimo que el plan tiene que poder pagar.
  const bolsaUsd = getPlanBaseCredits(plan) * USD_PER_CREDIT
  const { salesTaxRate, paymentFeeRate, providerTaxRate, aiRevenueShare } = getRevenueAssumptions()
  // Lo que queda de cada peso cobrado, con la misma fórmula que getNetRevenueArs.
  const netoPorPeso = 1 / (1 + salesTaxRate) - paymentFeeRate

  if (!(bolsaUsd > 0) || !(netoPorPeso > 0) || !(aiRevenueShare > 0)) return null

  return Math.ceil(
    (bolsaUsd * getRevenueFxRate() * (1 + providerTaxRate)) / (aiRevenueShare * netoPorPeso),
  )
}

/** Un tope en cero significaría sin límite (UNLIMITED): el mínimo es un microdólar. */
const MIN_TENANT_USD_CAP = 0.000001

// El tope se redondea hacia abajo a microdólares. Va con nombre y no como literal
// porque dividir por un millón es la firma de un cálculo de costo por token, y
// ese cálculo vive solo en el catálogo (ver aiPricingSingleSource.test.js).
const MICRODOLARES_POR_DOLAR = 1_000_000

/**
 * Lo que Henkart se comprometió a entregar con un plan: créditos, tokens y plata del mes.
 *
 * LA PLATA ES EL TOPE DURO DE UN COMERCIO, Y NO PUEDE PASAR LO QUE DEJA EL PLAN.
 *
 * Es lo que vale la bolsa (créditos por USD_PER_CREDIT) y nunca más que el presupuesto
 * que deja el ingreso neto del plan. Era el doble: con la bolsa bajada por
 * AI_CREDITS_<PLAN>, un comercio de conversaciones caras podía costar dos veces lo que
 * la bolsa prometía. Con 3.000 y 4.500 créditos son USD 6 y USD 9 por mes.
 *
 * Sin precio cargado el plan no se puede vender, y se usa el tope de la bolsa.
 *
 * Si un comercio llega al tope, puede seguir con su propia clave hasta que se renueve el
 * plan.
 *
 * `unboundedMetrics` identifica las métricas cuyo límite unitario se forzó a 0.
 * No significa que el plan completo sea ilimitado: el presupuesto económico de la
 * bolsa y el tope USD por comercio siguen vigentes.
 */
export const getPlanCommitment = (plan, { priceArs = null } = {}) => {
  const credits = getPlanCredits(plan, { priceArs })
  const unboundedMetrics = AI_METRIC_LIST.filter(
    metric => getPlanLimit(plan, metric, { priceArs }) === UNLIMITED,
  )
  const delPresupuesto = credits * USD_PER_CREDIT
  const loQueDejaElPlan = getPlanAiUsdCeiling(plan, { priceArs })
  const usd =
    loQueDejaElPlan === null
      ? delPresupuesto
      : Math.max(
          MIN_TENANT_USD_CAP,
          Math.floor(Math.min(delPresupuesto, loQueDejaElPlan) * MICRODOLARES_POR_DOLAR) /
            MICRODOLARES_POR_DOLAR,
        )

  return {
    credits,
    tokens: credits * TOKENS_PER_MESSAGE,
    usd,
    // Cuál de los dos manda, para el panel.
    usdSource: loQueDejaElPlan !== null && loQueDejaElPlan < delPresupuesto ? 'revenue' : 'budget',
    // Se conserva la bandera por compatibilidad y se informa qué métricas
    // tienen el límite unitario abierto.
    unbounded: unboundedMetrics.length > 0,
    unboundedMetrics,
  }
}

/**
 * Qué parte de SU PLAN recibe un comercio.
 *
 * Por defecto todo: `share` en null quiere decir que nadie lo acotó. El dueño de la
 * plataforma solo puede bajarla, por eso el resultado nunca pasa de 1. Lo extra se
 * vende con un plan superior.
 */
export const getTenantPlanFraction = share =>
  Number.isFinite(share) && share !== null ? Math.min(Math.max(share, 0.01), 1) : 1

/**
 * El techo en PLATA de un comercio sobre la key compartida, en dólares del mes.
 *
 * Sale del ingreso neto del precio realmente contratado y de la participación de
 * beneficios incluida (65% por defecto; 70% como máximo absoluto), reducido por
 * la fracción asignada al comercio. Un límite de métrica en 0 solo vuelve ilimitada
 * ESA métrica; no convierte todo el plan en Enterprise ni puede ampliar su gasto.
 *
 * `usdCapOverride` permite acotarlo en dólares directo, y solo puede bajarlo:
 * gobernar a un comercio no le da más de lo que compró. Este límite es
 * independiente del disyuntor global: ambos se reservan y se aplican por separado.
 *
 * Si en el futuro se incorpora un plan Enterprise, deberá tener un presupuesto
 * explícito propio; no se infiere ilimitación a partir de un override de métrica.
 */
export const getSharedKeyTenantUsdCap = ({
  plan = null,
  share: shareOverride = null,
  usdCap: usdCapOverride = null,
  priceArs = null,
} = {}) => {
  const manual = Number.isFinite(usdCapOverride) && usdCapOverride > 0 ? usdCapOverride : null

  // Un comercio que ya no existe no tiene plan del que derivar nada.
  if (!plan) return manual ?? UNLIMITED

  const compromiso = getPlanCommitment(plan, { priceArs })
  const delPlan = compromiso.usd * getTenantPlanFraction(shareOverride)

  // Un override manual nunca puede ampliar lo que el comercio compró.
  if (manual !== null) return Math.min(manual, delPlan)

  return delPlan
}

export const getSharedKeyTenantCap = (metric, { share: shareOverride = null } = {}) => {
  const normalizedMetric = normalizeMetric(metric)

  // La guarda vieja comparaba solo contra AGENT_TOKENS y quedó viva debajo de
  // la nueva cuando se agregó MARKET_TOKENS: el array declaraba las dos
  // métricas y la línea siguiente dejaba pasar de largo a la segunda, así que
  // el análisis de mercado no tenía techo por tenant sobre la key compartida.
  const TOKEN_METRICS = [AI_METRICS.AGENT_TOKENS, AI_METRICS.MARKET_TOKENS]
  const isTokenMetric = TOKEN_METRICS.includes(normalizedMetric)
  const isVision = normalizedMetric === AI_METRICS.VISION

  if (!isTokenMetric && !isVision) return UNLIMITED

  const budget = getPlatformMonthlyTokenBudget()
  if (budget === UNLIMITED) return UNLIMITED

  // La fracción de ESTE comercio si el dueño de la plataforma le puso una, y
  // si no la global. Antes era siempre la global, y la única palanca para
  // acotar a uno que se desbocaba era bajársela a todos.
  //
  // Se acota igual que la global —entre 1% y 100%— porque llega desde afuera y
  // el rango tiene que valer venga de donde venga.
  const share =
    Number.isFinite(shareOverride) && shareOverride !== null
      ? Math.min(Math.max(shareOverride, 0.01), 1)
      : getPerTenantShare()

  const tokenCap = Math.floor(budget * share)

  if (isTokenMetric) return tokenCap

  // Visión se mide en unidades, no en tokens, y por eso quedaba fuera de esta
  // regla: era el ÚNICO gasto sin techo por tenant sobre la key compartida. Un
  // comercio con visión ilimitada y sin key propia la gastaba entera, y desde que visión
  // reporta sus tokens (ver recordTokenSpend) esos tokens pegan contra el
  // disyuntor — o sea que un solo comercio podía llevarse el presupuesto
  // entero y dejar sin IA a todos los demás.
  //
  // No hace falta una regla nueva: alcanza con expresar la misma fracción en
  // la unidad que esta métrica usa, convirtiéndola por lo que cuesta un
  // análisis.
  return Math.max(1, Math.floor(tokenCap / getVisionTokensPerCall()))
}

export default {
  AI_METRICS,
  AI_METRIC_LIST,
  AI_METRIC_LABELS,
  AI_PLANS,
  AI_CREDIT_COSTS,
  UNLIMITED,
  normalizePlan,
  normalizeMetric,
  getPlanLimit,
  getPlanLimits,
  isByokAllowedForPlan,
  getSubscriptionState,
  getPlanMonthlyPriceArs,
  getContractedPlanPriceArs,
  getPlanCatalog,
  getUsdToArsQuote,
  getPlatformMonthlyTokenBudget,
  getPlanCommitment,
  getNetRevenueArs,
  getPlanNetRevenueUsd,
  getPlanAiUsdCeiling,
  getRevenueAssumptions,
  getPlanCredits,
  getPlanBaseCredits,
  computeCreditsUsed,
  getCreditCost,
  getExtraCredits,
  getTenantPlanFraction,
  getSharedKeyTenantCap,
  getPlatformMonthlyInfraCostUsd,
  getPlatformMonthlyStorageCostUsd,
  isPlatformFixedCostFromEnv,
  getEmailCostPerSendUsd,
  getMarketingEmailMonthlyCap,
}
