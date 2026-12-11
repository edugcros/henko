// 📁 src/services/aiAgent/aiCartRecoveryService.js
import mongoose from 'mongoose'
import AiAgent from '../../models/aiAgentModel.js'
import AiCartRecovery from '../../models/aiCartRecoveryModel.js'
import AiCampaignRule from '../../models/aiCampaignRuleModel.js'
import User from '../../models/userModel.js'
import Product from '../../models/productModel.js'
import UserMetricEvent from '../../models/userMetricEventModel.js'
import logger from '../../../config/logger.js'

const clean = value => String(value || '').trim()

const toCents = value => {
  const number = Number(value || 0)
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 100) : 0
}

const toSafePositiveNumber = (value, fallback = 0) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

const normalizeProductId = value => {
  const cleanValue = clean(value?._id || value?.id || value)
  return cleanValue || null
}

const addMinutes = (date, minutes) => {
  return new Date(date.getTime() + Number(minutes || 0) * 60 * 1000)
}

// Cuánto se espera para volver a escribirle por el mismo carrito. Hay un carrito por
// comprador, que se vacía y se llena: sin plazo, el primer recordatorio lo dejaba
// marcado para siempre.
const RECOVERY_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000

/** Identifica este estado del carrito: si el comprador lo cambia, es otro abandono. */
export const buildCartDedupeKey = cart =>
  `${String(cart._id)}:${new Date(cart.updatedAt || cart.createdAt || 0).getTime()}`

/** Recuperaciones que impiden crear otra para el mismo carrito. */
export const buildBlockingRecoveryFilter = () => ({
  $or: [
    { status: { $in: ['pending', 'scheduled', 'processing'] } },
    {
      status: { $in: ['sent', 'responded', 'converted'] },
      sentAt: { $gte: new Date(Date.now() - RECOVERY_COOLDOWN_MS) },
    },
  ],
})

const getUserPhone = user => {
  return clean(
    user?.mobile ||
      user?.phone ||
      user?.telefono ||
      user?.profile?.mobile ||
      user?.profile?.phone ||
      '',
  )
}

const getUserName = user => {
  const explicit = clean(user?.name || user?.fullName)
  if (explicit) return explicit

  return clean(
    `${user?.firstname || user?.firstName || ''} ${user?.lastname || user?.lastName || ''}`,
  )
}

const resolveTenantDomain = tenant => {
  const domains = Array.isArray(tenant?.domains) ? tenant.domains : []

  const primary = domains.find(domain => domain?.status === 'active' && domain?.isPrimary)
  const firstActive = domains.find(domain => domain?.status === 'active')
  const selected = primary || firstActive

  return clean(selected?.hostname || selected?.normalizedHostname || '')
}

const buildCheckoutUrl = ({ tenant, recoveryId }) => {
  const domain = resolveTenantDomain(tenant)
  const explicitBaseUrl =
    process.env.PUBLIC_STOREFRONT_URL || process.env.FRONTEND_URL || process.env.WEBSITE_URL || ''

  if (explicitBaseUrl && explicitBaseUrl.includes('{domain}') && domain) {
    const resolved = explicitBaseUrl.replaceAll('{domain}', domain)
    return `${resolved.replace(/\/+$/, '')}/checkout?recovery=${recoveryId}`
  }

  if (domain) {
    const protocol = domain.includes('localhost') || domain.includes('.local') ? 'http' : 'https'
    return `${protocol}://${domain.replace(/\/+$/, '')}/checkout?recovery=${recoveryId}`
  }

  if (explicitBaseUrl && process.env.AI_ALLOW_GLOBAL_STOREFRONT_URL === 'true') {
    return `${explicitBaseUrl.replace(/\/+$/, '')}/checkout?recovery=${recoveryId}`
  }

  return ''
}

const getImageUrl = ({ cartItem, product }) => {
  if (clean(cartItem?.image)) return clean(cartItem.image)

  const selectedVariantImage = cartItem?.selectedVariant?.image
  if (typeof selectedVariantImage === 'string' && clean(selectedVariantImage)) {
    return clean(selectedVariantImage)
  }

  if (clean(selectedVariantImage?.url)) return clean(selectedVariantImage.url)

  const firstImage = product?.images?.[0]
  if (typeof firstImage === 'string') return clean(firstImage)

  return clean(firstImage?.url || '')
}

const getVariantSnapshot = item => {
  return {
    cartKey: item?.cartKey || null,
    variantId: item?.variantId || item?.selectedVariant?.id || null,
    variantSku: item?.variantSku || item?.variantSKU || item?.selectedVariant?.sku || null,
    selectedAttributes:
      item?.selectedAttributes ||
      item?.variantAttributes ||
      item?.selectedVariant?.attributes ||
      {},
    selectedVariant: item?.selectedVariant || null,
    colorId: item?.colorId || null,
    size: item?.size || null,
    gender: item?.gender || null,
  }
}

/**
 * Si se puede recuperar con este agente y estas reglas, ya leídos. Aparte de
 * getCartRecoveryReadiness para que el detector resuelva todos los comercios con
 * dos consultas en vez de dos por comercio.
 */
export const evaluateCartRecoveryReadiness = ({ agent, rules } = {}) => {
  const agentEnabled = Boolean(agent?.enabled)
  const whatsappEnabled = Boolean(agent?.channels?.whatsapp?.enabled)
  const activeRules = Array.isArray(rules) ? rules : []
  const hasActiveRule = activeRules.length > 0
  const hasWhatsappRule = activeRules.some(rule => rule.channel === 'whatsapp')
  const hasEmailRule = activeRules.some(rule => rule.channel === 'email')

  // Con una regla de correo activa alcanza: el correo no depende del canal de
  // WhatsApp ni de que el comprador haya dejado el teléfono.
  const usableChannel = hasEmailRule
    ? 'email'
    : hasWhatsappRule && whatsappEnabled
      ? 'whatsapp'
      : null

  const reason = !agent
    ? 'agent_missing'
    : !agentEnabled
      ? 'agent_disabled'
      : !hasActiveRule
        ? 'no_active_abandoned_cart_rule'
        : usableChannel === null
          ? 'whatsapp_channel_disabled'
          : null

  return {
    ready: reason === null,
    reason,
    usableChannel,
    agentEnabled,
    whatsappEnabled,
    hasActiveRule,
    hasWhatsappRule,
    hasEmailRule,
  }
}

/**
 * ¿Este comercio puede recuperar carritos ahora mismo?
 *
 * La recuperación necesita tres cosas prendidas a la vez —el agente, su canal
 * de WhatsApp y una regla de campaña activa del tipo correcto— y hasta acá,
 * cuando faltaba una, createCartRecoveryFromCart devolvía `null` y el detector
 * seguía de largo. El worker corre cada 60 segundos: sin fila, sin log y sin
 * aviso en el panel, la función quedaba indistinguible de una rota.
 *
 * Comprobado en producción: la regla estaba creada y activa, el carrito
 * abandonado esperaba con su usuario y su teléfono, y no pasaba nada. El único
 * bloqueo era el canal de WhatsApp del agente, apagado.
 *
 * Devuelve el motivo para que lo use quien lo necesite: el detector lo registra
 * en su resultado y la pantalla de reglas lo muestra al lado de la regla que no
 * se va a ejecutar.
 */
export const getCartRecoveryReadiness = async ({ tenantId } = {}) => {
  if (!tenantId) {
    return {
      ready: false,
      reason: 'tenant_missing',
      agentEnabled: false,
      whatsappEnabled: false,
      hasActiveRule: false,
    }
  }

  const [agent, rules] = await Promise.all([
    AiAgent.findOne({ tenantId })
      .select('enabled channels.whatsapp.enabled')
      .setOptions({ tenantId })
      .lean(),

    AiCampaignRule.find({ tenantId, type: 'abandoned_cart', enabled: true })
      .select('channel')
      .setOptions({ tenantId })
      .lean(),
  ])

  return evaluateCartRecoveryReadiness({ agent, rules })
}

export const createCartRecoveryFromCart = async ({
  tenantId,
  tenant = null,
  cart,
  userId = null,
}) => {
  const cartItems = Array.isArray(cart?.products) ? cart.products : []

  if (!tenantId || !cart?._id || cartItems.length === 0) {
    return null
  }

  const [agent, rules, user] = await Promise.all([
    AiAgent.findOne({ tenantId, enabled: true }).setOptions({ tenantId }).lean(),

    // TODAS las reglas activas, no solo las de WhatsApp.
    //
    // Antes esta búsqueda pedía `channel: 'whatsapp'` fijo, y con eso alcanzaba
    // para que la recuperación por correo —que está entera del otro lado: el
    // worker sabe mandarla, el servicio de email existe y hasta personaliza
    // mejor, porque el correo no tiene la ventana de 24 h— no se alcanzara
    // nunca. Un comercio sin WhatsApp no recuperaba ni un carrito aunque el
    // comprador hubiera dejado su email en el checkout.
    AiCampaignRule.find({ tenantId, type: 'abandoned_cart', enabled: true })
      .setOptions({ tenantId })
      .lean(),

    userId ? User.findOne({ _id: userId, tenantId }).setOptions({ tenantId }).lean() : null,
  ])

  if (!agent || !user || user.isBlocked) {
    return null
  }

  const phone = getUserPhone(user)
  const email = clean(user.email).toLowerCase()

  // WhatsApp primero cuando se puede: convierte más. El correo entra cuando
  // WhatsApp no está disponible, no como reemplazo.
  const deliverable = {
    whatsapp: Boolean(agent?.channels?.whatsapp?.enabled && phone),
    email: Boolean(email),
  }

  const rule =
    (Array.isArray(rules) ? rules : []).find(
      item => item.channel === 'whatsapp' && deliverable.whatsapp,
    ) ||
    (Array.isArray(rules) ? rules : []).find(
      item => item.channel === 'email' && deliverable.email,
    ) ||
    null

  if (!rule) {
    return null
  }

  const channel = rule.channel === 'email' ? 'email' : 'whatsapp'

  const existing = await AiCartRecovery.findOne({
    tenantId,
    cartId: cart._id,
    ...buildBlockingRecoveryFilter(),
  }).setOptions({ tenantId })

  if (existing) {
    return existing
  }

  const productIds = [
    ...new Set(
      cartItems.map(item => normalizeProductId(item?.productId || item?.product)).filter(Boolean),
    ),
  ]

  const products = await Product.find({
    _id: { $in: productIds },
    tenantId,
    isDeleted: { $ne: true },
  })
    .setOptions({ tenantId })
    .select(
      'title slug images price compareAtPrice currency stock hasVariants variants status visibility',
    )
    .lean()

  const productMap = new Map(products.map(product => [String(product._id), product]))

  const snapshotItems = cartItems
    .map(item => {
      const productId = normalizeProductId(item?.productId || item?.product)
      if (!productId) return null

      const product = productMap.get(String(productId))
      const price = Number(item?.price ?? item?.selectedVariant?.price ?? product?.price ?? 0)
      const quantity = Math.max(toSafePositiveNumber(item?.quantity || item?.count, 1), 1)
      const title = clean(item?.title || product?.title || 'Producto')
      const slug = clean(product?.slug)

      return {
        productId: String(productId),
        title,
        quantity,
        priceCents: toCents(price),
        image: getImageUrl({ cartItem: item, product }),
        url: slug ? `/product/${slug}` : `/product/${productId}`,
        variant: getVariantSnapshot(item),
      }
    })
    .filter(Boolean)

  if (snapshotItems.length === 0) {
    return null
  }

  const subtotalCents =
    toCents(cart.totalAfterDiscount || cart.cartTotal) ||
    snapshotItems.reduce((total, item) => total + item.priceCents * item.quantity, 0)

  if (subtotalCents < toSafePositiveNumber(rule.trigger?.minCartAmountCents, 0)) {
    return null
  }

  const dedupeKey = buildCartDedupeKey(cart)

  // La espera se cuenta desde que se abandonó el carrito, que es lo que dice la
  // pantalla de reglas, y no desde que el detector lo encontró: sumaba las dos.
  const now = new Date()
  const abandonedAt = new Date(cart.updatedAt || cart.createdAt || now)
  const dueAt = addMinutes(abandonedAt, rule.trigger?.delayMinutes || 30)
  const scheduledAt = dueAt > now ? dueAt : now

  const recoveryId = new mongoose.Types.ObjectId()
  const checkoutUrl = buildCheckoutUrl({
    tenant,
    recoveryId,
  })

  return AiCartRecovery.findOneAndUpdate(
    { tenantId, dedupeKey },
    {
      $setOnInsert: {
        _id: recoveryId,
        tenantId,
        dedupeKey,
        userId,
        cartId: cart._id,
        channel,
        customer: {
          name: getUserName(user),
          phone,
          email,
        },
        cartSnapshot: {
          items: snapshotItems,
          subtotalCents,
          currency: clean(cartItems[0]?.currency || tenant?.currency || 'ARS') || 'ARS',
          checkoutUrl,
        },
        status: 'scheduled',
        recoveryStage: 1,
        scheduledAt,
        // Desde la salida prevista: una regla con varios días de espera vencía antes
        // de llegar a mandar.
        expiresAt: addMinutes(
          scheduledAt,
          toSafePositiveNumber(process.env.AI_CART_RECOVERY_EXPIRE_MINUTES, 60 * 24 * 7),
        ),
        attempts: 0,
        metadata: {
          ruleId: rule._id,
          source: 'cart_abandoned_detector',
          cartUpdatedAt: cart.updatedAt || null,
        },
      },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).setOptions({ tenantId })
}

/**
 * Si esta compra fue precedida por un mensaje de recuperación de carrito
 * todavía vigente para este cliente, lo marca convertido. Activa el
 * dashboard que ya existe (aiAgentAdminCtrl.js::getAiAgentMetrics) sin
 * tocarlo — ese ya suma cartSnapshot.subtotalCents de todo lo que esté en
 * status:'converted'. Nunca tira: un fallo acá no debe romper la
 * confirmación del pago.
 *
 * Sin cartId en Order (el Cart se borra al aprobarse el pago), la unión es
 * por tenantId + userId, tomando el AiCartRecovery más reciente en sent o
 * responded cuyo expiresAt todavía no venció al momento del pago. Es una
 * aproximación por cliente, no por carrito — si el mismo cliente compra dos
 * veces antes de que expire un intento de recuperación, la segunda compra
 * no tiene forma de distinguirse de la primera.
 */
export const markCartRecoveryConverted = async ({ order, tenantId }) => {
  if (!order?.orderby) return { converted: false, reason: 'no_user' }

  try {
    // findOneAndUpdate con el status en el filtro (no un findOne + save
    // separado) para que sea atómico a nivel de documento: si
    // commitApprovedPaymentIfNeeded llega a correr dos veces para la misma
    // orden (dos ejecuciones concurrentes, cada una con su propia copia en
    // memoria), la segunda ya no encuentra el documento en 'sent'/'responded'
    // — evita marcar la misma recuperación convertida (y sus contadores)
    // dos veces.
    const recovery = await AiCartRecovery.findOneAndUpdate(
      {
        tenantId,
        userId: order.orderby,
        status: { $in: ['sent', 'responded'] },
        expiresAt: { $gte: order.paidAt || new Date() },
      },
      {
        $set: {
          status: 'converted',
          convertedAt: new Date(),
          orderId: order._id,
        },
      },
      { sort: { sentAt: -1 }, returnDocument: 'after', runValidators: true },
    ).setOptions({ tenantId })

    if (!recovery) return { converted: false, reason: 'no_match' }

    await Promise.all([
      AiCampaignRule.updateOne(
        // La regla que mandó el recordatorio: puede haber una por canal.
        recovery.metadata?.ruleId
          ? { _id: recovery.metadata.ruleId, tenantId }
          : { tenantId, type: 'abandoned_cart' },
        { $inc: { 'stats.conversions': 1 } },
      ).setOptions({ tenantId }),
      AiAgent.updateOne({ tenantId }, { $inc: { 'stats.cartRecoveriesConverted': 1 } }).setOptions({
        tenantId,
      }),
      // Misma señal que markOrderAiInfluenced deja en el mismo evento de
      // PURCHASE (mismo eventId determinístico) — permite calcular "valor
      // generado por Henkart" contando cada orden una sola vez, sin duplicar
      // lógica de agregación por canal.
      UserMetricEvent.updateOne(
        { tenantId, eventId: `commerce_purchase:${order._id}` },
        { $set: { 'metadata.cartRecovered': true } },
      ).setOptions({ tenantId }),
    ])

    return { converted: true, recoveryId: recovery._id }
  } catch (error) {
    logger.error('❌ Error marcando recuperación de carrito como convertida', {
      orderId: order?._id?.toString?.(),
      tenantId: String(tenantId),
      message: error?.message,
    })
    return { converted: false, reason: 'error', error: error?.message }
  }
}
