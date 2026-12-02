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
  test('unknown and cancelled statuses stay blocked/review', () => {
    expect(classifyTenantEntitlement({ subscriptionStatus: 'mystery' }, now).classification).toBe('review_unknown_status')
    expect(classifyTenantEntitlement({ subscriptionStatus: 'cancelled' }, now).classification).toBe('subscription_blocked_status')
  })
})
