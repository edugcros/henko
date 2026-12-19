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
  'integrations.subscriptionMercadoPago.nextBillingAt',
  'integrations.subscriptionMercadoPago.currentPeriodEnd',
].join(' ')

/** Se apaga con STORE_PAUSE_ENABLED=false si hace falta reabrir todo rápido. */
const isEnabled = () =>
  !['false', '0', 'no', 'off'].includes(
    String(process.env.STORE_PAUSE_ENABLED || '')
      .trim()
      .toLowerCase(),
  )

const timeOf = value => new Date(value || NaN).getTime()

// Una fecha del proveedor más lejos que esto del último cobro no es la de ese cobro.
const PERIODO_MAXIMO_MS = 40 * DIA_MS

/**
 * Hasta cuándo alcanza el último cobro. NaN si no hay ninguno.
 *
 * Manda la fecha de Mercado Pago: sumar un mes no da lo mismo a fin de mes (un cobro del
 * 28 de febrero puede cubrir hasta el 31 de marzo). Un mes es solo el respaldo.
 */
const paidUntil = tenant => {
  const cobro = getLastChargeTime(tenant)
  if (!Number.isFinite(cobro)) return NaN

  const suscripcion = tenant.integrations?.subscriptionMercadoPago || {}
  const delProveedor = [suscripcion.currentPeriodEnd, suscripcion.nextBillingAt]
    .map(timeOf)
    .filter(fin => fin > cobro && fin <= cobro + PERIODO_MAXIMO_MS)

  if (delProveedor.length) return Math.max(...delProveedor)

  const hasta = new Date(cobro)
  hasta.setUTCMonth(hasta.getUTCMonth() + 1)
  return hasta.getTime()
}

/**
 * ¿La cuenta de los 7 días sigue en pie? Empieza con el primer aviso entregado: sin él no
 * hay plazo. Un cobro posterior al aviso la termina, aunque después vuelva a deber.
 */
const hasLiveCountdown = tenant => {
  const aviso = timeOf(tenant?.storePause?.firstNoticeAt)
  return Number.isFinite(aviso) && !(getLastChargeTime(tenant) > aviso)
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
  hasLiveCountdown(tenant) &&
  timeOf(tenant.storePause.pauseAt) <= now &&
  owesPayment(tenant, now) &&
  !isBillingExemptTenant(tenant)

/** Lo que el panel le muestra al comercio. Null si no hay nada que avisar. */
export const getStorePauseNotice = (tenant, now = Date.now()) => {
  if (!isEnabled() || !hasLiveCountdown(tenant) || !tenant.storePause.pauseAt) return null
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

/** Qué aviso corresponde ahora, o null si ya salió. El primero va aparte. */
const pendingNotice = (storePause, now) => {
  const pauseAt = timeOf(storePause.pauseAt)

  if (pauseAt <= now) return storePause.pausedNoticeAt ? null : 'pausedNoticeAt'
  if (pauseAt - now <= RECORDATORIO_MS && !storePause.reminderAt) return 'reminderAt'

  return null
}

/**
 * Manda un aviso y devuelve si salió; null si lo tomó otra pasada o el comercio pagó.
 *
 * Se toma antes de mandar: la pasada del servidor y la del programador externo pueden
 * coincidir. Con el estado en el filtro, quien pagó recién ya no recibe el aviso.
 *
 * El primer aviso toma además la fecha de pausa. Si no sale, se sueltan las dos: los 7
 * días no pueden correr sin que el comercio se haya enterado.
 */
const sendNotice = async ({ tenant, notice, notify, now }) => {
  const campo = `storePause.${notice}`
  const primero = notice === 'firstNoticeAt'
  const toma = { [campo]: new Date(now) }

  if (primero) {
    toma['storePause.pauseAt'] = new Date(now + STORE_PAUSE_GRACE_DAYS * DIA_MS)
    toma['storePause.reminderAt'] = null
    toma['storePause.pausedNoticeAt'] = null
  }

  const tomado = await Tenant.updateOne(
    { _id: tenant._id, subscriptionStatus: tenant.subscriptionStatus, [campo]: null },
    { $set: toma },
  )
  if (!tomado.modifiedCount) return null

  tenant.storePause = {
    ...tenant.storePause,
    ...(primero ? { pauseAt: toma['storePause.pauseAt'] } : {}),
  }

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
  await Tenant.updateOne(
    { _id: tenant._id },
    { $set: primero ? { [campo]: null, 'storePause.pauseAt': null } : { [campo]: null } },
  )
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

  // Quien ya no debe, o pagó después del primer aviso, empieza de cero si vuelve a deber.
  // Con la regla de owesPayment y no con una consulta aparte: así cubre también a quien
  // pagó y volvió a cancelar antes de que una pasada lo viera al día.
  const conCuenta = Tenant.find({
    $or: [{ 'storePause.pauseAt': { $ne: null } }, { 'storePause.firstNoticeAt': { $ne: null } }],
  })
    .select(STORE_PAUSE_FIELDS)
    .lean()
    .cursor()

  for await (const tenant of conCuenta) {
    const vigente =
      hasLiveCountdown(tenant) && owesPayment(tenant, now) && !isBillingExemptTenant(tenant)
    if (vigente) continue

    // Solo si la cuenta sigue como se leyó: otra pasada pudo haber mandado el primer
    // aviso recién, y borrarlo dejaría el aviso enviado sin plazo.
    const limpio = await Tenant.updateOne(
      {
        _id: tenant._id,
        subscriptionStatus: tenant.subscriptionStatus,
        'storePause.firstNoticeAt': tenant.storePause?.firstNoticeAt ?? null,
        'storePause.pauseAt': tenant.storePause?.pauseAt ?? null,
      },
      { $unset: { storePause: 1 } },
    )
    result.cleared += limpio.modifiedCount
  }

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
      const primero = !tenant.storePause?.firstNoticeAt
      const notice = primero ? 'firstNoticeAt' : pendingNotice(tenant.storePause, now)
      if (!notice) continue

      // Se carga acá: el middleware importa este archivo y no manda correos.
      const mandar = notify || (await import('../emailService.js')).sendTemplateEmail

      const salio = await sendNotice({ tenant, notice, notify: mandar, now })

      if (salio) {
        result.notified += 1
        if (primero) result.scheduled += 1
      } else if (salio === false) {
        result.failed += 1
      }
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
