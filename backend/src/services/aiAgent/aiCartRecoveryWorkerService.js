import crypto from 'node:crypto'
import AiAgent from '../../models/aiAgentModel.js'
import AiCartRecovery from '../../models/aiCartRecoveryModel.js'
import AiCampaignRule from '../../models/aiCampaignRuleModel.js'
import Cart from '../../models/cartModel.js'
import Order from '../../models/orderModel.js'
import Tenant from '../../models/tenantModel.js'
import {
  buildEmailOptOutUrl,
  canContactCustomer,
  isWithinWhatsappCustomerWindow,
  registerCustomerContact,
} from './aiContactPolicyService.js'
import { sendWhatsappTemplateMessage, sendWhatsappTextMessage } from './whatsappService.js'
import { sendCartRecoveryEmail } from '../email/cartRecoveryEmail.service.js'
import {
  EMAIL_DAILY_QUOTA_RESERVED,
  getNextEmailDayStart,
  isMarketingEmailCapReached,
  isMarketingEmailHeldToday,
  MARKETING_EMAIL_CAP_REACHED,
} from '../emailService.js'
import { esReintentable } from '../email/emailProviders.js'
import {
  AI_FEATURES,
  AI_METRICS,
  AI_PROVIDERS,
  recordAiConsumption,
  refundAiBudget,
  reserveAiBudget,
} from '../ai/aiBudgetService.js'
import { resolveTenantAiCredentials } from '../ai/aiCredentialsService.js'
import { generatePersonalizedRecoveryMessage } from './aiCartRecoveryMessageService.js'
import logger from '../../../config/logger.js'
import { resolveTextModel } from '../ai/geminiModels.js'
import { isStorePaused } from '../platform/storePauseService.js'

const clean = value => String(value || '').trim()
const PROCESSING_LEASE_MS = Math.min(
  Math.max(Number(process.env.AI_CART_RECOVERY_LEASE_MS || 120000), 30000),
  600000,
)

const formatMoneyFromCents = (cents, currency = 'ARS') => {
  const amount = Number(cents || 0) / 100

  try {
    return amount.toLocaleString('es-AR', {
      style: 'currency',
      currency,
      maximumFractionDigits: 0,
    })
  } catch {
    return `$${Math.round(amount).toLocaleString('es-AR')}`
  }
}

const normalizeBusinessHour = value => {
  const match = clean(value).match(/^(\d{2}):(\d{2})$/)
  if (!match) return null

  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return null

  return { hour, minute, total: hour * 60 + minute }
}

const getTenantTimezone = tenant => {
  return (
    clean(tenant?.timezone) ||
    clean(tenant?.settings?.timezone) ||
    clean(process.env.DEFAULT_TIMEZONE) ||
    'America/Argentina/Buenos_Aires'
  )
}

const getTimeParts = (date, timezone) => {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date)
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]))
    return { hour: Number(values.hour), minute: Number(values.minute) }
  } catch {
    return { hour: date.getHours(), minute: date.getMinutes() }
  }
}

const canSendByBusinessHours = ({ rule, tenant }) => {
  if (!rule?.trigger?.onlyBusinessHours) return true

  const start =
    normalizeBusinessHour(rule?.trigger?.businessHours?.start) || normalizeBusinessHour('09:00')
  const end =
    normalizeBusinessHour(rule?.trigger?.businessHours?.end) || normalizeBusinessHour('20:00')
  const now = getTimeParts(new Date(), getTenantTimezone(tenant))
  const current = now.hour * 60 + now.minute

  // Soporta ventanas que cruzan medianoche, por ejemplo 20:00 → 02:00.
  if (start.total > end.total) {
    return current >= start.total || current <= end.total
  }

  return current >= start.total && current <= end.total
}

// En la hora del comercio, igual que canSendByBusinessHours. Con la del servidor (UTC)
// "las 9" eran las 6 de la mañana en Argentina: el recordatorio despertaba fuera de
// horario, se reprogramaba otra vez a las 6, y así hasta vencer sin salir nunca.
export const getNextBusinessHour = ({ rule, tenant, now = new Date() }) => {
  const start =
    normalizeBusinessHour(rule?.trigger?.businessHours?.start) || normalizeBusinessHour('09:00')
  const local = getTimeParts(now, getTenantTimezone(tenant))
  const minutesLeft = (start.total - (local.hour * 60 + local.minute) + 1440) % 1440 || 1440
  const nextAttempt = new Date(now.getTime() + minutesLeft * 60 * 1000)

  nextAttempt.setSeconds(0, 0)
  return nextAttempt
}

const buildTemplateValues = (recovery, tenant) => {
  const items = recovery?.cartSnapshot?.items || []
  const firstItem = items[0]
  const customerName = clean(recovery?.customer?.name).split(/\s+/)[0] || 'Hola'

  return {
    customerName,
    productName: firstItem?.title || 'tu producto',
    itemCount: String(items.length),
    cartTotal: formatMoneyFromCents(
      recovery?.cartSnapshot?.subtotalCents,
      recovery?.cartSnapshot?.currency || tenant?.currency || 'ARS',
    ),
    checkoutUrl: recovery?.cartSnapshot?.checkoutUrl || '',
  }
}

const buildDefaultRecoveryMessage = values => {
  return `Hola ${values.customerName}, vimos que dejaste ${values.productName} en tu carrito por ${values.cartTotal}. Podés retomarlo acá: ${values.checkoutUrl}`
}

const replaceTemplateVars = (template, values) => {
  const baseTemplate = clean(template) || buildDefaultRecoveryMessage(values)

  return baseTemplate
    .replaceAll('{{customerName}}', values.customerName)
    .replaceAll('{{productName}}', values.productName)
    .replaceAll('{{itemCount}}', values.itemCount)
    .replaceAll('{{cartTotal}}', values.cartTotal)
    .replaceAll('{{checkoutUrl}}', values.checkoutUrl)
}

/**
 * La IA es una mejora, no una dependencia dura: si no hay cupo, no hay API
 * key, o el modelo falla, el envío tiene que salir igual con la plantilla
 * estática — nunca tira, siempre reembolsa la reserva en el camino de falla.
 * Exportada (mismo criterio que resolveRecoveryChannel) para poder probarla
 * directo, sin correr el loop de claim global contra recuperaciones reales.
 */
export const tryPersonalizeMessage = async ({ tenantId, values }) => {
  const reservation = await reserveAiBudget({
    tenantId,
    metric: AI_METRICS.AGENT_MESSAGES,
    guards: [AI_METRICS.AGENT_TOKENS],
    feature: AI_FEATURES.CART_RECOVERY,
    provider: AI_PROVIDERS.GEMINI,
    requestedModel: resolveTextModel(),
  })

  if (!reservation.allowed) return null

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
      // La operación que reservó. Sin ella el consumo no tiene candado de
      // idempotencia, no llega a AiProviderCall y la operación nunca se
      // cierra: el barrido la reembolsa aunque haya salido bien. Ver
      // marketIntelligenceService.js para la medición.
      operationId: reservation.operationId,
      provider: 'gemini',
      // El desglose medido y el modelo real, enteros: el objeto trae
      // también los tokens de pensamiento, que se facturan como salida.
      usage: consumo.usage,
    })
  }

  try {
    const credentials = await resolveTenantAiCredentials(tenantId)
    const result = await generatePersonalizedRecoveryMessage({
      values,
      apiKey: credentials.apiKey,
    })

    await registrarTokens(result)

    return result.message
  } catch (error) {
    // Antes de devolver el crédito: los tokens se cobran igual.
    await registrarTokens(error?.aiUsage).catch(recordError => {
      logger.warn('[CART RECOVERY] No se pudo registrar el consumo de una respuesta descartada', {
        tenantId: String(tenantId),
        error: recordError.message,
      })
    })

    await refundAiBudget({
      tenantId,
      metric: AI_METRICS.AGENT_MESSAGES,
      operationId: reservation.operationId,
    })
    logger.warn(
      '⚠️ No se pudo personalizar el mensaje de recuperación con IA, se usa la plantilla',
      {
        tenantId: String(tenantId),
        message: error?.message,
        code: error?.code,
      },
    )
    return null
  }
}

const claimNextRecovery = async () => {
  const now = new Date()
  const lockToken = crypto.randomUUID()
  const recovery = await AiCartRecovery.findOneAndUpdate(
    {
      status: 'scheduled',
      scheduledAt: { $lte: now },
      $and: [
        {
          $or: [
            { expiresAt: null },
            { expiresAt: { $exists: false } },
            { expiresAt: { $gt: now } },
          ],
        },
        {
          $or: [
            { processingLeaseExpiresAt: null },
            { processingLeaseExpiresAt: { $exists: false } },
            { processingLeaseExpiresAt: { $lte: now } },
          ],
        },
      ],
    },
    {
      $set: {
        status: 'processing',
        processingLock: lockToken,
        processingStartedAt: now,
        processingLeaseExpiresAt: new Date(now.getTime() + PROCESSING_LEASE_MS),
      },
      $inc: { attempts: 1 },
    },
    { returnDocument: 'after', sort: { scheduledAt: 1 } },
  )
    .setOptions({ ignoreTenant: true, platformScope: 'worker:cart-recovery' })
    .select('+processingLock')

  return recovery ? { recovery, lockToken } : null
}

const markExpiredProcessingAsFailed = async () => {
  const now = new Date()

  return AiCartRecovery.updateMany(
    {
      status: 'processing',
      processingLeaseExpiresAt: { $lte: now },
    },
    {
      $set: {
        status: 'failed',
        'metadata.lastError': 'processing_lease_expired',
        'metadata.lastErrorCode': 'PROCESSING_LEASE_EXPIRED',
        'metadata.failedAt': now,
        'metadata.requiresManualReview': true,
      },
      $unset: {
        processingLock: 1,
        processingStartedAt: 1,
        processingLeaseExpiresAt: 1,
      },
    },
  ).setOptions({ ignoreTenant: true, platformScope: 'worker:cart-recovery' })
}

const markExpiredScheduledRecoveries = async () => {
  const now = new Date()

  return AiCartRecovery.updateMany(
    {
      status: { $in: ['pending', 'scheduled'] },
      expiresAt: { $ne: null, $lte: now },
    },
    {
      $set: {
        status: 'expired',
        'metadata.expiredAt': now,
        'metadata.expiredReason': 'recovery_expired',
      },
    },
  ).setOptions({ ignoreTenant: true, platformScope: 'worker:cart-recovery' })
}

const finishRecovery = async ({ recovery, lockToken, status, set = {} }) => {
  return AiCartRecovery.findOneAndUpdate(
    {
      _id: recovery._id,
      tenantId: recovery.tenantId,
      status: 'processing',
      processingLock: lockToken,
    },
    {
      $set: { status, ...set },
      $unset: {
        processingLock: 1,
        processingStartedAt: 1,
        processingLeaseExpiresAt: 1,
      },
    },
    { returnDocument: 'after' },
  ).setOptions({ tenantId: recovery.tenantId })
}

const cancelRecovery = (params, reason) => {
  return finishRecovery({
    ...params,
    status: 'cancelled',
    set: {
      'metadata.cancelledReason': reason,
    },
  })
}

const failRecovery = (params, error) => {
  return finishRecovery({
    ...params,
    status: 'failed',
    set: {
      'metadata.lastError': clean(error?.message || error),
      'metadata.lastErrorCode': clean(error?.code),
      'metadata.failedAt': new Date(),
      'metadata.requiresManualReview': true,
    },
  })
}

/**
 * Por qué canal sale esta recuperación.
 *
 * WhatsApp primero cuando hay teléfono y el comercio lo tiene configurado —
 * es el canal con mejor tasa de apertura y el que ya venía funcionando. El
 * correo entra donde antes no salía nada: comprador sin teléfono, o comercio
 * que nunca conectó WhatsApp. El registro puede además pedir un canal
 * explícito, y se respeta si hay con qué cumplirlo.
 */
export const resolveRecoveryChannel = ({ recovery, agent } = {}) => {
  const phone = clean(recovery?.customer?.phone)
  const email = clean(recovery?.customer?.email)

  const whatsappReady = Boolean(
    agent?.channels?.whatsapp?.enabled &&
    clean(agent?.channels?.whatsapp?.phoneNumberId) &&
    clean(agent?.channels?.whatsapp?.accessToken),
  )

  const preferred = clean(recovery?.channel).toLowerCase()

  if (preferred === 'email' && email) return 'email'
  if (preferred === 'whatsapp' && phone && whatsappReady) return 'whatsapp'

  if (phone && whatsappReady) return 'whatsapp'
  if (email) return 'email'

  return null
}

/**
 * ¿Sigue habiendo algo que recordar? Entre que se programa y que sale pueden pasar
 * horas. Devuelve el motivo para no mandarlo, o null.
 */
const getStaleCartReason = async ({ recovery, tenantId }) => {
  if (!recovery.cartId) return null

  const cart = await Cart.findOne({ _id: recovery.cartId, tenantId })
    .select('updatedAt products._id')
    .setOptions({ tenantId })
    .lean()

  // Lo compró (el pago aprobado borra el carrito) o lo vació.
  if (!cart || !cart.products?.length) return 'cart_no_longer_active'

  const detectedAt = recovery.metadata?.cartUpdatedAt

  // Volvió y lo cambió: está comprando. Si lo deja de nuevo, se detecta otra vez.
  if (detectedAt && cart.updatedAt > new Date(detectedAt)) return 'cart_changed'

  // Ya pagó, o está por pagar un cupón de Rapipago o Pago Fácil. El carrito sigue
  // hasta que se acredita, y "te quedó algo en el carrito" lo haría pagar dos veces.
  const order = recovery.userId
    ? await Order.findOne({
        tenantId,
        orderby: recovery.userId,
        createdAt: { $gte: cart.updatedAt },
        $or: [
          { paymentStatus: 'approved' },
          { paymentStatus: 'pending', 'paymentIntent.providerPaymentId': { $nin: [null, ''] } },
          { paymentStatus: 'pending', 'paymentIntent.provider': 'cod' },
        ],
      })
        .select('_id')
        .setOptions({ tenantId })
        .lean()
    : null

  return order ? 'order_in_progress' : null
}

const findRuleForChannel = async ({ recovery, tenantId, channel }) => {
  const filter = { tenantId, type: 'abandoned_cart', enabled: true, channel }
  const ruleId = recovery?.metadata?.ruleId

  return (
    (ruleId &&
      (await AiCampaignRule.findOne({ ...filter, _id: ruleId }).setOptions({ tenantId }))) ||
    AiCampaignRule.findOne(filter).setOptions({ tenantId })
  )
}

const buildDelivery = async ({ recovery, tenantId, channel }) => {
  const rule = await findRuleForChannel({ recovery, tenantId, channel })
  const destination =
    channel === 'email' ? clean(recovery?.customer?.email) : clean(recovery?.customer?.phone)

  if (!rule || !destination) return null

  const policy = await canContactCustomer({
    tenantId,
    channel,
    destination,
    minHoursBetweenContacts: Number(rule?.trigger?.minHoursBetweenContacts || 6),
    // Por correo alcanza con tener cuenta y carrito en la tienda: cada mensaje trae su
    // enlace de baja y la baja se respeta. WhatsApp lo exige Meta.
    requireMarketingConsent: channel !== 'email',
  })

  return { channel, rule, destination, policy }
}

/** Por qué este WhatsApp no puede salir nunca, o null si puede (ahora o más tarde). */
const getWhatsappBlocker = ({ policy, rule }) => {
  if (policy.reason === 'missing_marketing_consent') return policy.reason
  if (!policy.allowed || isWithinWhatsappCustomerWindow(policy.preference)) return null

  return rule?.whatsappTemplate?.enabled && clean(rule.whatsappTemplate.name)
    ? null
    : 'whatsapp_template_required'
}

/**
 * Por dónde sale el recordatorio. Si WhatsApp no puede —falta el permiso o la
 * plantilla— y el comercio tiene una regla de correo, sale por correo: si no, tener
 * el teléfono del comprador terminaba siendo motivo para no avisarle.
 */
const resolveDelivery = async ({ recovery, tenantId, channel }) => {
  const delivery = await buildDelivery({ recovery, tenantId, channel })

  if (channel !== 'whatsapp') return delivery

  const blocker = delivery && getWhatsappBlocker(delivery)
  if (delivery && !blocker) return delivery

  const byEmail = await buildDelivery({ recovery, tenantId, channel: 'email' })
  const reachesMinimum =
    Number(recovery.cartSnapshot?.subtotalCents || 0) >=
    Number(byEmail?.rule?.trigger?.minCartAmountCents || 0)

  if (byEmail && reachesMinimum) return byEmail

  return (
    delivery && {
      ...delivery,
      policy: { ...delivery.policy, allowed: false, reason: blocker },
    }
  )
}

// Motivos que se resuelven esperando: antes cancelaban el recordatorio para siempre.
const getRetryDate = ({ policy, rule }) => {
  const { reason, preference } = policy

  if (reason === 'contact_too_recent' && preference?.lastContactAt) {
    const hours = Number(rule?.trigger?.minHoursBetweenContacts || 6)
    return new Date(preference.lastContactAt.getTime() + hours * 36e5)
  }

  if (reason === 'daily_contact_limit_reached') {
    const since = preference?.contactCountResetAt || preference?.updatedAt || new Date()
    return new Date(since.getTime() + 24 * 36e5)
  }

  return null
}

const EMAIL_RETRY_MS = 15 * 60 * 1000

export const processDueCartRecoveries = async ({ limit = 25 } = {}) => {
  const cleanLimit = Math.min(Math.max(Number(limit || 25), 1), 100)
  const results = []

  await Promise.all([markExpiredProcessingAsFailed(), markExpiredScheduledRecoveries()])

  for (let index = 0; index < cleanLimit; index += 1) {
    const claimed = await claimNextRecovery()
    if (!claimed) break

    const { recovery, lockToken } = claimed
    const tenantId = recovery.tenantId
    const lockParams = { recovery, lockToken }

    // Vuelve a la cola sin gastar un intento: no se llegó a mandar nada.
    const reschedule = async (scheduledAt, reason) => {
      await finishRecovery({
        ...lockParams,
        status: 'scheduled',
        set: {
          scheduledAt,
          attempts: Math.max(Number(recovery.attempts || 1) - 1, 0),
        },
      })
      results.push({ recoveryId: recovery._id, status: 'rescheduled', scheduledAt, reason })
    }

    // Para saber si un correo que falló se puede volver a intentar.
    let emailToRetry = null

    try {
      if (!tenantId) {
        await failRecovery(lockParams, 'missing_tenant_id')
        continue
      }

      // El agente ya no se filtra por WhatsApp habilitado: antes, un comercio
      // sin WhatsApp cancelaba todas sus recuperaciones aunque tuviera el
      // correo del comprador.
      const [tenant, agent] = await Promise.all([
        Tenant.findById(tenantId).lean(),
        AiAgent.findOne({ tenantId, enabled: true })
          .select('+channels.whatsapp.accessToken')
          .setOptions({ tenantId }),
      ])

      if (!tenant || !agent) {
        await cancelRecovery(lockParams, 'tenant_agent_or_rule_disabled')
        results.push({ recoveryId: recovery._id, status: 'cancelled' })
        continue
      }

      // Un comercio suspendido (no-activo) no debería gastar presupuesto de
      // IA ni enviar mensajes de recuperación. Cancelar la recuperación sin
      // reintento. Ver auditoría de seguridad de Bloques 1-3.
      if (tenant.status !== 'active') {
        await cancelRecovery(lockParams, 'tenant_not_active')
        results.push({ recoveryId: recovery._id, status: 'cancelled', reason: 'tenant_not_active' })
        continue
      }

      // El correo invitaría a comprar en una tienda que no puede vender.
      if (isStorePaused(tenant)) {
        await cancelRecovery(lockParams, 'store_paused')
        results.push({ recoveryId: recovery._id, status: 'cancelled', reason: 'store_paused' })
        continue
      }

      const staleReason = await getStaleCartReason({ recovery, tenantId })

      if (staleReason) {
        await cancelRecovery(lockParams, staleReason)
        results.push({ recoveryId: recovery._id, status: 'cancelled', reason: staleReason })
        continue
      }

      const preferredChannel = resolveRecoveryChannel({ recovery, agent })

      if (!preferredChannel) {
        await cancelRecovery(lockParams, 'missing_customer_contact')
        results.push({
          recoveryId: recovery._id,
          status: 'cancelled',
          reason: 'missing_customer_contact',
        })
        continue
      }

      const delivery = await resolveDelivery({ recovery, tenantId, channel: preferredChannel })

      if (!delivery) {
        await cancelRecovery(lockParams, 'tenant_agent_or_rule_disabled')
        results.push({ recoveryId: recovery._id, status: 'cancelled' })
        continue
      }

      const { channel, rule, destination, policy } = delivery

      if (!canSendByBusinessHours({ rule, tenant })) {
        await reschedule(getNextBusinessHour({ rule, tenant }), 'outside_business_hours')
        continue
      }

      if (recovery.attempts > Number(rule?.trigger?.maxAttempts || 2)) {
        await finishRecovery({ ...lockParams, status: 'expired' })
        results.push({ recoveryId: recovery._id, status: 'expired' })
        continue
      }

      if (!policy.allowed) {
        const retryAt = getRetryDate({ policy, rule })

        if (retryAt) {
          await reschedule(retryAt, policy.reason)
          continue
        }

        await cancelRecovery(lockParams, policy.reason)
        results.push({
          recoveryId: recovery._id,
          status: 'cancelled',
          reason: policy.reason,
        })
        continue
      }

      const phoneNumberId = clean(agent?.channels?.whatsapp?.phoneNumberId)
      const accessToken = clean(agent?.channels?.whatsapp?.accessToken)

      if (channel === 'whatsapp' && (!phoneNumberId || !accessToken)) {
        await failRecovery(lockParams, 'missing_whatsapp_credentials')
        results.push({
          recoveryId: recovery._id,
          status: 'failed',
          error: 'missing_whatsapp_credentials',
        })
        continue
      }

      const values = buildTemplateValues(recovery, tenant)

      if (!values.checkoutUrl) {
        await cancelRecovery(lockParams, 'missing_checkout_url')
        results.push({
          recoveryId: recovery._id,
          status: 'cancelled',
          reason: 'missing_checkout_url',
        })
        continue
      }

      // El correo de marketing tiene un tope por mes (emailService). Con el tope
      // usado no se gasta IA en armar un mensaje que no va a salir.
      if (channel === 'email' && (await isMarketingEmailCapReached(tenant))) {
        await cancelRecovery(lockParams, 'marketing_email_cap_reached')
        results.push({
          recoveryId: recovery._id,
          status: 'cancelled',
          reason: 'marketing_email_cap_reached',
        })
        continue
      }

      // El cupo de correo del día es de toda la plataforma y su final se guarda para
      // las compras y las cuentas. No es un no: el recordatorio sale mañana, sin gastar
      // un intento ni la IA de armarlo hoy.
      if (channel === 'email' && (await isMarketingEmailHeldToday())) {
        await reschedule(getNextEmailDayStart(), 'email_daily_quota_reserved')
        continue
      }

      // La ventana de 24h es una regla de WhatsApp: fuera de ella Meta solo
      // acepta plantillas aprobadas. Al correo no lo condiciona nada de eso.
      const withinCustomerWindow =
        channel === 'whatsapp' && isWithinWhatsappCustomerWindow(policy.preference)

      // Solo email y WhatsApp-texto-libre pueden llevar contenido generado
      // por IA — la ruta de plantilla (abajo) exige texto pre-aprobado por
      // Meta con parámetros fijos, no admite texto libre sin importar qué
      // tan bien escrito esté.
      const canPersonalize =
        rule?.useAiPersonalization && (channel === 'email' || withinCustomerWindow)
      const personalizedMessage = canPersonalize
        ? await tryPersonalizeMessage({ tenantId, values })
        : null
      const aiPersonalized = Boolean(personalizedMessage)
      const messageBody = personalizedMessage || replaceTemplateVars(rule.messageTemplate, values)

      if (channel === 'email') {
        emailToRetry = { rule }
        await sendCartRecoveryEmail({
          to: destination,
          // El tenant crudo ya trae name y settings.store.contactEmail, que es
          // de donde el servicio de correo saca el remitente y el reply-to.
          tenantConfig: tenant,
          values,
          body: messageBody,
          optOutUrl: buildEmailOptOutUrl({
            recoveryId: recovery._id,
            checkoutUrl: values.checkoutUrl,
          }),
        })
        emailToRetry = null
      } else if (withinCustomerWindow) {
        await sendWhatsappTextMessage({
          phoneNumberId,
          accessToken,
          to: destination,
          text: messageBody,
        })
      } else {
        const templateName = clean(rule?.whatsappTemplate?.name)
        if (!rule?.whatsappTemplate?.enabled || !templateName) {
          await cancelRecovery(lockParams, 'whatsapp_template_required')
          results.push({
            recoveryId: recovery._id,
            status: 'cancelled',
            reason: 'whatsapp_template_required',
          })
          continue
        }

        await sendWhatsappTemplateMessage({
          phoneNumberId,
          accessToken,
          to: destination,
          templateName,
          languageCode: rule.whatsappTemplate.languageCode || 'es_AR',
          bodyParameters: [
            values.customerName,
            values.productName,
            values.cartTotal,
            values.checkoutUrl,
          ],
        })
      }

      const sentAt = new Date()
      await finishRecovery({
        ...lockParams,
        status: 'sent',
        set: {
          sentAt,
          // Por dónde salió de verdad, que puede no ser por donde se programó.
          channel,
          'metadata.ruleId': rule._id,
          lastMessage: messageBody,
          'metadata.lastSentBy': 'ai_cart_recovery_worker',
          'metadata.sentAsTemplate': channel === 'whatsapp' && !withinCustomerWindow,
          'metadata.aiPersonalized': aiPersonalized,
        },
      })

      await Promise.all([
        AiCampaignRule.updateOne(
          { _id: rule._id, tenantId },
          { $inc: { 'stats.sent': 1 } },
        ).setOptions({ tenantId }),
        AiAgent.updateOne(
          { _id: agent._id, tenantId },
          { $inc: { 'stats.cartRecoveriesSent': 1 } },
        ).setOptions({ tenantId }),
        registerCustomerContact({
          tenantId,
          channel,
          destination,
        }),
      ])

      results.push({ recoveryId: recovery._id, status: 'sent' })
    } catch (error) {
      // Otro envío llenó el cupo del día entre la pregunta de arriba y este.
      if (error?.code === EMAIL_DAILY_QUOTA_RESERVED) {
        await reschedule(getNextEmailDayStart(), 'email_daily_quota_reserved').catch(() => null)
        continue
      }

      if (error?.code === MARKETING_EMAIL_CAP_REACHED) {
        await cancelRecovery(lockParams, 'marketing_email_cap_reached').catch(() => null)
        results.push({
          recoveryId: recovery._id,
          status: 'cancelled',
          reason: 'marketing_email_cap_reached',
        })
        continue
      }

      // Solo el correo, y solo si el proveedor dijo que no lo tomó por algo pasajero.
      // Un WhatsApp que falla puede haber llegado igual: reintentarlo lo duplica.
      const canRetry =
        emailToRetry &&
        error?.code &&
        esReintentable(error.code) &&
        recovery.attempts < Number(emailToRetry.rule?.trigger?.maxAttempts || 2)

      if (canRetry) {
        const scheduledAt = new Date(Date.now() + EMAIL_RETRY_MS)
        await finishRecovery({
          ...lockParams,
          status: 'scheduled',
          set: { scheduledAt, 'metadata.lastError': clean(error.message) },
        }).catch(() => null)
        results.push({
          recoveryId: recovery._id,
          status: 'rescheduled',
          scheduledAt,
          reason: 'email_provider_error',
        })
        continue
      }

      await failRecovery(lockParams, error).catch(() => null)
      results.push({
        recoveryId: recovery._id,
        status: 'failed',
        error: clean(error?.message || error),
      })
    }
  }

  return results
}
