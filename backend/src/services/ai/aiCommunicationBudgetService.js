import { randomUUID } from 'node:crypto'
import mongoose from 'mongoose'

import AiUsage from '../../models/aiUsageModel.js'
import CommunicationSpendOperation, {
  COMMUNICATION_SPEND_STATUS,
} from '../../models/communicationSpendOperationModel.js'
import logger from '../../../config/logger.js'
import { getCurrentPeriod } from './aiPeriod.js'
import {
  applyPeriodAllowanceToCommunicationsCap,
  getEmailCostPerSendUsd,
  getPlanCommunicationsUsdCeiling,
  getTenantPlanFraction,
  getWhatsappCostPerSendUsd,
  getSubscriptionState,
  isBillingExemptTenant,
} from './aiPlanPolicy.js'
import { loadTenantAiProfile } from './aiCredentialsService.js'
import { getTenantAiPolicy } from './platformAiSettingService.js'

const clean = value => String(value ?? '').trim()
const STALE_AFTER_MS = Math.max(Number(process.env.COMMUNICATION_SPEND_STALE_MS) || 30 * 60 * 1000, 60 * 1000)
const STALE_BATCH = Math.min(Math.max(Number(process.env.COMMUNICATION_SPEND_STALE_BATCH) || 200, 1), 1000)

const estimateForChannel = channel => {
  if (channel === 'email') return Number(getEmailCostPerSendUsd())
  if (channel === 'whatsapp') return Number(getWhatsappCostPerSendUsd())
  throw new Error(`Canal de comunicación no soportado: ${channel}`)
}

/**
 * Reserva un envío antes de llamar al proveedor. Una reserva no se cuenta como
 * gasto liquidado, pero ocupa presupuesto para proteger el límite ante concurrencia.
 * Sin tenantId (mensajes operativos de plataforma), no se imputa al plan de un comercio.
 */
export const reserveTenantCommunicationSpend = async ({
  tenantId,
  channel,
  operationId = randomUUID(),
} = {}) => {
  const id = clean(tenantId)
  if (!id) return { metered: false, allowed: true, operationId: null }

  const profile = await loadTenantAiProfile(id)
  if (isBillingExemptTenant({ _id: id })) {
    return { metered: false, allowed: true, operationId: null }
  }

  const entitlement = getSubscriptionState(profile)
  if (!entitlement.entitled) {
    const error = new Error('La suscripción no tiene un pago o período de prueba verificable para incluir comunicaciones.')
    error.code = 'COMMUNICATION_SUBSCRIPTION_INACTIVE'
    throw error
  }

  const policy = await getTenantAiPolicy(id)
  if (policy?.suspended) {
    const error = new Error('Las comunicaciones incluidas están suspendidas para este comercio.')
    error.code = 'COMMUNICATION_TENANT_SUSPENDED'
    throw error
  }

  const period = getCurrentPeriod()
  const estimate = estimateForChannel(channel)
  const planCap = getPlanCommunicationsUsdCeiling(profile.plan, {
    priceArs: profile.planPriceArs,
  })

  if (!(estimate > 0) || !(planCap > 0)) {
    const error = new Error('El plan no tiene presupuesto de comunicaciones configurado.')
    error.code = 'COMMUNICATION_BUDGET_UNCONFIGURED'
    throw error
  }

  const allocatedCap = planCap * getTenantPlanFraction(policy?.share ?? null)
  const cap = applyPeriodAllowanceToCommunicationsCap(allocatedCap, profile.allowance)

  const session = await mongoose.startSession()
  try {
    await session.withTransaction(async () => {
      await AiUsage.updateOne(
        { tenantId: id, period },
        { $setOnInsert: { tenantId: id, period } },
        { upsert: true, session },
      ).setOptions({ tenantId: id })

      await AiUsage.updateOne(
        {
          tenantId: id,
          period,
          $or: [
            { communicationsTrackingStartedAt: null },
            { communicationsTrackingStartedAt: { $exists: false } },
          ],
        },
        { $set: { communicationsTrackingStartedAt: new Date() } },
        { session },
      ).setOptions({ tenantId: id })

      const reserved = await AiUsage.findOneAndUpdate(
        {
          tenantId: id,
          period,
          $expr: {
            $lte: [
              {
                $add: [
                  { $ifNull: ['$communicationsCostUsd', 0] },
                  { $ifNull: ['$communicationsReservedCostUsd', 0] },
                  estimate,
                ],
              },
              cap,
            ],
          },
        },
        {
          $inc: { communicationsReservedCostUsd: estimate },
          $set: { lastActivityAt: new Date() },
        },
        { new: true, session },
      ).setOptions({ tenantId: id })

      if (!reserved) {
        const error = new Error('Se agotó el presupuesto de comunicaciones incluido en el plan.')
        error.code = 'COMMUNICATION_BUDGET_EXHAUSTED'
        throw error
      }

      await CommunicationSpendOperation.create(
        [{
          tenantId: id,
          period,
          operationId,
          channel,
          reservedCostUsd: estimate,
          status: COMMUNICATION_SPEND_STATUS.RESERVED,
          startedAt: new Date(),
        }],
        { session, tenantId: id },
      )
    })

    return {
      metered: true,
      allowed: true,
      tenantId: id,
      period,
      operationId,
      reservedCostUsd: estimate,
      channel,
    }
  } catch (error) {
    if (error?.code === 11000) {
      const duplicate = await CommunicationSpendOperation.findOne({ tenantId: id, operationId })
        .setOptions({ tenantId: id })
        .lean()
      if (duplicate && duplicate.status === COMMUNICATION_SPEND_STATUS.SENT) {
        return { metered: true, allowed: true, replay: true, operationId }
      }
    }
    throw error
  } finally {
    await session.endSession()
  }
}

/**
 * Liquida una reserva después del resultado del proveedor. Si el envío falla,
 * libera el presupuesto; si el envío se confirma, convierte la reserva en gasto.
 */
export const settleTenantCommunicationSpend = async ({
  reservation,
  success,
  providerMessageId = null,
  errorCode = null,
} = {}) => {
  if (!reservation?.metered || !reservation?.tenantId || !reservation?.operationId) return false

  const session = await mongoose.startSession()
  try {
    let settled = false
    await session.withTransaction(async () => {
      const operation = await CommunicationSpendOperation.findOneAndUpdate(
        {
          tenantId: reservation.tenantId,
          operationId: reservation.operationId,
          status: COMMUNICATION_SPEND_STATUS.RESERVED,
        },
        {
          $set: {
            status: success ? COMMUNICATION_SPEND_STATUS.SENT : COMMUNICATION_SPEND_STATUS.FAILED,
            estimatedCostUsd: success ? reservation.reservedCostUsd : 0,
            providerMessageId: providerMessageId ? String(providerMessageId) : null,
            errorCode: errorCode ? String(errorCode).slice(0, 120) : null,
            completedAt: new Date(),
          },
        },
        { new: false, session },
      ).setOptions({ tenantId: reservation.tenantId }).lean()

      if (!operation) return

      await AiUsage.updateOne(
        { tenantId: reservation.tenantId, period: operation.period },
        [{
          $set: {
            communicationsReservedCostUsd: {
              $max: [
                0,
                {
                  $subtract: [
                    { $ifNull: ['$communicationsReservedCostUsd', 0] },
                    Number(operation.reservedCostUsd || 0),
                  ],
                },
              ],
            },
            communicationsCostUsd: {
              $add: [
                { $ifNull: ['$communicationsCostUsd', 0] },
                success ? Number(operation.reservedCostUsd || 0) : 0,
              ],
            },
          },
        }],
        { session },
      ).setOptions({ tenantId: reservation.tenantId })

      settled = true
    })
    return settled
  } finally {
    await session.endSession()
  }
}

/**
 * Una reserva abandonada puede corresponder a un envío que llegó al proveedor
 * justo antes de que el proceso muriera. Se contabiliza conservadoramente como
 * enviado: evita regalar el mensaje y libera el importe comprometido.
 */
export const sweepStaleTenantCommunicationReservations = async ({
  olderThanMs = STALE_AFTER_MS,
  limit = STALE_BATCH,
} = {}) => {
  const cutoff = new Date(Date.now() - olderThanMs)
  const stale = await CommunicationSpendOperation.find({
    status: COMMUNICATION_SPEND_STATUS.RESERVED,
    startedAt: { $lt: cutoff },
  })
    .sort({ startedAt: 1 })
    .limit(limit)
    .setOptions({ ignoreTenant: true, platformScope: 'platform:barrido-comunicaciones-colgadas' })
    .lean()

  let swept = 0
  for (const item of stale) {
    const session = await mongoose.startSession()
    try {
      await session.withTransaction(async () => {
        const claimed = await CommunicationSpendOperation.findOneAndUpdate(
          {
            _id: item._id,
            status: COMMUNICATION_SPEND_STATUS.RESERVED,
          },
          {
            $set: {
              status: COMMUNICATION_SPEND_STATUS.ASSUMED_SENT,
              estimatedCostUsd: Number(item.reservedCostUsd) || 0,
              completedAt: new Date(),
              errorCode: 'PROCESS_DIED_AFTER_RESERVATION',
            },
          },
          { new: false, session },
        ).setOptions({ ignoreTenant: true, platformScope: 'platform:barrido-comunicaciones-colgadas' }).lean()

        if (!claimed) return

        await AiUsage.updateOne(
          { tenantId: item.tenantId, period: item.period },
          [{
            $set: {
              communicationsReservedCostUsd: {
                $max: [
                  0,
                  {
                    $subtract: [
                      { $ifNull: ['$communicationsReservedCostUsd', 0] },
                      Number(item.reservedCostUsd) || 0,
                    ],
                  },
                ],
              },
              communicationsCostUsd: {
                $add: [
                  { $ifNull: ['$communicationsCostUsd', 0] },
                  Number(item.reservedCostUsd) || 0,
                ],
              },
            },
          }],
          { session },
        ).setOptions({ tenantId: item.tenantId })
        swept += 1
      })
    } catch (error) {
      logger.warn('[COMMUNICATION SPEND] No se pudo reconciliar una reserva antigua', {
        tenantId: String(item.tenantId),
        operationId: item.operationId,
        error: error.message,
      })
    } finally {
      await session.endSession()
    }
  }

  if (swept) {
    logger.warn('[COMMUNICATION SPEND] Reservas abandonadas contabilizadas conservadoramente', {
      found: stale.length,
      swept,
      olderThanMinutes: Math.round(olderThanMs / 60000),
    })
  }

  return { found: stale.length, swept }
}

export default {
  reserveTenantCommunicationSpend,
  settleTenantCommunicationSpend,
  sweepStaleTenantCommunicationReservations,
}
