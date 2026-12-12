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
    headers: {
      xSignature: { type: String, required: true },
      xRequestId: { type: String, required: true },
    },
    ipAddress: { type: String, default: null },
    status: {
      type: String,
      enum: Object.values(PAYMENT_WEBHOOK_INBOX_STATUS),
      default: PAYMENT_WEBHOOK_INBOX_STATUS.PENDING,
      index: true,
    },
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, default: Date.now, index: true },
    leaseUntil: { type: Date, default: null, index: true },
    workerId: { type: String, default: null },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null },
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', default: null },
    lastError: { type: String, default: null, maxlength: 2000 },
    receivedAt: { type: Date, default: Date.now },
    processedAt: { type: Date, default: null },
    deadAt: { type: Date, default: null },
  },
  { timestamps: true },
)

paymentWebhookInboxSchema.index({ eventKey: 1 }, { unique: true })
paymentWebhookInboxSchema.index({ status: 1, nextAttemptAt: 1, receivedAt: 1 })
paymentWebhookInboxSchema.index({ status: 1, leaseUntil: 1 })

const PaymentWebhookInbox =
  mongoose.models.PaymentWebhookInbox ||
  mongoose.model('PaymentWebhookInbox', paymentWebhookInboxSchema)

export default PaymentWebhookInbox
