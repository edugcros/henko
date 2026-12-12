import { handleSubscriptionWebhook } from './subscriptionWebhookCtrl.js'
import { verifyMercadoPagoWebhookSignature } from '../services/paymentWebhookService.js'
import logger from '../../config/logger.js'

const SUBSCRIPTION_EVENTS = new Set([
  'subscription_preapproval',
  'subscription_update',
  'subscription_authorized',
  'subscription_failed',
  'subscription_canceled',
  'subscription_authorized_payment',
])

const isSubscriptionPayment = payment => {
  const externalReference = String(payment?.external_reference || '').trim()
  const subscriptionId = String(
    payment?.point_of_interaction?.transaction_data?.subscription_id ||
      payment?.metadata?.preapproval_id ||
      payment?.metadata?.preapprovalId ||
      '',
  ).trim()

  return externalReference.startsWith('sub:') || Boolean(subscriptionId)
}

/**
 * Mercado Pago configura una URL por integración. Este dispatcher conserva
 * esa URL y separa las suscripciones de los pagos de órdenes.
 *
 * payment es ambiguo: puede ser el primer cobro de una suscripción o una
 * compra del storefront. Solo se consulta el recurso antes de clasificarlo
 * cuando la firma global de plataforma es válida. Si no lo es, el controlador
 * de pagos conserva la posibilidad de validar el secreto propio del tenant.
 */
export const dispatchMercadoPagoWebhook = async (req, res) => {
  const type = String(req.body?.type || req.query?.type || '').trim()

  // Los eventos de prueba no representan pagos y nunca deben entrar en la inbox.
  if (type === 'test') {
    return res.status(200).end()
  }

  // `order` trae un recurso de orden y pagos anidados. data.id NO es un paymentId.
  // Hasta implementar y probar un handler que consulte la orden y valide cada
  // pago anidado, pedimos reintento en lugar de confirmar una operación perdida.
  if (type === 'order') {
    logger.error('[MP WEBHOOK ROUTER] Evento order recibido sin handler específico', {
      action: req.body?.action || null,
      orderId: req.body?.data?.id || null,
    })
    return res.status(503).end()
  }

  if (SUBSCRIPTION_EVENTS.has(type)) {
    return handleSubscriptionWebhook(req, res)
  }

  if (type === 'payment') {
    const signedByPlatform = verifyMercadoPagoWebhookSignature(req, { quiet: true })

    if (signedByPlatform) {
      const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.query?.id

      if (!paymentId) return res.status(400).end()

      try {
        const { fetchPlatformPayment } = await import('../services/subscriptionPaymentService.js')
        const payment = await fetchPlatformPayment(String(paymentId))

        if (!payment) {
          logger.warn('[MP WEBHOOK ROUTER] No se pudo clasificar el pago de plataforma', {
            paymentId: String(paymentId),
          })
          return res.status(503).end()
        }

        if (isSubscriptionPayment(payment)) {
          return handleSubscriptionWebhook(req, res)
        }
      } catch (error) {
        logger.error('[MP WEBHOOK ROUTER] Falló la clasificación del pago', {
          paymentId: String(paymentId),
          message: error?.message || 'Error desconocido',
        })
        return res.status(503).end()
      }
    }
  }

  const { mpWebhook } = await import('./paymentController.js')
  return mpWebhook(req, res)
}

export { isSubscriptionPayment }