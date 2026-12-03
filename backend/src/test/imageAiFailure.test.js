// El editor debe recibir un error seguro cuando el proveedor con cuota gratuita
// no está disponible; no debe exponer secretos ni sugerir una facturación Gemini.
import { jest } from '@jest/globals'

jest.unstable_mockModule('../services/ai/backgroundRemoval.js', () => ({
  removeBackgroundLocal: jest.fn(),
  isLocalBackgroundRemovalEnabled: () => false,
  isBackgroundRemovalMemoryError: error =>
    error?.code === 'RMBG_INSUFFICIENT_MEMORY' ||
    error?.code === 'RMBG_UNKNOWN_MEMORY_LIMIT',
}))

const { describeImageGenerationFailure } = await import('../services/imageAiService.js')

describe('imageAiService · disponibilidad de generación gratuita', () => {
  test('informa que la generación no está disponible y no cobra cuota', () => {
    const failure = describeImageGenerationFailure()

    expect(failure.statusCode).toBe(503)
    expect(failure.message).toMatch(/no está disponible/)
    expect(failure.message).toMatch(/No se descontó de tu cupo/)
    expect(failure.message).not.toMatch(/GEMINI|facturación de Google|API key/i)
  })

  test('la acción de plataforma apunta a credenciales y asignación Cloudflare', () => {
    const failure = describeImageGenerationFailure()

    expect(failure.platformAction).toMatch(/CLOUDFLARE_ACCOUNT_ID/)
    expect(failure.platformAction).toMatch(/CLOUDFLARE_AI_API_TOKEN/)
    expect(failure.platformAction).toMatch(/Workers AI/)
  })
})
