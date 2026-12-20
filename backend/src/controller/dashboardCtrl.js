import expressAsyncHandler from 'express-async-handler'
import {
  buildReportCsv,
  getAdvancedReports,
  getDashboardStats,
  parseReportRange,
  REPORT_EXPORT_TYPES,
} from '../services/statsService.js'
import Tenant from '../models/tenantModel.js'
import { isBillingExemptTenant } from '../services/ai/aiPlanPolicy.js'
import { isPlatformTenant } from '../services/platform/platformLegal.js'
import { resolveAuthorizedTenantFromRequest } from '../utils/requestContext.js'
import { getSubscriptionSummary } from '../services/subscriptionMetricsService.js'
import logger from '../../config/logger.js'

const normalizeTimeframe = value => {
  const raw = String(value || '').trim()
  if (['7d', '30d', '90d', '1y', 'mtd', 'ytd'].includes(raw)) return raw

  const days = Number.parseInt(raw || '30', 10)
  if (days <= 7) return '7d'
  if (days <= 30) return '30d'
  if (days <= 90) return '90d'
  if (days >= 365) return '1y'

  return '30d'
}

// La ruta ya corre resolveTenantByDomain antes de llegar acá (ver
// dashboardRoute.js), así que req.tenantId (resuelto por dominio) existe —
// pero este handler lo ignoraba y confiaba solo en req.user.tenantId (el del
// JWT), sin cruzar uno contra el otro. resolveAuthorizedTenantFromRequest es
// el mismo helper que ya usa el resto del panel admin para esa doble
// verificación.
export const getDashboardData = expressAsyncHandler(async (req, res) => {
  const { tenantId } = resolveAuthorizedTenantFromRequest(req, {
    requireUserTenant: true,
  })

  const timeframe = normalizeTimeframe(req.query.timeframe || req.query.days)

  let stats
  try {
    stats = await getDashboardStats(tenantId, timeframe)
  } catch (error) {
    logger.error('Dashboard error', { error: error.message, stack: error.stack })
    throw error
  }

  return res.status(200).json({
    success: true,
    configured: true,
    timeframe,
    data: stats,
    ...stats,
  })
})

/**
 * Obtener métricas de suscripciones para el tenant actual
 */
export const getSubscriptionMetrics = expressAsyncHandler(async (req, res) => {
  const { tenantId } = resolveAuthorizedTenantFromRequest(req, {
    requireUserTenant: true,
  })

  const subscriptionMetrics = await getSubscriptionSummary(tenantId)

  return res.status(200).json({
    success: true,
    data: subscriptionMetrics,
  })
})

export default getDashboardData

// ─── Reportes avanzados (plan Profesional) ──────────────────────────────────

const PLAN_REQUIRED_MESSAGE = 'Los reportes avanzados son parte del plan Profesional.'

/** El comercio, si su plan incluye los reportes. Si no, ya respondió 403. */
const requireReportsPlan = async (req, res) => {
  const { tenantId } = resolveAuthorizedTenantFromRequest(req, { requireUserTenant: true })
  const tenant = await Tenant.findById(tenantId)
    .select('plan domains.hostname domains.status')
    .lean()

  // La cuenta de Henkart está exenta de cobro pero no es una tienda: no tiene ventas que
  // reportar, y sus "clientes" serían los de nadie.
  const entitled = tenant?.plan === 'pro' || isBillingExemptTenant(tenant)
  if (entitled && !isPlatformTenant(tenant)) return tenantId

  res.status(403).json({ success: false, code: 'PLAN_REQUIRED', message: PLAN_REQUIRED_MESSAGE })
  return null
}

export const getReports = expressAsyncHandler(async (req, res) => {
  const tenantId = await requireReportsPlan(req, res)
  if (!tenantId) return

  const range = parseReportRange(req.query)
  const data = await getAdvancedReports(tenantId, range)

  return res.status(200).json({ success: true, data })
})

export const exportReport = expressAsyncHandler(async (req, res) => {
  const tenantId = await requireReportsPlan(req, res)
  if (!tenantId) return

  const type = String(req.query.type || '')
  if (!REPORT_EXPORT_TYPES.includes(type)) {
    return res.status(400).json({ success: false, message: 'Tipo de exportación desconocido.' })
  }

  const range = parseReportRange(req.query)
  const csv = await buildReportCsv(tenantId, range, type)
  const desde = range.start.toISOString().slice(0, 10)

  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${type}-${desde}.csv"`)
  res.setHeader('Cache-Control', 'no-store')
  return res.status(200).send(csv)
})
