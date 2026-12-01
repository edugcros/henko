import { jest } from '@jest/globals'

const fetchOriginal = globalThis.fetch

afterEach(() => {
  globalThis.fetch = fetchOriginal
  jest.clearAllMocks()
})

const response = (overrides = {}) => ({
  ok: true,
  status: 200,
  json: jest.fn().mockResolvedValue({ result: { image: 'aW1hZ2U=' } }),
  text: jest.fn().mockResolvedValue(''),
  ...overrides,
})

const input = {
  accountId: 'a'.repeat(32),
  apiToken: 'cfat_test_token',
  model: '@cf/black-forest-labs/flux-1-schnell',
  payload: { prompt: 'clean product background', steps: 4 },
  timeoutMs: 12345,
}

test('sends Workers AI request with Bearer header, JSON payload and bounded timeout', async () => {
  const mockedResponse = response()
  globalThis.fetch = jest.fn().mockResolvedValue(mockedResponse)

  const { postCloudflareWorkersAi } = await import('../services/ai/cloudflareHttpClient.js')
  const result = await postCloudflareWorkersAi(input)

  expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  const [url, options] = globalThis.fetch.mock.calls[0]
  expect(url).toBe(
    'https://api.cloudflare.com/client/v4/accounts/' +
      input.accountId +
      '/ai/run/' +
      input.model,
  )
  expect(options.method).toBe('POST')
  expect(options.headers).toEqual({
    Authorization: `Bearer ${input.apiToken}`,
    'Content-Type': 'application/json',
  })
  expect(JSON.parse(options.body)).toEqual(input.payload)
  expect(options.signal).toBeDefined()
  expect(result).toEqual({ response: mockedResponse, data: { result: { image: 'aW1hZ2U=' } }, rawBody: '' })
})

test('returns the provider error body without logging or exposing the token in the URL', async () => {
  const mockedResponse = response({
    ok: false,
    status: 429,
    text: jest.fn().mockResolvedValue('{"errors":[{"code":3036}]}'),
  })
  globalThis.fetch = jest.fn().mockResolvedValue(mockedResponse)

  const { postCloudflareWorkersAi } = await import('../services/ai/cloudflareHttpClient.js')
  const result = await postCloudflareWorkersAi(input)

  expect(result.response.status).toBe(429)
  expect(result.data).toBeNull()
  expect(result.rawBody).toBe('{"errors":[{"code":3036}]}')
  expect(globalThis.fetch.mock.calls[0][0]).not.toContain(input.apiToken)
})

test('normalizes malformed success JSON to null like the existing provider flow', async () => {
  const mockedResponse = response({
    json: jest.fn().mockRejectedValue(new Error('invalid json')),
  })
  globalThis.fetch = jest.fn().mockResolvedValue(mockedResponse)

  const { postCloudflareWorkersAi } = await import('../services/ai/cloudflareHttpClient.js')
  const result = await postCloudflareWorkersAi(input)

  expect(result.data).toBeNull()
})
