import express from 'express'
import {
  exportReport,
  getDashboardData,
  getReports,
  getSubscriptionMetrics,
} from '../controller/dashboardCtrl.js'
import { authMiddleware, isAdmin } from '../middlewares/authMiddleware.js'
import {
  requireAdminDomain,
  requireTenant,
  resolveTenantByDomain,
} from '../middlewares/tenantMiddleware.js'

const router = express.Router()

// Ruta para enviar correos manualmente
const adminContext = [
  resolveTenantByDomain,
  requireTenant,
  requireAdminDomain,
  authMiddleware,
  isAdmin,
]

router.get('/stats', adminContext, getDashboardData)
router.get('/analytics', adminContext, getDashboardData)
router.get('/analytics/dashboard', adminContext, getDashboardData)
router.get('/subscription-metrics', adminContext, getSubscriptionMetrics)

// Reportes avanzados: solo plan Profesional (lo controla el handler).
router.get('/reports', adminContext, getReports)
router.get('/reports/export', adminContext, exportReport)

export default router
