import express from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { SharedRateLimitStore } from '../middlewares/sharedRateLimitStore.js'
import {
  createEnquiry,
  createWithdrawal,
  updateEnquiryStatus,
  deleteEnquiry,
  getEnquiryById,
  getAllEnquiries,
  replyEnquiry,
} from '../controller/enqCtrl.js'

import { authMiddleware, isAdmin } from '../middlewares/authMiddleware.js'
import {
  requireAdminDomain,
  requireShopDomain,
  requireTenant,
  resolveTenantByDomain,
} from '../middlewares/tenantMiddleware.js'

const router = express.Router()

const publicEnquiryLimiter = rateLimit({
  // Compartido entre instancias: con el almacén por defecto, que vive en la
  // memoria del proceso, este techo se multiplica por la cantidad de procesos.
  store: new SharedRateLimitStore('enquiry'),
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,

  keyGenerator: req => `${req.tenantId || 'no-tenant'}:${ipKeyGenerator(req.ip)}`,

  message: {
    success: false,
    message: 'Demasiadas consultas. Intentá nuevamente en unos minutos.',
  },
})

// Cada pedido manda dos correos: un tope propio, más bajo, evita que alguien gaste el cupo
// de envíos de toda la plataforma llenando el formulario.
const withdrawalLimiter = rateLimit({
  store: new SharedRateLimitStore('withdrawal'),
  windowMs: 60 * 60 * 1000,
  max: 5,
  // Equivocarse en el número de pedido no manda correos ni le gasta el cupo a nadie.
  skipFailedRequests: true,
  standardHeaders: true,
  legacyHeaders: false,

  keyGenerator: req => `${req.tenantId || 'no-tenant'}:${ipKeyGenerator(req.ip)}`,

  message: {
    success: false,
    message:
      'Recibimos varios pedidos desde tu conexión. Esperá una hora o escribinos desde Contacto.',
  },
})

// Los intentos fallidos tienen su propio tope, más alto: sin él se podría probar de a miles si
// un correo compró en una tienda.
const withdrawalAttemptsLimiter = rateLimit({
  store: new SharedRateLimitStore('withdrawal-attempts'),
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,

  keyGenerator: req => `${req.tenantId || 'no-tenant'}:${ipKeyGenerator(req.ip)}`,

  message: {
    success: false,
    message: 'Hiciste varios intentos. Esperá una hora o escribinos desde Contacto.',
  },
})

const adminContext = [
  resolveTenantByDomain,
  requireTenant,
  requireAdminDomain,
  authMiddleware,
  isAdmin,
]

router.post('/reply/:id', adminContext, replyEnquiry)
router.post(
  '/',
  resolveTenantByDomain,
  requireTenant,
  requireShopDomain,
  publicEnquiryLimiter,
  createEnquiry,
)
router.post(
  '/withdrawal',
  resolveTenantByDomain,
  requireTenant,
  requireShopDomain,
  withdrawalAttemptsLimiter,
  withdrawalLimiter,
  createWithdrawal,
)
router.get('/get', adminContext, getAllEnquiries)
router.get('/:id', adminContext, getEnquiryById)
router.put('/:id', adminContext, updateEnquiryStatus)
router.delete('/:id', adminContext, deleteEnquiry)

export default router
