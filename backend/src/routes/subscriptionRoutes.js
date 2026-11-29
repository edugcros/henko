// 📁 src/routes/subscriptionRoutes.js
// Rutas para flujo de suscripción

import express from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { SharedRateLimitStore } from '../middlewares/sharedRateLimitStore.js'

import {
  getSubscriptionPlans,
  getSubscriptionConfig,
  processSubscriptionPayment,
  getCurrentSubscription,
  changeSubscriptionPlan,
  cancelSubscription,
  getSubscriptionInvoices,
} from '../controller/subscriptionCtrl.js'

import { authMiddleware, isAdmin } from '../middlewares/authMiddleware.js'
import {
  requireAdminDomain,
  requireTenant,
  resolveTenantByDomain,
} from '../middlewares/tenantMiddleware.js'

const router = express.Router()

// La suscripción es del COMERCIO, no de quien compra en su tienda.
//
// Estas rutas pedían solo sesión, y resolveAuthorizedTenantFromRequest mira el
// comercio, no el rol. Un cliente de la tienda —rol 'user', con su cuenta del
// mismo comercio— podía cancelarle la suscripción, cambiarle el plan y leer
// sus datos de facturación. Es el mismo contexto del resto de las rutas del
// panel.
const adminContext = [
  resolveTenantByDomain,
  requireTenant,
  requireAdminDomain,
  authMiddleware,
  isAdmin,
]

// =====================================================
// RATE LIMITERS
// =====================================================

const subscriptionPaymentLimiter = rateLimit({
  // Compartido entre instancias: con el almacén por defecto, que vive en la
  // memoria del proceso, este techo se multiplica por la cantidad de procesos.
  store: new SharedRateLimitStore('subscription-payment'),
  windowMs: 60 * 60 * 1000, // 1 hora
  max: 10, // 10 intentos por hora
  standardHeaders: true,
  legacyHeaders: false,

  // req.ip crudo hacía que express-rate-limit abortara la construcción del
  // limiter con ERR_ERL_KEY_GEN_IPV6: sin normalizar, cada dirección de un
  // mismo prefijo IPv6 /64 cuenta como un cliente distinto y el límite se
  // esquiva cambiando de dirección dentro del mismo bloque. Mismo helper que
  // ya usan enqRoute.js y userMetricsRoutes.js.
  keyGenerator: req => {
    const tenantId = req.tenantId || req.user?.tenantId || 'no-tenant'
    const userId = req.user?._id || req.user?.id || (req.ip ? ipKeyGenerator(req.ip) : 'anonymous')
    return `${tenantId}:${userId}`
  },

  message: {
    success: false,
    message: 'Demasiados intentos de pago. Esperá una hora e intentá nuevamente.',
  },
})

// =====================================================
// RUTAS
// =====================================================

/**
 * GET /api/subscriptions/config
 * Obtener configuración de pago (public key MP, plan actual, etc)
 * Acceso: admin del comercio, desde su dominio de panel
 *
 * Devuelve el plan y el estado de suscripción del comercio, así que exige
 * sesión: son datos del tenant, no información pública de pricing (esa vive
 * en la pantalla de planes, que no llama a este endpoint).
 */
// Lista de precios. PÚBLICA y sin resolución de tenant: la pantalla de planes
// la ve un visitante que todavía no tiene comercio ni sesión, y lo que devuelve
// son los precios de venta — información de vidriera.
router.get('/plans', getSubscriptionPlans)

router.get('/config', adminContext, getSubscriptionConfig)

/**
 * POST /api/subscriptions/process-payment
 * Procesar pago de suscripción recurrente en Mercado Pago
 *
 * Body:
 * {
 *   plan: 'starter' | 'pro',
 *   token: '<card_token_mp>',
 *   paymentMethodId: 'credit_card',
 *   issuerId?: '123',
 *   payer: {
 *     name: 'Juan Perez',
 *     email: 'juan@example.com',
 *     identification?: { type: 'DNI', number: '12345678' }
 *   }
 * }
 *
 * Response:
 * {
 *   success: true,
 *   message: 'Suscripción activada exitosamente',
 *   data: {
 *     subscriptionId: '<mp_subscription_id>',
 *     plan: 'starter',
 *     status: 'active' | 'pending'
 *   }
 * }
 */
// Exige sesión: el handler escribe plan, subscriptionStatus y los datos de
// facturación del tenant. Sin authMiddleware cualquiera que resuelva el
// dominio podía mutar la suscripción del comercio, y el rate limit de acá
// arriba degradaba a IP por no tener req.user.
router.post(
  '/process-payment',
  adminContext,
  subscriptionPaymentLimiter,
  processSubscriptionPayment,
)

/**
 * GET /api/subscriptions/current
 * Obtener información actual de suscripción del tenant
 * Acceso: admin del comercio, desde su dominio de panel
 */
router.get('/current', adminContext, getCurrentSubscription)

/**
 * POST /api/subscriptions/change-plan
 * Cambiar plan de suscripción actual
 *
 * Body:
 * {
 *   newPlan: 'starter' | 'pro'
 * }
 *
 * Response:
 * {
 *   success: true,
 *   message: 'Plan actualizado exitosamente',
 *   data: {
 *     plan: 'pro',
 *     status: 'active'
 *   }
 * }
 */
router.post('/change-plan', adminContext, changeSubscriptionPlan)

/**
 * POST /api/subscriptions/cancel
 * Cancelar suscripción actual (el plan se conserva; cambia el estado)
 *
 * Response:
 * {
 *   success: true,
 *   message: 'Suscripción cancelada exitosamente',
 *   data: {
 *     status: 'cancelled',
 *   }
 * }
 */
router.post('/cancel', adminContext, cancelSubscription)

/**
 * GET /api/subscriptions/invoices
 * Obtener historial de pagos/facturas de la suscripción
 *
 * Response:
 * {
 *   success: true,
 *   message: 'Facturas obtenidas',
 *   data: {
 *     invoices: [
 *       {
 *         id: '12345',
 *         status: 'paid' | 'failed' | 'retrying' | 'scheduled' | 'pending' | 'cancelled' | 'refunded',
 *         amount: 40000,
 *         currency: 'ARS',
 *         date: '2026-09-04T00:00:00Z',
 *         reason: 'Suscripción Henkart Plan pro',
 *         retryAttempt: 0
 *       }
 *     ],
 *     subscriptionId: '<mp_subscription_id>'
 *   }
 * }
 */
router.get('/invoices', adminContext, getSubscriptionInvoices)

export default router
