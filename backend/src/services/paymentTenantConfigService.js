import { MercadoPagoConfig, Payment } from 'mercadopago'

import Tenant from '../models/tenantModel.js'
import logger from '../../config/logger.js'
import { env } from '../../config/env.js'

const isProd = process.env.NODE_ENV === 'production'

const MP_TOKEN_PLACEHOLDERS = [
  'APP_USR_TU_ACCESS_TOKEN_REAL',
  'APP_USR_ACCESS_TOKEN_REAL',
  'APP_USR_ACCESS_TOKEN_REAL_COPIADO_DESDE_MERCADO_PAGO',
  'TEST_TU_ACCESS_TOKEN_REAL',
  'TEST_ACCESS_TOKEN_REAL',
  'TU_ACCESS_TOKEN',
  'YOUR_ACCESS_TOKEN',
  'ACCESS_TOKEN_REAL',
  'REEMPLAZAR',
  'REPLACE_ME',
  'PEGAR_ACA',
]

const sanitizeString = (value, fallback = '') => {
  if (typeof value !== 'string') return fallback
  const clean = value.trim()
  return clean || fallback
}

const normalizeEmail = value => sanitizeString(value).toLowerCase()

const getSafeErrorMessage = error => {
  return error?.message || 'Error inesperado'
}

const getMpTokenPrefix = token => {
  const clean = sanitizeString(token)
  if (!clean) return null
  return clean.slice(0, 14)
}

const hasPlaceholder = value => {
  const clean = sanitizeString(value).toUpperCase()

  return MP_TOKEN_PLACEHOLDERS.some(placeholder => {
    return clean.includes(placeholder.toUpperCase())
  })
}

const isValidMpAccessToken = token => {
  const clean = sanitizeString(token)

  if (!clean) return false
  if (hasPlaceholder(clean)) return false

  return clean.startsWith('APP_USR-') || clean.startsWith('TEST-')
}

const inferMpTokenMode = token => {
  const clean = sanitizeString(token)

  if (clean.startsWith('APP_USR-')) return 'production'
  if (clean.startsWith('TEST-')) return 'test'

  return null
}

const inferMpPublicKeyMode = publicKey => {
  const clean = sanitizeString(publicKey)

  if (clean.startsWith('TEST-')) return 'test'
  if (clean.startsWith('APP_USR-')) return 'production'

  return null
}

// ¿DE QUIÉN ES ESTA CREDENCIAL?
//
// El prefijo distingue TEST- de APP_USR-, y hasta acá eso era todo lo que
// sabíamos mirar. El agujero: una cuenta de PRUEBA de Mercado Pago emite
// credenciales APP_USR-, idénticas por fuera a las de una cuenta real.
// Comprobado contra /users/me con el token de .env.development: empieza con
// APP_USR-, y la cuenta es TESTUSER1577837093912844460, tags
// ["test_user","normal"].
//
// Qué pasa si una de esas llega a producción: el backend arranca sin quejarse
// —pasa el chequeo de prefijo—, el checkout abre, la tarjeta se aprueba y el
// comprador recibe su comprobante. Contra una cuenta que no existe. Nadie se
// entera hasta que alguien va a buscar la plata.
//
// Offline no se pueden distinguir. El último segmento del token es el id de la
// cuenta (comprobado: coincide con el id de /users/me), pero un id de prueba
// no se ve distinto de uno real. La única fuente es Mercado Pago.
export const extractMpAccountId = token => {
  const ultimo = sanitizeString(token).split('-').pop()
  return /^\d+$/.test(ultimo) ? ultimo : null
}

export const describeMpAccount = async (token, { timeoutMs = 5000 } = {}) => {
  if (!isValidMpAccessToken(token)) {
    const error = new Error('MP_ACCESS_TOKEN_INVALID_FORMAT')
    error.code = 'MP_ACCESS_TOKEN_INVALID_FORMAT'
    throw error
  }

  const res = await fetch('https://api.mercadopago.com/users/me', {
    headers: { Authorization: `Bearer ${sanitizeString(token)}` },
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!res.ok) {
    const error = new Error(`MP_ACCOUNT_LOOKUP_FAILED: HTTP ${res.status}`)
    error.code = 'MP_ACCOUNT_LOOKUP_FAILED'
    error.status = res.status
    throw error
  }

  const cuenta = await res.json()

  return {
    id: cuenta?.id ? String(cuenta.id) : null,
    nickname: sanitizeString(cuenta?.nickname) || null,
    // La marca la pone Mercado Pago, no nosotros. Si algún día deja de venir,
    // esto da false y el que llame decide: preferimos no inventar un veredicto.
    isTestAccount: Array.isArray(cuenta?.tags) ? cuenta.tags.includes('test_user') : false,
  }
}

const assertCompatibleMpMode = ({ token, tenantMode }) => {
  const tokenMode = inferMpTokenMode(token)

  if (!tokenMode) {
    const error = new Error('MP_ACCESS_TOKEN_INVALID_FORMAT')
    error.statusCode = 500
    throw error
  }

  if (tenantMode && ['test', 'production'].includes(tenantMode)) {
    if (tenantMode !== tokenMode) {
      const error = new Error(`MP_MODE_MISMATCH: tenant=${tenantMode}, token=${tokenMode}`)
      error.statusCode = 500
      throw error
    }
  }

  return true
}

export const getTenantConfig = async tenantId => {
  try {
    const tenant = await Tenant.findById(tenantId)
      .populate({
        path: 'ownerUserId',
        select: 'email',
        // Fuera de una request de la tienda (el aviso de pago de Mercado Pago, un trabajo
        // periódico) no hay comercio en contexto: sin decirlo acá, la consulta falla y el
        // comercio se queda sin el aviso de su venta.
        options: { tenantId },
      })
      .lean()

    if (!tenant) {
      return {
        storeName:
          sanitizeString(process.env.STORE_NAME) ||
          sanitizeString(process.env.APP_NAME) ||
          'Tienda',
        storeLogo: sanitizeString(process.env.EMAIL_LOGO_URL) || null,
        adminEmail: (!isProd ? normalizeEmail(process.env.ADMIN_EMAIL) : null) || null,
        primaryColor: sanitizeString(process.env.EMAIL_PRIMARY_COLOR) || '#111827',
        currency: sanitizeString(process.env.DEFAULT_CURRENCY) || 'ARS',
      }
    }

    return {
      // Para que emailService cuente el envío a nombre de este comercio.
      tenantId: String(tenant._id),
      storeName:
        sanitizeString(tenant.name) ||
        sanitizeString(tenant.general?.storeName) ||
        sanitizeString(process.env.STORE_NAME) ||
        sanitizeString(process.env.APP_NAME) ||
        'Tienda',
      storeLogo:
        sanitizeString(tenant.settings?.branding?.logoUrl) ||
        sanitizeString(tenant.general?.logo) ||
        sanitizeString(process.env.EMAIL_LOGO_URL) ||
        null,
      // Primero el de contacto: es a donde el panel dice que llegan los avisos de venta.
      adminEmail:
        normalizeEmail(tenant.settings?.store?.contactEmail) ||
        normalizeEmail(tenant.ownerUserId?.email) ||
        normalizeEmail(tenant.footer?.email) ||
        (!isProd ? normalizeEmail(process.env.ADMIN_EMAIL) : null) ||
        null,
      primaryColor:
        sanitizeString(tenant.settings?.branding?.primaryColor) ||
        sanitizeString(tenant.colors?.primary) ||
        sanitizeString(process.env.EMAIL_PRIMARY_COLOR) ||
        '#111827',
      currency:
        sanitizeString(tenant.currency) ||
        sanitizeString(tenant.settings?.checkout?.defaultCurrency) ||
        sanitizeString(process.env.DEFAULT_CURRENCY) ||
        'ARS',
      // Identidad de envío propia del comercio. Sin propagarla acá, los
      // correos de pedido —que son los que más le importan a un comercio con
      // marca— seguirían saliendo por la plataforma aunque su dominio ya
      // estuviera verificado. emailService decide con esto.
      email: tenant.email || null,
      supportEmail:
        normalizeEmail(tenant.settings?.store?.contactEmail) ||
        normalizeEmail(tenant.footer?.email) ||
        normalizeEmail(process.env.SUPPORT_EMAIL) ||
        normalizeEmail(process.env.EMAIL_FROM) ||
        normalizeEmail(process.env.EMAIL_USER) ||
        null,
      storeUrl:
        sanitizeString(tenant.primaryDomain) ||
        sanitizeString(env.clientUrl) ||
        sanitizeString(env.shopFrontendUrl) ||
        '',
    }
  } catch (error) {
    logger.error('❌ Error obteniendo config de tenant', {
      message: getSafeErrorMessage(error),
      tenantId: String(tenantId),
    })

    return {
      storeName:
        sanitizeString(process.env.STORE_NAME) || sanitizeString(process.env.APP_NAME) || 'Tienda',
      storeLogo: sanitizeString(process.env.EMAIL_LOGO_URL) || null,
      adminEmail: (!isProd ? normalizeEmail(process.env.ADMIN_EMAIL) : null) || null,
      primaryColor: sanitizeString(process.env.EMAIL_PRIMARY_COLOR) || '#111827',
      currency: sanitizeString(process.env.DEFAULT_CURRENCY) || 'ARS',
    }
  }
}

/**
 * Clave secreta de webhooks que el comercio copió de SU aplicación de Mercado
 * Pago. null si no la cargó: en ese caso se valida solo contra la de plataforma.
 *
 * No lanza: un fallo de lectura no debe tumbar el webhook, simplemente deja la
 * verificación con el secreto global.
 */
export const getTenantWebhookSecret = async tenantId => {
  if (!tenantId) return null

  try {
    const tenant = await Tenant.findById(tenantId).select('+integrations.mercadopago.webhookSecret')

    return sanitizeString(tenant?.integrations?.mercadopago?.webhookSecret) || null
  } catch (error) {
    logger.warn('⚠️ No se pudo leer el secreto de webhook del comercio', {
      tenantId: String(tenantId),
      message: getSafeErrorMessage(error),
    })

    return null
  }
}

/**
 * La cuenta de Mercado Pago que cobra las suscripciones: la que el dueño cargó en el panel
 * de Henkart o, si no cargó ninguna, la del entorno.
 *
 * Un error al leerla se propaga a propósito: caer a la del entorno mandaría la plata a otra
 * cuenta sin que nadie se entere.
 */
export const getPlatformMercadoPagoAccount = async () => {
  // Sin .lean(): el token y la clave están cifrados y los descifra el getter del schema.
  const tenant = await Tenant.findOne({
    'integrations.platformMercadoPago.isEnabled': true,
  }).select(
    '+integrations.platformMercadoPago.accessToken +integrations.platformMercadoPago.webhookSecret integrations.platformMercadoPago.publicKey',
  )

  if (tenant) {
    const mp = tenant.integrations?.platformMercadoPago || {}

    return {
      source: 'panel',
      accessToken: sanitizeString(mp.accessToken),
      publicKey: sanitizeString(mp.publicKey),
      webhookSecret: sanitizeString(mp.webhookSecret) || null,
    }
  }

  return {
    source: 'env',
    accessToken: sanitizeString(env.mercadoPago?.accessToken),
    publicKey: sanitizeString(env.mercadoPago?.publicKey),
    webhookSecret: null,
  }
}

export const getTenantToken = async tenantId => {
  const context = await getTenantMercadoPagoContext(tenantId)
  return context.accessToken
}

export const getTenantMercadoPagoContext = async tenantId => {
  // No se usa .lean() a propósito: el campo accessToken está cifrado en
  // reposo (AES-256-GCM) y solo se desencripta vía el getter del schema
  // (backend/src/models/tenantModel.js), que .lean() no aplica.
  const tenant = await Tenant.findById(tenantId).select(
    '+integrations.mercadopago.accessToken integrations.mercadopago.publicKey integrations.mercadopago.isEnabled integrations.mercadopago.mode',
  )

  if (!tenant) {
    const error = new Error('Comercio no encontrado')
    error.statusCode = 404
    throw error
  }

  const mercadoPago = tenant.integrations?.mercadopago || {}
  const tenantAccessToken = sanitizeString(mercadoPago.accessToken)
  const tenantPublicKey = sanitizeString(mercadoPago.publicKey)
  const envAccessToken = sanitizeString(env.mercadoPago?.accessToken)
  const envPublicKey = sanitizeString(env.mercadoPago?.publicKey)

  const useTenantCredentials = Boolean(mercadoPago.isEnabled)
  const useDevelopmentFallback = !isProd && !useTenantCredentials

  const accessToken = useTenantCredentials
    ? tenantAccessToken
    : useDevelopmentFallback
      ? envAccessToken
      : ''
  const publicKey = useTenantCredentials
    ? tenantPublicKey
    : useDevelopmentFallback
      ? envPublicKey
      : ''
  const accessTokenMode = inferMpTokenMode(accessToken)
  const publicKeyMode = inferMpPublicKeyMode(publicKey)
  const configuredMode = sanitizeString(mercadoPago.mode)

  logger.info('🔐 Resolviendo credenciales Mercado Pago', {
    tenantId: tenant._id?.toString?.() || String(tenantId),
    source: useTenantCredentials ? 'tenant' : useDevelopmentFallback ? 'development-env' : 'none',
    configuredMode: configuredMode || null,
    accessTokenMode,
    publicKeyMode,
    accessTokenPrefix: isValidMpAccessToken(accessToken) ? getMpTokenPrefix(accessToken) : null,
    hasPublicKey: Boolean(publicKeyMode),
  })

  if (!isValidMpAccessToken(accessToken) || !publicKey || !publicKeyMode) {
    const error = new Error('Mercado Pago no tiene credenciales válidas para este comercio')
    error.statusCode = 503
    error.code = 'MP_CREDENTIALS_NOT_FOUND'
    throw error
  }

  assertCompatibleMpMode({
    token: accessToken,
    tenantMode: configuredMode || null,
  })

  if (accessTokenMode !== publicKeyMode) {
    const error = new Error(
      `MP_MODE_MISMATCH: accessToken=${accessTokenMode}, publicKey=${publicKeyMode}`,
    )
    error.statusCode = 503
    error.code = 'MP_MODE_MISMATCH'
    throw error
  }

  return {
    enabled: true,
    source: useTenantCredentials ? 'tenant' : 'development-env',
    accessToken,
    publicKey,
    mode: accessTokenMode,
  }
}

export const getTenantPaymentPublicConfig = async tenantId => {
  const context = await getTenantMercadoPagoContext(tenantId)

  return {
    enabled: context.enabled,
    publicKey: context.publicKey,
    mode: context.mode,
  }
}

export const createMercadoPagoPaymentClient = accessToken => {
  if (!isValidMpAccessToken(accessToken)) {
    const error = new Error('MP_ACCESS_TOKEN_INVALID')
    error.statusCode = 500
    throw error
  }

  const client = new MercadoPagoConfig({
    accessToken,
    options: {
      timeout: 15000,
    },
  })

  return new Payment(client)
}
