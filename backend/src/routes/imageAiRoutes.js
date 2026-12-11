import express from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { SharedRateLimitStore } from '../middlewares/sharedRateLimitStore.js'
import { authMiddleware, isAdmin } from '../middlewares/authMiddleware.js'
import { uploadPhoto } from '../middlewares/uploadImage.js'
import { requireAiEntitlement } from '../middlewares/aiEntitlementMiddleware.js'
import { AI_METRICS } from '../services/ai/aiPlanPolicy.js'
import {
  handleRemoveBackground,
  handleGenerateVariation,
  handleImageAiStatus,
  handleStudioBackground,
} from '../controller/imageAiCtrl.js'

const router = express.Router()

// El recorte local es gratuito en proveedor, pero consume CPU/RAM del backend.
// El límite usa el store compartido del proyecto para que escale entre procesos.
const removeBackgroundLimiter = rateLimit({
  store: new SharedRateLimitStore('image-ai-remove-bg'),
  windowMs: 15 * 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req =>
    `${req.tenantId || req.user?.tenantId || 'no-tenant'}:${ipKeyGenerator(req.ip)}`,
  message: {
    success: false,
    code: 'IMAGE_AI_RATE_LIMIT',
    message:
      'Alcanzaste el límite temporal de eliminación de fondos. Intentá nuevamente más tarde.',
  },
})

// Mismo costo que quitar el fondo (el recorte local es lo caro), con su
// propio contador para que un uso no le coma el cupo temporal al otro.
const studioBackgroundLimiter = rateLimit({
  store: new SharedRateLimitStore('image-ai-studio'),
  windowMs: 15 * 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req =>
    `${req.tenantId || req.user?.tenantId || 'no-tenant'}:${ipKeyGenerator(req.ip)}`,
  message: {
    success: false,
    code: 'IMAGE_AI_RATE_LIMIT',
    message:
      'Alcanzaste el límite temporal de fondos de estudio. Intentá nuevamente en unos minutos.',
  },
})

router.use(authMiddleware)
router.use(isAdmin)

router.get('/status', handleImageAiStatus)

// Quitar el fondo usa exclusivamente RMBG local, por eso no descuenta créditos.
// Si el motor no está disponible, responde 503: no hay fallback a un proveedor pago.
router.post(
  '/remove-background',
  removeBackgroundLimiter,
  uploadPhoto.single('image'),
  handleRemoveBackground,
)

// Fondo de estudio: la composición es local y no usa generación paga. Las fotos
// opacas requieren RMBG local; si no está disponible, la operación falla cerrada.
router.post(
  '/studio-background',
  studioBackgroundLimiter,
  uploadPhoto.single('image'),
  handleStudioBackground,
)

// Generar fondo sí se paga por imagen. El middleware corta temprano al que ya
// no tiene cupo; el cobro atómico lo hace el controller pegado a la llamada.
router.post(
  '/generate-variation',
  // La imagen la paga Henkart aunque el comercio tenga su clave: ver imageAiCtrl.
  requireAiEntitlement(AI_METRICS.IMAGE_EDITS, { forcePlatformBilling: true }),
  uploadPhoto.single('image'),
  handleGenerateVariation,
)

export default router
