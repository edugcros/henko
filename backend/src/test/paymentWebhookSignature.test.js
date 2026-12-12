import crypto from 'node:crypto'

import { verifyMercadoPagoWebhookSignature } from '../services/paymentWebhookService.js'

const makeRequest = secret => {
  const ts = '1730000000'
  const requestId = 'request-test-123'
  const dataId = 'PAYMENT-123'
  const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`
  const v1 = crypto.createHmac('sha256', secret).update(manifest).digest('hex')

  return {
    headers: {
      'x-signature': `ts=${ts},v1=${v1}`,
      'x-request-id': requestId,
    },
    query: { 'data.id': dataId },
    body: {},
  }
}

describe('verifyMercadoPagoWebhookSignature', () => {
  const originalPlatformSecret = process.env.MP_WEBHOOK_SECRET

  afterEach(() => {
    if (originalPlatformSecret === undefined) delete process.env.MP_WEBHOOK_SECRET
    else process.env.MP_WEBHOOK_SECRET = originalPlatformSecret
  })

  test('acepta el secreto de la aplicación del comercio aunque no se permita el global', () => {
    process.env.MP_WEBHOOK_SECRET = 'platform-secret-for-henkart'
    const req = makeRequest('tenant-application-secret')

    expect(
      verifyMercadoPagoWebhookSignature(req, {
        tenantSecret: 'tenant-application-secret',
        allowPlatformSecret: false,
        quiet: true,
      }),
    ).toBe(true)
  })

  test('no acepta el secreto global de HENKO en el endpoint de ventas de un tenant', () => {
    process.env.MP_WEBHOOK_SECRET = 'platform-secret-for-henkart'
    const req = makeRequest('platform-secret-for-henkart')

    expect(
      verifyMercadoPagoWebhookSignature(req, {
        tenantSecret: 'different-tenant-secret',
        allowPlatformSecret: false,
        quiet: true,
      }),
    ).toBe(false)
  })

  test('rechaza la ausencia de secreto tenant aun en desarrollo aunque exista el global', () => {
    process.env.MP_WEBHOOK_SECRET = 'platform-secret-for-henkart'
    const req = makeRequest('platform-secret-for-henkart')

    expect(
      verifyMercadoPagoWebhookSignature(req, {
        tenantSecret: null,
        allowPlatformSecret: false,
        quiet: true,
      }),
    ).toBe(false)
  })

  test('mantiene disponible la validación global para el dispatcher de plataforma', () => {
    process.env.MP_WEBHOOK_SECRET = 'platform-secret-for-henkart'
    const req = makeRequest('platform-secret-for-henkart')

    expect(verifyMercadoPagoWebhookSignature(req, { quiet: true })).toBe(true)
  })
})
