// 📁 src/routes/webhookRoutes.js
// Rutas para webhooks de terceros (Mercado Pago, etc)

import express from 'express'
import { dispatchMercadoPagoWebhook } from '../controller/mercadoPagoWebhookDispatcher.js'
import {
  handleSendgridEvents,
  handleSesEvents,
  handleResendEvents,
} from '../controller/emailWebhookCtrl.js'
import {
  SUBSCRIPTION_WEBHOOK_ROUTE,
  SENDGRID_WEBHOOK_ROUTE,
  SES_WEBHOOK_ROUTE,
  RESEND_WEBHOOK_ROUTE,
} from '../config/subscriptionConfig.js'

const router = express.Router()

/**
 * POST /api/webhooks/mercadopago/subscription
 * URL pública única de la integración de Mercado Pago.
 * El dispatcher separa suscripciones de pagos de órdenes sin cambiar la URL.
 */
router.post(SUBSCRIPTION_WEBHOOK_ROUTE, dispatchMercadoPagoWebhook)

/**
 * POST /api/webhooks/sendgrid/events
 * Eventos de entrega: delivered, bounce, dropped, blocked, spamreport.
 */
router.post(SENDGRID_WEBHOOK_ROUTE, handleSendgridEvents)

/**
 * POST /api/webhooks/ses/events
 * Eventos de SES y confirmación de suscripción SNS.
 */
router.post(SES_WEBHOOK_ROUTE, handleSesEvents)

/**
 * POST /api/webhooks/resend/events
 * Eventos de entrega firmados con Svix.
 */
router.post(RESEND_WEBHOOK_ROUTE, handleResendEvents)

export default router