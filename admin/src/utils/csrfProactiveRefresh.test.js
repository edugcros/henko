import { jest } from '@jest/globals'

process.env.REACT_APP_API_BASE_URL = '/api'
process.env.REACT_APP_NODE_ENV = 'test'

const { default: api, fetchCsrfToken, clearCsrfToken } = await import('../utils/axiosConfig.js')

const makeResponse = (config, data) => ({
  status: 200,
  statusText: 'OK',
  headers: {},
  config,
  data,
})

describe('CSRF token proactive refresh', () => {
  let calls
  let originalAdapter

  beforeEach(() => {
    calls = []
    originalAdapter = api.defaults.adapter
    clearCsrfToken()
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    api.defaults.adapter = originalAdapter
    clearCsrfToken()
    jest.restoreAllMocks()
  })

  const installAdapter = () => {
    let tokenNumber = 0

    api.defaults.adapter = async config => {
      const url = String(config.url || '')
      calls.push({
        url,
        method: String(config.method || 'get').toUpperCase(),
        csrf: config.headers?.['x-csrf-token'] || null,
      })

      if (url.includes('/user/csrf-token')) {
        tokenNumber += 1
        return makeResponse(config, { csrfToken: `csrf-${tokenNumber}` })
      }

      return makeResponse(config, { success: true })
    }
  }

  test('obtiene un token antes de la primera mutación si falta', async () => {
    installAdapter()

    await api.post(
      '/protected-action',
      {},
      {
        skipMetricSession: true,
        skipAuthRefresh: true,
      },
    )

    expect(calls.map(call => call.url)).toEqual(['/user/csrf-token', '/protected-action'])
    expect(calls[1].csrf).toBe('csrf-1')
  })

  test('renueva el token vencido antes de enviar la mutación', async () => {
    installAdapter()
    await fetchCsrfToken({ force: true })
    expect(calls[0]).toMatchObject({ url: '/user/csrf-token', csrf: null })

    const realNow = Date.now
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 12 * 60 * 1000 + 1)

    await api.post(
      '/protected-action',
      {},
      {
        skipMetricSession: true,
        skipAuthRefresh: true,
      },
    )

    expect(calls.map(call => call.url)).toEqual([
      '/user/csrf-token',
      '/user/csrf-token',
      '/protected-action',
    ])
    expect(calls[2].csrf).toBe('csrf-2')
  })
})
