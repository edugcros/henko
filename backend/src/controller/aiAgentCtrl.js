// 📁 src/controller/aiAgentCtrl.js
import asyncHandler from 'express-async-handler'
import AiAgent from '../models/aiAgentModel.js'
import AiKnowledge from '../models/aiKnowledgeModel.js'
import AiCartRecovery from '../models/aiCartRecoveryModel.js'
import AiCampaignRule from '../models/aiCampaignRuleModel.js'
import { getCartRecoveryReadiness } from '../services/aiAgent/aiCartRecoveryService.js'
import { checkWhatsappConnection } from '../services/aiAgent/whatsappService.js'
import { buildWebhookVerifyToken } from './whatsappWebhookCtrl.js'
import { processAgentMessage } from '../services/aiAgent/aiAgentBrainService.js'
import {
  getOrCreateAiAgentForTenant,
  getWebchatTexts,
  loadAgentTenant,
  provisionAiAgentDefaultsForTenant,
  toStoredWebchatTexts,
} from '../services/aiAgent/aiAgentProvisioningService.js'
import { isPlatformTenant } from '../services/platform/platformLegal.js'
import { isValidObjectId, resolveAuthorizedTenantFromRequest } from '../utils/requestContext.js'

const clean = value => String(value || '').trim()
const requireTenantId = req =>
  resolveAuthorizedTenantFromRequest(req, {
    requireUserTenant: true,
  }).tenantId
const toBoolean = value => {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true'
  return Boolean(value)
}

const toBoundedNumber = (value, { min, max, fallback }) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(Math.max(number, min), max)
}

const cleanStringList = (value, maxItems = 50) => {
  if (!Array.isArray(value)) return []
  return value.map(clean).filter(Boolean).slice(0, maxItems)
}

const allowedKnowledgeTypes = new Set([
  'faq',
  'policy',
  'product_hint',
  'objection',
  'sales_script',
  'custom',
  'learning_suggestion',
])
const allowedRuleTypes = new Set(['abandoned_cart', 'lead_follow_up', 'post_purchase', 'winback'])
const allowedRuleChannels = new Set(['whatsapp', 'email'])
const allowedTones = new Set(['formal', 'friendly', 'premium', 'technical', 'sales'])
const BUSINESS_HOUR_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/

const isMaskedSecret = value => clean(value).includes('***')

const cleanFaq = value => {
  if (!Array.isArray(value)) return []

  return value
    .map(item => ({
      question: clean(item?.question).slice(0, 500),
      answer: clean(item?.answer).slice(0, 2500),
      enabled: item?.enabled === undefined ? true : toBoolean(item.enabled),
    }))
    .filter(item => item.question && item.answer)
    .slice(0, 100)
}

const buildAgentConfigUpdate = (body, tenant) => {
  const update = {}

  if (body.name !== undefined) update.name = clean(body.name).slice(0, 100)
  if (body.enabled !== undefined) update.enabled = toBoolean(body.enabled)

  if (body.channels?.webchat) {
    if (body.channels.webchat.enabled !== undefined) {
      update['channels.webchat.enabled'] = toBoolean(body.channels.webchat.enabled)
    }

    const { greeting, quickPrompts } = body.channels.webchat
    const texts = toStoredWebchatTexts({
      tenant,
      greeting: greeting === undefined ? undefined : clean(greeting).slice(0, 300),
      quickPrompts:
        quickPrompts === undefined
          ? undefined
          : [...new Set(cleanStringList(quickPrompts).map(prompt => prompt.slice(0, 80)))].slice(
              0,
              6,
            ),
    })
    for (const [field, value] of Object.entries(texts)) {
      update[`channels.webchat.${field}`] = value
    }
  }

  if (body.channels?.whatsapp) {
    const whatsapp = body.channels.whatsapp
    if (whatsapp.enabled !== undefined) {
      update['channels.whatsapp.enabled'] = toBoolean(whatsapp.enabled)
    }
    for (const field of [
      'phoneNumberId',
      'businessAccountId',
      'webchatUrl',
      'accessToken',
      'appSecret',
    ]) {
      if (whatsapp[field] !== undefined && !isMaskedSecret(whatsapp[field])) {
        update[`channels.whatsapp.${field}`] = clean(whatsapp[field]).slice(
          0,
          field === 'accessToken' || field === 'appSecret' ? 2000 : 300,
        )
      }
    }
  }

  for (const [section, allowedFields] of Object.entries({
    personality: ['tone', 'language', 'signature'],
    behavior: [
      'canRecommendProducts',
      'canCreateCartLinks',
      'canOfferDiscounts',
      'requireHumanForPayments',
      'requireHumanForClaims',
      'maxMessagesBeforeHuman',
      'minConfidenceToAnswer',
    ],
    guardrails: ['blockedTopics', 'humanHandoffKeywords', 'optOutKeywords'],
    learning: ['enabled', 'requireApproval'],
  })) {
    for (const field of allowedFields) {
      if (body?.[section]?.[field] !== undefined) {
        const value = body[section][field]

        if (
          section === 'guardrails' &&
          ['blockedTopics', 'humanHandoffKeywords', 'optOutKeywords'].includes(field)
        ) {
          update[`${section}.${field}`] = cleanStringList(value, 80)
        } else if (section === 'behavior' && field === 'maxMessagesBeforeHuman') {
          update[`${section}.${field}`] = toBoundedNumber(value, {
            min: 1,
            max: 80,
            fallback: 14,
          })
        } else if (section === 'behavior' && field === 'minConfidenceToAnswer') {
          update[`${section}.${field}`] = toBoundedNumber(value, {
            min: 0,
            max: 1,
            fallback: 0.55,
          })
        } else if (section === 'personality' && field === 'tone') {
          const tone = clean(value)
          if (allowedTones.has(tone)) update[`${section}.${field}`] = tone
        } else if (section === 'personality' && field === 'signature') {
          update[`${section}.${field}`] = clean(value).slice(0, 250)
        } else if (section === 'behavior' || section === 'learning') {
          update[`${section}.${field}`] = toBoolean(value)
        } else {
          update[`${section}.${field}`] = clean(value).slice(0, 500)
        }
      }
    }
  }

  if (body.businessContext?.description !== undefined) {
    update['businessContext.description'] = clean(body.businessContext.description).slice(0, 5000)
  }
  if (body.businessContext?.faq !== undefined) {
    update['businessContext.faq'] = cleanFaq(body.businessContext.faq)
  }
  for (const field of ['shipping', 'returns', 'payments', 'warranty', 'privacy']) {
    if (body.businessContext?.policies?.[field] !== undefined) {
      update[`businessContext.policies.${field}`] = clean(
        body.businessContext.policies[field],
      ).slice(0, 4000)
    }
  }

  // AUTOLÍMITE, no cuota.
  //
  // Estos dos campos los edita el propio comercio desde su panel. Mientras
  // fueron la cuota real, cualquier admin de tenant podía subirse el tope
  // contra la API key de la plataforma — y mandando 0 se quedaba sin tope,
  // porque el cerebro del agente interpretaba 0 como "ilimitado".
  //
  // Hoy el tope efectivo lo fija el plan (services/ai/aiPlanPolicy.js) y el
  // valor de acá solo puede APRETARLO: sirve para que un comercio se
  // autorregule por debajo de su plan, nunca para pasarse. La verificación
  // vive en reserveAiBudget (applyLimitOverride), no acá, para que no haya
  // dos lugares donde recordar la regla.
  if (body.quotas?.monthlyMessageLimit !== undefined) {
    update['quotas.monthlyMessageLimit'] = toBoundedNumber(body.quotas.monthlyMessageLimit, {
      min: 0,
      max: 1000000,
      fallback: 0,
    })
  }
  if (body.quotas?.monthlyAiTokenLimit !== undefined) {
    update['quotas.monthlyAiTokenLimit'] = toBoundedNumber(body.quotas.monthlyAiTokenLimit, {
      min: 0,
      max: 1000000000,
      fallback: 0,
    })
  }

  return update
}

// Con los textos del chat que se ven hoy, sean del comercio o los originales.
const serializeAgent = (agent, tenant) => {
  const data = agent?.toJSON ? agent.toJSON() : agent

  return {
    ...data,
    // El panel le esconde a Henkart lo que es de una tienda.
    isPlatform: isPlatformTenant(tenant),
    channels: {
      ...data?.channels,
      webchat: { ...data?.channels?.webchat, ...getWebchatTexts({ agent: data, tenant }) },
    },
  }
}

export const getAiAgentConfig = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const tenant = await loadAgentTenant(tenantId)
  const agent = await getOrCreateAiAgentForTenant({ tenantId, tenant })

  return res.status(200).json({ success: true, data: serializeAgent(agent, tenant) })
})

export const upsertAiAgentConfig = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const tenant = await loadAgentTenant(tenantId)
  const payload = buildAgentConfigUpdate(req.body || {}, tenant)
  const agent = await AiAgent.findOneAndUpdate(
    { tenantId },
    {
      $set: payload,
      $setOnInsert: { tenantId },
    },
    {
      upsert: true,
      returnDocument: 'after',
      setDefaultsOnInsert: true,
      runValidators: true,
    },
  ).setOptions({ tenantId })

  await provisionAiAgentDefaultsForTenant({ tenantId, tenant })

  return res.status(200).json({ success: true, data: serializeAgent(agent, tenant) })
})

/**
 * GET /api/ai-agent/whatsapp/check
 *
 * Le pregunta a Meta si la conexión de WhatsApp de este comercio funciona.
 * No manda ningún mensaje: solo lee el número y la suscripción del webhook.
 *
 * Existe porque los cuatro datos que hay que pegar salen de tres pantallas
 * distintas del panel de Meta y, si uno queda mal, el síntoma es que "el
 * asistente no contesta" — sin ninguna pista de cuál de los cuatro fue.
 */
export const checkWhatsappConnectionCtrl = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)

  const agent = await AiAgent.findOne({ tenantId })
    .select(
      '+channels.whatsapp.accessToken +channels.whatsapp.appSecret channels.whatsapp.phoneNumberId channels.whatsapp.businessAccountId channels.whatsapp.enabled',
    )
    .setOptions({ tenantId })

  if (!agent) {
    return res.status(404).json({
      success: false,
      message: 'Todavía no hay un asistente configurado para esta tienda',
    })
  }

  const whatsapp = agent.channels?.whatsapp || {}

  const result = await checkWhatsappConnection({
    phoneNumberId: whatsapp.phoneNumberId,
    accessToken: whatsapp.accessToken,
    businessAccountId: whatsapp.businessAccountId,
    appSecret: whatsapp.appSecret,
  })

  return res.status(200).json({
    success: true,
    data: {
      ...result,
      channelEnabled: Boolean(whatsapp.enabled),
      // Lo que hay que pegar en Meta al dar de alta el webhook. Se deriva del
      // id del comercio, así que se puede mostrar sin compartir un secreto
      // entre comercios.
      verifyToken: buildWebhookVerifyToken(tenantId),
    },
  })
})

export const testAiAgentMessage = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const message = clean(req.body?.message)
  const externalUserId = clean(req.body?.externalUserId).slice(0, 160) || 'admin-test-user'

  if (!message || message.length > 2000) {
    return res.status(400).json({
      success: false,
      message: 'El mensaje debe tener entre 1 y 2000 caracteres',
    })
  }

  const result = await processAgentMessage({
    tenantId,
    channel: 'webchat',
    externalUserId,
    customerName: 'Usuario Test',
    text: message,
  })
  return res.status(200).json({ success: true, data: result })
})

const ALLOWED_RECOVERY_STATUSES = new Set([
  'pending',
  'scheduled',
  'processing',
  'sent',
  'responded',
  'converted',
  'cancelled',
  'expired',
  'failed',
])

export const listCartRecoveries = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const page = Math.max(Number(req.query.page || 1), 1)
  const limit = Math.min(Math.max(Number(req.query.limit || 25), 1), 100)
  const status = clean(req.query.status)

  const query = { tenantId }
  if (status && ALLOWED_RECOVERY_STATUSES.has(status)) {
    query.status = status
  }

  const [items, total] = await Promise.all([
    AiCartRecovery.find(query)
      .setOptions({ tenantId })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    AiCartRecovery.countDocuments(query).setOptions({ tenantId }),
  ])

  return res.status(200).json({
    success: true,
    data: {
      items,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    },
  })
})

export const createKnowledgeItem = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const title = clean(req.body.title).slice(0, 200)
  const content = clean(req.body.content).slice(0, 10000)
  const type = clean(req.body.type) || 'custom'
  const status = req.body.status === 'pending_approval' ? 'pending_approval' : 'approved'

  if (!allowedKnowledgeTypes.has(type)) {
    return res.status(400).json({
      success: false,
      message: 'Tipo de conocimiento inválido',
    })
  }

  if (!title || !content) {
    return res.status(400).json({
      success: false,
      message: 'Título y contenido son obligatorios',
    })
  }

  const item = await AiKnowledge.create({
    tenantId,
    type,
    title,
    content,
    confidence: toBoundedNumber(req.body.confidence, {
      min: 0,
      max: 1,
      fallback: 1,
    }),
    tags: cleanStringList(req.body.tags),
    source: 'admin',
    status,
    approvedBy: req.user?._id || null,
    approvedAt: status === 'pending_approval' ? null : new Date(),
  })

  return res.status(201).json({ success: true, data: item })
})

export const approveKnowledgeItem = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: 'ID de conocimiento inválido',
    })
  }

  const item = await AiKnowledge.findOneAndUpdate(
    { _id: req.params.id, tenantId },
    {
      status: 'approved',
      approvedBy: req.user?._id || null,
      approvedAt: new Date(),
    },
    { returnDocument: 'after' },
  ).setOptions({ tenantId })

  if (!item) {
    return res.status(404).json({
      success: false,
      message: 'Conocimiento no encontrado',
    })
  }

  return res.status(200).json({ success: true, data: item })
})

export const listKnowledge = asyncHandler(async (req, res) => {
  const { tenantId, tenantObjectId } = resolveAuthorizedTenantFromRequest(req, {
    requireUserTenant: true,
  })
  const status = clean(req.query.status) || 'approved'
  const type = clean(req.query.type)
  const search = clean(req.query.search)
  const page = Math.max(1, Number(req.query.page) || 1)
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50))

  const filter = { tenantId }

  if (status !== 'all') {
    const validStatuses = new Set(['draft', 'pending_approval', 'approved', 'rejected', 'archived'])
    if (validStatuses.has(status)) filter.status = status
  }

  if (type && allowedKnowledgeTypes.has(type)) filter.type = type

  if (search) {
    filter.$or = [
      { title: { $regex: search, $options: 'i' } },
      { content: { $regex: search, $options: 'i' } },
      { tags: { $regex: search, $options: 'i' } },
    ]
  }

  const [items, total] = await Promise.all([
    AiKnowledge.find(filter)
      .setOptions({ tenantId })
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    AiKnowledge.countDocuments(filter).setOptions({ tenantId }),
  ])

  // `$match` en una agregación no convierte tipos como `find`: con el id del comercio en texto
  // no encontraba ninguna fila y el resumen de la pantalla marcaba 0 en todos los estados.
  const counters = await AiKnowledge.aggregate([
    { $match: { tenantId: tenantObjectId } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]).option({ tenantId })

  return res.status(200).json({
    success: true,
    data: items,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      counters: Object.fromEntries(counters.map(c => [c._id, c.count])),
    },
  })
})

export const updateKnowledgeItem = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)

  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: 'ID inválido' })
  }

  const update = {}
  const title = clean(req.body.title)
  const content = clean(req.body.content)
  const type = clean(req.body.type)

  if (title) update.title = title.slice(0, 200)
  if (content) update.content = content.slice(0, 10000)
  if (type && allowedKnowledgeTypes.has(type)) update.type = type
  if (req.body.tags !== undefined) update.tags = cleanStringList(req.body.tags)
  if (req.body.confidence !== undefined) {
    update.confidence = toBoundedNumber(req.body.confidence, { min: 0, max: 1, fallback: 1 })
  }

  if (!Object.keys(update).length) {
    return res.status(400).json({ success: false, message: 'Nada que actualizar' })
  }

  const item = await AiKnowledge.findOneAndUpdate(
    { _id: req.params.id, tenantId },
    { $set: update },
    { returnDocument: 'after', runValidators: true },
  ).setOptions({ tenantId })

  if (!item) {
    return res.status(404).json({ success: false, message: 'Conocimiento no encontrado' })
  }

  return res.status(200).json({ success: true, data: item })
})

export const deleteKnowledgeItem = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)

  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: 'ID inválido' })
  }

  const item = await AiKnowledge.findOneAndUpdate(
    { _id: req.params.id, tenantId },
    { $set: { status: 'archived', archivedAt: new Date() } },
    { returnDocument: 'after' },
  ).setOptions({ tenantId })

  if (!item) {
    return res.status(404).json({ success: false, message: 'Conocimiento no encontrado' })
  }

  return res.status(200).json({ success: true, data: item })
})

export const listCampaignRules = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const type = clean(req.query.type)
  const channel = clean(req.query.channel)

  const filter = { tenantId }
  if (type && allowedRuleTypes.has(type)) filter.type = type
  if (channel && allowedRuleChannels.has(channel)) filter.channel = channel

  const [items, readiness] = await Promise.all([
    AiCampaignRule.find(filter).setOptions({ tenantId }).sort({ updatedAt: -1 }).lean(),

    // Si la recuperación de carritos puede correr o no, y por qué no.
    //
    // Una regla activa no alcanza: hace falta el agente prendido y su canal de
    // WhatsApp también. Cuando falta alguno, el worker descarta cada carrito en
    // silencio y la pantalla mostraba la regla como si estuviera trabajando.
    getCartRecoveryReadiness({ tenantId }),
  ])

  // `data` sigue siendo el arreglo de siempre: la pantalla lo lee así y no hay
  // motivo para romperle la forma por agregar un dato al costado.
  return res.status(200).json({ success: true, data: items, readiness })
})

export const deleteCampaignRule = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)

  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: 'ID de regla inválido' })
  }

  const rule = await AiCampaignRule.findOneAndDelete({ _id: req.params.id, tenantId }).setOptions({
    tenantId,
  })

  if (!rule) {
    return res.status(404).json({ success: false, message: 'Regla no encontrada' })
  }

  return res.status(200).json({ success: true, data: { deleted: true } })
})

export const upsertCampaignRule = asyncHandler(async (req, res) => {
  const tenantId = requireTenantId(req)
  const ruleId = clean(req.params.id || req.body._id)
  const body = req.body || {}
  const type = clean(body.type)
  const channel = clean(body.channel) || 'whatsapp'
  const name = clean(body.name).slice(0, 150)
  const messageTemplate = clean(body.messageTemplate).slice(0, 2000)
  const businessHoursStart = clean(body.trigger?.businessHours?.start) || '09:00'
  const businessHoursEnd = clean(body.trigger?.businessHours?.end) || '20:00'

  if (!name || !messageTemplate) {
    return res.status(400).json({
      success: false,
      message: 'Nombre y plantilla de mensaje son obligatorios',
    })
  }

  if (!allowedRuleTypes.has(type)) {
    return res.status(400).json({
      success: false,
      message: 'Tipo de regla inválido',
    })
  }

  if (!allowedRuleChannels.has(channel)) {
    return res.status(400).json({
      success: false,
      message: 'Canal de regla inválido',
    })
  }

  if (
    !BUSINESS_HOUR_REGEX.test(businessHoursStart) ||
    !BUSINESS_HOUR_REGEX.test(businessHoursEnd)
  ) {
    return res.status(400).json({
      success: false,
      message: 'Horario comercial inválido. Use HH:mm',
    })
  }

  // OJO: `tenantId` NO va acá.
  //
  // Este mismo objeto se usa para crear y para editar. En la edición viaja
  // dentro de un $set, y el plugin de aislamiento rechaza cualquier update que
  // toque tenantId —con razón: mover una fila de comercio es la fuga que ese
  // plugin existe para impedir—. Resultado: editar CUALQUIER regla de campaña
  // fallaba siempre con TENANT_MUTATION_FORBIDDEN. Crear andaba, porque ahí el
  // campo se escribe en el documento nuevo y no como mutación.
  //
  // El comercio se agrega solo en el create; el update lo filtra por el mismo
  // valor que ya tiene.
  const payload = {
    name,
    type,
    enabled: body.enabled === undefined ? true : toBoolean(body.enabled),
    channel,
    messageTemplate,
    useAiPersonalization:
      body.useAiPersonalization === undefined ? true : toBoolean(body.useAiPersonalization),
    trigger: {
      delayMinutes: toBoundedNumber(body.trigger?.delayMinutes, {
        min: 1,
        max: 43200,
        fallback: 30,
      }),
      minCartAmountCents: toBoundedNumber(body.trigger?.minCartAmountCents, {
        min: 0,
        max: 100000000000,
        fallback: 0,
      }),
      maxAttempts: toBoundedNumber(body.trigger?.maxAttempts, {
        min: 1,
        max: 5,
        fallback: 2,
      }),
      onlyBusinessHours:
        body.trigger?.onlyBusinessHours === undefined
          ? true
          : toBoolean(body.trigger.onlyBusinessHours),
      businessHours: {
        start: businessHoursStart,
        end: businessHoursEnd,
      },
      minHoursBetweenContacts: toBoundedNumber(body.trigger?.minHoursBetweenContacts, {
        min: 1,
        max: 168,
        fallback: 6,
      }),
    },
    whatsappTemplate: {
      enabled: toBoolean(body.whatsappTemplate?.enabled),
      name: clean(body.whatsappTemplate?.name).slice(0, 120),
      languageCode: clean(body.whatsappTemplate?.languageCode).slice(0, 20) || 'es_AR',
    },
    offer: {
      enabled: toBoolean(body.offer?.enabled),
      couponCode: clean(body.offer?.couponCode).toUpperCase().slice(0, 80),
    },
  }

  if (!ruleId) {
    const created = await AiCampaignRule.create({ ...payload, tenantId })
    return res.status(201).json({ success: true, data: created })
  }

  if (!isValidObjectId(ruleId)) {
    return res.status(400).json({
      success: false,
      message: 'ID de regla inválido',
    })
  }

  const rule = await AiCampaignRule.findOneAndUpdate(
    { _id: ruleId, tenantId },
    { $set: payload },
    { returnDocument: 'after', runValidators: true },
  ).setOptions({ tenantId })

  if (!rule) {
    return res.status(404).json({
      success: false,
      message: 'Regla de campaña no encontrada',
    })
  }

  return res.status(200).json({ success: true, data: rule })
})
