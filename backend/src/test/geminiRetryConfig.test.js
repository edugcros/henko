import { resolveGeminiMaxRetries } from '../services/ai/geminiRetryConfig.js'

describe('resolveGeminiMaxRetries', () => {
  test('respects one configured attempt', () => {
    expect(resolveGeminiMaxRetries({ GEMINI_MAX_RETRIES: '1' })).toBe(1)
  })

  test('defaults to three attempts when unset or invalid', () => {
    expect(resolveGeminiMaxRetries({})).toBe(3)
    expect(resolveGeminiMaxRetries({ GEMINI_MAX_RETRIES: 'not-a-number' })).toBe(3)
  })

  test('clamps values to the supported range', () => {
    expect(resolveGeminiMaxRetries({ GEMINI_MAX_RETRIES: '0' })).toBe(1)
    expect(resolveGeminiMaxRetries({ GEMINI_MAX_RETRIES: '9' })).toBe(5)
  })

  test('truncates fractional values to whole attempts', () => {
    expect(resolveGeminiMaxRetries({ GEMINI_MAX_RETRIES: '2.8' })).toBe(2)
  })
})
