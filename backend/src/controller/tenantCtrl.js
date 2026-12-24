// 📁 src/controller/tenantCtrl.js
// VERSIÓN PRODUCCIÓN - RESOLUCIÓN PÚBLICA DE TENANT

import expressAsyncHandler from 'express-async-handler'
import Tenant from '../models/tenantModel.js'
import AiAgent from '../models/aiAgentModel.js'

import { getDomainCandidates, normalizeSlug } from '../utils/domainUtils.js'
import { getWebchatTexts } from '../services/aiAgent/aiAgentProvisioningService.js'
import { getPublicPolicies } from '../services/tenant/legalTexts.js'
import {
  getPlatformLegal,
  isPlatformTenant,
  PLATFORM_DOCS,
} from '../services/platform/platformLegal.js'
import { isStorePaused, STORE_PAUSE_FIELDS } from '../services/platform/storePauseService.js'

// =====================================================
// Helpers
// =====================================================

/**
 * El asistente del chat: si está activo en este comercio y con qué textos arranca.
 *
 * Viaja en la resolución de tenant y no en un endpoint propio porque la
 * tienda ya llama a este endpoint una vez al arrancar: un request más por
 * visita, en todas las páginas, no se justifica.
 *
 * Sin este dato la tienda no tiene forma de saberlo y termina mostrándole la
 * burbuja de chat a todos los compradores, incluso de comercios que nunca
 * activaron el asistente — que al abrirla reciben "un asesor va a revisar tu
 * consulta". Peor que no mostrar nada.
 */
const getPublicAssistant = async tenant => {
  try {
    const agent = await AiAgent.findOne({ tenantId: tenant._id })
      .select('enabled channels.webchat')
      .setOptions({ tenantId: tenant._id })
      .lean()

    if (!agent?.enabled || agent.channels?.webchat?.enabled === false) return { enabled: false }

    return { enabled: true, ...getWebchatTexts({ agent, tenant }) }
  } catch {
    // La resolución de tenant es lo que hace arrancar la tienda entera: si
    // esta consulta falla, la tienda abre sin asistente, no rota.
    return { enabled: false }
  }
}

// Los textos legales pueden pesar decenas de KB y esta respuesta se pide en cada visita:
// se sirven aparte (getTenantPolicies), solo cuando alguien abre una de esas páginas.
const withoutPolicies = tenant => {
  const settings = tenant.toObject ? tenant.toObject().settings : tenant.settings

  return settings ? { ...settings, policies: undefined } : settings
}

const buildPublicTenantResponse = (tenant, aiAssistant) => {
  const primaryDomain = tenant.getPrimaryDomain?.() || null
  const mp = tenant.integrations?.mercadopago
  const meta = tenant.integrations?.meta

  return {
    tenantId: tenant._id,
    name: tenant.name,
    slug: tenant.slug,
    status: tenant.status,
    plan: tenant.plan,
    // Sin pago: la tienda muestra que está en pausa en lugar del catálogo.
    storePaused: isStorePaused(tenant),
    currency: tenant.currency,
    locale: tenant.locale,
    timezone: tenant.timezone,
    country: tenant.country,
    domains: tenant.domains,
    primaryDomain,
    settings: withoutPolicies(tenant),
    paymentMethods: {
      mercadopago: mp?.isEnabled
        ? { publicKey: mp.publicKey || '', mode: mp.mode || 'test' }
        : null,
    },
    // Solo el pixelId — es un identificador público, pensado para vivir en
    // el HTML. El accessToken de Conversions API es select:false y jamás
    // debe salir por acá: ese lado corre server-side (metaCapiService.js).
    tracking: {
      meta: meta?.isEnabled && meta?.pixelId ? { pixelId: meta.pixelId } : null,
    },
    aiAssistant,
  }
}

// =====================================================
// @desc    Resolver tenant por dominio o slug
// @route   GET /api/tenants/resolve?domains=henko.local
// @route   GET /api/tenants/resolve?slug=mi-tienda
// @access  Public
// =====================================================

export const resolveTenant = expressAsyncHandler(async (req, res) => {
  const { domains, domain, slug } = req.query

  if (slug) {
    const cleanSlug = normalizeSlug(slug)

    if (!cleanSlug) {
      return res.status(400).json({
        success: false,
        message: 'Slug inválido',
      })
    }

    const tenantBySlug = await Tenant.findOne({
      slug: cleanSlug,
      status: 'active',
    }).select(
      `_id name slug status plan settings currency locale timezone country integrations.mercadopago.publicKey integrations.mercadopago.isEnabled integrations.mercadopago.mode integrations.meta.pixelId integrations.meta.isEnabled ${STORE_PAUSE_FIELDS}`,
    )

    if (!tenantBySlug) {
      return res.status(404).json({
        success: false,
        message: 'Tenant no encontrado',
      })
    }

    return res.status(200).json({
      success: true,
      data: buildPublicTenantResponse(tenantBySlug, await getPublicAssistant(tenantBySlug)),
    })
  }

  const requestedDomain = domains || domain || req.headers['x-tenant-domain'] || null

  if (!requestedDomain) {
    return res.status(400).json({
      success: false,
      message: 'Se requiere domain, domains, slug o header x-tenant-domain',
    })
  }

  const candidates = getDomainCandidates(requestedDomain)

  if (!candidates.length) {
    return res.status(400).json({
      success: false,
      message: 'Dominio inválido',
    })
  }

  const tenantByDomain = await Tenant.findOne({
    status: 'active',
    $or: [
      { 'domains.hostname': { $in: candidates } },
      { 'domains.normalizedHostname': { $in: candidates } },
      { 'adminDomains.hostname': { $in: candidates } },
      { 'adminDomains.normalizedHostname': { $in: candidates } },

      { legacyDomains: { $in: candidates } },
      { legacyAdminDomains: { $in: candidates } },
    ],
  }).lean()

  if (!tenantByDomain) {
    return res.status(404).json({
      success: false,
      message: 'Tenant no encontrado',
    })
  }

  return res.status(200).json({
    success: true,
    data: buildPublicTenantResponse(tenantByDomain, await getPublicAssistant(tenantByDomain)),
  })
})

// =====================================================
// @desc    Las tiendas que se ven en su subdominio de la plataforma, para el índice de sitemaps
//          de henkart.com.ar (website/api/seo.js). Así Google encuentra cada tienda nueva sin
//          que nadie la cargue a mano.
// @route   GET /api/tenants/sitemap-hosts
// @access  Public: son las direcciones de tiendas públicas, nada más.
// =====================================================

// El máximo de mapas que acepta un índice de sitemaps.
export const MAX_SITEMAP_HOSTS = 50000

const esDominioDeTienda = domain => domain?.status === 'active' && domain.context !== 'admin'

export const getSitemapHosts = expressAsyncHandler(async (req, res) => {
  const tenants = await Tenant.find({
    status: 'active',
    domains: {
      $elemMatch: { type: 'platform_subdomain', status: 'active', context: { $ne: 'admin' } },
    },
  })
    .select(STORE_PAUSE_FIELDS)
    .sort({ _id: 1 })
    .limit(MAX_SITEMAP_HOSTS)
    .lean()

  const hosts = []

  for (const tenant of tenants) {
    // Henkart no es una tienda, y una tienda en pausa por falta de pago no muestra su catálogo.
    if (isPlatformTenant(tenant) || isStorePaused(tenant)) continue

    const dominios = (tenant.domains || []).filter(esDominioDeTienda)

    // Con dominio propio el subdominio redirige a ese dominio, que publica su propio mapa en su
    // robots.txt. Listar el subdominio sería mandar a Google a una redirección.
    if (dominios.some(domain => domain.type === 'custom_domain')) continue

    const subdominio = dominios.find(domain => domain.type === 'platform_subdomain')
    const hostname = String(subdominio?.hostname || '')
      .trim()
      .toLowerCase()

    if (hostname) hosts.push(hostname)
  }

  return res.status(200).json({ success: true, data: hosts })
})

// =====================================================
// @desc    Textos legales de la tienda (los del comercio o el modelo)
// @route   GET /api/tenants/policies
// @access  Public
// =====================================================

export const getTenantPolicies = expressAsyncHandler(async (req, res) => {
  const tenant = await Tenant.findById(req.tenantId)
    .select('name currency settings.store settings.policies')
    .lean()

  return res.status(200).json({ success: true, data: getPublicPolicies(tenant) })
})

// =====================================================
// @desc    Condiciones de Henkart: qué hay publicado y, con ?doc=, el texto
// @route   GET /api/tenants/platform-legal
// @access  Public
// =====================================================

export const getPlatformLegalTexts = expressAsyncHandler(async (req, res) => {
  const { version, docs, texts, store } = await getPlatformLegal()
  const doc = PLATFORM_DOCS.includes(req.query.doc) ? req.query.doc : null

  return res.status(200).json({
    success: true,
    data: {
      version,
      docs,
      seller: {
        legalName: store.legalName || '',
        taxId: store.taxId || '',
        address: store.address || '',
      },
      ...(doc && { text: texts[doc] }),
    },
  })
})
