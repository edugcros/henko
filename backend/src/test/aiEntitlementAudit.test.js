import { classifyTenantEntitlement } from '../scripts/auditAiEntitlements.js'

describe('classifyTenantEntitlement (read-only report)', () => {
  const now = new Date('2026-12-02T12:00:00.000Z')
  test('classifies trial with future end', () => {
    expect(classifyTenantEntitlement({ subscriptionStatus: 'trialing', trialEndsAt: '2026-12-03T12:00:00.000Z' }, now).classification)
      .toBe('trial_valid_until_date')
  })
  test('classifies missing/invalid and expired trial ends', () => {
    expect(classifyTenantEntitlement({ subscriptionStatus: 'trialing', trialEndsAt: null }, now).classification)
      .toBe('trial_missing_or_invalid_end')
    expect(classifyTenantEntitlement({ subscriptionStatus: 'trialing', trialEndsAt: 'bad-date' }, now).classification)
      .toBe('trial_missing_or_invalid_end')
    expect(classifyTenantEntitlement({ subscriptionStatus: 'trialing', trialEndsAt: '2026-12-01T12:00:00.000Z' }, now).classification)
      .toBe('trial_expired')
  })
  test('provider evidence does not automatically grant entitlement', () => {
    const result = classifyTenantEntitlement({
      subscriptionStatus: 'past_due',
      integrations: { subscriptionMercadoPago: { currentPeriodEnd: '2026-12-05T12:00:00.000Z' } },
    }, now)
    expect(result.classification).toBe('past_due_review_grace_and_provider')
    expect(result.providerEvidence.hasFutureBillingPeriod).toBe(true)
  })
  // Activo lo pone la autorización, no el cobro: el informe separa a quién le pasa qué
  // con la regla del cupo antes de desplegarla.
  describe('active', () => {
    const conCobro = (amount, at) => ({
      subscriptionStatus: 'active',
      integrations: {
        subscriptionMercadoPago: { lastPaymentAmountArs: amount, lastPaymentAmountAt: at },
      },
    })

    afterEach(() => {
      delete process.env.AI_BILLING_EXEMPT_TENANT_IDS
    })

    test('a charge this month is paid', () => {
      const result = classifyTenantEntitlement(conCobro(33000, '2026-12-01T09:00:00.000Z'), now)
      expect(result.classification).toBe('active_paid')
      expect(result.verifiedChargeAt).toBe('2026-12-01T09:00:00.000Z')
    })

    test('the authorization date alone is not a charge', () => {
      const result = classifyTenantEntitlement(
        {
          subscriptionStatus: 'active',
          integrations: { subscriptionMercadoPago: { lastPaymentAt: '2026-12-01T09:00:00.000Z' } },
        },
        now,
      )
      expect(result.classification).toBe('active_without_verified_charge')
      expect(result.providerEvidence.hasVerifiedCharge).toBe(false)
    })

    test('a date without an amount is not a charge', () => {
      expect(
        classifyTenantEntitlement(conCobro(0, '2026-12-01T09:00:00.000Z'), now).classification,
      ).toBe('active_without_verified_charge')
    })

    test('a charge older than last month expired', () => {
      expect(
        classifyTenantEntitlement(conCobro(33000, '2026-10-20T09:00:00.000Z'), now).classification,
      ).toBe('active_payment_period_expired')
    })

    test('an exempt account says so', () => {
      process.env.AI_BILLING_EXEMPT_TENANT_IDS = 'otro, t-interno'
      const result = classifyTenantEntitlement(
        { _id: 't-interno', subscriptionStatus: 'active' },
        now,
      )
      expect(result.classification).toBe('active_billing_exempt')
    })
  })

  test('unknown and cancelled statuses stay blocked/review', () => {
    expect(classifyTenantEntitlement({ subscriptionStatus: 'mystery' }, now).classification).toBe('review_unknown_status')
    expect(classifyTenantEntitlement({ subscriptionStatus: 'cancelled' }, now).classification).toBe('subscription_blocked_status')
  })
})
