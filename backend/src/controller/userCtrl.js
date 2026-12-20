// 📁 src/controller/userCtrl.js
// VERSIÓN PRODUCCIÓN - MULTI-TENANT

import User from '../models/userModel.js'
import Product from '../models/productModel.js'
import Cart from '../models/cartModel.js'
import Tenant from '../models/tenantModel.js'
import UserMetricEvent, { USER_METRIC_EVENTS } from '../models/userMetricEventModel.js'

import {
  adminEmailExists,
  canAdminEnterTenant,
  isTenantOwner,
  MAX_TEAM_ADMINS,
  tenantAllowsTeam,
  TEAM_TENANT_FIELDS,
  withTenantOwner,
} from '../services/adminIdentityService.js'
import { getOrCreateAiAgentForTenant } from '../services/aiAgent/aiAgentProvisioningService.js'
import { resolveCartPricing } from '../services/cartPricingService.js'
import { notifyWishlistPromotions } from '../services/wishlistPromotionNotifierService.js'
import { env } from '../../config/env.js'
import {
  getPlatformLegal,
  isPlatformTenant,
  recordAcceptance,
} from '../services/platform/platformLegal.js'
import { verifyRefreshToken, hashRefreshJti } from '../../config/generateRefreshToken.js'
import { generateAccessToken } from '../../config/generateAccessToken.js'
import { generateRefreshToken } from '../../config/generateRefreshToken.js'

import { buildAdminUrl, buildFrontendUrl } from '../utils/frontendUrl.js'
import { withOptionalTransaction } from '../utils/withOptionalTransaction.js'
import { normalizeArgentinePhone } from '../utils/normalizePhone.js'
import {
  sendAdminInviteEmail,
  sendPasswordChangedEmail,
  sendResetPasswordEmail,
  sendVerificationEmail,
  sendWelcomeEmail,
} from '../services/email/verificationEmail.service.js'
import { sendResponse } from '../utils/response.js'
import {
  getCookieDomain,
  getSessionCookieNames,
  usePartitionedCookies,
} from '../utils/cookieHelper.js'
import { buildPlatformTenantDomains, isReservedSlug } from '../utils/domainUtils.js'
import {
  getUserIdFromRequest,
  isValidObjectId,
  resolveAuthorizedTenantFromRequest,
} from '../utils/requestContext.js'

import expressAsyncHandler from 'express-async-handler'
import { body, validationResult } from 'express-validator'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { SharedRateLimitStore } from '../middlewares/sharedRateLimitStore.js'
// El mismo predicado que usa el gate: una sola definición para que el menú
// del panel y el permiso real no puedan discrepar.
import { isPlatformOwner } from '../middlewares/platformOwnerMiddleware.js'
import jwt from 'jsonwebtoken'
import crypto from 'crypto'
import process from 'process'
import mongoose from 'mongoose'

import logger from '../../config/logger.js'

// =====================================================
// CONSTANTES
// =====================================================

const isProd = env.isProduction ?? process.env.NODE_ENV === 'production'
const MAX_CART_QUANTITY = Number(process.env.MAX_CART_QUANTITY || 99)
const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000
const DEFAULT_REFRESH_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
// Sesión de admin: se cierra por inactividad, no por tiempo fijo. Cada
// refresh (disparado por cualquier request mientras el admin está activo)
// vuelve a extender esta ventana desde cero — si no hay ninguna request en
// 1h, la cookie vence sola y el próximo intento de refresh ya no tiene
// nada válido que usar. No afecta a los clientes de la tienda (esa sigue
// siendo DEFAULT_REFRESH_COOKIE_MAX_AGE_MS, 7 días).
const DEFAULT_ADMIN_REFRESH_COOKIE_MAX_AGE_MS = 60 * 60 * 1000
const DEFAULT_ACCESS_COOKIE_MAX_AGE_MS = 15 * 60 * 1000
const shouldSendTransactionalEmail = () => env.nodeEnv !== 'test'

/**
 * Avisa que la contraseña cambió, sin bloquear ni romper la operación.
 *
 * El cambio de contraseña ya se guardó y no se revierte: este correo es
 * cortesía y señal de seguridad, no parte de la transacción.
 */
const notifyPasswordChanged = (user, tenant = null) => {
  if (!shouldSendTransactionalEmail()) return

  sendPasswordChangedEmail(user, tenant).catch(error => {
    logger.error(`No se pudo avisar el cambio de contraseña a ${user?.email}: ${error.message}`)
  })
}

const SAFE_USER_SELECT =
  '-password -refreshToken -passwordResetToken -passwordResetExpires -emailVerificationToken -emailVerificationExpires -__v'

const USER_PROFILE_FIELDS = ['firstname', 'lastname', 'mobile', 'address']

// =====================================================
// HELPERS GENERALES
// =====================================================

const hashToken = token => crypto.createHash('sha256').update(String(token)).digest('hex')

const normalizeEmail = value =>
  String(value || '')
    .trim()
    .toLowerCase()

const normalizeSlug = value => {
  return String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)+/g, '')
}

const normalizeDomain = value => {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split(',')[0]
    .split('/')[0]
    .split('?')[0]
    .split('#')[0]
    .replace(/:\d+$/, '')
}

const uniqueValues = values => {
  return [...new Set(values.filter(Boolean).map(value => String(value).toLowerCase()))]
}

const isValidId = isValidObjectId

const requireValidId = (id, message = 'ID inválido') => {
  if (!isValidId(id)) {
    const error = new Error(message)
    error.statusCode = 400
    throw error
  }
}

const getRequestUserId = getUserIdFromRequest

const sanitizeProfilePayload = payload => {
  const clean = {}

  for (const field of USER_PROFILE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(payload || {}, field)) {
      const value = payload[field]

      if (field === 'mobile') {
        clean.mobile = normalizeArgentinePhone(value)
      } else {
        clean[field] = String(value || '').trim()
      }
    }
  }

  return clean
}

const parseDurationToMs = (value, fallbackMs) => {
  const input = String(value || '')
    .trim()
    .toLowerCase()
  const match = input.match(/^(\d+)(ms|s|m|h|d)$/)

  if (!match) return fallbackMs

  const amount = Number(match[1])
  const unit = match[2]

  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  }

  return amount * multipliers[unit]
}

const getRefreshCookieMaxAge = role => {
  if (role === 'admin') {
    return parseDurationToMs(
      process.env.JWT_ADMIN_REFRESH_EXPIRES,
      DEFAULT_ADMIN_REFRESH_COOKIE_MAX_AGE_MS,
    )
  }

  return parseDurationToMs(process.env.JWT_REFRESH_EXPIRES, DEFAULT_REFRESH_COOKIE_MAX_AGE_MS)
}

const getAccessCookieMaxAge = () => {
  return parseDurationToMs(env.jwtAccessExpires, DEFAULT_ACCESS_COOKIE_MAX_AGE_MS)
}

const buildTenantDomains = storeSlug => {
  if (env.isProduction && !env.publicBaseDomain) {
    throw new Error('PUBLIC_BASE_DOMAIN no configurado para producción')
  }

  const baseDomain = env.isProduction
    ? env.publicBaseDomain
    : env.tenantPublicBaseDomain || env.publicBaseDomain || 'localhost'

  const adminBaseDomain = env.tenantAdminBaseDomain || env.adminBaseDomain || `admin.${baseDomain}`
  const { shopDomain, adminDomain } = buildPlatformTenantDomains({
    slug: storeSlug,
    publicBaseDomain: baseDomain,
    adminBaseDomain,
  })
  const isLocal = /localhost|127\.0\.0\.1|\.local$/.test(shopDomain)
  const protocol = isLocal ? 'http' : 'https'

  return {
    shopDomain,
    adminDomain,
    shopUrl: isLocal ? `${protocol}://${shopDomain}:3002` : `${protocol}://${shopDomain}`,
    adminUrl: isLocal ? `${protocol}://${adminDomain}:3001` : `${protocol}://${adminDomain}`,
  }
}

const getDomainCandidates = value => {
  const domain = normalizeDomain(value)
  return uniqueValues([domain, domain.replace(/^www\./, '')])
}

const getTenantDomainFromRequest = req => {
  return req.headers['x-tenant-domain'] || req.headers['x-forwarded-host'] || req.headers.host || ''
}

const getMetricSessionIdFromRequest = req => {
  return req.headers['x-metric-session-id'] || req.headers['x-session-id'] || crypto.randomUUID()
}

const recordAuthMetric = ({ req, user, tenant, eventType, source }) => {
  if (!tenant?._id || !user?._id) return

  UserMetricEvent.create({
    tenantId: tenant._id,
    tenantDomain: normalizeDomain(getTenantDomainFromRequest(req)),
    userId: user._id,
    sessionId: getMetricSessionIdFromRequest(req),
    eventType,
    source,
    path: req.originalUrl || req.path || '/',
    device: {
      userAgent: req.headers['user-agent'] || '',
      language: req.headers['accept-language'] || '',
    },
    metadata: {
      role: user.role,
    },
  }).catch(error => {
    logger.warn(`No se pudo registrar métrica de autenticación: ${error.message}`)
  })
}

const scheduleWishlistPromotionNotification = ({ tenantId, userId, productId }) => {
  setTimeout(async () => {
    try {
      const result = await notifyWishlistPromotions({
        tenantId,
        userId,
        productId,
        dryRun: false,
        limit: 1,
      })

      logger.info('[Wishlist] Aviso de promoción procesado al agregar favorito', {
        tenantId: String(tenantId),
        userId: String(userId),
        productId: String(productId),
        scannedPromotions: result.scannedPromotions,
        matchedUsers: result.matchedUsers,
        sent: result.sent,
        skipped: result.skipped,
        failed: result.failed,
      })
    } catch (error) {
      logger.error('[Wishlist] Error procesando aviso de promoción', {
        tenantId: String(tenantId),
        userId: String(userId),
        productId: String(productId),
        error: error.stack || error.message,
      })
    }
  }, 0)
}

// `ownerUserId`: un administrador invitado solo entra si el plan incluye varios.
const TENANT_LOGIN_FIELDS = '_id name domains adminDomains slug status plan ownerUserId'

/**
 * El comercio al que se está intentando entrar, para el login del panel.
 *
 * Con panel propio por comercio lo decía el dominio. Con el panel COMPARTIDO
 * el dominio es el mismo para todos, así que lo decide el email — y solo ahí,
 * porque en el login todavía no hay sesión de la cual sacarlo.
 *
 * ES UNÍVOCO, Y NO POR CASUALIDAD
 *
 * El alta de comercio (registerAdmin) rechaza un email que ya sea admin de
 * CUALQUIER comercio (adminEmailExists, que corre con ignoreTenant). Y el
 * login de panel exige role === 'admin' más abajo. Así que puede haber a lo
 * sumo un admin por email en toda la plataforma.
 *
 * El índice de usuarios es { email, tenantId } único, o sea que dos
 * COMPRADORES sí pueden repetir email en tiendas distintas. Por eso se filtra
 * por rol acá y no solo por email: sin ese filtro, el comprador de otra
 * tienda podría ganarle la búsqueda al admin.
 */
const resolveAdminTenantFromRequest = async (req, email) => {
  const candidates = getDomainCandidates(getTenantDomainFromRequest(req))

  if (candidates.length) {
    const porDominio = await Tenant.findOne({
      status: 'active',
      $or: [
        { 'adminDomains.hostname': { $in: candidates } },
        { 'adminDomains.normalizedHostname': { $in: candidates } },
        { legacyAdminDomains: { $in: candidates } },
      ],
    }).select(TENANT_LOGIN_FIELDS)

    // Un comercio con panel propio sigue entrando por su dominio, igual que
    // antes. El panel compartido no aparece acá porque el middleware de
    // tenant no lo resuelve contra adminDomains.
    if (porDominio && !req.isPlatformAdminSurface) return porDominio
  }

  if (!req.isPlatformAdminSurface || !email) return null

  const admin = await User.findOne({ email, role: 'admin' })
    .setOptions({
      ignoreTenant: true,
      platformScope: 'auth:admin-email-uniqueness',
    })
    .select('tenantId')

  if (!admin?.tenantId) return null

  return Tenant.findOne({ _id: admin.tenantId, status: 'active' }).select(TENANT_LOGIN_FIELDS)
}

const serializeTenant = tenant => ({
  _id: tenant._id,
  name: tenant.name,
  slug: tenant.slug,
  status: tenant.status,
  plan: tenant.plan,
  domains: tenant.domains,
  adminDomains: tenant.adminDomains,
})

const serializeUserWithTenant = (user, tenant) => ({
  ...user.toSafeObject(),
  tenantId: tenant._id,
  tenant: serializeTenant(tenant),

  /**
   * Si este usuario es dueño de la plataforma. Lo usa el panel para decidir
   * si dibuja el grupo "Plataforma" en el menú.
   *
   * NO ES UN PERMISO, ES UN DATO DE LA PROPIA CUENTA. El acceso lo sigue
   * decidiendo requirePlatformOwner en cada request; esto solo evita dos
   * errores opuestos que hoy conviven: dos reportes que el dueño no encuentra
   * porque están escondidos de todos, y uno que el admin de cualquier
   * comercio ve en su menú para recibir un 403.
   *
   * Al que no es dueño le llega false, que es lo que ya sabe de sí mismo.
   */
  isPlatformOwner: isPlatformOwner(user.email),

  // Si su cuenta es la de Henkart, que no es una tienda: el panel le esconde lo de vender.
  isPlatformTenant: isPlatformTenant(tenant),
})

/**
 * ¿La cookie de auth sale particionada?
 *
 * EL PROBLEMA QUE LO TRAJO
 *
 * Cuando la API vivía en henko.onrender.com y los frontends en *.vercel.app
 * eran SITIOS distintos, así que las cookies de auth eran de TERCEROS para las
 * dos pantallas. Chrome las bloqueaba: medido sobre un día entero de logs,
 * cada refresh desde la tienda devolvió "no hay token de refresco" —ni uno
 * solo exitoso— con el frontend mandando withCredentials correctamente y el
 * backend emitiendo SameSite=None; Secure como corresponde. La cookie no
 * llegaba porque nunca se guardaba.
 *
 * LA SOLUCIÓN SOPORTADA
 *
 * `Partitioned` (CHIPS) es la forma que Chrome dejó abierta para cookies de
 * terceros legítimas: la cookie se guarda con clave (sitio de arriba, origen
 * de la cookie). Cada pantalla queda en su propia partición, con su propia
 * cookie de refresco.
 *
 * Eso encaja exactamente con refreshSessions: cada partición es una sesión
 * propia, que es lo que el modelo ya sabe manejar.
 *
 * Solo tiene sentido con SameSite=None —una cookie same-site no necesita
 * partición— y exige Secure, que es la misma condición que ya pide None.
 *
 * ESTUVO APAGADO MIENTRAS TODO COMPARTÍA SITIO
 *
 * Con tienda, panel y api.henkart.com.ar bajo el mismo dominio, la cookie dejó
 * de ser de terceros y corría con AUTH_COOKIE_PARTITIONED=false. Se volvió a
 * encender el 18/09/2026, antes del primer comercio con dominio propio: la
 * tienda en su dominio pidiéndole a api.henkart.com.ar es sitio cruzado y la
 * cookie de sus clientes vuelve a ser de terceros.
 *
 * Por eso tampoco se puede bajar SameSite a 'Lax': mientras la plataforma
 * venda dominios propios, 'None' es el requisito y no una precaución
 * transitoria. crossSiteReasons() en config/env.js enumera los motivos
 * concretos al arrancar.
 *
 * LA REGLA VIVE EN cookieHelper, NO ACÁ
 *
 * Estaba definida en este archivo y csrfMiddleware no la usaba: `_csrf` salía
 * sin Partitioned mientras token y refreshToken sí lo llevaban. En un dominio
 * propio eso deja la sesión viva y el CSRF bloqueado — logueado y sin poder
 * comprar. Se re-exporta desde acá solo para no romper a quien la importe.
 */
export { usePartitionedCookies }

const clearAuthCookies = (res, req) => {
  const cookieDomain = getCookieDomain(req)
  const secure = env.cookieSecure ?? isProd
  const sameSite = env.cookieSameSite

  // Los atributos tienen que coincidir con los del seteo —incluido
  // Partitioned— o el navegador trata la cookie a borrar como otra distinta y
  // la original se queda viva.
  const httpOnlyCookieOptions = {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
    domain: cookieDomain,
    ...(usePartitionedCookies(sameSite) ? { partitioned: true } : {}),
  }

  // Solo las de ESTA superficie. Borrar también las de la otra haría que
  // cerrar sesión en el panel desloguee de la tienda, que es justamente la
  // mezcla que se vino a separar.
  const { access, refresh } = getSessionCookieNames(req)

  res.clearCookie(access, httpOnlyCookieOptions)
  res.clearCookie(refresh, httpOnlyCookieOptions)
  res.clearCookie('_csrf', httpOnlyCookieOptions)
  res.clearCookie(env.csrfCookieName || 'XSRF-TOKEN', {
    ...httpOnlyCookieOptions,
    httpOnly: false,
  })
}

// Fase 1 del refactor de storage de JWT: agrega la cookie httpOnly del
// access token, sin tocar los bodies JSON de login/refresh todavía — el
// frontend viejo (que sigue leyendo data.token) no se entera del cambio.
// Ver el plan completo en el repo de planes de la sesión.
const sendAuthCookies = (res, req, refreshToken, accessToken, role) => {
  const secure = env.cookieSecure ?? isProd
  const sameSite = env.cookieSameSite
  const domain = getCookieDomain(req)

  const partitioned = usePartitionedCookies(sameSite)

  // Panel y tienda escriben en casilleros distintos, así que las dos sesiones
  // conviven en el mismo navegador sin pisarse. Ver cookieHelper.
  const { access: nombreAccess, refresh: nombreRefresh } = getSessionCookieNames(req)

  res.cookie(nombreRefresh, refreshToken, {
    httpOnly: true,
    secure,
    sameSite,
    domain,
    path: '/',
    maxAge: getRefreshCookieMaxAge(role),
    ...(partitioned ? { partitioned: true } : {}),
  })

  if (accessToken) {
    res.cookie(nombreAccess, accessToken, {
      httpOnly: true,
      secure,
      sameSite,
      domain,
      path: '/',
      maxAge: getAccessCookieMaxAge(),
      ...(partitioned ? { partitioned: true } : {}),
    })
  }
}

// La ventana de gracia del refresh no debe rotar ni reescribir la cookie de
// refresh, pero sí debe instalar el access token nuevo como cookie httpOnly.
// El cliente admin no guarda el token del cuerpo en memoria/localStorage.
const sendAccessCookie = (res, req, accessToken) => {
  const secure = env.cookieSecure ?? isProd
  const sameSite = env.cookieSameSite
  const domain = getCookieDomain(req)
  const partitioned = usePartitionedCookies(sameSite)
  const { access } = getSessionCookieNames(req)

  res.cookie(access, accessToken, {
    httpOnly: true,
    secure,
    sameSite,
    domain,
    path: '/',
    maxAge: getAccessCookieMaxAge(),
    ...(partitioned ? { partitioned: true } : {}),
  })
}

const toSafeQuantity = value => {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) return null
  if (parsed > MAX_CART_QUANTITY) return MAX_CART_QUANTITY
  return parsed
}

const getVariantByIdentifier = (product, variantId) => {
  if (!variantId || !Array.isArray(product?.variants)) return null

  return (
    product.variants.find(
      variant =>
        String(variant._id) === String(variantId) ||
        String(variant.id) === String(variantId) ||
        String(variant.key) === String(variantId) ||
        String(variant.sku) === String(variantId),
    ) || null
  )
}

const getTenantScopedUserQuery = (req, userId) => {
  const tenantId = req.tenantId
  requireValidId(userId, 'Usuario inválido')
  requireValidId(tenantId, 'Tenant inválido')

  return {
    _id: userId,
    tenantId,
  }
}

// =====================================================
// EMAIL VERIFICATION
// =====================================================

export const verifyEmail = expressAsyncHandler(async (req, res) => {
  const token = String(req.query?.token || '').trim()

  if (!token) {
    return sendResponse(res, 400, false, 'Token no proporcionado.')
  }

  const user = await User.findOne({
    emailVerificationToken: hashToken(token),
    emailVerificationExpires: { $gt: Date.now() },
  }).setOptions({
    ignoreTenant: true,
    platformScope: 'auth:email-verification-token',
  })

  if (!user) {
    return sendResponse(res, 400, false, 'Token inválido o expirado.')
  }

  user.isEmailVerified = true
  user.emailVerificationToken = undefined
  user.emailVerificationExpires = undefined
  await user.save({ validateBeforeSave: false })

  // Bienvenida recién acá, no en el alta: hasta este momento no había una
  // casilla confirmada a la que escribirle. Es el instante de mayor atención
  // del usuario y hasta ahora se desaprovechaba.
  if (shouldSendTransactionalEmail()) {
    const tenant = await Tenant.findById(user.tenantId).select('name domains settings email').lean()

    sendWelcomeEmail(user, tenant).catch(error => {
      logger.error(`No se pudo enviar la bienvenida a ${user.email}: ${error.message}`)
    })
  }

  return sendResponse(res, 200, true, 'Email verificado correctamente. Ya puedes iniciar sesión.')
})

// =====================================================
// REGISTRO DE USUARIO STOREFRONT
// =====================================================

export const createUser = [
  body('email').isEmail().withMessage('Correo inválido').normalizeEmail(),
  body('password').isLength({ min: 8 }).withMessage('Mínimo 8 caracteres').trim(),
  body('firstname').notEmpty().withMessage('Nombre obligatorio').trim(),
  body('lastname').notEmpty().withMessage('Apellido obligatorio').trim(),
  body('mobile').notEmpty().withMessage('El móvil es obligatorio').trim(),

  expressAsyncHandler(async (req, res) => {
    const { tenantId, tenant } = req

    if (!tenantId || !tenant) {
      return sendResponse(res, 400, false, 'No se pudo identificar el comercio de origen.')
    }

    const errors = validationResult(req)
    if (!errors.isEmpty()) {
      return sendResponse(
        res,
        400,
        false,
        'Error de validación',
        errors.array().map(err => err.msg),
      )
    }

    const email = normalizeEmail(req.body.email)
    const { password, firstname, lastname, mobile } = req.body
    const finalMobile = normalizeArgentinePhone(mobile)

    const existingUser = await User.exists({ email, tenantId })
    if (existingUser) {
      return sendResponse(res, 409, false, 'Ya existe una cuenta con ese correo en este comercio.')
    }

    const newUser = new User({
      email,
      password,
      firstname,
      lastname,
      mobile: finalMobile,
      role: 'user',
      tenantId,
      isEmailVerified: false,
    })

    const rawToken = newUser.createEmailVerificationToken()
    await newUser.save()

    if (shouldSendTransactionalEmail()) {
      // No await: el SMTP es un servicio externo que puede colgarse (host
      // que bloquea el puerto saliente, timeout de red) mucho más de lo que
      // un usuario espera un submit. Esperarlo acá dejaba la request — y el
      // loading del formulario — colgada mientras nodemailer reintentaba.
      // El registro ya está guardado; el email es best-effort en paralelo.
      sendVerificationEmail(newUser, tenant, rawToken).catch(error => {
        logger.error(`Error enviando email de verificación: ${error.message}`)
      })
    } else {
      logger.info(`Email de verificación omitido en test para: ${email}`)
    }

    logger.info(`Cliente registrado | email=${email} | tenant=${tenant.name}`)

    return sendResponse(
      res,
      201,
      true,
      'Registro completado con éxito. Por favor verifica tu email.',
      {
        id: newUser._id,
        email: newUser.email,
        firstname: newUser.firstname,
        tenantName: tenant.name,
      },
    )
  }),
]

// =====================================================
// REGISTRO SaaS TENANT + ADMIN
// =====================================================

export const createUserAdmin = [
  body('email').isEmail().withMessage('Correo inválido').normalizeEmail(),
  body('password')
    .isLength({ min: 8 })
    .withMessage('La contraseña debe tener al menos 8 caracteres'),
  body('firstname').notEmpty().withMessage('Nombre es obligatorio').trim(),
  body('lastname').notEmpty().withMessage('Apellido es obligatorio').trim(),
  body('mobile').notEmpty().withMessage('Móvil es obligatorio').trim(),
  body('storeName')
    .notEmpty()
    .withMessage('Nombre de tienda obligatorio')
    .trim()
    .isLength({ min: 3, max: 80 })
    .withMessage('El nombre de tienda debe tener entre 3 y 80 caracteres'),
  body('storeSlug')
    .notEmpty()
    .withMessage('Identificador de tienda obligatorio')
    .trim()
    .custom(value => {
      const slug = normalizeSlug(value)
      if (!slug || slug.length < 3) throw new Error('Identificador de tienda inválido')
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
        throw new Error('Usá solo letras, números y guiones')
      }
      // Se le pasa el dominio público para que, además de la lista, rechace
      // cualquier identificador cuya dirección resultante sea el dominio raíz
      // de la plataforma. Ver isReservedSlug: 'henkart' no estaba en la lista
      // y daba `henkart.com.ar` pelado.
      if (isReservedSlug(slug, { publicBaseDomain: env.publicBaseDomain })) {
        throw new Error('Ese identificador está reservado. Elegí otro.')
      }
      return true
    }),
  body('plan').optional().isIn(['starter', 'pro']).withMessage('El plan seleccionado no es válido'),

  expressAsyncHandler(async (req, res) => {
    const errors = validationResult(req)
    if (!errors.isEmpty()) {
      return sendResponse(res, 400, false, 'Error de validación', errors.array())
    }

    const email = normalizeEmail(req.body.email)
    const { password, firstname, lastname, mobile, storeName, storeSlug } = req.body
    const finalSlug = normalizeSlug(storeSlug)
    const finalMobile = normalizeArgentinePhone(mobile)
    const plan = ['starter', 'pro'].includes(req.body.plan) ? req.body.plan : 'starter'

    // Sin aceptar las condiciones no hay tienda. Solo cuando están publicadas: ver
    // platformLegal.js.
    const legal = await getPlatformLegal()

    if (legal.version && req.body.termsVersion !== legal.version) {
      return sendResponse(
        res,
        400,
        false,
        'Para crear tu tienda tenés que aceptar las condiciones vigentes. Si ya las aceptaste, recargá la página.',
      )
    }

    const { shopDomain, adminDomain, shopUrl, adminUrl } = buildTenantDomains(finalSlug)
    const shopDomainCandidates = uniqueValues([shopDomain, normalizeDomain(shopDomain)])

    // El panel es compartido cuando buildTenantDomains devuelve el mismo host
    // para todos, o sea cuando no lleva el slug adentro. Se deduce en vez de
    // volver a leer la configuración: así no puede discrepar con lo que el
    // constructor de dominios realmente decidió.
    const esPanelCompartido = !adminDomain.includes(`${finalSlug}.`)

    // Un panel compartido lo van a tener TODOS los comercios, así que
    // buscarlo entre los dominios ya usados daría DOMAIN_EXISTS siempre a
    // partir del segundo. Solo se chequea cuando el panel es propio.
    const adminDomainCandidates = esPanelCompartido
      ? []
      : uniqueValues([adminDomain, normalizeDomain(adminDomain)])

    const adminId = new mongoose.Types.ObjectId()
    const rawEmailToken = crypto.randomBytes(32).toString('hex')

    let result

    try {
      result = await withOptionalTransaction(async session => {
        const opts = { session }

        // En secuencia y no con Promise.all: son las primeras operaciones de la
        // transacción, y el driver de MongoDB 7 manda el inicio de la
        // transacción con cada una si salen juntas. El servidor rechaza la
        // segunda (ConflictingOperationInProgress) y el alta de la tienda falla.
        //
        // Solo cuenta otro ADMINISTRADOR con ese email. Un comprador de
        // cualquier tienda no impide abrir una propia: ver adminEmailExists.
        const emailExists = await adminEmailExists(email, session)
        const slugExists = await Tenant.exists({ slug: finalSlug }).session(session)
        const domainExists = await Tenant.exists({
          $or: [
            { 'domains.hostname': { $in: shopDomainCandidates } },
            { 'domains.normalizedHostname': { $in: shopDomainCandidates } },
            { 'adminDomains.hostname': { $in: adminDomainCandidates } },
            { 'adminDomains.normalizedHostname': { $in: adminDomainCandidates } },
            { legacyDomains: { $in: shopDomainCandidates } },
            { legacyAdminDomains: { $in: adminDomainCandidates } },
          ],
        }).session(session)

        if (emailExists) throw new Error('EMAIL_EXISTS')
        if (slugExists) throw new Error('SLUG_EXISTS')
        if (domainExists) throw new Error('DOMAIN_EXISTS')

        const [tenant] = await Tenant.create(
          [
            {
              name: storeName,
              slug: finalSlug,
              ownerUserId: adminId,
              plan,
              status: 'active',
              subscriptionStatus: 'trialing',
              trialEndsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
              domains: [
                {
                  hostname: shopDomain,
                  normalizedHostname: normalizeDomain(shopDomain),
                  type: 'platform_subdomain',
                  context: 'storefront',
                  status: 'active',
                  isPrimary: true,
                  verifiedAt: new Date(),
                  // sslStatus lo decide el schema a partir del `type`. Acá
                  // decía `env.isProduction ? 'active' : 'not_required'`, que
                  // afirmaba tener un certificado emitido por estar en
                  // producción, sin que nada lo hubiera comprobado.
                },
              ],
              // EL PANEL COMPARTIDO NO SE GUARDA, PORQUE NO ES DE NADIE
              //
              // domainKeys tiene índice único. Si cada comercio anotara
              // admin.henkart.com.ar como suyo, el segundo que se diera de
              // alta chocaría con 11000 y el alta fallaría sin motivo visible.
              //
              // Tampoco haría falta: en el panel compartido el comercio sale
              // de la sesión, no del dominio (isPlatformAdminHost en
              // tenantMiddleware ni siquiera consulta adminDomains). Un
              // comercio con panel PROPIO sí lo registra, por la vía normal de
              // alta de dominio desde el panel.
              adminDomains: esPanelCompartido
                ? []
                : [
                    {
                      hostname: adminDomain,
                      normalizedHostname: normalizeDomain(adminDomain),
                      type: 'platform_subdomain',
                      context: 'admin',
                      status: 'active',
                      isPrimary: true,
                      verifiedAt: new Date(),
                      // Ídem: lo deriva el schema del tipo del dominio.
                    },
                  ],
              currency: 'ARS',
              locale: 'es-AR',
              timezone: 'America/Argentina/Buenos_Aires',
              country: 'AR',
              onboarding: {
                completed: false,
                step: 'store',
                completedAt: null,
              },
              settings: {
                checkout: { allowGuestCheckout: true, defaultCurrency: 'ARS' },
                features: {
                  promotionalBlocks: true,
                  aiProductEnrichment: true,
                  customDomain: true,
                },
              },
            },
          ],
          opts,
        )

        const [admin] = await User.create(
          [
            {
              _id: adminId,
              email,
              password,
              firstname,
              lastname,
              mobile: finalMobile,
              role: 'admin',
              tenantId: tenant._id,
              emailVerificationToken: hashToken(rawEmailToken),
              emailVerificationExpires: Date.now() + EMAIL_VERIFY_TTL_MS,
              isEmailVerified: false,
            },
          ],
          opts,
        )

        if (legal.version) {
          await recordAcceptance({ legal, tenantId: tenant._id, user: admin, ip: req.ip }, session)
        }

        return { admin, tenant, shopDomain, adminDomain, shopUrl, adminUrl }
      })
    } catch (error) {
      if (error.message === 'EMAIL_EXISTS') {
        return sendResponse(res, 409, false, 'El email ya está registrado')
      }
      if (error.message === 'SLUG_EXISTS') {
        return sendResponse(res, 409, false, 'Ese identificador de tienda ya está en uso')
      }
      if (error.message === 'DOMAIN_EXISTS') {
        return sendResponse(res, 409, false, 'El dominio ya está en uso')
      }

      if (error.code === 11000) {
        const field = Object.keys(error.keyPattern || {})[0] || ''
        if (field === 'slug') {
          return sendResponse(res, 409, false, 'Ese identificador de tienda ya está en uso')
        }
        if (field === 'email') {
          return sendResponse(res, 409, false, 'El email ya está registrado')
        }
        if (field === 'domainKeys') {
          return sendResponse(res, 409, false, 'El dominio ya está en uso')
        }
        return sendResponse(res, 409, false, 'Ya existe un registro con esos datos')
      }

      logger.error(`Error creando tenant/admin: ${error.stack || error.message}`)
      throw error
    }

    // El asistente y las reglas que trae de fábrica, entre ellas el recordatorio de
    // carrito por correo. Antes se creaban recién cuando el comercio abría esa
    // sección del panel: quien no la abría no recuperaba ningún carrito.
    try {
      await getOrCreateAiAgentForTenant({ tenantId: result.tenant._id, tenant: result.tenant })
    } catch (error) {
      // La tienda ya está creada, y esto se vuelve a intentar al abrir el panel.
      logger.error(`No se pudo preparar el asistente de la tienda nueva: ${error.message}`)
    }

    if (shouldSendTransactionalEmail()) {
      // No await: mismo motivo que en createUser — el registro del tenant
      // ya está confirmado, no debe depender de que el SMTP responda rápido.
      sendVerificationEmail(result.admin, result.tenant, rawEmailToken, {
        target: 'admin',
      })
        .then(() => logger.info(`Email de verificación enviado a: ${email}`))
        .catch(emailErr => {
          logger.error(`Fallo envío email verificación: ${emailErr.message}`)
        })
    } else {
      logger.info(`Email de verificación admin omitido en test para: ${email}`)
    }

    return sendResponse(
      res,
      201,
      true,
      'Registro exitoso. Verificá tu email para activar el panel.',
      {
        user: {
          id: result.admin._id,
          email: result.admin.email,
          firstname: result.admin.firstname,
          lastname: result.admin.lastname,
          role: result.admin.role,
          tenantId: result.tenant._id,
        },
        tenant: {
          id: result.tenant._id,
          name: result.tenant.name,
          slug: result.tenant.slug,
          status: result.tenant.status,
          plan: result.tenant.plan,
          shopUrl: result.shopUrl,
          adminUrl: result.adminUrl,
          domains: result.tenant.domains,
          adminDomains: result.tenant.adminDomains,
        },
        urls: {
          storefront: result.shopUrl,
          admin: result.adminUrl,
        },
        requiresEmailVerification: true,
      },
    )
  }),
]

// =====================================================
// LOGIN
// =====================================================

/** Un bloqueo por contraseñas guardado antes de separarlo del bloqueo del comercio. */
const isTemporaryLock = user => Boolean(user?.isBlocked && user?.blockedUntil)

const loginHandler = expressAsyncHandler(async (req, res, isAdmin = false) => {
  const email = normalizeEmail(req.body?.email)
  const password = req.body?.password

  if (!email || !password) {
    return sendResponse(res, 400, false, 'Correo y contraseña son obligatorios')
  }

  // Sin inicializar: las dos ramas del if de abajo les asignan antes de que
  // nadie las lea, así que un `= null` acá solo aparenta un valor por defecto
  // que nunca llega a usarse.
  let tenant
  let loginTenantId

  if (isAdmin) {
    tenant = await resolveAdminTenantFromRequest(req, email)

    if (!tenant) {
      // Mismo mensaje que credenciales inválidas más abajo, a propósito: en el
      // panel compartido, decir "tienda no encontrada" ante un email sin
      // comercio convierte el login en un detector de qué correos son admin.
      logger.warn(`Login de panel sin comercio resoluble para: ${email}`)
      return sendResponse(res, 401, false, 'Credenciales inválidas')
    }

    loginTenantId = tenant._id
  } else {
    loginTenantId = req.tenantId

    if (!loginTenantId) {
      return sendResponse(res, 400, false, 'No se pudo identificar el comercio.')
    }

    tenant = await Tenant.findById(loginTenantId).select(
      '_id name domains adminDomains slug status plan',
    )

    if (!tenant || tenant.status !== 'active') {
      return sendResponse(res, 400, false, 'Tenant inválido o inactivo')
    }
  }

  const user = await User.findOne({
    email,
    tenantId: loginTenantId,
  }).select('+password +refreshToken +failedLoginAttempts +isBlocked +blockedUntil')

  if (!user) {
    logger.warn(`Usuario inexistente o fuera de tenant: ${email}`)
    return sendResponse(res, 401, false, 'Credenciales inválidas')
  }

  if (!user.isEmailVerified) {
    return res.status(401).json({
      success: false,
      message:
        'Tu cuenta aún no ha sido verificada. Por favor, revisa tu correo electrónico para activarla.',
      isNotVerified: true,
    })
  }

  if (isAdmin && user.role !== 'admin') {
    logger.warn(`Acceso admin denegado para: ${email}`)
    return sendResponse(res, 403, false, 'Acceso restringido')
  }

  if (isAdmin && !user.tenantId.equals(tenant._id)) {
    logger.warn(
      `Admin fuera de tenant | user=${email} | userTenant=${user.tenantId} | resolvedTenant=${tenant._id}`,
    )
    return sendResponse(res, 403, false, 'Admin fuera de su tenant')
  }

  // DOS BLOQUEOS DISTINTOS
  //
  // `isBlocked` es el del comercio, desde el panel: dura hasta que lo levanta. `blockedUntil`
  // es el de las contraseñas mal puestas: vence solo. Antes los dos usaban `isBlocked`, y
  // como el del comercio no tiene fecha, el login lo tomaba por un bloqueo vencido y lo
  // borraba: el cliente bloqueado volvía a entrar con solo iniciar sesión.
  //
  // `isBlocked` con fecha es un bloqueo por contraseñas guardado antes de separarlos.
  const temporal = isTemporaryLock(user)

  if (user.blockedUntil && user.blockedUntil > new Date()) {
    const minutesLeft = Math.ceil((user.blockedUntil - Date.now()) / 60000)

    return sendResponse(
      res,
      403,
      false,
      `Cuenta bloqueada temporalmente. Intente en ${minutesLeft} minutos.`,
    )
  }

  if (user.blockedUntil) {
    await User.findByIdAndUpdate(
      user._id,
      { ...(temporal ? { isBlocked: false } : {}), failedLoginAttempts: 0, blockedUntil: null },
      { validateBeforeSave: false },
    ).setOptions({ tenantId: user.tenantId })

    if (temporal) user.isBlocked = false
    user.failedLoginAttempts = 0
    user.blockedUntil = null
  }

  const isPasswordValid = await user.isPasswordMatched(password)

  if (!isPasswordValid) {
    const attempts = (user.failedLoginAttempts || 0) + 1
    const maxAttempts = Number(process.env.MAX_LOGIN_ATTEMPTS) || 5
    const blockMinutes = Number(process.env.BLOCK_MINUTES) || 15

    const update = {
      failedLoginAttempts: attempts,
    }

    // Solo la fecha: marcar `isBlocked` cerraba también las sesiones abiertas del cliente,
    // y cualquiera que probara claves ajenas podía echarlo. Y se confundía con el bloqueo
    // del comercio.
    //
    // A quien ya bloqueó el comercio no se le pone fecha: con ella pasaría por un bloqueo
    // viejo por contraseñas, y al vencer quedaría libre.
    const bloquear = attempts >= maxAttempts && !user.isBlocked
    if (bloquear) {
      update.blockedUntil = new Date(Date.now() + blockMinutes * 60 * 1000)
    }

    await User.findByIdAndUpdate(user._id, update, {
      validateBeforeSave: false,
    }).setOptions({ tenantId: user.tenantId })

    if (bloquear) {
      return sendResponse(
        res,
        403,
        false,
        `Demasiados intentos fallidos. Cuenta bloqueada ${blockMinutes} minutos.`,
      )
    }

    return sendResponse(res, 401, false, 'Credenciales inválidas')
  }

  // Un administrador invitado entra mientras el plan incluya varios. Después de la
  // contraseña, por lo mismo que el bloqueo de abajo.
  if (isAdmin && !canAdminEnterTenant(await withTenantOwner(tenant), user._id)) {
    logger.warn(`Admin invitado sin plan que lo incluya: ${email} | tenant=${tenant._id}`)
    return res.status(403).json({
      success: false,
      code: 'TEAM_NOT_IN_PLAN',
      message:
        'El plan de esta tienda ya no incluye varios administradores. Pedile al dueño que pase al plan Profesional.',
    })
  }

  // Después de la contraseña: a quien no la sabe no se le cuenta que la cuenta existe.
  if (user.isBlocked) {
    logger.warn(`Login de un usuario bloqueado por el comercio: ${email}`)
    return res.status(403).json({
      success: false,
      code: 'USER_BLOCKED',
      message: 'Tu cuenta está bloqueada. Si creés que es un error, escribile a la tienda.',
    })
  }

  const accessToken = generateAccessToken(user._id, {
    role: user.role,
    tenantId: tenant._id,
  })

  const { refreshToken, hashedJti } = await generateRefreshToken(user._id, {
    tenantId: tenant._id,
    role: user.role,
  })

  // ABRE UNA SESIÓN. No pisa las otras.
  //
  // Antes esto escribía el único `refreshToken` del usuario, así que loguearse
  // en la tienda mataba la sesión del panel y viceversa. Con las cookies
  // host-only que usa el proyecto —y `.vercel.app` en la Public Suffix List,
  // que hace imposible compartirlas— eso convertía "tener el panel y la
  // tienda abiertos" en un problema garantizado.
  //
  // El $slice recorta a las más recientes: sin tope, un usuario que entra
  // desde muchos dispositivos haría crecer el documento sin límite.
  await User.findByIdAndUpdate(
    user._id,
    {
      // `isBlocked` no se toca: lo levanta solo el comercio.
      $set: {
        failedLoginAttempts: 0,
        blockedUntil: null,
      },
      $push: {
        refreshSessions: {
          $each: [
            {
              tokenHash: hashedJti,
              previousTokenHash: null,
              rotatedAt: null,
              createdAt: new Date(),
              lastUsedAt: new Date(),
              userAgent: String(req.get?.('user-agent') || '').slice(0, 200) || null,
            },
          ],
          $slice: -MAX_REFRESH_SESSIONS,
        },
      },
    },
    {
      validateBeforeSave: false,
      returnDocument: 'after',
    },
  ).setOptions({ tenantId: user.tenantId })

  sendAuthCookies(res, req, refreshToken, accessToken, user.role)

  logger.info(`Login exitoso: ${email} (${user.role}) | tenant=${tenant._id}`)

  recordAuthMetric({
    req,
    user,
    tenant,
    eventType: USER_METRIC_EVENTS.LOGIN,
    source: isAdmin ? 'admin' : 'storefront',
  })

  return res.status(200).json({
    success: true,
    data: {
      user: serializeUserWithTenant(user, tenant),
      token: accessToken,
    },
  })
})

export const loginUser = (req, res) => loginHandler(req, res, false)
export const loginAdmin = (req, res) => loginHandler(req, res, true)

// =====================================================
// CURRENT USER / REFRESH / LOGOUT
// =====================================================

export const getCurrentUser = expressAsyncHandler(async (req, res) => {
  const userId = getRequestUserId(req)
  const userQuery = getTenantScopedUserQuery(req, userId)

  const user = await User.findOne(userQuery).populate({
    path: 'tenantId',
    select: 'name domains adminDomains slug status plan',
  })

  if (!user) return sendResponse(res, 404, false, 'Usuario no encontrado')

  const tenant = user.tenantId
  if (!tenant) return sendResponse(res, 400, false, 'Tenant inválido')

  return sendResponse(
    res,
    200,
    true,
    'Usuario actual obtenido',
    serializeUserWithTenant(user, tenant),
  )
})

/**
 * Cuántas sesiones abiertas se conservan por usuario.
 *
 * Diez cubre de sobra el caso real —panel, tienda, teléfono, otra
 * computadora— y pone un techo al tamaño del documento: sin tope, cada login
 * desde un dispositivo nuevo agrega una entrada para siempre. Al pasarse, se
 * cae la más vieja, que es la que con más probabilidad ya nadie usa.
 */
const MAX_REFRESH_SESSIONS = Math.max(Number(process.env.MAX_REFRESH_SESSIONS) || 10, 1)

/**
 * Cuánto sigue siendo aceptable el token recién rotado.
 *
 * Tiene que cubrir el tiempo entre dos requests que salieron juntas del mismo
 * navegador — en los logs de producción, un segundo— con margen para una red
 * lenta. Sesenta segundos es holgado y sigue siendo una ventana angosta: un
 * token robado sirve un minuto y solo si el ladrón llega antes que el dueño.
 *
 * Alargarlo debilita la rotación; acortarlo devuelve los 403 que esto vino a
 * sacar. Configurable porque el punto justo depende de la latencia real.
 */
const REFRESH_GRACE_MS = Math.max(Number(process.env.REFRESH_GRACE_MS) || 60000, 1000)

export const handleRefreshToken = expressAsyncHandler(async (req, res) => {
  const refreshToken = req.cookies?.[getSessionCookieNames(req).refresh]
  if (!refreshToken) return sendResponse(res, 403, false, 'No hay token de refresco')

  let decoded
  try {
    decoded = await verifyRefreshToken(refreshToken)
  } catch (err) {
    logger.warn(`Refresh token inválido o expirado: ${err.message}`)
    return sendResponse(res, 403, false, 'Token inválido o expirado')
  }

  const tenant = await Tenant.findById(decoded.tenantId).select(`_id status ${TEAM_TENANT_FIELDS}`)
  if (!tenant || tenant.status !== 'active') {
    return sendResponse(res, 403, false, 'Tenant inválido o inactivo')
  }

  // Sin esto, un invitado que entró antes de que la tienda bajara de plan seguiría
  // adentro renovando la sesión para siempre.
  if (
    decoded.role === 'admin' &&
    !canAdminEnterTenant(await withTenantOwner(tenant), decoded.sub)
  ) {
    return sendResponse(
      res,
      403,
      false,
      'El plan de esta tienda ya no incluye varios administradores',
    )
  }

  const { refreshToken: newRefreshToken, hashedJti: newHashedJti } = await generateRefreshToken(
    decoded.sub,
    {
      tenantId: decoded.tenantId,
      role: decoded.role,
    },
  )

  // Rotación atómica: compare-and-swap sobre el hash determinístico del jti
  // vigente (ver hashRefreshJti en generateRefreshToken.js — antes esto era
  // un read → bcrypt.compare → write en 3 pasos separados, sin atomicidad).
  // Dos requests de refresh casi simultáneas (varios componentes del
  // dashboard reaccionando en paralelo a un access token vencido tras un
  // reload, cada uno disparando su propio refresh) podían leer el MISMO
  // refreshToken válido, pasar las dos el compare, y pisarse la escritura
  // una a la otra: la cookie que terminaba en el navegador podía no
  // coincidir con lo que quedó persistido, y el PRÓXIMO refresh fallaba con
  // "Token de refresco inválido" aunque la sesión fuera legítima — esto
  // hace que solo UNA de las dos requests concurrentes pueda ganar la
  // carrera; la otra no matchea ningún documento en vez de corromper el
  // estado.
  const hashedIncoming = hashRefreshJti(decoded.jti)
  const ahora = new Date()

  // Rota SOLO la sesión que presentó este token. El operador posicional `$`
  // apunta al elemento que matcheó el filtro, así que sigue siendo un
  // compare-and-swap atómico — pero sobre una sesión, no sobre el usuario.
  //
  // Esta es la línea que arregla el bug: antes el filtro era
  // `{ refreshToken: hashedIncoming }` sobre un único campo, y cualquier
  // rotación de cualquier origen invalidaba a todos los demás.
  const updatedUser = await User.findOneAndUpdate(
    { _id: decoded.sub, 'refreshSessions.tokenHash': hashedIncoming },
    {
      $set: {
        'refreshSessions.$.tokenHash': newHashedJti,
        // El que se acaba de rotar queda anotado como anterior DE ESTA
        // sesión: es lo que reconoce a una request hermana que salió con el
        // mismo token y perdió la carrera.
        'refreshSessions.$.previousTokenHash': hashedIncoming,
        'refreshSessions.$.rotatedAt': ahora,
        'refreshSessions.$.lastUsedAt': ahora,
      },
    },
  )
    .select('role tenantId email isBlocked')
    .setOptions({ tenantId: decoded.tenantId })

  if (!updatedUser) {
    // Ninguna sesión tiene este token como vigente. Tres causas posibles, y
    // las tres se ven igual desde afuera:
    //
    //   a) una request hermana de ESTA MISMA sesión lo rotó hace un instante
    //      (el panel monta varios componentes que reaccionan en paralelo a un
    //      access token vencido),
    //   b) el usuario venía de antes de refreshSessions y su token sigue en
    //      el casillero viejo,
    //   c) el token es viejo de verdad: robado, reusado, o de una sesión
    //      cerrada.
    //
    // Las tres terminaban en 403. Las dos primeras son legítimas.

    // (a) Ventana de gracia, dentro de la propia sesión.
    const conGracia = await User.findOne({
      _id: decoded.sub,
      refreshSessions: {
        $elemMatch: {
          previousTokenHash: hashedIncoming,
          rotatedAt: { $gte: new Date(Date.now() - REFRESH_GRACE_MS) },
        },
      },
    })
      .select('role tenantId email isBlocked')
      .setOptions({ tenantId: decoded.tenantId })

    if (conGracia && !conGracia.isBlocked) {
      // No se vuelve a rotar: el token vigente es el que emitió la hermana
      // que ganó, y su Set-Cookie es el que vale. Esta respuesta no manda
      // cookie de refresco para no pisarlo.
      const graceAccessToken = generateAccessToken(conGracia._id, {
        role: conGracia.role,
        tenantId: conGracia.tenantId,
      })

      logger.info('[REFRESH] Request hermana dentro de la ventana de gracia', {
        userId: String(conGracia._id),
        graceMs: REFRESH_GRACE_MS,
      })

      // No rotar la cookie de refresh en la respuesta perdedora de la carrera,
      // pero siempre renovar la cookie de access que motivó el reintento.
      sendAccessCookie(res, req, graceAccessToken)

      return res.status(200).json({
        success: true,
        message: 'Tokens renovados correctamente',
        token: graceAccessToken,
        accessToken: graceAccessToken,
        data: { token: graceAccessToken, accessToken: graceAccessToken },
      })
    }

    // (b) Migración del casillero viejo.
    //
    // Sin esto, el deploy desloguea a todos los que tengan sesión abierta.
    // Se acepta UNA vez: el token se mueve a una sesión del array y el campo
    // viejo se limpia, así que la próxima vez ya entra por el camino normal.
    const migrado = await User.findOneAndUpdate(
      { _id: decoded.sub, refreshToken: hashedIncoming },
      {
        $set: { refreshToken: null },
        $push: {
          refreshSessions: {
            $each: [
              {
                tokenHash: newHashedJti,
                previousTokenHash: hashedIncoming,
                rotatedAt: ahora,
                createdAt: ahora,
                lastUsedAt: ahora,
                userAgent: String(req.get?.('user-agent') || '').slice(0, 200) || null,
              },
            ],
            $slice: -MAX_REFRESH_SESSIONS,
          },
        },
      },
    )
      .select('role tenantId email isBlocked')
      .setOptions({ tenantId: decoded.tenantId })

    if (migrado && !migrado.isBlocked) {
      const migratedAccessToken = generateAccessToken(migrado._id, {
        role: migrado.role,
        tenantId: migrado.tenantId,
      })

      sendAuthCookies(res, req, newRefreshToken, migratedAccessToken, migrado.role)

      logger.info('[REFRESH] Sesión migrada del casillero único al array', {
        userId: String(migrado._id),
      })

      return res.status(200).json({
        success: true,
        message: 'Tokens renovados correctamente',
        token: migratedAccessToken,
        accessToken: migratedAccessToken,
        data: { token: migratedAccessToken, accessToken: migratedAccessToken },
      })
    }

    // (c) No hay nada que rescatar.
    const existingUser = await User.findById(decoded.sub)
      .select('email refreshToken refreshSessions')
      .setOptions({ tenantId: decoded.tenantId })

    logger.warn('[REFRESH] Ninguna sesión reconoce este token', {
      userId: String(decoded.sub),
      userExists: Boolean(existingUser),
      userEmail: existingUser?.email,
      // Cuántas sesiones tiene abiertas. Si dice 0, el usuario está
      // efectivamente deslogueado en todos lados; si dice 2 y esto igual
      // falla, el token es de una que se cerró.
      sesionesAbiertas: existingUser?.refreshSessions?.length ?? 0,
      teniaCasilleroViejo: Boolean(existingUser?.refreshToken),
    })

    return sendResponse(res, 403, false, 'Token de refresco inválido')
  }

  if (updatedUser.isBlocked) {
    logger.warn('[REFRESH] Usuario bloqueado intentó refrescar', {
      userId: String(updatedUser._id),
      email: updatedUser.email,
    })
    return sendResponse(res, 403, false, 'Token de refresco inválido')
  }

  const newAccessToken = generateAccessToken(updatedUser._id, {
    role: updatedUser.role,
    tenantId: updatedUser.tenantId,
  })

  sendAuthCookies(res, req, newRefreshToken, newAccessToken, updatedUser.role)

  logger.info(`Tokens renovados exitosamente para ${updatedUser.email}`)

  return res.status(200).json({
    success: true,
    message: 'Tokens renovados correctamente',
    token: newAccessToken,
    accessToken: newAccessToken,
    data: {
      token: newAccessToken,
      accessToken: newAccessToken,
    },
  })
})

export const logout = expressAsyncHandler(async (req, res) => {
  const refreshToken = req.cookies?.[getSessionCookieNames(req).refresh]

  if (refreshToken) {
    try {
      const decoded = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET)
      // Cierra SOLO esta sesión. Cerrar sesión en la tienda no tiene por qué
      // echar al mismo usuario del panel — que es justo lo que hacía cuando
      // había un solo casillero.
      //
      // El $pull saca la sesión por su token vigente Y por el anterior: si el
      // logout llega justo después de una rotación, la cookie del navegador
      // todavía puede ser la vieja, y dejarla en el array la mantendría viva
      // por la ventana de gracia.
      const hashedLogout = hashRefreshJti(decoded.jti)

      const user = await User.findByIdAndUpdate(
        decoded.sub || decoded.id,
        {
          $pull: {
            refreshSessions: {
              $or: [{ tokenHash: hashedLogout }, { previousTokenHash: hashedLogout }],
            },
          },
          // Y el casillero viejo, para los que todavía no migraron.
          $set: { refreshToken: null },
        },
        { validateBeforeSave: false, returnDocument: 'before' },
      ).setOptions({ tenantId: decoded.tenantId })

      if (user?.tenantId) {
        recordAuthMetric({
          req,
          user,
          tenant: { _id: user.tenantId },
          eventType: USER_METRIC_EVENTS.LOGOUT,
          source: user.role === 'admin' ? 'admin' : 'storefront',
        })
      }
    } catch (err) {
      logger.warn(`Refresh token inválido o expirado al cerrar sesión: ${err.message}`)
    }
  }

  clearAuthCookies(res, req)
  return sendResponse(res, 200, true, 'Sesión cerrada correctamente')
})

// =====================================================
// PASSWORDS
// =====================================================

export const updatePassword = expressAsyncHandler(async (req, res) => {
  const userId = getRequestUserId(req)
  const userQuery = getTenantScopedUserQuery(req, userId)
  const { currentPassword, newPassword } = req.body || {}

  if (!currentPassword || !newPassword) {
    return sendResponse(res, 400, false, 'Ambas contraseñas son necesarias')
  }

  if (String(newPassword).length < 8) {
    return sendResponse(res, 400, false, 'La nueva contraseña debe tener al menos 8 caracteres.')
  }

  const user = await User.findOne(userQuery).select('+password')
  if (!user) return sendResponse(res, 404, false, 'Usuario no encontrado')

  const isMatch = await user.isPasswordMatched(currentPassword)
  if (!isMatch) return sendResponse(res, 400, false, 'La contraseña actual es incorrecta')

  user.password = newPassword
  user.passwordChangedAt = Date.now()
  user.refreshToken = null
  await user.save()
  clearAuthCookies(res, req)

  notifyPasswordChanged(user, req.tenant || null)

  logger.info(`Contraseña actualizada correctamente para usuario ${user.email}`)
  return sendResponse(
    res,
    200,
    true,
    'Contraseña actualizada correctamente. Volvé a iniciar sesión.',
  )
})

export const resendVerificationLimiter = rateLimit({
  // Compartido entre instancias: con el almacén por defecto, que vive en la
  // memoria del proceso, este techo se multiplica por la cantidad de procesos.
  store: new SharedRateLimitStore('resend-verification'),
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Demasiadas solicitudes. Por favor, intenta de nuevo en 15 minutos.',
  },
})

/**
 * Reenvía el correo de verificación.
 *
 * Sin esto el registro era una trampa sin salida: el login rechaza a los no
 * verificados, el token vence a las 24 horas, y volver a registrarse con el
 * mismo email choca contra un 409. Quien no recibía el correo —o lo abría
 * tarde— quedaba fuera para siempre, sin más salida que editar la base a
 * mano.
 *
 * La respuesta es siempre la misma, exista la cuenta o no, esté verificada o
 * no: si variara, cualquiera podría usar este endpoint para averiguar qué
 * direcciones están registradas en una tienda.
 */
export const resendVerificationEmail = expressAsyncHandler(async (req, res) => {
  const GENERIC_RESPONSE = 'Si la cuenta existe y todavía no fue verificada, te enviamos un correo.'

  const email = normalizeEmail(req.body?.email)
  let tenantId = req.tenantId
  let tenant = req.tenant || null

  // En el panel compartido el comercio sale del email, igual que en forgotPassword:
  // quien no activó su cuenta no tiene sesión de dónde sacarlo. Sin esto el botón
  // contestaba "te enviamos un correo" y no mandaba nada.
  if (!tenantId && email && req.isPlatformAdminSurface) {
    tenant = await resolveAdminTenantFromRequest(req, email)
    tenantId = tenant?._id
  }

  if (!email || !tenantId) {
    return sendResponse(res, 200, true, GENERIC_RESPONSE)
  }

  const user = await User.findOne({ email, tenantId })

  if (!user || user.isEmailVerified) {
    logger.info(`Reenvío de verificación sin efecto para ${email} (inexistente o ya verificada)`)
    return sendResponse(res, 200, true, GENERIC_RESPONSE)
  }

  const rawToken = user.createEmailVerificationToken()
  await user.save({ validateBeforeSave: false })

  if (!shouldSendTransactionalEmail()) {
    logger.info(`Email de verificación omitido en test para: ${email}`)
    return sendResponse(res, 200, true, GENERIC_RESPONSE)
  }

  try {
    // El dueño de un comercio verifica en el panel y el comprador en la
    // tienda: mandarlo a la aplicación equivocada es el mismo problema que ya
    // arrastraba el alta.
    await sendVerificationEmail(user, tenant, rawToken, {
      target: user.role === 'admin' ? 'admin' : 'storefront',
    })

    logger.info(`Correo de verificación reenviado a ${email}`)
  } catch (error) {
    // El token nuevo ya invalidó al anterior. Si además dejáramos pasar el
    // error, el usuario se quedaría sin el viejo y sin el nuevo.
    logger.error(`Error reenviando verificación a ${email}: ${error.message}`)

    return sendResponse(
      res,
      500,
      false,
      'No pudimos enviar el correo en este momento. Intentá de nuevo en unos minutos.',
    )
  }

  return sendResponse(res, 200, true, GENERIC_RESPONSE)
})

export const forgotPasswordLimiter = rateLimit({
  // Compartido entre instancias: con el almacén por defecto, que vive en la
  // memoria del proceso, este techo se multiplica por la cantidad de procesos.
  store: new SharedRateLimitStore('forgot-password'),
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Demasiadas solicitudes. Por favor, intenta de nuevo en 15 minutos.',
  },
})

/**
 * EN EL PANEL COMPARTIDO EL COMERCIO SALE DEL EMAIL, NO DE LA SESIÓN
 *
 * `tenantMiddleware` resuelve el comercio desde la sesión cuando el host es el
 * panel compartido, y lo deja vacío si no hay sesión —lo cual es correcto: por
 * ahí pasa el login—. Pero recuperar la contraseña es, por definición, lo que
 * se hace SIN sesión.
 *
 * El efecto medido en producción: dos intentos devolvieron 200 y no mandaron
 * nada. Salían en la primera guarda de abajo, que no deja rastro en el log —
 * ni siquiera el aviso de "email no encontrado"—. El usuario leía "te enviamos
 * un enlace" y no llegaba nunca. Recuperar contraseña desde el panel estaba
 * muerto, en silencio.
 *
 * El login ya tenía esto resuelto con `resolveAdminTenantFromRequest`, que en
 * el panel deduce el comercio a partir del email. Se reusa tal cual, con su
 * garantía: filtra por `role: 'admin'`, y un email de admin es único en toda
 * la plataforma porque el alta lo rechaza si ya es admin de cualquier comercio. Dos
 * COMPRADORES sí pueden repetir email entre tiendas, y por eso el filtro de
 * rol no es decorativo.
 *
 * Desde la tienda nada cambia: ahí el comercio se resuelve por dominio y
 * `req.tenantId` llega como siempre.
 */
export const forgotPassword = expressAsyncHandler(async (req, res) => {
  const email = normalizeEmail(req.body?.email)

  let tenantId = req.tenantId
  let tenant = req.tenant || null

  if (!tenantId && email && req.isPlatformAdminSurface) {
    const porEmail = await resolveAdminTenantFromRequest(req, email)

    if (porEmail) {
      tenant = porEmail
      tenantId = porEmail._id
    }
  }

  if (!email || !tenantId) {
    return sendResponse(res, 200, true, 'Si el correo existe, un enlace será enviado.')
  }

  const user = await User.findOne({ email, tenantId })

  if (!user) {
    logger.warn(`Intento de recuperación para email no encontrado: ${email}`)
    return sendResponse(res, 200, true, 'Si el correo existe, un enlace será enviado.')
  }

  const resetToken = crypto.randomBytes(32).toString('hex')
  user.passwordResetToken = hashToken(resetToken)
  user.passwordResetExpires = Date.now() + PASSWORD_RESET_TTL_MS
  await user.save({ validateBeforeSave: false })

  // EL ENLACE TIENE QUE APUNTAR A LA APP DONDE ESA PERSONA TIENE CUENTA
  //
  // `buildFrontendUrl` arma la URL de la TIENDA. Para un admin eso lo manda a
  // un sitio donde no tiene usuario: exactamente el error que ya documenta
  // `getAdminBaseUrl` ("terminaba en un 'ya podés iniciar sesión' sobre la
  // aplicación equivocada"). El rol es el discriminador correcto y no la
  // superficie desde la que pidió: un admin necesita el enlace al panel aunque
  // haya hecho el pedido desde otro lado.
  const rutaDeReseteo = `/reset-password/${resetToken}`
  const resetUrl =
    user.role === 'admin'
      ? buildAdminUrl(rutaDeReseteo, req, tenant)
      : buildFrontendUrl(rutaDeReseteo, req, tenant)

  if (!shouldSendTransactionalEmail()) {
    logger.info(`Correo de recuperación omitido en test para ${user.email}`)
    return sendResponse(res, 200, true, 'Si el correo existe, un enlace será enviado.')
  }

  try {
    // `tenant`, no `req.tenant`: en el panel compartido este último viene
    // vacío y el correo saldría sin la marca del comercio.
    await sendResetPasswordEmail(user, resetUrl, tenant)
    logger.info(`Correo de recuperación enviado a ${user.email}`)
    return sendResponse(res, 200, true, 'Si el correo existe, un enlace será enviado.')
  } catch (error) {
    await User.findByIdAndUpdate(user.id, {
      passwordResetToken: undefined,
      passwordResetExpires: undefined,
    }).setOptions({ tenantId: user.tenantId })
    logger.error(`Error enviando correo a ${user.email}: ${error.message}`)
    return sendResponse(res, 500, false, 'Hubo un problema al enviar el correo.')
  }
})

export const resetPassword = expressAsyncHandler(async (req, res) => {
  const token = String(req.body?.token || '').trim()
  const password = String(req.body?.password || '')

  if (!token || !password) {
    return sendResponse(res, 400, false, 'Token y nueva contraseña son obligatorios')
  }

  if (password.length < 8) {
    return sendResponse(res, 400, false, 'La contraseña debe tener al menos 8 caracteres.')
  }

  const user = await User.findOne({
    passwordResetToken: hashToken(token),
    passwordResetExpires: { $gt: Date.now() },
  }).setOptions({
    ignoreTenant: true,
    platformScope: 'auth:password-reset-token',
  })

  if (!user) {
    return sendResponse(res, 400, false, 'Token inválido o expirado. Solicita uno nuevo.')
  }

  user.password = password
  user.passwordChangedAt = Date.now()
  user.passwordResetToken = undefined
  user.passwordResetExpires = undefined
  user.refreshToken = null
  // El enlace llegó a esa casilla: abrirlo prueba que el correo es de quien lo usa. Es lo
  // que activa a un administrador invitado, que no pasa por la verificación del alta.
  user.isEmailVerified = true
  await user.save()

  // Sin await ni propagación de error: el cambio ya está hecho y es
  // irreversible. Este correo es la única señal que recibiría el dueño de la
  // casilla si el reseteo no fue suyo, pero que no salga no puede convertir
  // una operación exitosa en un error para quien la pidió.
  notifyPasswordChanged(user)

  logger.info(`Contraseña restablecida para: ${user.email}`)
  return sendResponse(
    res,
    200,
    true,
    'Contraseña restablecida correctamente. Ya puedes iniciar sesión.',
  )
})

// =====================================================
// PROFILE / ADMIN USERS
// =====================================================

export const updateUser = expressAsyncHandler(async (req, res) => {
  const userId = getRequestUserId(req)
  const userQuery = getTenantScopedUserQuery(req, userId)
  const updateData = sanitizeProfilePayload(req.body)

  if (!Object.keys(updateData).length) {
    return sendResponse(res, 400, false, 'No hay campos permitidos para actualizar')
  }

  const updated = await User.findOneAndUpdate(userQuery, updateData, {
    returnDocument: 'after',
    runValidators: true,
    select: SAFE_USER_SELECT,
  })

  if (!updated) return sendResponse(res, 404, false, 'Usuario no encontrado')

  logger.info(`Usuario actualizado: ${updated.email}`)
  return sendResponse(res, 200, true, 'Usuario actualizado', updated)
})

export const getAllUsers = expressAsyncHandler(async (req, res) => {
  if (!req.user || req.user.role !== 'admin') {
    return sendResponse(res, 403, false, 'Acceso denegado')
  }

  const tenantId = req.user.tenantId
  if (!tenantId) return sendResponse(res, 400, false, 'Tenant inválido')

  // Solo clientes. Los administradores tienen su pantalla (Equipo): mezclados acá, uno
  // podía bloquear o borrar a otro, dueño incluido, desde las acciones de clientes.
  const users = await User.find({ tenantId, role: 'user' }).select(SAFE_USER_SELECT)
  logger.info(
    `Tenant ${tenantId} | Admin ${req.user.email || req.user._id} obtuvo ${users.length} usuarios`,
  )
  return sendResponse(res, 200, true, 'Usuarios obtenidos', users)
})

export const getUserById = expressAsyncHandler(async (req, res) => {
  const { id } = req.params
  requireValidId(id)

  const user = await User.findOne({
    _id: id,
    tenantId: req.user.tenantId,
    role: 'user',
  }).select(SAFE_USER_SELECT)

  if (!user) return sendResponse(res, 404, false, 'Usuario no encontrado')

  return sendResponse(res, 200, true, 'Usuario obtenido', user)
})

export const deleteUser = expressAsyncHandler(async (req, res) => {
  const { id } = req.params
  requireValidId(id)

  // Solo clientes: un administrador se quita desde Equipo, y solo lo hace el dueño.
  const user = await User.findOneAndDelete({
    _id: id,
    tenantId: req.user.tenantId,
    role: 'user',
  })

  if (!user) return sendResponse(res, 404, false, 'Usuario no encontrado')

  logger.info(`Usuario eliminado: ${user.email}`)
  return sendResponse(res, 200, true, 'Usuario eliminado correctamente')
})

export const blockUser = expressAsyncHandler(async (req, res) => {
  const { id } = req.params
  requireValidId(id)

  // Sin fecha: así se distingue del bloqueo por contraseñas, que vence solo.
  const user = await User.findOneAndUpdate(
    { _id: id, tenantId: req.user.tenantId, role: 'user' },
    { isBlocked: true, blockedUntil: null },
    { returnDocument: 'after' },
  ).select(SAFE_USER_SELECT)

  if (!user) return sendResponse(res, 404, false, 'Usuario no encontrado')

  logger.info(`Usuario bloqueado: ${user.email}`)
  return sendResponse(res, 200, true, 'Usuario bloqueado correctamente', user)
})

export const unblockUser = expressAsyncHandler(async (req, res) => {
  const { id } = req.params
  requireValidId(id)

  const user = await User.findOneAndUpdate(
    { _id: id, tenantId: req.user.tenantId, role: 'user' },
    { isBlocked: false, blockedUntil: null, failedLoginAttempts: 0 },
    { returnDocument: 'after' },
  ).select(SAFE_USER_SELECT)

  if (!user) return sendResponse(res, 404, false, 'Usuario no encontrado')

  logger.info(`Usuario desbloqueado: ${user.email}`)
  return sendResponse(res, 200, true, 'Usuario desbloqueado correctamente', user)
})

/**
 * Verificación manual desde el admin.
 *
 * Mientras el remitente de la plataforma no tenga un dominio propio
 * autenticado (ver docs/EMAIL_PRODUCTION.md), la entrega de los correos de
 * verificación es inconsistente — un comprador real puede quedar sin poder
 * confirmar su cuenta sin que sea culpa suya. Esto le da a un admin ya
 * autenticado una salida explícita para casos de soporte puntuales, sin
 * exponer el token de verificación por ningún canal — es una acción
 * administrativa auditada, no un atajo que evite la verificación.
 */
export const verifyUserManually = expressAsyncHandler(async (req, res) => {
  const { id } = req.params
  requireValidId(id)

  const user = await User.findOne({ _id: id, tenantId: req.user.tenantId, role: 'user' })

  if (!user) return sendResponse(res, 404, false, 'Usuario no encontrado')

  if (user.isEmailVerified) {
    return sendResponse(res, 409, false, 'El usuario ya estaba verificado')
  }

  user.isEmailVerified = true
  user.emailVerificationToken = undefined
  user.emailVerificationExpires = undefined
  await user.save({ validateBeforeSave: false })

  // Rastro de auditoría explícito: esto bypassea la prueba de que el dueño
  // de la casilla la controla, así que queda registrado quién lo autorizó.
  logger.info(
    `Verificación manual: ${user.email} verificado a mano por admin ${req.user.email || req.user._id} (tenant ${req.user.tenantId})`,
  )

  if (shouldSendTransactionalEmail()) {
    const tenant = await Tenant.findById(user.tenantId).select('name domains settings email').lean()

    sendWelcomeEmail(user, tenant).catch(error => {
      logger.error(`No se pudo enviar la bienvenida a ${user.email}: ${error.message}`)
    })
  }

  const safeUser = await User.findById(user._id).select(SAFE_USER_SELECT)
  return sendResponse(res, 200, true, 'Usuario verificado manualmente', safeUser)
})

// =====================================================
// WISHLIST
// =====================================================

export const getWishlist = expressAsyncHandler(async (req, res) => {
  const userId = getRequestUserId(req)
  const tenantId = req.tenantId

  requireValidId(userId, 'Usuario inválido')
  requireValidId(tenantId, 'Tenant inválido')

  const user = await User.findOne({ _id: userId, tenantId }).populate({
    path: 'wishlist',
    match: {
      tenantId,
      isDeleted: { $ne: true },
      visibility: 'visible',
      status: { $in: ['active', 'out-of-stock'] },
    },
    select: 'title price images slug stock tenantId status visibility',
  })

  if (!user) return sendResponse(res, 404, false, 'Usuario no encontrado')

  return sendResponse(res, 200, true, 'Wishlist obtenida', user.wishlist.filter(Boolean))
})

export const toggleWishlist = expressAsyncHandler(async (req, res) => {
  const { productId } = req.params
  const userId = getRequestUserId(req)
  const tenantId = req.tenantId

  requireValidId(userId, 'Usuario inválido')
  requireValidId(productId, 'ID de producto inválido')
  requireValidId(tenantId, 'Tenant inválido')

  const product = await Product.findOne({
    _id: productId,
    tenantId,
    isDeleted: { $ne: true },
    visibility: 'visible',
    status: { $in: ['active', 'out-of-stock'] },
  })

  if (!product) {
    return sendResponse(res, 404, false, 'El producto no pertenece a este comercio o no existe.')
  }

  const user = await User.findOne({ _id: userId, tenantId })
  if (!user) return sendResponse(res, 404, false, 'Usuario no encontrado')

  const alreadyAdded = user.wishlist.some(id => String(id) === String(productId))
  const updateAction = alreadyAdded
    ? { $pull: { wishlist: productId } }
    : { $addToSet: { wishlist: productId } }

  const updatedUser = await User.findOneAndUpdate({ _id: userId, tenantId }, updateAction, {
    returnDocument: 'after',
  }).populate({
    path: 'wishlist',
    match: { tenantId },
    select: 'title price images slug stock tenantId',
  })

  const message = alreadyAdded
    ? 'Producto eliminado de la lista de deseos.'
    : 'Producto añadido a la lista de deseos.'

  if (!alreadyAdded) {
    scheduleWishlistPromotionNotification({
      tenantId,
      userId,
      productId,
    })
  }

  return sendResponse(res, 200, true, message, updatedUser.wishlist.filter(Boolean))
})

// =====================================================
// ADDRESS
// =====================================================

export const validateAddress = [
  body('address')
    .trim()
    .notEmpty()
    .withMessage('La dirección es obligatoria')
    .isString()
    .withMessage('La dirección debe ser un texto válido'),
]

export const saveAddress = [
  ...validateAddress,
  expressAsyncHandler(async (req, res) => {
    const errors = validationResult(req)
    if (!errors.isEmpty()) {
      return sendResponse(
        res,
        400,
        false,
        'Error de validación',
        errors.array().map(err => err.msg),
      )
    }

    const userId = getRequestUserId(req)
    const userQuery = getTenantScopedUserQuery(req, userId)

    const updatedUser = await User.findOneAndUpdate(
      userQuery,
      { address: req.body.address },
      { returnDocument: 'after', runValidators: true, select: SAFE_USER_SELECT },
    )

    if (!updatedUser) return sendResponse(res, 404, false, 'Usuario no encontrado')

    return sendResponse(res, 200, true, 'Dirección actualizada correctamente', updatedUser)
  }),
]

// =====================================================
// CART
// =====================================================

export const userCart = expressAsyncHandler(async (req, res) => {
  const userId = getRequestUserId(req)
  // req.tenantId solo (resuelto por dominio/header, controlable por el
  // cliente) sin cruzarlo contra el tenant real del usuario autenticado
  // permitía crear/leer/borrar carritos taggeados con un tenant ajeno al
  // usuario. resolveAuthorizedTenantFromRequest es el mismo helper que ya
  // usa el resto del panel (dashboardCtrl.js, tenantSettingsCtrl.js, etc.)
  // para esa doble verificación.
  const { tenantId } = resolveAuthorizedTenantFromRequest(req, {
    requireUserTenant: true,
  })
  const {
    productId,
    quantity,
    colorId,
    size,
    gender,
    variantId,
    selectedAttributes,
    variantAttributes,
  } = req.body || {}

  requireValidId(userId, 'No autorizado')
  requireValidId(productId, 'productId inválido')
  requireValidId(tenantId, 'tenantId inválido')

  const normalizedQuantity = toSafeQuantity(quantity || 1)
  if (!normalizedQuantity) {
    return sendResponse(res, 400, false, 'Cantidad inválida')
  }

  const product = await Product.findOne({
    _id: productId,
    tenantId,
    isDeleted: { $ne: true },
    visibility: 'visible',
    status: { $in: ['active', 'out-of-stock'] },
  })
    .select(
      'price title images currency stock isDeleted status visibility hasVariants variants tenantId',
    )
    .lean()

  if (!product || product.isDeleted || product.visibility !== 'visible') {
    return sendResponse(res, 404, false, 'Producto no disponible')
  }

  if (!['active', 'out-of-stock'].includes(product.status)) {
    return sendResponse(res, 404, false, 'Producto no disponible')
  }

  const hasVariants = Boolean(product.hasVariants || product.variants?.length > 0)
  let resolvedVariant = null
  let resolvedAttributes = selectedAttributes || variantAttributes || {}

  if (hasVariants) {
    if (!variantId) return sendResponse(res, 400, false, 'Debes seleccionar una variante válida')

    resolvedVariant = getVariantByIdentifier(product, variantId)
    if (!resolvedVariant) {
      return sendResponse(res, 404, false, 'La variante seleccionada no existe para este producto')
    }
    if (resolvedVariant.isActive === false) {
      return sendResponse(res, 400, false, 'La variante seleccionada está inactiva')
    }
    if (Number(resolvedVariant.stock || 0) < normalizedQuantity) {
      return sendResponse(
        res,
        400,
        false,
        `Stock insuficiente para la variante. Disponible: ${resolvedVariant.stock || 0}`,
      )
    }

    resolvedAttributes = resolvedVariant.attributes || resolvedVariant.combinacion || {}
  } else if (Number(product.stock || 0) < normalizedQuantity) {
    return sendResponse(res, 400, false, `Stock insuficiente. Disponible: ${product.stock || 0}`)
  }

  let cart = await Cart.findOne({ userId, tenantId })
  if (!cart) cart = await Cart.create({ userId, tenantId, products: [] })

  const pricing = await resolveCartPricing({
    tenantId,
    product,
    variant: resolvedVariant,
  })

  const finalVariantId = resolvedVariant?._id || null
  const finalVariantSku = resolvedVariant?.sku || null
  const finalCartKey = finalVariantId ? `${productId}::${finalVariantId}` : `${productId}::base`
  const finalImage =
    resolvedVariant?.image?.url || product.images?.[0]?.url || '/assets/images/placeholder.png'
  const finalTitle = product.title || 'Producto sin título'

  const variantSnapshot = hasVariants
    ? {
        id: finalVariantId,
        sku: finalVariantSku,
        price: pricing.price,
        originalPrice: pricing.originalPrice,
        discountPercentage: pricing.discountPercentage,
        hasPromotion: pricing.hasPromotion,
        promotionId: pricing.promotionId,
        promotionTitle: pricing.promotionTitle,
        promotionType: pricing.promotionType,
        stock: Number(resolvedVariant?.stock || 0),
        image: finalImage,
        attributes: resolvedAttributes,
      }
    : null

  const { action } = await cart.addOrUpdateProduct({
    product,
    quantity: normalizedQuantity,
    tenantId,
    colorId: colorId || null,
    size: size || null,
    gender: gender || null,
    variantId: finalVariantId,
    variantSku: finalVariantSku,
    variantSKU: finalVariantSku,
    selectedAttributes: resolvedAttributes,
    variantAttributes: resolvedAttributes,
    selectedVariant: variantSnapshot,
    cartKey: finalCartKey,
    title: finalTitle,
    image: finalImage,
    price: pricing.price,
    originalPrice: pricing.originalPrice,
    discountPercentage: pricing.discountPercentage,
    hasPromotion: pricing.hasPromotion,
    promotionId: pricing.promotionId,
    promotionTitle: pricing.promotionTitle,
    promotionType: pricing.promotionType,
    currency: product.currency || 'ARS',
  })

  await cart.populate([
    {
      path: 'products.productId',
      select: 'title price images stock variants hasVariants tenantId',
    },
    { path: 'products.colorId', select: 'title' },
  ])

  return res.status(200).json({
    success: true,
    message:
      action === 'added' ? 'Producto agregado al carrito' : 'Cantidad actualizada en el carrito',
    data: {
      products: cart.products,
      cartTotal: cart.cartTotal,
      totalAfterDiscount: cart.totalAfterDiscount,
    },
  })
})

export const getUserCart = expressAsyncHandler(async (req, res) => {
  const userId = getRequestUserId(req)
  const { tenantId } = resolveAuthorizedTenantFromRequest(req, {
    requireUserTenant: true,
  })

  requireValidId(userId, 'No autorizado')
  requireValidId(tenantId, 'tenantId inválido')

  const cart = await Cart.findOne({ userId, tenantId })
    .populate('products.productId', 'title price images stock variants hasVariants tenantId')
    .populate('products.colorId', 'title')
    .populate('appliedCoupon', 'code discount')
    .lean()

  if (!cart) {
    return res.status(200).json({
      success: true,
      data: {
        products: [],
        cartTotal: 0,
        totalAfterDiscount: 0,
        appliedCoupon: null,
      },
    })
  }

  return res.status(200).json({
    success: true,
    data: {
      products: cart.products,
      cartTotal: cart.cartTotal,
      totalAfterDiscount: cart.totalAfterDiscount,
      appliedCoupon: cart.appliedCoupon,
    },
  })
})

export const removeFromCart = expressAsyncHandler(async (req, res) => {
  const userId = getRequestUserId(req)
  const { tenantId } = resolveAuthorizedTenantFromRequest(req, {
    requireUserTenant: true,
  })
  const { productId } = req.params
  const { variantId, cartKey } = req.query

  requireValidId(userId, 'No autorizado')
  requireValidId(productId, 'ID de producto inválido')
  requireValidId(tenantId, 'tenantId inválido')

  const cart = await Cart.findOne({ userId, tenantId })
  if (!cart) return sendResponse(res, 404, false, 'Carrito no encontrado')

  const initialLength = cart.products.length
  await cart.removeProduct({ productId, variantId: variantId || null, cartKey: cartKey || null })

  if (cart.products.length === initialLength) {
    return sendResponse(res, 404, false, 'Item no encontrado en el carrito')
  }

  await cart.populate([
    {
      path: 'products.productId',
      select: 'title price images stock variants hasVariants tenantId',
    },
    { path: 'products.colorId', select: 'title' },
    { path: 'appliedCoupon', select: 'code discount' },
  ])

  return res.status(200).json({
    success: true,
    message: 'Producto eliminado del carrito',
    data: {
      products: cart.products,
      cartTotal: cart.cartTotal,
      totalAfterDiscount: cart.totalAfterDiscount,
      appliedCoupon: cart.appliedCoupon,
    },
  })
})

export const emptyCart = expressAsyncHandler(async (req, res) => {
  const userId = getRequestUserId(req)
  const { tenantId } = resolveAuthorizedTenantFromRequest(req, {
    requireUserTenant: true,
  })

  requireValidId(userId, 'No autorizado')
  requireValidId(tenantId, 'tenantId inválido')

  await Cart.deleteOne({ userId, tenantId })
  return sendResponse(res, 200, true, 'Carrito vacío correctamente')
})

// =====================================================
// EQUIPO: VARIOS ADMINISTRADORES
// =====================================================
//
// El dueño invita por correo y quita el acceso. Las reglas (quién es dueño, qué plan lo
// incluye, cuántos entran) están en adminIdentityService.

/** Cuánto vale el enlace de una invitación. Más que el de "olvidé mi contraseña". */
const ADMIN_INVITE_TTL_DAYS = 7

const TEAM_MEMBER_FIELDS = 'firstname lastname email isEmailVerified createdAt'

const loadTeamTenant = async req => {
  const tenant = await Tenant.findById(req.user.tenantId).select(TEAM_TENANT_FIELDS).lean()

  if (!tenant) {
    const error = new Error('Tenant inválido')
    error.statusCode = 400
    throw error
  }

  return withTenantOwner(tenant)
}

const requireTeamOwner = (tenant, req) => {
  if (isTenantOwner(tenant, getRequestUserId(req))) return

  const error = new Error('Solo el dueño de la tienda puede cambiar quién la administra.')
  error.statusCode = 403
  throw error
}

const describeTeamMember = (member, tenant) => ({
  _id: member._id,
  firstname: member.firstname,
  lastname: member.lastname,
  email: member.email,
  isOwner: String(member._id) === String(tenant.ownerUserId),
  // Todavía no eligió su contraseña.
  pending: !member.isEmailVerified,
  createdAt: member.createdAt,
})

export const getTeam = expressAsyncHandler(async (req, res) => {
  const tenant = await loadTeamTenant(req)

  const members = await User.find({ tenantId: tenant._id, role: 'admin' })
    .select(TEAM_MEMBER_FIELDS)
    .sort({ createdAt: 1 })
    .setOptions({ tenantId: tenant._id })
    .lean()

  return sendResponse(res, 200, true, 'Equipo obtenido', {
    canManage: isTenantOwner(tenant, getRequestUserId(req)),
    planIncludesTeam: tenantAllowsTeam(tenant),
    maxMembers: MAX_TEAM_ADMINS,
    members: members.map(member => describeTeamMember(member, tenant)),
  })
})

export const inviteAdmin = expressAsyncHandler(async (req, res) => {
  const tenant = await loadTeamTenant(req)
  requireTeamOwner(tenant, req)

  if (!tenantAllowsTeam(tenant)) {
    return res.status(403).json({
      success: false,
      code: 'TEAM_NOT_IN_PLAN',
      message: 'Sumar administradores es parte del plan Profesional.',
    })
  }

  const email = normalizeEmail(req.body?.email)
  const firstname = String(req.body?.firstname || '').trim()
  const lastname = String(req.body?.lastname || '').trim()
  const mobile = normalizeArgentinePhone(String(req.body?.mobile || '').trim())

  if (!email || !firstname || !lastname || !mobile) {
    return sendResponse(res, 400, false, 'Completá nombre, apellido, correo y celular.')
  }

  const actuales = await User.countDocuments({ tenantId: tenant._id, role: 'admin' }).setOptions({
    tenantId: tenant._id,
  })

  if (actuales >= MAX_TEAM_ADMINS) {
    return sendResponse(
      res,
      409,
      false,
      `La tienda ya tiene ${MAX_TEAM_ADMINS} administradores, el máximo. Quitá a alguien para sumar a otra persona.`,
    )
  }

  // Un correo administra una sola tienda: el panel compartido deduce la tienda del correo.
  if (await adminEmailExists(email)) {
    return sendResponse(res, 409, false, 'Ese correo ya administra una tienda en Henkart.')
  }

  if (await User.exists({ email, tenantId: tenant._id }).setOptions({ tenantId: tenant._id })) {
    return sendResponse(
      res,
      409,
      false,
      'Ese correo ya tiene una cuenta de cliente en tu tienda. Usá otro.',
    )
  }

  const token = crypto.randomBytes(32).toString('hex')

  let invited
  try {
    invited = await User.create({
      tenantId: tenant._id,
      email,
      firstname,
      lastname,
      mobile,
      role: 'admin',
      // Nadie la conoce: la que vale es la que elija con el enlace.
      password: crypto.randomBytes(24).toString('base64url'),
      isEmailVerified: false,
      passwordResetToken: hashToken(token),
      passwordResetExpires: Date.now() + ADMIN_INVITE_TTL_DAYS * 24 * 60 * 60 * 1000,
    })
  } catch (error) {
    if (error?.code === 11000) {
      return sendResponse(
        res,
        409,
        false,
        'Ese correo o celular ya está en otra cuenta de tu tienda.',
      )
    }
    if (error?.name === 'ValidationError') {
      return sendResponse(res, 400, false, Object.values(error.errors)[0]?.message || error.message)
    }
    throw error
  }

  // LOS CONTROLES DE ARRIBA, DE NUEVO, CON LA CUENTA YA CREADA
  //
  // Contar y después crear deja una ventana: dos invitaciones a la vez con un lugar libre
  // pasan las dos el tope, y dos tiendas invitando el mismo correo a la vez lo dejan como
  // administrador de las dos (el índice único es por tienda). Ahora que la cuenta existe, se
  // mira otra vez: si sobra, se borra la que acaba de crear este pedido. Si dos chocan, a lo
  // sumo fallan las dos y se vuelve a intentar; nunca quedan las dos.
  const [totalAdmins, correoEnOtraTienda] = await Promise.all([
    User.countDocuments({ tenantId: tenant._id, role: 'admin' }).setOptions({
      tenantId: tenant._id,
    }),
    adminEmailExists(email, null, { exceptUserId: invited._id }),
  ])

  if (totalAdmins > MAX_TEAM_ADMINS || correoEnOtraTienda) {
    await User.deleteOne({ _id: invited._id }).setOptions({ tenantId: tenant._id })
    logger.warn(
      `Invitación de admin revertida por carrera: ${email} | tenant=${tenant._id} | admins=${totalAdmins} | otraTienda=${correoEnOtraTienda}`,
    )
    return sendResponse(
      res,
      409,
      false,
      correoEnOtraTienda
        ? 'Ese correo ya administra una tienda en Henkart.'
        : `La tienda ya tiene ${MAX_TEAM_ADMINS} administradores, el máximo. Quitá a alguien para sumar a otra persona.`,
    )
  }

  if (shouldSendTransactionalEmail()) {
    try {
      await sendAdminInviteEmail({
        user: invited,
        url: buildAdminUrl(`/reset-password/${token}`, req, tenant),
        tenant,
        invitedBy: [req.user?.firstname, req.user?.lastname].filter(Boolean).join(' '),
        expiresInDays: ADMIN_INVITE_TTL_DAYS,
      })
    } catch (error) {
      // Sin el correo, la cuenta no sirve y bloquea ese email para volver a invitarlo.
      await User.deleteOne({ _id: invited._id }).setOptions({ tenantId: tenant._id })
      logger.error(`No salió la invitación de admin a ${email}: ${error.message}`)
      return sendResponse(res, 502, false, 'No pudimos mandar la invitación. Probá de nuevo.')
    }
  }

  logger.info(`Admin invitado: ${email} | tenant=${tenant._id} | por=${req.user?.email}`)

  return sendResponse(
    res,
    201,
    true,
    `Le mandamos la invitación a ${email}.`,
    describeTeamMember(invited, tenant),
  )
})

export const removeAdmin = expressAsyncHandler(async (req, res) => {
  const { id } = req.params
  requireValidId(id)

  const tenant = await loadTeamTenant(req)
  requireTeamOwner(tenant, req)

  if (String(id) === String(getRequestUserId(req)) || String(id) === String(tenant.ownerUserId)) {
    return sendResponse(res, 400, false, 'El dueño de la tienda no se puede quitar.')
  }

  // Se borra la cuenta: con ella se van sus sesiones, que ya no encuentran a quién renovar.
  const removed = await User.findOneAndDelete({
    _id: id,
    tenantId: tenant._id,
    role: 'admin',
  }).setOptions({ tenantId: tenant._id })

  if (!removed) return sendResponse(res, 404, false, 'Administrador no encontrado')

  logger.info(`Admin quitado: ${removed.email} | tenant=${tenant._id} | por=${req.user?.email}`)
  return sendResponse(res, 200, true, `${removed.email} ya no puede entrar al panel.`)
})
