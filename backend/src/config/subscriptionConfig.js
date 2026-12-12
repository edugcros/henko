// 📁 src/config/subscriptionConfig.js
// Configuración de sistema de suscripciones

const clean = val => String(val || '').trim()

/**
 * Activar enforcement de suscripciones
 *
 * Cuando está habilitado:
 * - Los usuarios sin suscripción activa o con pago pendiente se les bloquea acceso a features premium
 * - Los planes free tienen cuotas limitadas (50 vision, 300 agent messages)
 * - Los planes paid tienen cuotas más altas según el plan
 * - Los intentos de acceder a features premium sin créditos retorna 402 Payment Required
 *
 * Configuración: AI_ENFORCE_SUBSCRIPTION=true (o 1, yes, si, sí, on)
 */
const isEnforcementEnabled = () => {
  const raw = clean(process.env.AI_ENFORCE_SUBSCRIPTION).toLowerCase()
  if (!raw) return false
  return ['true', '1', 'yes', 'si', 'sí', 'on'].includes(raw)
}

/**
 * Ruta del webhook de suscripciones, relativa al prefijo de la API.
 *
 * ESTE ES EL ÚNICO LUGAR DONDE SE ESCRIBE.
 *
 * La ruta estaba escrita dos veces y las dos copias divergieron: el router
 * publicaba `/webhooks/mercadopago/subscription` y
 * subscriptionPaymentService le declaraba a Mercado Pago
 * `/subscriptions/webhook/mercadopago`, que nunca existió. O sea que cada
 * suscripción creada quedaba registrada contra un 404 y ningún evento de cobro,
 * rechazo o cancelación llegaba nunca.
 *
 * El router la importa de acá y el constructor de la URL también, así que no
 * pueden volver a separarse sin que falle el test que las compara.
 *
 * Eventos que dispara:
 * - subscription_authorized: pago aprobado
 * - subscription_failed: pago rechazado
 * - subscription_update: cambio en suscripción
 * - subscription_canceled: cancelación
 */
export const SUBSCRIPTION_WEBHOOK_MOUNT = '/webhooks'
export const SUBSCRIPTION_WEBHOOK_ROUTE = '/mercadopago/subscription'
export const SUBSCRIPTION_WEBHOOK_PATH = `${SUBSCRIPTION_WEBHOOK_MOUNT}${SUBSCRIPTION_WEBHOOK_ROUTE}`

// El aviso de un contracargo. Se activa aparte, en "Contracargos" del panel de
// Webhooks, y lo necesita tanto quien resuelve el aviso como quien lo procesa.
export const MP_CHARGEBACK_EVENT = 'topic_chargebacks_wh'

// Eventos de entrega de SendGrid. Vive acá por el mismo motivo que la de
// Mercado Pago: la ruta la necesitan el router, la lista de exenciones de CSRF
// y la URL que se configura en el proveedor. Escrita por separado en cada lado,
// las copias divergen sin que nada falle en el momento — ya pasó dos veces.
export const SENDGRID_WEBHOOK_ROUTE = '/sendgrid/events'
export const SENDGRID_WEBHOOK_PATH = `${SUBSCRIPTION_WEBHOOK_MOUNT}${SENDGRID_WEBHOOK_ROUTE}`

// Eventos de entrega de Amazon SES, que llegan por SNS.
//
// Es una ruta aparte y no la misma que la de SendGrid a propósito: cada
// proveedor firma distinto, y un endpoint único que mirara la forma del cuerpo
// para elegir el verificador le daría al atacante justamente eso — elegir con
// qué firma lo van a verificar.
export const SES_WEBHOOK_ROUTE = '/ses/events'
export const SES_WEBHOOK_PATH = `${SUBSCRIPTION_WEBHOOK_MOUNT}${SES_WEBHOOK_ROUTE}`

// Eventos de entrega de Resend. Tercera ruta por el mismo motivo que las dos
// de arriba: Resend firma con Svix, que no se parece ni al ECDSA de SendGrid
// ni a la cadena de SNS.
//
// Faltaba, y la ausencia se volvió visible el 13/10/2026: al pasar el envío a
// Resend, los rebotes dejaron de llegar por ningún lado y un correo descartado
// volvió a verse igual que uno entregado — exactamente el problema que estos
// webhooks existen para cerrar.
export const RESEND_WEBHOOK_ROUTE = '/resend/events'
export const RESEND_WEBHOOK_PATH = `${SUBSCRIPTION_WEBHOOK_MOUNT}${RESEND_WEBHOOK_ROUTE}`

export const getApiPrefix = () => `/${clean(process.env.API_PREFIX || 'api').replace(/^\/+|\/+$/g, '')}`

export const getPublicBackendBaseUrl = () =>
  clean(
    process.env.PUBLIC_BACKEND_URL ||
      process.env.BACKEND_URL ||
      process.env.WEBHOOK_BASE_URL ||
      process.env.API_BASE_URL,
  ).replace(/\/+$/, '')

export const buildTenantPaymentWebhookUrl = tenantId => {
  const baseUrl = getPublicBackendBaseUrl()
  const normalizedTenantId = clean(tenantId)

  if (!normalizedTenantId) return null

  try {
    const url = new URL(baseUrl)
    const hostname = url.hostname.toLowerCase()
    const isLocalDomain =
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.test')

    if (url.protocol !== 'https:' || isLocalDomain) return null
  } catch {
    return null
  }

  return `${baseUrl}${getApiPrefix()}/payments/webhook/mercadopago?source_news=webhooks&tenant_id=${encodeURIComponent(normalizedTenantId)}`
}

/**
 * URL pública completa que se le declara a Mercado Pago.
 *
 * Devuelve null en vez de lanzar: sin URL pública la suscripción se crea igual
 * (Mercado Pago no la exige) y el caller avisa. Lanzar acá dejaría a un
 * comercio sin poder suscribirse por una variable de entorno faltante.
 *
 * El orden de las variables no es arbitrario: PUBLIC_BACKEND_URL es la que está
 * puesta en producción hoy. Las otras dos quedan como respaldo porque la versión
 * anterior de esta función las usaba, y sacarlas rompería cualquier entorno que
 * las tenga configuradas.
 */
const getWebhookUrl = () => {
  const baseUrl = getPublicBackendBaseUrl()

  if (!baseUrl || !baseUrl.startsWith('https://')) return null

  return `${baseUrl}${getApiPrefix()}${SUBSCRIPTION_WEBHOOK_PATH}`
}

/**
 * Período de gracia después de pago fallido (días)
 * Durante este tiempo, los usuarios mantienen acceso a features premium
 */
const getGracePeriodDays = () => {
  const days = Number(process.env.AI_SUBSCRIPTION_GRACE_DAYS)
  return Number.isFinite(days) && days > 0 ? days : 7
}

export { getWebhookUrl }

export default {
  isEnforcementEnabled,
  getWebhookUrl,
  getGracePeriodDays,
}
