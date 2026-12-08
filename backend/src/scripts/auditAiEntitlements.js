// Informe de entitlement de IA por tenant. SOLO LECTURA: no actualiza documentos.
import mongoose from 'mongoose'
import connectDB from '../../config/connectDB.js'
import Tenant from '../models/tenantModel.js'
import { getCurrentPeriod } from '../services/ai/aiPeriod.js'
import {
  getLastChargeTime,
  isBillingExemptTenant,
  isPeriodPaid,
  PERIOD_ALLOWANCE_FIELDS,
} from '../services/ai/aiPlanPolicy.js'

const toDate = value => {
  if (value == null || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export const classifyTenantEntitlement = (tenant, now = new Date()) => {
  const status = String(tenant?.subscriptionStatus || '').trim().toLowerCase()
  const trialEndsAt = toDate(tenant?.trialEndsAt)
  const mp = tenant?.integrations?.subscriptionMercadoPago || {}
  const mpPeriodEnd = toDate(mp.currentPeriodEnd)
  const mpLastPaymentAt = toDate(mp.lastPaymentAt)
  const hasMpSubscription = Boolean(String(mp.subscriptionId || '').trim())
  const mpStatus = String(mp.status || '').trim().toLowerCase() || null
  // El cobro que cuenta para la IA: importe + fecha de un cobro aprobado (getLastChargeTime).
  // `lastPaymentAt` solo no alcanza: también lo escribe la autorización.
  const cobro = getLastChargeTime(tenant)
  const verifiedChargeAt = Number.isFinite(cobro) ? new Date(cobro) : null
  const billingExempt = isBillingExemptTenant(tenant)

  let classification = 'review_unknown_status'
  if (status === 'active') {
    // Lo que le pasa a cada uno con getPeriodAllowance: exento, cupo entero; sin cobro
    // verificado, la parte de la prueba; con un cobro de hace más de un mes, sin IA.
    if (billingExempt) classification = 'active_billing_exempt'
    else if (!verifiedChargeAt) classification = 'active_without_verified_charge'
    else if (isPeriodPaid(tenant, { period: getCurrentPeriod(now) })) classification = 'active_paid'
    else classification = 'active_payment_period_expired'
  } else if (status === 'trialing') {
    if (!trialEndsAt) classification = 'trial_missing_or_invalid_end'
    else if (trialEndsAt.getTime() > now.getTime()) classification = 'trial_valid_until_date'
    else classification = 'trial_expired'
  } else if (status === 'past_due') classification = 'past_due_review_grace_and_provider'
  else if (status === 'cancelled' || status === 'expired') classification = 'subscription_blocked_status'

  return {
    classification,
    subscriptionStatus: status || null,
    plan: String(tenant?.plan || '').trim() || null,
    trialEndsAt: trialEndsAt ? trialEndsAt.toISOString() : null,
    hasMpSubscription,
    mpStatus,
    mpPeriodEnd: mpPeriodEnd ? mpPeriodEnd.toISOString() : null,
    mpLastPaymentAt: mpLastPaymentAt ? mpLastPaymentAt.toISOString() : null,
    verifiedChargeAt: verifiedChargeAt ? verifiedChargeAt.toISOString() : null,
    billingExempt,
    providerEvidence: {
      hasSubscriptionId: hasMpSubscription,
      hasFutureBillingPeriod: Boolean(mpPeriodEnd && mpPeriodEnd.getTime() > now.getTime()),
      hasRecordedPayment: Boolean(mpLastPaymentAt),
      hasVerifiedCharge: Boolean(verifiedChargeAt),
    },
  }
}

const run = async () => {
  await connectDB()
  try {
    const now = new Date()
    const tenants = await Tenant.find({})
      .select(
        'slug plan subscriptionPastDueAt integrations.subscriptionMercadoPago.subscriptionId ' +
          'integrations.subscriptionMercadoPago.status integrations.subscriptionMercadoPago.currentPeriodEnd ' +
          `integrations.subscriptionMercadoPago.lastPaymentAt ${PERIOD_ALLOWANCE_FIELDS}`,
      )
      .setOptions({ ignoreTenant: true, platformScope: 'script:audit-ai-entitlements-readonly' })
      .lean()

    const rows = tenants.map(tenant => ({
      tenantId: String(tenant._id),
      slug: String(tenant.slug || ''),
      ...classifyTenantEntitlement(tenant, now),
      subscriptionPastDueAt: toDate(tenant.subscriptionPastDueAt)?.toISOString() || null,
    }))
    const summary = rows.reduce((acc, row) => {
      acc[row.classification] = (acc[row.classification] || 0) + 1
      return acc
    }, {})

    console.log(JSON.stringify({
      generatedAt: now.toISOString(),
      mode: 'READ_ONLY',
      totalTenants: rows.length,
      summary,
      tenants: rows,
      warning: 'No se modificó ningún tenant. La evidencia de Mercado Pago requiere verificación antes de cambiar entitlement.',
    }, null, 2))
  } finally {
    await mongoose.disconnect()
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  run().catch(error => {
    console.error('[AI ENTITLEMENT AUDIT] Error; no se aplicaron cambios:', error.message)
    process.exitCode = 1
  })
}
