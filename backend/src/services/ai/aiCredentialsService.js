// 📁 src/services/ai/aiCredentialsService.js
//
// Resuelve QUÉ API key usa cada tenant y CON QUÉ derechos.
//
// Hasta este refactor había una sola `process.env.GEMINI_API_KEY` leída
// directamente en tres servicios distintos. Eso significaba que:
//
//   - el gasto de todos los comercios caía siempre sobre la misma factura, y
//   - cuando un tenant agotaba la cuota del proyecto de Google, la IA se
//     caía para todos al mismo tiempo (429 compartido).
//
// Con BYOK ("bring your own key") un comercio grande apunta a su propio
// proyecto de Google: paga lo suyo, y su tráfico deja de competir por la
// cuota de los demás.
//
// La key del tenant se guarda cifrada en reposo con el mismo AES-256-GCM que
// ya usan los tokens de WhatsApp y Mercado Pago (secretCryptoService).

import Tenant from '../../models/tenantModel.js'
import { resolveGeminiApiBaseUrl } from './geminiHttpClient.js'
import logger from '../../../config/logger.js'
import { cacheGet, cacheSet, cacheDel } from '../../utils/cache.js'
import AiUsage from '../../models/aiUsageModel.js'
import {
  AI_PLANS,
  computeCreditsUsed,
  getPlanCredits,
  CONTRACTED_PRICE_FIELDS,
  getContractedPlanPriceArs,
  getSharedKeyTenantUsdCap,
  getTenantPlanFraction,
  isByokAllowedForPlan,
  isIncludedPlanExhausted,
  normalizePlan,
  applyPeriodAllowanceToCredits,
  applyPeriodAllowanceToUsdCap,
  getPeriodAllowance,
  PERIOD_ALLOWANCE,
  PERIOD_ALLOWANCE_FIELDS,
} from './aiPlanPolicy.js'
import { getCurrentPeriod, getPreviousPeriod } from './aiPeriod.js'
import { getTenantAiPolicy } from './platformAiSettingService.js'

const clean = value => String(value || '').trim()

const PROFILE_CACHE_PREFIX = 'ai:profile:'

// Corto a propósito: es la ventana máxima en la que un cambio de plan, una
// baja de suscripción o una key nueva puede seguir teniendo efecto viejo.
const PROFILE_CACHE_TTL_SEC = Number(process.env.AI_PROFILE_CACHE_TTL_SEC || 60)

const KEY_SOURCE = Object.freeze({
  TENANT: 'tenant',
  PLATFORM: 'platform',
  NONE: 'none',
})

export { KEY_SOURCE }

/**
 * Una key de Google pegada desde un mail o un chat suele traer un carácter
 * invisible. Como termina en un header HTTP, el error que devuelve fetch es
 * indescifrable ("Invalid character in header content"), así que conviene
 * detectarlo cuando el comercio la guarda y no cuando falla en producción.
 */
export const findInvalidHeaderChar = value => {
  const text = String(value || '')

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 32 || code > 126) return { index, code }
  }

  return null
}

const getPlatformApiKey = () => clean(process.env.GEMINI_API_KEY)

/**
 * ¿Se terminó lo que trae el plan de este comercio?
 *
 * Lo que queda ya no alcanza para lo que una clave de Google puede pagar, o llegó a su
 * tope en plata. Si no se puede saber, se responde que no: seguir con la clave de
 * HENKO, que tiene sus topes, es mejor que facturarle al comercio por un error nuestro.
 */
const isPlanExhausted = async ({ tenantId, plan, priceArs = null, allowance = null }) => {
  try {
    const [usage, policy] = await Promise.all([
      AiUsage.findOne({ tenantId, period: getCurrentPeriod() })
        .setOptions({ tenantId })
        .select('counters estimatedCostUsd reservedCostUsd')
        .lean(),
      getTenantAiPolicy(tenantId),
    ])

    const limite = applyPeriodAllowanceToCredits(
      Math.floor(getPlanCredits(plan, { priceArs }) * getTenantPlanFraction(policy.share)),
      allowance,
    )
    const usados = computeCreditsUsed(metric => Number(usage?.counters?.[metric] || 0))

    return isIncludedPlanExhausted({
      creditsRemaining: limite - usados,
      usdCap: applyPeriodAllowanceToUsdCap(
        getSharedKeyTenantUsdCap({
          plan,
          priceArs,
          share: policy.share,
          usdCap: policy.usdCap,
        }),
        allowance,
      ),
      usdSpent: Number(usage?.estimatedCostUsd || 0) + Number(usage?.reservedCostUsd || 0),
    })
  } catch (error) {
    logger.warn('[AI CREDENCIALES] No se pudo saber si el plan se agotó', {
      tenantId,
      error: error.message,
    })

    return false
  }
}

const buildProfile = ({ tenant, tenantId, planExhausted = false, allowance = null }) => {
  const plan = normalizePlan(tenant?.plan)
  const byokEnabled = Boolean(tenant?.ai?.byokEnabled)
  const tenantKey = clean(tenant?.ai?.geminiApiKey)
  const platformKey = getPlatformApiKey()

  // Primero lo que el comercio ya pagó con su plan, después su clave. Si la clave
  // mandara desde el primer mensaje, estaría pagando dos veces lo mismo.
  const useTenantKey =
    planExhausted && byokEnabled && Boolean(tenantKey) && isByokAllowedForPlan(plan)

  const apiKey = useTenantKey ? tenantKey : platformKey
  const keySource = useTenantKey
    ? KEY_SOURCE.TENANT
    : platformKey
      ? KEY_SOURCE.PLATFORM
      : KEY_SOURCE.NONE

  return {
    tenantId: String(tenantId),
    plan,
    planPriceArs: getContractedPlanPriceArs(tenant),
    subscriptionStatus: clean(tenant?.subscriptionStatus) || 'trialing',
    trialEndsAt: tenant?.trialEndsAt || null,
    subscriptionPastDueAt: tenant?.subscriptionPastDueAt || null,
    updatedAt: tenant?.updatedAt || null,
    // Qué parte del cupo del mes le toca según lo que pagó (getPeriodAllowance), con lo
    // gastado el mes anterior cuando hay que descontarlo. Null: el cupo entero.
    allowance,
    byokEnabled,
    byokAllowed: isByokAllowedForPlan(plan),
    hasTenantKey: Boolean(tenantKey),
    apiKey,
    keySource,
  }
}

// Perfil de un tenant que no se pudo leer. El plan es el más chico de la lista
// y no un gratuito: 'free' ya no existe, y suponer el mayor le regalaría cuota
// a un comercio que ni siquiera se pudo cargar.
const emptyProfile = tenantId => ({
  tenantId: String(tenantId || ''),
  plan: AI_PLANS[0],
  planPriceArs: null,
  subscriptionStatus: 'trialing',
  trialEndsAt: null,
  subscriptionPastDueAt: null,
  updatedAt: null,
  byokEnabled: false,
  byokAllowed: false,
  hasTenantKey: false,
  apiKey: getPlatformApiKey(),
  keySource: getPlatformApiKey() ? KEY_SOURCE.PLATFORM : KEY_SOURCE.NONE,
})

/**
 * LAS CLAVES NO VAN A LA CACHÉ COMPARTIDA.
 *
 * El perfil se cachea para no leer el comercio en cada mensaje, y antes viajaba entero:
 * con REDIS_URL configurada, la clave de Google de HENKO y la del comercio, ya
 * descifrada, quedaban en texto plano en Redis. La del comercio está cifrada en la base
 * justamente para que una copia de los datos no alcance para usarla.
 *
 * Ahora la caché compartida guarda el perfil sin clave. La de HENKO se vuelve a leer del
 * entorno, y la del comercio queda solo en la memoria de este proceso, con el mismo
 * vencimiento que el perfil. Otra instancia que no la tenga vuelve a leer el comercio.
 */
const tenantKeys = new Map()

const recordarClaveDelComercio = (id, key) =>
  tenantKeys.set(id, { key, expiresAt: Date.now() + PROFILE_CACHE_TTL_SEC * 1000 })

const leerClaveDelComercio = id => {
  const entrada = tenantKeys.get(id)
  if (!entrada) return null
  if (entrada.expiresAt <= Date.now()) {
    tenantKeys.delete(id)
    return null
  }
  return entrada.key
}

// eslint-disable-next-line no-unused-vars
const sinClave = ({ apiKey, ...perfil }) => perfil

/** El perfil cacheado con su clave, o null si la del comercio no está en este proceso. */
const conClave = perfil => {
  if (perfil.keySource !== KEY_SOURCE.TENANT) return { ...perfil, apiKey: getPlatformApiKey() }

  const clave = leerClaveDelComercio(clean(perfil.tenantId))
  return clave ? { ...perfil, apiKey: clave } : null
}

const leerConsumoDelMes = (tenantId, period) =>
  AiUsage.findOne({ tenantId, period })
    .setOptions({ tenantId })
    .select('counters estimatedCostUsd reservedCostUsd renewal')
    .lean()

const gastoDelMes = usage => ({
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
 * devolverle. Viaja en el perfil, que se cachea un minuto, junto con el mes para el que
 * se calculó: al cambiar el mes el perfil se vuelve a armar.
 */
const cargarCupoDelPeriodo = async (tenantId, tenant) => {
  const period = getCurrentPeriod()
  const regla = { ...getPeriodAllowance(tenant, { period }), period }

  // Cobró este mes: lo que gastó antes del cobro salió del cupo anterior. Va negativo
  // porque los contadores del mes ya lo traen y este cupo no lo tiene que pagar.
  if (regla.mode === PERIOD_ALLOWANCE.PAID) {
    const antes = gastoAntesDelCobro(await leerConsumoDelMes(tenantId, period), regla.chargedAt)
    return { ...regla, creditsUsedBefore: -antes.credits, usdSpentBefore: -antes.usd }
  }

  if (!regla.carry) return { ...regla, creditsUsedBefore: 0, usdSpentBefore: 0 }

  // Sigue con el cupo del mes anterior: se descuenta lo que gastó de él, o sea lo de ese
  // mes desde el cobro. La prueba no tiene cobro: cuenta el mes entero.
  const anterior = await leerConsumoDelMes(tenantId, getPreviousPeriod(period))
  const gastado = gastoDelMes(anterior)
  const antes =
    regla.mode === PERIOD_ALLOWANCE.CARRY
      ? gastoAntesDelCobro(anterior, regla.chargedAt)
      : { credits: 0, usd: 0 }

  return {
    ...regla,
    creditsUsedBefore: Math.max(0, gastado.credits - antes.credits),
    usdSpentBefore: Math.max(0, gastado.usd - antes.usd),
  }
}

/**
 * Marca un cobro de la suscripción en el consumo de IA de su mes.
 *
 * Los contadores son del mes calendario y el cobro llega cualquier día. Lo que el
 * comercio gastó ese mes antes del cobro salió del cupo anterior: queda anotado para
 * que el nuevo arranque desde el cobro (cargarCupoDelPeriodo). Un cobro más viejo que
 * el ya marcado no lo pisa.
 */
export const markAiRenewal = async (tenantId, chargedAt) => {
  const id = clean(tenantId)
  const cobro = new Date(chargedAt)
  if (!id || !Number.isFinite(cobro.getTime())) return

  const period = getCurrentPeriod(cobro)

  await AiUsage.updateOne(
    { tenantId: id, period },
    { $setOnInsert: { tenantId: id, period } },
    { upsert: true },
  )
    .setOptions({ tenantId: id })
    .catch(() => null)

  const gastado = gastoDelMes(await leerConsumoDelMes(id, period))

  await AiUsage.updateOne(
    {
      tenantId: id,
      period,
      $or: [{ 'renewal.chargedAt': null }, { 'renewal.chargedAt': { $lt: cobro } }],
    },
    { $set: { renewal: { chargedAt: cobro, credits: gastado.credits, usd: gastado.usd } } },
  ).setOptions({ tenantId: id })

  await invalidateTenantAiProfile(id)
}

/**
 * Plan + estado de suscripción + credencial, en una sola lectura cacheada.
 *
 * Lo consumen el medidor de cuota y los tres servicios que llaman a Gemini,
 * así que sin cache serían 2-3 lecturas de Tenant por mensaje del agente.
 */
export const loadTenantAiProfile = async tenantId => {
  const id = clean(tenantId)
  if (!id) return emptyProfile(id)

  const cacheKey = `${PROFILE_CACHE_PREFIX}${id}`
  const cached = await cacheGet(cacheKey)
  // El cupo depende del mes: un perfil de antes del cambio de mes daría el cupo viejo.
  const vigente = cached?.allowance?.period === getCurrentPeriod() ? cached : null
  const completo = vigente ? conClave(vigente) : null
  if (completo) return completo

  // No se usa .lean() a propósito: ai.geminiApiKey está cifrado en reposo y
  // solo se desencripta vía el getter del schema, que .lean() no aplica.
  const tenant = await Tenant.findById(id).select(
    `+ai.geminiApiKey ai.byokEnabled subscriptionPastDueAt updatedAt ${CONTRACTED_PRICE_FIELDS} ` +
      PERIOD_ALLOWANCE_FIELDS,
  )

  if (!tenant) return emptyProfile(id)

  const allowance = await cargarCupoDelPeriodo(id, tenant)

  const tieneClave =
    Boolean(tenant.ai?.byokEnabled) &&
    Boolean(clean(tenant.ai?.geminiApiKey)) &&
    isByokAllowedForPlan(tenant.plan)

  const profile = buildProfile({
    tenant,
    tenantId: id,
    allowance,
    planExhausted:
      tieneClave &&
      (await isPlanExhausted({
        tenantId: id,
        plan: tenant.plan,
        priceArs: getContractedPlanPriceArs(tenant),
        allowance,
      })),
  })

  if (profile.keySource === KEY_SOURCE.TENANT) recordarClaveDelComercio(id, profile.apiKey)
  else tenantKeys.delete(id)

  await cacheSet(cacheKey, sinClave(profile), PROFILE_CACHE_TTL_SEC)

  return profile
}

export const invalidateTenantAiProfile = async tenantId => {
  const id = clean(tenantId)
  if (!id) return
  tenantKeys.delete(id)
  await cacheDel(`${PROFILE_CACHE_PREFIX}${id}`)
}

/**
 * Credencial a usar para este tenant. `source` es lo que decide después si el
 * consumo se cobra contra la cuota de la plataforma o solo se registra.
 */
export const resolveTenantAiCredentials = async tenantId => {
  const profile = await loadTenantAiProfile(tenantId)

  return {
    apiKey: profile.apiKey,
    source: profile.keySource,
    plan: profile.plan,
  }
}

export const isPlatformKeyConfigured = () => Boolean(getPlatformApiKey())

const getGeminiModelsUrl = () => `${resolveGeminiApiBaseUrl()}/models`

/**
 * Verifica la key contra Google antes de guardarla.
 *
 * Sin esto, una key mal pegada se descubre cuando un comprador escribe y el
 * asistente contesta el fallback genérico: el comercio cree que la configuró
 * bien y el error aparece horas después, en la conversación de un cliente.
 *
 * Se usa el listado de modelos porque no genera contenido: no cuesta tokens.
 */
export const verifyGeminiApiKey = async apiKey => {
  const key = clean(apiKey)
  if (!key) return { valid: false, reason: 'empty_key' }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 10_000)

  try {
    const response = await fetch(getGeminiModelsUrl(), {
      method: 'GET',
      headers: { 'x-goog-api-key': key },
      signal: controller.signal,
    })

    if (response.ok) return { valid: true }

    if (response.status === 400 || response.status === 401 || response.status === 403) {
      return { valid: false, reason: 'rejected_by_provider', status: response.status }
    }

    // 429/5xx no dicen nada sobre la key: es el proveedor con problemas. No
    // se bloquea el guardado por eso.
    return { valid: true, unverified: true, status: response.status }
  } catch (error) {
    logger.warn('[AI CREDENTIALS] No se pudo verificar la API key', {
      error: error?.message,
    })

    return { valid: true, unverified: true, reason: 'verification_unavailable' }
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Guarda la API key propia del comercio. Devuelve el perfil actualizado.
 */
export const setTenantAiKey = async ({ tenantId, apiKey }) => {
  const id = clean(tenantId)
  const key = clean(apiKey)

  if (!id) {
    const error = new Error('Tenant no resuelto')
    error.statusCode = 400
    throw error
  }

  if (!key) {
    const error = new Error('La API key no puede estar vacía')
    error.statusCode = 400
    throw error
  }

  const invalidChar = findInvalidHeaderChar(key)
  if (invalidChar) {
    const error = new Error(
      `La API key tiene un carácter inválido en la posición ${invalidChar.index} (código ${invalidChar.code}). Volvé a copiarla desde Google AI Studio: debe ser texto ASCII sin espacios.`,
    )
    error.statusCode = 400
    throw error
  }

  const tenant = await Tenant.findById(id).select('plan')
  if (!tenant) {
    const error = new Error('Comercio no encontrado')
    error.statusCode = 404
    throw error
  }

  if (!isByokAllowedForPlan(tenant.plan)) {
    const error = new Error(
      'Tu plan actual no permite usar una API key propia.',
    )
    error.statusCode = 403
    throw error
  }

  const verification = await verifyGeminiApiKey(key)

  if (!verification.valid) {
    const error = new Error(
      'Google rechazó esa API key. Revisá que esté activa y que tenga habilitada la API de Generative Language.',
    )
    error.statusCode = 400
    throw error
  }

  await Tenant.updateOne(
    { _id: id },
    {
      $set: {
        'ai.geminiApiKey': key,
        'ai.byokEnabled': true,
        'ai.updatedAt': new Date(),
      },
    },
  )

  await invalidateTenantAiProfile(id)

  logger.info('[AI CREDENTIALS] BYOK activado', { tenantId: id })

  return loadTenantAiProfile(id)
}

/**
 * Vuelve a la key de la plataforma. No se borra el registro de consumo: el
 * histórico del mes tiene que seguir siendo auditable.
 */
export const clearTenantAiKey = async tenantId => {
  const id = clean(tenantId)
  if (!id) {
    const error = new Error('Tenant no resuelto')
    error.statusCode = 400
    throw error
  }

  await Tenant.updateOne(
    { _id: id },
    {
      $set: {
        'ai.geminiApiKey': '',
        'ai.byokEnabled': false,
        'ai.updatedAt': new Date(),
      },
    },
  )

  await invalidateTenantAiProfile(id)

  logger.info('[AI CREDENTIALS] BYOK desactivado', { tenantId: id })

  return loadTenantAiProfile(id)
}

export default {
  KEY_SOURCE,
  loadTenantAiProfile,
  invalidateTenantAiProfile,
  resolveTenantAiCredentials,
  isPlatformKeyConfigured,
  setTenantAiKey,
  clearTenantAiKey,
  findInvalidHeaderChar,
  verifyGeminiApiKey,
}
