import { jest } from '@jest/globals'

const mockMpWebhook = jest.fn()
const mockSubscriptionWebhook = jest.fn()
const mockVerify = jest.fn()
const mockFetchPayment = jest.fn()
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }

jest.unstable_mockModule('./paymentController.js', () => ({ mpWebhook: mockMpWebhook }))
jest.unstable_mockModule('./subscriptionWebhookCtrl.js', () => ({
  handleSubscriptionWebhook: mockSubscriptionWebhook,
}))
jest.unstable_mockModule('../services/paymentWebhookService.js', () => ({
  verifyMercadoPagoWebhookSignature: mockVerify,
}))
jest.unstable_mockModule('../services/subscriptionPaymentService.js', () => ({
  fetchPlatformPayment: mockFetchPayment,
}))
jest.unstable_mockModule('../../config/logger.js', () => ({ default: mockLogger }))

const { dispatchMercadoPagoWebhook, isSubscriptionPayment } = await import(
  './mercadoPagoWebhookDispatcher.js',
)

const response = () => ({
  code: null,
  ended: false,
  status(code) {
    this.code = code
    return this
  },
  end() {
    this.ended = true
    return this
  },
  
  test('acknowledges test notifications without creating payment work', async () => {
    const res = response()
    await dispatchMercadoPagoWebhook(request('test', 'test-123'), res)

    expect(res.code).toBe(200)
    expect(res.ended).toBe(true)
    expect(mockMpWebhook).not.toHaveBeenCalled()
    expect(mockSubscriptionWebhook).not.toHaveBeenCalled()
    expect(mockFetchPayment).not.toHaveBeenCalled()
  })

  test('does not treat an order resource id as a payment id', async () => {
    const req = request('order', 'order-123')
    req.body.action = 'order.processed'
    req.body.data.transactions = {
      payments: [{ id: 'PAY01K7S9596QBWZRTY02NF', status: 'processed' }],
    }
    const res = response()
    await dispatchMercadoPagoWebhook(req, res)

    expect(res.code).toBe(503)
    expect(res.ended).toBe(true)
    expect(mockMpWebhook).not.toHaveBeenCalled()
    expect(mockSubscriptionWebhook).not.toHaveBeenCalled()
    expect(mockFetchPayment).not.toHaveBeenCalled()
  })
})

const request = (type, id = 'pay-1') => ({
  body: { type, data: { id } },
  query: {},
  headers: { 'x-signature': 'signature', 'x-request-id': 'request-1' },
})

beforeEach(() => {
  jest.clearAllMocks()
  mockVerify.mockReturnValue(true)
  mockMpWebhook.mockResolvedValue(undefined)
  mockSubscriptionWebhook.mockResolvedValue(undefined)
  mockFetchPayment.mockResolvedValue({ external_reference: 'order-123' })
})

describe('dispatch Mercado Pago webhook', () => {
  test('envía eventos explícitos de suscripción al controlador de suscripciones', async () => {
    const res = response()
    await dispatchMercadoPagoWebhook(request('subscription_preapproval', 'sub-1'), res)

    expect(mockSubscriptionWebhook).toHaveBeenCalledTimes(1)
    expect(mockMpWebhook).not.toHaveBeenCalled()
    expect(mockFetchPayment).not.toHaveBeenCalled()
  })

  test('clasifica el primer pago de suscripción por external_reference', async () => {
    mockFetchPayment.mockResolvedValueOnce({ external_reference: 'sub:tenant:user:123' })
    const res = response()
    await dispatchMercadoPagoWebhook(request('payment'), res)

    expect(mockVerify).toHaveBeenCalledWith(expect.any(Object), { quiet: true })
    expect(mockSubscriptionWebhook).toHaveBeenCalledTimes(1)
    expect(mockMpWebhook).not.toHaveBeenCalled()
  })

  test('envía un pago normal de storefront a la inbox de pagos', async () => {
    mockFetchPayment.mockResolvedValueOnce({ external_reference: 'order-123' })
    const res = response()
    await dispatchMercadoPagoWebhook(request('payment'), res)

    expect(mockMpWebhook).toHaveBeenCalledTimes(1)
    expect(mockSubscriptionWebhook).not.toHaveBeenCalled()
  })

  test('no consulta el token de plataforma cuando la firma global no coincide', async () => {
    mockVerify.mockReturnValueOnce(false)
    const res = response()
    await dispatchMercadoPagoWebhook(request('payment'), res)

    expect(mockFetchPayment).not.toHaveBeenCalled()
    expect(mockMpWebhook).toHaveBeenCalledTimes(1)
    expect(mockSubscriptionWebhook).not.toHaveBeenCalled()
  })

  test('pide reintento si no puede clasificar un pago firmado por plataforma', async () => {
    mockFetchPayment.mockRejectedValueOnce(new Error('Mercado Pago no disponible'))
    const res = response()
    await dispatchMercadoPagoWebhook(request('payment'), res)

    expect(res.code).toBe(503)
    expect(res.ended).toBe(true)
    expect(mockMpWebhook).not.toHaveBeenCalled()
    expect(mockSubscriptionWebhook).not.toHaveBeenCalled()
  })

  test('reconoce también la referencia de suscripción informada por Mercado Pago', () => {
    expect(isSubscriptionPayment({
      point_of_interaction: { transaction_data: { subscription_id: 'preapproval-1' } },
    })).toBe(true)
  })
})