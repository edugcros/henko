import Coupon from '../models/couponModel.js'
import CouponUsage from '../models/CouponUsageModel.js'
import CouponUserUsageCounter from '../models/couponUserUsageCounterModel.js'
import logger from '../../config/logger.js'

const sanitizeString = (value, fallback = '') => {
  if (typeof value !== 'string') return fallback
  const clean = value.trim()
  return clean || fallback
}

const mapToObject = value => {
  if (!value) return {}
  if (value instanceof Map) return Object.fromEntries(value)
  if (typeof value === 'object' && !Array.isArray(value)) return value
  return {}
}

const serializeLineForCouponUsage = line => ({
  product: line.product,
  titleSnapshot: line.titleSnapshot,
  variantId: line.variantId,
  variantKey: line.variantKey,
  selectedAttributes: mapToObject(line.selectedAttributes),
  originalPriceCents: line.originalPriceCents,
  discountedPriceCents: line.priceCents,
  quantity: line.count,
})

export const findUsableCouponById = async ({ couponId, tenantId, session = null }) => {
  const now = new Date()

  return Coupon.findOne({
    _id: couponId,
    tenantId,
    isDeleted: false,
    isActive: true,
    startDate: { $lte: now },
    endDate: { $gte: now },
    $or: [
      { usageLimit: null },
      { usageLimit: { $exists: false } },
      { $expr: { $lt: ['$usageCount', '$usageLimit'] } },
    ],
  })
    .setOptions({ tenantId })
    .session(session)
}

export const findUsableCouponByCode = async ({ code, tenantId, session = null }) => {
  const cleanCode = sanitizeString(code).toUpperCase()
  if (!cleanCode) return null

  const now = new Date()

  return Coupon.findOne({
    code: cleanCode,
    tenantId,
    isDeleted: false,
    isActive: true,
    startDate: { $lte: now },
    endDate: { $gte: now },
    $or: [
      { usageLimit: null },
      { usageLimit: { $exists: false } },
      { $expr: { $lt: ['$usageCount', '$usageLimit'] } },
    ],
  })
    .setOptions({ tenantId })
    .session(session)
}

export const ensureCouponUsageAllowedForUser = async ({
  coupon,
  userId,
  tenantId,
  session = null,
}) => {
  if (!coupon) return

  const userUsageCount = await CouponUsage.countDocuments({
    tenantId,
    coupon: coupon._id,
    user: userId,
    releasedAt: null,
  })
    .setOptions({ tenantId })
    .session(session)

  if (
    coupon.usageLimitPerUser !== null &&
    coupon.usageLimitPerUser !== undefined &&
    userUsageCount >= coupon.usageLimitPerUser
  ) {
    throw new Error('Ya alcanzaste el límite de uso de este cupón')
  }
}

export const evaluateCouponDiscount = ({ coupon, lineContexts, subtotalCents, money }) => {
  if (!coupon) {
    return {
      applicableLines: [],
      applicableSubtotalCents: 0,
      discountCents: 0,
    }
  }

  const applicableLines = lineContexts.filter(({ product }) => {
    if (typeof coupon.appliesToProduct === 'function') {
      return coupon.appliesToProduct(product)
    }

    const applicableProducts = coupon.applicableProducts || []

    if (!Array.isArray(applicableProducts) || applicableProducts.length === 0) {
      return true
    }

    return applicableProducts.some(productId => {
      return String(productId) === String(product._id)
    })
  })

  if (!applicableLines.length) {
    throw new Error('El cupón ya no aplica a ningún producto del carrito')
  }

  const applicableSubtotalCents = applicableLines.reduce((total, { line }) => {
    return total + Number(line.subtotalCents || 0)
  }, 0)

  let discountCents

  if (typeof coupon.calculateDiscountCents === 'function') {
    discountCents = coupon.calculateDiscountCents(applicableSubtotalCents)
  } else if (coupon.discountType === 'percentage') {
    discountCents = Math.round(applicableSubtotalCents * (Number(coupon.discountValue || 0) / 100))
  } else {
    discountCents = money.fromDecimal(coupon.discountValue || 0)
  }

  if (coupon.maxDiscountAmount) {
    discountCents = Math.min(discountCents, money.fromDecimal(coupon.maxDiscountAmount))
  }

  if (discountCents <= 0) {
    throw new Error('El cupón ya no genera descuento para esta compra')
  }

  return {
    applicableLines,
    applicableSubtotalCents,
    discountCents: Math.min(discountCents, subtotalCents),
  }
}

export const consumeCouponAtomic = async ({ coupon, tenantId, session = null }) => {
  const now = new Date()

  const consumed = await Coupon.findOneAndUpdate(
    {
      _id: coupon._id,
      tenantId,
      isDeleted: false,
      isActive: true,
      startDate: { $lte: now },
      endDate: { $gte: now },
      $or: [
        { usageLimit: null },
        { usageLimit: { $exists: false } },
        { $expr: { $lt: ['$usageCount', '$usageLimit'] } },
      ],
    },
    {
      $inc: { usageCount: 1 },
    },
    {
      returnDocument: 'after',
      runValidators: true,
      session,
    },
  ).setOptions({ tenantId })

  if (!consumed) {
    throw new Error('Cupón inválido, vencido o límite de uso alcanzado')
  }

  return consumed
}

/**
 * Contraparte atómica de ensureCouponUsageAllowedForUser (que solo hace un
 * chequeo de lectura, útil para feedback rápido pero no atómico). Esta
 * función es el gate real: incrementa un contador por (tenant, cupón,
 * usuario) con la misma condición-en-el-filtro que ya usa consumeCouponAtomic
 * para el límite global, así que dos requests concurrentes del mismo usuario
 * no pueden pasar ambas aunque ambas hayan pasado el chequeo de lectura
 * previo. Sin límite por usuario (null/undefined), no hace nada.
 */
export const consumeCouponForUserAtomic = async ({ coupon, userId, tenantId, session = null }) => {
  const limit = coupon?.usageLimitPerUser

  if (limit === null || limit === undefined) return

  const filter = { tenantId, coupon: coupon._id, user: userId }

  const updated = await CouponUserUsageCounter.findOneAndUpdate(
    { ...filter, count: { $lt: limit } },
    { $inc: { count: 1 } },
    { session },
  ).setOptions({ tenantId })

  if (updated) return

  // El contador puede no existir todavía (primer uso de este usuario para
  // este cupón) — se crea con upsert; si dos requests concurrentes lo crean
  // a la vez, el índice único deja pasar solo una, la otra recibe E11000 y
  // reintenta el incremento condicional de arriba sobre el doc ya creado.
  try {
    await CouponUserUsageCounter.create([{ ...filter, count: 1 }], { session })
    return
  } catch (error) {
    if (error?.code !== 11000) throw error
  }

  const retried = await CouponUserUsageCounter.findOneAndUpdate(
    { ...filter, count: { $lt: limit } },
    { $inc: { count: 1 } },
    { session },
  ).setOptions({ tenantId })

  if (retried) return

  throw new Error('Ya alcanzaste el límite de uso de este cupón')
}

export const createCouponUsageRecord = async ({
  coupon,
  order,
  lines,
  userId,
  tenantId,
  subtotalCents,
  discountCents,
  finalCents,
  currency,
  req,
  session = null,
}) => {
  if (!coupon) return null

  const [usage] = await CouponUsage.create(
    [
      {
        tenantId,
        coupon: coupon._id,
        couponCodeSnapshot: coupon.code,
        discountTypeSnapshot: coupon.discountType,
        discountValueSnapshot: coupon.discountValue,
        user: userId,
        order: order._id,
        products: lines.map(serializeLineForCouponUsage),
        originalAmountCents: subtotalCents,
        discountAmountCents: discountCents,
        finalAmountCents: finalCents,
        currency,
        ipAddress: req?.clientContext?.ip || req?.ip || null,
        userAgent: req?.clientContext?.userAgent || req?.headers?.['user-agent'] || null,
      },
    ],
    { session },
  )

  return usage
}

/**
 * Consume el cupón de una orden pagada con Mercado Pago recién al momento en
 * que el pago queda aprobado (no al crear la orden), para no agotar cupones
 * con pagos rechazados/abandonados.
 *
 * Idempotente ante reintentos/webhooks duplicados: primero intenta crear el
 * `CouponUsage` (protegido por el índice único `{tenantId, order}`) y solo si
 * eso tiene éxito incrementa `usageCount` — así una segunda ejecución para la
 * misma orden nunca incrementa el contador dos veces, aunque corra en
 * paralelo bajo un lock distinto (processPayment/webhook/reconciliación usan
 * llaves de lock independientes entre sí).
 *
 * Si el cupón ya no es válido al momento de la aprobación (por ejemplo, se
 * agotó/expiró mientras el pago estaba pending), no revierte ni rechaza el
 * pago: el cobro ya fue aprobado por Mercado Pago y el monto cobrado ya
 * refleja el descuento acordado al crear la orden. Solo se loguea como error
 * para seguimiento manual — el peor caso es un cupón sub-contado, no una
 * reutilización indebida.
 */
export const consumeOrderCouponIfNeeded = async ({ order, tenantId, userId, req }) => {
  const couponId = order.coupon?.couponId

  if (!couponId || order.couponConsumedAt) return null

  const couponDoc = await Coupon.findOne({ _id: couponId, tenantId }).setOptions({
    tenantId,
  })

  if (!couponDoc) {
    logger.warn('⚠️ Cupón de la orden ya no existe al confirmar el pago de Mercado Pago', {
      orderId: order._id?.toString?.(),
      couponId: String(couponId),
      tenantId: String(tenantId),
    })

    order.couponConsumedAt = new Date()
    return null
  }

  try {
    await createCouponUsageRecord({
      coupon: couponDoc,
      order,
      lines: order.products,
      userId,
      tenantId,
      subtotalCents: order.paymentIntent?.originalAmountCents || 0,
      discountCents: order.paymentIntent?.discountAmountCents || 0,
      finalCents: order.paymentIntent?.amountCents || 0,
      currency: order.paymentIntent?.currency,
      req,
    })
  } catch (usageError) {
    if (usageError?.code === 11000) {
      logger.info('Cupón ya registrado como usado para esta orden, se omite doble consumo', {
        orderId: order._id?.toString?.(),
        couponId: String(couponId),
      })

      order.couponConsumedAt = new Date()
      return null
    }

    throw usageError
  }

  try {
    await consumeCouponForUserAtomic({ coupon: couponDoc, userId, tenantId })
  } catch (limitError) {
    logger.error(
      '❌ No se pudo incrementar el contador por-usuario del cupón al aprobar el pago (el pago ya fue cobrado, no se revierte)',
      {
        orderId: order._id?.toString?.(),
        couponId: String(couponId),
        message: limitError?.message,
      },
    )
  }

  try {
    await consumeCouponAtomic({ coupon: couponDoc, tenantId })
  } catch (limitError) {
    logger.error(
      '❌ No se pudo incrementar el contador de uso del cupón al aprobar el pago (el pago ya fue cobrado, no se revierte)',
      {
        orderId: order._id?.toString?.(),
        couponId: String(couponId),
        message: limitError?.message,
      },
    )
  }

  order.couponConsumedAt = new Date()
  return couponDoc
}

/**
 * Devuelve el uso del cupón de una orden reembolsada o contracargada.
 *
 * El comprador no se quedó con el descuento, pero el uso seguía contando: perdía su
 * único uso permitido, y un cupón con cupo se agotaba con ventas que no existieron.
 *
 * Solo hay algo que devolver si el pago se aprobó: recién ahí se consume, ver
 * consumeOrderCouponIfNeeded. Por eso se decide con el CouponUsage de la orden y no
 * con `couponConsumedAt`, que se escribe después de los contadores.
 *
 * El reembolso llega por el panel, por el webhook y por la consulta de estado, a
 * veces los tres. El que marca `releasedAt` es el único que sigue.
 *
 * Con sesión, un error aborta la transacción y deshace todo. Sin ella, el reembolso
 * ya ocurrió en el proveedor y un cupón no puede frenarlo: si no se pudo descontar,
 * se suelta la marca para que el próximo aviso lo reintente. El contador por usuario
 * va después y no se reintenta, porque repetir descontaría dos veces el total.
 */
export const releaseOrderCouponIfNeeded = async ({ order, tenantId, session = null }) => {
  if (!order?.coupon?.couponId) return null

  const usage = await CouponUsage.findOneAndUpdate(
    { tenantId, order: order._id, releasedAt: null },
    { $set: { releasedAt: new Date() } },
    { returnDocument: 'after', session },
  ).setOptions({ tenantId })

  if (!usage) return null

  const contexto = { orderId: String(order._id), couponId: String(usage.coupon) }

  try {
    await Coupon.updateOne(
      { _id: usage.coupon, tenantId, usageCount: { $gt: 0 } },
      { $inc: { usageCount: -1 } },
      { session },
    ).setOptions({ tenantId })
  } catch (error) {
    if (session) throw error

    logger.error('❌ No se pudo devolver el uso del cupón', {
      ...contexto,
      message: error?.message,
    })

    await CouponUsage.updateOne({ _id: usage._id }, { $set: { releasedAt: null } })
      .setOptions({ tenantId })
      .catch(() => {})

    return null
  }

  try {
    await CouponUserUsageCounter.updateOne(
      { tenantId, coupon: usage.coupon, user: usage.user, count: { $gt: 0 } },
      { $inc: { count: -1 } },
      { session },
    ).setOptions({ tenantId })
  } catch (error) {
    if (session) throw error

    logger.error('❌ No se pudo devolver el uso del cupón al comprador', {
      ...contexto,
      message: error?.message,
    })
  }

  return usage
}
