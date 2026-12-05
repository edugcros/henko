import sharp from 'sharp'
import logger from '../../config/logger.js'
import { postGeminiGenerateContent } from './ai/geminiHttpClient.js'
import { postCloudflareWorkersAi, postCloudflareWorkersAiMultipart } from './ai/cloudflareHttpClient.js'
import { env } from '../../config/env.js'
import {
  getModelChainForCredential,
  isModelDeadForCredential,
  isModelUnavailable,
  markModelDeadForCredential,
  resolveTextModel,
} from './ai/geminiModels.js'
import {
  removeBackgroundLocal,
  isLocalBackgroundRemovalEnabled,
  isBackgroundRemovalMemoryError,
} from './ai/backgroundRemoval.js'
import { readUsage } from './ai/aiUsageMetadata.js'

/**
 * Motores de imagen
 * ─────────────────
 * Quitar fondo:  RMBG local exclusivamente; si no está disponible, falla cerrado sin proveedor pago.
 * Generar fondo: Cloudflare Workers AI (FLUX.1 schnell), flujo text-to-image
 *                + composición local preservando el producto recortado.
 * Edición contextual: Gemini Image primero; fallback opt-in a FLUX.2 Klein 9B
 *                image-to-image (imagen original + instrucción, sin overlay).
 * Prompt:        Gemini 3.1 Flash-Lite optimiza el prompt (modelo con nivel gratis).
 *
 * No hay fallback de generación a Gemini Image: los modelos de imagen del
 * Gemini Developer API no tienen nivel gratuito. Agotar la asignación de
 * Workers AI detiene la operación; nunca deriva silenciosamente a un modelo
 * que pueda generar cargos no previstos. El producto se recorta y compone
 * localmente para preservar la foto original.
 */

const MAX_EDGE = 2048
// El recorte trabaja con una máscara de 320 px, pero el producto final se conserva
// hasta 4096 px para evitar degradar innecesariamente la foto de origen.
const REMOVE_BG_MAX_EDGE = 4096

// 'store' no entra acá: ya es exactamente removeBackground (el corte limpio
// ES la imagen para tienda), no una variante de generateVariation.
const PURPOSE_ASPECT = {
  ad: { ratio: '16:9', wRatio: 16, hRatio: 9 },
  social: { ratio: '1:1', wRatio: 1, hRatio: 1 },
  alternative: { ratio: '4:5', wRatio: 4, hRatio: 5 },
}

/**
 * Sin purpose, devuelve el comportamiento de siempre: el canvas final es el
 * de la foto original, sin ninguna proporción forzada — retrocompatible con
 * cualquier caller que no mande el parámetro nuevo.
 *
 * Exportada (mismo criterio que tryPersonalizeMessage en el Bloque 7) para
 * poder verificar la matemática del canvas directamente, sin depender de
 * credenciales reales de Replicate/HuggingFace.
 */
export const resolveTargetCanvas = (purpose, originalWidth, originalHeight) => {
  const preset = PURPOSE_ASPECT[purpose]
  if (!preset) return { width: originalWidth, height: originalHeight, replicateRatio: '1:1' }

  const baseEdge = Math.min(MAX_EDGE, Math.max(originalWidth, originalHeight))

  if (preset.wRatio >= preset.hRatio) {
    const width = baseEdge
    const height = Math.round((baseEdge * preset.hRatio) / preset.wRatio)
    return { width, height, replicateRatio: preset.ratio }
  }

  const height = baseEdge
  const width = Math.round((baseEdge * preset.wRatio) / preset.hRatio)
  return { width, height, replicateRatio: preset.ratio }
}

// ─── Errores ─────────────────────────────────────────────

const fail = (message, statusCode = 502) => {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

/** undici esconde la causa real en err.cause — sin esto quedamos ciegos. */
const describe = err => {
  const cause = err?.cause
  if (!cause) return err?.message || 'error desconocido'
  return `${err.message} (${cause.code || cause.message || cause})`
}

// ─── Gemini: prompt engineering ──────────────────────────

const askGemini = async (key, model, prompt) => {
  // La key viaja en el header; el transporte compartido nunca la agrega a la URL.
  const { response: res, data: json, rawBody } = await postGeminiGenerateContent({
    model,
    apiKey: key,
    payload: { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
    timeoutMs: 15000,
  })

  if (!res.ok) {
    const body = rawBody
    if (isModelUnavailable(res.status, body)) {
      markModelDeadForCredential(model, `${res.status}: ${body.slice(0, 80)}`, res.status, key)
    }
    throw new Error(`${model} → ${res.status}: ${body.slice(0, 120)}`)
  }

  return {
    text: json?.candidates?.[0]?.content?.parts?.[0]?.text || '',
    // Lo que Google cobró por esta llamada, sea cual sea el texto que devolvió.
    usage: readUsage(json),
  }
}


// La interpretación de una edición contextual necesita ver la imagen, no solo
// reescribir el texto. Usa Gemini multimodal y devuelve el uso para contabilizarlo.
const askGeminiWithImage = async (key, model, imageBuffer, prompt) => {
  const { response: res, data: json, rawBody } = await postGeminiGenerateContent({
    model,
    apiKey: key,
    payload: {
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: imageBuffer.toString('base64') } },
          { text: prompt },
        ],
      }],
    },
    timeoutMs: 20000,
  })

  if (!res.ok) {
    if (isModelUnavailable(res.status, rawBody)) {
      markModelDeadForCredential(model, `${res.status}: ${rawBody.slice(0, 80)}`, res.status, key)
    }
    throw new Error(`${model} → ${res.status}: ${rawBody.slice(0, 120)}`)
  }

  return {
    text: json?.candidates?.[0]?.content?.parts?.[0]?.text || '',
    usage: readUsage(json),
  }
}
// `onUsage` recibe cada llamada que Gemini cobró. Esta era la única llamada a un
// modelo que no se medía: el gasto no llegaba ni al disyuntor ni al libro.
const promptAccountingFailure = (message, cause = null) => {
  const error = fail(message, 503)
  error.code = 'AI_PROMPT_ACCOUNTING_FAILED'
  error.expose = true
  if (cause) error.cause = cause
  return error
}

const optimizePrompt = async (userPrompt, apiKey = null, onUsage = null) => {
  // La optimización usa Gemini, que puede generar un cargo. Sin callback de
  // contabilización se omite: nunca se ejecuta una llamada paga sin registro.
  if (typeof onUsage !== 'function') {
    logger.warn('[AI ACCOUNTING] Optimización Gemini omitida: falta callback de consumo')
    return userPrompt
  }

  // La key la manda el llamador cuando conoce el tenant (puede ser la propia
  // del comercio); el fallback a la de la plataforma queda para los usos
  // internos que no tienen tenant a mano.
  const geminiKey = String(apiKey || '').trim() || env.ai?.geminiApiKey
  if (!geminiKey) {
    logger.warn('GEMINI_API_KEY not set — skipping prompt optimization')
    return userPrompt
  }

  const instruction = `You are a prompt engineer for AI image generation.

The user uploaded a product photo and wants to generate a new background scene for it.

Convert their instruction into an optimal English prompt that describes the desired background scene. The prompt will be used with a text-to-image model to generate ONLY the background.

Rules:
- Output ONLY the optimized English prompt, nothing else — no prefix, no quotes, no explanation
- Describe background scene, lighting, surface, materials, atmosphere
- Never mention or describe the product itself
- Be visually specific: mention colors, lighting direction, textures
- Keep it under 50 words
- Use simple English, no special characters or markdown

User instruction (JSON string): ${JSON.stringify(userPrompt)}`

  for (const model of getModelChainForCredential(geminiKey, resolveTextModel())) {
    let response
    try {
      response = await askGemini(geminiKey, model, instruction)
    } catch (err) {
      logger.warn('Gemini model unavailable, trying next', { error: describe(err) })
      continue
    }

    const { text: raw, usage } = response

    // Una respuesta 2xx sin usageMetadata puede haber generado consumo, pero
    // no permite costearlo con precisión. Se corta el flujo y se deja una
    // alerta explícita; no se continúa generando imágenes como si nada.
    if (!usage || !Number.isFinite(Number(usage.totalTokens)) || Number(usage.totalTokens) <= 0) {
      logger.error('[AI ACCOUNTING] Gemini no devolvió usageMetadata; se aborta la generación de imagen', {
        model,
      })
      throw promptAccountingFailure(
        'No se pudo verificar el consumo de Gemini. La generación se canceló para evitar cargos sin contabilizar. Intentá nuevamente más tarde.',
      )
    }

    // El registro durable (AiProviderCall) debe completarse antes de avanzar
    // a la generación de la imagen. Si falla, no se oculta ni se intenta otro
    // modelo: eso podría multiplicar cargos sin trazabilidad.
    try {
      await onUsage({ model, requestedModel: resolveTextModel(), requestedProvider: 'gemini', usage })
    } catch (error) {
      logger.error('[AI ACCOUNTING] No se pudo registrar el gasto de optimizar el prompt', {
        model,
        error: describe(error),
      })
      throw promptAccountingFailure(
        'No se pudo registrar el consumo de IA. La generación se canceló por seguridad; intentá nuevamente más tarde.',
        error,
      )
    }

    const optimized = raw
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/^(here['']?s?|prompt|output|result|answer)[:\s]*/i, '')
      .trim()

    if (optimized.length < 5) continue

    logger.info('Prompt optimized', {
      model,
      originalLength: userPrompt.length,
      optimizedLength: optimized.length,
    })
    return optimized
  }

  logger.warn('Prompt optimization failed on all models, using original prompt')
  return userPrompt
}

// Convierte la instrucción libre en un pedido contextual. Gemini texto multimodal
// ve la imagen para resolver referencias, pero no reemplaza la imagen original.
// Nunca se le pide ignorar filtros ni reformular solicitudes para evadirlos.
export const optimizeImageEditPrompt = async (imageBuffer, userPrompt, apiKey = null, onUsage = null) => {
  const original = String(userPrompt || '').trim()
  if (!original || !Buffer.isBuffer(imageBuffer) || !imageBuffer.length) return original

  const geminiKey = String(apiKey || '').trim()
  if (!geminiKey || typeof onUsage !== 'function') {
    logger.warn('[IMAGE AI] Interpretación visual omitida: falta clave o callback contable')
    return original
  }

  const instruction = `You are an expert visual-edit instruction planner.
You receive the source image and the user's requested edit.

Understand the visible image and resolve references in the user's request. Rewrite the request as one precise image-edit instruction for a separate image editing model.

Rules:
- Return ONLY the final image-edit instruction in English, with no heading, JSON, markdown, or explanation.
- Preserve details the user did not ask to change; never override an explicit requested change.
- Identify the intended subject or region only when visually clear. Do not invent objects, text, logos, or scene details.
- Keep composition, identity, geometry, materials, and lighting unless the user requests changing them.
- Describe the requested transformation, target, and preservation constraints concisely.
- Do not add unrelated enhancements or changes.
- Do not bypass, weaken, or work around safety restrictions. Do not disguise an unsupported request.

User request:
${JSON.stringify(original)}`

  for (const model of getModelChainForCredential(geminiKey, resolveTextModel())) {
    let response
    try {
      response = await askGeminiWithImage(geminiKey, model, imageBuffer, instruction)
    } catch (error) {
      logger.warn('[IMAGE AI] No se pudo interpretar visualmente el prompt; se conserva la instrucción original', {
        model,
        error: describe(error),
      })
      continue
    }

    const { text: raw, usage } = response
    if (!usage || !Number.isFinite(Number(usage.totalTokens)) || Number(usage.totalTokens) <= 0) {
      logger.error('[AI ACCOUNTING] Gemini no devolvió usageMetadata para la interpretación visual', { model })
      throw promptAccountingFailure(
        'No se pudo verificar el consumo de la interpretación de imagen. La edición se canceló para evitar cargos sin contabilizar.',
      )
    }

    try {
      await onUsage({ model, requestedModel: resolveTextModel(), requestedProvider: 'gemini', usage })
    } catch (error) {
      logger.error('[AI ACCOUNTING] No se pudo registrar el gasto de interpretar la edición', {
        model,
        error: describe(error),
      })
      throw promptAccountingFailure(
        'No se pudo registrar el consumo de IA. La edición se canceló por seguridad; intentá nuevamente más tarde.',
        error,
      )
    }

    const optimized = String(raw || '')
      .trim()
      .replace(/^```(?:text)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .replace(/^(?:image[- ]edit instruction|optimized prompt|instruction)[:\s]*/i, '')
      .trim()

    if (optimized.length < 5 || optimized.length > 2000) continue

    logger.info('[IMAGE AI] Prompt contextual interpretado', {
      model,
      originalLength: original.length,
      optimizedLength: optimized.length,
    })
    return optimized
  }

  logger.warn('[IMAGE AI] Interpretación visual no disponible; se utiliza el prompt original')
  return original
}
// ─── Utilidades de imagen ────────────────────────────────

/**
 * Normaliza orientación EXIF y formato. Las operaciones de fondo de producto
 * conservan más resolución que la generación para no destruir detalle antes
 * de aplicar una máscara de baja resolución.
 */
const normalize = async (imageBuffer, { maxEdge = MAX_EDGE } = {}) => {
  const image = sharp(imageBuffer, { failOn: 'none' }).rotate()
  const meta = await image.metadata()

  const needsResize = Math.max(meta.width || 0, meta.height || 0) > maxEdge
  const buffer = await (
    needsResize
      ? image.resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
      : image
  )
    .png()
    .toBuffer()

  const out = await sharp(buffer).metadata()
  return { buffer, width: out.width, height: out.height }
}

// ─── Quitar fondo ────────────────────────────────────────

/**
 * La eliminación de fondo usa exclusivamente RMBG local.
 *
 * Este endpoint no reserva créditos porque no consume un proveedor de IA pago.
 * Si el motor local está deshabilitado o falla, se responde 503: nunca se
 * deriva a Replicate ni a otro proveedor externo sin una reserva y registro
 * contable explícitos.
 */
const removeBg = async imageBuffer => {
  if (!isLocalBackgroundRemovalEnabled()) {
    logger.warn('[RMBG] Motor local deshabilitado; no se utilizará un proveedor externo')
    throw fail(
      'La eliminación de fondo no está disponible temporalmente porque el motor local no está operativo. No se utilizó un proveedor externo ni se generó un cargo.',
      503,
    )
  }

  try {
    return await removeBackgroundLocal(imageBuffer)
  } catch (error) {
    if (error?.code === 'RMBG_QUEUE_FULL') {
      throw fail(error.message, 503)
    }

    logger.warn('[RMBG] Falló el recorte local; no se utilizará un proveedor externo', {
      error: error?.message || 'error desconocido',
      memoryError: isBackgroundRemovalMemoryError(error),
    })

    throw fail(
      'La eliminación de fondo no está disponible temporalmente. No se utilizó un proveedor externo ni se generó un cargo. Intentá nuevamente más tarde.',
      503,
    )
  }
}

/**
 * Error público de generación. La IA de imagen usa solo el proveedor de
 * asignación gratuita; Gemini se reserva para texto y optimización de prompts.
 */
export const describeImageGenerationFailure = () => ({
  statusCode: 503,
  message:
    'La generación de fondos no está disponible en este momento. No se descontó de tu cupo; revisá la disponibilidad del proveedor o probá cuando se renueve la asignación gratuita.',
  platformAction:
    'Verificar CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_AI_API_TOKEN y la asignación diaria de Workers AI.',
})

// ─── Generar fondo con Cloudflare Workers AI ───────────────
//
// FLUX.1 schnell en Workers AI. Verificado en la documentación de Cloudflare
// (01/11/2026): está en el plan gratuito de Workers, que incluye 10.000
// neuronas por día; una imagen de 1024×1024 con 4 pasos son ~58 neuronas
// (4 bloques × 4,8 + 4 pasos × 9,6), o sea unas 170 imágenes diarias sin
// costo. Se agregó porque Gemini Image no tiene cupo en el plan gratuito
// (limit: 0) y el editor quedaba sin generación.
//
// Se activa con CLOUDFLARE_ACCOUNT_ID y CLOUDFLARE_AI_API_TOKEN (un token con
// permiso Workers AI). Sin las dos, el proveedor se saltea.

// FIJO, NO CONFIGURABLE. Había una variable (CLOUDFLARE_IMAGE_MODEL) que
// aceptaba cualquier modelo @cf/…, pero este código solo habla el contrato de
// FLUX.1 schnell —{ prompt, steps } y la imagen en base64— y el precio de
// IMAGE_CATALOG (58 neuronas por imagen) también es el suyo. Los FLUX.2 piden
// multipart y cuestan otra cosa: cambiar el modelo rompía la generación y el
// costo a la vez.
const CLOUDFLARE_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell'

/**
 * Forma de la Global API Key de Cloudflare, en sus dos formatos
 * (developers.cloudflare.com/fundamentals/api/get-started/token-formats/):
 *
 *   desde 2026   cfk_ + 40 caracteres + checksum (los tokens son cfut_ y cfat_)
 *   antes        37 a 45 caracteres hexadecimales en minúscula, sin prefijo
 *                (los tokens viejos son 40 alfanuméricos con mayúsculas)
 *
 * La Global API Key tiene acceso a TODA la cuenta —DNS, dominios,
 * facturación— y además no autentica como Bearer, así que con ella Workers AI
 * responde 401. Se rechaza antes de mandarla a ningún lado.
 *
 * checkEnv.js repite esta expresión (no puede importar este módulo); un test
 * exige que sean iguales.
 */
export const CLOUDFLARE_GLOBAL_API_KEY = /^(?:cfk_.+|[0-9a-f]{37,45})$/

export const isCloudflareGlobalApiKey = value =>
  CLOUDFLARE_GLOBAL_API_KEY.test(String(value || '').trim())

let warnedGlobalApiKey = false

const cloudflareConfig = () => {
  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim()
  const apiToken = String(process.env.CLOUDFLARE_AI_API_TOKEN || '').trim()
  const globalKey = isCloudflareGlobalApiKey(apiToken)

  if (globalKey && !warnedGlobalApiKey) {
    warnedGlobalApiKey = true
    logger.error('[IMAGE AI] CLOUDFLARE_AI_API_TOKEN tiene la Global API Key, no un token', {
      action:
        'Revocarla y crear un token con "Create a Workers AI API Token" (empieza con cfut_ o cfat_).',
    })
  }

  return {
    accountId,
    apiToken,
    model: CLOUDFLARE_IMAGE_MODEL,
    configured: /^[a-f0-9]{32}$/i.test(accountId) && Boolean(apiToken) && !globalKey,
  }
}

/**
 * ¿El 429 es por el cupo diario agotado? Workers AI distingue (ver
 * developers.cloudflare.com/workers-ai/platform/errors/): 3036 es "usaste las
 * 10.000 neuronas del día", 3040 es "falta de capacidad, reintentá". Los dos
 * llegan como 429 en { errors: [{ code, message }] }.
 */
export const isCloudflareDailyLimit = body => {
  try {
    const codes = (JSON.parse(body)?.errors || []).map(error => Number(error?.code))
    if (codes.includes(3036)) return true
    if (codes.length) return false
  } catch {
    // No vino JSON: se decide por el texto.
  }
  return /daily free allocation/i.test(String(body || ''))
}

/** Próxima medianoche UTC: ahí Cloudflare renueva el cupo diario gratuito. */
const nextUtcMidnight = now => {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)
}

const generateBgCloudflare = async (prompt, timeoutMs = 60000) => {
  const { accountId, apiToken, model, configured } = cloudflareConfig()
  if (!configured) throw fail('Cloudflare Workers AI no está configurado.', 503)

  // El adapter común conserva el contrato HTTP: auth Bearer, JSON y timeout.
  const { response: res, data: json, rawBody } = await postCloudflareWorkersAi({
    accountId,
    apiToken,
    model,
    payload: { prompt: String(prompt).slice(0, 2048), steps: 4 },
    timeoutMs,
  })

  if (!res.ok) {
    const body = rawBody
    logger.error('Cloudflare image generation failed', {
      model,
      status: res.status,
      body: body.slice(0, 300),
    })

    if (res.status === 401 || res.status === 403) {
      logger.error('[IMAGE AI] Cloudflare rechazó el token', {
        action: 'Revisar CLOUDFLARE_AI_API_TOKEN: necesita permiso Workers AI (Read y Edit).',
      })
      markGenerativeBackgroundUnavailable('cloudflare')
    } else if (res.status === 429 && isCloudflareDailyLimit(body)) {
      logger.error('[IMAGE AI] Cloudflare: se agotó el cupo diario gratuito', {
        action: 'Se renueva a las 00:00 UTC. Para más imágenes por día, el plan Workers Paid.',
      })
      markGenerativeBackgroundUnavailable('cloudflare', Date.now(), nextUtcMidnight(Date.now()))
    }

    throw generationFailedError()
  }

  const image = json?.result?.image
  if (!image) {
    logger.warn('Cloudflare image generation returned no image', { model })
    const error = fail(
      'La IA no devolvió una imagen. Probá con otra descripción. No se descontó de tu cupo.',
      502,
    )
    error.expose = true
    throw error
  }

  const buffer = Buffer.from(image, 'base64')
  if (!buffer.length) throw fail('Cloudflare devolvió una imagen vacía.', 502)

  logger.info('Background generado con Cloudflare Workers AI', { model, bytes: buffer.length })
  return { buffer, model }
}

// ─── Cadena de proveedores y disponibilidad ─────────────────
//
// Generación con un único proveedor gratuito: Cloudflare Workers AI.
// Ante credenciales rechazadas o agotamiento de la asignación diaria, la
// operación se pausa y el controller corta antes de reservar cupo o recortar.
// No hay fallback a Gemini Image ni a otro motor que pueda generar cargos.

const GENERATIVE_COOLDOWN_MS = Number(process.env.IMAGE_AI_GENERATIVE_COOLDOWN_MS) || 30 * 60 * 1000

const IMAGE_PROVIDERS = {
  cloudflare: {
    configured: () => cloudflareConfig().configured,
    timeoutMs: 60000,
    generate: (prompt, aspectRatio, timeoutMs) => generateBgCloudflare(prompt, timeoutMs),
  },
}

const unavailableUntil = { cloudflare: 0 }
// Cuándo se marcó cada pausa. Un éxito solo limpia una pausa marcada ANTES de
// que ese pedido empezara: con pedidos en paralelo, uno viejo que termina bien
// no puede borrar la pausa que acaba de poner otro (por ejemplo, el cupo
// diario agotado).
const unavailableMarkedAt = { cloudflare: 0 }

/**
 * Plazo total de una generación, desde que entra el pedido. Incluye optimización
 * del prompt con Gemini y la llamada de imagen a Cloudflare Workers AI.
 * Conserva margen respecto de los 180 s del cliente.
 */
const generationBudgetMs = () => Number(process.env.IMAGE_AI_GENERATION_BUDGET_MS) || 150000

// Menos que esto no alcanza para que un proveedor genere: mejor no empezar.
const MIN_PROVIDER_MS = 15000

// Imagen generativa: un único proveedor con asignación gratuita diaria.
// IMAGE_AI_PROVIDERS se lee solo para advertir configuraciones heredadas.
let warnedPaidImageFallbackIgnored = false
const providerOrder = () => {
  const configuredOrder = String(process.env.IMAGE_AI_PROVIDERS || 'cloudflare')
    .split(',')
    .map(name => name.trim().toLowerCase())

  if (configuredOrder.includes('gemini') && !warnedPaidImageFallbackIgnored) {
    warnedPaidImageFallbackIgnored = true
    logger.warn('[IMAGE AI] Se ignora Gemini Image en la cadena: no tiene nivel gratuito; se usa solo Cloudflare Workers AI')
  }

  return ['cloudflare']
}

export const markGenerativeBackgroundUnavailable = (
  provider = 'cloudflare',
  now = Date.now(),
  until = null,
) => {
  if (!(provider in unavailableUntil)) return
  unavailableUntil[provider] = until ?? now + GENERATIVE_COOLDOWN_MS
  unavailableMarkedAt[provider] = now
}

export const getGenerativeBackgroundStatus = (now = Date.now()) => {
  const provider = 'cloudflare'
  const config = cloudflareConfig()
  const configured = config.configured
  const available = configured && now >= unavailableUntil.cloudflare
  const pausedUntil = unavailableUntil.cloudflare

  return {
    available,
    configured,
    // Distingue una instalación sin credenciales de una pausa temporal para
    // que el editor pueda explicar por qué no permite generar.
    reason: !configured ? 'credentials_missing' : pausedUntil > now ? 'provider_cooldown' : null,
    retryAt: !available && configured && pausedUntil > now ? new Date(pausedUntil).toISOString() : null,
    provider,
    model: config.model,
    freeTier: {
      provider: 'Cloudflare Workers AI',
      dailyNeurons: 10000,
      estimatedNeuronsPerImage: 57.6,
      estimatedImagesPerDayAt1024: 173,
      note: 'La asignación es compartida a nivel de cuenta y se renueva a las 00:00 UTC; el excedente puede generar cargos según el plan de Cloudflare.',
    },
  }
}

/** Solo para tests: el estado vive en el módulo. */
export const resetGenerativeBackgroundStatus = () => {
  unavailableUntil.cloudflare = 0
  unavailableMarkedAt.cloudflare = 0
}

/** Error para el comercio cuando ningún proveedor generó el fondo a tiempo. */
const generationFailedError = () => {
  const error = fail(
    'La generación de imágenes no está disponible en este momento. No se descontó de tu cupo; probá de nuevo cuando se renueve la asignación gratuita.',
    503,
  )
  error.expose = true
  error.code = 'IMAGE_GENERATION_UNAVAILABLE'
  return error
}

/**
 * Genera exclusivamente con Cloudflare Workers AI. Si falla no se prueba un
 * proveedor pago; el error se convierte en un mensaje seguro para el comercio.
 */
const generateBg = async (
  prompt,
  aspectRatio = '1:1',
  deadline = Date.now() + generationBudgetMs(),
) => {
  let lastError = null

  for (const name of providerOrder()) {
    const provider = IMAGE_PROVIDERS[name]
    if (!provider.configured() || Date.now() < unavailableUntil[name]) continue

    const remaining = deadline - Date.now()
    if (remaining < MIN_PROVIDER_MS) {
      logger.warn('[IMAGE AI] Sin tiempo para llamar a Workers AI dentro del plazo', {
        provider: name,
        remainingMs: remaining,
      })
      break
    }

    const startedAt = Date.now()
    try {
      const generated = await provider.generate(
        prompt,
        aspectRatio,
        Math.min(provider.timeoutMs, remaining),
      )
      // El adaptador devuelve el modelo real; no se infiere desde ENV de Gemini.
      const output = Buffer.isBuffer(generated)
        ? { buffer: generated, model: null }
        : generated
      const actualModel = output.model || cloudflareConfig().model
      if (unavailableMarkedAt[name] <= startedAt) unavailableUntil[name] = 0
      return {
        buffer: output.buffer,
        provider: name,
        model: actualModel,
        usage: output.usage || null,
      }
    } catch (error) {
      lastError = error
      logger.warn('[IMAGE AI] Cloudflare Workers AI no generó el fondo; no se intenta un proveedor de imagen pago', {
        provider: name,
        status: error?.statusCode,
        error: error?.message,
      })
    }
  }

  if (!lastError) throw generationFailedError()
  // Un error ya redactado para el comercio sale tal cual; uno crudo —un
  // timeout, una caída de red— se reemplaza, porque errorHandler taparía el
  // 5xx en producción y el comercio no sabría que no se le cobró.
  throw lastError.expose ? lastError : generationFailedError()
}

/**
 * Recorta únicamente el margen transparente para que el encuadre se calcule
 * sobre el objeto y no sobre el lienzo de la foto original.
 */
const trimTransparent = async imageBuffer =>
  sharp(imageBuffer)
    .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 10 })
    .png()
    .toBuffer()
    .catch(() => imageBuffer)

// ─── Fondos de estudio (sin IA generativa) ──────────────────
//
// El producto recortado se compone sobre un fondo dibujado acá mismo con SVG.
// No llama a ningún proveedor: es gratis, no usa cupo, funciona aunque Gemini
// no tenga cuota, y el producto queda exactamente como en la foto. Cubre los
// fondos que más se usan en catálogo —blanco de estudio, gris, beige,
// degradado, oscuro y el color de la marca— con una sombra suave de apoyo.

export const STUDIO_STYLES = Object.freeze({
  blanco: { label: 'Blanco de estudio', from: '#ffffff', to: '#e6eaf0', shadow: 0.22 },
  gris: { label: 'Gris suave', from: '#f5f6f8', to: '#cdd2da', shadow: 0.24 },
  beige: { label: 'Beige cálido', from: '#fcf6ee', to: '#e2cdb0', shadow: 0.22 },
  pastel: {
    label: 'Degradado pastel',
    from: '#fde2e4',
    to: '#dbeafe',
    linear: true,
    shadow: 0.18,
  },
  oscuro: { label: 'Oscuro premium', from: '#3b414d', to: '#0c0e12', shadow: 0.6 },
  color: { label: 'Color de tu marca', shadow: 0.24 },
})

const HEX_COLOR = /^#[0-9a-f]{6}$/i

const darken = (hex, amount) => {
  const value = parseInt(hex.slice(1), 16)
  const channel = shift => Math.max(0, Math.round(((value >> shift) & 255) * (1 - amount)))
  return `#${[16, 8, 0].map(shift => channel(shift).toString(16).padStart(2, '0')).join('')}`
}

/**
 * El estilo pedido, con sus colores. Un estilo o un color inválidos son un
 * error del pedido (400, con mensaje para el comercio), no un fallo interno.
 */
export const resolveStudioStyle = (style, color) => {
  const preset = STUDIO_STYLES[style]
  if (!preset) throw fail('Elegí uno de los fondos de estudio.', 400)

  if (style !== 'color') return { ...preset }

  const hex = String(color || '').trim()
  if (!HEX_COLOR.test(hex)) throw fail('El color tiene que ser un código como #0b6bff.', 400)

  return { ...preset, from: hex, to: darken(hex, 0.18) }
}

const studioBackgroundSvg = (width, height, look) => {
  const gradient = look.linear
    ? `<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${look.from}"/><stop offset="1" stop-color="${look.to}"/></linearGradient>`
    : `<radialGradient id="g" cx="50%" cy="42%" r="78%"><stop offset="0" stop-color="${look.from}"/><stop offset="1" stop-color="${look.to}"/></radialGradient>`

  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs>${gradient}</defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`,
  )
}

/**
 * Compone el recorte sobre el fondo de estudio y devuelve un JPEG.
 *
 * JPEG y no PNG: el resultado es opaco, y el PNG de un recorte de 1600 px
 * pesaba 4,3 MB en producción. El producto ocupa hasta el 72% del lienzo, se
 * apoya sobre una sombra difusa y no se deforma.
 */
export const composeStudioImage = async (cutout, { width, height }, look) => {
  // Se recortan los bordes transparentes para centrar el PRODUCTO y no la
  // foto. Si el recorte quedó vacío, trim falla: se usa tal cual.
  const trimmed = await trimTransparent(cutout)

  const product = await sharp(trimmed)
    .resize(Math.round(width * 0.72), Math.round(height * 0.72), { fit: 'inside' })
    .png()
    .toBuffer({ resolveWithObject: true })

  const productWidth = product.info.width
  const productHeight = product.info.height
  const left = Math.round((width - productWidth) / 2)
  const top = Math.max(0, Math.round((height - productHeight) / 2 - height * 0.03))

  const shadowHeight = Math.max(6, Math.round(Math.min(productWidth, productHeight) * 0.08))
  const shadowY = Math.min(height - shadowHeight, top + productHeight - shadowHeight * 0.15)
  const blur = Math.max(4, Math.round(shadowHeight * 0.7))
  const shadow = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs><filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${blur}"/></filter></defs><ellipse cx="${left + productWidth / 2}" cy="${shadowY}" rx="${Math.round(productWidth * 0.4)}" ry="${Math.round(shadowHeight / 2)}" fill="#000" fill-opacity="${look.shadow}" filter="url(#b)"/></svg>`,
  )

  return sharp(studioBackgroundSvg(width, height, look))
    .composite([
      { input: shadow, left: 0, top: 0 },
      { input: product.data, left, top },
    ])
    .flatten({ background: look.from })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer()
}

/**
 * El recorte del producto. Una foto que ya viene con transparencia —por
 * ejemplo, el resultado de "Quitar fondo"— no se vuelve a recortar: en
 * producción eso eran 8–13 segundos de CPU para obtener la misma imagen.
 */
const cutoutOf = async normalized => {
  const { isOpaque } = await sharp(normalized).stats()
  if (!isOpaque) return normalized
  return removeBg(normalized)
}


// Gemini image editing is opt-in because the image endpoint is paid.
// Keep the existing free Cloudflare background workflow as the default.
export const GEMINI_IMAGE_EDIT_MODEL = 'gemini-3.1-flash-image'

export const CLOUDFLARE_CONTEXT_EDIT_MODEL = '@cf/black-forest-labs/flux-2-klein-9b'

export const getCloudflareContextEditStatus = (now = Date.now()) => {
  const enabled =
    String(process.env.IMAGE_AI_CONTEXTUAL_CF_FALLBACK_ENABLED || '').trim().toLowerCase() ===
    'true'
  const config = cloudflareConfig()
  const paused = now < unavailableUntil.cloudflare
  const available = enabled && config.configured && !paused

  return {
    enabled,
    configured: config.configured,
    available,
    reason: !enabled
      ? 'feature_disabled'
      : !config.configured
        ? 'credentials_missing'
        : paused
          ? 'provider_cooldown'
          : null,
    retryAt: paused ? new Date(unavailableUntil.cloudflare).toISOString() : null,
    provider: 'cloudflare',
    model: CLOUDFLARE_CONTEXT_EDIT_MODEL,
    pricing: {
      estimatedUsdPerImage1024: 0.01562,
      inputMaxEdge: 511,
      note: 'Costo marginal estimado para una referencia de hasta 511px y salida 1024x1024; depende del tamaño de salida y de la asignación compartida de Workers AI.',
    },
  }
}

const isRecoverableGeminiImageEditFailure = error => {
  if (error?.code === 'IMAGE_EDIT_FAILED') {
    const status = Number(error.providerStatus)
    return status === 429 || status >= 500
  }

  const causeCode = String(error?.cause?.code || error?.code || '').toUpperCase()
  return (
    error?.name === 'TimeoutError' ||
    error?.name === 'AbortError' ||
    error?.name === 'TypeError' ||
    ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(causeCode)
  )
}

const resolveContextEditSize = purpose => {
  const canvas = resolveTargetCanvas(purpose, 1024, 1024)
  const align16 = value => Math.max(256, Math.floor(value / 16) * 16)
  return { width: align16(canvas.width), height: align16(canvas.height) }
}

/**
 * FLUX.2 Klein 9B recibe la imagen original como referencia multipart y edita
 * image-to-image. No genera un fondo independiente ni compone un cutout encima.
 */
/** Cloudflare error 3030 means the safety filter rejected this image/prompt pair. */
export const isCloudflareImageInputRejected = body => {
  try {
    const errors = JSON.parse(String(body || '')).errors || []
    return errors.some(error => Number(error?.code) === 3030 || /output has been flagged/i.test(String(error?.message || '')))
  } catch {
    return /output has been flagged/i.test(String(body || ''))
  }
}

const generateCloudflareContextEdit = async (imageBuffer, prompt, purpose = null) => {
  const { accountId, apiToken, configured } = cloudflareConfig()
  if (!configured) {
    const error = fail('Cloudflare contextual image edit no está configurado.', 503)
    error.expose = true
    error.code = 'IMAGE_CONTEXT_EDIT_UNAVAILABLE'
    throw error
  }

  // Workers AI requiere referencias menores que 512x512 para este modelo.
  const {
    buffer: source,
    width: inputWidth,
    height: inputHeight,
  } = await normalize(imageBuffer, { maxEdge: 511 })
  const { width, height } = resolveContextEditSize(purpose)
  const instruction = [
    'Edit the provided image using it as the visual reference. This is an image-to-image edit, not text-to-image.',
    'Integrate the main object naturally into the requested scene. Match perspective, scale, lighting, colors, contact points and realistic shadows.',
    'Keep the main object recognizable, preserving its shape, proportions, materials and visible details. Do not alter unrelated features.',
    'Return one complete edited image.',
    '',
    'User request:',
    String(prompt || '').trim(),
  ].join('\n')

  // Diagnostic metadata only: never log the image, prompt text, credentials or user data.
  logger.info('[IMAGE AI] Cloudflare contextual edit request', {
    model: CLOUDFLARE_CONTEXT_EDIT_MODEL,
    inputBytes: source.length,
    inputWidth,
    inputHeight,
    outputWidth: width,
    outputHeight: height,
    promptLength: instruction.length,
    purpose: purpose || null,
  })

  const formData = new FormData()
  formData.append('prompt', instruction.slice(0, 7000))
  formData.append('width', String(width))
  formData.append('height', String(height))
  formData.append('input_image_0', new Blob([source], { type: 'image/png' }), 'source.png')

  const { response, data, rawBody } = await postCloudflareWorkersAiMultipart({
    accountId,
    apiToken,
    model: CLOUDFLARE_CONTEXT_EDIT_MODEL,
    formData,
    timeoutMs: 90000,
  })
  const providerRequestId =
    response.headers?.get?.('cf-ray') ||
    response.headers?.get?.('x-request-id') ||
    null

  if (!response.ok) {
    logger.warn('[IMAGE AI] Cloudflare contextual edit failed', {
      model: CLOUDFLARE_CONTEXT_EDIT_MODEL,
      status: response.status,
      providerRequestId,
      inputBytes: source.length,
      inputWidth,
      inputHeight,
      outputWidth: width,
      outputHeight: height,
      promptLength: instruction.length,
      errorCode: (() => {
        try {
          return JSON.parse(rawBody)?.errors?.[0]?.code ?? null
        } catch {
          return null
        }
      })(),
      body: rawBody.slice(0, 240),
    })

    if (response.status === 401 || response.status === 403) {
      markGenerativeBackgroundUnavailable('cloudflare')
    } else if (response.status === 429 && isCloudflareDailyLimit(rawBody)) {
      markGenerativeBackgroundUnavailable('cloudflare', Date.now(), nextUtcMidnight(Date.now()))
    }

    if (isCloudflareImageInputRejected(rawBody)) {
      const error = fail(
        'El proveedor de imágenes rechazó esta combinación de foto e instrucción. Probá con otra imagen o reformulá la instrucción. No se descontó tu cupo.',
        422,
      )
      error.expose = true
      error.code = 'IMAGE_INPUT_REJECTED'
      error.provider = 'cloudflare'
      error.providerStatus = response.status
      throw error
    }

    const error = fail(
      'No se pudo integrar la imagen con el editor contextual de Cloudflare. No se descontó tu cupo; intentá nuevamente.',
      response.status === 429 ? 503 : 502,
    )
    error.expose = true
    error.code = response.status === 429 ? 'IMAGE_CONTEXT_EDIT_UNAVAILABLE' : 'IMAGE_CONTEXT_EDIT_FAILED'
    error.provider = 'cloudflare'
    error.providerStatus = response.status
    throw error
  }

  const image = data?.result?.image
  if (typeof image !== 'string' || !image.trim()) {
    const error = fail('Cloudflare no devolvió una imagen editada válida.', 502)
    error.expose = true
    error.code = 'IMAGE_CONTEXT_EDIT_EMPTY'
    throw error
  }

  const rawImage = Buffer.from(image, 'base64')
  if (!rawImage.length) {
    const error = fail('Cloudflare devolvió una imagen vacía.', 502)
    error.expose = true
    error.code = 'IMAGE_CONTEXT_EDIT_EMPTY'
    throw error
  }

  const validatedBuffer = await sharp(rawImage).png().toBuffer()
  logger.info('[IMAGE AI] Contextual image edit completed', {
    provider: 'cloudflare',
    model: CLOUDFLARE_CONTEXT_EDIT_MODEL,
    inputBytes: source.length,
    outputBytes: validatedBuffer.length,
    inputWidth,
    inputHeight,
    width,
    height,
    providerRequestId,
  })

  return { buffer: validatedBuffer, contentType: 'image/png', provider: 'cloudflare', model: CLOUDFLARE_CONTEXT_EDIT_MODEL }
}

export const getGeminiImageEditStatus = () => {
  const enabled = String(process.env.IMAGE_AI_EDIT_ENABLED || '').trim().toLowerCase() === 'true'
  const configured = Boolean(String(process.env.GEMINI_API_KEY || '').trim())
  return {
    enabled,
    configured,
    available: enabled && configured,
    reason: !enabled ? 'feature_disabled' : !configured ? 'credentials_missing' : null,
    provider: 'gemini',
    model: GEMINI_IMAGE_EDIT_MODEL,
    pricing: {
      freeTier: false,
      estimatedUsdPerImage1k: 0.067,
      note: 'Imagen generada por Gemini 3.1 Flash Image; la tarifa depende de la resolución y del uso de entrada.',
    },
  }
}

// ¿Gemini Image está en pausa para la clave de la plataforma? Un 429 o un 503
// lo pausan 15 minutos; un 404, hasta reiniciar. getGeminiImageEditStatus no
// lo dice a propósito: `available` es configuración, y el editor del panel se
// bloquea cuando es false. Esta pregunta la hace quien elige el motor de cada
// edición.
export const isGeminiImageEditPaused = () =>
  isModelDeadForCredential(GEMINI_IMAGE_EDIT_MODEL, process.env.GEMINI_API_KEY)

const generateGeminiImageEdit = async (imageBuffer, prompt, apiKey, onUsage = null, purpose = null) => {
  const key = String(apiKey || '').trim()
  if (!key) {
    const error = fail('La edición generativa no está configurada con una clave de plataforma. No se descontó tu cupo.', 503)
    error.expose = true
    error.code = 'IMAGE_EDIT_UNAVAILABLE'
    throw error
  }

  const instruction = [
    'Edit the provided source image according to the user instruction below.',
    'Treat the source image as the visual ground truth. Interpret the request semantically and make the requested changes, regardless of image category.',
    'Preserve every unrequested element, including subject identity, object geometry, proportions, logos, readable text, and camera perspective.',
    'Do not introduce unrelated objects or changes. If the user explicitly asks to alter a normally preserved element, follow that request.',
    'Keep the result physically coherent, with realistic perspective, lighting, shadows, and object contact where applicable.',
    'Return the edited image, not a description.',
    '',
    'User instruction:',
    String(prompt).trim(),
  ].join('\n')

  const { response, data, rawBody } = await postGeminiGenerateContent({
    model: GEMINI_IMAGE_EDIT_MODEL,
    apiKey: key,
    payload: {
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: imageBuffer.toString('base64') } },
          { text: instruction },
        ],
      }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        ...(PURPOSE_ASPECT[purpose]?.ratio
          ? { imageConfig: { aspectRatio: PURPOSE_ASPECT[purpose].ratio } }
          : {}),
      },
    },
    timeoutMs: 120000,
  })

  if (!response.ok) {
    if (isModelUnavailable(response.status, rawBody)) {
      markModelDeadForCredential(
        GEMINI_IMAGE_EDIT_MODEL,
        `${response.status}: ${rawBody.slice(0, 80)}`,
        response.status,
        key,
      )
    }
    logger.warn('[IMAGE AI] Gemini image edit failed', {
      model: GEMINI_IMAGE_EDIT_MODEL,
      status: response.status,
      body: rawBody.slice(0, 200),
    })
    const error = fail('No se pudo editar la imagen con el modelo generativo. No se descontó tu cupo; intentá nuevamente.', 503)
    error.expose = true
    error.code = 'IMAGE_EDIT_FAILED'
    error.provider = 'gemini'
    error.providerStatus = response.status
    throw error
  }

  const parts = data?.candidates?.[0]?.content?.parts || []
  const imagePart = parts.find(part => part?.inlineData?.data || part?.inline_data?.data)
  const encoded = imagePart?.inlineData?.data || imagePart?.inline_data?.data
  if (!encoded) {
    const error = fail('El modelo no devolvió una imagen editada. No se descontó tu cupo.', 502)
    error.expose = true
    error.code = 'IMAGE_EDIT_EMPTY'
    throw error
  }

  const buffer = Buffer.from(encoded, 'base64')
  if (!buffer.length) {
    const error = fail('El modelo devolvió una imagen vacía. No se descontó tu cupo.', 502)
    error.expose = true
    error.code = 'IMAGE_EDIT_EMPTY'
    throw error
  }

  const usage = readUsage(data)
  if (usage?.inputTokens !== null && usage?.inputTokens !== undefined) {
    try {
      // La salida de imagen se registra con la tarifa por imagen, no como tokens
      // de salida, para evitar cobrar dos veces la misma imagen.
      await onUsage?.({
        model: GEMINI_IMAGE_EDIT_MODEL,
        requestedModel: GEMINI_IMAGE_EDIT_MODEL,
        requestedProvider: 'gemini',
        usage: {
          ...usage,
          outputTokens: 0,
          totalTokens: usage.inputTokens,
        },
      })
    } catch (error) {
      logger.warn('[IMAGE AI] No se pudo registrar el uso de entrada de Gemini Image', {
        model: GEMINI_IMAGE_EDIT_MODEL,
        error: describe(error),
      })
    }
  }

  // Normaliza el resultado a PNG y valida sus bytes antes de entregarlo.
  // No se confía en el MIME declarado por el proveedor.
  const validatedBuffer = await sharp(buffer).png().toBuffer()
  return {
    buffer: validatedBuffer,
    contentType: 'image/png',
    provider: 'gemini',
    model: GEMINI_IMAGE_EDIT_MODEL,
  }
}

// ─── API pública ─────────────────────────────────────────

export const removeBackground = async (imageBuffer, mimeType = 'image/png') => {
  logger.info('removeBackground', { bytes: imageBuffer.length, mime: mimeType })

  const { buffer: normalized } = await normalize(imageBuffer, {
    maxEdge: REMOVE_BG_MAX_EDGE,
  })

  try {
    // Si ya tiene transparencia, se respeta. Volver a segmentar un PNG
    // previamente recortado puede borrar bordes válidos y degradar el alpha.
    const buffer = await cutoutOf(normalized)
    logger.info('removeBackground OK', { outputBytes: buffer.length })
    return { buffer, contentType: 'image/png' }
  } catch (err) {
    logger.error('removeBackground failed', { error: describe(err) })
    if (err.statusCode) throw err
    throw fail(`No se pudo quitar el fondo: ${describe(err)}`)
  }
}

export const generateVariation = async (
  imageBuffer,
  prompt,
  mimeType = 'image/png',
  {
    apiKey = null,
    purpose = null,
    onPromptUsage = null,
    imageEdit = false,
    imageEditApiKey = null,
    promptOptimizationApiKey = null,
  } = {},
) => {
  // El modo universal usa un modelo image-to-image real. Es opt-in porque no
  // tiene nivel gratuito; la ruta Cloudflare actual sigue siendo la predeterminada.
  if (imageEdit) {
    const { buffer: normalized } = await normalize(imageBuffer)
    const contextualFallback = getCloudflareContextEditStatus()
    const effectivePrompt = await optimizeImageEditPrompt(
      normalized,
      prompt,
      promptOptimizationApiKey,
      onPromptUsage,
    )

    // Si Gemini no está disponible, Cloudflare contextual puede actuar como
    // proveedor primario. Si ambos están habilitados, Gemini tiene prioridad.
    if (!String(imageEditApiKey || '').trim()) {
      if (!contextualFallback.available) {
        const error = fail('La edición contextual no está configurada. No se descontó tu cupo.', 503)
        error.expose = true
        error.code = 'IMAGE_EDIT_UNAVAILABLE'
        throw error
      }
      try {
        return await generateCloudflareContextEdit(normalized, effectivePrompt, purpose)
      } catch (error) {
        error.providerAttempts = [{
          provider: 'cloudflare',
          model: CLOUDFLARE_CONTEXT_EDIT_MODEL,
          ok: false,
          statusCode: Number(error?.providerStatus || error?.statusCode) || null,
          errorCode: error?.code || 'IMAGE_CONTEXT_EDIT_FAILED',
        }]
        throw error
      }
    }

    try {
      return await generateGeminiImageEdit(
        normalized,
        effectivePrompt,
        imageEditApiKey,
        onPromptUsage,
        purpose,
      )
    } catch (error) {
      const geminiAttempt = {
        provider: 'gemini',
        model: GEMINI_IMAGE_EDIT_MODEL,
        ok: false,
        statusCode: Number(error?.providerStatus || error?.statusCode) || null,
        errorCode: error?.code || 'IMAGE_EDIT_FAILED',
      }
      const canFallback =
        contextualFallback.available && isRecoverableGeminiImageEditFailure(error)
      if (!canFallback) {
        error.providerAttempts = [geminiAttempt]
        throw error
      }

      logger.warn('[IMAGE AI] Gemini image edit failed; using contextual Cloudflare image-to-image fallback', {
        geminiCode: error?.code || null,
        geminiStatus: error?.providerStatus || error?.statusCode || null,
        fallbackProvider: 'cloudflare',
        fallbackModel: CLOUDFLARE_CONTEXT_EDIT_MODEL,
      })
      try {
        const result = await generateCloudflareContextEdit(normalized, effectivePrompt, purpose)
        result.providerAttempts = [geminiAttempt]
        return result
      } catch (fallbackError) {
        fallbackError.providerAttempts = [
          geminiAttempt,
          {
            provider: 'cloudflare',
            model: CLOUDFLARE_CONTEXT_EDIT_MODEL,
            ok: false,
            statusCode: Number(fallbackError?.providerStatus || fallbackError?.statusCode) || null,
            errorCode: fallbackError?.code || 'IMAGE_CONTEXT_EDIT_FAILED',
          },
        ]
        throw fallbackError
      }
    }
  }

  // Flujo legado: generación de fondo gratuita + composición local del producto.
  const deadline = Date.now() + generationBudgetMs()
  const optimizedPrompt = await optimizePrompt(prompt, apiKey, onPromptUsage)

  logger.info('generateVariation', {
    bytes: imageBuffer.length,
    mime: mimeType,
    promptLength: prompt.length,
    optimizedPromptLength: optimizedPrompt.length,
    purpose,
  })

  const { buffer: normalized, width, height } = await normalize(imageBuffer)
  const canvas = resolveTargetCanvas(purpose, width, height)

  // El recorte va primero: es obligatorio y si falla evitamos generar un fondo inútil.
  const cutout = await cutoutOf(normalized)
  const { buffer: background, provider, model } = await generateBg(
    optimizedPrompt,
    canvas.replicateRatio,
    deadline,
  )

  // El producto se ajusta con "contain" (no deformarlo) dentro del canvas de
  // destino antes de componerlo — importante cuando el canvas cambia de
  // proporción respecto a la foto original (ej. 16:9 para publicidad). El
  // fondo generado sí cubre el canvas completo con "cover", como siempre.
  // Ajustar el objeto aislado, no el marco completo de la foto. De otro
  // modo, los márgenes originales reducen el producto y dejan que el nuevo
  // fondo parezca invadirlo. El resize conserva la proporción del objeto.
  const trimmedCutout = await trimTransparent(cutout)
  const cutoutFitted = await sharp(trimmedCutout)
    .resize(Math.round(canvas.width * 0.82), Math.round(canvas.height * 0.82), {
      fit: 'inside',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      kernel: 'lanczos3',
    })
    .png()
    .toBuffer()

  const buffer = await sharp(background)
    .resize(canvas.width, canvas.height, { fit: 'cover' })
    .composite([{ input: cutoutFitted, gravity: 'centre' }])
    .png()
    .toBuffer()

  logger.info('generateVariation OK', { outputBytes: buffer.length, provider })

  return { buffer, contentType: 'image/png', provider, model }
}

/**
 * Producto recortado sobre un fondo de estudio dibujado en el servidor.
 * Sin IA generativa: no usa cupo ni depende de que Gemini tenga cuota.
 */
export const createStudioImage = async (
  imageBuffer,
  { style, color = null, purpose = null } = {},
) => {
  // Primero el estilo: un pedido inválido no tiene que costar un recorte.
  const look = resolveStudioStyle(style, color)

  logger.info('createStudioImage', { bytes: imageBuffer.length, style, purpose })

  const { buffer: normalized, width, height } = await normalize(imageBuffer)
  const canvas = resolveTargetCanvas(purpose, width, height)

  try {
    const cutout = await cutoutOf(normalized)
    const buffer = await composeStudioImage(cutout, canvas, look)
    logger.info('createStudioImage OK', { outputBytes: buffer.length, style })
    return { buffer, contentType: 'image/jpeg' }
  } catch (err) {
    logger.error('createStudioImage failed', { error: describe(err) })
    if (err.statusCode) throw err
    throw fail(`No se pudo armar el fondo de estudio: ${describe(err)}`)
  }
}