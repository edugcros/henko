import asyncHandler from 'express-async-handler'
import Tenant from '../models/tenantModel.js'
import { resolveAuthorizedTenantFromRequest } from '../utils/requestContext.js'
import {
  describeMpAccount,
  extractMpAccountId,
  getPlatformMercadoPagoAccount,
} from '../services/paymentTenantConfigService.js'
import { getPlatformTenantFilter } from '../services/platform/platformLegal.js'
import { getWebhookUrl } from '../config/subscriptionConfig.js'
import { buildTenantPaymentWebhookUrl } from '../services/paymentMercadoPagoService.js'
import { env } from '../../config/env.js'
import logger from '../../config/logger.js'

const clean = value => String(value ?? '').trim()

const requireTenantId = req =>
  resolveAuthorizedTenantFromRequest(req, { requireUserTenant: true }).tenantId

const ALLOWED_MODES = new Set(['test', 'production'])

// Los dos campos secretos tienen select:false en el schema. Se piden con `+`
// para poder informar SI están cargados; el valor nunca sale en la respuesta.

const MP_FIELDS = [
    'integrations.mercadopago.mode',
    'integrations.mercadopago.publicKey',
    'integrations.mercadopago.isEnabled',
    'integrations.mercadopago.connectedAt',
    'integrations.mercadopago.updatedAt',
    '+integrations.mercadopago.accessToken',
    '+integrations.mercadopago.webhookSecret',
  ].join(' ')

// La clave secreta que muestra Mercado Pago en Webhooks → Clave secreta es una
// cadena larga sin espacios. Un valor corto o con espacios es un error de copia.
const WEBHOOK_SECRET_PATTERN = /^\S{16,256}$/

const formatMpResponse = mp => ({
  mode: mp.mode || 'test',
  publicKey: mp.publicKey || '',
  hasAccessToken: Boolean(mp.accessToken),
  hasWebhookSecret: Boolean(mp.webhookSecret),
  isEnabled: Boolean(mp.isEnabled),
  connectedAt: mp.connectedAt || null,
  updatedAt: mp.updatedAt || null,
})

export const getPaymentConfig = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)

  const tenant = await Tenant.findById(tenantId).select(MP_FIELDS).lean()

  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Tenant no encontrado' })
  }

  return res.status(200).json({
    success: true,
    data: {
      mercadopago: formatMpResponse(tenant.integrations?.mercadopago || {}),
      webhookUrl: buildTenantPaymentWebhookUrl(tenantId),
    },
  })
})

export const updatePaymentConfig = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const body = req.body?.mercadopago || {}

  const mode = clean(body.mode)
  const publicKey = clean(body.publicKey)
  const accessToken = clean(body.accessToken)
  const webhookSecret = clean(body.webhookSecret)
  const isEnabled = Boolean(body.isEnabled)

  if (mode && !ALLOWED_MODES.has(mode)) {
    return res.status(400).json({
      success: false,
      message: 'Modo inválido. Usar "test" o "production".',
    })
  }

  const current = await Tenant.findById(tenantId).select(
    '+integrations.mercadopago.accessToken +integrations.mercadopago.webhookSecret',
  )

  if (!current) {
    return res.status(404).json({ success: false, message: 'Tenant no encontrado' })
  }

  const currentMp = current.integrations?.mercadopago || {}
  const hasExistingToken = Boolean(currentMp.accessToken)

  if (webhookSecret && !WEBHOOK_SECRET_PATTERN.test(webhookSecret)) {
    return res.status(400).json({
      success: false,
      message:
        'La clave secreta del webhook no es válida. Copiala completa desde Tus integraciones → Webhooks → Clave secreta.',
    })
  }

  if (isEnabled && !publicKey) {
    return res.status(400).json({
      success: false,
      message: 'Se requiere la Public Key para habilitar Mercado Pago.',
    })
  }

  if (isEnabled && !accessToken && !hasExistingToken) {
    return res.status(400).json({
      success: false,
      message: 'Se requiere el Access Token para habilitar Mercado Pago.',
    })
  }

  if (publicKey && mode) {
    const pkMode = publicKey.startsWith('TEST-')
      ? 'test'
      : publicKey.startsWith('APP_USR-')
        ? 'production'
        : null
    if (pkMode && pkMode !== mode) {
      return res.status(400).json({
        success: false,
        message: `La Public Key es de modo "${pkMode}" pero seleccionaste "${mode}".`,
      })
    }
  }

  if (accessToken && mode) {
    const tkMode = accessToken.startsWith('TEST-')
      ? 'test'
      : accessToken.startsWith('APP_USR-')
        ? 'production'
        : null
    if (tkMode && tkMode !== mode) {
      return res.status(400).json({
        success: false,
        message: `El Access Token es de modo "${tkMode}" pero seleccionaste "${mode}".`,
      })
    }
  }

  // EL PREFIJO NO ALCANZA PARA "PRODUCTION"
  //
  // Los chequeos de arriba comparan prefijos, y con eso se atrapa el caso
  // obvio: una credencial TEST- declarada como productiva. Lo que no se ve es
  // el inverso silencioso — una cuenta de PRUEBA de Mercado Pago emite
  // credenciales APP_USR-, indistinguibles de las reales sin preguntar.
  //
  // Un comercio que guarde esas creyendo que ya cobra tiene una tienda que
  // parece funcionar: el checkout abre, la tarjeta se aprueba, el cliente
  // recibe su comprobante. La plata no existe. Se entera semanas después.
  //
  // Por eso se le pregunta a Mercado Pago, y por eso corta si no se puede
  // preguntar: guardar credenciales es algo que se hace un puñado de veces por
  // comercio, y volver a intentar cuesta un click. Dejar pasar lo que no
  // pudimos verificar cuesta la venta entera.
  const modoEfectivo = mode || clean(currentMp.mode)

  if (accessToken && modoEfectivo === 'production') {
    let cuenta

    try {
      cuenta = await describeMpAccount(accessToken)
    } catch (error) {
      return res.status(503).json({
        success: false,
        message: 'No pudimos verificar la cuenta con Mercado Pago. Probá de nuevo en un minuto.',
        code: error.code || 'MP_ACCOUNT_LOOKUP_FAILED',
      })
    }

    if (cuenta.isTestAccount) {
      return res.status(400).json({
        success: false,
        code: 'MP_TEST_ACCOUNT_IN_PRODUCTION',
        message:
          `Estas credenciales son de una cuenta de prueba de Mercado Pago (${cuenta.nickname}). ` +
          'Empiezan con APP_USR- igual que las reales, pero los pagos no cobran nada. ' +
          'Copiá las de tu cuenta verdadera, o elegí el modo "test".',
      })
    }
  }

  // No se habilita la integración hasta verificar credenciales y cuenta.
  // El webhook de ventas necesita el secreto propio de esta aplicación.
  if (isEnabled && !webhookSecret && !currentMp.webhookSecret) {
    return res.status(400).json({
      success: false,
      code: 'MP_WEBHOOK_SECRET_REQUIRED',
      message:
        'Se requiere la clave secreta de Webhooks de esta aplicación de Mercado Pago para habilitar la integración.',
    })
  }

  const $set = {
    'integrations.mercadopago.isEnabled': isEnabled,
    'integrations.mercadopago.updatedAt': new Date(),
  }

  if (mode) $set['integrations.mercadopago.mode'] = mode
  if (publicKey) $set['integrations.mercadopago.publicKey'] = publicKey
  if (accessToken) $set['integrations.mercadopago.accessToken'] = accessToken
  if (webhookSecret) $set['integrations.mercadopago.webhookSecret'] = webhookSecret

  if (isEnabled && !currentMp.connectedAt) {
    $set['integrations.mercadopago.connectedAt'] = new Date()
  }

  const tenant = await Tenant.findByIdAndUpdate(
    tenantId,
    { $set },
    { returnDocument: 'after' },
  ).select(MP_FIELDS)

  return res.status(200).json({
    success: true,
    data: {
      mercadopago: formatMpResponse(tenant.integrations?.mercadopago || {}),
      webhookUrl: buildTenantPaymentWebhookUrl(tenantId),
    },
  })
})

// =====================================================
// COBRO DE SUSCRIPCIONES: la cuenta con la que Henkart le cobra a los comercios
// =====================================================

const PLATFORM_FIELDS = [
  '+integrations.platformMercadoPago.accessToken',
  '+integrations.platformMercadoPago.webhookSecret',
  'integrations.platformMercadoPago.publicKey',
  'integrations.platformMercadoPago.isEnabled',
  'integrations.platformMercadoPago.connectedAt',
  'integrations.platformMercadoPago.updatedAt',
].join(' ')

const platformPath = field => `integrations.platformMercadoPago.${field}`

// La cuenta de Henkart, sin .lean(): el token y la clave se descifran con el getter.
const findPlatformTenant = async () => {
  const filter = getPlatformTenantFilter()

  return filter ? Tenant.findOne(filter).select(PLATFORM_FIELDS) : null
}

// Las suscripciones que Mercado Pago sigue cobrando, o que quedaron por dar de baja ahí.
const countLiveSubscribers = () =>
  Tenant.countDocuments({
    $or: [
      {
        'integrations.subscriptionMercadoPago.subscriptionId': { $nin: [null, ''] },
        'integrations.subscriptionMercadoPago.status': { $ne: 'cancelled' },
      },
      { 'integrations.subscriptionMercadoPago.toCancelSubscriptionIds.0': { $exists: true } },
    ],
  })

const sendPlatformConfig = async (res, tenant) => {
  const mp = tenant.integrations?.platformMercadoPago || {}
  const current = await getPlatformMercadoPagoAccount()

  // El webhook de suscripciones acepta el secreto global de Render y, además,
  // el secreto guardado para la cuenta de plataforma. No se devuelve ninguno:
  // la UI recibe solo presencia y origen de las credenciales efectivas.
  const envWebhookSecret = clean(
    process.env.MP_WEBHOOK_SECRET || process.env.MERCADOPAGO_WEBHOOK_SECRET,
  )
  const webhookSecretSources = [
    ...(envWebhookSecret ? ['render'] : []),
    ...(current.webhookSecret ? ['panel'] : []),
  ]
  const effectiveCredentials = {
    accessTokenConfigured: Boolean(current.accessToken),
    accessTokenSource: current.source,
    publicKeyConfigured: Boolean(current.publicKey),
    publicKeySource: current.source,
    webhookSecretConfigured: webhookSecretSources.length > 0,
    webhookSecretSources,
  }

  // Si Mercado Pago no responde, la pantalla igual conserva el origen y la
  // presencia de credenciales; la verificación queda explícitamente pendiente.
  const account = current.accessToken
    ? await describeMpAccount(current.accessToken).catch(() => null)
    : null

  return res.status(200).json({
    success: true,
    data: {
      mercadopago: formatMpResponse({
        mode: 'production',
        publicKey: mp.publicKey,
        accessToken: mp.accessToken,
        webhookSecret: mp.webhookSecret,
        isEnabled: mp.isEnabled,
        connectedAt: mp.connectedAt,
        updatedAt: mp.updatedAt,
      }),
      effectiveCredentials,
      charging: {
        source: current.source,
        accountId: account?.id || extractMpAccountId(current.accessToken),
        nickname: account?.nickname || null,
        verified: Boolean(account),
      },
      subscribers: await countLiveSubscribers(),
      webhookUrl: getWebhookUrl(),
    },
  })
}

const reject = (res, status, code, message) =>
  res.status(status).json({ success: false, code, message })

const PLATFORM_TENANT_MISSING =
  'No encontramos la cuenta de Henkart: revisá que tenga verificado el dominio principal.'

/** GET /api/platform/subscription-account */
export const getPlatformPaymentConfig = asyncHandler(async (req, res) => {
  const tenant = await findPlatformTenant()

  if (!tenant) return reject(res, 404, 'PLATFORM_TENANT_NOT_FOUND', PLATFORM_TENANT_MISSING)

  return sendPlatformConfig(res, tenant)
})

/** PUT /api/platform/subscription-account. Con `isEnabled: false` vuelve a la de Render. */
export const updatePlatformPaymentConfig = asyncHandler(async (req, res) => {
  const body = req.body?.mercadopago || {}
  const publicKey = clean(body.publicKey)
  const accessToken = clean(body.accessToken)
  const webhookSecret = clean(body.webhookSecret)
  const isEnabled = body.isEnabled === true

  const tenant = await findPlatformTenant()

  if (!tenant) return reject(res, 404, 'PLATFORM_TENANT_NOT_FOUND', PLATFORM_TENANT_MISSING)

  const saved = tenant.integrations?.platformMercadoPago || {}
  const nextToken = isEnabled
    ? accessToken || clean(saved.accessToken)
    : clean(env.mercadoPago?.accessToken)

  if (isEnabled) {
    if (!nextToken || !publicKey || !(webhookSecret || saved.webhookSecret)) {
      return reject(
        res,
        400,
        'MP_CREDENTIALS_INCOMPLETE',
        'Para cobrar con esta cuenta hacen falta las tres claves: Public Key, Access Token y clave secreta del webhook.',
      )
    }

    if (!nextToken.startsWith('APP_USR-') || !publicKey.startsWith('APP_USR-')) {
      return reject(
        res,
        400,
        'MP_CREDENTIALS_NOT_PRODUCTION',
        'Las suscripciones se cobran de verdad: copiá las credenciales de producción, que empiezan con APP_USR-.',
      )
    }

    // La Public Key y el token son de la misma aplicación: cambiar uno solo deja el checkout
    // pidiendo la tarjeta con una cuenta y cobrándola con otra.
    if (!accessToken && publicKey !== clean(saved.publicKey)) {
      return reject(
        res,
        400,
        'MP_TOKEN_REQUIRED',
        'Cambiaste la Public Key: pegá también el Access Token de la misma aplicación.',
      )
    }
  } else if (!nextToken) {
    return reject(
      res,
      409,
      'MP_NO_FALLBACK_ACCOUNT',
      'No hay otra cuenta configurada: si desactivás esta, nadie va a poder pagar su suscripción.',
    )
  }

  if (webhookSecret && !WEBHOOK_SECRET_PATTERN.test(webhookSecret)) {
    return reject(
      res,
      400,
      'MP_WEBHOOK_SECRET_INVALID',
      'La clave secreta del webhook no es válida. Copiala completa desde Tus integraciones → Webhooks → Clave secreta.',
    )
  }

  // Las suscripciones ya hechas viven en la cuenta que las creó: desde otra no se pueden
  // consultar ni cancelar, y Mercado Pago las seguiría cobrando en la anterior.
  const current = await getPlatformMercadoPagoAccount()
  const currentId = extractMpAccountId(current.accessToken)

  if (!currentId || currentId !== extractMpAccountId(nextToken)) {
    const subscribers = await countLiveSubscribers()

    if (subscribers > 0) {
      return reject(
        res,
        409,
        'MP_ACCOUNT_HAS_SUBSCRIBERS',
        subscribers === 1
          ? 'No se puede cambiar de cuenta: hay 1 comercio suscripto que se cobra en la actual.'
          : `No se puede cambiar de cuenta: hay ${subscribers} comercios suscriptos que se cobran en la actual.`,
      )
    }
  }

  if (isEnabled) {
    let account

    try {
      account = await describeMpAccount(nextToken)
    } catch (error) {
      // Un 401 es una clave mal copiada o vencida; lo demás, que no se pudo preguntar.
      return error.status === 401 || error.status === 403
        ? reject(
            res,
            400,
            'MP_ACCESS_TOKEN_REJECTED',
            'Mercado Pago no reconoce ese Access Token. Copialo de nuevo desde Credenciales de producción.',
          )
        : reject(
            res,
            503,
            'MP_ACCOUNT_LOOKUP_FAILED',
            'No pudimos verificar la cuenta con Mercado Pago. Probá de nuevo en un minuto.',
          )
    }

    if (account.isTestAccount) {
      return reject(
        res,
        400,
        'MP_TEST_ACCOUNT_IN_PRODUCTION',
        `Estas credenciales son de una cuenta de prueba de Mercado Pago (${account.nickname}): no cobran nada. Copiá las de tu cuenta verdadera.`,
      )
    }
  }

  const now = new Date()
  const $set = {
    [platformPath('isEnabled')]: isEnabled,
    [platformPath('updatedAt')]: now,
    [platformPath('updatedByEmail')]: req.user?.email || null,
  }

  if (isEnabled) {
    $set[platformPath('publicKey')] = publicKey
    if (accessToken) $set[platformPath('accessToken')] = accessToken
    if (webhookSecret) $set[platformPath('webhookSecret')] = webhookSecret
    if (!saved.isEnabled) $set[platformPath('connectedAt')] = now
  }

  const updated = await Tenant.findByIdAndUpdate(
    tenant._id,
    { $set },
    { returnDocument: 'after' },
  ).select(PLATFORM_FIELDS)

  logger.warn('[PLATAFORMA] Cambió la cuenta que cobra las suscripciones', {
    changedBy: req.user?.email || null,
    source: isEnabled ? 'panel' : 'env',
    from: currentId,
    to: extractMpAccountId(nextToken),
  })

  return sendPlatformConfig(res, updated)
})
