// 📁 src/services/platform/storePauseService.js
//
// La tienda de quien no paga queda en pausa a los 7 días del primer aviso.
//
// Antes, dejar de pagar solo cortaba la IA: la tienda seguía vendiendo para siempre con la
// prueba vencida, la suscripción cancelada o el cobro rechazado.
//
// QUÉ FRENA: las ventas nuevas (carrito, cupones, órdenes, pagos y el asistente). Quien ya
// compró sigue entrando a sus pedidos, al contacto, a los textos legales y al botón de
// arrepentimiento: son sus derechos, y no dependen de que el comercio pague. El panel
// tampoco se corta: es donde el comercio paga. Y no se borra nada.
//
// LOS 7 DÍAS CORREN DESDE EL PRIMER AVISO, no desde que venció el pago. Así nadie pierde la
// tienda sin haber tenido el plazo, tampoco quien ya estaba vencido cuando esto se publicó.
//
// LA FECHA SE GUARDA, EL ESTADO SE CALCULA. `storePause.pauseAt` dice desde cuándo; si
// todavía debe, se mira en el momento. Por eso la pausa empieza a horario aunque ningún
// trabajo corra justo entonces, y pagar reabre la tienda sin esperar a nadie.

import logger from '../../../config/logger.js'
import { env } from '../../../config/env.js'
import Tenant from '../../models/tenantModel.js'
import User from '../../models/userModel.js'
import { getLastChargeTime, isBillingExemptTenant } from '../ai/aiPlanPolicy.js'

const DIA_MS = 24 * 60 * 60 * 1000

export const STORE_PAUSE_GRACE_DAYS = 7

// Con cuánto tiempo sale el segundo aviso.
const RECORDATORIO_MS = 2 * DIA_MS

/** Los campos que necesita isStorePaused, para el .select() de quien cargue el comercio. */
export const STORE_PAUSE_FIELDS = [
  'subscriptionStatus',
  'trialEndsAt',
  'subscriptionPastDueAt',
  'storePause',
  'domains',
  'integrations.subscriptionMercadoPago.lastPaymentAmountArs',
  'integrations.subscriptionMercadoPago.lastPaymentAmountAt',
].join(' ')

/** Se apaga con STORE_PAUSE_ENABLED=false si hace falta reabrir todo rápido. */
const isEnabled = () =>
  !['false', '0', 'no', 'off'].includes(
    String(process.env.STORE_PAUSE_ENABLED || '')
      .trim()
      .toLowerCase(),
  )

const timeOf = value => new Date(value || NaN).getTime()

/** Hasta cuándo alcanza el último cobro: un mes. NaN si no hay ninguno. */
const paidUntil = tenant => {
  const hasta = new Date(getLastChargeTime(tenant))
  hasta.setUTCMonth(hasta.getUTCMonth() + 1)
  return hasta.getTime()
}

/**
 * ¿Debe? Sin una fecha que lo demuestre, una prueba no está vencida: cortarle las ventas a
 * alguien por un dato que falta es peor que esperar.
 *
 * 'active' nunca debe acá, aunque falte registrar un cobro: de eso ya avisa la auditoría de
 * suscripciones, y puede ser un aviso de Mercado Pago que no llegó.
 */
const owesPayment = (tenant, now) => {
  const status = tenant?.subscriptionStatus

  if (status === 'trialing') return timeOf(tenant.trialEndsAt) <= now

  if (['past_due', 'cancelled', 'expired'].includes(status)) {
    // La fecha puede ser futura: una suscripción pausada en Mercado Pago, o una cancelada
    // después de pausarla, conserva lo que ya pagó.
    if (tenant.subscriptionPastDueAt) return timeOf(tenant.subscriptionPastDueAt) <= now

    // Canceló estando al día: el mes que pagó es suyo.
    return !(status === 'cancelled' && paidUntil(tenant) > now)
  }

  return false
}

/** ¿La tienda está en pausa en este momento? */
export const isStorePaused = (tenant, now = Date.now()) =>
  isEnabled() &&
  timeOf(tenant?.storePause?.pauseAt) <= now &&
  owesPayment(tenant, now) &&
  !isBillingExemptTenant(tenant)

/** Lo que el panel le muestra al comercio. Null si no hay nada que avisar. */
export const getStorePauseNotice = (tenant, now = Date.now()) => {
  if (!isEnabled() || !tenant?.storePause?.pauseAt) return null
  if (!owesPayment(tenant, now) || isBillingExemptTenant(tenant)) return null

  return { pauseAt: tenant.storePause.pauseAt, paused: isStorePaused(tenant, now) }
}

/**
 * Corta una venta nueva si la tienda está en pausa. Va después de resolveTenantByDomain.
 *
 * El comercio de la request puede venir de una caché de cinco minutos. Antes de rechazar se
 * vuelve a leer: quien acaba de pagar tiene que poder vender ya.
 */
export const requireOpenStore = async (req, res, next) => {
  try {
    if (!isStorePaused(req.tenant)) return next()

    const actual = await Tenant.findById(req.tenantId).select(STORE_PAUSE_FIELDS).lean()
    if (!isStorePaused(actual)) return next()

    return res.status(403).json({
      success: false,
      code: 'STORE_PAUSED',
      message: 'Esta tienda está en pausa y por ahora no recibe pedidos.',
    })
  } catch (error) {
    return next(error)
  }
}

/** A quién se le avisa: la cuenta que administra el comercio y, si no, quien paga. */
const findRecipient = async tenant => {
  const admins = await User.find({
    tenantId: tenant._id,
    role: 'admin',
    isBlocked: { $ne: true },
  })
    .setOptions({ tenantId: tenant._id })
    .select('email')
    .sort({ createdAt: 1 })
    .lean()

  const owner = admins.find(admin => String(admin._id) === String(tenant.ownerUserId))

  return (
    (owner || admins[0])?.email || tenant.integrations?.subscriptionMercadoPago?.payerEmail || null
  )
}

/** Qué aviso corresponde ahora, o null si ya salió. */
const pendingNotice = (storePause, now) => {
  const pauseAt = timeOf(storePause.pauseAt)

  if (pauseAt <= now) return storePause.pausedNoticeAt ? null : 'pausedNoticeAt'
  if (!storePause.firstNoticeAt) return 'firstNoticeAt'
  if (pauseAt - now <= RECORDATORIO_MS && !storePause.reminderAt) return 'reminderAt'

  return null
}

const sendNotice = async ({ tenant, notice, notify }) => {
  const campo = `storePause.${notice}`

  // Se toma antes de mandar: la pasada del servidor y la del programador externo pueden
  // coincidir. Con el estado en el filtro, quien pagó recién ya no recibe el aviso.
  const toma = await Tenant.updateOne(
    { _id: tenant._id, subscriptionStatus: tenant.subscriptionStatus, [campo]: null },
    { $set: { [campo]: new Date() } },
  )
  if (!toma.modifiedCount) return false

  let error = 'sin destinatario'

  try {
    const to = await findRecipient(tenant)

    if (to) {
      const envio = await notify({
        to,
        template: notice === 'pausedNoticeAt' ? 'store-paused' : 'store-pause-warning',
        data: {
          tenantName: tenant.name,
          status: tenant.subscriptionStatus,
          pauseAt: tenant.storePause.pauseAt,
          actionUrl: `${env.adminUrl}/admin/mi-suscripcion`,
        },
      })
      if (envio?.success) return true
      error = envio?.error || 'el correo no salió'
    }
  } catch (fallo) {
    error = fallo.message
  }

  // Se suelta para que la próxima pasada lo reintente.
  await Tenant.updateOne({ _id: tenant._id }, { $set: { [campo]: null } })
  logger.error('[PAUSA] No se pudo avisar al comercio', {
    tenantId: String(tenant._id),
    aviso: notice,
    error,
  })

  return false
}

/**
 * Una pasada: les pone fecha a los que deben, manda los avisos y limpia a los que pagaron.
 *
 * Corre con la auditoría de suscripciones. No consulta a Mercado Pago, así que no depende
 * de que responda.
 */
export const runStorePauseCycle = async ({ notify = null, now = Date.now() } = {}) => {
  const result = { scheduled: 0, notified: 0, cleared: 0, failed: 0 }
  if (!isEnabled()) return result

  const ahora = new Date(now)

  // Quien volvió a estar al día empieza de cero si vuelve a deber.
  const limpiados = await Tenant.updateMany(
    {
      'storePause.pauseAt': { $ne: null },
      $or: [
        { subscriptionStatus: 'active' },
        { subscriptionStatus: 'trialing', trialEndsAt: { $gt: ahora } },
      ],
    },
    { $unset: { storePause: 1 } },
  )
  result.cleared = limpiados.modifiedCount

  const deudores = Tenant.find({
    status: 'active',
    'storePause.pausedNoticeAt': null,
    $or: [
      { subscriptionStatus: 'trialing', trialEndsAt: { $ne: null, $lte: ahora } },
      { subscriptionStatus: { $in: ['past_due', 'cancelled', 'expired'] } },
    ],
  })
    .select(
      `name slug ownerUserId integrations.subscriptionMercadoPago.payerEmail ${STORE_PAUSE_FIELDS}`,
    )
    .lean()
    .cursor()

  for await (const tenant of deudores) {
    if (!owesPayment(tenant, now) || isBillingExemptTenant(tenant)) continue

    try {
      if (!tenant.storePause?.pauseAt) {
        const pauseAt = new Date(now + STORE_PAUSE_GRACE_DAYS * DIA_MS)
        const programada = await Tenant.updateOne(
          {
            _id: tenant._id,
            subscriptionStatus: tenant.subscriptionStatus,
            'storePause.pauseAt': null,
          },
          { $set: { 'storePause.pauseAt': pauseAt } },
        )
        // La programó otra pasada a la vez, o pagó recién.
        if (!programada.modifiedCount) continue

        tenant.storePause = { pauseAt }
        result.scheduled += 1
      }

      const notice = pendingNotice(tenant.storePause, now)
      if (!notice) continue

      // Se carga acá: el middleware importa este archivo y no manda correos.
      const mandar = notify || (await import('../emailService.js')).sendTemplateEmail

      if (await sendNotice({ tenant, notice, notify: mandar })) result.notified += 1
      else result.failed += 1
    } catch (error) {
      // Un comercio con un dato roto no puede frenar a los demás.
      result.failed += 1
      logger.error('[PAUSA] Falló un comercio', {
        tenantId: String(tenant._id),
        error: error.message,
      })
    }
  }

  if (result.scheduled || result.notified || result.cleared || result.failed) {
    logger.info('[PAUSA] Tiendas con pago pendiente', result)
  }

  return result
}
