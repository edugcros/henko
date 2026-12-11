// Fondos de estudio y disponibilidad de la IA generativa.
//
// Medido en producción el 31/10/2026: "Generar variación" fallaba en el 100%
// de los intentos (key de plataforma en el plan gratuito de Gemini, límite 0
// para imágenes), y cada intento recortaba el producto antes —8 a 13 s de CPU—
// para terminar en un 429. Los fondos de estudio se arman en el servidor sin
// proveedor externo; acá se prueban con sharp de verdad, no con mocks.

import { jest } from '@jest/globals'
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'

const mockRemoveLocal = jest.fn()
let localRemovalEnabled = true

jest.unstable_mockModule('../services/ai/backgroundRemoval.js', () => ({
  removeBackgroundLocal: mockRemoveLocal,
  isLocalBackgroundRemovalEnabled: () => localRemovalEnabled,
  isBackgroundRemovalMemoryError: error =>
    error?.code === 'RMBG_INSUFFICIENT_MEMORY' ||
    error?.code === 'RMBG_UNKNOWN_MEMORY_LIMIT',
}))

const {
  createStudioImage,
  generateVariation,
  isCloudflareDailyLimit,
  isCloudflareImageInputRejected,
  isCloudflareGlobalApiKey,
  CLOUDFLARE_GLOBAL_API_KEY,
  getGenerativeBackgroundStatus,
  getGeminiImageEditStatus,
  getCloudflareContextEditStatus,
  isGeminiImageEditPaused,
  GEMINI_IMAGE_EDIT_MODEL,
  CLOUDFLARE_CONTEXT_EDIT_MODEL,
  markGenerativeBackgroundUnavailable,
  resetGenerativeBackgroundStatus,
  resolveStudioStyle,
  removeBackground,
} = await import('../services/imageAiService.js')
const { env } = await import('../../config/env.js')

// Un "producto" ya recortado: una forma oscura sobre transparente.
const recorte = () =>
  sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="500"><rect x="150" y="150" width="300" height="250" rx="40" fill="#111827"/></svg>',
    ),
  )
    .png()
    .toBuffer()

// La misma forma sobre fondo blanco opaco: una foto común sin recortar.
const fotoOpaca = () =>
  sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="500"><rect width="100%" height="100%" fill="#ffffff"/><rect x="150" y="150" width="300" height="250" rx="40" fill="#111827"/></svg>',
    ),
  )
    .jpeg()
    .toBuffer()

const pixel = async (buffer, x, y) => {
  const { data, info } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true })
  const i = (y * info.width + x) * info.channels
  return [data[i], data[i + 1], data[i + 2]]
}

beforeEach(() => {
  localRemovalEnabled = true
  jest.clearAllMocks()
  resetGenerativeBackgroundStatus()
  // Cloudflare solo se activa en los tests que lo configuran.
  delete process.env.CLOUDFLARE_ACCOUNT_ID
  delete process.env.CLOUDFLARE_AI_API_TOKEN
  delete process.env.IMAGE_AI_PROVIDERS
  delete process.env.IMAGE_AI_CONTEXTUAL_CF_FALLBACK_ENABLED
})

describe('clasificación de rechazos de Cloudflare', () => {
  test('reconoce el código 3030 sin confundirlo con límites de cuota', () => {
    expect(
      isCloudflareImageInputRejected(
        JSON.stringify({ errors: [{ code: 3030, message: 'Your output has been flagged' }] }),
      ),
    ).toBe(true)
    expect(
      isCloudflareImageInputRejected(
        JSON.stringify({ errors: [{ code: 3036, message: 'Daily free allocation exhausted' }] }),
      ),
    ).toBe(false)
    expect(isCloudflareImageInputRejected('upstream unavailable')).toBe(false)
  })
})

describe('fondos de estudio · el resultado', () => {
  test('sale un JPEG opaco del tamaño de la foto', async () => {
    const { buffer, contentType } = await createStudioImage(await recorte(), { style: 'blanco' })
    const meta = await sharp(buffer).metadata()

    expect(contentType).toBe('image/jpeg')
    expect(meta.format).toBe('jpeg')
    expect(meta.width).toBe(600)
    expect(meta.height).toBe(500)
    expect(meta.hasAlpha).toBe(false)
  })

  test('el propósito fija la proporción (publicidad 16:9)', async () => {
    const { buffer } = await createStudioImage(await recorte(), {
      style: 'gris',
      purpose: 'ad',
    })
    const meta = await sharp(buffer).metadata()

    expect(meta.width / meta.height).toBeCloseTo(16 / 9, 1)
  })

  test('el fondo es el elegido y el producto queda en el centro', async () => {
    const { buffer } = await createStudioImage(await recorte(), {
      style: 'color',
      color: '#0b6bff',
    })

    const [r, g, b] = await pixel(buffer, 5, 5)
    expect(b).toBeGreaterThan(150)
    expect(r).toBeLessThan(60)

    const centro = await pixel(buffer, 300, 230)
    expect(Math.max(...centro)).toBeLessThan(60)
  })

  test('el fondo oscuro es oscuro y el blanco es claro', async () => {
    const oscuro = await createStudioImage(await recorte(), { style: 'oscuro' })
    const blanco = await createStudioImage(await recorte(), { style: 'blanco' })

    expect(Math.max(...(await pixel(oscuro.buffer, 300, 20)))).toBeLessThan(90)
    expect(Math.min(...(await pixel(blanco.buffer, 300, 20)))).toBeGreaterThan(220)
  })
})

describe('quitar fondo · control de proveedores', () => {
  test('si RMBG local está deshabilitado, falla cerrado sin llamar a un proveedor externo', async () => {
    localRemovalEnabled = false
    const originalFetch = global.fetch
    const fetchSpy = jest.fn()
    global.fetch = fetchSpy

    try {
      const error = await removeBackground(await fotoOpaca(), 'image/jpeg').catch(value => value)

      expect(error).toMatchObject({ statusCode: 503 })
      expect(error.message).toMatch(/No se utilizó un proveedor externo/)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      global.fetch = originalFetch
    }
  })

  test('si RMBG local falla, no deriva silenciosamente a un proveedor pago', async () => {
    const originalFetch = global.fetch
    const fetchSpy = jest.fn()
    global.fetch = fetchSpy
    mockRemoveLocal.mockRejectedValueOnce(new Error('ONNX runtime unavailable'))

    try {
      const error = await removeBackground(await fotoOpaca(), 'image/jpeg').catch(value => value)

      expect(mockRemoveLocal).toHaveBeenCalledTimes(1)
      expect(error).toMatchObject({ statusCode: 503 })
      expect(error.message).toMatch(/No se utilizó un proveedor externo/)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      global.fetch = originalFetch
    }
  })
})

describe('quitar fondo · fidelidad de la imagen original', () => {
  test('un PNG que ya tiene transparencia se conserva sin volver a segmentarlo', async () => {
    const original = await recorte()
    const result = await removeBackground(original, 'image/png')
    const meta = await sharp(result.buffer).metadata()

    expect(meta.hasAlpha).toBe(true)
    expect(mockRemoveLocal).not.toHaveBeenCalled()
  })

  test('corrige EXIF orientation y conserva fotos por encima de 1600 px', async () => {
    mockRemoveLocal.mockImplementation(async imageBuffer => imageBuffer)
    const original = await sharp({
      create: {
        width: 2300,
        height: 1500,
        channels: 3,
        background: '#b7c3d0',
      },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer()

    const result = await removeBackground(original, 'image/jpeg')
    const meta = await sharp(result.buffer).metadata()

    expect(meta.width).toBe(1500)
    expect(meta.height).toBe(2300)
    expect(mockRemoveLocal).toHaveBeenCalledTimes(1)
  })
})

describe('fondos de estudio · el recorte', () => {
  test('una foto ya recortada no se vuelve a recortar', async () => {
    // En producción el resultado de "Quitar fondo" se volvía a recortar:
    // 8 a 13 segundos de CPU para la misma imagen.
    await createStudioImage(await recorte(), { style: 'blanco' })

    expect(mockRemoveLocal).not.toHaveBeenCalled()
  })

  test('una foto opaca sí se recorta primero', async () => {
    mockRemoveLocal.mockResolvedValue(await recorte())

    await createStudioImage(await fotoOpaca(), { style: 'beige' })

    expect(mockRemoveLocal).toHaveBeenCalledTimes(1)
  })
})

describe('fondos de estudio · pedidos inválidos', () => {
  test('un estilo que no existe es un 400 y no gasta un recorte', async () => {
    const error = await createStudioImage(await fotoOpaca(), { style: 'neon' }).catch(e => e)

    expect(error.statusCode).toBe(400)
    expect(mockRemoveLocal).not.toHaveBeenCalled()
  })

  test('el color de marca exige un hex válido', () => {
    expect(() => resolveStudioStyle('color', 'azul')).toThrow(/#0b6bff/)
    expect(() => resolveStudioStyle('color', '#12345')).toThrow()
    expect(resolveStudioStyle('color', '#0B6BFF').from).toBe('#0B6BFF')
  })
})

describe('IA generativa · disponibilidad', () => {
  const originales = {
    account: process.env.CLOUDFLARE_ACCOUNT_ID,
    token: process.env.CLOUDFLARE_AI_API_TOKEN,
  }

  afterEach(() => {
    if (originales.account === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID
    else process.env.CLOUDFLARE_ACCOUNT_ID = originales.account
    if (originales.token === undefined) delete process.env.CLOUDFLARE_AI_API_TOKEN
    else process.env.CLOUDFLARE_AI_API_TOKEN = originales.token
  })

  test('con Workers AI configurado selecciona FLUX.1 schnell y expone la asignación gratuita', () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef'
    process.env.CLOUDFLARE_AI_API_TOKEN = 'cfut-token-de-prueba'

    expect(getGenerativeBackgroundStatus()).toMatchObject({
      available: true,
      configured: true,
      retryAt: null,
      provider: 'cloudflare',
      model: '@cf/black-forest-labs/flux-1-schnell',
      freeTier: {
        provider: 'Cloudflare Workers AI',
        dailyNeurons: 10000,
        estimatedNeuronsPerImage: 57.6,
        estimatedImagesPerDayAt1024: 173,
      },
    })
  })

  test('un 429 por asignación diaria pausa Cloudflare hasta el próximo intento', () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef'
    process.env.CLOUDFLARE_AI_API_TOKEN = 'cfut-token-de-prueba'
    const ahora = Date.parse('2026-11-01T12:00:00Z')
    markGenerativeBackgroundUnavailable('cloudflare', ahora, Date.parse('2026-11-02T00:00:00Z'))

    const estado = getGenerativeBackgroundStatus(ahora + 60_000)
    expect(estado.available).toBe(false)
    expect(Date.parse(estado.retryAt)).toBe(Date.parse('2026-11-02T00:00:00Z'))
    expect(estado.provider).toBe('cloudflare')
    expect(estado.model).toBe('@cf/black-forest-labs/flux-1-schnell')

    // Pasada la pausa se vuelve a probar sola.
    expect(getGenerativeBackgroundStatus(Date.parse('2026-11-02T00:00:01Z')).available).toBe(true)
  })

  test('la clave Gemini por sí sola no habilita generación de imágenes', () => {
    const original = env.ai.geminiApiKey
    env.ai.geminiApiKey = 'AIzaTEST'
    delete process.env.CLOUDFLARE_ACCOUNT_ID
    delete process.env.CLOUDFLARE_AI_API_TOKEN
    try {
      expect(getGenerativeBackgroundStatus()).toMatchObject({
        available: false,
        configured: false,
        reason: 'credentials_missing',
        provider: 'cloudflare',
        model: '@cf/black-forest-labs/flux-1-schnell',
      })
    } finally {
      env.ai.geminiApiKey = original
    }
  })

  test('sin cuenta o token de Workers AI no está disponible', () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef'
    process.env.CLOUDFLARE_AI_API_TOKEN = ''
    expect(getGenerativeBackgroundStatus().available).toBe(false)
  })
})

describe('IA generativa · un 429 real la marca como no disponible', () => {
  test('el agotamiento de la asignación de Cloudflare no deriva a Gemini Image', async () => {
    await conCloudflare(
      async url => {
        const destination = new URL(url)
        expect(destination.hostname).toBe('api.cloudflare.com')
        return {
          ok: false,
          status: 429,
          text: async () => JSON.stringify({
            success: false,
            errors: [{ code: 3036, message: 'You have used up your daily free allocation' }],
          }),
        }
      },
      async () => {
        const error = await generateVariation(await recorte(), 'fondo blanco', 'image/png').catch(e => e)
        expect(error).toMatchObject({
          expose: true,
          statusCode: 503,
          code: 'IMAGE_GENERATION_UNAVAILABLE',
        })
        expect(getGenerativeBackgroundStatus().available).toBe(false)
      },
    )
  })
})

// ─── Cloudflare Workers AI ───────────────────────────────────────────────
//
// FLUX.1 schnell entra en el cupo diario gratuito de Workers AI (~170
// imágenes por día). Contrato verificado en la documentación de Cloudflare:
// POST /accounts/{id}/ai/run/@cf/black-forest-labs/flux-1-schnell con
// { prompt, steps } → { result: { image: <JPEG en base64> } }.

const CUENTA = '0123456789abcdef0123456789abcdef'

const jpegBase64 = async () =>
  (
    await sharp({ create: { width: 64, height: 64, channels: 3, background: '#c8a27a' } })
      .jpeg()
      .toBuffer()
  ).toString('base64')

const conCloudflare = async (fetchImpl, fn, { gemini = '' } = {}) => {
  const originalFetch = global.fetch
  const originalKey = env.ai.geminiApiKey
  process.env.CLOUDFLARE_ACCOUNT_ID = CUENTA
  process.env.CLOUDFLARE_AI_API_TOKEN = 'cfut-token-de-prueba'
  env.ai.geminiApiKey = gemini
  global.fetch = fetchImpl
  try {
    return await fn()
  } finally {
    global.fetch = originalFetch
    env.ai.geminiApiKey = originalKey
  }
}

describe('IA generativa · Cloudflare Workers AI', () => {
  test('genera el fondo con FLUX.1 schnell y lo compone con el producto', async () => {
    const imagen = await jpegBase64()
    const llamadas = []

    await conCloudflare(
      async (url, options) => {
        llamadas.push({ url, options })
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, result: { image: imagen } }),
        }
      },
      async () => {
        expect(getGenerativeBackgroundStatus().provider).toBe('cloudflare')

        const { buffer, contentType } = await generateVariation(
          await recorte(),
          'sobre una mesa de madera',
          'image/png',
          { purpose: 'social' },
        )
        const meta = await sharp(buffer).metadata()

        expect(contentType).toBe('image/png')
        expect(meta.width).toBe(meta.height)
      },
    )

    expect(llamadas).toHaveLength(1)
    expect(llamadas[0].url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${CUENTA}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
    )
    expect(llamadas[0].options.headers.Authorization).toBe('Bearer cfut-token-de-prueba')
    expect(JSON.parse(llamadas[0].options.body)).toEqual({
      prompt: 'sobre una mesa de madera',
      steps: 4,
    })
    expect(mockRemoveLocal).not.toHaveBeenCalled()
  })

  test('sin cupo diario no deriva a Gemini y pausa Cloudflare hasta las 00:00 UTC', async () => {
    const llamadas = []

    await conCloudflare(
      async url => {
        llamadas.push(String(url))
        return {
          ok: false,
          status: 429,
          text: async () =>
            JSON.stringify({
              success: false,
              errors: [{ code: 3036, message: 'You have used up your daily free allocation' }],
            }),
        }
      },
      async () => {
        expect(getGenerativeBackgroundStatus().provider).toBe('cloudflare')
        const error = await generateVariation(await recorte(), 'fondo de mármol', 'image/png').catch(e => e)

        expect(error).toMatchObject({
          expose: true,
          statusCode: 503,
          code: 'IMAGE_GENERATION_UNAVAILABLE',
        })
        const estado = getGenerativeBackgroundStatus()
        expect(estado.available).toBe(false)
        expect(new Date(estado.retryAt).getUTCHours()).toBe(0)
        expect(new Date(estado.retryAt).getUTCMinutes()).toBe(0)
      },
    )

    // Un único intento al proveedor gratuito. Nunca se prueba Gemini Image.
    expect(llamadas).toHaveLength(1)
    expect(new URL(llamadas[0]).hostname).toBe('api.cloudflare.com')
  })

  test('un token rechazado sin otro proveedor deja la IA no disponible, con mensaje para el comercio', async () => {
    await conCloudflare(
      async () => ({ ok: false, status: 401, text: async () => 'Authentication error' }),
      async () => {
        const error = await generateVariation(await recorte(), 'fondo blanco', 'image/png').catch(
          e => e,
        )

        expect(error.expose).toBe(true)
        expect(error.statusCode).toBe(503)
        expect(error.message).not.toMatch(/token|cloudflare/i)

        const estado = getGenerativeBackgroundStatus()
        expect(estado.available).toBe(false)
        expect(estado.retryAt).not.toBeNull()
      },
    )
  })

  test('sin cuenta válida o sin token, Cloudflare no cuenta como configurado', async () => {
    const originalKey = env.ai.geminiApiKey
    env.ai.geminiApiKey = ''
    try {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'no-es-un-id'
      process.env.CLOUDFLARE_AI_API_TOKEN = 'x'
      expect(getGenerativeBackgroundStatus()).toMatchObject({
        available: false,
        configured: false,
        retryAt: null,
        provider: 'cloudflare',
        model: '@cf/black-forest-labs/flux-1-schnell',
        freeTier: { dailyNeurons: 10000 },
      })

      process.env.CLOUDFLARE_ACCOUNT_ID = CUENTA
      process.env.CLOUDFLARE_AI_API_TOKEN = ''
      expect(getGenerativeBackgroundStatus().available).toBe(false)
    } finally {
      env.ai.geminiApiKey = originalKey
    }
  })
})

describe('IA generativa · revisión de la cadena', () => {
  test('isCloudflareDailyLimit distingue cupo diario (3036) de capacidad (3040)', () => {
    const cuerpo = code => JSON.stringify({ success: false, errors: [{ code }] })

    expect(isCloudflareDailyLimit(cuerpo(3036))).toBe(true)
    expect(isCloudflareDailyLimit(cuerpo(3040))).toBe(false)
    expect(isCloudflareDailyLimit('You have used up your daily free allocation')).toBe(true)
    expect(isCloudflareDailyLimit('Capacity temporarily exceeded')).toBe(false)
  })

  test('un 429 por capacidad (3040) no pausa Cloudflare: es transitorio', async () => {
    await conCloudflare(
      async () => ({
        ok: false,
        status: 429,
        text: async () =>
          JSON.stringify({ success: false, errors: [{ code: 3040, message: 'Capacity' }] }),
      }),
      async () => {
        const error = await generateVariation(await recorte(), 'fondo', 'image/png').catch(e => e)

        expect(error.expose).toBe(true)
        // Sigue disponible: el próximo pedido lo vuelve a intentar.
        expect(getGenerativeBackgroundStatus()).toMatchObject({
          available: true,
          configured: true,
          retryAt: null,
          provider: 'cloudflare',
          model: '@cf/black-forest-labs/flux-1-schnell',
        })
      },
    )
  })

  test('un éxito que termina tarde no borra una pausa marcada después de empezar', async () => {
    const imagen = await jpegBase64()
    let responder
    let avisar
    const pedido = new Promise(resolve => {
      avisar = resolve
    })

    await conCloudflare(
      () =>
        new Promise(resolve => {
          responder = () =>
            resolve({ ok: true, status: 200, json: async () => ({ result: { image: imagen } }) })
          avisar()
        }),
      async () => {
        const enCurso = generateVariation(await recorte(), 'fondo', 'image/png')
        // Hasta que salga el pedido. Si falla antes, la prueba muestra ese error.
        await Promise.race([pedido, enCurso])
        // Y que la pausa no caiga en el mismo milisegundo en que empezó.
        await new Promise(r => setTimeout(r, 10))

        // Mientras tanto, otro pedido agotó el cupo diario.
        markGenerativeBackgroundUnavailable('cloudflare', Date.now(), Date.now() + 3600_000)
        responder()
        await enCurso

        expect(getGenerativeBackgroundStatus().available).toBe(false)
      },
    )
  })

  describe('optimizar el prompt se mide', () => {
    // Un modelo que un caso anterior dejó en pausa no se volvería a llamar.
    beforeEach(async () => {
      const { resetDeadModels } = await import('../services/ai/geminiModels.js')

      resetDeadModels()
    })

    const conGemini = async (respuesta, prueba) => {
      const originalFetch = global.fetch
      const originalKey = env.ai.geminiApiKey
      env.ai.geminiApiKey = 'AIzaTEST'
      global.fetch = respuesta

      try {
        await prueba()
      } finally {
        global.fetch = originalFetch
        env.ai.geminiApiKey = originalKey
      }
    }

    // Lo que importa es el prompt: la imagen falla enseguida con cualquier texto.
    const responder = texto => {
      let llamadas = 0

      return async () => {
        llamadas += 1

        return llamadas === 1
          ? {
              ok: true,
              status: 200,
              json: async () => ({
                candidates: [{ content: { parts: [{ text: texto }] } }],
                usageMetadata: {
                  promptTokenCount: 100,
                  candidatesTokenCount: 20,
                  totalTokenCount: 120,
                },
              }),
            }
          : { ok: false, status: 503, text: async () => 'sin capacidad' }
      }
    }

    const generar = async opciones =>
      generateVariation(await recorte(), 'fondo blanco', 'image/png', {
        apiKey: 'AIzaTEST',
        ...opciones,
      }).catch(error => error)

    test('registra lo que cobró Gemini aunque la imagen falle', async () => {
      const onPromptUsage = jest.fn()

      await conGemini(responder('a clean white studio background'), () =>
        generar({ onPromptUsage }),
      )

      expect(onPromptUsage).toHaveBeenCalledTimes(1)
      expect(onPromptUsage.mock.calls[0][0]).toEqual({
        model: expect.any(String),
        requestedModel: 'gemini-3.1-flash-lite',
        requestedProvider: 'gemini',
        usage: expect.objectContaining({ inputTokens: 100, outputTokens: 20 }),
      })
    })

    test('una respuesta inservible también se registra', async () => {
      const onPromptUsage = jest.fn()

      await conGemini(responder('ok'), () => generar({ onPromptUsage }))

      expect(onPromptUsage).toHaveBeenCalled()
    })

    // Sin el catch propio el error caía en el del modelo y se pagaba otra llamada.
    test('si no se puede registrar, no se vuelve a llamar a Gemini', async () => {
      const onPromptUsage = jest.fn().mockRejectedValue(new Error('sin base'))
      const respuesta = responder('a clean white studio background')
      const llamadas = []

      await conGemini(
        async (url, opciones) => {
          llamadas.push(String(opciones?.body || ''))
          return respuesta(url, opciones)
        },
        () => generar({ onPromptUsage }),
      )

      expect(llamadas.filter(body => body.includes('prompt engineer'))).toHaveLength(1)
    })
  })

  test('sin tiempo dentro del plazo no se llama a ningún proveedor y el error es para el comercio', async () => {
    process.env.IMAGE_AI_GENERATION_BUDGET_MS = '1000'
    const llamadas = []
    try {
      await conCloudflare(
        async url => {
          llamadas.push(url)
          return { ok: true, status: 200, json: async () => ({ result: { image: 'x' } }) }
        },
        async () => {
          const error = await generateVariation(await recorte(), 'fondo', 'image/png').catch(e => e)

          expect(error.expose).toBe(true)
          expect(error.statusCode).toBe(503)
          expect(llamadas).toHaveLength(0)
        },
      )
    } finally {
      delete process.env.IMAGE_AI_GENERATION_BUDGET_MS
    }
  })

  test('un timeout crudo de un proveedor sale como mensaje para el comercio, no como 500', async () => {
    await conCloudflare(
      async () => {
        const error = new Error('The operation was aborted due to timeout')
        error.name = 'TimeoutError'
        throw error
      },
      async () => {
        const error = await generateVariation(await recorte(), 'fondo', 'image/png').catch(e => e)

        expect(error.expose).toBe(true)
        expect(error.message).toMatch(/No se descontó de tu cupo/)
        expect(error.message).not.toMatch(/timeout|aborted/i)
      },
    )
  })
})

describe('Cloudflare · credencial y modelo', () => {
  test('la Global API Key (cfk_) no cuenta como configurada y nunca se envía', async () => {
    // cfk_ es la Global API Key: acceso a toda la cuenta y no autentica como
    // Bearer. Cloudflare respondería 401 y el proveedor quedaría en pausa.
    const llamadas = []
    const original = process.env.CLOUDFLARE_AI_API_TOKEN
    try {
      await conCloudflare(
        async url => {
          llamadas.push(String(url))
          return { ok: false, status: 401, text: async () => '' }
        },
        async () => {
          process.env.CLOUDFLARE_AI_API_TOKEN = 'cfk_' + 'x'.repeat(48)

          expect(getGenerativeBackgroundStatus()).toMatchObject({
            provider: 'cloudflare',
            configured: false,
            available: false,
          })
          await generateVariation(await recorte(), 'fondo', 'image/png').catch(() => null)
          expect(llamadas.some(url => new URL(url).hostname === 'api.cloudflare.com')).toBe(false)
        },
      )
    } finally {
      process.env.CLOUDFLARE_AI_API_TOKEN = original
    }
  })

  test('isCloudflareGlobalApiKey: la Global API Key en los dos formatos; los tokens no', () => {
    expect(isCloudflareGlobalApiKey('cfk_abc')).toBe(true)
    expect(isCloudflareGlobalApiKey('  cfk_abc ')).toBe(true)
    // Formato anterior a 2026: 37 a 45 hexadecimales en minúscula, sin prefijo.
    expect(isCloudflareGlobalApiKey('a'.repeat(37))).toBe(true)
    expect(isCloudflareGlobalApiKey('0123456789abcdef'.repeat(3).slice(0, 45))).toBe(true)
    expect(isCloudflareGlobalApiKey('a'.repeat(36))).toBe(false)
    expect(isCloudflareGlobalApiKey('a'.repeat(46))).toBe(false)
    // Un token viejo: 40 alfanuméricos con mayúsculas.
    expect(isCloudflareGlobalApiKey('Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7dEf0h')).toBe(false)
    expect(isCloudflareGlobalApiKey('cfut_abc')).toBe(false)
    expect(isCloudflareGlobalApiKey('cfat_abc')).toBe(false)
    expect(isCloudflareGlobalApiKey('')).toBe(false)
  })

  test('checkEnv aplica la misma regla que el servicio', () => {
    // checkEnv no puede importar imageAiService (cargaría config/env.js antes
    // de terminar el informe); las dos reglas tienen que coincidir.
    const fuente = fs.readFileSync(path.resolve('src/scripts/checkEnv.js'), 'utf8')
    expect(fuente).toContain(`const CLOUDFLARE_GLOBAL_API_KEY = ${CLOUDFLARE_GLOBAL_API_KEY}`)
    expect(fuente).toContain('!CLOUDFLARE_GLOBAL_API_KEY.test(imageToken)')
    expect(fuente).toContain('/^cf(?:ut|at)_/')
  })

  test('el modelo de Cloudflare es fijo: una variable ya no lo cambia', async () => {
    const imagen = await jpegBase64()
    const urls = []
    process.env.CLOUDFLARE_IMAGE_MODEL = '@cf/black-forest-labs/flux-2-dev'
    try {
      await conCloudflare(
        async url => {
          urls.push(String(url))
          return { ok: true, status: 200, json: async () => ({ result: { image: imagen } }) }
        },
        async () => generateVariation(await recorte(), 'fondo', 'image/png').catch(() => null),
      )
    } finally {
      delete process.env.CLOUDFLARE_IMAGE_MODEL
    }
    expect(urls.find(url => new URL(url).hostname === 'api.cloudflare.com')).toContain(
      '/ai/run/@cf/black-forest-labs/flux-1-schnell',
    )
  })
})


// ─── Edición universal image-to-image (Gemini, opt-in y con presupuesto) ───

describe('edición universal · Gemini image-to-image', () => {
  const originalFetch = global.fetch
  const originalEnabled = process.env.IMAGE_AI_EDIT_ENABLED
  const originalKey = process.env.GEMINI_API_KEY

  afterEach(() => {
    global.fetch = originalFetch
    if (originalEnabled === undefined) delete process.env.IMAGE_AI_EDIT_ENABLED
    else process.env.IMAGE_AI_EDIT_ENABLED = originalEnabled
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = originalKey
  })

  test('está deshabilitada por defecto y requiere configuración explícita', () => {
    delete process.env.IMAGE_AI_EDIT_ENABLED
    delete process.env.GEMINI_API_KEY
    expect(getGeminiImageEditStatus()).toMatchObject({
      enabled: false,
      configured: false,
      available: false,
      provider: 'gemini',
      model: GEMINI_IMAGE_EDIT_MODEL,
      pricing: { freeTier: false },
    })
  })

  test('edita la imagen de entrada con el prompt completo y devuelve el modelo real', async () => {
    const imagen = (
      await sharp({ create: { width: 64, height: 64, channels: 3, background: '#c8a27a' } })
        .png()
        .toBuffer()
    ).toString('base64')
    let requestUrl = ''
    let requestOptions
    process.env.IMAGE_AI_EDIT_ENABLED = 'true'
    process.env.GEMINI_API_KEY = 'AIzaTEST'
    global.fetch = async (url, options) => {
      requestUrl = String(url)
      requestOptions = options
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{ inlineData: { mimeType: 'image/png', data: imagen } }],
            },
          }],
          usageMetadata: {
            promptTokenCount: 120,
            candidatesTokenCount: 1120,
            totalTokenCount: 1240,
          },
        }),
      }
    }

    expect(getGeminiImageEditStatus().available).toBe(true)
    const usage = jest.fn()
    const result = await generateVariation(
      await recorte(),
      'Cambiar el fondo a montañas nevadas y mantener el objeto intacto',
      'image/png',
      { imageEdit: true, imageEditApiKey: 'AIzaTEST', onPromptUsage: usage },
    )
    const payload = JSON.parse(requestOptions.body)
    const meta = await sharp(result.buffer).metadata()

    expect(requestUrl).toContain(`/models/${GEMINI_IMAGE_EDIT_MODEL}:generateContent`)
    expect(payload.contents[0].parts[0].inlineData.mimeType).toBe('image/png')
    expect(payload.contents[0].parts[0].inlineData.data).toBeTruthy()
    expect(payload.contents[0].parts[1].text).toContain('Cambiar el fondo a montañas nevadas')
    expect(payload.contents[0].parts[1].text).toContain('Preserve every unrequested element')
    expect(payload.generationConfig.responseModalities).toEqual(['IMAGE'])
    expect(result.provider).toBe('gemini')
    expect(result.model).toBe(GEMINI_IMAGE_EDIT_MODEL)
    expect(meta.format).toBe('png')
    expect(result.contentType).toBe('image/png')
    expect(payload.generationConfig.imageConfig).toBeUndefined()
    expect(usage).toHaveBeenCalledWith(expect.objectContaining({
      model: GEMINI_IMAGE_EDIT_MODEL,
      usage: expect.objectContaining({
        inputTokens: 120,
        outputTokens: 0,
        totalTokens: 120,
      }),
    }))
    expect(mockRemoveLocal).not.toHaveBeenCalled()
  })

  test('si el modelo no devuelve imagen, falla sin simular un resultado', async () => {
    process.env.IMAGE_AI_EDIT_ENABLED = 'true'
    process.env.GEMINI_API_KEY = 'AIzaTEST'
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: 'No image' }] } }] }),
    })

    const error = await generateVariation(
      await recorte(),
      'Editar el objeto',
      'image/png',
      { imageEdit: true, imageEditApiKey: 'AIzaTEST' },
    ).catch(e => e)

    expect(error).toMatchObject({ expose: true, code: 'IMAGE_EDIT_EMPTY', statusCode: 502 })
  })

  test('Gemini 429 deriva a FLUX.2 Klein image-to-image con la imagen original, no a overlay', async () => {
    const cloudflareImage = await jpegBase64()
    process.env.IMAGE_AI_EDIT_ENABLED = 'true'
    process.env.GEMINI_API_KEY = 'AIzaTEST'
    process.env.IMAGE_AI_CONTEXTUAL_CF_FALLBACK_ENABLED = 'true'
    let geminiCalls = 0
    let cloudflareCalls = 0
    const { resetDeadModels } = await import('../services/ai/geminiModels.js')
    resetDeadModels()
    expect(isGeminiImageEditPaused()).toBe(false)

    await conCloudflare(
      async (url, options) => {
        if (String(url).includes('generativelanguage.googleapis.com')) {
          geminiCalls += 1
          return {
            ok: false,
            status: 429,
            json: async () => ({ error: { message: 'quota exceeded' } }),
          }
        }

        if (String(url).includes('api.cloudflare.com')) {
          cloudflareCalls += 1
          expect(String(url)).toContain(CLOUDFLARE_CONTEXT_EDIT_MODEL)
          expect(options.headers.Authorization).toBe('Bearer cfut-token-de-prueba')
          expect(options.headers['Content-Type']).toBeUndefined()
          expect(options.body).toBeInstanceOf(FormData)
          expect(options.body.get('prompt')).toContain('image-to-image edit')
          expect(options.body.get('prompt')).toContain('Integrate the main object naturally')
          expect(options.body.get('width')).toBe('1024')
          expect(options.body.get('height')).toBe('1024')
          const input = options.body.get('input_image_0')
          expect(input).toBeInstanceOf(Blob)
          const meta = await sharp(Buffer.from(await input.arrayBuffer())).metadata()
          expect(Math.max(meta.width, meta.height)).toBeLessThan(512)

          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ success: true, result: { image: cloudflareImage } }),
          }
        }

        throw new Error('Unexpected provider URL')
      },
      async () => {
        const result = await generateVariation(
          await recorte(),
          'integrar el producto en un fondo de estudio cálido',
          'image/png',
          { imageEdit: true, imageEditApiKey: 'AIzaTEST' },
        )

        expect(result.provider).toBe('cloudflare')
        expect(result.model).toBe(CLOUDFLARE_CONTEXT_EDIT_MODEL)
        expect(result.contentType).toBe('image/png')
      },
      { gemini: '' },
    )

    expect(geminiCalls).toBe(1)
    expect(cloudflareCalls).toBe(1)
    // El 429 deja a Gemini en pausa para esta clave: la próxima edición puede
    // ir directo a FLUX sin volver a llamarlo.
    expect(isGeminiImageEditPaused()).toBe(true)
    // La pausa es de esa credencial, no del modelo para todos.
    process.env.GEMINI_API_KEY = 'AIzaOTRA'
    expect(isGeminiImageEditPaused()).toBe(false)
    resetDeadModels()
  })

  test('Gemini 429 seguido de Cloudflare 3030 conserva los dos intentos y devuelve error seguro', async () => {
    process.env.IMAGE_AI_EDIT_ENABLED = 'true'
    process.env.GEMINI_API_KEY = 'AIzaTEST'
    process.env.IMAGE_AI_CONTEXTUAL_CF_FALLBACK_ENABLED = 'true'

    await conCloudflare(
      async url => {
        if (String(url).includes('generativelanguage.googleapis.com')) {
          return {
            ok: false,
            status: 429,
            json: async () => ({ error: { message: 'quota exceeded' } }),
          }
        }
        if (String(url).includes('api.cloudflare.com')) {
          return {
            ok: false,
            status: 400,
            text: async () =>
              JSON.stringify({
                success: false,
                errors: [{ code: 3030, message: 'Your output has been flagged' }],
              }),
          }
        }
        throw new Error('Unexpected provider URL')
      },
      async () => {
        const error = await generateVariation(
          await recorte(),
          'integrar el producto en un fondo de estudio',
          'image/png',
          { imageEdit: true, imageEditApiKey: 'AIzaTEST' },
        ).catch(value => value)

        expect(error).toMatchObject({
          expose: true,
          code: 'IMAGE_INPUT_REJECTED',
          statusCode: 422,
          provider: 'cloudflare',
          providerStatus: 400,
        })
        expect(error.providerAttempts).toEqual([
          expect.objectContaining({
            provider: 'gemini',
            model: GEMINI_IMAGE_EDIT_MODEL,
            ok: false,
            statusCode: 429,
          }),
          expect.objectContaining({
            provider: 'cloudflare',
            model: CLOUDFLARE_CONTEXT_EDIT_MODEL,
            ok: false,
            statusCode: 400,
            errorCode: 'IMAGE_INPUT_REJECTED',
          }),
        ])
      },
      { gemini: '' },
    )
  })

  test('un error 400 de Gemini no dispara fallback contextual', async () => {
    process.env.IMAGE_AI_EDIT_ENABLED = 'true'
    process.env.GEMINI_API_KEY = 'AIzaTEST'
    process.env.IMAGE_AI_CONTEXTUAL_CF_FALLBACK_ENABLED = 'true'
    let cloudflareCalls = 0

    await conCloudflare(
      async url => {
        if (String(url).includes('generativelanguage.googleapis.com')) {
          return {
            ok: false,
            status: 400,
            json: async () => ({ error: { message: 'invalid request' } }),
          }
        }
        if (String(url).includes('api.cloudflare.com')) {
          cloudflareCalls += 1
          throw new Error('400 must not fall back to Cloudflare')
        }
        throw new Error('Unexpected provider URL')
      },
      async () => {
        const error = await generateVariation(
          await recorte(),
          'solicitud inválida',
          'image/png',
          { imageEdit: true, imageEditApiKey: 'AIzaTEST' },
        ).catch(e => e)
        expect(error).toMatchObject({
          expose: true,
          code: 'IMAGE_EDIT_FAILED',
          providerStatus: 400,
        })
      },
      { gemini: '' },
    )

    expect(cloudflareCalls).toBe(0)
  })

  test('Gemini 429 no deriva a Cloudflare cuando la feature flag está apagada', async () => {
    process.env.IMAGE_AI_EDIT_ENABLED = 'true'
    process.env.GEMINI_API_KEY = 'AIzaTEST'
    delete process.env.IMAGE_AI_CONTEXTUAL_CF_FALLBACK_ENABLED
    let cloudflareCalls = 0

    await conCloudflare(
      async url => {
        if (String(url).includes('generativelanguage.googleapis.com')) {
          return {
            ok: false,
            status: 429,
            json: async () => ({ error: { message: 'quota exceeded' } }),
          }
        }
        if (String(url).includes('api.cloudflare.com')) {
          cloudflareCalls += 1
          throw new Error('feature flag off must not call Cloudflare')
        }
        throw new Error('Unexpected provider URL')
      },
      async () => {
        const error = await generateVariation(
          await recorte(),
          'integrar el producto en una escena',
          'image/png',
          { imageEdit: true, imageEditApiKey: 'AIzaTEST' },
        ).catch(e => e)
        expect(error).toMatchObject({ expose: true, code: 'IMAGE_EDIT_FAILED', providerStatus: 429 })
      },
      { gemini: '' },
    )

    expect(cloudflareCalls).toBe(0)
  })

  test('Cloudflare contextual está apagado por defecto y no altera el flujo de fondos', () => {
    expect(getCloudflareContextEditStatus()).toMatchObject({
      enabled: false,
      configured: false,
      available: false,
      provider: 'cloudflare',
      model: CLOUDFLARE_CONTEXT_EDIT_MODEL,
    })
  })
})
