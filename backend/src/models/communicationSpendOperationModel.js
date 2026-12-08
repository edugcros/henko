import mongoose from 'mongoose'
import { tenantPlugin } from './tenantPlugin.js'

const { Schema } = mongoose

export const COMMUNICATION_SPEND_STATUS = Object.freeze({
  RESERVED: 'reserved',
  SENT: 'sent',
  FAILED: 'failed',
  ASSUMED_SENT: 'assumed_sent',
})

const communicationSpendOperationSchema = new Schema(
  {
    tenantId: {
      type: Schema.Types.ObjectId,
      ref: 'Tenant',
      required: true,
      index: true,
    },
    period: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    operationId: {
      type: String,
      required: true,
      trim: true,
    },
    channel: {
      type: String,
      enum: ['email', 'whatsapp'],
      required: true,
    },
    reservedCostUsd: {
      type: Number,
      required: true,
      min: 0,
    },
    estimatedCostUsd: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: Object.values(COMMUNICATION_SPEND_STATUS),
      default: COMMUNICATION_SPEND_STATUS.RESERVED,
      index: true,
    },
    startedAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    providerMessageId: {
      type: String,
      default: null,
      trim: true,
    },
    errorCode: {
      type: String,
      default: null,
      trim: true,
    },
  },
  { timestamps: true },
)

communicationSpendOperationSchema.plugin(tenantPlugin, { addTenantField: false })
communicationSpendOperationSchema.index({ tenantId: 1, operationId: 1 }, { unique: true })
communicationSpendOperationSchema.index({ tenantId: 1, period: 1, startedAt: 1 })
communicationSpendOperationSchema.index({ status: 1, startedAt: 1 })

const CommunicationSpendOperation =
  mongoose.models.CommunicationSpendOperation ||
  mongoose.model('CommunicationSpendOperation', communicationSpendOperationSchema)

export default CommunicationSpendOperation
