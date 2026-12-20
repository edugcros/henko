// 📁 src/services/emailService.js
// Envío transaccional. Quién pone el correo en la red lo decide
// EMAIL_PROVIDER y vive en email/emailProviders.js; acá queda el armado del
// mensaje, la resolución del remitente y la política de reintentos, que no
// dependen del proveedor.
//
// Todos los proveedores soportados hablan por HTTPS/443: el plan Free de
// Render bloquea los puertos SMTP salientes. Ver docs/EMAIL_PRODUCTION.md.

import mongoose from 'mongoose'
import logger from '../../config/logger.js'
import { env } from '../../config/env.js'
import AiPlatformUsage from '../models/aiPlatformUsageModel.js'
import AiUsage from '../models/aiUsageModel.js'
import { getMarketingEmailMonthlyCap } from './ai/aiPlanPolicy.js'
import { getCurrentPeriod } from './ai/aiPeriod.js'
import { validateEmail, escapeHtml, sanitizeString } from './email/emailShared.js'
import {
  cadenaDeEnvio,
  enviarConProveedor,
  esReintentable,
  estadoDeAislamiento,
  proveedorActivo,
} from './email/emailProviders.js'

// =====================================================
// CONSTANTES
// =====================================================

const isProd = process.env.NODE_ENV === 'production'

// =====================================================
// HELPERS BÁSICOS
// =====================================================

const getEnvBoolean = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') return fallback
  return String(value).trim().toLowerCase() === 'true'
}

const formatMoney = (value, currency = 'ARS') => {
  const num = Number(value || 0)

  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(num) ? num : 0)
}

const normalizeObject = value => {
  if (!value) return {}

  if (typeof value.toObject === 'function') {
    return value.toObject()
  }

  if (typeof value === 'object') {
    return value
  }

  return {}
}

const mapToObject = value => {
  if (!value) return {}

  if (value instanceof Map) {
    return Object.fromEntries(value)
  }

  if (typeof value === 'object' && !Array.isArray(value)) {
    return value
  }

  return {}
}

// =====================================================
// TENANT / CONFIG HELPERS
// =====================================================

const getStoreName = tenantConfig => {
  return (
    sanitizeString(tenantConfig?.storeName) ||
    sanitizeString(tenantConfig?.name) ||
    sanitizeString(tenantConfig?.general?.storeName) ||
    sanitizeString(process.env.STORE_NAME) ||
    sanitizeString(process.env.APP_NAME) ||
    'Tienda'
  )
}

const getPrimaryColor = tenantConfig => {
  return (
    sanitizeString(tenantConfig?.primaryColor) ||
    sanitizeString(tenantConfig?.colors?.primary) ||
    sanitizeString(process.env.EMAIL_PRIMARY_COLOR) ||
    '#111827'
  )
}

const getLogoUrl = tenantConfig => {
  return (
    sanitizeString(tenantConfig?.storeLogo) ||
    sanitizeString(tenantConfig?.logoUrl) ||
    sanitizeString(tenantConfig?.settings?.branding?.logoUrl) ||
    sanitizeString(tenantConfig?.general?.logo) ||
    sanitizeString(process.env.EMAIL_LOGO_URL) ||
    ''
  )
}

const getStoreUrl = tenantConfig => {
  return (
    sanitizeString(tenantConfig?.storeUrl) ||
    sanitizeString(tenantConfig?.url) ||
    sanitizeString(tenantConfig?.domain) ||
    sanitizeString(env.clientUrl) ||
    sanitizeString(env.shopFrontendUrl) ||
    sanitizeString(env.app?.url) ||
    ''
  )
}

const getSupportEmail = tenantConfig => {
  return (
    validateEmail(tenantConfig?.supportEmail) ||
    validateEmail(tenantConfig?.contactEmail) ||
    validateEmail(tenantConfig?.settings?.store?.contactEmail) ||
    validateEmail(tenantConfig?.footer?.email) ||
    validateEmail(process.env.SUPPORT_EMAIL) ||
    validateEmail(process.env.EMAIL_FROM) ||
    validateEmail(process.env.EMAIL_USER)
  )
}

const getAdminEmail = (recipientAdminEmail = null, tenantConfig = {}) => {
  return (
    validateEmail(recipientAdminEmail) ||
    validateEmail(tenantConfig?.adminEmail) ||
    validateEmail(tenantConfig?.email) ||
    validateEmail(tenantConfig?.settings?.store?.contactEmail) ||
    validateEmail(tenantConfig?.footer?.email) ||
    (!isProd ? validateEmail(process.env.ADMIN_EMAIL) : null)
  )
}

const getBuyerEmail = ({ recipientEmail = null, order = null, payer = null, user = null } = {}) => {
  const safeOrder = normalizeObject(order)

  return (
    validateEmail(recipientEmail) ||
    validateEmail(safeOrder?.shippingAddress?.email) ||
    validateEmail(safeOrder?.customerSnapshot?.email) ||
    validateEmail(safeOrder?.paymentIntent?.payerEmail) ||
    validateEmail(safeOrder?.orderby?.email) ||
    validateEmail(payer?.email) ||
    validateEmail(user?.email) ||
    null
  )
}

// El aviso de remitente ausente se emite una sola vez por proceso: si no,
// cada mail enviado repetiría la misma línea y dejaría de leerse.
let missingSenderWarned = false

/**
 * Desde qué dirección sale este correo. Única definición de la regla.
 *
 * Orden: dominio propio del comercio si está VERIFICADO en el proveedor,
 * después el remitente de la plataforma (EMAIL_FROM, o EMAIL_USER como
 * respaldo).
 *
 * El estado 'verified' no es un detalle administrativo: un dominio que aún no
 * publica SPF/DKIM no autoriza a nadie a enviar en su nombre, así que usarlo
 * como remitente no es "casi funcionar" — es garantizar el rebote o la
 * carpeta de spam. Por eso pending y failed salen por la plataforma.
 *
 * Y 'verified' sólo vale PARA EL PROVEEDOR QUE LO VERIFICÓ. Los registros
 * DKIM que publicó el comercio apuntan a ese servicio y a ningún otro: al
 * cambiar de proveedor, ese mismo dominio deja de estar autorizado hasta que
 * se vuelva a verificar. Sin este chequeo, el día de la mudanza todos los
 * comercios con dominio propio seguirían saliendo con su identidad y cada
 * correo rebotaría o caería en spam, con el estado diciendo "verificado".
 */
export const resolveSenderAddress = (tenantConfig = {}) => {
  const email = tenantConfig?.email || {}

  // Un registro sin proveedor es anterior a que hubiera más de uno, y en ese
  // momento el único era SendGrid: eso es lo que significa que esté vacío.
  const verificadoPor = email.provider || 'sendgrid'

  const sirveAca = email.status === 'verified' && verificadoPor === proveedorActivo().id
  const tenantSender = sirveAca ? validateEmail(email.fromAddress) : null

  if (tenantSender) return tenantSender

  return validateEmail(process.env.EMAIL_FROM) || validateEmail(process.env.EMAIL_USER) || ''
}

const getFromAddress = tenantConfig => {
  const storeName = getStoreName(tenantConfig)
  const fromEmail = resolveSenderAddress(tenantConfig)

  // Ninguno de los proveedores tiene un sandbox al que caer: sin
  // EMAIL_FROM/EMAIL_USER no hay remitente, y el envío va a fallar explícito
  // río abajo en vez de fingir que salió — pero sin este aviso, el motivo
  // (una variable vacía) queda escondido detrás de un error genérico de
  // "solicitud inválida".
  if (!fromEmail && !missingSenderWarned) {
    missingSenderWarned = true

    logger.warn(
      '[EMAIL] Sin remitente configurado: faltan EMAIL_FROM y EMAIL_USER. El envío va a fallar hasta que se configure uno de los dos.',
    )
  }

  return fromEmail ? `${escapeHtml(storeName)} <${fromEmail}>` : ''
}

const getReplyTo = tenantConfig => {
  return getSupportEmail(tenantConfig) || undefined
}

/**
 * El inquilino de SES para este correo, o null.
 *
 * QUÉ CAMBIÓ Y POR QUÉ
 *
 * Al principio esto devolvía el inquilino sólo cuando el comercio salía por
 * su propia identidad verificada, porque el inquilino se creaba recién al dar
 * de alta su dominio.
 *
 * Eso dejaba el aislamiento donde menos hace falta. La mayoría de los
 * comercios nunca configura DNS: salen por la identidad de la plataforma, y
 * ahí compartían todos una sola reputación. O sea que la tienda que importa
 * una lista comprada se llevaba puesto el envío de todas las demás —
 * exactamente el problema que el aislamiento viene a resolver— y los únicos
 * protegidos eran los pocos que sí habían configurado su dominio.
 *
 * Ahora el inquilino acompaña a todo correo de un comercio, y el driver se
 * encarga de asociarle la identidad que corresponda antes de enviar (ver
 * `conInquilinoAsegurado` en emailProviders.js). Los primeros mil inquilinos
 * no cuestan nada, y pasados ésos son medio centavo por comercio por mes.
 *
 * Sigue devolviendo null sin comercio: un correo de la plataforma a sí misma
 * —un aviso de sistema— no pertenece a ninguna tienda.
 */
const resolveTenantName = tenantConfig => {
  const id = tenantConfig?._id

  return id ? String(id) : null
}

// =====================================================
// ORDER NORMALIZERS
// =====================================================

const normalizeOrderId = order => {
  const safeOrder = normalizeObject(order)

  const rawId =
    safeOrder?.orderNumber || safeOrder?.idempotencyKey || safeOrder?._id || safeOrder?.id || null

  if (!rawId) return 'SIN-ID'

  return String(rawId).slice(-8).toUpperCase()
}

const getImageFallback = () => {
  return sanitizeString(process.env.DEFAULT_PRODUCT_IMAGE_URL)
}

const extractImageUrl = imageData => {
  try {
    const fallback = getImageFallback()

    if (!imageData) return fallback

    if (typeof imageData === 'string') {
      return imageData || fallback
    }

    if (Array.isArray(imageData) && imageData.length > 0) {
      const first = imageData[0]

      if (typeof first === 'string') return first

      if (first && typeof first === 'object') {
        return (
          sanitizeString(first.secure_url) ||
          sanitizeString(first.url) ||
          sanitizeString(first.imageUrl) ||
          fallback
        )
      }
    }

    if (typeof imageData === 'object') {
      return (
        sanitizeString(imageData.secure_url) ||
        sanitizeString(imageData.url) ||
        sanitizeString(imageData.imageUrl) ||
        fallback
      )
    }

    return fallback
  } catch (error) {
    logger.error('❌ Error extrayendo imagen para email', {
      message: error.message,
    })

    return getImageFallback()
  }
}

const normalizeOrderItems = order => {
  const safeOrder = normalizeObject(order)
  const items = safeOrder?.items || safeOrder?.products || []

  if (!Array.isArray(items)) return []

  return items.map(item => {
    const safeItem = normalizeObject(item)

    const quantity = Number(safeItem.quantity || safeItem.count || safeItem.qty || 1)

    const price = Number(
      safeItem.price ??
        safeItem.unitPrice ??
        safeItem.priceDecimal ??
        (safeItem.priceCents !== undefined ? safeItem.priceCents / 100 : undefined) ??
        0,
    )

    const subtotal = Number(
      safeItem.subtotal ??
        safeItem.subtotalDecimal ??
        (safeItem.subtotalCents !== undefined ? safeItem.subtotalCents / 100 : undefined) ??
        price * quantity,
    )

    const originalPrice = Number(
      safeItem.originalPrice ??
        safeItem.regularPrice ??
        safeItem.compareAtPrice ??
        (safeItem.originalPriceCents !== undefined
          ? safeItem.originalPriceCents / 100
          : undefined) ??
        price,
    )

    const title =
      sanitizeString(safeItem.title) ||
      sanitizeString(safeItem.titleSnapshot) ||
      sanitizeString(safeItem.name) ||
      sanitizeString(safeItem.product?.title) ||
      'Producto'

    return {
      title,
      quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
      price: Number.isFinite(price) ? price : 0,
      originalPrice: Number.isFinite(originalPrice) ? originalPrice : price,
      subtotal: Number.isFinite(subtotal) ? subtotal : 0,
      image:
        safeItem.image ||
        safeItem.imageSnapshot ||
        safeItem.images ||
        safeItem.product?.images ||
        null,
      variantSku:
        sanitizeString(safeItem.variantSku) ||
        sanitizeString(safeItem.variantSKU) ||
        sanitizeString(safeItem.skuSnapshot) ||
        sanitizeString(safeItem.sku) ||
        null,
      selectedAttributes: mapToObject(safeItem.selectedAttributes),
    }
  })
}

const normalizeOrderTotals = order => {
  const safeOrder = normalizeObject(order)

  const currency =
    sanitizeString(safeOrder?.currency) ||
    sanitizeString(safeOrder?.paymentIntent?.currency) ||
    sanitizeString(safeOrder?.totals?.currency) ||
    'ARS'

  const subtotal = Number(
    safeOrder?.subtotal ??
      safeOrder?.totals?.subtotal ??
      safeOrder?.paymentIntent?.originalAmount ??
      (safeOrder?.paymentIntent?.originalAmountCents !== undefined
        ? safeOrder.paymentIntent.originalAmountCents / 100
        : undefined) ??
      0,
  )

  const discount = Number(
    safeOrder?.discount ??
      safeOrder?.totals?.discount ??
      safeOrder?.paymentIntent?.discountAmount ??
      (safeOrder?.paymentIntent?.discountAmountCents !== undefined
        ? safeOrder.paymentIntent.discountAmountCents / 100
        : undefined) ??
      0,
  )

  const total = Number(
    safeOrder?.total ??
      safeOrder?.totals?.total ??
      safeOrder?.paymentIntent?.amount ??
      (safeOrder?.paymentIntent?.amountCents !== undefined
        ? safeOrder.paymentIntent.amountCents / 100
        : undefined) ??
      Math.max(0, subtotal - discount),
  )

  return {
    currency: currency.toUpperCase(),
    subtotal: Number.isFinite(subtotal) ? subtotal : 0,
    discount: Number.isFinite(discount) ? discount : 0,
    total: Number.isFinite(total) ? total : 0,
  }
}

const normalizeShippingAddress = order => {
  const safeOrder = normalizeObject(order)
  const shipping = safeOrder?.shippingAddress || {}

  return {
    firstName:
      sanitizeString(shipping.firstName) ||
      sanitizeString(shipping.firstname) ||
      sanitizeString(safeOrder?.customerSnapshot?.firstname) ||
      sanitizeString(safeOrder?.customerSnapshot?.firstName) ||
      'Cliente',

    lastName:
      sanitizeString(shipping.lastName) ||
      sanitizeString(shipping.lastname) ||
      sanitizeString(safeOrder?.customerSnapshot?.lastname) ||
      sanitizeString(safeOrder?.customerSnapshot?.lastName) ||
      '',

    email:
      validateEmail(shipping.email) ||
      validateEmail(safeOrder?.customerSnapshot?.email) ||
      validateEmail(safeOrder?.paymentIntent?.payerEmail) ||
      null,

    phone:
      sanitizeString(shipping.phone) ||
      sanitizeString(safeOrder?.customerSnapshot?.mobile) ||
      sanitizeString(safeOrder?.customerSnapshot?.phone) ||
      '',

    address: sanitizeString(shipping.address),
    city: sanitizeString(shipping.city),
    zipCode: sanitizeString(shipping.zipCode),
    province: sanitizeString(shipping.province),
    country: sanitizeString(shipping.country, 'AR'),
  }
}

const buildPlainTextSummary = ({ orderNumber, items, totals, shippingAddress, storeName }) => {
  const lines = items.map(item => {
    return `- ${item.title} x${item.quantity}: ${formatMoney(item.subtotal, totals.currency)}`
  })

  return [
    `${storeName}`,
    `Orden #${orderNumber}`,
    '',
    'Productos:',
    ...lines,
    '',
    `Subtotal: ${formatMoney(totals.subtotal, totals.currency)}`,
    totals.discount > 0 ? `Descuento: -${formatMoney(totals.discount, totals.currency)}` : null,
    `Total: ${formatMoney(totals.total, totals.currency)}`,
    '',
    `Cliente: ${shippingAddress.firstName} ${shippingAddress.lastName}`.trim(),
    shippingAddress.email ? `Email: ${shippingAddress.email}` : null,
    shippingAddress.phone ? `Teléfono: ${shippingAddress.phone}` : null,
    shippingAddress.address ? `Dirección: ${shippingAddress.address}` : null,
    shippingAddress.city ? `Ciudad: ${shippingAddress.city}` : null,
    shippingAddress.province ? `Provincia: ${shippingAddress.province}` : null,
    shippingAddress.zipCode ? `CP: ${shippingAddress.zipCode}` : null,
  ]
    .filter(Boolean)
    .join('\n')
}

// =====================================================
// TRANSPORTE
// =====================================================
//
// El transporte concreto vive en email/emailProviders.js. Acá sólo queda la
// política que es igual para todos: cuántas veces reintentar, cuánto
// esperar entre intentos, y qué se registra.
//
// henko-api corre en el plan FREE de Render (verificado contra la propia API
// de Render, no asumido), y ese plan bloquea los puertos SMTP salientes (25,
// 465, 587) desde septiembre 2025 — un intento real contra
// smtp.sendgrid.net:587 se quedó colgado sin error ni éxito, consistente con
// un bloqueo silencioso de puerto, no con credenciales inválidas. Por eso
// todo proveedor soportado tiene que hablar por HTTPS/443.
// Fuente: https://render.com/changelog/free-web-services-will-no-longer-allow-outbound-traffic-to-smtp-ports
// Detalle completo: docs/EMAIL_PRODUCTION.md

let transportAnnounced = false

/**
 * Qué proveedores hay en pie, la primera vez que sale un correo.
 *
 * POR QUÉ SE ANUNCIA TAMBIÉN EL RESPALDO, Y EN WARN CUANDO NO HAY
 *
 * «Tener un solo proveedor» no se ve en ningún lado hasta el día que ese
 * proveedor se cae, y entonces ya se perdieron correos. El 13/10/2026 pasó
 * exactamente eso: SendGrid se quedó sin créditos a las 02:07 UTC y la
 * plataforma entera se quedó sin correo porque no había nadie detrás.
 *
 * Que el aviso sea de nivel warn es a propósito: no es un error —el sistema
 * funciona— pero es la clase de cosa que uno quiere encontrar ANTES, no
 * mientras la busca.
 */
const announceTransportOnce = cadena => {
  if (transportAnnounced) return
  transportAnnounced = true

  const [principal, ...respaldos] = cadena

  if (respaldos.length === 0) {
    logger.warn(`[EMAIL] Proveedor: ${principal} — SIN RESPALDO`, {
      nota: 'Si este proveedor se cae, no sale ningún correo. Cargá las credenciales de otro.',
    })
  } else {
    logger.info(`[EMAIL] Proveedor: ${principal}`, { respaldos })
  }

  /**
   * Y SI EL PROVEEDOR PUEDE AISLAR POR COMERCIO, SI ESTÁ AISLANDO DE VERDAD.
   *
   * El aislamiento degrada en silencio a propósito: ante un fallo se manda el
   * correo sin inquilino antes que no mandarlo. Bien para un fallo puntual,
   * pésimo para una configuración incompleta — ahí NUNCA aísla, y el día de
   * la migración a SES todo parece andar mientras lo único que se fue a
   * buscar no está pasando.
   *
   * Una tienda con la lista sucia seguiría hundiendo el envío de todas.
   */
  const aislamiento = estadoDeAislamiento()

  if (aislamiento.soportado && !aislamiento.listo) {
    logger.warn(`[EMAIL] ${aislamiento.proveedor} SIN AISLAMIENTO POR COMERCIO`, {
      faltan: aislamiento.faltan,
      nota: 'Los correos salen, pero la reputación vuelve a ser compartida: una tienda que rebota puede frenar a todas.',
    })
  }
}

// =====================================================
// SEND CORE
// =====================================================

const sendWithRetry = async (mailOptions, maxRetries = 3) => {
  let lastError = null

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      const cadena = cadenaDeEnvio().map(proveedor => proveedor.nombre)
      const [proveedorConfigurado] = cadena

      announceTransportOnce(cadena)

      logger.info('📤 Enviando email', {
        attempt,
        maxRetries,
        // El que se va a intentar PRIMERO. Si está caído, el envío sale por
        // un respaldo y el log de aceptación de abajo nombra a ése.
        proveedor: proveedorConfigurado,
        to: mailOptions.to,
        subject: mailOptions.subject,
      })

      // `proveedor` es quien EFECTIVAMENTE aceptó el correo, que no siempre es
      // el configurado: desde que hay cadena de respaldo, registrar acá
      // `proveedorActivo()` haría que el log afirmara que salió por SendGrid
      // un correo que salió por Resend — y el log es lo único con lo que se
      // diagnostica un correo que no llegó.
      const { messageId, proveedor } = await enviarConProveedor(mailOptions)

      // "Aceptado", no "enviado". Todos estos proveedores contestan "lo
      // recibí, después veré qué hago": el rebote, el descarte por lista de
      // supresión y el bloqueo ocurren DESPUÉS y por otro canal.
      //
      // Decía "✅ Email enviado correctamente" y eso engañó de verdad: el
      // 18/09/2026 un correo figuraba así en los logs mientras SendGrid lo tenía
      // en `Dropped` porque la dirección estaba suprimida por rebotes previos.
      //
      // Lo que realmente pasó llega por el webhook de eventos del proveedor,
      // que registra los fallos como error.
      logger.info('📨 Email aceptado por el proveedor', {
        proveedor,
        messageId,
      })

      return {
        success: true,
        messageId: messageId || null,
        accepted: [mailOptions.to],
        rejected: [],
        response: `${proveedor}: aceptado`,
        attempt,
      }
    } catch (error) {
      lastError = error

      logger.error('❌ Intento de email fallido', {
        attempt,
        maxRetries,
        to: mailOptions.to,
        subject: mailOptions.subject,
        message: error.message,
        code: error.code,
      })

      // Credenciales rotas, pedido mal armado o envío pausado por
      // reputación: reintentar da la misma falla tres veces y demora la
      // respuesta sin ganar nada. Qué entra en esta categoría lo decide
      // emailProviders.js, que es quien traduce el error de cada proveedor.
      if (!esReintentable(error.code)) {
        logger.error('🔒 Falla definitiva de envío — no se reintenta', {
          code: error.code,
          details: error.message,
        })

        return {
          success: false,
          error: error.code,
          details: error.message,
          code: error.code,
        }
      }

      if (attempt < maxRetries) {
        const delay = Math.min(1000 * 2 ** attempt, 10000)

        logger.info('⏳ Reintentando envío de email', {
          delay,
          nextAttempt: attempt + 1,
        })

        await new Promise(resolve => setTimeout(resolve, delay))
      }
    }
  }

  return {
    success: false,
    error: lastError?.code || 'UNKNOWN_EMAIL_ERROR',
    details: lastError?.message || 'Se agotaron los reintentos sin una causa identificada',
    code: lastError?.code || null,
    attempts: maxRetries,
  }
}

// =====================================================
// MEDICIÓN DE ENVÍOS Y TOPE DE MARKETING
// =====================================================
//
// Cada correo que sale a nombre de un comercio lo paga Henkart, así que se cuenta
// por comercio y por mes en AiUsage. Contar NUNCA frena un correo: si la base no
// responde, el envío sigue y solo se pierde la marca.
//
// El único correo con tope es el de marketing (category: 'marketing'). El cupo se
// toma ANTES de enviar, con un incremento condicionado, para que dos envíos
// simultáneos no pasen el tope; si el envío falla, se devuelve.

export const MARKETING_EMAIL_CAP_REACHED = 'MARKETING_EMAIL_CAP_REACHED'

// =====================================================
// CUPO DIARIO DEL PROVEEDOR
// =====================================================
//
// El proveedor tiene un tope de correos por día para toda la plataforma (el plan
// gratis de Resend: 100). Pasado el tope rechaza todo por igual, y entonces una
// tanda de recuperaciones de carrito podía dejar sin salir la recuperación de
// contraseña o la confirmación de una compra.
//
// Ahora el marketing puede usar solo una parte del día (EMAIL_MARKETING_DAILY_SHARE,
// 70% por defecto). Lo que queda se guarda para los demás correos, que salen siempre.
// El marketing que no entra espera al día siguiente: no se pierde.
//
// EMAIL_DAILY_LIMIT es el tope del plan contratado; en 0 no hay reserva (un plan sin
// tope diario). El día se cuenta en UTC.
//
// El conteo vive en la base y no en memoria: el servidor se reinicia cada vez que se
// despierta, y un contador por proceso volvería a cero varias veces por día.

export const EMAIL_DAILY_QUOTA_RESERVED = 'EMAIL_DAILY_QUOTA_RESERVED'

const readEnvNonNegative = (name, fallback) => {
  const raw = String(process.env[name] ?? '').trim()
  const value = raw === '' ? NaN : Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

export const getEmailDailyLimit = () => Math.floor(readEnvNonNegative('EMAIL_DAILY_LIMIT', 100))

const getMarketingDailyShare = () =>
  Math.min(1, readEnvNonNegative('EMAIL_MARKETING_DAILY_SHARE', 0.7))

/** Hasta cuántos correos del día puede llegar el marketing. Infinity sin tope diario. */
const getMarketingDailyCeiling = () => {
  const limite = getEmailDailyLimit()
  return limite > 0 ? Math.floor(limite * getMarketingDailyShare()) : Infinity
}

const emailDay = (now = new Date()) => now.toISOString().slice(0, 10)

/** Cuándo empieza el día siguiente, en UTC: cuando el marketing vuelve a tener lugar. */
export const getNextEmailDayStart = (now = new Date()) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))

const emailsSentToday = async () => {
  const dia = emailDay()
  const fila = await AiPlatformUsage.findOne({ period: dia.slice(0, 7) })
    .select(`emailSendsByDay.${dia}`)
    .lean()
  return Number(fila?.emailSendsByDay?.[dia] || 0)
}

/**
 * Si el marketing de hoy ya usó su parte del cupo. Sirve para no gastar IA en armar un
 * mensaje que no va a salir; el que decide de verdad es sendEmail. Sin poder leer el
 * conteo, no frena: un correo de más es mejor que una venta perdida.
 */
export const isMarketingEmailHeldToday = async () => {
  const techo = getMarketingDailyCeiling()
  if (techo === Infinity || !baseLista()) return false

  try {
    return (await emailsSentToday()) >= techo
  } catch (error) {
    logger.warn('[EMAIL] No se pudo leer el cupo diario de correo', { error: error.message })
    return false
  }
}

/**
 * Avisa una sola vez por día al cruzar cada escalón: recibe el valor que devolvió el
 * incremento, y solo un envío puede ser el que lo iguala.
 */
const avisarCupoDelDia = (dia, enviados) => {
  const limite = getEmailDailyLimit()
  if (limite <= 0) return

  if (enviados === getMarketingDailyCeiling() && enviados < limite) {
    logger.warn('[EMAIL] El marketing de hoy usó su parte del cupo; sigue mañana', {
      dia,
      enviados,
      limite,
    })
  }
  if (enviados === limite) {
    logger.error('[EMAIL] Se llegó al cupo diario del proveedor', {
      dia,
      limite,
      nota: 'Lo que siga hoy depende de que el proveedor lo acepte o del respaldo. Si pasa seguido, hay que subir de plan y EMAIL_DAILY_LIMIT.',
    })
  }
}

/** Cuenta un correo que salió (los que no son de marketing, que no reservan lugar). */
const contarEnvioDelDia = async () => {
  const dia = emailDay()
  const campo = `emailSendsByDay.${dia}`
  const fila = await AiPlatformUsage.findOneAndUpdate(
    { period: dia.slice(0, 7) },
    { $inc: { [campo]: 1 }, $setOnInsert: { period: dia.slice(0, 7) } },
    { upsert: true, returnDocument: 'after', projection: { [campo]: 1 } },
  ).lean()

  avisarCupoDelDia(dia, Number(fila?.emailSendsByDay?.[dia] || 0))
}

/**
 * Toma un lugar del día para un correo de marketing en el mismo paso que mira si queda.
 * Leer y después contar dejaba que varios envíos a la vez vieran el mismo conteo y
 * pasaran juntos, comiéndose lo guardado para las compras. Igual que el tope del mes:
 * con el día lleno el filtro no encuentra la fila, el upsert intenta crear otra del
 * mismo mes y choca con el índice único.
 *
 * Devuelve el día tomado (para devolverlo si el envío falla), false si no queda lugar,
 * o null si no hay tope o no se pudo contar: en ese caso sale igual y se cuenta al salir.
 */
const tomarLugarDelDia = async () => {
  const techo = getMarketingDailyCeiling()
  if (techo === Infinity || !baseLista()) return null
  if (techo <= 0) return false

  const dia = emailDay()
  const campo = `emailSendsByDay.${dia}`
  const tomar = upsert =>
    AiPlatformUsage.findOneAndUpdate(
      {
        period: dia.slice(0, 7),
        $or: [{ [campo]: { $lt: techo } }, { [campo]: { $exists: false } }],
      },
      { $inc: { [campo]: 1 } },
      { upsert, returnDocument: 'after', projection: { [campo]: 1 } },
    ).lean()

  try {
    let fila
    try {
      fila = await tomar(true)
    } catch (error) {
      if (error?.code !== 11000) throw error
      // El choque también pasa si otro envío creó la fila del mes en el mismo instante,
      // con lugar todavía. Con la fila ya creada, sin upsert la respuesta es exacta:
      // null es que el día está lleno.
      fila = await tomar(false)
      if (!fila) return false
    }

    avisarCupoDelDia(dia, Number(fila?.emailSendsByDay?.[dia] || 0))
    return dia
  } catch (error) {
    logger.warn('[EMAIL] No se pudo reservar el lugar del día; se envía igual', {
      error: error.message,
    })
    return null
  }
}

const devolverLugarDelDia = async dia => {
  if (!dia) return
  const campo = `emailSendsByDay.${dia}`
  await AiPlatformUsage.updateOne(
    { period: dia.slice(0, 7), [campo]: { $gt: 0 } },
    { $inc: { [campo]: -1 } },
  ).catch(error => {
    logger.warn('[EMAIL] No se pudo devolver el lugar del día', { error: error.message })
  })
}

const comercioDelEnvio = tenantConfig => {
  const id = String(tenantConfig?.tenantId || tenantConfig?._id || '').trim()
  return mongoose.isValidObjectId(id) ? id : null
}

const baseLista = () => mongoose.connection.readyState === 1

const contarEnvio = tenantId =>
  AiUsage.updateOne(
    { tenantId, period: getCurrentPeriod() },
    { $inc: { emailSends: 1 } },
    { upsert: true },
  ).setOptions({ tenantId })

/**
 * Toma un envío del tope de marketing del mes. false = no queda.
 *
 * El filtro solo encuentra el documento si queda lugar; si existe y está lleno, el
 * upsert intenta crear otro y choca con el índice único (tenantId, period): ese
 * E11000 es la respuesta "no queda", no un error. Un documento sin el campo
 * cuenta como cero.
 */
const tomarCupoDeMarketing = async tenantId => {
  const tope = getMarketingEmailMonthlyCap()
  if (tope <= 0) return false

  try {
    await AiUsage.findOneAndUpdate(
      {
        tenantId,
        period: getCurrentPeriod(),
        $or: [{ marketingEmailSends: { $lt: tope } }, { marketingEmailSends: { $exists: false } }],
      },
      { $inc: { marketingEmailSends: 1 } },
      { upsert: true },
    ).setOptions({ tenantId })
    return true
  } catch (error) {
    if (error?.code === 11000) return false
    throw error
  }
}

const devolverCupoDeMarketing = tenantId =>
  AiUsage.updateOne(
    { tenantId, period: getCurrentPeriod(), marketingEmailSends: { $gt: 0 } },
    { $inc: { marketingEmailSends: -1 } },
  ).setOptions({ tenantId })

/**
 * Si el comercio ya usó todo el correo de marketing del mes. Sirve para no gastar
 * IA en armar un mensaje que no va a salir; el que decide de verdad es sendEmail.
 */
export const isMarketingEmailCapReached = async tenantConfig => {
  const tenantId = comercioDelEnvio(tenantConfig)
  if (!tenantId || !baseLista()) return false

  const tope = getMarketingEmailMonthlyCap()
  if (tope <= 0) return true

  try {
    const fila = await AiUsage.findOne({ tenantId, period: getCurrentPeriod() })
      .select('marketingEmailSends')
      .setOptions({ tenantId })
      .lean()
    return Number(fila?.marketingEmailSends || 0) >= tope
  } catch (error) {
    logger.warn('[EMAIL] No se pudo leer el tope de marketing', {
      tenantId,
      error: error.message,
    })
    return false
  }
}

export const sendEmail = async ({
  to,
  subject,
  html,
  text = '',
  tenantConfig = {},
  from = null,
  replyTo = null,
  attachments = [],
  maxRetries = 3,
  tenantName = null,
  // 'transactional' (por defecto) o 'marketing'. Solo el marketing tiene tope.
  category = 'transactional',
  // Encabezados extra del mensaje (List-Unsubscribe).
  headers = null,
}) => {
  const validTo = validateEmail(to)

  if (!validTo) {
    return {
      success: false,
      error: 'INVALID_RECIPIENT_EMAIL',
      details: `Email inválido: ${to}`,
    }
  }

  const mailOptions = {
    from: from || getFromAddress(tenantConfig),
    to: validTo,
    subject,
    html,
    text,
    replyTo: replyTo || getReplyTo(tenantConfig),
    attachments: Array.isArray(attachments) ? attachments : [],
    headers,

    // Sólo lo usa el driver de SES. Es lo que hace que la reputación se mida
    // por comercio y no por cuenta, así una tienda con la lista sucia no
    // pause el envío de todas las demás. Los otros proveedores lo ignoran.
    //
    // Se deriva del comercio en vez de depender de que cada punto de envío se
    // acuerde de pasarlo: hay una docena de lugares que mandan correo, y el
    // que se olvidara volvería a la reputación compartida sin que nada
    // avisara.
    //
    // Un `from` explícito ya no lo anula. Antes sí, porque el inquilino sólo
    // servía para la identidad propia del comercio; ahora el driver asocia la
    // identidad que de verdad se vaya a usar, sea cual sea, y si no puede
    // envía sin inquilino en vez de fallar.
    tenantName: sanitizeString(tenantName) || resolveTenantName(tenantConfig),
  }

  Object.keys(mailOptions).forEach(key => {
    if (mailOptions[key] === undefined || mailOptions[key] === null || mailOptions[key] === '') {
      delete mailOptions[key]
    }
  })

  // Antes que el tope del comercio: si hoy no sale, no le gasta un lugar del mes.
  const lugarDelDia = category === 'marketing' ? await tomarLugarDelDia() : null
  if (lugarDelDia === false) {
    logger.info(
      '[EMAIL] Marketing en espera: el resto del cupo de hoy queda para los demás correos',
    )
    return {
      success: false,
      error: EMAIL_DAILY_QUOTA_RESERVED,
      code: EMAIL_DAILY_QUOTA_RESERVED,
      statusCode: 429,
      details:
        'Lo que queda del cupo de correo de hoy se guarda para los correos de las compras y las cuentas. Este sale a partir de mañana.',
    }
  }

  const tenantId = baseLista() ? comercioDelEnvio(tenantConfig) : null
  let cupoTomado = false

  if (tenantId && category === 'marketing') {
    let sinCupo = false

    try {
      cupoTomado = await tomarCupoDeMarketing(tenantId)
      sinCupo = !cupoTomado
    } catch (error) {
      // Sin poder contar, el correo sale: un envío de más cuesta fracciones de
      // centavo; una recuperación de carrito que no sale puede ser una venta.
      logger.warn('[EMAIL] No se pudo tomar el cupo de marketing; se envía igual', {
        tenantId,
        error: error.message,
      })
    }

    if (sinCupo) {
      await devolverLugarDelDia(lugarDelDia)
      logger.info('[EMAIL] Tope mensual de correos de marketing alcanzado', { tenantId })
      return {
        success: false,
        error: MARKETING_EMAIL_CAP_REACHED,
        code: MARKETING_EMAIL_CAP_REACHED,
        statusCode: 429,
        details:
          getMarketingEmailMonthlyCap() > 0
            ? `Se usaron los ${getMarketingEmailMonthlyCap().toLocaleString('es-AR')} correos de marketing incluidos este mes. Se renuevan el mes que viene; los correos de las compras siguen saliendo.`
            : 'El correo de marketing no está habilitado. Los correos de las compras siguen saliendo.',
      }
    }
  }

  const result = await sendWithRetry(mailOptions, maxRetries)

  // El de marketing que reservó lugar ya está contado; si no salió, lo devuelve.
  if (!result?.success) {
    await devolverLugarDelDia(lugarDelDia)
  } else if (!lugarDelDia && baseLista()) {
    await contarEnvioDelDia().catch(error => {
      logger.warn('[EMAIL] No se pudo contar el envío en el cupo del día', {
        error: error.message,
      })
    })
  }

  if (tenantId) {
    let marca = null
    if (result?.success) marca = contarEnvio(tenantId)
    else if (cupoTomado) marca = devolverCupoDeMarketing(tenantId)

    await marca?.catch(error => {
      logger.warn('[EMAIL] No se pudo registrar el envío en el contador del mes', {
        tenantId,
        error: error.message,
      })
    })
  }

  return result
}

// =====================================================
// HTML BUILDERS
// =====================================================

const buildHeaderHtml = ({ storeName, logoUrl, primaryColor, subtitle }) => {
  return `
    <tr>
      <td style="background: ${primaryColor}; padding: 34px 30px; text-align: center;">
        ${
          logoUrl
            ? `
              <img src="${escapeHtml(logoUrl)}"
                   alt="${escapeHtml(storeName)}"
                   style="max-width: 160px; max-height: 70px; margin-bottom: 18px;"
              />
            `
            : ''
        }

        <h1 style="color: #ffffff; margin: 0; font-size: 28px; font-weight: 700;">
          ${escapeHtml(storeName)}
        </h1>

        ${
          subtitle
            ? `
              <p style="color: rgba(255,255,255,0.92); margin: 10px 0 0 0; font-size: 16px;">
                ${escapeHtml(subtitle)}
              </p>
            `
            : ''
        }
      </td>
    </tr>
  `
}

const buildItemsHtml = ({ items, totals }) => {
  if (!items.length) {
    return `
      <tr>
        <td style="padding: 15px; color: #666;">
          No hay productos disponibles para mostrar.
        </td>
      </tr>
    `
  }

  return items
    .map(item => {
      const imageUrl = extractImageUrl(item.image)
      const safeTitle = escapeHtml(item.title)

      const attributesObject = mapToObject(item.selectedAttributes)

      const attributes = Object.entries(attributesObject)
        .map(([key, value]) => {
          return `${escapeHtml(key)}: ${escapeHtml(value)}`
        })
        .join(' · ')

      const imageHtml = imageUrl
        ? `
          <img src="${escapeHtml(imageUrl)}"
               alt="${safeTitle}"
               style="width: 80px; height: 80px; object-fit: cover; border-radius: 8px; border: 1px solid #e0e0e0;"
          />
        `
        : `
          <div style="width: 80px; height: 80px; border-radius: 8px; border: 1px solid #e0e0e0; background: #f3f4f6; display: table-cell; vertical-align: middle; text-align: center; color: #999; font-size: 12px;">
            Sin imagen
          </div>
        `

      const hasDiscount = Number(item.originalPrice || 0) > Number(item.price || 0)

      return `
        <tr>
          <td style="padding: 15px; border-bottom: 1px solid #e0e0e0; width: 80px;">
            ${imageHtml}
          </td>

          <td style="padding: 15px; border-bottom: 1px solid #e0e0e0;">
            <div style="font-weight: 600; color: #333; font-size: 16px;">
              ${safeTitle}
            </div>

            ${
              item.variantSku
                ? `<div style="color: #777; font-size: 13px; margin-top: 4px;">SKU: ${escapeHtml(item.variantSku)}</div>`
                : ''
            }

            ${
              attributes
                ? `<div style="color: #777; font-size: 13px; margin-top: 4px;">${attributes}</div>`
                : ''
            }

            <div style="color: #666; font-size: 14px; margin-top: 4px;">
              Cantidad: ${item.quantity} × ${
                hasDiscount
                  ? `
                    <span style="text-decoration: line-through; color: #999;">
                      ${formatMoney(item.originalPrice, totals.currency)}
                    </span>
                    <strong>${formatMoney(item.price, totals.currency)}</strong>
                  `
                  : formatMoney(item.price, totals.currency)
              }
            </div>
          </td>

          <td style="padding: 15px; border-bottom: 1px solid #e0e0e0; text-align: right; font-weight: 600; color: #333;">
            ${formatMoney(item.subtotal, totals.currency)}
          </td>
        </tr>
      `
    })
    .join('')
}

const buildTotalsHtml = ({ totals, primaryColor }) => {
  const hasDiscount = totals.discount > 0

  return `
    <div style="background-color: #f8f9fa; border-radius: 8px; padding: 20px; margin-bottom: 30px;">
      <table width="100%" style="font-size: 16px; border-collapse: collapse;">
        <tr>
          <td style="padding: 8px 0; color: #666;">Subtotal</td>
          <td style="padding: 8px 0; text-align: right; font-weight: 500;">
            ${formatMoney(totals.subtotal, totals.currency)}
          </td>
        </tr>

        ${
          hasDiscount
            ? `
              <tr>
                <td style="padding: 8px 0; color: #16a34a;">Descuento</td>
                <td style="padding: 8px 0; text-align: right; color: #16a34a; font-weight: 600;">
                  -${formatMoney(totals.discount, totals.currency)}
                </td>
              </tr>
            `
            : ''
        }

        <tr>
          <td colspan="2" style="border-top: 2px solid ${primaryColor}; height: 10px;"></td>
        </tr>

        <tr>
          <td style="padding: 15px 0; font-weight: 700; font-size: 18px; color: #333;">Total</td>
          <td style="padding: 15px 0; text-align: right; font-weight: 700; font-size: 20px; color: ${primaryColor};">
            ${formatMoney(totals.total, totals.currency)}
          </td>
        </tr>
      </table>
    </div>
  `
}

const buildShippingHtml = shippingAddress => {
  return `
    <div style="background-color: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 20px; margin-bottom: 30px;">
      <h3 style="margin: 0 0 12px 0; color: #333; font-size: 16px;">
        Datos de entrega
      </h3>

      <p style="margin: 4px 0; color: #555;">
        <strong>Cliente:</strong> ${escapeHtml(
          `${shippingAddress.firstName} ${shippingAddress.lastName}`.trim(),
        )}
      </p>

      ${
        shippingAddress.email
          ? `<p style="margin: 4px 0; color: #555;"><strong>Email:</strong> ${escapeHtml(shippingAddress.email)}</p>`
          : ''
      }

      ${
        shippingAddress.phone
          ? `<p style="margin: 4px 0; color: #555;"><strong>Teléfono:</strong> ${escapeHtml(shippingAddress.phone)}</p>`
          : ''
      }

      ${
        shippingAddress.address
          ? `<p style="margin: 4px 0; color: #555;"><strong>Dirección:</strong> ${escapeHtml(shippingAddress.address)}</p>`
          : ''
      }

      ${
        shippingAddress.city
          ? `<p style="margin: 4px 0; color: #555;"><strong>Ciudad:</strong> ${escapeHtml(shippingAddress.city)}</p>`
          : ''
      }

      ${
        shippingAddress.zipCode
          ? `<p style="margin: 4px 0; color: #555;"><strong>CP:</strong> ${escapeHtml(shippingAddress.zipCode)}</p>`
          : ''
      }

      ${
        shippingAddress.province
          ? `<p style="margin: 4px 0; color: #555;"><strong>Provincia:</strong> ${escapeHtml(shippingAddress.province)}</p>`
          : ''
      }

      ${
        shippingAddress.country
          ? `<p style="margin: 4px 0; color: #555;"><strong>País:</strong> ${escapeHtml(shippingAddress.country)}</p>`
          : ''
      }
    </div>
  `
}

const buildFooterHtml = ({ storeName, supportEmail, storeUrl }) => {
  return `
    <p style="color: #999; font-size: 14px; text-align: center; margin-top: 40px; line-height: 1.6;">
      ${
        supportEmail
          ? `Si tenés preguntas, escribinos a <a href="mailto:${escapeHtml(supportEmail)}" style="color: #666;">${escapeHtml(supportEmail)}</a>.<br />`
          : ''
      }

      ${
        storeUrl
          ? `<a href="${escapeHtml(storeUrl)}" style="color: #666; text-decoration: none;">${escapeHtml(storeUrl)}</a><br />`
          : ''
      }

      <strong>${escapeHtml(storeName)}</strong> © ${new Date().getFullYear()}
    </p>
  `
}

// =====================================================
// EMAIL AL COMPRADOR
// =====================================================

// El artículo 34 de la Ley 24.240 obliga a informar el derecho de arrepentimiento por
// escrito y de forma visible en los documentos de la venta.
const WITHDRAWAL_NOTICE =
  'Tenés 10 días corridos para arrepentirte de la compra, desde que recibís el producto, sin gastos para vos. Podés pedirlo con el "Botón de arrepentimiento" que está al pie de la tienda.'

export const sendOrderConfirmationEmail = async (
  order,
  recipientEmail = null,
  tenantConfig = {},
  context = {},
) => {
  const safeOrder = normalizeObject(order)

  const to = getBuyerEmail({
    recipientEmail,
    order: safeOrder,
    payer: context?.payer,
    user: context?.user,
  })

  logger.info('🚀 Preparando email de confirmación al cliente', {
    orderId: safeOrder?._id?.toString?.() || safeOrder?.id || null,
    recipientEmail,
    resolvedEmail: to,
    hasPayerEmail: Boolean(context?.payer?.email),
    hasUserEmail: Boolean(context?.user?.email),
  })

  if (!to) {
    logger.error('❌ Email cliente inválido o ausente', {
      recipientEmail,
      shippingEmail: safeOrder?.shippingAddress?.email,
      customerEmail: safeOrder?.customerSnapshot?.email,
      payerEmail: safeOrder?.paymentIntent?.payerEmail,
      contextPayerEmail: context?.payer?.email,
      contextUserEmail: context?.user?.email,
    })

    return {
      success: false,
      error: 'INVALID_CLIENT_EMAIL',
    }
  }

  const storeName = getStoreName(tenantConfig)
  const primaryColor = getPrimaryColor(tenantConfig)
  const logoUrl = getLogoUrl(tenantConfig)
  const storeUrl = getStoreUrl(tenantConfig)
  const supportEmail = getSupportEmail(tenantConfig)

  const orderNumber = normalizeOrderId(safeOrder)
  const items = normalizeOrderItems(safeOrder)
  const totals = normalizeOrderTotals(safeOrder)
  const shippingAddress = normalizeShippingAddress(safeOrder)

  const itemsHtml = buildItemsHtml({ items, totals })
  const totalsHtml = buildTotalsHtml({ totals, primaryColor })
  const shippingHtml = buildShippingHtml(shippingAddress)
  const footerHtml = buildFooterHtml({ storeName, supportEmail, storeUrl })

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>Confirmación de compra - ${escapeHtml(storeName)}</title>
      </head>

      <body style="margin: 0; padding: 0; background-color: #f4f4f4; font-family: Arial, Helvetica, sans-serif;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f4f4f4; padding: 20px 0;">
          <tr>
            <td align="center">
              <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
                ${buildHeaderHtml({
                  storeName,
                  logoUrl,
                  primaryColor,
                  subtitle: `Orden #${orderNumber}`,
                })}

                <tr>
                  <td style="padding: 40px 30px;">
                    <p style="color: #333; font-size: 16px; line-height: 1.6; margin-bottom: 30px;">
                      Hola <strong>${escapeHtml(shippingAddress.firstName || 'Cliente')}</strong>,<br />
                      Tu compra fue confirmada correctamente. Ya estamos procesando tu orden.
                    </p>

                    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 30px; border-collapse: collapse;">
                      ${itemsHtml}
                    </table>

                    ${totalsHtml}
                    ${shippingHtml}
                    <p style="color: #333; font-size: 13px; line-height: 1.6; margin-top: 24px;">
                      <strong>${WITHDRAWAL_NOTICE}</strong>
                    </p>
                    ${footerHtml}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
    </html>
  `

  const text = `${buildPlainTextSummary({
    orderNumber,
    items,
    totals,
    shippingAddress,
    storeName,
  })}\n\n${WITHDRAWAL_NOTICE}`

  return sendEmail({
    to,
    subject: `Confirmación de compra #${orderNumber} | ${storeName}`,
    html,
    text,
    tenantConfig,
    maxRetries: 3,
  })
}

// =====================================================
// EMAIL AL ADMIN
// =====================================================

export const sendAdminNotificationEmail = async (
  order,
  recipientAdminEmail = null,
  tenantConfig = {},
) => {
  const safeOrder = normalizeObject(order)

  const to = getAdminEmail(recipientAdminEmail, tenantConfig)

  logger.info('🚀 Preparando email de nueva venta al admin', {
    orderId: safeOrder?._id?.toString?.() || safeOrder?.id || null,
    recipientAdminEmail,
    tenantAdminEmail: tenantConfig?.adminEmail,
    developmentFallbackConfigured: !isProd && Boolean(validateEmail(process.env.ADMIN_EMAIL)),
    resolvedEmail: to,
  })

  if (!to) {
    logger.warn('⚠️ No hay email de admin configurado', {
      recipientAdminEmail,
      tenantAdminEmail: tenantConfig?.adminEmail,
      developmentFallbackConfigured: !isProd && Boolean(validateEmail(process.env.ADMIN_EMAIL)),
    })

    return {
      success: false,
      error: 'ADMIN_EMAIL_NOT_CONFIGURED',
    }
  }

  const storeName = getStoreName(tenantConfig)
  const primaryColor = getPrimaryColor(tenantConfig)
  const logoUrl = getLogoUrl(tenantConfig)
  const storeUrl = getStoreUrl(tenantConfig)
  const supportEmail = getSupportEmail(tenantConfig)

  const orderNumber = normalizeOrderId(safeOrder)
  const items = normalizeOrderItems(safeOrder)
  const totals = normalizeOrderTotals(safeOrder)
  const shippingAddress = normalizeShippingAddress(safeOrder)

  const itemsSummary = items.length
    ? items
        .map(item => {
          return `${escapeHtml(item.title)} x${item.quantity} = ${formatMoney(
            item.subtotal,
            totals.currency,
          )}`
        })
        .join('<br />')
    : 'Sin productos disponibles para mostrar'

  const shippingHtml = buildShippingHtml(shippingAddress)
  const footerHtml = buildFooterHtml({ storeName, supportEmail, storeUrl })

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>Nueva venta - ${escapeHtml(storeName)}</title>
      </head>

      <body style="background-color: #f4f4f4; margin: 0; padding: 20px; font-family: Arial, Helvetica, sans-serif;">
        <table width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td align="center">
              <table width="650" cellpadding="0" cellspacing="0" style="background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 8px rgba(0,0,0,0.08);">
                ${buildHeaderHtml({
                  storeName,
                  logoUrl,
                  primaryColor,
                  subtitle: `Nueva venta #${orderNumber}`,
                })}

                <tr>
                  <td style="padding: 30px;">
                    <h2 style="color: ${primaryColor}; border-bottom: 2px solid ${primaryColor}; padding-bottom: 10px; margin-top: 0;">
                      Nueva orden de venta
                    </h2>

                    <div style="background: #f8f9fa; padding: 20px; border-radius: 8px; margin: 20px 0;">
                      <table width="100%" style="font-size: 15px; border-collapse: collapse;">
                        <tr>
                          <td style="padding: 8px 0;"><strong>Orden:</strong></td>
                          <td style="padding: 8px 0; text-align: right;">#${escapeHtml(orderNumber)}</td>
                        </tr>

                        <tr>
                          <td style="padding: 8px 0;"><strong>Total:</strong></td>
                          <td style="padding: 8px 0; text-align: right; font-size: 20px; color: ${primaryColor}; font-weight: bold;">
                            ${formatMoney(totals.total, totals.currency)}
                          </td>
                        </tr>

                        ${
                          totals.discount > 0
                            ? `
                              <tr>
                                <td style="padding: 8px 0;"><strong>Descuento:</strong></td>
                                <td style="padding: 8px 0; text-align: right; color: #16a34a; font-weight: bold;">
                                  -${formatMoney(totals.discount, totals.currency)}
                                </td>
                              </tr>
                            `
                            : ''
                        }

                        <tr>
                          <td style="padding: 8px 0;"><strong>Cliente:</strong></td>
                          <td style="padding: 8px 0; text-align: right;">
                            ${escapeHtml(`${shippingAddress.firstName} ${shippingAddress.lastName}`.trim())}
                          </td>
                        </tr>

                        ${
                          shippingAddress.email
                            ? `
                              <tr>
                                <td style="padding: 8px 0;"><strong>Email cliente:</strong></td>
                                <td style="padding: 8px 0; text-align: right;">
                                  <a href="mailto:${escapeHtml(shippingAddress.email)}" style="color: ${primaryColor};">
                                    ${escapeHtml(shippingAddress.email)}
                                  </a>
                                </td>
                              </tr>
                            `
                            : ''
                        }

                        ${
                          shippingAddress.phone
                            ? `
                              <tr>
                                <td style="padding: 8px 0;"><strong>Teléfono:</strong></td>
                                <td style="padding: 8px 0; text-align: right;">
                                  ${escapeHtml(shippingAddress.phone)}
                                </td>
                              </tr>
                            `
                            : ''
                        }
                      </table>
                    </div>

                    <div style="margin: 20px 0;">
                      <h3 style="color: #333; margin-bottom: 15px;">Items vendidos:</h3>
                      <p style="color: #666; line-height: 1.6; background: #fff; padding: 15px; border-radius: 4px; border: 1px solid #e0e0e0;">
                        ${itemsSummary}
                      </p>
                    </div>

                    ${shippingHtml}
                    ${footerHtml}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
    </html>
  `

  const text = buildPlainTextSummary({
    orderNumber,
    items,
    totals,
    shippingAddress,
    storeName,
  })

  return sendEmail({
    to,
    subject: `Nueva venta #${orderNumber} - ${formatMoney(
      totals.total,
      totals.currency,
    )} | ${storeName}`,
    html,
    text,
    tenantConfig,
    maxRetries: 2,
  })
}

// =====================================================
// EMAILS DE CICLO DE VIDA DE ORDEN
// =====================================================

const buildOrderStatusEmailHtml = ({
  storeName,
  logoUrl,
  primaryColor,
  storeUrl,
  supportEmail,
  orderNumber,
  firstName,
  headline,
  bodyHtml,
}) => {
  const footerHtml = buildFooterHtml({ storeName, supportEmail, storeUrl })

  return `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>${escapeHtml(headline)} - ${escapeHtml(storeName)}</title>
      </head>

      <body style="margin: 0; padding: 0; background-color: #f4f4f4; font-family: Arial, Helvetica, sans-serif;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f4f4f4; padding: 20px 0;">
          <tr>
            <td align="center">
              <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
                ${buildHeaderHtml({
                  storeName,
                  logoUrl,
                  primaryColor,
                  subtitle: `Orden #${orderNumber}`,
                })}

                <tr>
                  <td style="padding: 40px 30px;">
                    <p style="color: #333; font-size: 16px; line-height: 1.6; margin-bottom: 30px;">
                      Hola <strong>${escapeHtml(firstName)}</strong>,
                    </p>

                    ${bodyHtml}

                    ${footerHtml}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
    </html>
  `
}

const resolveOrderStatusEmailRecipient = ({ order, recipientEmail, context }) => {
  return getBuyerEmail({
    recipientEmail,
    order: normalizeObject(order),
    payer: context?.payer,
    user: context?.user,
  })
}

export const sendOrderShippedEmail = async (
  order,
  recipientEmail = null,
  tenantConfig = {},
  context = {},
) => {
  const safeOrder = normalizeObject(order)

  const to = resolveOrderStatusEmailRecipient({
    order: safeOrder,
    recipientEmail,
    context,
  })

  if (!to) {
    return { success: false, error: 'INVALID_CLIENT_EMAIL' }
  }

  const storeName = getStoreName(tenantConfig)
  const primaryColor = getPrimaryColor(tenantConfig)
  const logoUrl = getLogoUrl(tenantConfig)
  const storeUrl = getStoreUrl(tenantConfig)
  const supportEmail = getSupportEmail(tenantConfig)
  const orderNumber = normalizeOrderId(safeOrder)
  const shippingAddress = normalizeShippingAddress(safeOrder)

  const trackingNumber = sanitizeString(
    safeOrder?.shipment?.trackingNumber || safeOrder?.trackingNumber,
  )
  const carrier = sanitizeString(safeOrder?.shipment?.carrier || safeOrder?.carrier)

  const trackingHtml = trackingNumber
    ? `
      <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 20px; margin: 20px 0;">
        <h3 style="margin: 0 0 12px 0; color: #166534; font-size: 16px;">
          Datos de envío
        </h3>
        ${carrier ? `<p style="margin: 4px 0; color: #555;"><strong>Transporte:</strong> ${escapeHtml(carrier)}</p>` : ''}
        <p style="margin: 4px 0; color: #555;"><strong>Código de seguimiento:</strong> ${escapeHtml(trackingNumber)}</p>
      </div>
    `
    : ''

  const bodyHtml = `
    <p style="color: #333; font-size: 16px; line-height: 1.6;">
      Tu orden <strong>#${escapeHtml(orderNumber)}</strong> fue despachada y está en camino.
    </p>
    ${trackingHtml}
    <p style="color: #666; font-size: 14px; line-height: 1.6; margin-top: 20px;">
      Te avisaremos cuando tu pedido haya sido entregado.
    </p>
  `

  const html = buildOrderStatusEmailHtml({
    storeName,
    logoUrl,
    primaryColor,
    storeUrl,
    supportEmail,
    orderNumber,
    firstName: shippingAddress.firstName,
    headline: 'Tu pedido está en camino',
    bodyHtml,
  })

  const textLines = [
    storeName,
    `Orden #${orderNumber}`,
    '',
    `Hola ${shippingAddress.firstName},`,
    'Tu orden fue despachada y está en camino.',
  ]

  if (carrier) textLines.push(`Transporte: ${carrier}`)
  if (trackingNumber) textLines.push(`Código de seguimiento: ${trackingNumber}`)

  return sendEmail({
    to,
    subject: `Tu pedido #${orderNumber} está en camino | ${storeName}`,
    html,
    text: textLines.join('\n'),
    tenantConfig,
    maxRetries: 2,
  })
}

export const sendOrderDeliveredEmail = async (
  order,
  recipientEmail = null,
  tenantConfig = {},
  context = {},
) => {
  const safeOrder = normalizeObject(order)

  const to = resolveOrderStatusEmailRecipient({
    order: safeOrder,
    recipientEmail,
    context,
  })

  if (!to) {
    return { success: false, error: 'INVALID_CLIENT_EMAIL' }
  }

  const storeName = getStoreName(tenantConfig)
  const primaryColor = getPrimaryColor(tenantConfig)
  const logoUrl = getLogoUrl(tenantConfig)
  const storeUrl = getStoreUrl(tenantConfig)
  const supportEmail = getSupportEmail(tenantConfig)
  const orderNumber = normalizeOrderId(safeOrder)
  const shippingAddress = normalizeShippingAddress(safeOrder)

  const bodyHtml = `
    <p style="color: #333; font-size: 16px; line-height: 1.6;">
      Tu orden <strong>#${escapeHtml(orderNumber)}</strong> fue entregada exitosamente.
    </p>
    <p style="color: #666; font-size: 14px; line-height: 1.6; margin-top: 20px;">
      Esperamos que disfrutes tu compra. Si tenés algún inconveniente, no dudes en contactarnos.
    </p>
    ${
      storeUrl
        ? `
        <div style="text-align: center; margin-top: 30px;">
          <a href="${escapeHtml(storeUrl)}"
             style="display: inline-block; background: ${primaryColor}; color: #ffffff; padding: 14px 32px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 16px;">
            Volver a la tienda
          </a>
        </div>
      `
        : ''
    }
  `

  const html = buildOrderStatusEmailHtml({
    storeName,
    logoUrl,
    primaryColor,
    storeUrl,
    supportEmail,
    orderNumber,
    firstName: shippingAddress.firstName,
    headline: 'Tu pedido fue entregado',
    bodyHtml,
  })

  const text = [
    storeName,
    `Orden #${orderNumber}`,
    '',
    `Hola ${shippingAddress.firstName},`,
    'Tu orden fue entregada exitosamente.',
    'Esperamos que disfrutes tu compra.',
  ].join('\n')

  return sendEmail({
    to,
    subject: `Tu pedido #${orderNumber} fue entregado | ${storeName}`,
    html,
    text,
    tenantConfig,
    maxRetries: 2,
  })
}

export const sendOrderCancelledEmail = async (
  order,
  recipientEmail = null,
  tenantConfig = {},
  context = {},
) => {
  const safeOrder = normalizeObject(order)

  const to = resolveOrderStatusEmailRecipient({
    order: safeOrder,
    recipientEmail,
    context,
  })

  if (!to) {
    return { success: false, error: 'INVALID_CLIENT_EMAIL' }
  }

  const storeName = getStoreName(tenantConfig)
  const primaryColor = getPrimaryColor(tenantConfig)
  const logoUrl = getLogoUrl(tenantConfig)
  const storeUrl = getStoreUrl(tenantConfig)
  const supportEmail = getSupportEmail(tenantConfig)
  const orderNumber = normalizeOrderId(safeOrder)
  const shippingAddress = normalizeShippingAddress(safeOrder)
  const totals = normalizeOrderTotals(safeOrder)

  const reason = sanitizeString(context?.reason)

  const bodyHtml = `
    <p style="color: #333; font-size: 16px; line-height: 1.6;">
      Tu orden <strong>#${escapeHtml(orderNumber)}</strong> por un total de
      <strong>${formatMoney(totals.total, totals.currency)}</strong> fue cancelada.
    </p>
    ${
      reason
        ? `
        <div style="background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 16px; margin: 20px 0;">
          <p style="margin: 0; color: #991b1b; font-size: 14px;">
            <strong>Motivo:</strong> ${escapeHtml(reason)}
          </p>
        </div>
      `
        : ''
    }
    <p style="color: #666; font-size: 14px; line-height: 1.6; margin-top: 20px;">
      Si tenés preguntas sobre esta cancelación, no dudes en contactarnos.
    </p>
  `

  const html = buildOrderStatusEmailHtml({
    storeName,
    logoUrl,
    primaryColor,
    storeUrl,
    supportEmail,
    orderNumber,
    firstName: shippingAddress.firstName,
    headline: 'Tu orden fue cancelada',
    bodyHtml,
  })

  const textLines = [
    storeName,
    `Orden #${orderNumber}`,
    '',
    `Hola ${shippingAddress.firstName},`,
    `Tu orden #${orderNumber} por ${formatMoney(totals.total, totals.currency)} fue cancelada.`,
  ]

  if (reason) textLines.push(`Motivo: ${reason}`)

  return sendEmail({
    to,
    subject: `Tu orden #${orderNumber} fue cancelada | ${storeName}`,
    html,
    text: textLines.join('\n'),
    tenantConfig,
    maxRetries: 2,
  })
}

export const sendOrderRefundedEmail = async (
  order,
  recipientEmail = null,
  tenantConfig = {},
  context = {},
) => {
  const safeOrder = normalizeObject(order)

  const to = resolveOrderStatusEmailRecipient({
    order: safeOrder,
    recipientEmail,
    context,
  })

  if (!to) {
    return { success: false, error: 'INVALID_CLIENT_EMAIL' }
  }

  const storeName = getStoreName(tenantConfig)
  const primaryColor = getPrimaryColor(tenantConfig)
  const logoUrl = getLogoUrl(tenantConfig)
  const storeUrl = getStoreUrl(tenantConfig)
  const supportEmail = getSupportEmail(tenantConfig)
  const orderNumber = normalizeOrderId(safeOrder)
  const shippingAddress = normalizeShippingAddress(safeOrder)
  const totals = normalizeOrderTotals(safeOrder)

  const reason = sanitizeString(context?.reason)

  const bodyHtml = `
    <p style="color: #333; font-size: 16px; line-height: 1.6;">
      Tu orden <strong>#${escapeHtml(orderNumber)}</strong> fue reembolsada.
      El monto de <strong>${formatMoney(totals.total, totals.currency)}</strong> será acreditado
      a tu medio de pago original.
    </p>
    ${
      reason
        ? `
        <div style="background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; padding: 16px; margin: 20px 0;">
          <p style="margin: 0; color: #1e40af; font-size: 14px;">
            <strong>Motivo:</strong> ${escapeHtml(reason)}
          </p>
        </div>
      `
        : ''
    }
    <p style="color: #666; font-size: 14px; line-height: 1.6; margin-top: 20px;">
      El plazo de acreditación depende de tu medio de pago y puede demorar algunos días hábiles.
      Si tenés preguntas, no dudes en contactarnos.
    </p>
  `

  const html = buildOrderStatusEmailHtml({
    storeName,
    logoUrl,
    primaryColor,
    storeUrl,
    supportEmail,
    orderNumber,
    firstName: shippingAddress.firstName,
    headline: 'Tu orden fue reembolsada',
    bodyHtml,
  })

  const textLines = [
    storeName,
    `Orden #${orderNumber}`,
    '',
    `Hola ${shippingAddress.firstName},`,
    `Tu orden #${orderNumber} fue reembolsada.`,
    `El monto de ${formatMoney(totals.total, totals.currency)} será acreditado a tu medio de pago original.`,
  ]

  if (reason) textLines.push(`Motivo: ${reason}`)

  return sendEmail({
    to,
    subject: `Tu orden #${orderNumber} fue reembolsada | ${storeName}`,
    html,
    text: textLines.join('\n'),
    tenantConfig,
    maxRetries: 2,
  })
}

// =====================================================
// DEFAULT EXPORT
// =====================================================

// =====================================================
// Emails de suscripción
// =====================================================

const SUBSCRIPTION_PLAN_LABELS = {
  free: 'Gratis',
  starter: 'Emprendedor',
  pro: 'Profesional',
}

const formatPlanLabel = plan =>
  SUBSCRIPTION_PLAN_LABELS[String(plan || '').toLowerCase()] || sanitizeString(plan) || 'Sin plan'

const formatDate = value => {
  // Sin fecha no hay fecha: `new Date(null)` es el 1/1/1970, y el correo diría
  // que el próximo cobro fue en 1969.
  if (value === null || value === undefined || value === '') return ''

  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''

  return date.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

const buildSubscriptionEmailHtml = ({ headline, intro, rows = [], ctaUrl = '', ctaLabel = '' }) => {
  const rowsHtml = rows
    .filter(([, value]) => value)
    .map(
      ([label, value]) => `
        <tr>
          <td style="padding: 8px 0; color: #64748b; font-size: 14px;">${escapeHtml(label)}</td>
          <td style="padding: 8px 0; color: #0f172a; font-size: 14px; font-weight: 600; text-align: right;">${escapeHtml(String(value))}</td>
        </tr>`,
    )
    .join('')

  const ctaHtml =
    ctaUrl && ctaLabel
      ? `
        <p style="margin: 28px 0 0;">
          <a href="${escapeHtml(ctaUrl)}"
             style="background: #0f172a; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-weight: 700; font-size: 15px; display: inline-block;">
            ${escapeHtml(ctaLabel)}
          </a>
        </p>`
      : ''

  return `
    <div style="font-family: -apple-system, Segoe UI, Roboto, Arial, sans-serif; background: #f1f5f9; padding: 32px 16px;">
      <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border-radius: 12px; padding: 32px;">
        <h1 style="margin: 0 0 16px; color: #0f172a; font-size: 22px; line-height: 1.3;">${escapeHtml(headline)}</h1>
        <p style="margin: 0; color: #475569; font-size: 15px; line-height: 1.65;">${escapeHtml(intro)}</p>
        ${rowsHtml ? `<table style="width: 100%; margin-top: 24px; border-top: 1px solid #e2e8f0;">${rowsHtml}</table>` : ''}
        ${ctaHtml}
        <p style="margin: 28px 0 0; color: #94a3b8; font-size: 13px;">Henkart</p>
      </div>
    </div>`
}

// Cada entrada recibe el objeto `data` de quien la invoca y devuelve el
// asunto y el cuerpo ya armados.
const SUBSCRIPTION_EMAIL_TEMPLATES = {
  'subscription-welcome': data => {
    const plan = formatPlanLabel(data.plan)
    const nextPayment = formatDate(data.nextPaymentDate)

    return {
      subject: `Tu suscripción al plan ${plan} está activa`,
      headline: '¡Tu suscripción está activa!',
      intro: `Activamos el plan ${plan} para ${sanitizeString(data.tenantName) || 'tu comercio'}. Ya podés usar todas las funciones incluidas.`,
      rows: [
        ['Plan', plan],
        ['Próximo pago', nextPayment],
        ['ID de suscripción', sanitizeString(data.subscriptionId)],
      ],
    }
  },

  'subscription-payment-confirmed': data => {
    const plan = formatPlanLabel(data.plan)

    return {
      subject: `Recibimos tu pago del plan ${plan}`,
      headline: 'Pago confirmado',
      intro: `Registramos el pago de la suscripción de ${sanitizeString(data.tenantName) || 'tu comercio'}. No tenés que hacer nada más.`,
      rows: [
        ['Plan', plan],
        ['Fecha de pago', formatDate(data.paymentDate)],
        ['Próximo pago', formatDate(data.nextPaymentDate)],
      ],
    }
  },

  // Cambió el precio del plan de quien ya estaba suscripto. Con `effectiveDate` es el
  // aviso de un aumento: lo paga desde esa renovación. Sin ella, una baja, que rige ya.
  'subscription-price-changed': data => {
    const plan = formatPlanLabel(data.plan)
    const proximo = formatDate(data.nextPaymentDate)
    const desde = formatDate(data.effectiveDate)
    const comercio = sanitizeString(data.tenantName) || 'tu comercio'
    const cuota = formatMoney(data.newAmountArs)
    const creditos =
      data.newCredits > 0
        ? ` Con la cuota nueva, tu plan pasa a incluir ${Number(data.newCredits).toLocaleString('es-AR')} créditos de IA por mes.`
        : ''

    return {
      subject: desde ? `Aviso: aumenta tu plan ${plan}` : `Cambia la cuota de tu plan ${plan}`,
      headline: 'Tu cuota mensual cambia',
      intro: desde
        ? `Desde el ${desde}, la cuota de la suscripción de ${comercio} pasa a ${cuota} por mes. Hasta esa fecha no cambia nada.${creditos} Si no querés seguir, podés cancelar sin costo antes de esa fecha, desde tu panel.`
        : `La cuota de la suscripción de ${comercio} pasa a ${cuota} por mes. Rige desde el próximo cobro${proximo ? `, el ${proximo}` : ''}; lo que ya pagaste no cambia. Si no querés seguir, podés cancelar la suscripción antes de esa fecha desde tu panel.`,
      rows: [
        ['Plan', plan],
        [
          desde ? 'Cuota de hoy' : 'Cuota anterior',
          data.previousAmountArs > 0 ? formatMoney(data.previousAmountArs) : '',
        ],
        ['Cuota nueva', cuota],
        desde ? ['La pagás desde', desde] : ['Próximo cobro', proximo],
      ],
      ctaUrl: sanitizeString(data.actionUrl),
      ctaLabel: 'Revisar mi suscripción',
    }
  },

  'subscription-payment-failed': data => ({
    subject: 'No pudimos procesar el pago de tu suscripción',
    headline: 'Hubo un problema con tu pago',
    intro: `No pudimos cobrar la suscripción de ${sanitizeString(data.tenantName) || 'tu comercio'}. Revisá los datos de tu tarjeta para no perder el acceso.`,
    rows: [['Motivo', sanitizeString(data.failureReason)]],
    ctaUrl: sanitizeString(data.actionUrl),
    ctaLabel: 'Revisar mi suscripción',
  }),

  'subscription-payment-reversed': data => ({
    subject: 'Se revirtió el último pago de tu suscripción',
    headline: 'Tu último pago se revirtió',
    intro: `El último cobro de la suscripción de ${sanitizeString(data.tenantName) || 'tu comercio'} se revirtió, así que el período quedó pendiente de pago. Se regulariza con el próximo cobro aprobado.`,
    rows: [['Motivo', sanitizeString(data.reversalReason)]],
    ctaUrl: sanitizeString(data.actionUrl),
    ctaLabel: 'Revisar mi suscripción',
  }),

  'subscription-paused': data => ({
    subject: 'Tu suscripción está pausada',
    headline: 'Suscripción pausada',
    intro: `La suscripción de ${sanitizeString(data.tenantName) || 'tu comercio'} está pausada en Mercado Pago, así que no va a haber próximos cobros. Para conservar tu plan, reactivala en tu cuenta de Mercado Pago, en Suscripciones.`,
    rows: [['Pagado hasta', formatDate(data.paidUntil)]],
    ctaUrl: sanitizeString(data.actionUrl),
    ctaLabel: 'Revisar mi suscripción',
  }),

  // La tienda se va a pausar: el primer aviso y el recordatorio de dos días antes.
  'store-pause-warning': data => {
    const comercio = sanitizeString(data.tenantName) || 'tu comercio'
    const fecha = formatDate(data.pauseAt)
    const motivo =
      {
        trialing: `Terminó el período de prueba de ${comercio}`,
        past_due: `No pudimos cobrar la suscripción de ${comercio}`,
      }[data.status] || `La suscripción de ${comercio} está cancelada`

    return {
      subject: `Tu tienda queda en pausa el ${fecha}`,
      headline: `Tu tienda queda en pausa el ${fecha}`,
      intro: `${motivo}. Si no hay un pago antes de esa fecha, tu tienda deja de recibir pedidos. No se borra nada: tus productos, pedidos y clientes quedan guardados, y podés seguir entrando a tu panel.`,
      rows: [['Comercio', comercio]],
      ctaUrl: sanitizeString(data.actionUrl),
      ctaLabel: 'Poner mi suscripción al día',
    }
  },

  'store-paused': data => ({
    subject: 'Tu tienda está en pausa',
    headline: 'Tu tienda está en pausa',
    intro: `${sanitizeString(data.tenantName) || 'Tu comercio'} dejó de recibir pedidos por falta de pago. No se borró nada, y quienes ya te compraron pueden ver sus pedidos. Cuando se acredite el pago de tu suscripción, la tienda se reactiva sola.`,
    ctaUrl: sanitizeString(data.actionUrl),
    ctaLabel: 'Reactivar mi tienda',
  }),

  'subscription-cancelled': data => ({
    subject: 'Tu suscripción fue cancelada',
    headline: 'Suscripción cancelada',
    intro: `Cancelamos la suscripción de ${sanitizeString(data.tenantName) || 'tu comercio'}. No vamos a hacerte más cobros. Podés volver a suscribirte cuando quieras.`,
  }),

  'subscription-cancelled-webhook': data => ({
    subject: 'Tu suscripción fue cancelada',
    headline: 'Suscripción cancelada',
    intro: `La suscripción de ${sanitizeString(data.tenantName) || 'tu comercio'} quedó cancelada. Podés volver a suscribirte cuando quieras.`,
    rows: [['Fecha de cancelación', formatDate(data.cancelDate)]],
  }),
}

/**
 * Envía un email de suscripción a partir del nombre de una plantilla.
 *
 * Los controllers de suscripción ya llamaban a esta función, pero no existía:
 * el import roto tiraba el proceso al arrancar. Una plantilla desconocida
 * devuelve un error en vez de lanzar, porque quien la llama trata el email
 * como accesorio y no debe voltear el cobro.
 */
export const sendTemplateEmail = async ({ to, template, data = {}, tenantConfig = {} }) => {
  const buildTemplate = SUBSCRIPTION_EMAIL_TEMPLATES[template]

  if (!buildTemplate) {
    logger.warn(`[EMAIL] Plantilla desconocida: ${template}`)
    return { success: false, error: 'UNKNOWN_EMAIL_TEMPLATE', details: String(template) }
  }

  const { subject, headline, intro, rows = [], ctaUrl, ctaLabel } = buildTemplate(data)

  const textLines = [
    headline,
    '',
    intro,
    ...rows.filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`),
  ]

  if (ctaUrl) textLines.push('', ctaUrl)

  return sendEmail({
    to,
    subject,
    html: buildSubscriptionEmailHtml({ headline, intro, rows, ctaUrl, ctaLabel }),
    text: textLines.join('\n'),
    tenantConfig,
    maxRetries: 2,
  })
}

export default {
  sendEmail,
  sendOrderConfirmationEmail,
  sendAdminNotificationEmail,
  sendOrderShippedEmail,
  sendOrderDeliveredEmail,
  sendOrderCancelledEmail,
  sendOrderRefundedEmail,
  sendTemplateEmail,
}
