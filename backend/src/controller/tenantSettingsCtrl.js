import asyncHandler from 'express-async-handler'
import Tenant from '../models/tenantModel.js'
import { resolveAuthorizedTenantFromRequest } from '../utils/requestContext.js'
import {
  clearTenantSendingDomain,
  getTenantEmailIdentity,
  refreshTenantDomainStatus,
  registerTenantSendingDomain,
} from '../services/email/tenantEmailDomainService.js'
import {
  listTenantDomains,
  registerTenantDomain,
  removeTenantDomain,
  verifyTenantDomain,
} from '../services/tenant/tenantDomainService.js'
import {
  isEdgeProvisioningEnabled,
  SUPERFICIE as EDGE_SURFACE,
} from '../services/tenant/edgeDomainService.js'
import { isValidEmail } from '../services/email/emailShared.js'
import {
  getDefaultPolicies,
  POLICY_KEYS,
  POLICY_MAX_LENGTH,
} from '../services/tenant/legalTexts.js'
import {
  getPlatformDefaults,
  getPlatformLegal,
  hasAccepted,
  isPlatformTenant,
  PLATFORM_POLICY_KEYS,
  recordAcceptance,
} from '../services/platform/platformLegal.js'
import { getStorePauseNotice, STORE_PAUSE_FIELDS } from '../services/platform/storePauseService.js'

// Uso genérico (no solo emails): algunos campos de este controller son texto
// libre potencialmente multilínea (descripción, dirección), así que no puede
// compartir el sanitizeString de emailShared, que corta saltos de línea a
// propósito para valores que terminan en headers de email.
const clean = value => String(value ?? '').trim()

// El código de Google Search Console para verificar la tienda con una etiqueta HTML. El comercio
// puede pegar la etiqueta entera (<meta name="google-site-verification" content="...">) o solo
// el valor. null: lo vació. undefined: no es un código de Google.
const CODIGO_DE_GOOGLE = /^[A-Za-z0-9_-]{10,100}$/

export const parseGoogleSiteVerification = value => {
  const text = clean(value)
  if (!text) return null

  if (text.startsWith('<')) {
    if (!/google-site-verification/i.test(text)) return undefined
    const content = text.match(/\bcontent\s*=\s*["']([^"']*)["']/i)
    return content && CODIGO_DE_GOOGLE.test(content[1].trim()) ? content[1].trim() : undefined
  }

  return CODIGO_DE_GOOGLE.test(text) ? text : undefined
}

const requireTenantId = req =>
  resolveAuthorizedTenantFromRequest(req, { requireUserTenant: true }).tenantId

const ONBOARDING_STEPS = [
  'account',
  'store',
  'theme',
  'products',
  'payments',
  'domain',
  'completed',
]

// La cuenta de Henkart no tiene textos de tienda: los suyos son sus condiciones como proveedor
// del software.
const policyInfo = tenant => {
  const isPlatform = isPlatformTenant(tenant)

  return {
    isPlatform,
    policyDefaults: isPlatform ? getPlatformDefaults(tenant) : getDefaultPolicies(tenant),
  }
}

export const getTenantSettings = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)

  const tenant = await Tenant.findById(tenantId)
    .select(
      `name slug settings onboarding plan currency locale timezone country ${STORE_PAUSE_FIELDS}`,
    )
    .lean()

  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Tenant no encontrado' })
  }

  return res.status(200).json({
    success: true,
    data: {
      name: tenant.name,
      slug: tenant.slug,
      plan: tenant.plan,
      subscriptionStatus: tenant.subscriptionStatus,
      trialEndsAt: tenant.trialEndsAt,
      storePause: getStorePauseNotice(tenant),
      currency: tenant.currency,
      locale: tenant.locale,
      timezone: tenant.timezone,
      country: tenant.country,
      settings: tenant.settings,
      ...policyInfo(tenant),
      onboarding: tenant.onboarding,
    },
  })
})

/**
 * GET /api/tenants/me/email-domain
 */
export const getEmailDomain = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)

  return res.status(200).json({
    success: true,
    data: await getTenantEmailIdentity(tenantId),
  })
})

/**
 * PUT /api/tenants/me/email-domain
 *
 * Declara desde qué dirección quiere enviar el comercio. No cambia el
 * remitente todavía: hasta que el dominio esté verificado por DNS, los
 * correos siguen saliendo por la plataforma.
 */
export const updateEmailDomain = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const fromAddress = clean(req.body?.fromAddress)

  if (!isValidEmail(fromAddress)) {
    return res.status(400).json({
      success: false,
      message: 'Ingresá una dirección de correo válida.',
    })
  }

  const data = await registerTenantSendingDomain({ tenantId, fromAddress })

  return res.status(200).json({
    success: true,
    message: 'Dominio registrado. Cargá los registros DNS y después verificá el estado.',
    data,
  })
})

/**
 * POST /api/tenants/me/email-domain/verify
 */
export const verifyEmailDomain = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const data = await refreshTenantDomainStatus(tenantId)

  return res.status(200).json({
    success: true,
    message: data.usingOwnDomain
      ? 'Dominio verificado: tus correos ya salen desde tu dirección.'
      : 'El dominio todavía no está verificado. Los cambios de DNS pueden tardar en propagarse.',
    data,
  })
})

/**
 * DELETE /api/tenants/me/email-domain
 */
export const deleteEmailDomain = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const data = await clearTenantSendingDomain(tenantId)

  return res.status(200).json({
    success: true,
    message: 'Volvés a enviar desde la dirección de la plataforma.',
    data,
  })
})

// =====================================================
// Dominios propios del comercio
// =====================================================
//
// Mismo patrón que el dominio de envío de correo: el controller es delgado y la
// lógica —validación, token, DNS, transiciones de estado— vive en el servicio,
// que se puede probar sin levantar HTTP.
//
// `requireTenantId` usa resolveAuthorizedTenantFromRequest, así que estas rutas
// ya cruzan el comercio del JWT contra el del dominio.

/**
 * GET /api/tenants/me/domains
 */
export const getDomains = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const domains = await listTenantDomains(tenantId)

  // LA CAPACIDAD LA DECLARA EL BACKEND, NO LA ASUME EL PANEL
  //
  // Dar de alta un dominio para el panel solo termina bien si la plataforma
  // puede registrarlo en el proyecto del panel en el borde. Sin
  // VERCEL_ADMIN_PROJECT_ID el dominio queda verificado y sin servir: el
  // comercio apunta su DNS, espera, y no pasa nada.
  //
  // Un botón que promete eso es peor que no tenerlo, así que el panel pregunta
  // en vez de suponer. Si mañana se configura la variable, el botón aparece
  // solo — sin desplegar el frontend.
  return res.status(200).json({
    success: true,
    data: domains,
    capabilities: {
      adminDomain: isEdgeProvisioningEnabled(EDGE_SURFACE.PANEL),
    },
  })
})

/**
 * POST /api/tenants/me/domains
 *
 * Da de alta el dominio en estado PENDIENTE y devuelve qué cargar en el DNS.
 * Pendiente no es un trámite: findTenantByDomainCandidates exige 'active', así
 * que hasta verificar, el dominio no resuelve a nada.
 */
export const addDomain = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const data = await registerTenantDomain({
    tenantId,
    hostname: clean(req.body?.hostname),
    // Sin `surface` el servicio asume tienda, que es lo que pide casi toda
    // alta. Un comercio que quiere su propio panel manda 'admin' y da de alta
    // un segundo hostname para eso: un hostname sirve una sola aplicación.
    ...(clean(req.body?.surface) ? { surface: clean(req.body.surface) } : {}),
  })

  return res.status(201).json({
    success: true,
    message: 'Dominio cargado. Creá el registro TXT y después verificalo.',
    data,
  })
})

/**
 * POST /api/tenants/me/domains/verify
 *
 * El hostname va en el cuerpo y no en la ruta: un dominio con puntos en un
 * parámetro de path obliga a encodear y se rompe con facilidad.
 */
export const verifyDomain = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const data = await verifyTenantDomain({
    tenantId,
    hostname: clean(req.body?.hostname),
  })

  return res.status(200).json({
    success: true,
    message: data.verified
      ? 'Dominio verificado: ya podés usarlo.'
      : 'Todavía no vemos el registro TXT. Los cambios de DNS pueden tardar en propagarse.',
    data,
  })
})

/**
 * DELETE /api/tenants/me/domains
 */
export const deleteDomain = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const data = await removeTenantDomain({
    tenantId,
    hostname: clean(req.body?.hostname),
  })

  return res.status(200).json({
    success: true,
    message: 'Dominio dado de baja.',
    data,
  })
})

export const updateTenantSettings = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const body = req.body || {}

  const tenant = await Tenant.findById(tenantId)
  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Tenant no encontrado' })
  }

  if (body.name !== undefined) {
    const name = clean(body.name)
    if (name.length < 3 || name.length > 120) {
      return res.status(400).json({
        success: false,
        message: 'El nombre debe tener entre 3 y 120 caracteres',
      })
    }
    tenant.name = name
  }

  if (body.currency !== undefined) {
    tenant.currency = clean(body.currency).toUpperCase().slice(0, 3) || 'ARS'
  }

  if (body.settings?.branding) {
    const b = body.settings.branding
    if (b.logoUrl !== undefined)
      tenant.settings.branding.logoUrl = clean(b.logoUrl).slice(0, 500) || null
    if (b.faviconUrl !== undefined)
      tenant.settings.branding.faviconUrl = clean(b.faviconUrl).slice(0, 500) || null
  }

  if (body.settings?.store) {
    const s = body.settings.store
    if (s.description !== undefined)
      tenant.settings.store.description = clean(s.description).slice(0, 300)
    if (s.contactEmail !== undefined) {
      const email = clean(s.contactEmail)
      tenant.settings.store.contactEmail = email && isValidEmail(email) ? email.toLowerCase() : null
    }
    if (s.contactPhone !== undefined)
      tenant.settings.store.contactPhone = clean(s.contactPhone).slice(0, 30) || null
    if (s.address !== undefined) tenant.settings.store.address = clean(s.address).slice(0, 200)
    if (s.legalName !== undefined)
      tenant.settings.store.legalName = clean(s.legalName).slice(0, 120)
    if (s.taxId !== undefined) tenant.settings.store.taxId = clean(s.taxId).slice(0, 20)
  }

  if (body.settings?.policies) {
    const policies = body.settings.policies
    const keys = isPlatformTenant(tenant) ? Object.values(PLATFORM_POLICY_KEYS) : POLICY_KEYS

    for (const key of keys) {
      if (policies[key] === undefined) continue

      const text = clean(policies[key])

      // Acá no se recorta como en los otros campos: un texto legal cortado a la mitad
      // puede decir lo contrario de lo que el comercio escribió.
      if (text.length > POLICY_MAX_LENGTH) {
        return res.status(400).json({
          success: false,
          message: `Cada texto legal puede tener hasta ${POLICY_MAX_LENGTH} caracteres.`,
        })
      }

      tenant.settings.policies[key] = text
    }
  }

  if (body.settings?.seo?.googleSiteVerification !== undefined) {
    const code = parseGoogleSiteVerification(body.settings.seo.googleSiteVerification)

    if (code === undefined) {
      return res.status(400).json({
        success: false,
        message:
          'El código de Google no es válido. En Search Console elegí el método «Etiqueta HTML» y pegá la etiqueta completa.',
      })
    }

    tenant.settings.seo.googleSiteVerification = code
  }

  if (body.settings?.checkout) {
    const c = body.settings.checkout
    if (c.allowGuestCheckout !== undefined)
      tenant.settings.checkout.allowGuestCheckout = Boolean(c.allowGuestCheckout)
  }

  await tenant.save()

  return res.status(200).json({
    success: true,
    message: 'Configuración actualizada',
    data: {
      name: tenant.name,
      currency: tenant.currency,
      settings: tenant.settings,
      ...policyInfo(tenant),
    },
  })
})

export const updateOnboardingStep = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const { step } = req.body || {}

  if (!step || !ONBOARDING_STEPS.includes(step)) {
    return res.status(400).json({
      success: false,
      message: `Paso inválido. Valores: ${ONBOARDING_STEPS.join(', ')}`,
    })
  }

  const update = { 'onboarding.step': step }

  if (step === 'completed') {
    update['onboarding.completed'] = true
    update['onboarding.completedAt'] = new Date()
  }

  const tenant = await Tenant.findByIdAndUpdate(
    tenantId,
    { $set: update },
    { returnDocument: 'after' },
  )
    .select('onboarding')
    .lean()

  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Tenant no encontrado' })
  }

  return res.status(200).json({
    success: true,
    data: { onboarding: tenant.onboarding },
  })
})

// =====================================================
// Condiciones de Henkart que acepta el comercio
// =====================================================

/**
 * GET /api/tenants/me/platform-terms
 *
 * Si le falta aceptar las condiciones vigentes. El comercio de la plataforma no las firma
 * consigo mismo.
 */
export const getPlatformTermsStatus = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const legal = await getPlatformLegal()

  const pending =
    Boolean(legal.version) &&
    String(legal.tenantId) !== String(tenantId) &&
    !(await hasAccepted({ tenantId, version: legal.version }))

  return res.status(200).json({ success: true, data: { pending, version: legal.version } })
})

/**
 * POST /api/tenants/me/platform-terms
 *
 * La versión viene del navegador y no se toma la vigente a ciegas: si el texto cambió
 * mientras lo leía, no puede quedar constancia de que aceptó uno que no vio.
 */
export const acceptPlatformTerms = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const legal = await getPlatformLegal()

  if (!legal.version || clean(req.body?.version) !== legal.version) {
    return res.status(409).json({
      success: false,
      message: 'Las condiciones cambiaron. Recargá la página para leer las nuevas.',
    })
  }

  await recordAcceptance({ legal, tenantId, user: req.user, ip: req.ip })

  return res.status(200).json({ success: true, data: { pending: false } })
})
