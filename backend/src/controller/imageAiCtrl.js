import expressAsyncHandler from 'express-async-handler'
import {
  createStudioImage,
  describeImageGenerationFailure,
  generateVariation,
  getGenerativeBackgroundStatus,
  getGeminiImageEditStatus,
  getCloudflareContextEditStatus,
  isGeminiImageEditPaused,
  removeBackground,
  STUDIO_STYLES,
} from '../services/imageAiService.js'
import { getBackgroundRemovalStatus } from '../services/ai/backgroundRemoval.js'
import { resolveTextModel } from '../services/ai/geminiModels.js'
import logger from '../../config/logger.js'
import {
  AI_FEATURES,
  AI_METRICS,
  AI_PROVIDERS,
  buildBudgetDenialMessage,
  getAiDenialStatus,
  refundAiBudget,
  reserveAiBudget,
  recordImageProviderCall,
  recordImageProviderFailure,
  recordTokenSpend,
} from '../services/ai/aiBudgetService.js'

const IMAGE_PURPOSES = new Set(['ad', 'social', 'alternative'])
import { KEY_SOURCE, resolveTenantAiCredentials } from '../services/ai/aiCredentialsService.js'

/**
 * Qué motor está disponible y con cuánta memoria cuenta el contenedor.
 * Un OOM mata el proceso sin dejar rastro en la respuesta, así que sin esto
 * la única señal desde el navegador es un 502 sin cabeceras CORS.
 */
export const handleImageAiStatus = expressAsyncHandler(async (req, res) => {
  const local = getBackgroundRemovalStatus()
  const imageGeneration = getGenerativeBackgroundStatus()
  const imageEditing = getGeminiImageEditStatus()
  const contextualImageEditFallback = getCloudflareContextEditStatus()

  res.json({
    success: true,
    data: {
      // Gemini se usa para texto; la generación de fondos usa Cloudflare.
      // La edición universal Gemini Image se informa por separado y es opt-in.
      geminiTextConfigured: Boolean(process.env.GEMINI_API_KEY),
      imageGeneration,
      imageEditing,
      contextualImageEditFallback,
      localBackgroundRemoval: local,
      // Alias que consume el editor actual. Conserva compatibilidad mientras
      // también expone el nombre explícito imageGeneration.
      generativeBackground: imageGeneration,
      studioStyles: Object.entries(STUDIO_STYLES).map(([key, { label }]) => ({ key, label })),
    },
  })
})

export const handleRemoveBackground = expressAsyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No se envió ninguna imagen' })
  }

  const result = await removeBackground(req.file.buffer, req.file.mimetype)

  const base64 = result.buffer.toString('base64')

  res.json({
    success: true,
    data: {
      image: `data:${result.contentType};base64,${base64}`,
      contentType: result.contentType,
      size: result.buffer.length,
    },
  })
})

export const handleGenerateVariation = expressAsyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No se envió ninguna imagen' })
  }

  const prompt = req.body.prompt?.trim()
  if (!prompt) {
    return res
      .status(400)
      .json({ success: false, message: 'Se requiere un prompt describiendo los cambios deseados' })
  }

  if (prompt.length > 1000) {
    return res
      .status(400)
      .json({ success: false, message: 'El prompt no puede superar los 1000 caracteres' })
  }

  const tenantId = String(req.user?.tenantId || req.tenantId || '').trim()
  const purpose = IMAGE_PURPOSES.has(req.body.purpose) ? req.body.purpose : null

  // El modo universal solo se activa por configuración explícita porque
  // Gemini Image es pago. Si se pidió habilitarlo pero falta la key, no se
  // degrada silenciosamente a un generador de fondos que no puede editar todo.
  const generative = getGenerativeBackgroundStatus()
  const imageEditing = getGeminiImageEditStatus()
  const contextualImageEditFallback = getCloudflareContextEditStatus()
  const imageEditRequested = imageEditing.enabled || contextualImageEditFallback.enabled
  const useContextualCloudflareEdit = contextualImageEditFallback.available
  // Con Gemini en pausa por cuota y FLUX disponible, la edición va directo a
  // FLUX: llamar a Gemini solo traería otro 429, y reservar a su precio
  // obligaría a devolver y volver a cobrar. Sin FLUX se intenta Gemini igual,
  // como antes: es el único motor que hay.
  const geminiPaused =
    imageEditing.available && useContextualCloudflareEdit && isGeminiImageEditPaused()
  const useGeminiEdit = imageEditing.available && !geminiPaused
  const useUniversalEdit = useGeminiEdit || useContextualCloudflareEdit

  if (imageEditRequested && !useUniversalEdit) {
    return res.status(503).json({
      success: false,
      code: 'IMAGE_EDIT_UNAVAILABLE',
      message: 'La edición contextual está habilitada pero falta configurar Gemini o Cloudflare Workers AI. No se descontó tu cupo.',
      availability: { imageEditing, contextualImageEditFallback },
    })
  }

  // El flujo de fondos gratuito conserva su disponibilidad y comportamiento.
  if (!useUniversalEdit && !generative.available) {
    const message =
      generative.reason === 'credentials_missing'
        ? 'La generación de variaciones no está configurada en la plataforma. El equipo de HENKART debe completar las credenciales de Workers AI. No se descontó tu cupo.'
        : generative.retryAt
          ? `La generación de variaciones está temporalmente pausada. Podrás volver a intentarlo después de ${new Date(generative.retryAt).toLocaleString('es-AR')}. No se descontó tu cupo.`
          : describeImageGenerationFailure().message

    return res.status(503).json({
      success: false,
      code: 'IMAGE_GENERATION_UNAVAILABLE',
      message,
      retryAt: generative.retryAt,
      availability: generative,
    })
  }

  // La generación del fondo usa la clave de PLATAFORMA del proveedor. La clave
  // propia del tenant, si existe, solo se usa para optimizar el prompt.
  //
  // Se reserva por el proveedor primario habilitado. Gemini tiene prioridad;
  // si falla de forma recuperable, el fallback contextual reserva y contabiliza
  // Cloudflare FLUX.2 Klein 4B con su tarifa específica del catálogo.
  const reservedProvider = useGeminiEdit
    ? imageEditing.provider
    : useContextualCloudflareEdit
      ? contextualImageEditFallback.provider
      : generative.provider || 'cloudflare'
  const requestedModel = useGeminiEdit
    ? imageEditing.model
    : useContextualCloudflareEdit
      ? contextualImageEditFallback.model
      : generative.model || null
  let reservation = await reserveAiBudget({
    tenantId,
    metric: AI_METRICS.IMAGE_EDITS,
    feature: AI_FEATURES.IMAGE_AI,
    provider: reservedProvider,
    requestedModel,
    // La key propia, si existe, solo optimiza el prompt. La generación de la
    // imagen se factura a la plataforma, por lo que se fuerza ese presupuesto.
    forcePlatformBilling: true,
  })

  if (!reservation.allowed) {
    return res.status(getAiDenialStatus(reservation.reason)).json({
      success: false,
      code: 'AI_ENTITLEMENT_DENIED',
      reason: reservation.reason,
      message: buildBudgetDenialMessage(reservation),
    })
  }

  let result
  // Se conserva el id de la operación que realmente generó la imagen, incluso
  // cuando fue necesario hacer fallback a otro proveedor.
  const reservedOperationId = reservation.operationId
  let actualOperationId = reservedOperationId

  try {
    // En edición universal no se usan credenciales BYOK del tenant: los modelos
    // de imagen se facturan a la plataforma y el proveedor real queda registrado.
    // El origen va explícito: el optimizador de la edición universal corre con la
    // clave de Henkart, y es lo que el registro de sus tokens necesita saber.
    const credentials = useUniversalEdit
      ? { apiKey: null, source: KEY_SOURCE.PLATFORM }
      : await resolveTenantAiCredentials(tenantId)

    result = await generateVariation(req.file.buffer, prompt, req.file.mimetype, {
      apiKey: credentials.apiKey,
      purpose,
      imageEdit: useUniversalEdit,
      // La edición universal usa la key de plataforma y se habilita solo con
      // IMAGE_AI_EDIT_ENABLED=true. No usa la key BYOK del tenant para evitar
      // facturar al cliente una operación no atribuida a su presupuesto.
      imageEditApiKey: useGeminiEdit ? process.env.GEMINI_API_KEY : null,
      // Gemini texto multimodal interpreta el pedido antes de la edición; su uso
      // queda registrado por el callback contable de esta misma operación.
      promptOptimizationApiKey: process.env.GEMINI_API_KEY || null,
      // Registra tokens del optimizador de fondos, del planificador visual o
      // de la imagen de entrada del modelo generativo. La salida de imagen se contabiliza
      // por tarifa por imagen para no duplicar el costo.
      onPromptUsage: async ({ model, requestedModel: promptRequestedModel, usage }) => {
        const promptUsage = {
          tenantId,
          metric: AI_METRICS.IMAGE_EDITS,
          operationId: reservation.operationId,
          callId: `prompt:${model}`,
          provider: AI_PROVIDERS.GEMINI,
          requestedProvider: AI_PROVIDERS.GEMINI,
          requestedModel: promptRequestedModel || resolveTextModel(),
          model,
          usage,
          // Quién pagó ESTA llamada: la clave que resolvió credentials. Deducirlo
          // del perfil anotaba en cero, y como gasto del comercio, lo que pagaba
          // Henkart cuando el comercio usaba su propia clave.
          forcePlatformBilling: credentials.source !== KEY_SOURCE.TENANT,
        }

        try {
          await recordTokenSpend(promptUsage)
        } catch (error) {
          // claimConsumption es idempotente: si el primer intento alcanzó a
          // persistir AiProviderCall antes de fallar, el retry completa la
          // liquidación sin duplicar el consumo.
          logger.warn('[AI ACCOUNTING] Reintentando una vez el registro de tokens del prompt', {
            tenantId,
            operationId: reservation.operationId,
            model,
            error: error.message,
          })
          await recordTokenSpend(promptUsage)
        }
      },
      // El modelo y proveedor reales se devuelven desde imageAiService y se
      // registran en AiProviderCall con la tarifa correspondiente.
    })
  } catch (error) {
    // Persistir cada intento fallido por separado. Estas filas tienen costo cero
    // y ok=false: sirven para auditar fallbacks sin convertir rechazos en consumo.
    // Un fallo de contabilización del prompt Gemini no es un rechazo del
    // proveedor de imagen reservado. No registrar un falso fallo Cloudflare.
    if (error?.code !== 'AI_PROMPT_ACCOUNTING_FAILED') {
      const failedAttempts = Array.isArray(error?.providerAttempts) && error.providerAttempts.length
        ? error.providerAttempts
        : [{
            provider: error?.provider || reservedProvider,
            model: requestedModel,
            ok: false,
            statusCode: error?.providerStatus || error?.statusCode || null,
            errorCode: error?.code || 'IMAGE_PROVIDER_FAILED',
          }]

      if (typeof recordImageProviderFailure === 'function') {
        try {
          for (const attempt of failedAttempts) {
            await recordImageProviderFailure({
              tenantId,
              operationId: reservation.operationId,
              provider: attempt.provider || reservedProvider,
              requestedProvider: reservedProvider,
              requestedModel,
              model: attempt.model || requestedModel,
              errorCode: attempt.errorCode || 'IMAGE_PROVIDER_FAILED',
              statusCode: attempt.statusCode || null,
              callId: `image-edit-attempt:${attempt.provider || reservedProvider}`,
            })
          }
        } catch (auditError) {
          // La auditoría del intento no puede bloquear la liberación de la
          // reserva: un fallo secundario no debe dejar cuota retenida.
          logger.error('[AI ACCOUNTING] No se pudo persistir el intento fallido de imagen', {
            tenantId,
            operationId: reservation.operationId,
            provider: error?.provider || reservedProvider,
            errorCode: error?.code || 'IMAGE_PROVIDER_FAILED',
            error: auditError?.message || 'error desconocido',
          })
        }
      }
    }

    // El proveedor falló: la generación no se entregó, así que no se cobra.
    // La devolución se ejecuta aunque falle la auditoría auxiliar.
    await refundAiBudget({
      tenantId,
      metric: AI_METRICS.IMAGE_EDITS,
      operationId: reservation.operationId,
      provider: reservedProvider,
    })

    // Un mensaje escrito para el comercio (imageAiService lo marca con
    // `expose`) se responde acá: errorHandler tapa cualquier 5xx en producción
    // y el comercio no se enteraría de que no se le cobró. El resto sigue al
    // handler global, que oculta lo que nadie redactó para el cliente.
    if (error?.expose) {
      return res.status(error.statusCode || 503).json({
        success: false,
        code: error.code || 'IMAGE_GENERATION_UNAVAILABLE',
        message: error.message,
      })
    }

    throw error
  }

  // Respondió otro proveedor que el reservado (por ejemplo, Cloudflare sin
  // capacidad y generó Gemini): se devuelve la reserva y se cobra de nuevo al
  // precio del que generó, cuota y costo juntos como siempre. Quedarse con la
  // primera anotaría una imagen de Gemini a precio de Cloudflare.
  if (result.provider && result.provider !== reservedProvider) {
    await refundAiBudget({
      tenantId,
      metric: AI_METRICS.IMAGE_EDITS,
      operationId: reservation.operationId,
      provider: reservedProvider,
    })
    actualOperationId = `${reservation.operationId}:${result.provider}`
    reservation = await reserveAiBudget({
      tenantId,
      metric: AI_METRICS.IMAGE_EDITS,
      feature: AI_FEATURES.IMAGE_AI,
      provider: result.provider,
      requestedModel: result.model || null,
      operationId: actualOperationId,
      forcePlatformBilling: true,
    })
    // La imagen ya está hecha: se entrega igual. Pasa solo si justo en el
    // medio se llenó el cupo, y queda a la vista para revisarlo.
    if (!reservation.allowed) {
      logger.warn('[IMAGE AI] No se pudo recobrar al proveedor que generó', {
        tenantId,
        reservedProvider,
        provider: result.provider,
        reason: reservation.reason,
      })
    }
  }

  // AiProviderCall es el respaldo durable para reponer el ledger si su
  // escritura asíncrona falla. En fallback denegado, la imagen ya se generó:
  // hay que contabilizar el gasto ocurrido igualmente. Registrar primero el
  // proveedor que sí produjo la imagen evita que una auditoría auxiliar fallida
  // oculte el consumo real.
  await recordImageProviderCall({
    tenantId,
    operationId: actualOperationId,
    provider: result.provider || reservedProvider,
    requestedProvider: reservedProvider,
    requestedModel,
    model: result.model || null,
    forceCharge: !reservation.allowed,
  })

  // La auditoría de intentos previos es secundaria respecto de la liquidación
  // del proveedor exitoso. Si falla, se alerta pero no se pierde la imagen ni
  // se deja sin registrar el consumo real ya persistido arriba.
  if (typeof recordImageProviderFailure === 'function' && Array.isArray(result.providerAttempts)) {
    try {
      for (const attempt of result.providerAttempts) {
        await recordImageProviderFailure({
          tenantId,
          operationId: reservedOperationId,
          provider: attempt.provider,
          requestedProvider: reservedProvider,
          requestedModel,
          model: attempt.model || null,
          errorCode: attempt.errorCode || 'IMAGE_PROVIDER_FAILED',
          statusCode: attempt.statusCode || null,
          callId: `image-edit-attempt:${attempt.provider}`,
        })
      }
    } catch (auditError) {
      logger.error('[AI ACCOUNTING] Imagen generada y cobrada, pero no se pudo persistir un intento previo', {
        tenantId,
        operationId: reservedOperationId,
        actualProvider: result.provider || reservedProvider,
        actualModel: result.model || null,
        error: auditError?.message || 'error desconocido',
      })
    }
  }

  const base64 = result.buffer.toString('base64')

  res.json({
    success: true,
    data: {
      image: `data:${result.contentType};base64,${base64}`,
      contentType: result.contentType,
      size: result.buffer.length,
      prompt,
      purpose,
      // Motor y modelo que realmente entregaron la imagen, no el valor
      // configurado en el entorno ni el modelo usado para optimizar el prompt.
      provider: result.provider || null,
      model: result.model || null,
    },
  })
})

/**
 * Producto recortado sobre un fondo de estudio (blanco, gris, beige,
 * degradado, oscuro o el color de la marca). Se arma en el servidor sin IA
 * generativa: no usa cupo y funciona aunque Gemini no tenga cuota.
 */
export const handleStudioBackground = expressAsyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No se envió ninguna imagen' })
  }

  const style = String(req.body?.style || '').trim()
  const purpose = IMAGE_PURPOSES.has(req.body?.purpose) ? req.body.purpose : null

  const result = await createStudioImage(req.file.buffer, {
    style,
    color: req.body?.color,
    purpose,
  })

  res.json({
    success: true,
    data: {
      image: `data:${result.contentType};base64,${result.buffer.toString('base64')}`,
      contentType: result.contentType,
      size: result.buffer.length,
      style,
      purpose,
    },
  })
})
