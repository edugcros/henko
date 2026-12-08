import { jest } from '@jest/globals'
import mongoose from 'mongoose'

process.env.AI_AGENT_SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString('base64url')
process.env.AI_ENFORCE_SUBSCRIPTION = 'true'
process.env.PLAN_PRICE_ARS_STARTER = '10000'
process.env.PLAN_PRICE_TAX_RATE = '0'
process.env.SUBSCRIPTION_PAYMENT_FEE_RATE = '0'
process.env.AI_PROVIDER_TAX_RATE = '0'
process.env.AI_INCLUDED_REVENUE_SHARE = '0.65'
process.env.COMMUNICATIONS_INCLUDED_REVENUE_SHARE = '0.05'
process.env.USD_ARS_RATE = '1000'
process.env.EMAIL_COST_USD_PER_SEND = '0.0004'
process.env.WHATSAPP_COST_USD_PER_SEND = '0.067'

import { crearReplicaEnMemoria } from './testDB.js'

const { default: Tenant } = await import('../models/tenantModel.js')
const { default: AiUsage } = await import('../models/aiUsageModel.js')
const { default: CommunicationSpendOperation } = await import(
  '../models/communicationSpendOperationModel.js',
)
const { invalidateTenantAiProfile } = await import('../services/ai/aiCredentialsService.js')
const {
  reserveTenantCommunicationSpend,
  settleTenantCommunicationSpend,
  sweepStaleTenantCommunicationReservations,
} = await import('../services/ai/aiCommunicationBudgetService.js')
const { getCurrentPeriod } = await import('../services/ai/aiPeriod.js')

const TENANT_ID = new mongoose.Types.ObjectId('64b7f0000000000000000c01')
const PERIODO = getCurrentPeriod()

let mongod

const crearComercioPagador = async () => {
  await Tenant.collection.insertOne({
    _id: TENANT_ID,
    name: 'Comercio de comunicaciones',
    slug: 'comercio-comunicaciones-test',
    plan: 'starter',
    status: 'active',
    subscriptionStatus: 'active',
    integrations: {
      subscriptionMercadoPago: {
        subscriptionId: 'preapproval-communication-test',
        status: 'authorized',
        amountArs: 10000,
        lastPaymentAmountArs: 10000,
        lastPaymentAmountAt: new Date(),
      },
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  await invalidateTenantAiProfile(TENANT_ID)
}

const leerUso = () => AiUsage.collection.findOne({ tenantId: TENANT_ID, period: PERIODO })

beforeAll(async () => {
  mongod = await crearReplicaEnMemoria()
  await mongoose.connect(mongod.getUri())
  await Promise.all([
    Tenant.init(),
    AiUsage.init(),
    CommunicationSpendOperation.init(),
  ])
}, 180000)

afterAll(async () => {
  await invalidateTenantAiProfile(TENANT_ID)
  await mongoose.disconnect()
  await mongod.stop()
}, 180000)

beforeEach(async () => {
  await Promise.all([
    Tenant.collection.deleteMany({}),
    AiUsage.collection.deleteMany({}),
    CommunicationSpendOperation.collection.deleteMany({}),
  ])
  await invalidateTenantAiProfile(TENANT_ID)
  process.env.COMMUNICATIONS_INCLUDED_REVENUE_SHARE = '0.05'
})

describe('presupuesto de comunicaciones por comercio', () => {
  test('reserva email antes del envío y liquida solo tras confirmación', async () => {
    await crearComercioPagador()

    const reservation = await reserveTenantCommunicationSpend({
      tenantId: TENANT_ID,
      channel: 'email',
    })

    expect(reservation.metered).toBe(true)
    expect(reservation.reservedCostUsd).toBeCloseTo(0.0004, 9)

    const reservado = await leerUso()
    expect(reservado.communicationsReservedCostUsd).toBeCloseTo(0.0004, 9)
    expect(reservado.communicationsCostUsd || 0).toBe(0)

    const settled = await settleTenantCommunicationSpend({
      reservation,
      success: true,
      providerMessageId: 'email-message-1',
    })

    expect(settled).toBe(true)
    const liquidado = await leerUso()
    expect(liquidado.communicationsReservedCostUsd).toBe(0)
    expect(liquidado.communicationsCostUsd).toBeCloseTo(0.0004, 9)

    const operation = await CommunicationSpendOperation.collection.findOne({
      tenantId: TENANT_ID,
      operationId: reservation.operationId,
    })
    expect(operation.status).toBe('sent')
    expect(operation.providerMessageId).toBe('email-message-1')
  })

  test('un envío fallido libera la reserva sin registrar gasto', async () => {
    await crearComercioPagador()

    const reservation = await reserveTenantCommunicationSpend({
      tenantId: TENANT_ID,
      channel: 'whatsapp',
    })
    expect(reservation.reservedCostUsd).toBeCloseTo(0.067, 9)

    const settled = await settleTenantCommunicationSpend({
      reservation,
      success: false,
      errorCode: 'WHATSAPP_PROVIDER_REJECTED',
    })

    expect(settled).toBe(true)
    const usage = await leerUso()
    expect(usage.communicationsReservedCostUsd).toBe(0)
    expect(usage.communicationsCostUsd || 0).toBe(0)

    const operation = await CommunicationSpendOperation.collection.findOne({
      tenantId: TENANT_ID,
      operationId: reservation.operationId,
    })
    expect(operation.status).toBe('failed')
    expect(operation.estimatedCostUsd).toBe(0)
  })

  test('no permite superar el presupuesto individual de comunicaciones', async () => {
    await crearComercioPagador()
    process.env.COMMUNICATIONS_INCLUDED_REVENUE_SHARE = '0.001'
    await invalidateTenantAiProfile(TENANT_ID)

    await expect(
      reserveTenantCommunicationSpend({
        tenantId: TENANT_ID,
        channel: 'whatsapp',
      }),
    ).rejects.toMatchObject({ code: 'COMMUNICATION_BUDGET_EXHAUSTED' })
  })

  test('recupera reservas abandonadas y las liquida conservadoramente', async () => {
    await crearComercioPagador()
    const operationId = 'stale-whatsapp-send'

    await AiUsage.collection.insertOne({
      tenantId: TENANT_ID,
      period: PERIODO,
      communicationsReservedCostUsd: 0.067,
      communicationsCostUsd: 0,
    })
    await CommunicationSpendOperation.collection.insertOne({
      tenantId: TENANT_ID,
      period: PERIODO,
      operationId,
      channel: 'whatsapp',
      reservedCostUsd: 0.067,
      estimatedCostUsd: 0,
      status: 'reserved',
      startedAt: new Date(Date.now() - 60 * 60 * 1000),
    })

    const result = await sweepStaleTenantCommunicationReservations({
      olderThanMs: 1000,
      limit: 10,
    })

    expect(result).toEqual({ found: 1, swept: 1 })
    const usage = await leerUso()
    expect(usage.communicationsReservedCostUsd).toBe(0)
    expect(usage.communicationsCostUsd).toBeCloseTo(0.067, 9)

    const operation = await CommunicationSpendOperation.collection.findOne({
      tenantId: TENANT_ID,
      operationId,
    })
    expect(operation.status).toBe('assumed_sent')
    expect(operation.errorCode).toBe('PROCESS_DIED_AFTER_RESERVATION')
  })
})
