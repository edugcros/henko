import mongoose from 'mongoose'

const { Schema } = mongoose

export const PAYMENT_WEBHOOK_INBOX_STATUS = Object.freeze({
  PENDING: 'pending',
  PROCESSING: 'processing',
  RETRY: 'retry',
  PROCESSED: 'processed',
  DEAD: 'dead',
})

const paymentWebhookInboxSchema = new Schema(
  {
    eventKey: { type: String, required: true, trim: true },
    provider: { type: String, required: true, default: 'mercadopago' },
    paymentId: { type: String, required: true, trim: true },
    requestId: { type: String, required: true, trim: true },
    payload: { type: Schema.Types.Mixed, required: true },
    query: { type: Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: Object.values(PAYMENT_WEBHOOK_INBOX_STATUS),
      default: PAYMENT_WEBHOOK_INBOX_STATUS.PENDING,
    },
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    leaseUntil: { type: Date, default: null },
    workerId: { type: String, default: null },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null },
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', default: null },
    lastError: { type: String, default: null, maxlength: 2000 },
    receivedAt: { type: Date, default: Date.now },
    processedAt: { type: Date, default: null },
    deadAt: { type: Date, default: null },
    // Cuándo se avisó por correo que este evento murió. null = todavía nadie se enteró.
    deadNotifiedAt: { type: Date, default: null },
  },
  { timestamps: true },
)

paymentWebhookInboxSchema.index({ eventKey: 1 }, { unique: true })
paymentWebhookInboxSchema.index({ status: 1, nextAttemptAt: 1, receivedAt: 1 })
paymentWebhookInboxSchema.index({ status: 1, leaseUntil: 1 })

// LOS PROCESADOS VENCEN A LOS 90 DÍAS.
//
// Hay una fila por cada aviso de pago de cada tienda, y nada las borraba: con miles de
// comercios la colección crecía sin techo, y con ella el índice único que se consulta en
// cada aviso. 90 días es el mismo criterio que los eventos de suscripción: cubre de sobra
// los reintentos de Mercado Pago, que son de días, y deja margen para investigar un cobro.
//
// Solo los procesados. Los muertos (`dead`) se quedan: son pocos y son justo los que hay
// que mirar. Los pendientes o en reintento tienen `processedAt` en null, que el vencimiento
// no toca.
//
// Producción no crea índices sola: este aparece con
// `npm run migrate:payment-webhook-inbox-indexes:prod`, que solo agrega los que faltan.
paymentWebhookInboxSchema.index(
  { processedAt: 1 },
  {
    name: 'paymentWebhookInbox_processed_ttl',
    expireAfterSeconds: 60 * 60 * 24 * 90,
    partialFilterExpression: { status: PAYMENT_WEBHOOK_INBOX_STATUS.PROCESSED },
  },
)

const PaymentWebhookInbox =
  mongoose.models.PaymentWebhookInbox ||
  mongoose.model('PaymentWebhookInbox', paymentWebhookInboxSchema)

export default PaymentWebhookInbox
