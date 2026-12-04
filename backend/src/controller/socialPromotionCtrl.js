// 📁 src/controller/socialPromotionCtrl.js
//
// Kit de contenido para redes sociales — genera caption + hashtags para un
// producto vía IA. No publica nada por sí solo (ver
// services/ai/socialCaptionService.js para el porqué); el comercio copia el
// texto y lo postea desde su propia cuenta.

import expressAsyncHandler from 'express-async-handler'
import Product from '../models/productModel.js'
import {
  AI_FEATURES,
  AI_METRICS,
  AI_PROVIDERS,
  buildBudgetDenialMessage,
  getAiDenialStatus,
  recordAiConsumption,
  refundAiBudget,
  reserveAiBudget,
} from '../services/ai/aiBudgetService.js'
import { resolveTenantAiCredentials } from '../services/ai/aiCredentialsService.js'
import { generateSocialCaption } from '../services/ai/socialCaptionService.js'
import { isValidObjectId } from '../utils/requestContext.js'
import logger from '../../config/logger.js'
import { resolveTextModel } from '../services/ai/geminiModels.js'

const getMainImageUrl = product => {
  const images = Array.isArray(product?.images) ? product.images : []
  const main = images.find(image => image?.isMain) || images[0]
  return main?.url || ''
}

export const generateProductSocialContent = expressAsyncHandler(async (req, res) => {
  const { id } = req.params
  const tenantId = String(req.user?.tenantId || req.tenantId || '').trim()

  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: 'ID de producto inválido' })
  }

  const product = await Product.findOne({ _id: id, tenantId }).lean()

  if (!product) {
    return res.status(404).json({ success: false, message: 'Producto no encontrado' })
  }

  // Igual que generate-variation en imageAiCtrl: el middleware de la ruta ya
  // cortó temprano a quien no tiene cupo; esta es la reserva atómica pegada
  // a la llamada real, para no cobrar por trabajo que después no ocurre.
  const reservation = await reserveAiBudget({
    tenantId,
    metric: AI_METRICS.AGENT_MESSAGES,
    guards: [AI_METRICS.AGENT_TOKENS],
    // Comparte métrica con el agente de WhatsApp y con la recuperación de
    // carritos, y son tres negocios distintos. `feature` es lo único que los
    // separa en el reporte.
    feature: AI_FEATURES.SOCIAL_PROMOTION,
    provider: AI_PROVIDERS.GEMINI,
    requestedModel: resolveTextModel(),
  })

  if (!reservation.allowed) {
    return res.status(getAiDenialStatus(reservation.reason)).json({
      success: false,
      code: 'AI_ENTITLEMENT_DENIED',
      reason: reservation.reason,
      message: buildBudgetDenialMessage(reservation),
    })
  }

  // Los tokens que cobró Google, en los dos caminos. Una respuesta cortada o ilegible se
  // factura igual: antes solo se registraba la que salía bien, y la otra devolvía el
  // crédito sin dejar el gasto en el libro ni en el freno.
  const registrarTokens = async consumo => {
    if (!(consumo?.tokensUsed > 0)) return

    await recordAiConsumption({
      tenantId,
      metric: AI_METRICS.AGENT_TOKENS,
      amount: consumo.tokensUsed,
      model: consumo.model,
      requestedModel: consumo.requestedModel,
      requestedProvider: 'gemini',
      // La operación que reservó el mensaje. Los tokens son de la MISMA
      // operación, no de otra: reservar por unidad y gastar tokens son dos
      // caras del mismo acto. Sin esto la operación nunca se cierra y el
      // barrido devuelve el mensaje que el comercio sí recibió.
      operationId: reservation.operationId,
      provider: 'gemini',
      // El desglose medido, entero. Desarmarlo acá era lo que hacía que un
      // campo nuevo del proveedor —los tokens de pensamiento— no llegara.
      usage: consumo.usage,
    })
  }

  let result

  try {
    const credentials = await resolveTenantAiCredentials(tenantId)

    result = await generateSocialCaption(product, {
      apiKey: credentials.apiKey,
      storeName: req.tenant?.name,
    })
  } catch (error) {
    // Lo que vino no sirve, o el proveedor no entregó nada: no se cobra el mensaje
    // reservado. Los tokens, si Google respondió, sí: se registran antes.
    await registrarTokens(error?.aiUsage).catch(recordError => {
      logger.warn('[SOCIAL] No se pudo registrar el consumo de una respuesta descartada', {
        tenantId: String(tenantId),
        error: recordError.message,
      })
    })

    await refundAiBudget({
      tenantId,
      metric: AI_METRICS.AGENT_MESSAGES,
      operationId: reservation.operationId,
    })

    logger.error('❌ Error generando contenido social', {
      tenantId,
      productId: id,
      message: error.message,
      code: error.code,
      rawContentSnippet: error.rawContentSnippet,
    })

    throw error
  }

  await registrarTokens(result)

  return res.json({
    success: true,
    data: {
      caption: result.caption,
      hashtags: result.hashtags,
      imageUrl: getMainImageUrl(product),
      productTitle: product.title,
    },
  })
})

export default { generateProductSocialContent }
